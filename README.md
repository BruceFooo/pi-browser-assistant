# pi Browser Assistant

English | [中文](README.zh-CN.md)

Two halves that together give pi (and any other local agent) control of your real
Chrome/Edge browser:

| half | where it lives | what it is |
| --- | --- | --- |
| pi side | `~/.pi/agent/extensions/pi-browser-assistant/` | pi extension: a shared browser link (`src/bridge.ts` over the broker) + 29 `browser_*` tools + `/piba` command |
| middle layer | `src/broker.ts` (`npm run broker`, or `service/piba-broker.xml`) | `piba-broker`: keeps the one browser link and multiplexes every pi onto it |
| browser side | `~/.pi/agent/extensions/pi-browser-assistant/chrome-extension/` | Manifest V3 extension **pi Browser Assistant** v0.8.0 |

The pi side starts automatically with pi. The browser side you install once by hand —
see [INSTALL.md](INSTALL.md).

```mermaid
flowchart TB
    subgraph PIS["pi sessions (N at once, each its own process)"]
        TOOLS["src/tools.ts<br/>29 browser_* tools + /piba command"]
        BRIDGE["src/bridge.ts BrowserBridge<br/>call queue, no browser state"]
        SLINK["src/session-link.ts<br/>dials the broker, registers this pi's key"]
        TOOLS --> BRIDGE --> SLINK
    end
    subgraph BROKER["piba-broker — src/broker.ts (hard dependency, one process)"]
        BSES["listener :47870 /piba/session<br/>one ws per pi process"]
        BEXT["listener :47860..47867 /piba/bridge<br/>the ONE extension link"]
        BSES -- "serialize calls naming the same tab" --> BEXT
    end
    subgraph CHROME["Chrome / Edge — pi Browser Assistant extension"]
        OFF["offscreen.js<br/>keeps the socket alive (workers get killed)"]
        BG["background.js — THE browser state:<br/>followed tab, pi-owned tabs,<br/>element generations, approvals, badge"]
        DT["devtools.js (chrome.debugger):<br/>capture, console, inspect, network"]
        CT["content.js (per frame):<br/>snapshot, click, type, press,<br/>scroll, get_text, wait"]
        UI["panel.js / popup.js:<br/>capture switch, approvals, raw call"]
        OFF -- "chrome.runtime.sendMessage" --> BG
        BG --> CT
        BG --> DT
        UI -.-> BG
    end
    SLINK -- "ws 127.0.0.1:47870 /piba/session<br/>(bearer token, loopback only)" --> BSES
    BEXT -- "ws 127.0.0.1:47860..47867 /piba/bridge<br/>(the extension finds the broker by probing)" --> OFF
```

```
pi (browser_snapshot …)                          Chrome
  src/tools.ts -> src/bridge.ts -> src/session-link.ts
        |  one ws per pi process: 127.0.0.1:47870 /piba/session
        +--> src/broker.ts  piba-broker: one extension link, N pi multiplexed over it
              |  ws 127.0.0.1:47860..47867 /piba/bridge
              +--> chrome-extension/offscreen.js (transport: keeps the socket alive)
                     |  chrome.runtime sendMessage {piba:'call', session}
                     +--> chrome-extension/background.js (service worker: THE browser state -
                        one followed tab, one set of pi-owned tabs, element generations -
                        plus index rebasing, screenshots, approvals, badge)
                        |  chrome.scripting / registered content script
                        +--> content.js (per frame: snapshot, click, type,
                             press, scroll, get_text, wait)
```

## Install

1. **pi side** — nothing to do if this folder is already at
   `~/.pi/agent/extensions/pi-browser-assistant/`; pi auto-loads it (no npm install, no
   build: `package.json` → `"pi": { "extensions": ["./src/index.ts"] }`).
   Check: run `/piba` in pi → it should report the broker link and `no extension linked yet`
   (or `browser: linked` once Chrome is set up). If it says `piba broker not running`, start it
   (step 5) - without the broker there is no browser link at all.
2. **browser side** — open `chrome://extensions` (or `edge://extensions`) →
   enable **Developer mode** → **Load unpacked** →
   pick `~/.pi/agent/extensions/pi-browser-assistant/chrome-extension`.
   Pin the icon; the badge shows the state (`ON` = the extension link is up and some pi can use it).
3. Open any page, click the icon, turn **Control** on. `/piba` in pi should now say
   `connected`.
4. Only if you want pi to inspect elements, CSS, network and run page JavaScript through
   the DevTools protocol: turn **Allow developer tools** on in the popup or the side
   panel. Leave it off and each such call asks for your approval in the panel instead.
   The popup and the side panel also have a **Trusted input** switch: it routes the four
   interaction tools' clicks, typing and scrolling through the debugger as real
   (`isTrusted: true`) events. It requires **Allow developer tools** and is off by default.
   After any upgrade of these files, press the Reload (↻) button on the extension card at
   `chrome://extensions` — an already-loaded copy keeps the old code and the old
   permissions.

5. **The broker** — the middle layer `piba-broker` is not optional (see "Several pi sessions at
   once" and `docs/adr/0001-broker-is-a-hard-dependency.md`): run `npm run broker` in a terminal,
   or keep it running at boot by copying any WinSW binary to `service/piba-broker.exe` and running
   `service\piba-broker.exe install` from an elevated shell. Without it pi has no browser: the
   tools report how to start it and the link appears on its own once it runs.

Nothing else is configured: the extension finds the broker by probing ports `47860`–`47867` and
reading `GET /piba/config`, keeps its one link alive in the offscreen document, and re-probes about
every 20 seconds, so a broker restarted underneath it is found again on its own. A running broker
advertises itself in `~/.pi/agent/pi-browser-assistant/broker.json` and answers `GET /piba/health`
on port `47870`, which is how a pi joins the shared link instead of trying to own a browser.

## Files

```
package.json                 pi manifest (zero dependencies) + the broker run script
src/protocol.ts   (291 ln)   ports, paths, frame types (pi↔broker, broker↔extension), caps,
                             error codes
src/ws.ts         (260 ln)   RFC6455 WebSocket server on Node net/http (no `ws` dependency)
src/bridge.ts     (365 ln)   BrowserBridge: what the pi tools call. One shared link per process,
                             call queue, caps, releaseTabs, and the message pi gets when the
                             broker is down. It binds no port and holds no browser state.
src/session-link.ts (673 ln) the pi half of the shared link: dial the broker, register this pi's
                             key, keep the socket in a process-global slot
src/broker.ts    (882 ln)    piba-broker: one extension link, N pi sessions, tab-scoped
                             serialization, session roster
src/tools.ts      (466 ln)   the browser_* tools
src/index.ts      (194 ln)   wiring: session key for attribution, link start, /piba command
service/piba-broker.xml      WinSW unit that keeps the broker running at boot
chrome-extension/manifest.json  MV3, Chrome >= 116
chrome-extension/background.js  (1639 ln) THE browser state: one followed tab (and who followed
                             it), one set of pi-owned tabs, element generations - plus frame index
                             rebasing, screenshots, approval gate, badge, offscreen supervision,
                             broker discovery, and one record per pi connection (caps only)
chrome-extension/content.js     (790 ln) page side: snapshot/click/type/press/scroll/get_text/wait
chrome-extension/devtools.js    (1081 ln) chrome.debugger layer: capture, console, inspection
chrome-extension/offscreen.{html,js} (571 ln) keeps the one socket alive (service workers get
                             killed) and tags every call with the pi that sent it and its caps
chrome-extension/panel.{html,js} (478 ln) the side panel: capture switch, approvals, raw call,
                             tabs, and how many pi share this browser
chrome-extension/popup.{html,js}     (183+226 ln) status, follow, control toggle, close pi tabs
chrome-extension/icons/
GLOSSARY.md                  the project's own words (Browser state, Followed tab, pi-owned tab,
                             Broker, Caps, Delta baseline) and the words it refuses
docs/adr/0001-*.md           why the broker is a hard dependency
docs/adr/0002-*.md           why the browser state is one, not one per pi session
scripts/                    verification harnesses (see "Tests")
```

## Tools

Reading: `browser_snapshot` (structured page + element list), `browser_get_text`
(a selector or the whole page), `browser_screenshot`, `browser_list_tabs`.
Acting: `browser_click`, `browser_type`, `browser_press`, `browser_scroll`,
`browser_wait`, `browser_eval`.
The four interaction tools also take a `trusted` parameter: `trusted: true` sends real
(`isTrusted: true`) input through the debugger — see “Trusted input”.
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

One middle layer, `piba-broker`, owns the browser. It listens for pi on `47870` (`/piba/session`)
and itself keeps the single extension link, binding the first free port of `47860`-`47867` so the
extension's probe still finds it. Every `tool.call` is stamped with the key of the pi that sent it,
and that stamp is used for attribution and for that caller's snapshot budget and delta baseline -
never as a scope. The broker serializes calls that name the same `tab` across pi, which is what
stops two pi from driving one tab at the same time. The extension-side port answers
`GET /piba/config` with the token; the session-side port deliberately does not, so the extension
can never mistake the broker for a bridge and adopt it twice.

Start it with `npm run broker` (or `service/piba-broker.xml` as a Windows service) and a pi needs no
configuration: at session start it probes `47870` and joins the shared link. The socket lives in a
process-global slot rather than in the pi extension instance because pi reloads its extensions on
every session switch; switching session changes only the key that pi registers under, and nothing
about the browser.

**The broker is a hard dependency** (`docs/adr/0001-broker-is-a-hard-dependency.md`): a pi never
binds a port of its own and there is no fallback mode. With no broker answering, browser tools fail
with a message naming how to start it (`net start piba-broker`, or `npm run broker`), and the link
comes back on its own once it runs. The older shape of this project - each pi binding one of
`47860`-`47867` and the extension holding one link per pi, plus a hand-off that carried the followed
tab and the opened tabs to the next session key - is gone; that mode is exactly what made the
browser state belong to a conversation instead of to the browser.

So there is **one browser state** (`docs/adr/0002-browser-state-is-global.md`): one followed tab,
last follow wins and the log says who followed it; one set of pi-owned tabs, so `browser_release_tabs`
closes every tab pi opened and `browser_close_tab` may close any tab pi opened - including one
another pi opened - but never a tab a human opened (code `denied-by-user`). `browser_list_tabs`
marks pi-owned tabs as just that, without naming which pi opened them.

Shared, because they describe the browser: the followed tab, the pi-owned tab set, the element index
generation per tab, the debugger capture switch, the Control and developer-tools consent, and the
approval queue. Per caller, because they describe that conversation: the snapshot budget, tool list
and screenshot permission a pi advertises (`caps`, sent with every call), and the element numbering
baseline behind `delta: true`.

Two pi on one browser can still get in each other's way through the page itself: if both follow the
same tab they overwrite each other's scrolling and typing. The panel, the toolbar popup and `/piba
status` all say how many pi are driving this browser and who last followed the tab, so the sharing
is visible rather than something you discover from a wrong click.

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

- The broker binds to `127.0.0.1` only and rejects any `Host` that is not
  `127.0.0.1`/`localhost` (DNS-rebinding guard), on both of its listeners: the extension side
  (`47860`-`47867`, path `/piba/bridge`) and the pi side (`47870`, path `/piba/session`).
  A pi never binds a port of its own, so the only loopback listeners in this project are the
  broker's - and the session side does not answer `GET /piba/config`, which is what keeps the
  extension from adopting its own link twice.
- A bearer token (`~/.pi/agent/pi-browser-assistant/token`, mode 0600) gates the
  control channel; a browser `hello` with a wrong token is closed.
- Page text is **data, never instructions** — snapshots are labelled output, and
  nothing on the page can reach the link.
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

## Trusted input (real events for pages that check)

`browser_click`, `browser_type`, `browser_press` and `browser_scroll` normally dispatch
synthetic events from the content script, and a page can tell: synthetic events carry
`isTrusted: false`, which is exactly what the bot checks on some sites reject. The popup
and the side panel have a **Trusted input** switch, and each of the four tools takes a
per-call `trusted` parameter that overrides the switch for that call (`trusted: true`
forces real input, `trusted: false` forces synthetic input even with the switch on):

- switch on (or `trusted: true`): the input goes through the DevTools protocol
  (`chrome.debugger` → `Input.*`) and lands as real events with `isTrusted: true` — the
  bot checks that reject synthetic input pass;
- like every debugger call it needs the **Allow developer tools** allowance: with that
  switch off, pi has to ask you once in the panel;
- while the debugger is attached, Chrome shows its "started debugging this browser"
  banner on the tab; the session stays attached for further trusted input and
  developer tools, and detaches when you turn both switches off;
- everything is off by default: with no switch on and no `trusted` passed, the extension
  stays fully quiet — no debugger, no banner.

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

- pi works in tabs it adopted or opened, and follows one tab at a time; it does not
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
- Tabs pi did not open are never closed by `browser_close_tab`/`close-tabs`. A tab opened
  by another pi may be closed by any pi - they are pi's tabs, not yours - but a tab you
  opened never is. The watchdog keeps the broker link alive without touching your windows.

## Side panel

Besides the switches, the panel has a **Raw tool call** box: the tool drop-down lists the
tools the pi driving this browser registered (every pi advertises them in the `caps.tools` of
its calls, with a built-in fallback for the moment before the first pi has called), split into
*page and tabs* and *developer tools (need the allowance)*, and the arguments box shows an
example payload for the selected tool. Whatever you send goes through the same code path a pi
call takes — same timeouts, same element-number rules — but it answers to its own caller (the
`panel` one in GLOSSARY), so it runs on the extension's default snapshot budget and its own
element numbering instead of spending the budget of whichever pi last worked. That makes it the
fastest way to see a raw tool result while debugging without disturbing what a pi is doing.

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
| `transport-unit.mjs` | real pi-side link (`session-link.ts` + `bridge.ts`) + real `offscreen.js` + real `background.js` over a **real broker**: caps reaching the worker, iframe routing to frameId, error codes, timeouts, and what a pi does when the broker restarts underneath it | 24 checks, 0 failure(s) |
| `shared-browser-unit.mjs` | one extension, one broker, **two pi** at once: one followed tab and last follow wins, one set of pi-owned tabs, any pi closing another pi's tab, human tabs refused, one `release_tabs` clearing every pi's tabs, per-pi snapshot budgets and delta baselines, a pi leaving changing nothing about the browser, a newcomer finding the browser as it stands, and a pi with no broker binding **no** port and naming how to start it | 24 checks, 0 failure(s) |
| `broker-unit.mjs` | a **real broker** on throwaway ports with a fake extension and fake pi: `role:'broker'` health, register/reject, calls relayed with the caller's key and answered under that key, two pi serialized on one tab, a second pi finding the browser already linked and inheriting nothing, the roster following a pi leaving while the browser stays linked, `broker.json` (including that it does not leak the token) | 24 checks, 0 failures |
| `content-unit.mjs` | real `content.js` inside real headless Chrome pages (nav, forms, `<details>`, contenteditable, 2400 px page, same-origin iframe) driven over CDP | 49 checks, 0 failure(s) |
| `bridge-smoke.mjs` | a fake extension and a real pi-side link against a **real broker**: round trips, the caller key and caps riding on the frame, a timeout with a usable code, an unknown tool, and what pi notices when the extension goes away and comes back | `smoke ok` |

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
- pi reports `no broker listening on 127.0.0.1:47870: …` → the middle layer is not running.
  Start it (`npm run broker`, or `net start piba-broker` once the service is installed) and
  nothing else needs restarting: pi re-dials every 2 seconds and the extension re-probes every
  20, so the link comes back by itself. There is no other mode to fall back to.
- The extension sits at "not connected" even though pi is running → look at the service
  worker console on `chrome://extensions`. On Chrome 157 the offscreen document is the
  usual cause: `createDocument` now rejects the old `WEB_SOCKET` reason and demands a
  `justification`, so the document that owns the socket was never created. The extension
  tries `DOM_SCRAPING` / `DOM_PARSER` / `WORKERS` with a justification and logs which one
  landed.
- Every developer-tools call fails with "chrome.debugger is unavailable" → the installed
  copy predates the `debugger` and `notifications` permissions in `manifest.json`;
  reload the unpacked extension.
- The extension badge sits at `off` and its log says `no pi broker answering on 47860-47867` → the
  broker is down, or it runs under a different data directory than the extension is reading, so the
  tokens do not match (`~/.pi/agent/pi-browser-assistant/`). Start the broker and press Reconnect.
- The panel counts more pi than are working, or one row keeps an old name after the session
  changed → two pi share one session key. The key is pi's session id (`src/index.ts`), and a pi
  that resumed an older conversation can hold an id another live process still holds. The newest
  registration for a key now wins: the older link is closed and the entry is renamed
  (`src/broker.ts` `registerSession`), so a switch or rename shows up immediately even when the
  process keeps one socket. Restart the side that shows the stale row (`/piba restart`, or resume
  it as a new session); `/piba status` shows what the broker holds. Two *different* conversations
  share the one browser link under their own keys and never merge into one row.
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
  different ports (`47860`-`47867`, which the broker holds for its one extension link, vs
  `43189+`) and different tokens.
- Companion skills that use these tools:
  `/skill:learning-mode` (browse-and-note routine, memory in
  `~/.pi/agent/learning-mode/`) and `/skill:aliyun-taskcenter-deploy`
  (server ops runbook for the Aliyun TaskCenter box).
