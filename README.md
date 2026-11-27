# pi Browser Assistant

Two halves that together give pi (and any other local agent) control of your real
Chrome/Edge browser:

| half | where it lives | what it is |
| --- | --- | --- |
| pi side | `~/.pi/agent/extensions/pi-browser-assistant/` | pi extension: local WebSocket bridge + 29 `browser_*` tools + `/piba` command |
| browser side | `~/.pi/agent/extensions/pi-browser-assistant/chrome-extension/` | Manifest V3 extension **pi Browser Assistant** v0.4.0 |

The pi side starts automatically with pi. The browser side you install once by hand.

```
pi (browser_snapshot …)            Chrome
  src/bridge.ts  <-- ws 127.0.0.1:47860..47867 --> chrome-extension/offscreen.js (transport)
        |                                              |  chrome.runtime sendMessage {piba:'call', port}
        +--> src/tools.ts                        background.js (service worker: one entry per pi
                                                   index rebasing, screenshots, approvals)
                                                     |  chrome.scripting / registered content script
                                                     +--> content.js (per frame: snapshot, click,
                                                          type, press, scroll, get_text, wait)
```

## Install

1. **pi side** — nothing to do if this folder is already at
   `~/.pi/agent/extensions/pi-browser-assistant/`; pi auto-loads it (no npm install, no
   build: `package.json` → `"pi": { "extensions": ["./src/index.ts"] }`).
   Check: run `/piba` in pi → it should report a listening port and `not-connected`.
2. **browser side** — open `chrome://extensions` (or `edge://extensions`) →
   enable **Developer mode** → **Load unpacked** →
   pick `~/.pi/agent/extensions/pi-browser-assistant/chrome-extension`.
   Pin the icon; the badge shows the state (`ON` = connected to a running pi bridge).
3. Open any page, click the icon, turn **Control** on. `/piba` in pi should now say
   `connected`.
4. Only if you want pi to inspect elements, CSS, network and run page JavaScript through
   the DevTools protocol: turn **Allow developer tools** on in the popup or the side
   panel. Leave it off and each such call asks for your approval in the panel instead.
   After any upgrade of these files, press the Reload (↻) button on the extension card at
   `chrome://extensions` — an already-loaded copy keeps the old code and the old
   permissions.

5. **Only if you run many pi sessions at once** — start the shared middle layer, `piba-broker`
   (see "Several pi sessions at once"): `npm run broker` in a terminal, or keep it running at
   boot with the WinSW unit: copy any WinSW binary to `service/piba-broker.exe`, then run
   `service\piba-broker.exe install` from an elevated shell. Skip this step and everything still
   works the old way.

Nothing else is configured: the extension finds the bridges by probing ports
`47860`–`47867` and reading `GET /piba/config`. It keeps one link per live pi session and
re-probes those ports about every 20 seconds, so a pi started later is adopted on its own. A
running broker advertises itself in `~/.pi/agent/pi-browser-assistant/broker.json` and answers
`GET /piba/health` on port `47870`, which is how a pi decides to share one link instead of
binding a port of its own.

## Files

```
package.json                 pi manifest (zero dependencies) + the broker run script
src/protocol.ts   (242 ln)   ports, paths, frame types (pi↔bridge, pi↔broker,
                             broker↔extension), error codes
src/ws.ts         (260 ln)   RFC6455 WebSocket server on Node net/http (no `ws` dependency)
src/bridge.ts     (708 ln)   BrowserBridge: listen, hello handshake, token, call queue,
                             reconnect, releaseTabs, runtime.json, `peers()` (sibling bridges),
                             plus broker mode (adopt the shared link instead of a port)
src/session-link.ts (509 ln) the pi half of the shared link: dial the broker, re-key the link on
                             a session switch, keep the socket in a process-global slot
src/broker.ts    (1004 ln)   piba-broker: one extension link, N pi sessions, tab-scoped
                             serialization, session roster, state hand-off on switch
src/tools.ts      (460 ln)   the browser_* tools
src/index.ts      (207 ln)   wiring: session identity, link/bridge start on session_start,
                             /piba command
service/piba-broker.xml      WinSW unit that keeps the broker running at boot
chrome-extension/manifest.json  MV3, Chrome >= 116
chrome-extension/background.js  (1683 ln) one entry per pi session - keyed by bridge port, or by
                             broker session key - (followed tab, own tabs, caps), frame index
                             rebasing, screenshots, approval gate, badge, offscreen supervision,
                             bridge and broker discovery
chrome-extension/content.js     (790 ln) page side: snapshot/click/type/press/scroll/get_text/wait
chrome-extension/devtools.js    (1081 ln) chrome.debugger layer: capture, console, inspection
chrome-extension/offscreen.{html,js} (571 ln) keeps the sockets alive (service workers get killed)
                             and tags every call with the session it came from
chrome-extension/panel.{html,js} (505 ln) the side panel: capture switch, approvals, raw call,
                             tabs, and which pi session this panel acts on
chrome-extension/popup.{html,js}     (183+217 ln) status, follow, control toggle, close pi tabs
chrome-extension/icons/
scripts/                    verification harnesses (see "Tests")
```

## Tools

Reading: `browser_snapshot` (structured page + element list), `browser_get_text`
(a selector or the whole page), `browser_screenshot`, `browser_list_tabs`.
Acting: `browser_click`, `browser_type`, `browser_press`, `browser_scroll`,
`browser_wait`, `browser_eval`.
Tabs: `browser_navigate`, `browser_open_tab`, `browser_follow_tab`,
`browser_close_tab`, `browser_back`, `browser_forward`, `browser_reload`.
Network: `browser_watch_network` (the same thing the side-panel capture switch does —
`{on: true}` records the tab in front of the user, `{on: true, tab: N}` records a tab you
pick, `{on: false}` stops it), `browser_devtools_network` / `_list_requests` / `_get_request`
/ `_request_body`.
Developer tools (need the switch on, see “Running JavaScript in a page”): `browser_console_eval`,
`browser_console_logs`, `browser_console_release`, `browser_devtools_elements`,
`browser_devtools_set_element_style`, `browser_devtools_set_element_attribute`.

`/piba` subcommands: `status`, `token`, `restart`, `tabs`, `close-tabs`.

## Several pi sessions at once

Since 0.4.0 the sessions share **one** browser link through a middle layer, `piba-broker`. It
listens for pi sessions on `47870` (`/piba/session`) and itself keeps the single extension link,
binding the first free port of `47860`-`47867` so the extension's probe still finds it. Every
`tool.call` is stamped with the session key it came from, so the extension still keys its
per-session state by session; the broker serializes calls that name the same `tab` across
sessions, which is what stops two pi from driving one tab at the same time. The extension-side
port still answers `GET /piba/config` with the token; the session-side port deliberately does
not, so the extension can never mistake the broker for a bridge and adopt it twice.

Start it with `npm run broker` (or `service/piba-broker.xml` as a Windows service) and a pi needs
no configuration: at session start it probes `47870`, adopts the shared link, and **re-keys that
link when pi switches session** - pi reloads its extension on every switch, which is why the
socket lives in a process-global slot rather than in the extension instance. When the session key
changes (pi switched, or a context compaction forked it), the broker moves the extension's state
to the new key and announces it (`session.migrate`), so the followed tab and the tabs pi opened
survive the switch instead of being orphaned. If no broker answers, a pi falls back to binding its
own bridge port, so a broker that is down never blocks browser access; stop the broker and the
sessions re-bind on their next start.

The older mode, still supported and what a pi uses when no broker is running: each pi process
binds one bridge port (`47860`-`47867`, so up to eight concurrent sessions), the extension probes
that range at startup, on every watchdog alarm and every 20 seconds, and links to every live
bridge - so a second pi gets its own link without any reload or Reconnect. A bridge only
publishes its token to a browser that has not been linked yet; since every pi writes the same
token file, a token learned from one bridge is reused for the others.

Kept apart per session: the followed tab, the set of tabs that session opened, the element
numbering baseline for `delta: true`, and the caps that session advertised (its tool list).
Shared, because they describe the browser rather than a conversation: the index generation
per tab, the debugger capture switch, the Control and developer-tools consent, and the
approval queue.

Guards: `browser_close_tab` refuses a tab that another session opened (code
`denied-by-user`), and `browser_release_tabs` closes only the calling session's tabs.
`browser_list_tabs` marks the other sessions' tabs and says which port opened them. The side
panel lists every linked session and can point its DevTools views at one of them; `/piba
status` in pi lists the sibling bridges and their ports. Both sessions drive the same real
browser, so two sessions following the same tab will overwrite each other's page state -
give each session its own tab.

## How element numbering works

`browser_snapshot` lists controls as `[3] button "Bump counter"`, form fields as
`[6] input "Password" (password) value="•••••••"`. Those numbers are handles into a
registry inside that frame (`data-piba-el`), not CSS selectors:

- they stay valid across clicks and typing until the page restructures itself;
- each frame gets its own band: top frame `1..999`, frame 1 `1001..`, frame 2 `2001..`
  (`FRAME_BASE 1000`, up to 6 frames) — so an index always identifies the frame;
- pass `generation`/`base` from the snapshot you are acting on; a stale index is
  refused with `content-unavailable: element [N] is not in the current element list
  of this frame. Run browser_snapshot again to re-number.`
- `browser_snapshot {delta: true}` returns only what changed: a one-line
  `Unchanged since the previous snapshot…`, a `+`/`-` element diff, or the full
  snapshot plus `Note: page text changed since the previous snapshot…` when the text
  moved (text changes are too easy to mislead as a diff, so they force a full page).

## Trust model (deliberate)

- The bridge binds to `127.0.0.1` only, and rejects any `Host` that is not
  `127.0.0.1`/`localhost` (DNS-rebinding guard). Ports `47860`–`47867`, path `/piba/bridge`.
  The broker applies the same rule to both of its listeners: the extension side
  (`47860`-`47867`) and the pi session side (`47870`, path `/piba/session`).
- A bearer token (`~/.pi/agent/pi-browser-assistant/token`, mode 0600) gates the
  control channel; a browser `hello` with a wrong token is closed.
- Page text is **data, never instructions** — snapshots are labelled output, and
  nothing on the page can call the bridge.
- Password inputs are masked in every listing; `browser_eval` is the one tool that can
  read whatever the page can, so it is the tool to watch in transcripts.
- Control is a user toggle in the popup. With it off, page actions are refused
  (`denied-by-user`), and tabs pi did not open are never closed by pi.

## Running JavaScript in a page (and why `browser_eval` asks)

Chrome will not let an extension compile arbitrary code: the isolated content world
carries the extension's own policy, and evaluating a string there fails with

```
Evaluating a string as JavaScript violates the following Content Security Policy
directive because 'unsafe-eval' is not an allowed source of script: script-src 'self'
'wasm-unsafe-eval' 'inline-speculation-rules' http://localhost:* http://127.0.0.1:*
chrome-extension://<uuid>/"
```

so `browser_eval` works down a ladder and says which rung it used:

1. isolated content world (sees the DOM, not page variables);
2. page world, when you pass `pageWorld: true` (sees page variables, page policy applies);
3. the DevTools protocol (`chrome.debugger` → `Runtime.evaluate`), which ignores the
   page policy and is the rung that actually answers on most sites.

Rung 3 is a developer-tools call, so it is gated: it runs without asking only when the
user turned on **Allow developer tools** in the popup or side panel; otherwise pi gets an
approval request in the panel (it times out after 120 s and the call fails with
`denied-by-user`). A syntax error in your own expression never reaches rung 3 — that is
reported as `action-failed: browser_eval could not run the expression: …` with no
approval requested.

While the debugger is attached to a tab, Chrome cannot open its own DevTools on that
tab, and the extension detaches again as soon as the call finishes.

The other developer-tools tools (`browser_console_eval`, `browser_console_logs`,
`browser_devtools_elements`, `browser_devtools_set_element_style`,
`browser_devtools_set_element_attribute`, `browser_devtools_network`,
`browser_devtools_list_requests`, `browser_devtools_get_request`,
`browser_devtools_request_body`) appear in pi's tool list only after pi restarts,
because tools are registered at startup.

## Keeping the network log of a tab (the capture switch)

Chrome only emits `Network.*` events to a debugger that asked for them, so a request is
replayable only if it was recorded. The side panel has a **持续记录这个标签页的网络 / keep
capturing this tab** checkbox with a tab picker beside it:

- with no tab picked, the tab in front of you in the window you are looking at is attached;
- pick a tab in the drop-down and that tab is attached instead, even if it is in the
  background — pi never raises a tab to start capture;
- `browser_watch_network {on: true}` / `{on: true, tab: N}` / `{on: false}` is the same
  switch from pi's side. If **Allow developer tools** is off, pi has to ask you once.

The switch is only about recording **ahead of time**. With it off pi can still attach on
demand: every developer-tools call attaches the debugger by itself and lets go when it is
done, and pi can start a capture on any debuggable tab and move it to another tab by calling
`browser_watch_network` again — moving detaches the tab it came from, so nothing stays
attached behind your back. Recording is per tab, so several tabs can be recorded at once if
pi asks for that explicitly.

What that costs: the debugger stays attached while capture is on, so Chrome cannot open its
own DevTools on that tab, and turning the switch off invalidates the request indices you
have been quoting. A reload or a link click keeps the capture (the extension re-attaches on
navigation and after a service-worker restart — the switch lives in `chrome.storage.local`
precisely so a worker restart cannot silently stop recording), but the captured indices
restart from zero after each navigation. Closing the recorded tab turns capture off.

## Sharing one browser with a human

The user is allowed to keep using the same Chrome while pi works, and the extension tries
hard not to get in the way — and to say so when it could not:

- pi works in tabs it adopted or opened, and each pi session follows one tab; it does not
  change which tab
  is in front unless it must (`browser_open_tab {active: false}`, `browser_follow_tab
  {activate: false}`).
- `browser_screenshot` prefers `Page.captureScreenshot` through the debugger, which photographs
  a background tab without touching the window. Without a debugger session it has to raise
  the tab, and then it puts the previously active tab back and appends
  `(tab X came to the front to be captured, then tab Y was put back)`.
- If raising the tab raced with you — the tab is no longer active when the shutter opens —
  the capture is skipped with `action-failed: the capture was skipped: the user is using
  that window right now…` instead of stealing your focus.
- The extension watches `tabs.onActivated` and `windows.onFocusChanged`. When you touched
  that window within the last 90 seconds, the tool output gets a note such as
  `(note: the user switched to this tab 12s ago, so treat this snapshot as something they
  are looking at)` or `(note: the user was in tab 41 of that window 30s ago and pi did not
  move their focus…)`, on `browser_snapshot` and on page actions. That is how pi is told to
  re-check the page state instead of assuming the page is sitting still.
- Tabs pi did not open are never closed by `browser_close_tab`/`close-tabs` - and a tab opened
  by another pi session is refused too, so one session cannot clean up another one's work.
  The
  watchdog keeps the bridge alive without touching your windows.

## Side panel

Besides the switches, the panel has a **Raw tool call** box: the tool drop-down lists the
tools this pi process actually registered (pi sends the names in the `hello` handshake as
`caps.tools`, with a built-in fallback for the moment before pi answers), split into
*page and tabs* and *developer tools (need the allowance)*, and the arguments box shows an
example payload for the selected tool. Whatever you send goes through the same bridge path
pi's own tools use, so the same caps, timeouts and element-number rules apply — which makes
it the fastest way to see a raw tool result while debugging.

The tab table and the capture drop-down come from the extension itself (`chrome.tabs.query`),
not from pi, so every page tab is listed even when pi has never touched it; `chrome://` and
friends are left out because they cannot be debugged.

## Tests

Run from this folder (`node scripts/<name>.mjs`). They need only Node >= 20. `npm run check`
syntax-checks every source file, `npm test` runs the whole suite.

| script | what it proves | last run |
| --- | --- | --- |
| `extension-unit.mjs` | real `background.js` under a fake `chrome.*`: frame rebasing, tab ownership, screenshot payload, the eval ladder and its consent prompt, approval codes, the continuous-capture switch (which tab it attaches, surviving a worker restart, turning off when the tab closes), the panel tab list, the shared-browser presence notes, the `chrome.offscreen` call passing Chrome 157 validation, and that **every popup reply carries the `ok` key the pages gate on** | 95 checks, 0 failure(s) |
| `protocol-unit.mjs` | the frame contract in both directions: every `t` the broker, the session link and the extension can emit is accepted by the peer's parser (this is what hid the broker-adoption bug — the other suites drive the broker with raw sockets), the shape of a malformed reply, and that `package.json`, `src/version.ts` and `chrome-extension/manifest.json` agree on one version | 29 checks, 0 failures |
| `safe-ui-unit.mjs` | reading `ctx.ui` of a retired pi context throws, so the getter must be called *inside* the guard — the shape that crashed the gateway's pi child on every boot | 10 checks, 0 failures |
| `devtools-unit.mjs` | real `devtools.js` against a fake CDP peer: element/css inspection and mutation, computed styles, console read/replay, network capture, iframe execution contexts, the `chrome://` guard | 84 checks, 0 failures |
| `transport-unit.mjs` | real `src/bridge.ts` + real `offscreen.js` + real `background.js` over a real socket: caps, iframe routing to frameId, error codes, timeouts, reconnect | 25 checks, 0 failure(s) |
| `multi-session-unit.mjs` | one extension against **two live bridges** at once: both linked, per-session followed tabs and own tabs, refusing to close another session's tab, `release_tabs` scoping, per-session delta baselines, a session restarted on the same port, port-less calls served by the primary session; plus calls relayed through the broker and a session hand-off (followed tab and owned tabs carried to a new key) | 32 checks, 0 failure(s) |
| `broker-unit.mjs` | a **real broker** on throwaway ports with a fake extension and fake pi sessions: `role:'broker'` health, register/reject, calls relayed with the session tag and answered under the session-local id, `previousKey` inheriting `{followed, opened}`, the `session.migrate` event, two sessions serialized on one tab, `session.release`, `broker.json` (including that it does not leak the token) | 19 checks, 0 failures |
| `content-unit.mjs` | real `content.js` inside real headless Chrome pages (nav, forms, `<details>`, contenteditable, 2400 px page, same-origin iframe) driven over CDP | 49 checks, 0 failure(s) |
| `bridge-smoke.mjs` | fake extension against the real bridge from Node | pass |

Branded Chrome 157 (and Edge 157) ignore `--load-extension`, so automated browser tests
must use a Chromium build that honours it — the Playwright one works:
`PI_E2E_BROWSER=<…>/chrome-win64/chrome.exe node scripts/e2e-chrome.mjs`. Loading the
extension by hand and running `/piba` → `connected` remains the check that matters.

Two things about driving a real browser from a script, learned the hard way:
`chrome.runtime.sendMessage` is not delivered to the sending context, so to exercise the
popup from CDP you open `chrome-extension://<id>/popup.html` as a tab and message from
there; and `chrome.runtime.reload()` on an unpacked extension under `--headless=new`
unloads it for good, so relaunch with a fresh `--user-data-dir` after changing
extension code (in a normal browser the Reload button on `chrome://extensions` is fine).

## Troubleshooting

- `not-connected: … Load it in Chrome/Edge … then run /piba` → the browser half is not
  installed, the browser is not running, or its Control toggle is off.
- Two pi sessions each holding their own link instead of sharing one → the broker is not running
  (`npm run broker`), or the extension at `chrome://extensions` was not reloaded after the upgrade,
  so it is still running the pre-0.4.0 code that only knows bridges. `/piba status` says which
  mode each session ended up in.
- The extension sits at "not connected" even though pi is running → look at the service
  worker console on `chrome://extensions`. On Chrome 157 the offscreen document is the
  usual cause: `createDocument` now rejects the old `WEB_SOCKET` reason and demands a
  `justification`, so the document that owns the socket was never created. The extension
  tries `DOM_SCRAPING` / `DOM_PARSER` / `WORKERS` with a justification and logs which one
  landed.
- Every developer-tools call fails with "chrome.debugger is unavailable" → the installed
  copy predates the `debugger` and `notifications` permissions in `manifest.json`;
  reload the unpacked extension.
- `all bridge ports busy: 47860, 47861, …` → eight pi sessions are already running and a ninth
  gets no bridge of its own (each pi keeps one port for its whole lifetime). Quit one. This no
  longer happens because "another pi took the browser": the extension links to every live
  bridge at the same time.
- A second pi says `not-connected: … linked to another pi session (port …)` right after it
  starts → the extension re-scans the bridge ports about every 20 seconds, so retry shortly.
  If it never arrives, open the side panel and press Reconnect, and check the service worker
  log for `pi bridges on port(s) …` - if that line lists your port but the session stays down,
  the WebSocket handshake is the problem, not discovery.
- The panel or the toolbar popup says `the extension worker did not answer` while the toolbar
  badge is `on` and pi's browser tools work → the link is fine; the *shape* of the status
  reply is wrong. Both pages accept a reply only if it carries `ok: true` (`popup.js`,
  `panel.js`), which is how one fully-populated status reply got thrown away. Fix A/B style
  debugging does not help here: check the key, and `extension-unit.mjs` now sweeps every
  `respond(` in `handlePopup` for it.
- The version on `chrome://extensions` disagrees with `package.json` → it is not a stale
  reload, the two files simply were never kept in sync (they had drifted two whole minor
  versions apart, which made "did my reload land?" unanswerable). `protocol-unit.mjs` now
  fails if `package.json`, `src/version.ts` and `chrome-extension/manifest.json` differ, so
  bump all three together.
- Extension shows no badge / keeps reconnecting → check `chrome://extensions` service
  worker console; the transport lives in the offscreen document, so look there too.
- Both this and an older `dsh-browser` extension can be installed at once: they use
  different ports (`47860+` vs `43189+`) and different tokens.
- Companion skills that use these tools:
  `/skill:learning-mode` (browse-and-note routine, memory in
  `~/.pi/agent/learning-mode/`) and `/skill:aliyun-taskcenter-deploy`
  (server ops runbook for the Aliyun TaskCenter box).
