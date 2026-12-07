#!/usr/bin/python3
"""Static server for the stream overlays, plus Kick and YouTube chat relays. LAN only, no caching.

Kick's chat websocket refuses connections that come from a web page on another
origin, so a browser source cannot open it. This process connects instead, as an
anonymous viewer with the guest token Kick issues to anyone, and forwards the
events to the pages as server-sent events at /kick/events?channel=<slug>.
No login, key or cookie is involved. Standard library only.

YouTube live chat has no anonymous websocket at all. The watch page of a live
video polls youtubei/v1/live_chat/get_live_chat with a continuation token that
is printed in the page for every logged-out viewer. This process does the same
for the channel's current live video and forwards chat and membership events
at /youtube/events?handle=<handle>. If YouTube answers with a consent page or a
bot check, the relay reports that and backs off. It does not try to get past it.
"""
import base64
import json
import os
import queue
import re
import socket
import ssl
import struct
import threading
import time
import urllib.error
import urllib.request
import uuid
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

ROOT = os.path.dirname(os.path.abspath(__file__))
BIND = os.environ.get("OVERLAY_BIND", "192.168.0.5")
PORT = int(os.environ.get("OVERLAY_PORT", "8787"))

AGENT = "stream-overlays/1.0"
KICK_API = "https://web.kick.com/api/v1/realtime"
SLUG = re.compile(r"^[a-z0-9_-]{1,40}$")
YT_HANDLE = re.compile(r"^[a-z0-9._-]{3,30}$")
YT_BLOCKED_WAIT = 900  # seconds to stay quiet after a consent page or bot check
IDLE_SECONDS = 60  # a relay with no listening page shuts down after this long


def kick_call(url, body=None):
    req = urllib.request.Request(
        url,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"User-Agent": AGENT, "Accept": "application/json", "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        return json.load(resp)


def kick_token(client_id):
    return kick_call(f"{KICK_API}/auth/connection", {"client_id": client_id})["data"]["token"]


class WebSocket:
    """Just enough of RFC 6455 for a text-only client."""

    def __init__(self, url, timeout=60):
        parts = urlsplit(url)
        host, port = parts.hostname, parts.port or 443
        path = (parts.path or "/") + ("?" + parts.query if parts.query else "")
        raw = socket.create_connection((host, port), timeout=10)
        self.sock = ssl.create_default_context().wrap_socket(raw, server_hostname=host)
        key = base64.b64encode(os.urandom(16)).decode()
        self.sock.sendall(
            (
                f"GET {path} HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\nUser-Agent: {AGENT}\r\n\r\n"
            ).encode()
        )
        self.buf = b""
        while b"\r\n\r\n" not in self.buf:
            self._fill()
        head, self.buf = self.buf.split(b"\r\n\r\n", 1)
        status = head.split(b"\r\n", 1)[0].decode("latin-1")
        if " 101 " not in status + " ":
            self.close()
            raise OSError(f"websocket refused: {status}")
        self.sock.settimeout(timeout)

    def _fill(self):
        chunk = self.sock.recv(65536)
        if not chunk:
            raise OSError("websocket closed")
        self.buf += chunk

    def _read(self, n):
        while len(self.buf) < n:
            self._fill()
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def send(self, data, opcode=1):
        if isinstance(data, str):
            data = data.encode()
        n = len(data)
        head = bytes([0x80 | opcode])
        if n < 126:
            head += bytes([0x80 | n])
        elif n < 65536:
            head += bytes([0x80 | 126]) + struct.pack("!H", n)
        else:
            head += bytes([0x80 | 127]) + struct.pack("!Q", n)
        mask = os.urandom(4)
        self.sock.sendall(head + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def recv(self):
        """Next complete text message. Answers pings, raises OSError when the peer closes."""
        parts = []
        while True:
            b0, b1 = self._read(2)
            opcode, n = b0 & 0x0F, b1 & 0x7F
            if n == 126:
                n = struct.unpack("!H", self._read(2))[0]
            elif n == 127:
                n = struct.unpack("!Q", self._read(8))[0]
            mask = self._read(4) if b1 & 0x80 else None
            payload = self._read(n)
            if mask:
                payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
            if opcode == 0x8:
                code = struct.unpack("!H", payload[:2])[0] if len(payload) >= 2 else 0
                raise OSError(f"websocket closed by server ({code} {payload[2:].decode('utf-8', 'replace')})")
            if opcode == 0x9:
                self.send(payload, 0xA)
            elif opcode in (0x0, 0x1, 0x2):
                parts.append(payload)
                if b0 & 0x80:
                    return b"".join(parts).decode("utf-8", "replace")

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


class Relay(threading.Thread):
    """One upstream connection per channel, shared by every page listening to it.

    A subclass sets `relays = {}` and `prefix`, and implements session(), which runs
    until the connection drops and raises when it does.
    """

    registry_lock = threading.Lock()
    prefix = "relay"

    def __init__(self, slug):
        super().__init__(daemon=True, name=f"{self.prefix}-{slug}")
        self.slug = slug
        self.lock = threading.Lock()
        self.listeners = set()
        self.state = {"up": False}
        self.idle_since = time.monotonic()

    @classmethod
    def listen(cls, slug):
        with cls.registry_lock:
            relay = cls.relays.get(slug)
            if relay is None or relay.finished():
                relay = cls.relays[slug] = cls(slug)
                relay.start()
            q = queue.Queue(maxsize=500)
            with relay.lock:
                relay.listeners.add(q)
                relay.idle_since = None
            q.put(("state", relay.state))
            return relay, q

    def leave(self, q):
        with self.lock:
            self.listeners.discard(q)
            if not self.listeners:
                self.idle_since = time.monotonic()

    def finished(self):
        with self.lock:
            return self.idle_since is not None and time.monotonic() - self.idle_since > IDLE_SECONDS

    def publish(self, kind, payload):
        with self.lock:
            for q in self.listeners:
                try:
                    q.put_nowait((kind, payload))
                except queue.Full:
                    pass  # a stalled page; it will resync on reconnect

    def set_state(self, up, error=""):
        state = {"up": up, "error": error[:200]} if error else {"up": up}
        if state != self.state:
            self.state = state
            self.publish("state", state)

    def run(self):
        delay = 2
        while not self.finished():
            try:
                self.session()
            except Blocked as err:
                self.set_state(False, f"blocked: {err}")
                print(f"[{self.name}] blocked, waiting {YT_BLOCKED_WAIT}s: {err}", flush=True)
                self.nap(YT_BLOCKED_WAIT)
                continue
            except Exception as err:  # network down, the site changed something, channel missing
                was_up = self.state["up"]
                self.set_state(False, f"{type(err).__name__}: {err}")
                delay = 2 if was_up else min(delay * 2, 60)
            time.sleep(delay)
        with self.registry_lock:
            if self.relays.get(self.slug) is self:
                del self.relays[self.slug]

    def nap(self, seconds):
        """Sleep, but wake up early once nobody is listening any more."""
        end = time.monotonic() + seconds
        while time.monotonic() < end and not self.finished():
            time.sleep(min(1.0, max(0.0, end - time.monotonic())))

    def session(self):
        raise NotImplementedError


class Blocked(Exception):
    """The site answered with a consent page or a bot check. Nothing here tries to get past one."""


class KickRelay(Relay):
    relays = {}
    prefix = "kick"
    ids = {}  # slug -> (channel_id, chatroom_id)

    def session(self):
        if self.slug not in self.ids:
            info = kick_call(f"https://kick.com/api/v2/channels/{self.slug}")
            self.ids[self.slug] = (int(info["id"]), int(info["chatroom"]["id"]))
        channel_id, chatroom_id = self.ids[self.slug]
        client_id = str(uuid.uuid4())
        caps = {"client": {"id": client_id, "type": "web"}, "capabilities": {"accepted_providers": [{"provider": "centrifugo"}]}}
        conn = kick_call(f"{KICK_API}/channels/{channel_id}/chat/connection", caps)["data"]["connections"][0]
        if conn["provider"] != "centrifugo":
            raise OSError(f"unsupported realtime provider {conn['provider']}")
        channels = [
            f"chatrooms.{chatroom_id}.v2", f"chatrooms.{chatroom_id}", f"chatroom_{chatroom_id}",
            f"channel.{channel_id}", f"channel_{channel_id}",
        ]

        def deadline(info):
            # Renew two minutes before the guest token runs out.
            if info and info.get("expires") and info.get("ttl"):
                return time.monotonic() + max(30, info["ttl"] - 120)
            return None

        ws = WebSocket(conn["credentials"]["url"])
        try:
            # Centrifugo JSON protocol: newline separated commands, "{}" is the server ping.
            ws.send(json.dumps({"id": 1, "connect": {"token": kick_token(client_id), "name": "stream-overlays"}}))
            refresh_at, next_id = None, 100
            while not self.finished():
                for line in ws.recv().split("\n"):
                    if not line:
                        continue
                    if line == "{}":
                        ws.send("{}")
                        continue
                    msg = json.loads(line)
                    if msg.get("id") == 1:
                        if "error" in msg:
                            raise OSError(f"connect refused: {msg['error']}")
                        for i, channel in enumerate(channels):
                            ws.send(json.dumps({"id": 2 + i, "subscribe": {"channel": channel}}))
                        refresh_at = deadline(msg.get("connect"))
                        self.set_state(True)
                    elif "refresh" in msg:
                        refresh_at = deadline(msg["refresh"])
                    elif "push" in msg:
                        push = msg["push"]
                        if "disconnect" in push:
                            raise OSError(f"server disconnect: {push['disconnect']}")
                        data = (push.get("pub") or {}).get("data")
                        if isinstance(data, dict) and "event" in data:
                            self.publish("message", {"event": data["event"], "data": data.get("data")})
                if refresh_at and time.monotonic() > refresh_at:
                    refresh_at = None
                    ws.send(json.dumps({"id": next_id, "refresh": {"token": kick_token(client_id)}}))
                    next_id += 1
        finally:
            ws.close()


YT_HEADERS = {"User-Agent": AGENT, "Accept-Language": "en"}


def yt_text(node):
    """Plain text of a YouTube text object ({simpleText} or {runs})."""
    if not isinstance(node, dict):
        return ""
    if "simpleText" in node:
        return str(node["simpleText"])
    out = []
    for run in node.get("runs") or []:
        if "text" in run:
            out.append(str(run["text"]))
        elif "emoji" in run:
            emoji = run["emoji"]
            out.append(str(emoji.get("emojiId", "")) if not emoji.get("isCustomEmoji") else (emoji.get("shortcuts") or [""])[0])
    return "".join(out)


def yt_parts(message):
    """Message runs as the overlay's parts: text, and custom emoji as images."""
    parts = []

    def text(value):
        if parts and parts[-1]["t"] == "text":
            parts[-1]["v"] += value
        else:
            parts.append({"t": "text", "v": value})

    for run in (message or {}).get("runs") or []:
        if "text" in run:
            text(str(run["text"]))
        elif "emoji" in run:
            emoji = run["emoji"]
            thumbs = (emoji.get("image") or {}).get("thumbnails") or []
            name = (emoji.get("shortcuts") or [":emoji:"])[0].strip(":")
            if emoji.get("isCustomEmoji") and thumbs and str(thumbs[-1].get("url", "")).startswith("https://"):
                parts.append({"t": "emote", "name": name, "url": thumbs[-1]["url"]})
            elif emoji.get("isCustomEmoji"):
                text(f":{name}:")
            else:
                text(str(emoji.get("emojiId", "")))
    return parts


def yt_blocked(final_url, body):
    """Name the wall if the answer is a consent page or a bot check, else an empty string."""
    host = urlsplit(final_url).hostname or ""
    if host.startswith("consent."):
        return "consent page"
    if "/sorry/" in final_url or "google.com/sorry" in body[:20000]:
        return "bot check"
    if "Sign in to confirm you" in body and "not a bot" in body:
        return "bot check (sign in to confirm)"
    return ""


def yt_fetch(url, body=None):
    headers = dict(YT_HEADERS)
    if body is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=json.dumps(body).encode() if body is not None else None, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return resp.geturl(), resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as err:
        if err.code in (403, 429):
            raise Blocked(f"HTTP {err.code} from {urlsplit(url).hostname}") from None
        raise


def yt_json_after(html, marker):
    at = html.find(marker)
    if at < 0:
        return None
    start = html.find("{", at)
    if start < 0:
        return None
    try:
        return json.JSONDecoder().raw_decode(html, start)[0]
    except ValueError:
        return None


def yt_events(action):
    """Overlay bus events for one live chat action. Unknown actions give nothing."""
    if "removeChatItemAction" in action or "markChatItemAsDeletedAction" in action:
        target = (action.get("removeChatItemAction") or action.get("markChatItemAsDeletedAction")).get("targetItemId")
        return [{"type": "delete", "id": target}] if target else []
    item = (action.get("addChatItemAction") or {}).get("item") or {}
    out = []
    for kind, r in item.items():
        user = yt_text(r.get("authorName")).lstrip("@") or "anon"
        badges = [
            ((b.get("liveChatAuthorBadgeRenderer") or {}).get("icon") or {}).get("iconType", "")
            for b in r.get("authorBadges") or []
        ]
        mod = "MODERATOR" in badges or "OWNER" in badges
        if kind == "liveChatTextMessageRenderer":
            out.append({"type": "chat", "id": r.get("id"), "user": user, "parts": yt_parts(r.get("message")), "mod": mod})
        elif kind == "liveChatPaidMessageRenderer":
            parts = [{"t": "text", "v": f"[{yt_text(r.get('purchaseAmountText'))}] "}] + yt_parts(r.get("message"))
            out.append({"type": "chat", "id": r.get("id"), "user": user, "parts": parts, "mod": mod})
        elif kind == "liveChatMembershipItemRenderer":
            # A new member has only a subtext. A milestone has "Member for N months" as primary text.
            months = re.search(r"(\d+)\s+month", yt_text(r.get("headerPrimaryText")))
            if months:
                out.append({"type": "alert", "kind": "resub", "user": user, "months": int(months.group(1))})
            else:
                out.append({"type": "alert", "kind": "member", "user": user})
            if (r.get("message") or {}).get("runs"):
                out.append({"type": "chat", "id": r.get("id"), "user": user, "parts": yt_parts(r.get("message")), "mod": mod})
        elif kind == "liveChatSponsorshipsGiftPurchaseAnnouncementRenderer":
            head = (r.get("header") or {}).get("liveChatSponsorshipsHeaderRenderer") or {}
            count = re.search(r"\d+", yt_text(head.get("primaryText")))
            out.append({
                "type": "alert", "kind": "gift", "user": yt_text(head.get("authorName")).lstrip("@") or "anonymous",
                "count": int(count.group(0)) if count else 1,
            })
    return out


class YouTubeRelay(Relay):
    relays = {}
    prefix = "youtube"

    def find_chat(self):
        """(api key, client version, continuation) for the channel's current live video."""
        final_url, html = yt_fetch(f"https://www.youtube.com/@{self.slug}/live?hl=en")
        wall = yt_blocked(final_url, html)
        if wall:
            raise Blocked(wall)
        data = yt_json_after(html, "var ytInitialData = ") or {}
        try:
            chat = data["contents"]["twoColumnWatchNextResults"]["conversationBar"]["liveChatRenderer"]
        except (KeyError, TypeError):
            raise OSError("channel is not live, or the stream has chat turned off") from None
        if chat.get("isReplay"):
            raise OSError("channel is not live")
        try:
            token = next(iter(chat["continuations"][0].values()))["continuation"]
        except (KeyError, IndexError, TypeError, StopIteration):
            raise OSError("live chat continuation not found in the watch page") from None
        key = re.search(r'"INNERTUBE_API_KEY":"([^"]+)"', html)
        version = re.search(r'"INNERTUBE_CLIENT_VERSION":"([^"]+)"', html)
        if not version:
            raise OSError("client version not found in the watch page")
        return (key.group(1) if key else ""), version.group(1), token

    def session(self):
        key, version, continuation = self.find_chat()
        url = "https://www.youtube.com/youtubei/v1/live_chat/get_live_chat?prettyPrint=false" + (f"&key={key}" if key else "")
        context = {"client": {"clientName": "WEB", "clientVersion": version, "hl": "en"}}
        seen, order = set(), []
        first, all_messages = True, False
        while not self.finished():
            _, body = yt_fetch(url, {"context": context, "continuation": continuation})
            try:
                chat = json.loads(body)["continuationContents"]["liveChatContinuation"]
            except (ValueError, KeyError, TypeError):
                raise OSError("live chat ended") from None
            nxt = next(iter((chat.get("continuations") or [{}])[0].values()), None) or {}
            if not nxt.get("continuation"):
                raise OSError("live chat ended")
            continuation = nxt["continuation"]
            if not all_messages:
                # The page opens on "Top chat", which hides some messages. The first answer carries the
                # view menu, and its second entry, "Live chat", is every message. Switch to that once.
                all_messages = True
                try:
                    menu = chat["header"]["liveChatHeaderRenderer"]["viewSelector"]["sortFilterSubMenuRenderer"]["subMenuItems"]
                    continuation = menu[1]["continuation"]["reloadContinuationData"]["continuation"]
                    self.nap(1)
                    continue
                except (KeyError, IndexError, TypeError):
                    pass  # no menu; stay on the view we were given
            # Wait as long as YouTube asks its own page to wait before the next poll.
            wait = min(30.0, max(1.0, float(nxt.get("timeoutMs") or 5000) / 1000.0))

            events = []
            for action in chat.get("actions") or []:
                for ev in yt_events(action):
                    ident = ev.get("id") if ev["type"] == "chat" else None
                    if ident:
                        if ident in seen:
                            continue
                        seen.add(ident)
                        order.append(ident)
                    events.append(ev)
            while len(order) > 2000:
                seen.discard(order.pop(0))
            self.set_state(True)
            if first:
                first = False  # the first answer is the backlog from before we joined
                events = []
            # Hand a batch out over a couple of seconds instead of all at once.
            gap = min(wait, 2.5) / len(events) if events else 0
            for ev in events:
                self.publish("message", ev)
                time.sleep(gap)
            self.nap(wait - gap * len(events))


# The ticker text lives in ticker.txt, one item per line. ticker.html reads the file itself;
# ticker-control.html reads and replaces it through /ticker.
TICKER_FILE = os.path.join(ROOT, "ticker.txt")
TICKER_MAX_CHARS = 2000
TICKER_WRITERS = {"127.0.0.1", "::1", BIND}  # only this machine may change the text
TICKER_LOCK = threading.Lock()
TICKER_SPEED = re.compile(r"^#\s*speed\s*:\s*(\d{1,4})\s*$", re.I)


def ticker_read():
    items, speed = [], None
    try:
        with open(TICKER_FILE, encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                m = TICKER_SPEED.match(line)
                if m:
                    speed = int(m.group(1))
                elif line and not line.startswith("#"):
                    items.append(line)
    except OSError:
        pass
    return {"items": items, "speed": speed}


def ticker_write(items, speed):
    lines = ["# Ticker text, one item per line. Written by ticker-control.html; editing by hand works too."]
    if speed is not None:
        lines.append(f"# speed: {speed}")
    lines += items
    tmp = f"{TICKER_FILE}.{os.getpid()}.{threading.get_ident()}.tmp"
    with TICKER_LOCK:
        try:
            with open(tmp, "w", encoding="utf-8") as fh:
                fh.write("\n".join(lines) + "\n")
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp, TICKER_FILE)
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)


# What the scene pages (starting.html, signal.html) take from the dock: the countdown length in minutes,
# a restart stamp that changes each time Restart countdown is pressed, and a short note for the signal
# cut screen. Kept in scenes.json; the pages poll GET /scenes and the dock saves with POST /scenes.
SCENES_FILE = os.path.join(ROOT, "scenes.json")
SCENES_NOTE_MAX = 140
SCENES_MINS = (0.1, 600)
SCENES_LOCK = threading.Lock()


def scenes_read():
    state = {"mins": 5, "note": "", "restart": 0}
    try:
        with open(SCENES_FILE, encoding="utf-8") as fh:
            saved = json.load(fh)
        mins, note, restart = saved.get("mins"), saved.get("note"), saved.get("restart")
        if isinstance(mins, (int, float)) and not isinstance(mins, bool) and SCENES_MINS[0] <= mins <= SCENES_MINS[1]:
            state["mins"] = mins
        if isinstance(note, str):
            state["note"] = note[:SCENES_NOTE_MAX]
        if isinstance(restart, int) and not isinstance(restart, bool) and restart >= 0:
            state["restart"] = restart
    except (OSError, ValueError, AttributeError):
        pass  # no file yet, or one that was edited into nonsense: the defaults stand
    return state


def scenes_write(state):
    """Replace scenes.json in one step. The caller holds SCENES_LOCK."""
    tmp = f"{SCENES_FILE}.{os.getpid()}.{threading.get_ident()}.tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(state, fh)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, SCENES_FILE)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


class Handler(SimpleHTTPRequestHandler):
    def end_headers(self):
        # OBS keeps pages for hours; make every reload pick up edits.
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def events(self, relay_class, slug, pattern, complaint):
        slug = slug.strip().lower()
        if not pattern.match(slug):
            self.send_error(400, complaint)
            return
        relay, q = relay_class.listen(slug)
        try:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.wfile.write(b"retry: 3000\n\n")
            while True:
                try:
                    kind, payload = q.get(timeout=15)
                    event = "" if kind == "message" else f"event: {kind}\n"
                    self.wfile.write(f"{event}data: {json.dumps(payload)}\n\n".encode())
                except queue.Empty:
                    self.wfile.write(b": keepalive\n\n")
                self.wfile.flush()
        except OSError:
            pass  # the page went away
        finally:
            relay.leave(q)

    def send_json(self, code, payload):
        body = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def read_json_post(self, complaint, max_bytes, too_long):
        """The JSON body of a POST from this machine, or None after an error has been sent."""
        if self.client_address[0] not in TICKER_WRITERS:
            self.send_json(403, {"error": complaint})
            return None
        # A JSON content type keeps other web pages from posting here with a plain form.
        if self.headers.get("Content-Type", "").split(";")[0].strip().lower() != "application/json":
            self.send_json(415, {"error": "send application/json"})
            return None
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            self.send_json(411, {"error": "Content-Length required"})
            return None
        if length < 0 or length > max_bytes:
            self.send_json(413, {"error": too_long})
            return None
        try:
            data = json.loads(self.rfile.read(length).decode("utf-8"))
            if not isinstance(data, dict):
                raise ValueError("send a JSON object")
        except (ValueError, UnicodeDecodeError) as err:
            self.send_json(400, {"error": str(err) or "bad request"})
            return None
        return data

    def do_POST(self):
        path = urlsplit(self.path).path
        if path == "/ticker":
            self.post_ticker()
        elif path == "/scenes":
            self.post_scenes()
        else:
            self.send_error(404)

    def post_scenes(self):
        data = self.read_json_post(
            "scene settings can only be changed from the streaming machine", 4096, "too long",
        )
        if data is None:
            return
        mins, note, restart = data.get("mins"), data.get("note"), data.get("restart")
        try:
            if mins is not None and (isinstance(mins, bool) or not isinstance(mins, (int, float)) or not SCENES_MINS[0] <= mins <= SCENES_MINS[1]):
                raise ValueError(f"mins must be a number from {SCENES_MINS[0]} to {SCENES_MINS[1]}")
            if note is not None and not isinstance(note, str):
                raise ValueError("note must be text")
            if restart is not None and not isinstance(restart, bool):
                raise ValueError("restart must be true or false")
        except ValueError as err:
            self.send_json(400, {"error": str(err)})
            return
        if note is not None:
            # Plain text only: one line, no control characters.
            note = re.sub(r"[\x00-\x1f\x7f\u2028\u2029]+", " ", note).strip()
            if len(note) > SCENES_NOTE_MAX:
                self.send_json(413, {"error": f"too long, the limit is {SCENES_NOTE_MAX} characters"})
                return
        try:
            with SCENES_LOCK:
                state = scenes_read()
                if mins is not None:
                    state["mins"] = round(float(mins), 2)
                if note is not None:
                    state["note"] = note
                if restart:
                    state["restart"] = max(int(time.time() * 1000), state["restart"] + 1)
                scenes_write(state)
        except OSError as err:
            self.send_json(500, {"error": f"could not write scenes.json: {err.strerror}"})
            return
        self.send_json(200, state)

    def post_ticker(self):
        data = self.read_json_post(
            "the ticker can only be changed from the streaming machine",
            TICKER_MAX_CHARS * 4 + 1024, f"too long, the limit is {TICKER_MAX_CHARS} characters",
        )
        if data is None:
            return
        try:
            raw, speed = data.get("items"), data.get("speed")
            if not isinstance(raw, list) or not all(isinstance(x, str) for x in raw):
                raise ValueError("items must be a list of strings")
            if speed is not None and (isinstance(speed, bool) or not isinstance(speed, (int, float)) or not 5 <= speed <= 2000):
                raise ValueError("speed must be a number from 5 to 2000")
        except ValueError as err:
            self.send_json(400, {"error": str(err) or "bad request"})
            return
        # Plain text only: one line per item, no control characters, nothing that reads as a comment line.
        items = []
        for text in raw:
            text = re.sub(r"[\x00-\x1f\x7f\u2028\u2029]+", " ", text).strip().lstrip("#").strip()
            if text:
                items.append(text)
        if sum(len(x) for x in items) > TICKER_MAX_CHARS:
            self.send_json(413, {"error": f"too long, the limit is {TICKER_MAX_CHARS} characters"})
            return
        try:
            ticker_write(items, None if speed is None else int(round(speed)))
        except OSError as err:
            self.send_json(500, {"error": f"could not write ticker.txt: {err.strerror}"})
            return
        self.send_json(200, ticker_read())

    def do_GET(self):
        url = urlsplit(self.path)
        query = parse_qs(url.query)
        if url.path == "/ticker":
            self.send_json(200, ticker_read())
        elif url.path == "/scenes":
            self.send_json(200, scenes_read())
        elif url.path == "/kick/events":
            self.events(KickRelay, (query.get("channel") or [""])[0], SLUG, "channel must be a kick slug")
        elif url.path == "/youtube/events":
            handle = (query.get("handle") or [""])[0].strip().lstrip("@")
            self.events(YouTubeRelay, handle, YT_HANDLE, "handle must be a youtube handle")
        elif url.path.endswith(".py"):
            # Only the overlay assets are public; hide the server script.
            self.send_error(404)
        else:
            super().do_GET()

    def log_message(self, fmt, *args):
        pass


if __name__ == "__main__":
    server = ThreadingHTTPServer((BIND, PORT), partial(Handler, directory=ROOT))
    server.daemon_threads = True
    print(f"serving {ROOT} on http://{BIND}:{PORT}", flush=True)
    server.serve_forever()
