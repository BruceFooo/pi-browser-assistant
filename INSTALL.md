# pi Browser Assistant Install & Usage Tutorial

English | [中文](INSTALL.zh-CN.md)

A complete step-by-step tutorial. For architecture, design decisions and troubleshooting, see [README.md](README.md).

## What this is

pi Browser Assistant (piba) lets your pi coding agent (or any local agent) drive your **real, logged-in** Chrome/Edge browser — not an isolated headless one. It has three layers:

```
pi sessions (N at once)                    your browser
  browser_* tools
        |  ws 127.0.0.1:47870 /piba/session (one per pi process)
        v
  piba-broker (the middle layer, always running)
        |  ws 127.0.0.1:47860..47867 /piba/bridge (the one machine-wide link)
        v
  Chrome extension "pi Browser Assistant"
    +- background.js (browser state) -> content.js (page actions)
                                        devtools.js (network/console/inspect)
```

- **The broker is a hard dependency**: without piba-broker, pi has no browser (no fallback mode).
- **Browser state is global**: one followed tab + one set of pi-owned tabs, owned by the browser rather than any session; when several pi share the browser, calls naming the same tab are serialized by the broker.

## Prerequisites

| Item | Requirement |
|---|---|
| OS | Windows (broker service uses WinSW; plain `npm run broker` works anywhere Node runs) |
| Node.js | >= 20 (the broker and tests run TS directly via `--experimental-strip-types`: no build, no npm install) |
| Browser | Chrome / Edge >= 116 (Manifest V3) |
| Agent | the [pi coding agent](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) |

## Step 1: place the pi side

pi auto-loads every directory under `~/.pi/agent/extensions/` — **no npm install, no build**. Put this repository at:

```
C:\Users\<you>\.pi\agent\extensions\pi-browser-assistant\
```

Check: start pi, run `/piba`; it should report the broker link (possibly `no extension linked yet` — fine, the browser side isn't installed yet).

If pi itself isn't installed:

```
npm install -g @earendil-works/pi-coding-agent
```

## Step 2: start piba-broker (pick one)

### Option A: run it ad hoc (fastest to try)

Open a terminal in this directory:

```
npm run broker
```

You should see it listening on 47860-47870. Closing the window stops the broker — fine for a first look.

### Option B: register it as a Windows service (recommended, starts at boot)

1. **Get the WinSW binary**: download `WinSW-x64.exe` (~18 MB) from the [WinSW releases](https://github.com/winsw/winsw/releases), rename it to `piba-broker.exe`, put it in `service\`. The binary is not stored in git — you fetch it yourself.

2. **Create the service config**: copy the template `service\piba-broker.example.xml` to `service\piba-broker.xml` and replace every `<...>` placeholder per the comments inside (node path, project directory, user home). Note:
   - `PIWA_DATA_DIR` must point at `~/.pi/agent/pi-browser-assistant` (token and broker.json live there; if it's wrong, nothing lines up);
   - the service account is LocalSystem and gets no `USERPROFILE`, so that whole `env` block is mandatory.

3. **Install and start** (elevated shell, in this directory):

   ```
   service\piba-broker.exe install
   net start piba-broker
   ```

4. Verify: `sc query piba-broker` should say `RUNNING`; `http://127.0.0.1:47870/piba/health` should return JSON.

Uninstall: `net stop piba-broker && service\piba-broker.exe uninstall`.

### Option C: don't start it yet

Without the broker, pi's browser tools fail with a message naming how to start it; once you start it, both pi and the extension reconnect on their own — nothing needs restarting.

## Step 3: install the Chrome extension

1. Open `chrome://extensions/` (Edge: `edge://extensions/`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and pick this repository's `chrome-extension/` subdirectory.
4. Pin the extension icon to the toolbar.

The extension discovers the broker on its own by probing ports 47860-47867 (re-probing about every 20 s). No configuration.

## Step 4: turn on Control and verify

1. Open any page, click the extension icon, turn **Control** on.
2. Back in pi, run `/piba` — it should say `connected`.
3. Try it: ask pi to call `browser_snapshot` on your current page. If it reads the page, you're done.

Optional: turn on **Allow developer tools** in the popup or side panel to let pi use element inspection, network capture, and console evaluation without asking (with it off, each such call asks for approval in the panel and fails as `denied-by-user` after 120 s).

> After upgrading extension code, press **Reload (↻)** on its card at `chrome://extensions` — an already-loaded copy keeps running the old code and old permissions.

## Daily use

### Tool cheat sheet

Just tell pi "open such-and-such site and look at it"; pi uses these tools:

| Task | Tools |
|---|---|
| Read a page | `browser_snapshot` (structure + numbered elements), `browser_get_text` (plain text), `browser_screenshot` |
| Click / type / keys | `browser_click`, `browser_type`, `browser_press`, `browser_scroll` |
| Tabs | `browser_navigate`, `browser_open_tab`, `browser_list_tabs`, `browser_close_tab` |
| Run JS in a page | `browser_eval` (a ladder: isolated world → page world → CDP) |
| Network | `browser_watch_network {on:true}` to record continuously, then `browser_devtools_list_requests` / `_get_request` / `_request_body` |
| Inspect / mutate elements | `browser_devtools_elements`, `browser_devtools_set_element_style`, `browser_devtools_set_element_attribute` |

### Element numbering (important)

In `browser_snapshot` output, the **3** in `[3] button "Bump counter"` is a handle, not a CSS selector:

- it stays valid until the page restructures; after that, old indexes error out and ask for a fresh snapshot;
- iframes get their own bands: top frame `1..999`, frame 1 is `1001..`, frame 2 is `2001..`;
- `browser_snapshot {delta:true}` returns only what changed, saving tokens.

### Multiple sessions

Several pi sessions can share one browser (each under its own session key), but:

- there is one followed tab at a time — last follow wins;
- two pi following the same tab overwrite each other's scrolling and typing; the side panel and `/piba status` show who is driving.

### Sharing a browser with a human

By design you can keep using the same Chrome: pi opens tabs in the background and doesn't steal focus; tool outputs carry a note when you touched the window within the last 90 s; pi never closes a tab **you** opened.

## Running the tests (optional)

In this directory (Node >= 20, no dependencies to install):

```
npm test
```

Nine scripts, 300+ checks: a real broker with two pi at once, headless-Chrome page side, protocol compatibility in both directions, version-sync checks. Individually: `node scripts/<name>.mjs`.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `not-connected: … Load it in Chrome/Edge` | extension not installed / browser not running / Control toggle off |
| `no broker listening on 127.0.0.1:47870` | broker not running. `net start piba-broker` or `npm run broker`; everything reconnects by itself |
| extension stuck at not connected | check the service worker console on `chrome://extensions`; Chrome 157 offscreen `justification` issue is covered in the README |
| developer-tools calls fail: "chrome.debugger is unavailable" | installed copy is too old, missing `debugger`/`notifications` permissions — reload the extension |
| panel shows a wrong number of pi | two pi share one session key; `/piba status` shows the broker roster, restart the stale side |

More in the [README.md](README.md) Troubleshooting section.
