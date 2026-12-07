# Stream overlays

Two OBS browser sources, both 1920x1080 with a transparent background.

- `chat.html` shows live chat as a terminal session.
- `alerts.html` plays a five second terminal takeover when someone subscribes, gifts, becomes a member or raids. Alerts queue, and the page is fully transparent between them.

Served from this directory by `stream-overlays.service` (user unit) on `http://192.168.0.5:8787`.

## Preview

Open these in any browser. `bg=1` paints a fake scene behind the overlay so the transparency is easier to judge. Leave it off in OBS.

- http://192.168.0.5:8787/chat.html?demo=1&bg=1
- http://192.168.0.5:8787/alerts.html?demo=1&bg=1
- http://192.168.0.5:8787/alerts.html?test=sub&user=someone&platform=twitch fires one alert. `test` takes `sub`, `resub`, `gift`, `member`, `follow` or `raid`, and `months`, `tier`, `count` and `viewers` fill in the detail line.

Screenshots of demo mode are in `preview/`.

## Channels

Put the handles in `config.json` and refresh the browser sources. Nothing else holds a channel name.

```json
"twitch":  { "channel": "yourhandle" },
"kick":    { "channel": "yourslug" },
"youtube": { "handle": "yourhandle" }
```

`?twitch=name`, `?kick=name` and `?youtube=handle` on the URL override the file, which is handy for testing against a busy channel.

The rest of `config.json` is layout: `chat.position` (`bottom-left`, `bottom-right`, `top-left`, `top-right`), `chat.width`, `chat.height`, `chat.font_size`, `chat.opacity`, `alerts.position` (`center`, `top`, `bottom`), `alerts.duration_ms`, and `alerts.kinds` to switch alert types off. `ignore_users` hides bots and `hide_commands` hides messages that start with `!`.

## Chat themes and placement

`chat.html?theme=<name>` gives the chat panel the look of one of the designs in `designs/`: `phosphor`, `branch`, `blueprint`, `greenbar` or `automata`. The page loads `designs/<name>/chat.css`, the same sheet the gallery mock uses, and then `chat-themes.css`, which styles what only the real chat has, such as status lines, alert lines and emotes. A theme sets its own text size, panel colour and name colours, so `chat.font_size`, `chat.opacity` and the platform name colours are ignored while one is active, and the header reads `chat` in place of `chat.title`. Without `theme`, or with a name that has no sheet, the panel keeps the terminal look.

`phosphor` is a bare console. It has no window dots, title bar or shell prompt. The header is a status strip with the tty name, `link` as connected platforms out of configured ones (amber when some are down, red when none are up, `sim` in demo mode), `msg` as the number of chat messages since the page loaded and `rx` as the bytes of chat text received. Every line starts with a four digit hex sequence number. Status lines are written as log lines: `[ OK ] uplink kick/bupd`, `[WARN] youtube: no carrier, retrying`, and `[FAIL]` in red when a link that was up drops or the relay cannot be reached. Alerts are `[ !! ]` lines. Moderators get an amber `#` after the name where everyone else gets `>`. The line height is fixed at 23px so that the 320px panel shows whole lines.

`branch` sets the name in bold colour with a chevron after it and the message in plain body text. Its status lines put the platform in the place of the name.

`chat.show_tag` set to `false` removes the platform tag from chat lines in every theme and in the default look. Status lines still name the platform.

The panel can also be placed from the URL, which wins over `config.json`, so each OBS scene can carry its own browser source URL. `pos` takes `top-right`, `top-left`, `bottom-right` or `bottom-left`, and `w`, `h` and `margin` are pixels. For an exact spot pass `x` and `y` as the top left corner in 1920x1080 scene coordinates along with `w` and `h`. When `x` or `y` is present `pos` is ignored. `fs` sets the text size in pixels, with or without a theme. The rectangles in `designs/designs.js` give these URLs:

- http://192.168.0.5:8787/chat.html?theme=phosphor&x=1352&y=84&w=500&h=320
- http://192.168.0.5:8787/chat.html?theme=blueprint&x=1568&y=124&w=304&h=540
- http://192.168.0.5:8787/chat.html?theme=greenbar&x=1532&y=60&w=304&h=516
- http://192.168.0.5:8787/chat.html?theme=automata&x=1616&y=40&w=264&h=560
- http://192.168.0.5:8787/chat.html?theme=branch&x=1508&y=26&w=390&h=300

Add `demo=1&bg=1` to any of them to preview in a browser. Screenshots are in `preview/chat-theme-*.png`.

## What each platform gives without a login

| Platform | Chat | Alerts | How |
| --- | --- | --- | --- |
| Twitch | yes | sub, resub, gift, raid | anonymous IRC over websocket |
| Kick | yes | sub, resub, gift, host | guest token and websocket, relayed by `serve.py` |
| YouTube | yes | new member, member milestone, gifted memberships | public live chat polling, relayed by `serve.py` |
| X | no | no | no public route, see below |

Kick retired the public Pusher key that older overlays used. It now gives each viewer a short lived guest token for a Centrifugo websocket, and that websocket refuses pages served from anywhere but kick.com. A browser source therefore cannot connect on its own. `serve.py` connects as an anonymous viewer and relays the events to the pages at `/kick/events`. No account is involved, but none of this is a documented API, so it can break without notice. When it does, the chat panel prints `[kick] not connected, retrying`. The supported route is Kick's developer API, which needs an app and OAuth that are yours to set up.

Follower alerts are not wired to a live source. Twitch only reports follows through EventSub with the channel owner's token, and Kick's public feed carries a follower count without names. The `follow` alert style exists and can be fed through the bridge.

YouTube has no anonymous chat socket. The watch page of a live video polls `youtubei/v1/live_chat/get_live_chat` with a continuation token that is printed in the page for every logged out viewer, and `serve.py` does the same. It opens `youtube.com/@handle/live` to find the current live video, switches to the "Live chat" view so nothing is filtered, waits between polls for as long as YouTube asks its own page to wait, and relays the events to the pages at `/youtube/events`. That makes YouTube chat a few seconds slower than Twitch. Messages that were already in chat when the relay joined are skipped. Super chats show up as chat lines with the amount in front. New members, member milestones and gifted memberships become alerts.

No account, key or cookie is involved, and like the Kick route this is not a documented API, so it can break without notice. While the channel is offline the chat panel prints `[youtube] not connected, retrying` once and the relay checks again every minute. If YouTube answers with a consent page or a bot check, the relay does not try to get past it. It logs the reason to the service journal and stays quiet for fifteen minutes. The supported route is the YouTube Data API (`liveChatMessages`), which needs an API key from a Google Cloud project. Plain subscriber names are only available to the channel owner over OAuth.

X has no public chat API for live streams. Reading it would mean using your logged in session, so it is left out.

## Bridge

For X or another platform later, run anything that can speak websocket and set `bridge_ws` in `config.json`, for example `ws://192.168.0.5:8790`. Each message is one JSON object:

```json
{"type": "chat", "platform": "x", "user": "someone", "text": "hello"}
{"type": "alert", "kind": "sub", "platform": "x", "user": "someone"}
```

## Adding the sources to the laptop OBS

Run on the laptop with OBS stopped. The script backs up `Untitled.json`, adds two browser sources named `Overlay Chat` and `Overlay Alerts`, and places them full canvas and locked on top of the scenes `recieve`, `cam`, `screen` and `Main`.

```sh
curl -s http://192.168.0.5:8787/add-to-obs.sh | DRY_RUN=1 sh   # show the result, change nothing
curl -s http://192.168.0.5:8787/add-to-obs.sh | sh
```

`OVERLAY_SCENES=recieve,cam` picks different scenes. To undo, stop OBS and copy the `Untitled.json.before-overlays-*` backup over `Untitled.json`.

## Server

```sh
systemctl --user status stream-overlays
systemctl --user restart stream-overlays
```

It binds to 192.168.0.5 only. `OVERLAY_BIND` and `OVERLAY_PORT` change that. Kick and YouTube chat stop if this service is down, because their relays live in it. Twitch keeps working either way.

## Background and frame

`background.html` is an opaque 1920x1080 backdrop for the bottom of a scene: columns of syntax coloured code drift upward over a slowly moving dot grid. Only CSS transforms animate, so it costs no script time after load. `speed` and `opacity` are multipliers with a default of 1, `grid=0` hides the dots and `seed` changes the layout.

- http://192.168.0.5:8787/background.html

`frame.html` is a transparent 1920x1080 page that draws a rounded border with two lights travelling around it. The border sits outside the rectangle you give it, so the inside stays transparent. Pass one rectangle as `x`, `y`, `w`, `h`, an optional radius `r` (default 14) and an optional `label`, which becomes a small tab on the frame. Pass several as `rects=x,y,w,h,r,label;x,y,w,h,r,label`. `t` is the border thickness (default 3), `speed` is the seconds per lap (default 8), `glow=0` drops the outer glow, `tab` moves the label (`tl`, `tr`, `bl`, `br`), and `c1` and `c2` take hex colours without the `#`. `bg=1` paints a backdrop for previewing.

- http://192.168.0.5:8787/frame.html?x=12&y=33&w=1896&h=1014&r=14&label=screen

Each `designs/<name>/frame.html` also takes `fit=1`, which ignores `x`, `y`, `w` and `h` and frames a single rectangle that is the page inset by `pad` pixels (default 40) on every side, so the OBS browser source Width and Height set the size of the frame and `r` and `label` still work. The frame is redrawn at the new size whenever the page is resized, so nothing is stretched, and the inside of the rectangle stays transparent.

- http://192.168.0.5:8787/designs/phosphor/frame.html?fit=1

## Ticker

A strip along the bottom of the stream that says what is happening right now. You run it from inside OBS and never have to touch a file.

Add it once as a browser source named Ticker, with this URL, Width 1920 and Height 44, and put it at the bottom of the canvas. In every other scene use Add Existing so all scenes share the same source. Heights from 32 to 64 work and the text size follows the height.

- http://192.168.0.5:8787/ticker.html

The look follows the scene. When the name of the current scene contains `phosphor`, `branch`, `blueprint`, `greenbar` or `automata`, the strip takes that design, and on any other scene it takes the plain terminal look. It changes the moment you switch scenes. To pin one look regardless of scene, add `?theme=branch` to the URL.

To change the text, add the control panel as a dock: View, Docks, Custom Browser Docks, give it the name Ticker and the URL below. It shows what is on air. Write one item per line, then press Apply or Ctrl+Enter. The strip picks the new text up within ten seconds: what is on screen keeps scrolling and the new text follows it in from the right. Clear empties the ticker and hides the strip until you apply text again. The slider sets the scroll speed and saves when you let go. The line beside the buttons says `saved` with the time, `not saved yet` while you have changes, or the reason if saving failed. A line written as `next: something` shows `next` as a small tag in front of the item.

- http://192.168.0.5:8787/ticker-control.html

You can also type the text into the Custom CSS box in the Properties of the Ticker source. Add the block below under what is already in the box, with one line for what is on now and one for what comes next, which gets the `next` tag. Either line can be left out, and a `|` inside the quotes makes several items. The strip picks an edit up within a second without reloading, and while either line has text it wins over the URL and the dock. Delete the lines to go back to the dock. `--ticker: "first item | second item";` is a plain list for when you want neither, and `--ticker-speed: 70;` and `--ticker-label: "NOW";` are optional.

```css
:root {
  --now: "reading the Valve handbook";
  --next: "SCIM from scratch";
}
```

The other way is the source URL. Open the Properties of the Ticker source and add `?text=first item|second item`. While `text` is in the URL it wins over the dock, so remove it to go back to the dock.

More URL options: `speed` is pixels per second and wins over the slider (the default is 70), `label` is the fixed word at the left (default `NOW`, and `label=` removes it), `fs` forces a text size in pixels, `poll` is the seconds between reads and `bg=1` paints a backdrop for previewing in a browser. Screenshots are in `preview/ticker-*.png`.

The dock saves through `/ticker` on the overlay server, which writes `ticker.txt` in this directory, one item per line, with `#` lines ignored and an optional `# speed: 90` line. Editing that file by hand works too. Only this machine can save, the text is limited to 2000 characters and it is always shown as plain text. The strip costs very little: one element moves, with a transform animation, and script runs only when the text, the scene or the size changes.

## Starting soon and signal cut

Two full screen scenes, both opaque. Add each one as a browser source in a scene of its own, Width 1920 and Height 1080, and leave the two shutdown and refresh checkboxes in the source properties off. Each page starts again from zero when its scene goes on air and stops working while it is off air, so the countdown begins the moment you switch to it.

- http://192.168.0.5:8787/starting.html
- http://192.168.0.5:8787/signal.html

`starting.html` is the screen for before the stream. It shows a headline, a large countdown, the first four ticker items under the word tonight, subsystem checks that complete and start over with different names, a boot log and a strip of cells that keeps growing. The tonight lines are the same text the ticker shows, so whatever you type in the dock appears here within ten seconds. When the countdown reaches zero the headline changes to GOING LIVE and a clock counts up from there, and the page keeps running until you switch scenes.

`signal.html` is the screen for when something breaks. It is the middle of the Tear stinger held for as long as the scene is up: the frame eaten by dark blocks with magenta, cyan, lime and a little red, tear bars with offset colour channels, and the black SIGNAL//CUT card in the centre with its type split into red, green and blue. A tab on the card counts the time since you switched to it, a strip under the card says the stream is still live and will be right back, and a note from you appears below that if you set one. The picture changes 16 times a second and only in parts, a few blocks, one band or one bar at a time, with a larger tear every few seconds. It never flashes the whole frame: over a measured minute the mean brightness stayed between 14 and 25 percent and moved by at most 3 percent from one step to the next.

Both are run from the Scenes section at the bottom of the Ticker dock (`ticker-control.html`). The number is the length of the starting soon countdown in minutes. Changing it saves when you leave the field and the page on air adjusts without starting over. Restart countdown saves the minutes and starts the countdown again from the top, which is also the way back from GOING LIVE. The text field is the note on the signal cut screen: type it, press Set note or Enter, and it appears on the scene within three seconds, even while the scene is on air. Clear removes it. The line beside the word Scenes says what was saved and when, or why it was not.

The source URL can set the same things and wins over the dock. On `starting.html`, `mins=10` fixes the countdown length, `at=21:30` counts down to that time on the clock in place of a length, and `title=BACK SOON` replaces the headline, which makes a break screen out of the same page. On `signal.html`, `msg=swapping a cable` shows that line in place of the dock note and `title` replaces the headline. On either page `seed=anything` repeats one run exactly.

The dock saves through `/scenes` on the overlay server, which writes `scenes.json` in this directory. The rules are the ones `/ticker` has: only this machine can save, the note is limited to 140 characters and it is always shown as plain text. The shared look and code are in `scenes.css` and `scenes.js`. `starting.html` runs one timer five times a second for its text and steps one small canvas about ten times a second, and everything else that moves is a transform. `signal.html` uses only `scenes.js` and draws one full-size 2D canvas once per step, 16 times a second, and not at all while the scene is off air. Screenshots are in `preview/starting-*.png` and `preview/signal-glitch-*.png`; the `preview/signal-*.png` files without glitch in the name show the earlier dashboard version.
