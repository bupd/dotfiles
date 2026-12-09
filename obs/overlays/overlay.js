/* Shared by chat.html and alerts.html: config, event bus, platform connectors, demo mode.
 *
 * Events on the bus:
 *   {type:'chat',   platform, id, user, color, parts:[{t:'text',v}|{t:'emote',url,name}], mod, action}
 *   {type:'alert',  platform, kind:'sub'|'resub'|'gift'|'member'|'follow'|'raid', user, months, tier, count, recipient, viewers}
 *   {type:'delete', platform, id?, user?}     one message, or everything from a user
 *   {type:'clear',  platform}
 *   {type:'status', platform, text, level:'ok'|'warn'}
 */
(() => {
  'use strict';

  const qs = new URLSearchParams(location.search);

  const DEFAULTS = {
    twitch: { channel: '' },
    kick: { channel: '' },
    youtube: { handle: '' },
    x: { handle: '' },
    bridge_ws: '',
    ignore_users: [],
    hide_commands: true,
    chat: {
      position: 'bottom-left', width: 660, height: 440, margin: 28, font_size: 22, max_lines: 40, opacity: 0.8,
      title: 'chat@stream: ~ (tail -f /var/log/chat)',
      show_tag: true, show_time: false, show_status: true, show_alerts: true, emotes: true,
    },
    alerts: {
      position: 'center', width: 940, duration_ms: 5000,
      kinds: ['sub', 'resub', 'gift', 'member', 'follow', 'raid'], max_queue: 20,
    },
  };

  const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
  function merge(base, extra) {
    const out = { ...base };
    for (const [k, v] of Object.entries(extra || {})) {
      out[k] = isObj(v) && isObj(base[k]) ? merge(base[k], v) : v;
    }
    return out;
  }

  const clean = (s) => String(s || '').trim().replace(/^[@#]/, '').toLowerCase();

  async function loadConfig() {
    let file = {};
    try {
      const r = await fetch('config.json', { cache: 'no-store' });
      if (r.ok) file = await r.json();
      else console.warn('config.json: HTTP', r.status);
    } catch (e) {
      console.warn('config.json unreadable, using defaults:', e);
    }
    const cfg = merge(DEFAULTS, file);
    // URL overrides, handy for testing a channel without editing the file.
    if (qs.get('twitch')) cfg.twitch.channel = qs.get('twitch');
    if (qs.get('kick')) cfg.kick.channel = qs.get('kick');
    if (qs.get('youtube')) cfg.youtube.handle = qs.get('youtube');
    cfg.twitch.channel = clean(cfg.twitch.channel);
    cfg.kick.channel = clean(cfg.kick.channel);
    cfg.youtube.handle = clean(cfg.youtube.handle);
    cfg.ignore_users = (cfg.ignore_users || []).map(clean);
    cfg.demo = qs.get('demo') === '1';
    cfg.debug = qs.get('debug') === '1';
    return cfg;
  }

  /* ---------- bus ---------- */

  const listeners = [];
  const on = (fn) => listeners.push(fn);
  let CFG = DEFAULTS;
  const recentAlerts = new Map();

  function emit(ev) {
    if (!ev || !ev.type) return;
    if (ev.type === 'chat') {
      if (CFG.ignore_users.includes(clean(ev.user))) return;
      const first = ev.parts && ev.parts[0];
      if (CFG.hide_commands && first && first.t === 'text' && first.v.trimStart().startsWith('!')) return;
    }
    if (ev.type === 'alert') {
      // Kick sends the same sub on two channels; Twitch can repeat on reconnect.
      // The second Kick copy has no month count, so sub and resub share a key.
      const kind = ev.kind === 'resub' ? 'sub' : ev.kind;
      const key = [ev.platform, kind, clean(ev.user), ev.recipient || '', ev.count || ''].join('|');
      const now = Date.now();
      if (now - (recentAlerts.get(key) || 0) < 20000) return;
      recentAlerts.set(key, now);
      if (recentAlerts.size > 200) recentAlerts.clear();
    }
    for (const fn of listeners) {
      try { fn(ev); } catch (e) { console.error(e); }
    }
  }

  const status = (platform, text, level = 'ok') => emit({ type: 'status', platform, text, level });

  /* ---------- reconnecting websocket ---------- */

  function socket(name, url, handlers) {
    let ws, delay = 1000, timer, alive = true;
    function open() {
      if (!alive) return;
      try { ws = new WebSocket(url); } catch (e) { console.error(name, e); return retry(); }
      ws.onopen = () => { delay = 1000; handlers.open && handlers.open(ws); };
      ws.onmessage = (m) => { try { handlers.message(ws, m.data); } catch (e) { console.error(name, e); } };
      ws.onclose = () => { handlers.close && handlers.close(); retry(); };
      ws.onerror = () => { try { ws.close(); } catch (e) { /* already closed */ } };
    }
    function retry() {
      clearTimeout(timer);
      timer = setTimeout(open, delay);
      delay = Math.min(delay * 2, 30000);
    }
    open();
    return {
      reconnect() { try { ws.close(); } catch (e) { /* ignore */ } },
      send(data) { if (ws && ws.readyState === 1) ws.send(data); },
    };
  }

  /* ---------- Twitch: anonymous IRC over websocket ---------- */

  const unescTag = (v) => v.replace(/\\(.)/g, (_, c) => ({ s: ' ', ':': ';', r: '\r', n: '\n', '\\': '\\' }[c] ?? c));

  function parseIrc(line) {
    const tags = {};
    let prefix = '';
    if (line[0] === '@') {
      const sp = line.indexOf(' ');
      for (const kv of line.slice(1, sp).split(';')) {
        const eq = kv.indexOf('=');
        if (eq < 0) tags[kv] = '';
        else tags[kv.slice(0, eq)] = unescTag(kv.slice(eq + 1));
      }
      line = line.slice(sp + 1);
    }
    if (line[0] === ':') {
      const sp = line.indexOf(' ');
      prefix = line.slice(1, sp);
      line = line.slice(sp + 1);
    }
    let trailing = null;
    const ti = line.indexOf(' :');
    if (ti >= 0) { trailing = line.slice(ti + 2); line = line.slice(0, ti); }
    const params = line.split(' ').filter(Boolean);
    return { tags, prefix, cmd: params.shift(), params, trailing };
  }

  // Twitch emote ranges count Unicode code points, not UTF-16 units.
  function twitchParts(text, emoteTag) {
    if (!emoteTag) return [{ t: 'text', v: text }];
    const cps = Array.from(text);
    const ranges = [];
    for (const group of emoteTag.split('/')) {
      const [id, list] = group.split(':');
      if (!id || !list) continue;
      for (const r of list.split(',')) {
        const [a, b] = r.split('-').map(Number);
        if (Number.isFinite(a) && Number.isFinite(b)) ranges.push({ id, a, b });
      }
    }
    ranges.sort((x, y) => x.a - y.a);
    const parts = [];
    let pos = 0;
    for (const r of ranges) {
      if (r.a < pos) continue;
      if (r.a > pos) parts.push({ t: 'text', v: cps.slice(pos, r.a).join('') });
      parts.push({
        t: 'emote',
        name: cps.slice(r.a, r.b + 1).join(''),
        url: `https://static-cdn.jtvnw.net/emoticons/v2/${encodeURIComponent(r.id)}/default/dark/2.0`,
      });
      pos = r.b + 1;
    }
    if (pos < cps.length) parts.push({ t: 'text', v: cps.slice(pos).join('') });
    return parts;
  }

  const TIER = { 1000: 'tier 1', 2000: 'tier 2', 3000: 'tier 3', Prime: 'prime' };

  function twitchLine(raw, sock) {
    const m = parseIrc(raw);
    const t = m.tags;
    const name = () => {
      const n = t['display-name'] || t.login || m.prefix.split('!')[0];
      return clean(n) === 'ananonymousgifter' ? 'anonymous' : n;
    };
    switch (m.cmd) {
      case 'PING':
        sock.send('PONG :' + (m.trailing || 'tmi.twitch.tv'));
        break;
      case 'RECONNECT':
        sock.reconnect();
        break;
      case '366':
        status('twitch', 'joined #' + (m.params[1] || '').replace('#', ''));
        break;
      case 'PRIVMSG': {
        let text = m.trailing || '';
        let action = false;
        const act = /^\u0001ACTION (.*)\u0001$/.exec(text);
        if (act) { text = act[1]; action = true; }
        const badges = t.badges || '';
        emit({
          type: 'chat', platform: 'twitch', id: t.id, user: name(), color: t.color || '',
          // ACTION shifts the emote offsets by 8, so skip emote parsing there.
          parts: action ? [{ t: 'text', v: text }] : twitchParts(text, t.emotes),
          mod: t.mod === '1' || badges.includes('broadcaster'), action,
        });
        break;
      }
      case 'USERNOTICE': {
        const id = t['msg-id'];
        const tier = TIER[t['msg-param-sub-plan']] || '';
        if (id === 'sub' || id === 'resub') {
          const months = Number(t['msg-param-cumulative-months']) || 0;
          emit({ type: 'alert', platform: 'twitch', kind: months > 1 ? 'resub' : 'sub', user: name(), months, tier });
        } else if (id === 'subgift' || id === 'anonsubgift') {
          // Part of a mass gift: the submysterygift notice already covered it.
          if (t['msg-param-community-gift-id']) break;
          emit({
            type: 'alert', platform: 'twitch', kind: 'gift', user: name(), count: 1, tier,
            recipient: t['msg-param-recipient-display-name'] || t['msg-param-recipient-user-name'] || '',
          });
        } else if (id === 'submysterygift' || id === 'anonsubmysterygift') {
          emit({ type: 'alert', platform: 'twitch', kind: 'gift', user: name(), count: Number(t['msg-param-mass-gift-count']) || 1, tier });
        } else if (id === 'giftpaidupgrade' || id === 'primepaidupgrade' || id === 'anongiftpaidupgrade') {
          emit({ type: 'alert', platform: 'twitch', kind: 'sub', user: name(), tier });
        } else if (id === 'raid') {
          emit({
            type: 'alert', platform: 'twitch', kind: 'raid',
            user: t['msg-param-displayName'] || name(), viewers: Number(t['msg-param-viewerCount']) || 0,
          });
        }
        break;
      }
      case 'CLEARCHAT':
        if (m.trailing) emit({ type: 'delete', platform: 'twitch', user: m.trailing });
        else emit({ type: 'clear', platform: 'twitch' });
        break;
      case 'CLEARMSG':
        emit({ type: 'delete', platform: 'twitch', id: t['target-msg-id'] });
        break;
      default:
    }
  }

  function connectTwitch(cfg) {
    const chan = cfg.twitch.channel;
    if (!chan) return;
    const sock = socket('twitch', 'wss://irc-ws.chat.twitch.tv:443', {
      open(ws) {
        ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
        ws.send('NICK justinfan' + Math.floor(10000 + Math.random() * 80000));
        ws.send('JOIN #' + chan);
      },
      message(ws, data) {
        for (const line of String(data).split('\r\n')) if (line) twitchLine(line, sock);
      },
      close() { status('twitch', 'connection lost, retrying', 'warn'); },
    });
  }

  /* ---------- Kick: relayed by serve.py ---------- */

  function kickParts(content) {
    const parts = [];
    const re = /\[emote:(\d+):([^\]]*)\]/g;
    let pos = 0, m;
    while ((m = re.exec(content))) {
      if (m.index > pos) parts.push({ t: 'text', v: content.slice(pos, m.index) });
      parts.push({ t: 'emote', name: m[2] || 'emote', url: `https://files.kick.com/emotes/${m[1]}/fullsize` });
      pos = m.index + m[0].length;
    }
    if (pos < content.length) parts.push({ t: 'text', v: content.slice(pos) });
    return parts.length ? parts : [{ t: 'text', v: content }];
  }

  function kickEvent(name, d) {
    const ev = name.replace(/^App\\Events\\/, '');
    switch (ev) {
      case 'ChatMessageEvent': {
        const s = d.sender || {};
        const ident = s.identity || {};
        const badges = (ident.badges || []).map((b) => b.type);
        emit({
          type: 'chat', platform: 'kick', id: d.id, user: s.username || s.slug || 'anon', color: ident.color || '',
          parts: kickParts(String(d.content || '')),
          mod: badges.includes('moderator') || badges.includes('broadcaster'),
        });
        break;
      }
      case 'MessageDeletedEvent':
        emit({ type: 'delete', platform: 'kick', id: d.message && d.message.id });
        break;
      case 'UserBannedEvent':
        emit({ type: 'delete', platform: 'kick', user: d.user && (d.user.username || d.user.slug) });
        break;
      case 'ChatroomClearEvent':
        emit({ type: 'clear', platform: 'kick' });
        break;
      case 'SubscriptionEvent':
      case 'ChannelSubscriptionEvent': {
        const months = Number(d.months) || 0;
        if (d.username) emit({ type: 'alert', platform: 'kick', kind: months > 1 ? 'resub' : 'sub', user: d.username, months });
        break;
      }
      case 'GiftedSubscriptionsEvent': {
        const list = d.gifted_usernames || [];
        emit({
          type: 'alert', platform: 'kick', kind: 'gift', user: d.gifter_username || 'anonymous',
          count: list.length || 1, recipient: list.length === 1 ? list[0] : '',
        });
        break;
      }
      case 'StreamHostEvent':
        emit({ type: 'alert', platform: 'kick', kind: 'raid', user: d.host_username, viewers: Number(d.number_viewers) || 0 });
        break;
      default:
    }
  }

  // Kick's websocket refuses pages from other origins, so serve.py holds the connection
  // and relays the events here as server-sent events. EventSource reconnects by itself.
  function connectKick(cfg) {
    const chan = cfg.kick.channel;
    if (!chan) return;
    let up = null;
    const report = (ok, text) => { if (up !== ok) { up = ok; status('kick', text, ok ? 'ok' : 'warn'); } };
    const es = new EventSource('kick/events?channel=' + encodeURIComponent(chan));
    es.onmessage = (m) => {
      try {
        const inner = JSON.parse(m.data);
        if (typeof inner.event !== 'string' || !inner.event.startsWith('App\\Events\\')) return;
        kickEvent(inner.event, typeof inner.data === 'string' ? JSON.parse(inner.data) : inner.data || {});
      } catch (e) {
        console.error('kick', e);
      }
    };
    es.addEventListener('state', (m) => {
      const s = JSON.parse(m.data);
      if (s.up) report(true, 'joined ' + chan);
      else if (s.error) { console.warn('kick relay:', s.error); report(false, 'not connected, retrying'); }
    });
    es.onerror = () => report(false, 'relay unreachable, retrying');
  }

  /* ---------- YouTube: relayed by serve.py ---------- */

  // There is no anonymous socket for YouTube chat. serve.py polls the public live chat of the
  // channel's current live video and sends events that are already in the bus shape.
  function connectYouTube(cfg) {
    const handle = cfg.youtube.handle;
    if (!handle) return;
    let up = null;
    const report = (ok, text) => { if (up !== ok) { up = ok; status('youtube', text, ok ? 'ok' : 'warn'); } };
    const es = new EventSource('youtube/events?handle=' + encodeURIComponent(handle));
    es.onmessage = (m) => {
      try {
        const e = JSON.parse(m.data);
        if (e.type === 'chat') {
          const parts = [];
          for (const p of Array.isArray(e.parts) ? e.parts : []) {
            if (p.t === 'emote' && /^https:\/\//.test(p.url)) parts.push({ t: 'emote', name: str(p.name, 40), url: String(p.url) });
            else if (p.t === 'text') parts.push({ t: 'text', v: str(p.v) });
          }
          if (parts.length) emit({ type: 'chat', platform: 'youtube', id: str(e.id, 120), user: str(e.user, 40), color: '', parts, mod: !!e.mod });
        } else if (e.type === 'alert') {
          emit({
            type: 'alert', platform: 'youtube', kind: str(e.kind, 12), user: str(e.user, 40),
            months: Number(e.months) || 0, count: Number(e.count) || 0,
          });
        } else if (e.type === 'delete' && e.id) {
          emit({ type: 'delete', platform: 'youtube', id: str(e.id, 120) });
        }
      } catch (err) {
        console.error('youtube', err);
      }
    };
    es.addEventListener('state', (m) => {
      const s = JSON.parse(m.data);
      if (s.up) report(true, 'joined @' + handle);
      else if (s.error) { console.warn('youtube relay:', s.error); report(false, 'not connected, retrying'); }
    });
    es.onerror = () => report(false, 'relay unreachable, retrying');
  }

  /* ---------- Bridge: optional local websocket for platforms that need keys (YouTube, X) ---------- */

  const str = (v, max = 400) => String(v ?? '').slice(0, max);

  function connectBridge(cfg) {
    if (!cfg.bridge_ws) return;
    socket('bridge', cfg.bridge_ws, {
      open() { status('bridge', 'connected'); },
      message(ws, raw) {
        const e = JSON.parse(raw);
        const platform = str(e.platform || 'bridge', 20).toLowerCase();
        if (e.type === 'chat') {
          emit({ type: 'chat', platform, id: str(e.id, 80), user: str(e.user, 40), color: str(e.color, 20), parts: [{ t: 'text', v: str(e.text) }], mod: !!e.mod });
        } else if (e.type === 'alert') {
          emit({
            type: 'alert', platform, kind: str(e.kind, 12), user: str(e.user, 40), months: Number(e.months) || 0,
            tier: str(e.tier, 20), count: Number(e.count) || 0, recipient: str(e.recipient, 40), viewers: Number(e.viewers) || 0,
          });
        } else if (e.type === 'delete' || e.type === 'clear') {
          emit({ type: e.type, platform, id: e.id && str(e.id, 80), user: e.user && str(e.user, 40) });
        }
      },
    });
  }

  /* ---------- Demo mode ---------- */

  const DEMO_USERS = [
    ['null_ptr', 'twitch'], ['segfault_sam', 'kick'], ['vim_enjoyer', 'youtube'], ['0xDEADBEEF', 'x'],
    ['kubectl_karen', 'twitch'], ['rustacean99', 'kick'], ['grep_lord', 'twitch'], ['yaml_victim', 'youtube'],
    ['tmux_tim', 'x'], ['sudo_sandwich', 'twitch'], ['harbor_fan', 'kick'], ['oci_wan', 'youtube'],
  ];
  const DEMO_LINES = [
    'first', 'is this the registry stream?', 'ship it', 'that rebase looked painful', 'works on my machine',
    'what font is that', 'jj > git, change my mind', 'did you just push to main', 'LGTM', 'the CI is red again lol',
    'can you explain the SRT setup later?', 'arch btw', 'why not just use a Makefile', 'that overlay is clean',
    'who needs sleep when you have containers', 'the terminal chat is sick', 'tabs or spaces, settle it',
    'sudo rm -rf node_modules and pray', 'greetings from Chennai', 'how long have you been streaming today?',
    'this is a longer message to show how wrapping behaves when somebody writes a whole paragraph into chat',
  ];
  const pick = (a) => a[Math.floor(Math.random() * a.length)];

  function startDemo(want) {
    let n = 0;
    const chat = () => {
      const [user, platform] = pick(DEMO_USERS);
      emit({
        type: 'chat', platform, id: 'demo' + n++, user, color: '',
        parts: [{ t: 'text', v: pick(DEMO_LINES) }], mod: user === 'sudo_sandwich',
      });
    };
    const ALERTS = [
      { kind: 'sub', platform: 'twitch', user: 'null_ptr', tier: 'tier 1', months: 1 },
      { kind: 'follow', platform: 'kick', user: 'segfault_sam' },
      { kind: 'resub', platform: 'twitch', user: 'kubectl_karen', tier: 'prime', months: 7 },
      { kind: 'gift', platform: 'kick', user: 'harbor_fan', count: 5 },
      { kind: 'member', platform: 'youtube', user: 'vim_enjoyer' },
      { kind: 'raid', platform: 'twitch', user: 'grep_lord', viewers: 128 },
      { kind: 'sub', platform: 'x', user: '0xDEADBEEF' },
    ];
    let a = 0;
    const alert = () => emit({ type: 'alert', ...ALERTS[a++ % ALERTS.length] });

    if (want.chat) {
      for (let i = 0; i < 6; i++) setTimeout(chat, i * 180);
      (function loop() { setTimeout(() => { chat(); loop(); }, 700 + Math.random() * 1900); })();
    }
    if (want.alerts) {
      setTimeout(alert, want.alertDelay ?? 800);
      setInterval(alert, want.alertEvery ?? 8000);
    }
  }

  /* ---------- helpers for the pages ---------- */

  const PLATFORM = {
    twitch: { tag: 'ttv', color: '#b48cff' },
    kick: { tag: 'kck', color: '#53fc18' },
    youtube: { tag: 'ytb', color: '#ff5c52' },
    x: { tag: 'x', color: '#e7e9ea' },
  };
  const platformInfo = (p) => PLATFORM[p] || { tag: String(p || '?').slice(0, 3), color: '#8fb8a2' };

  const NAME_COLORS = ['#7df9aa', '#6be4ff', '#ffd166', '#ff8fab', '#c3a6ff', '#9ef01a', '#ffa94d', '#5eead4', '#f0abfc', '#93c5fd'];

  // Platform colours can be near black; lift them until readable on the dark panel.
  function nameColor(user, given) {
    const m = /^#?([0-9a-f]{6})$/i.exec(given || '');
    if (m) {
      let [r, g, b] = [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16));
      const lum = () => 0.2126 * r + 0.7152 * g + 0.0722 * b;
      for (let i = 0; i < 8 && lum() < 130; i++) {
        r = Math.round(r + (255 - r) * 0.25); g = Math.round(g + (255 - g) * 0.25); b = Math.round(b + (255 - b) * 0.25);
      }
      return `rgb(${r},${g},${b})`;
    }
    let h = 0;
    for (const ch of String(user)) h = (h * 31 + ch.codePointAt(0)) >>> 0;
    return NAME_COLORS[h % NAME_COLORS.length];
  }

  async function start(want) {
    CFG = await loadConfig();
    // ?bg=1 paints a fake scene behind the overlay, for judging the look in a normal browser.
    if (qs.get('bg')) {
      document.documentElement.style.background =
        qs.get('bg') === '1' ? 'linear-gradient(135deg,#1d2b53 0%,#3a2a4f 45%,#7e5a3c 100%)' : qs.get('bg');
    }
    return CFG;
  }

  function connect(want) {
    if (CFG.demo) return startDemo(want);
    connectTwitch(CFG);
    connectKick(CFG);
    connectYouTube(CFG);
    connectBridge(CFG);
    if (!CFG.twitch.channel && !CFG.kick.channel && !CFG.youtube.handle && !CFG.bridge_ws) {
      status('sys', 'no channels in config.json yet (add ?demo=1 to preview)', 'warn');
    }
  }

  window.Overlay = { start, connect, on, emit, qs, platformInfo, nameColor };
})();
