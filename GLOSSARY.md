# pi Browser Assistant (piba)

One Chrome extension that lets coding agents (pi sessions) drive a real, logged-in
browser over a loopback link. The browser is one machine's worth of Chrome; the
agent side is N pi processes and sessions sharing it.

## Language

**Browser state**:
What the browser is doing right now: which tab is followed, which tabs pi opened,
element numbering per tab. Owned by the browser, shared by every pi session.
_Avoid_: session state, per-session state

**Followed tab**:
The single tab a tool call acts on when the call names no `tab`. Last write wins.
_Avoid_: controlled tab, active tab, current tab

**pi-owned tab**:
A tab some pi opened through the extension. Any pi may close it; a tab a human
opened may never be closed by pi.
_Avoid_: my tabs, session tabs, owned-by-this-session tab

**Broker** (piba broker):
The single loopback process (`src/broker.ts`, service `piba-broker`) that holds the
one extension link and multiplexes every pi session over it. A hard dependency:
without it there is no browser access.
_Avoid_: bridge (reserved for the extension-facing socket), relay, hub

**Extension link**:
The one WebSocket between the broker and the browser extension. Every pi session's
calls travel on it, stamped with the session key that sent them.
_Avoid_: bridge socket, channel (in offscreen.js `Channel` = one link to the broker)

**Connection**:
One pi session's link to the broker. Carries things that describe the *caller*
(caps, tool list, snapshot delta baseline), never browser state.
_Avoid_: session (when meaning browser state), client

**pi session**:
A pi conversation, identified by pi's session id. Identity is used for routing and
attribution only; it owns no browser state and is never chosen in the UI.
Its key is a routing tag rather than an identity: a switch or a rename re-registers the
same connection under a new key, and the newest registration for a key wins.
_Avoid_: primary session, active session (both removed), "session = connection"

**Caps**:
The caller's budget for a call: `snapshotMaxChars`, `maxInteractiveItems`,
`screenshot`, `tools`. Per connection, because they come from that pi's context window.
The extension's defaults are the policy - 12 000 characters, 60 items, clamped to 500-120 000 -
because nothing sizes them from a live pi: `setCaps` is API for a consumer that can.
_Avoid_: limits, settings

**Panel caller**:
The caller a side panel raw tool call answers to (`panel`). No pi stands behind it, so it gets
the default caps and its own delta baseline rather than borrowing whichever pi worked last.
_Avoid_: synthetic session, fake pi, "the panel acts as the current session"

**Delta baseline**:
The content-script view numbering a previous snapshot left behind, kept per
connection so two pi reading one tab do not inherit each other's element numbers.
_Avoid_: view state, cache
