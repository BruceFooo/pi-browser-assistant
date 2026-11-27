/**
 * pi Browser Assistant - background (MV3 service worker).
 *
 * Owns the browser side of the tools: which tab is followed, which tabs pi
 * opened, per-frame element numbering, screenshots, and page-world eval. The
 * loopback WebSocket to pi lives in the offscreen document (service workers
 * get suspended); this file answers the calls that document forwards.
 *
 * Safety stance:
 * - Page text is returned as data. Nothing here interprets page content.
 * - Navigation is refused for non http/https urls (no javascript:, file:,
 *   chrome: or bookmarklet targets).
 * - A user-controlled switch (popup) can stop all page control entirely.
 */

import { createDevToolsLayer, undebuggableReason } from './devtools.js'

// Ports pi may be listening on. A test harness overrides the range through
// globalThis.__PIBA_PORTS__ so it cannot collide with a live pi session.
const BRIDGE_PORTS = Array.isArray(globalThis.__PIBA_PORTS__) ? globalThis.__PIBA_PORTS__ : [47860, 47861, 47862, 47863, 47864, 47865, 47866, 47867]
const FRAME_BASE = 1000
const MAX_FRAMES = 6
const DEFAULT_MAX_CHARS = 12000
const DEFAULT_MAX_ITEMS = 60

// Chrome wants a plain-language justification for the offscreen document. Keep it
// accurate: one loopback WebSocket, no page content leaves the browser.
const OFFSCREEN_JUSTIFICATION = 'keeps one loopback WebSocket to the pi coding agent running on this machine alive while the service worker is suspended'

// One pi process keeps one socket to the piba broker, and the broker multiplexes
// every pi session on this machine over that single extension link. So the browser
// is not per pi: the followed tab and the tabs pi owns are stored ONCE, globally
// (GLOSSARY.md, docs/adr/0002). Two pi driving one Chrome share one followed tab -
// the last follow wins, and the log and the panel say who did it - and any pi may
// close a tab another pi opened, while a human's own tab stays untouchable. What
// stays per pi is only what describes the caller: its caps (how much snapshot text
// it can take, whether screenshots are allowed) and its snapshot delta baseline.
// The session key survives for that and for attribution - `which pi followed this
// tab` - and it scopes nothing.

/**
 * One pi link's side of the conversation: identity, transport state, caps. It holds
 * no browser state, because the browser has one followed tab, not one per pi.
 * @param {string} key - the broker session key, or the bridge port as text.
 * @param {number|null} port - the port the socket sits on, when known.
 * @param {string|null} instanceId - the pi instance, when known.
 * @returns {object} a fresh connection record.
 */
function newConnection(key, port, instanceId) {
  return {
    key,
    port: typeof port === 'number' ? port : null,
    instanceId: instanceId ?? null,
    /** the name pi gave this session, when the broker told us (broker sessions have no port). */
    label: null,
    connected: false,
    lastError: null,
    seenAt: 0,
    caps: { snapshotMaxChars: DEFAULT_MAX_CHARS, maxInteractiveItems: DEFAULT_MAX_ITEMS, screenshot: true, tools: [] },
  }
}

/**
 * The caller a side panel raw tool call answers to. It has no pi behind it, so it gets
 * a connection record of its own (GLOSSARY: Connection) instead of borrowing whichever
 * pi worked most recently - otherwise a click nobody asked for spends that pi's
 * snapshot budget and rewrites its delta baseline.
 */
const PANEL_CALLER_KEY = 'panel'

/** In-memory mirror of chrome.storage.session state (service worker restarts). */
const memory = {
  /** connection key -> connection record (identity + caps only). */
  connections: new Map(),
  /** the one tab every pi shares: whichever of them followed last. */
  followed: null,
  /** who followed it, so the panel can say so. */
  followedBy: null,
  /** tabs any pi opened: one set, so one release clears it and any pi may close any of it. */
  opened: new Set(),
  generations: new Map(),
  /** the last transport-level failure (no bridge found, no offscreen document). */
  lastError: null,
  /** the roster the piba broker last broadcast: which pi share this browser. */
  piRoster: null,
  controlEnabled: true,
  devtoolsEnabled: false,
  /** trusted input: click/type/press/scroll through the debugger's real events. */
  trustedInputEnabled: false,
  captureEnabled: false,
  captureTab: null,
}

/**
 * @param {number|string|null} key - a broker session key, or a bridge port.
 * @param {string|null} [instanceId] - the pi instance id, when known.
 * @returns {object} the connection that message belongs to (created if new).
 */
function connectionFor(key, instanceId = null) {
  const name = typeof key === 'number' ? String(key) : String(key ?? 'default')
  let connection = memory.connections.get(name)
  if (connection === undefined) {
    connection = newConnection(name, typeof key === 'number' ? key : null, instanceId)
    memory.connections.set(name, connection)
  }
  // A pi that restarts under the same key is a new process: the panel should stop
  // showing its old name, but the browser state is not its property to drop.
  if (instanceId !== null && connection.instanceId !== null && connection.instanceId !== instanceId) {
    log('sw', `pi restarted (instance ${String(connection.instanceId).slice(0, 8)} -> ${String(instanceId).slice(0, 8)})`)
  }
  if (instanceId !== null) connection.instanceId = instanceId
  connection.seenAt = Date.now()
  return connection
}

/** @returns {Array<object>} every known connection. */
function connectionList() {
  return [...memory.connections.values()]
}

/**
 * The connection to answer with when a message names none: the pi that worked most
 * recently, so its caps apply. Never a browser state decision - there is one
 * browser state, and it is not on a connection.
 * @returns {object} a connection record (created when this is the first message).
 */
function currentConnection() {
  // The panel's own caller is never "the pi to describe": it is not a pi.
  const known = connectionList().filter((connection) => connection.key !== PANEL_CALLER_KEY)
  if (known.length === 0) return connectionFor('default')
  const linked = known.filter((connection) => connection.connected).sort((a, b) => b.seenAt - a.seenAt)
  if (linked.length > 0) return linked[0]
  return known.sort((a, b) => b.seenAt - a.seenAt)[0]
}

/** @returns {boolean} whether any pi is linked right now. */
function anyConnected() {
  return connectionList().some((connection) => connection.connected)
}

/**
 * Remember which pi sessions the broker is multiplexing over this one link, so the
 * panel can say how many pi share the browser and name the one behind an action.
 * @param {string} detail - JSON `{bridgePort,extensionLinked,sessions:[{key,label,pid}]}`.
 * @returns {void} nothing.
 */
function notePiRoster(detail) {
  let parsed = null
  try {
    parsed = JSON.parse(String(detail ?? '{}'))
  } catch {
    return
  }
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.sessions)) return
  memory.piRoster = {
    at: Date.now(),
    bridgePort: typeof parsed.bridgePort === 'number' ? parsed.bridgePort : null,
    extensionLinked: parsed.extensionLinked === true,
    sessions: parsed.sessions,
  }
  // The roster is the only place the extension learns what a broker-fed pi is
  // called, so the panel can name the pi behind an action.
  for (const entry of parsed.sessions) {
    const key = typeof entry.key === 'string' ? entry.key : ''
    const label = typeof entry.label === 'string' ? entry.label.trim() : ''
    const connection = key === '' ? undefined : memory.connections.get(key)
    if (connection !== undefined && label !== '') connection.label = label
  }
  log('sw', `broker roster: ${parsed.sessions.length} pi session(s) share this browser (${parsed.sessions.map((entry) => String(entry.key ?? '').slice(0, 8)).join(', ')})`)
}

/**
 * Name the pi a call or message came from, and make it the one the panel describes.
 * @param {number|string|null} key - broker session key or bridge port.
 * @param {string|null} [instanceId] - the pi instance id, when known.
 * @returns {object} the connection.
 */
function noteCall(key, instanceId = null) {
  return connectionFor(key, instanceId)
}

/**
 * Render a connection as a name: pi's label when the broker gave one, else its key.
 * @param {object|null} connection - the connection to name.
 * @returns {string} the name.
 */
function nameOf(connection) {
  if (connection === null || connection === undefined) return 'pi'
  const label = typeof connection.label === 'string' && connection.label !== '' ? connection.label : null
  if (label !== null) return label
  return String(connection.key ?? '').slice(0, 8) || 'pi'
}

// ---------------------------------------------------------------- log ring
// What the service worker and the offscreen document actually did. Without it a
// failed connection is invisible: the worker is asleep by the time the popup
// opens, and chrome://extensions keeps no history. The last entries go to
// chrome.storage.local so they survive a worker restart.
const LOG_LIMIT = 80
const logs = []

function log(where, message, level = 'info') {
  logs.push({ ts: Date.now(), where, level, msg: String(message).slice(0, 300) })
  if (logs.length > LOG_LIMIT) logs.splice(0, logs.length - LOG_LIMIT)
  if (level === 'error' || logs.length % 5 === 0) {
    try { void chrome.storage.local.set({ recentLogs: logs.slice(-30) }) } catch { /* storage may be cold */ }
  }
}

function logLines(limit = 40) {
  const pad = (n) => String(n).padStart(2, '0')
  return logs.slice(-limit).map((entry) => {
    const d = new Date(entry.ts)
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${entry.where}/${entry.level}: ${entry.msg}`
  })
}

// ------------------------------------------------------------- bridge config
let bridgeConfig = null

async function discoverBridge() {
  const misses = []
  for (const port of BRIDGE_PORTS) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/piba/config`, {
        headers: { 'x-pi-browser-assistant': '1' },
        cache: 'no-store',
      })
      if (response.ok !== true) {
        misses.push(`${port}: HTTP ${response.status}`)
        continue
      }
      const body = await response.json()
      if (typeof body.port !== 'number' || typeof body.wsPath !== 'string' || typeof body.token !== 'string') {
        misses.push(`${port}: config incomplete`)
        continue
      }
      // pi hides the token while another extension holds the control channel, so
      // an empty token here is not "no token": keep the one already in hand
      // instead of reconnecting with a config that can only be refused.
      if (body.token === '' && bridgeConfig !== null && bridgeConfig.port === body.port && bridgeConfig.token !== '') {
        bridgeConfig = { ...bridgeConfig, wsPath: body.wsPath, version: body.version ?? bridgeConfig.version }
        log('sw', `the broker on port ${port} withholds its token while an extension is connected; keeping the token already in hand`)
        return bridgeConfig
      }
      bridgeConfig = {
        port: body.port,
        wsPath: body.wsPath,
        token: body.token,
        instanceId: body.instanceId ?? null,
        version: body.version ?? null,
        role: body.role ?? null,
      }
      log('sw', `found the piba broker on port ${port} (instance ${String(bridgeConfig.instanceId).slice(0, 8)}, v${String(bridgeConfig.version)})`)
      return bridgeConfig
    } catch (error) {
      misses.push(`${port}: ${String(error && error.name)} ${String(error && error.message).slice(0, 90)}`)
    }
  }
  memory.lastError = `no piba broker answering on ${BRIDGE_PORTS.join(', ')}`
  log('sw', `${memory.lastError} (${misses.join(' | ')})`, 'error')
  return null
}

let lastPushed = null
let lastAllPorts = ''
let lastPushedAll = ''

async function pushConfigToOffscreen() {
  const config = bridgeConfig ?? await discoverBridge()
  if (config === null) return null
  if (lastPushed !== null && lastPushed.port === config.port && lastPushed.token === config.token && lastPushed.wsPath === config.wsPath) {
    return config
  }
  try {
    await chrome.runtime.sendMessage({ piba: 'transport.config', config })
    lastPushed = config
    log('sw', 'handed the bridge config to the offscreen document')
  } catch (error) {
    // The document may still be loading; it asks for the config itself when it is up.
    log('sw', `config not pushed yet (${String(error && error.message).slice(0, 120)}); the offscreen document will ask for it`)
  }
  return config
}

/**
 * Every pi bridge answering on the port range - one per running pi session.
 *
 * The discovery above stops at the first hit, which is all a single pi needs. It
 * cannot be reused for two sessions: the second pi would never be seen and would
 * report "not-connected" forever, because Chrome allows only one copy of the
 * extension and that copy has to talk to every pi at once. A bridge withholds its
 * token while an extension is linked to it, and every pi on this machine shares
 * one token file, so a token read from any bridge is reused for the others.
 * @returns {Promise<Array<object>>} one config per live bridge, port order.
 */
async function discoverAllBridges() {
  const found = []
  const misses = []
  let spareToken = bridgeConfig !== null && bridgeConfig.token !== '' ? bridgeConfig.token : ''
  for (const port of BRIDGE_PORTS) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/piba/config`, {
        headers: { 'x-pi-browser-assistant': '1' },
        cache: 'no-store',
      })
      if (response.ok !== true) {
        misses.push(`${port}: HTTP ${response.status}`)
        continue
      }
      const body = await response.json()
      if (typeof body.port !== 'number' || typeof body.wsPath !== 'string' || typeof body.token !== 'string') {
        misses.push(`${port}: config incomplete`)
        continue
      }
      if (body.token !== '') {
        spareToken = body.token
        found.push({
          port: body.port,
          wsPath: body.wsPath,
          token: body.token,
          instanceId: body.instanceId ?? null,
          version: body.version ?? null,
          role: body.role ?? null,
        })
        continue
      }
      if (spareToken === '') {
        misses.push(`${port}: withholds its token and no other listener has given us one`)
        continue
      }
      found.push({
        port: body.port,
        wsPath: body.wsPath,
        token: spareToken,
        instanceId: body.instanceId ?? null,
        version: body.version ?? null,
        role: body.role ?? null,
      })
    } catch (error) {
      misses.push(`${port}: ${String(error && error.name)} ${String(error && error.message).slice(0, 90)}`)
    }
  }
  if (found.length === 0) {
    log('sw', `no piba broker answering on ${BRIDGE_PORTS.join(', ')} (${misses.join(' | ')})`, 'error')
    return []
  }
  const ports = found.map((config) => config.port).join(',')
  if (ports !== lastAllPorts) {
    lastAllPorts = ports
    // One line per listener: in broker mode there is normally exactly one, and
    // naming it as the broker is what an operator expects to read back.
    for (const config of found) {
      log('sw', `found ${config.role === 'broker' ? 'the piba broker' : 'a pi bridge'} on port ${config.port} (instance ${String(config.instanceId).slice(0, 8)}, v${String(config.version)})`)
    }
    log('sw', `listeners on port(s) ${ports}`)
  }
  return found
}

/**
 * Hand the whole bridge list to the transport, so it keeps a link to every pi
 * session instead of only the one that happened to answer first.
 * @returns {Promise<Array<object>>} the configs the transport was given.
 */
async function pushConfigsToOffscreen() {
  const configs = await discoverAllBridges()
  if (configs.length === 0) return []
  const signature = configs.map((config) => `${config.port}:${config.instanceId ?? ''}`).join(',')
  if (signature === lastPushedAll) return configs
  try {
    await chrome.runtime.sendMessage({ piba: 'transport.configs', configs })
    lastPushedAll = signature
    log('sw', `handed ${configs.length} bridge config(s) to the offscreen document`)
  } catch (error) {
    log('sw', `bridge configs not pushed yet (${String(error && error.message).slice(0, 120)}); the offscreen document asks for them itself`)
  }
  return configs
}

// ---------------------------------------------------------------- devtools
// chrome.debugger gives pi the developer-tools capabilities: inspect and
// change elements and CSS, run JavaScript in the page, read captured network
// traffic. Chrome shows its usual "debugging this browser" banner while the
// debugger is attached, and the user decides whether pi may use it at all:
// either a standing allowance in the popup/side panel, or an Approve click per
// call. The gate lives here, not inside the devtools layer, so that a
// permission-denied error can never swallow the approval prompt.

/** Tool names that go through the approval gate. */
const DEVTOOLS_TOOLS = new Set([
  'browser_devtools_elements',
  'browser_devtools_set_element_style',
  'browser_devtools_set_element_attribute',
  'browser_console_eval',
  'browser_console_logs',
  'browser_console_release',
  'browser_devtools_network',
  'browser_devtools_list_requests',
  'browser_devtools_get_request',
  'browser_devtools_request_body',
])

/** How long an unanswered approval stays open before it is refused. */
const APPROVAL_TIMEOUT_MS = 120000

/** id -> { id, name, summary, at, resolve } for approvals the user has not answered. */
const approvals = new Map()
let approvalSeq = 0

/**
 * The tab developer tools work on: the followed tab, else the active tab.
 * @returns {Promise<{tabId: number, url?: string, title?: string}|undefined>} the target.
 */
async function devtoolsTarget() {
  let tabId = memory.followed
  if (tabId === null || tabId === undefined) {
    const active = await chrome.tabs.query({ active: true, currentWindow: false })
    tabId = active.length > 0 ? active[0].id : undefined
  }
  if (tabId === null || tabId === undefined) return undefined
  const tab = await chrome.tabs.get(tabId).catch(() => undefined)
  return { tabId, url: tab?.url, title: tab?.title }
}

// devtools.js asks for a fallback tab only when the call carried no `tab` argument.
// There is one followed tab for the whole browser, so there is nothing to resolve
// per pi: the layer always means that tab, whoever followed it.
const devtools = createDevToolsLayer({
  debuggerApi: typeof chrome.debugger === 'undefined' ? undefined : chrome.debugger,
  log,
  resolveTab: () => devtoolsTarget(),
  onStateChange: (state) => {
    if (state.attached) return
    if (state.error !== undefined) log('devtools', state.error, 'warn')
  },
})

/**
 * A one-line rendering of a call, for the approval prompt and the log.
 * @param {string} name - tool name.
 * @param {object} args - tool arguments.
 * @returns {string} the summary.
 */
function describeCall(name, args) {
  const target = typeof args.index === 'number' ? `element [${args.index}]` : (typeof args.selector === 'string' ? `selector ${args.selector}` : undefined)
  if (name === 'browser_console_eval') return `run JavaScript in the page: ${String(args.expression ?? '').slice(0, 120)}`
  if (name === 'browser_devtools_set_element_style') return `change CSS on ${target ?? 'an element'}: ${(Array.isArray(args.properties) ? args.properties.map((p) => `${p?.name}=${p?.value}`).join(' ') : '')}`
  if (name === 'browser_devtools_set_element_attribute') return `set attribute ${args.name ?? '?'} on ${target ?? 'an element'}${args.remove === true ? ' (remove)' : ` = ${JSON.stringify(args.value ?? '')}`}`
  if (name === 'browser_devtools_elements') return `read an element (${target ?? 'selector/index missing'})`
  if (name === 'browser_devtools_request_body') return `read the ${args.kind === 'request' ? 'request payload' : 'response body'} of captured request [${args.index ?? '?'}]`
  if (name === 'browser_devtools_get_request') return `read captured request [${args.index ?? '?'}]${args.includeSensitiveHeaders === true || args.includeSensitiveBody === true ? ' including sensitive headers/body' : ''}`
  if (name === 'browser_devtools_network') return `${args.action ?? 'status'} network capture`
  if (name === 'browser_console_logs') return 'read the page console output'
  if (name === 'browser_console_release') return 'release console object handles'
  if (name === 'browser_click' || name === 'browser_type' || name === 'browser_press' || name === 'browser_scroll') {
    const what = name === 'browser_click' ? `click ${target ?? 'an element'}`
      : name === 'browser_type' ? `type into ${target ?? 'the focused field'}`
        : name === 'browser_press' ? `press ${args.key ?? 'a key'}`
          : `scroll ${args.direction ?? 'down'}`
    return `${what} with trusted input (real keyboard/mouse events through the debugger)`
  }
  return `${name} (${JSON.stringify(args).slice(0, 120)})`
}

/**
 * Ask the user to approve one developer-tools call.
 * @param {string} name - tool name.
 * @param {object} args - tool arguments.
 * @returns {Promise<boolean>} whether the user approved it.
 */
async function requestApproval(name, args) {
  const id = `a${++approvalSeq}`
  const summary = describeCall(name, args)
  const entry = { id, name, summary, at: Date.now() }
  const decided = await new Promise((resolve) => {
    entry.resolve = resolve
    approvals.set(id, entry)
    log('devtools', `waiting for the user to approve: ${summary}`)
    notifyApproval(entry)
    setTimeout(() => {
      if (!approvals.has(id)) return
      approvals.delete(id)
      log('devtools', `approval ${id} was not answered in ${APPROVAL_TIMEOUT_MS / 1000}s, refusing`, 'warn')
      resolve(false)
    }, APPROVAL_TIMEOUT_MS)
  })
  return decided === true
}

/**
 * Nudge the user that a decision is pending. Buttons on notifications are not
 * supported on desktop Chrome, so this only gets their attention: the decision
 * itself is the Approve/Deny control in the popup or side panel.
 * @param {object} entry - the pending approval.
 * @returns {void}
 */
function notifyApproval(entry) {
  if (typeof chrome.notifications === 'undefined' || typeof chrome.notifications.create !== 'function') return
  try {
    chrome.notifications.create(`piba-${entry.id}`, {
      type: 'basic',
      title: 'pi Browser Assistant: approval needed',
      message: `pi wants to ${entry.summary}. Approve or refuse in the extension's side panel.`,
      iconUrl: 'icons/icon128.png',
    })
  } catch (error) {
    log('devtools', `notification failed: ${String(error && error.message)}`, 'warn')
  }
}

/**
 * @returns {Array<{id: string, name: string, summary: string, at: number}>} what the user still has to answer.
 */
function pendingApprovals() {
  return [...approvals.values()].map((entry) => ({ id: entry.id, name: entry.name, summary: entry.summary, at: entry.at }))
}

/**
 * @param {string} id - the approval id.
 * @param {boolean} approved - the user's answer.
 * @returns {boolean} whether the request was still pending.
 */
function decideApproval(id, approved) {
  const entry = approvals.get(id)
  if (entry === undefined || typeof entry.resolve !== 'function') return false
  approvals.delete(id)
  entry.resolve(approved === true)
  log('devtools', `the user ${approved === true ? 'approved' : 'refused'}: ${entry.summary}`)
  return true
}

/**
 * Run a developer-tools call behind the consent gate.
 * @param {string} name - tool name.
 * @param {object} args - tool arguments.
 * @returns {Promise<{text: string}>} the result text.
 */
async function callDevTools(name, args) {
  if (memory.controlEnabled !== true) {
    throw new ActionError('denied-by-user', 'page control is switched off in the pi Browser Assistant popup, so developer tools are blocked as well')
  }
  if (memory.devtoolsEnabled !== true) {
    const approved = await requestApproval(name, args)
    if (!approved) {
      throw new ActionError('denied-by-user', `the user did not approve this developer-tools call (${describeCall(name, args)}). Ask them to approve it in the pi Browser Assistant side panel, or to turn on "Allow developer tools" there.`)
    }
    // The approval is the request: let exactly one call past the layer's own gate.
    devtools.allowOnce()
  }
  return devtools.handle(name, args, typeof args.tab === 'number' ? args.tab : undefined)
}

// ------------------------------------------------------------------- startup
chrome.runtime.onInstalled.addListener(async () => {
  await restore()
  await ensureTransport()
})

chrome.runtime.onStartup.addListener(async () => {
  await restore()
  await ensureTransport()
})

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message === null || typeof message !== 'object' || typeof message.piba !== 'string') return undefined
  const kind = message.piba
  if (kind === 'call') {
    // The offscreen document stamps which pi the call came from (the broker's session
    // key) and the caps that pi advertised. The stamp is for attribution and for that
    // pi's snapshot budget - never for scope: one followed tab, one set of pi-owned
    // tabs, whoever asked (ADR-0002).
    const from = typeof message.session === 'string' && message.session !== ''
      ? message.session
      : (typeof message.port === 'number' ? message.port : null)
    // A call that names no pi is the side panel's raw tool call: it answers to its own
    // caller, on the extension's own caps, so a panel click never spends a pi's budget
    // or rewrites that pi's delta baseline.
    const caller = from === null ? noteCall(PANEL_CALLER_KEY) : noteCall(from, message.instanceId ?? null)
    // Caps arrive with the call, so two pi never size each other's snapshots.
    if (message.caps !== null && typeof message.caps === 'object') {
      caller.caps = { ...caller.caps, ...message.caps }
    }
    handleCall(message.name, message.args || {}, caller).then((result) => {
      respond({ ok: true, result })
    }, (error) => {
      // A failing tool call is the most common thing a user wants explained, so
      // keep it in the log ring instead of only in the answer that goes back.
      const detail = normaliseError(error)
      log('sw', `${message.name} failed: ${detail.code} ${detail.message}`, 'error')
      respond({ ok: false, error: detail })
    })
    return true
  }
  if (kind === 'keepalive') {
    respond({ ok: true, followed: memory.followed })
    return undefined
  }
  if (kind === 'transport') {
    const caller = connectionFor(message.port ?? null, message.instanceId ?? null)
    const before = caller.connected
    caller.connected = message.connected === true
    caller.lastError = message.error ?? null
    if (message.caps) caller.caps = { ...caller.caps, ...message.caps }
    caller.seenAt = Date.now()
    if (before !== caller.connected || message.error) {
      log('sw', caller.connected
        ? `transport: connected to pi on port ${caller.key}`
        : `transport: port ${caller.key} is not connected${message.error ? `: ${message.error}` : ''}`, caller.connected ? 'info' : 'error')
      log('sw', `linked pi links now: ${connectionList().filter((entry) => entry.connected).map((entry) => entry.key).join(', ') || 'none'}`)
    }
    void paintBadge()
    respond({ ok: true })
    return undefined
  }
  if (kind === 'sessions') {
    notePiRoster(message.detail)
    void paintBadge()
    respond({ ok: true })
    return undefined
  }
  if (kind === 'pi.release-tabs') {
    // Any pi may clear the whole set: the tabs were opened by pi, that is the only
    // test that matters now (ADR-0002).
    const ids = [...memory.opened]
    for (const id of ids) void chrome.tabs.remove(id).catch(() => undefined)
    memory.opened.clear()
    if (memory.followed !== null && ids.includes(memory.followed)) memory.followed = null
    memory.followedBy = null
    log('sw', `pi released ${ids.length} tab(s) it opened`)
    void persist()
    void paintBadge()
    respond({ ok: true })
    return undefined
  }
  if (kind === 'transport.log') {
    log(message.where === 'offscreen' ? 'offscreen' : 'sw', message.msg, message.level === 'error' ? 'error' : 'info')
    respond({ ok: true })
    return undefined
  }
  if (kind === 'transport.want-config') {
    pushConfigToOffscreen().then((config) => respond({ ok: config !== null, config: config ?? undefined }), (error) => respond({ ok: false, error: String(error && error.message) }))
    return true
  }
  if (kind === 'transport.want-configs') {
    pushConfigsToOffscreen().then((configs) => respond({ ok: configs.length > 0, configs, config: configs[0] }), (error) => respond({ ok: false, error: String(error && error.message) }))
    return true
  }
  if (kind === 'popup') return handlePopup(message.action, message.value, respond)
  return undefined
})

// Tab lifecycle: keep the followed tab meaningful, and invalidate element
// numbers whenever a document changes.
chrome.tabs.onRemoved.addListener((tabId) => {
  devtools.releaseTab(tabId)
  if (memory.captureTab === tabId) {
    memory.captureEnabled = false
    memory.captureTab = null
    log('devtools', `continuous capture stopped: tab ${tabId} closed`)
    void persist()
    void persistCapture()
  }
  memory.opened.delete(tabId)
  if (memory.followed === tabId) {
    memory.followed = null
    memory.followedBy = null
  }
  memory.generations.delete(tabId)
})

chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId !== 0) return
  bumpGeneration(details.tabId)
  if (memory.captureEnabled === true && memory.captureTab === details.tabId) void rearmCapture()
})

chrome.webNavigation.onHistoryStateUpdated.addListener((details) => {
  if (details.frameId !== 0) return
  bumpGeneration(details.tabId)
})

chrome.alarms.create('piba-watchdog', { periodInMinutes: 0.5 })
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== 'piba-watchdog') return
  void ensureTransport()
  // A pi session can start at any moment and cannot reach out to the extension,
  // so adoption has to be pulled from this side: re-scan the port range and hand
  // over every bridge that answers. Cheap on loopback, and it is what makes a
  // second pi work without pressing Reconnect.
  void pushConfigsToOffscreen()
  // A service worker restart drops the debugger session, so a capture the user
  // switched on would quietly stop recording. Re-arm it on the same tick.
  if (memory.captureEnabled === true && typeof memory.captureTab === 'number') void rearmCapture()
})

// ------------------------------------------------------ shared-browser etiquette
// The human is usually in the same browser pi is driving. Record what they do,
// so a tool result can say "you are using this window" instead of pi silently
// fighting them for the tab, and so no call steals focus by default.

/** How long a human action counts as "right now". */
const PRESENCE_WINDOW_S = 90

/** @type {{at: number, tabId: number|null, windowId: number|null, kind: string}|null} */
let humanActivity = null

chrome.tabs.onActivated.addListener((active) => {
  humanActivity = { at: Date.now(), tabId: active.tabId, windowId: active.windowId, kind: 'tab' }
})

chrome.windows.onFocusChanged.addListener((windowId) => {
  humanActivity = typeof windowId === 'number' && windowId >= 0
    ? { at: Date.now(), tabId: null, windowId, kind: 'window' }
    : { at: Date.now(), tabId: null, windowId: null, kind: 'left-chrome' }
})

/**
 * One line telling the model whether the human is in that window, so a shared
 * browser becomes a stated fact instead of a silent fight over the tab.
 * @param {number} tabId - the tab pi is working on.
 * @returns {Promise<string>} a suffix for the tool text; empty when nothing was seen.
 */
async function presenceNote(tabId) {
  if (humanActivity === null) return ''
  const age = Math.round((Date.now() - humanActivity.at) / 1000)
  if (age > PRESENCE_WINDOW_S || humanActivity.kind === 'left-chrome') return ''
  if (humanActivity.tabId === tabId) {
    return `\n\n(note: the user switched to this tab ${age}s ago, so the page is in front of them while pi works in it)`
  }
  const siblings = await chrome.tabs.query({ active: true, windowId: humanActivity.windowId }).catch(() => [])
  const activeId = siblings.length > 0 ? siblings[0].id : undefined
  if (activeId === tabId) return ''
  return `\n\n(note: the user was in tab ${humanActivity.tabId} of that window ${age}s ago and pi did not move their focus; if they are typing in the same page, ask them to pause before pi continues)`
}

/**
 * Keep a running capture alive over a service worker restart or a navigation.
 * @returns {Promise<void>} nothing.
 */
async function rearmCapture() {
  const tabId = memory.captureTab
  if (typeof tabId !== 'number') return
  const tab = await chrome.tabs.get(tabId).catch(() => undefined)
  if (tab === undefined) {
    memory.captureEnabled = false
    memory.captureTab = null
    void persist()
    void persistCapture()
    return
  }
  try {
    await devtools.armCapture(tabId, tab.url)
  } catch (error) {
    log('devtools', `re-arming capture on tab ${tabId} failed: ${String((error && error.message) || error)}`, 'warn')
  }
}

/**
 * Start or stop the capture the user switched on, on the tab they picked or the
 * one in front of them. This is what makes "analyse the last minutes of
 * traffic" possible: Chrome only emits Network events while attached.
 * @param {boolean} on - whether capture should run.
 * @param {number|undefined} tabArg - the tab to record; undefined means the active one.
 * @returns {Promise<{text: string}>} what capture is doing now.
 */
async function setCapture(on, tabArg) {
  if (on !== true) {
    const previous = memory.captureTab
    memory.captureEnabled = false
    memory.captureTab = null
    if (typeof previous === 'number') {
      await devtools.handle('browser_devtools_network', { action: 'stop' }, previous).catch((error) => {
        log('devtools', `stopping the capture on tab ${previous} failed: ${String((error && error.message) || error)}`, 'warn')
      })
      // The stop call is refused once the setting is off, so make sure nothing
      // stays attached either way.
      devtools.releaseTab(previous)
    }
    await persist()
    await persistCapture()
    await paintBadge()
    log('devtools', 'continuous capture is off')
    return { text: 'Continuous capture is off: the debugger detached, so recorded request indices are no longer valid.' }
  }
  if (memory.controlEnabled !== true) {
    throw new ActionError('denied-by-user', 'page control is switched off in the pi Browser Assistant panel, so capture cannot start')
  }
  let tabId = typeof tabArg === 'number' ? tabArg : null
  if (tabId === null) {
    const active = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
    const usable = active.find((tab) => typeof tab.id === 'number' && undebuggableReason(tab.url) === undefined) ?? active[0]
    if (usable === undefined || usable.id === undefined) throw new ActionError('no-controlled-tab', 'no tab is in front of the user to record')
    tabId = usable.id
  }
  const tab = await chrome.tabs.get(tabId).catch(() => undefined)
  if (tab === undefined) throw new ActionError('no-controlled-tab', `tab ${tabId} no longer exists`)
  const why = undebuggableReason(tab.url)
  if (why !== undefined) throw new ActionError('devtools-unavailable', `${why} - continuous capture needs a normal http(s) page.`)
  // Moving the recording has to let go of the tab it came from, or the old tab stays
  // attached with nothing in the UI saying so (and Chrome cannot open DevTools there).
  const previous = memory.captureTab
  if (typeof previous === 'number' && previous !== tabId) {
    await devtools.handle('browser_devtools_network', { action: 'stop' }, previous).catch(() => {})
    devtools.releaseTab(previous)
    log('devtools', `continuous capture moved from tab ${previous} to tab ${tabId}`)
  }
  memory.captureEnabled = true
  memory.captureTab = tabId
  await persist()
  await persistCapture()
  const armed = await devtools.armCapture(tabId, tab.url)
  if (armed !== true) {
    memory.captureEnabled = false
    memory.captureTab = null
    await persist()
    await persistCapture()
    await paintBadge()
    throw new ActionError('devtools-unavailable', `continuous capture could not attach to tab ${tabId} (${tab.url}): ${armed}`)
  }
  await paintBadge()
  const opened = devtools.state().captures.find((entry) => entry.tabId === tabId)
  log('devtools', `continuous capture on tab ${tabId} (${tab.url})`)
  return {
    text: `Continuous capture is on for tab ${tabId} (${tab.url}): ${opened === undefined ? 'attached, recording' : `${opened.requests} requests / ${opened.console} console entries recorded so far`}. Chrome records from now on - requests made before this are not replayed. A navigation in this tab resets the captured indices. The debugger stays attached, so Chrome cannot open its own DevTools on this tab until capture is turned off.`,
  }
}

// ---------------------------------------------------------------- transport

async function ensureTransport() {
  await restore()
  if (typeof chrome.offscreen === 'undefined') {
    memory.lastError = 'this browser has no chrome.offscreen, so the WebSocket cannot be kept alive'
    log('sw', memory.lastError, 'error')
    return
  }
  try {
    let alive = []
    if (typeof chrome.runtime.getContexts === 'function') {
      alive = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })
    }
    if (alive.length > 0) {
      log('sw', 'offscreen document is already alive')
    } else {
      // Chrome keeps moving this call. Chrome 157 dropped WEB_SOCKET from the
      // reason enum (allowed: AUDIO_PLAYBACK, BATTERY_STATUS, BLOBS, CLIPBOARD,
      // DISPLAY_MEDIA, DOM_PARSER, DOM_SCRAPING, GEOLOCATION, IFRAME_SCRIPTING,
      // LOCAL_STORAGE, MATCH_MEDIA, TESTING, USER_MEDIA, WEB_RTC, WORKERS) and
      // made `justification` required, while older Chrome took reasonForOffscreen
      // and accepted WEB_SOCKET. Try the shapes in order and log which one landed.
      const candidates = [
        { reasons: ['DOM_SCRAPING'], justification: OFFSCREEN_JUSTIFICATION },
        { reasons: ['DOM_PARSER'], justification: OFFSCREEN_JUSTIFICATION },
        { reasons: ['WORKERS'], justification: OFFSCREEN_JUSTIFICATION },
        { reasons: ['WEB_SOCKET'], reasonForOffscreen: OFFSCREEN_JUSTIFICATION },
      ]
      let created = false
      let lastDetail = ''
      for (const candidate of candidates) {
        try {
          await chrome.offscreen.createDocument({ url: 'offscreen.html', ...candidate })
          log('sw', `created the offscreen document that owns the WebSocket (${candidate.reasons[0]})`)
          created = true
          break
        } catch (error) {
          // Error "Only a single offscreen document may be created" means it is alive.
          lastDetail = String(error && error.message)
          if (lastDetail.includes('single offscreen')) {
            log('sw', 'offscreen document is already alive (create call rejected, which is fine)')
            created = true
            break
          }
          log('sw', `offscreen createDocument refused (${candidate.reasons[0]}): ${lastDetail.slice(0, 160)}`, 'warn')
        }
      }
      if (!created) {
        memory.lastError = lastDetail
        log('sw', `chrome.offscreen.createDocument refused every known shape: ${lastDetail}`, 'error')
      }
    }
  } catch (error) {
    const detail = String(error && error.message)
    memory.lastError = detail
    log('sw', `chrome.offscreen.createDocument failed: ${detail}`, 'error')
  }
  void pushConfigToOffscreen()
}

async function restore() {
  try {
    const stored = await chrome.storage.session.get(['connections', 'followed', 'followedBy', 'opened', 'generations', 'captureTab'])
    if (Array.isArray(stored.connections)) {
      for (const entry of stored.connections) {
        if (entry === null || typeof entry !== 'object') continue
        const key = String(entry.key ?? '')
        // A pi link we already know about is live: its caps and connection state come
        // from the extension side and must not be rolled back to a stored snapshot.
        // ensureTransport() runs this on every watchdog alarm, and replacing a live
        // link there used to empty its tool list and mark it disconnected. Only
        // unseen keys are worker-restart survivors.
        if (key === '' || memory.connections.has(key)) continue
        const caller = newConnection(key, typeof entry.port === 'number' ? entry.port : null, entry.instanceId ?? null)
        caller.connected = entry.connected === true
        if (entry.caps !== null && typeof entry.caps === 'object') {
          caller.caps = { ...caller.caps, ...entry.caps }
        }
        caller.lastError = entry.lastError ?? null
        caller.label = typeof entry.label === 'string' ? entry.label : null
        caller.seenAt = typeof entry.seenAt === 'number' ? entry.seenAt : 0
        memory.connections.set(key, caller)
      }
    }
    // The browser state is not tied to a pi link, so it comes back on its own.
    if (typeof stored.followed === 'number') memory.followed = stored.followed
    if (typeof stored.followedBy === 'string') memory.followedBy = stored.followedBy
    if (Array.isArray(stored.opened)) memory.opened = new Set(stored.opened)
    if (typeof stored.captureTab === 'number') memory.captureTab = stored.captureTab
    if (stored.generations && typeof stored.generations === 'object') {
      memory.generations = new Map(Object.entries(stored.generations).map(([k, v]) => [Number(k), v]))
    }
    const local = await chrome.storage.local.get(['controlEnabled', 'devtoolsEnabled', 'trustedInputEnabled', 'captureEnabled'])
    memory.controlEnabled = local.controlEnabled !== false
    memory.devtoolsEnabled = local.devtoolsEnabled === true
    // Trusted input rides the debugger, so it cannot outlive its allowance.
    memory.trustedInputEnabled = local.trustedInputEnabled === true && memory.devtoolsEnabled === true
    memory.captureEnabled = local.captureEnabled === true
  } catch {
    /* first run */
  }
}

async function persist() {
  await chrome.storage.session.set({
    connections: connectionList().map((caller) => ({
      key: caller.key,
      port: caller.port,
      label: caller.label ?? null,
      instanceId: caller.instanceId,
      connected: caller.connected,
      lastError: caller.lastError ?? null,
      seenAt: caller.seenAt,
      caps: {
        snapshotMaxChars: caller.caps.snapshotMaxChars,
        maxInteractiveItems: caller.caps.maxInteractiveItems,
        screenshot: caller.caps.screenshot,
        tools: caller.caps.tools,
      },
    })),
    followed: memory.followed,
    followedBy: memory.followedBy,
    opened: [...memory.opened],
    captureTab: memory.captureTab,
    generations: Object.fromEntries(memory.generations),
  })
}

/**
 * The capture switch is a user setting, so it lives in chrome.storage.local and
 * must be written on every change: a service worker restart reads it back in
 * restore(), and losing it would silently stop recording.
 * @returns {Promise<void>} nothing.
 */
async function persistCapture() {
  try {
    await chrome.storage.local.set({ captureEnabled: memory.captureEnabled === true })
  } catch {
    /* storage is best effort */
  }
}

function bumpGeneration(tabId) {
  memory.generations.set(tabId, (memory.generations.get(tabId) ?? 0) + 1)
  void persist()
}

function generationOf(tabId) {
  return memory.generations.get(tabId) ?? 0
}

async function paintBadge() {
  const linked = connectionList().filter((caller) => caller.connected).length
  const sharing = memory.piRoster?.sessions?.length ?? 0
  try {
    await chrome.action.setBadgeText({ text: linked > 0 ? 'on' : '--' })
    await chrome.action.setBadgeBackgroundColor({ color: linked > 0 ? '#2ea043' : '#6e7781' })
    await chrome.action.setTitle({
      title: linked > 0
        ? `pi Browser Assistant: ${sharing > 0 ? `${sharing} pi session${sharing === 1 ? '' : 's'}` : 'pi'} driving one browser${memory.followed !== null ? ` (following tab ${memory.followed}${memory.followedBy ? ` by ${memory.followedBy}` : ''})` : ''}`
        : 'pi Browser Assistant: no broker to dial (start it with `net start piba-broker`, then the link comes up on its own)',
    })
  } catch {
    /* badge is cosmetic */
  }
}

// -------------------------------------------------------------------- calls

class ActionError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

function normaliseError(error) {
  if (error instanceof ActionError) return { code: error.code, message: error.message }
  const message = String((error && error.message) || error)
  if (message.includes('Cannot access a chrome') || message.includes('No matched extension')) {
    return { code: 'content-unavailable', message: `no pi Browser Assistant content script in that tab: ${message}` }
  }
  return { code: 'internal', message }
}

// `caller` is the connection the call arrived on: it decides whose caps apply and
// who gets named in the log. It never selects a browser state - there is one
// followed tab and one set of pi-owned tabs for the whole browser (ADR-0002).
async function handleCall(name, args, caller) {
  if (DEVTOOLS_TOOLS.has(name)) return await callDevTools(name, args)
  switch (name) {
    case 'browser_snapshot': return await callSnapshot(args, caller)
    case 'browser_get_text': return await callPage(args, 'get_text', caller)
    case 'browser_navigate': return await callNavigate(args, caller)
    case 'browser_reload': return await callHistory(args, 'reload', caller)
    case 'browser_back': return await callHistory(args, 'back', caller)
    case 'browser_forward': return await callHistory(args, 'forward', caller)
    case 'browser_open_tab': return await openTab(args, caller)
    case 'browser_list_tabs': return await listTabs(caller)
    case 'browser_follow_tab': return await followTab(args, caller)
    case 'browser_close_tab': return await closeTab(args, caller)
    case 'browser_release_tabs': return await releaseTabs()
    case 'browser_click': return await callPage(args, 'click', caller)
    case 'browser_type': return await callPage(args, 'type', caller)
    case 'browser_press': return await callPage(args, 'press', caller)
    case 'browser_scroll': return await callPage(args, 'scroll', caller)
    case 'browser_wait': return await callPage(args, 'wait', caller)
    case 'browser_screenshot': return await screenshot(args, caller)
    case 'browser_eval': return await evalInPage(args, caller)
    case 'browser_ping': return { text: await pingAll(caller) }
    case 'browser_watch_network': {
      if (memory.devtoolsEnabled !== true) {
        const approved = await requestApproval('browser_watch_network', args)
        if (!approved) {
          throw new ActionError('denied-by-user', 'the user did not approve starting a network capture. They can flip the capture switch in the pi Browser Assistant panel, or turn on "Allow developer tools" there so pi may attach without asking.')
        }
      }
      return await setCapture(args.on !== false, typeof args.tab === 'number' ? args.tab : undefined)
    }
    default: throw new ActionError('bad-args', `unknown browser tool: ${name}`)
  }
}

async function requireControl() {
  if (memory.controlEnabled !== true) {
    throw new ActionError('denied-by-user', 'page control is switched off in the pi Browser Assistant popup')
  }
}

// One followed tab for the whole browser: a call without `tab` means whichever tab
// the last follow left behind, whoever left it.
async function targetTab(args) {
  const tabId = typeof args.tab === 'number' ? args.tab : memory.followed
  if (tabId === null || tabId === undefined) {
    const active = await chrome.tabs.query({ active: true, currentWindow: false })
    const fallback = active.find((tab) => tab.url && /^https?:/.test(tab.url))
    if (fallback === undefined) {
      throw new ActionError('no-controlled-tab', 'no tab is followed and no http(s) tab is active. Open a page, or run browser_open_tab / browser_follow_tab first.')
    }
    memory.followed = fallback.id
    memory.followedBy = 'the active tab'
    await persist()
    return fallback
  }
  try {
    const tab = await chrome.tabs.get(tabId)
    if (memory.followed === null || memory.followed === tabId) {
      memory.followed = tabId
      await persist()
    }
    return tab
  } catch {
    memory.generations.delete(tabId)
    if (memory.followed === tabId) {
      memory.followed = null
      memory.followedBy = null
    }
    throw new ActionError('no-controlled-tab', `tab ${tabId} no longer exists. Call browser_list_tabs, then browser_follow_tab or browser_open_tab.`)
  }
}

function pageArgs(extra, caller) {
  const caps = (caller ?? currentConnection()).caps
  return {
    ...extra,
    maxChars: numberOr(extra.maxChars, caps.snapshotMaxChars, 500, 120000),
    maxItems: numberOr(extra.maxItems, caps.maxInteractiveItems, 5, 400),
    // The content script keeps a delta baseline per view, so two pi reading the same
    // tab do not each inherit the other's element numbering: the view is the caller.
    viewKey: (caller ?? currentConnection()).key,
  }
}

function numberOr(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.round(value)))
}

async function framesOf(tabId) {
  if (typeof chrome.webNavigation === 'undefined' || !chrome.webNavigation.getAllFrames) return [{ frameId: 0, url: '' }]
  try {
    const frames = await chrome.webNavigation.getAllFrames({ tabId })
    if (!Array.isArray(frames) || frames.length === 0) return [{ frameId: 0, url: '' }]
    const usable = frames.filter((frame) => !frame.url || /^https?:/.test(frame.url) || frame.frameId === 0)
    return usable.slice(0, MAX_FRAMES)
  } catch {
    return [{ frameId: 0, url: '' }]
  }
}

function frameBase(position) {
  return 1 + position * FRAME_BASE
}

function frameIndexOf(index) {
  if (typeof index !== 'number') return 0
  return Math.floor(Math.max(0, index - 1) / FRAME_BASE)
}

async function sendToFrame(tabId, frameId, action, args) {
  const response = await chrome.tabs.sendMessage(tabId, { piba: 'page', action, args }, { frameId })
  if (response === undefined || response === null) throw new ActionError('content-unavailable', 'the content script did not answer')
  if (response.ok !== true) throw new ActionError(response.error?.code || 'action-failed', response.error?.message || 'page action failed')
  return response
}

/** Reload the content script in a tab if it never answered (old tabs). */
async function injectContent(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['content.js'] })
  } catch {
    /* restricted page */
  }
}

async function callSnapshot(args, caller) {
  await requireControl()
  const tab = await targetTab(args)
  const generation = generationOf(tab.id)
  const frames = await framesOf(tab.id)
  const budget = pageArgs(args, caller)
  const sections = []
  let frameNote = null
  for (let position = 0; position < frames.length; position += 1) {
    const frame = frames[position]
    const frameArgs = {
      ...budget,
      generation,
      frameId: frame.frameId,
      base: frameBase(position),
    }
    if (position > 0) frameArgs.maxChars = Math.min(budget.maxChars, 3000)
    try {
      const result = await sendToFrame(tab.id, frame.frameId, 'snapshot', frameArgs)
      sections.push(position === 0 ? result.text : `\n--- frame ${frame.frameId}: ${frame.url} ---\n${result.text}`)
    } catch (error) {
      if (position === 0) {
        await injectContent(tab.id)
        try {
          const retry = await sendToFrame(tab.id, 0, 'snapshot', frameArgs)
          sections.push(retry.text)
          continue
        } catch (retryError) {
          throw new ActionError('content-unavailable', `no readable content script in tab ${tab.id} (${tab.url || 'unknown url'}). This page may be restricted (chrome://, web store, PDF viewer).`)
        }
      }
      frameNote = `${frameNote ? `${frameNote}; ` : ''}frame ${frame.frameId} (${frame.url || 'no url'}): ${String(error.message || error)}`
    }
  }
  const text = sections.join('\n') + (frameNote ? `\n\nSkipped frames: ${frameNote}. Cross-origin frames are readable only if the extension has access to their host.` : '') + await presenceNote(tab.id)
  return { text }
}

async function callPage(args, action, caller) {
  await requireControl()
  const tab = await targetTab(args)
  const generation = generationOf(tab.id)
  const position = args.index !== undefined ? frameIndexOf(args.index) : 0
  const frames = await framesOf(tab.id)
  const frame = frames[position] ?? frames[0]
  const frameArgs = { ...pageArgs(args, caller), generation, frameId: frame.frameId, base: frameBase(position) }
  if (action !== 'snapshot' && position > 0) frameArgs.maxChars = Math.min(frameArgs.maxChars, 3000)
  // Trusted input: the content script only resolves and positions the element;
  // the real (isTrusted) events come from the debugger, behind the same consent
  // gate as the other developer-tools calls.
  const trusted = await requireTrustedInput(action, args)
  if (trusted) frameArgs.trusted = true
  try {
    const result = await sendToFrame(tab.id, frame.frameId, action, frameArgs)
    if (result.trusted !== undefined && result.trusted !== null) {
      const text = await dispatchTrustedInput(tab, frame, frameArgs, action, result)
      return { text: `${text}${await presenceNote(tab.id)}` }
    }
    return { text: `${result.text}${await presenceNote(tab.id)}` }
  } catch (error) {
    if (error instanceof ActionError && error.code === 'content-unavailable') {
      await injectContent(tab.id)
      try {
        const retry = await sendToFrame(tab.id, frame.frameId, action, frameArgs)
        if (retry.trusted !== undefined && retry.trusted !== null) {
          const text = await dispatchTrustedInput(tab, frame, frameArgs, action, retry)
          return { text: `${text}${await presenceNote(tab.id)}` }
        }
        return { text: `${retry.text}${await presenceNote(tab.id)}` }
      } catch {
        /* fall through to the original error */
      }
    }
    throw error
  }
}

/** Page actions the debugger can run with real, isTrusted input events. */
const TRUSTED_ACTIONS = new Set(['click', 'type', 'press', 'scroll'])

/**
 * Decide whether a page action runs with trusted input, and get the user's
 * consent when it must. The standing switch wins unless the call opts out with
 * trusted: false; a call opts in with trusted: true through the same approval
 * prompt as any other debugger use.
 * @param {string} action - the page action name.
 * @param {object} args - the tool arguments.
 * @returns {Promise<boolean>} whether to run with trusted input.
 */
async function requireTrustedInput(action, args) {
  if (!TRUSTED_ACTIONS.has(action)) return false
  if (args.trusted === false) return false
  if (args.trusted !== true && memory.trustedInputEnabled !== true) return false
  if (memory.devtoolsEnabled === true) return true
  const name = `browser_${action}`
  const approved = await requestApproval(name, args)
  if (!approved) {
    throw new ActionError('denied-by-user', `the user did not approve this trusted-input call (${describeCall(name, args)}). Ask them to approve it in the pi Browser Assistant side panel, or to turn on "Allow developer tools" there.`)
  }
  // The approval is the request: let exactly one call past the layer's own gate.
  devtools.allowOnce()
  return true
}

/**
 * Dispatch one trusted input action through the debugger and report it in the
 * shape the content-script action would have returned.
 * @param {object} tab - the target tab.
 * @param {object} frame - the frame the content script resolved the element in.
 * @param {object} frameArgs - the frame arguments (for the follow-up snapshot).
 * @param {string} action - the page action name.
 * @param {object} result - the content script's trusted payload.
 * @returns {Promise<string>} the model-facing text.
 */
async function dispatchTrustedInput(tab, frame, frameArgs, action, result) {
  const payload = result.trusted
  await devtools.trustedInput(tab.id, tab.url, payload)
  let line
  if (action === 'click') line = `Clicked ${payload.role} "${payload.label}".`
  else if (action === 'type') line = `Typed ${String(payload.text ?? '').length} char(s) into ${payload.fieldKind} "${payload.label || 'unlabelled'}".`
  else if (action === 'press') line = `Pressed ${(Array.isArray(payload.modifiers) && payload.modifiers.length > 0 ? `${payload.modifiers.join('+')}+` : '')}${payload.key}.`
  else line = `Scrolled ${payload.direction}.`
  // The page just changed, so the follow-up is the same settle-then-snapshot the
  // content-script actions do themselves; `silent` drops its "Waited" prefix.
  const follow = await sendToFrame(tab.id, frame.frameId, 'wait', { ...frameArgs, trusted: undefined, ms: 250, silent: true })
  return `${line} (trusted input)\n\n${follow.text}`
}

function httpUrl(raw) {
  const value = String(raw ?? '').trim()
  let url
  try {
    url = new URL(value)
  } catch {
    // Bare hostnames and search-style input: treat as a search rather than a file.
    try {
      url = new URL(`https://${value}`)
    } catch {
      throw new ActionError('bad-args', `not a usable url: ${value}`)
    }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ActionError('bad-args', `refusing to navigate to a ${url.protocol} url; only http(s) is allowed`)
  }
  return url.href
}

async function waitComplete(tabId, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId)
    if (tab.status === 'complete') return tab
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  return await chrome.tabs.get(tabId)
}

async function callNavigate(args, caller) {
  await requireControl()
  const tab = await targetTab(args)
  const url = httpUrl(args.url)
  bumpGeneration(tab.id)
  const updated = await chrome.tabs.update(tab.id, { url })
  await waitComplete(updated.id)
  const snapshot = await callSnapshot({ ...args, tab: tab.id, delta: false }, caller)
  return { text: `Navigated tab ${tab.id} to ${url}\n\n${snapshot.text}` }
}

async function callHistory(args, direction, caller) {
  await requireControl()
  const tab = await targetTab(args)
  bumpGeneration(tab.id)
  if (direction === 'reload') await chrome.tabs.reload(tab.id)
  else if (direction === 'back') await chrome.tabs.goBack(tab.id)
  else await chrome.tabs.goForward(tab.id)
  await waitComplete(tab.id)
  const snapshot = await callSnapshot({ ...args, tab: tab.id, delta: false }, caller)
  const where = direction === 'reload' ? 'Reloaded' : direction === 'back' ? 'Went back' : 'Went forward'
  return { text: `${where} tab ${tab.id} (now ${tab.url || 'unknown url'}).\n\n${snapshot.text}` }
}

async function openTab(args, caller) {
  await requireControl()
  const url = httpUrl(args.url)
  const active = args.active !== false
  const tab = await chrome.tabs.create({ url, active })
  if (tab.id !== undefined) memory.opened.add(tab.id)
  if (active) {
    memory.followed = tab.id
    memory.followedBy = nameOf(caller ?? currentConnection())
    await persist()
  }
  await waitComplete(tab.id)
  const fresh = await chrome.tabs.get(tab.id)
  return {
    text: `Opened tab ${tab.id} (${active ? 'active, now followed' : 'background; the followed tab is unchanged'})\nURL: ${fresh.url}\nTitle: ${fresh.title || '(no title yet)'}\n\nRead it with browser_snapshot {"tab": ${tab.id}} or browser_get_text {"tab": ${tab.id}}.`,
    json: { tabId: tab.id },
  }
}

async function listTabs(caller) {
  const tabs = await chrome.tabs.query({})
  const lines = []
  for (const tab of tabs) {
    if (tab.url === undefined) continue
    const marks = []
    if (memory.followed === tab.id) marks.push('followed')
    if (memory.opened.has(tab.id)) marks.push('opened-by-pi')
    if (tab.active) marks.push('active')
    lines.push(`[${tab.id}] ${tab.status === 'complete' ? '' : '(...) '}${(tab.title || '(no title)').slice(0, 80)}\n      ${tab.url}${marks.length > 0 ? `  << ${marks.join(', ')}` : ''}`)
  }
  if (lines.length === 0) return { text: 'No readable tabs.' }
  // One set of pi-owned tabs for the whole browser, so a tab another pi opened is
  // marked the same way as one this pi opened - and browser_release_tabs clears all
  // of them, not just the caller's (ADR-0002).
  // The count of fellow pi comes from the broker roster. The extension's own connection
  // records are not that count: they also hold the link the extension dialed, keyed by
  // bridge port, and the side panel's caller - neither is a pi, and counting records once
  // made a lone pi believe a second one was driving its browser.
  const roster = Array.isArray(memory.piRoster?.sessions) ? memory.piRoster.sessions : []
  const others = roster.filter((entry) => entry.key !== (caller ?? currentConnection()).key)
  return {
    text: `${tabs.length} tab(s). Follow a tab with browser_follow_tab {"tab": id}, then drive it.${others.length > 0 ? `\n${others.length} other pi is/are driving this same browser: one followed tab (currently ${memory.followed === null ? 'none' : memory.followed}${memory.followedBy ? `, followed by ${memory.followedBy}` : ''}), and browser_release_tabs clears every tab pi opened.` : ''}\n\n${lines.join('\n')}`,
    json: { tabs: tabs.map((tab) => ({ id: tab.id, url: tab.url, title: tab.title, followed: memory.followed === tab.id, openedByPi: memory.opened.has(tab.id) })) },
  }
}

async function followTab(args, caller) {
  const tabId = typeof args.tab === 'number' ? args.tab : null
  if (tabId === null) throw new ActionError('bad-args', 'browser_follow_tab needs a tab id from browser_list_tabs')
  const tab = await chrome.tabs.get(tabId)
  const who = nameOf(caller ?? currentConnection())
  const previousBy = memory.followedBy
  const previous = memory.followed
  memory.followed = tabId
  memory.followedBy = who
  await persist()
  await paintBadge()
  if (args.activate !== false) await chrome.tabs.update(tabId, { active: true })
  // One followed tab, so a follow is a claim the other pi can see after the fact:
  // say who took it, in the answer and in the log the user can read.
  const taken = previous !== null && previous !== tabId
    ? ` This was tab ${previous}${previousBy && previousBy !== who ? `, which ${previousBy} had followed` : ''}; every pi on this browser now shares tab ${tabId}.`
    : ''
  log('sw', `${who} followed tab ${tabId}${taken}`)
  return { text: `Now following tab ${tabId}: ${tab.url || '(no url)'}.${taken}` }
}

async function closeTab(args, caller) {
  const tabId = typeof args.tab === 'number' ? args.tab : null
  if (tabId === null) throw new ActionError('bad-args', 'browser_close_tab needs a tab id')
  // One set of pi-owned tabs for the whole browser: pi may close any tab pi opened,
  // whichever pi opened it, because it is still pi's own mess. What stays off-limits
  // is the human's tab (ADR-0002).
  if (!memory.opened.has(tabId)) {
    throw new ActionError('denied-by-user', `tab ${tabId} is not a tab pi opened, so pi will not close it - that is the user's tab. browser_release_tabs closes every tab pi opened; the user closes their own tab in the browser.`)
  }
  await chrome.tabs.remove(tabId)
  memory.opened.delete(tabId)
  if (memory.followed === tabId) {
    memory.followed = null
    memory.followedBy = null
  }
  await persist()
  log('sw', `${nameOf(caller ?? currentConnection())} closed tab ${tabId}, which pi had opened`)
  return { text: `Closed tab ${tabId}.` }
}

async function releaseTabs() {
  const ids = [...memory.opened]
  let closed = 0
  for (const id of ids) {
    try {
      await chrome.tabs.remove(id)
      closed += 1
    } catch {
      /* already gone */
    }
  }
  memory.opened.clear()
  if (memory.followed !== null && ids.includes(memory.followed)) {
    memory.followed = null
    memory.followedBy = null
  }
  await persist()
  await paintBadge()
  return { text: `Closed ${closed} tab(s) that pi opened.` }
}

async function pingAll(caller) {
  const tab = await targetTab({})
  const result = await sendToFrame(tab.id, 0, 'ping', { generation: generationOf(tab.id) })
  return `tab ${tab.id} alive: ${result.url}`
}

async function screenshot(args, caller) {
  await requireControl()
  const tab = await targetTab(args)
  // The caller's caps, not the browser's: whether screenshots are allowed is what
  // that pi advertised, and one pi must not inherit another pi's permission.
  if ((caller ?? currentConnection()).caps.screenshot !== true) throw new ActionError('internal', 'screenshots are not enabled by the bridge')
  if (devtools.hasSession(tab.id)) {
    // The debugger photographs a background tab without touching the window, so
    // a screenshot never moves the human's tab.
    const shotArgs = { tab: tab.id, quality: args.quality, fullPage: args.fullPage === true }
    if (memory.captureEnabled === true && memory.captureTab === tab.id) {
      // The user's own capture switch is the consent: grant this one call past the
      // setting-off gate instead of asking again for a tab they are already watching.
      devtools.allowOnce()
      return await devtools.handle('browser_devtools_screenshot', shotArgs, tab.id)
    }
    return await callDevTools('browser_devtools_screenshot', shotArgs)
  }
  let moved = null
  if (tab.active !== true) {
    const siblings = await chrome.tabs.query({ active: true, windowId: tab.windowId }).catch(() => [])
    const before = siblings.length > 0 ? siblings[0].id : undefined
    await chrome.tabs.update(tab.id, { active: true })
    await new Promise((resolve) => setTimeout(resolve, 250))
    const now = await chrome.tabs.get(tab.id).catch(() => undefined)
    if (now?.active !== true) {
      throw new ActionError('action-failed', `the capture was skipped: the user is using that window right now, so tab ${tab.id} never came to the front. Ask them to let pi have the window, or read the page with browser_snapshot instead of browser_screenshot.`)
    }
    if (before !== undefined && before !== tab.id) moved = before
  }
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 70 })
  if (moved !== null) await chrome.tabs.update(moved, { active: true }).catch(() => {})
  const match = /^data:([^;,]+)[^,]*,(.*)$/s.exec(String(dataUrl ?? ''))
  if (match === null) throw new ActionError('internal', 'the screenshot came back in an unexpected format')
  const note = moved === null ? '' : `(tab ${tab.id} came to the front to be captured, then tab ${moved} was put back)\n`
  return {
    text: `${note}Captured tab ${tab.id} (${tab.url}). Use browser_snapshot when text is enough - screenshots cost far more context. With the panel's capture switch on, pi photographs this tab through the debugger instead, without moving your window.`,
    image: { data: match[2], mimeType: match[1] },
  }
}

/**
 * Evaluate an expression in a tab.
 *
 * Chrome blocks `new Function` inside content scripts with the extension's own
 * MV3 content security policy (script-src 'self' 'wasm-unsafe-eval' ... and no
 * unsafe-eval), and a page's own policy blocks it in the page world. So this
 * walks a ladder: isolated content world, then page world, then the debugger,
 * which answers Runtime.evaluate without consulting any policy. The last step
 * is a developer-tools call, so it goes through the same consent gate.
 *
 * @param {object} args - tool arguments.
 * @returns {Promise<{text: string}>} the value the expression produced.
 */
async function evalInPage(args, caller) {
  await requireControl()
  const tab = await targetTab(args)
  const expression = String(args.expression ?? '')
  if (expression.length === 0) throw new ActionError('bad-args', 'browser_eval needs an expression')
  const frameId = args.index !== undefined ? (await framesOf(tab.id))[frameIndexOf(args.index)]?.frameId ?? 0 : 0
  const worlds = args.pageWorld === true ? ['MAIN', 'ISOLATED'] : ['ISOLATED', 'MAIN']
  const blocked = []
  for (const world of worlds) {
    const injected = await chrome.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [frameId] },
      world,
      func: (source) => {
        try {
          // eslint-disable-next-line no-new-func
          const value = new Function(`"use strict"; return (${source});`)()
          const text = typeof value === 'string' ? value : JSON.stringify(value)
          return { ok: true, text: text === undefined ? 'undefined' : String(text) }
        } catch (error) {
          return { ok: false, message: String((error && error.message) || error) }
        }
      },
      args: [expression],
    }).catch((error) => { throw new ActionError('internal', `the eval could not be injected into ${world}: ${String(error && error.message)}`) })
    const outcome = injected?.[0]?.result
    if (outcome === undefined) {
      blocked.push(`${world === 'MAIN' ? 'page world' : 'isolated world'}: the injection produced no result`)
      continue
    }
    if (outcome.ok === true) {
      return { text: formatEval(outcome.text, `the ${world === 'MAIN' ? 'page world' : 'isolated content world'} of tab ${tab.id}`, args) }
    }
    blocked.push(`${world === 'MAIN' ? 'page world' : 'isolated world'}: ${outcome.message}`)
  }

  // Only a policy refusal justifies the debugger: the page (or Chrome itself)
  // refused to compile our code. A broken expression is the caller's problem, and
  // sending that to the debugger would demand the user's consent for nothing.
  const policyBlocked = blocked.some((line) => /content security policy|unsafe-eval|produced no result/i.test(line))
  if (!policyBlocked) {
    throw new ActionError(
      'action-failed',
      `browser_eval could not run the expression: ${blocked.join('; ')}. Neither world could evaluate it, which usually means the expression is not a valid JavaScript expression; no developer-tools approval was requested.`,
    )
  }

  // Neither scripting world could compile the code: take it to the debugger.
  log('sw', `browser_eval fell back to the debugger on tab ${tab.id} (${blocked[0] ?? ''})`, 'warn')
  let outcome
  try {
    const result = await callDevTools('browser_console_eval', { expression, tab: tab.id, frame: args.frame, maxChars: args.maxChars })
    return { text: `${result.text}\n\n(browser_eval used the debugger because ${blocked.join('; ')})` }
  } catch (error) {
    outcome = error
  }
  const advice = memory.devtoolsEnabled === true
    ? 'The debugger path failed too.'
    : 'To let pi run JavaScript on pages like this, ask the user to turn on "Allow developer tools" in the pi Browser Assistant side panel (or approve this call when prompted) - the debugger answers questions without obeying the page content security policy.'
  throw new ActionError(
    'action-failed',
    `browser_eval could not run the expression: ${blocked.join('; ')}. ${advice}${outcome instanceof ActionError ? ` Debugger said: ${outcome.message}` : ''}`,
  )
}

/**
 * @param {string} text - the produced value as text.
 * @param {string} where - where it ran, for the header line.
 * @param {object} args - tool arguments (for maxChars).
 * @returns {string} the header plus the possibly truncated value.
 */
function formatEval(text, where, args) {
  const budget = numberOr(args.maxChars, 4000, 200, 60000)
  const body = text.length > budget ? `${text.slice(0, budget)}\n[truncated ${text.length - budget} chars]` : text
  return `Evaluated in ${where}:\n${body}`
}

// -------------------------------------------------------------------- popup

function handlePopup(action, value, respond) {
  if (action === 'status') {
    const caller = currentConnection()
    const roster = Array.isArray(memory.piRoster?.sessions) ? memory.piRoster.sessions : []
    respond({
      // Both pages gate on this key (`popup.js:29`, `panel.js:230`): a reply without it
      // is rendered as "the extension worker did not answer" even though the worker
      // answered in full. That is exactly how the whole panel once went red while the
      // badge stayed green and pi's tools worked.
      ok: true,
      // What the piba broker last broadcast: which pi sessions share this browser.
      broker: memory.piRoster,
      // One browser state for every pi (ADR-0002): the panel shows the followed tab
      // and the pi-owned tabs as facts about Chrome, not per pi.
      connected: anyConnected(),
      piCount: roster.length,
      piSessions: roster.map((entry) => (typeof entry.label === 'string' && entry.label !== '' ? entry.label : String(entry.key ?? '').slice(0, 8))),
      followed: memory.followed,
      followedBy: memory.followedBy,
      opened: [...memory.opened],
      lastError: memory.lastError ?? caller.lastError ?? null,
      controlEnabled: memory.controlEnabled !== false,
      devtoolsEnabled: memory.devtoolsEnabled === true,
      trustedInputEnabled: memory.trustedInputEnabled === true,
      devtools: devtools.state(),
      tools: Array.isArray(caller.caps.tools) ? caller.caps.tools : [],
      captureEnabled: memory.captureEnabled === true,
      captureTab: memory.captureTab,
      approvals: pendingApprovals(),
      ports: BRIDGE_PORTS,
    })
    return undefined
  }
  if (action === 'follow') {
    // The side panel has no inspected page, so the caller may name the tab. From
    // DevTools the inspected tab is the obvious one and arrives in `value`.
    const wanted = typeof value === 'number' ? value : null
    if (wanted !== null) {
      memory.followed = wanted
      memory.followedBy = 'the user, from the panel'
      persist().then(() => paintBadge()).catch(() => {})
      respond({ ok: true, followed: wanted })
      return undefined
    }
    chrome.tabs.query({ active: true, currentWindow: true }, async (tabs) => {
      const tab = tabs[0]
      if (tab === undefined || tab.id === undefined) return respond({ ok: false, error: 'no active tab' })
      memory.followed = tab.id
      memory.followedBy = 'the user, from the panel'
      await persist()
      await paintBadge()
      respond({ ok: true, followed: tab.id })
    })
    return true
  }
  if (action === 'unfollow') {
    memory.followed = null
    memory.followedBy = null
    persist().then(() => paintBadge()).catch(() => {})
    respond({ ok: true })
    return undefined
  }
  if (action === 'tabs') {
    // The panel's tab picker has to list the browser's tabs, not just the ones pi
    // has followed or opened: asking the bridge for browser_list_tabs returns an
    // empty list until pi has touched something, which left the picker with only
    // the default entry. Non-debuggable pages are left out, because recording one
    // is impossible anyway.
    chrome.tabs.query({}, (all) => {
      const tabs = all
        .filter((tab) => typeof tab.id === 'number' && undebuggableReason(tab.url) === undefined)
        .map((tab) => ({
          id: tab.id,
          url: tab.url ?? '',
          title: tab.title ?? '',
          active: tab.active === true,
          followed: memory.followed === tab.id,
          opened: memory.opened.has(tab.id),
          windowId: tab.windowId,
        }))
      respond({ ok: true, tabs })
    })
    return true
  }
  if (action === 'close-tabs') {
    releaseTabs().then((result) => respond({ ok: true, text: result.text }), (error) => respond({ ok: false, error: normaliseError(error) }))
    return true
  }
  if (action === 'set-capture') {
    // The panel sends {on, tab}; a bare boolean from anywhere else means on/off
    // for whatever is in front of the user.
    const wanted = value !== null && typeof value === 'object' ? value : { on: value === true }
    setCapture(wanted.on === true, typeof wanted.tab === 'number' ? wanted.tab : undefined)
      .then((result) => respond({ ok: true, text: result.text }), (error) => respond({ ok: false, error: normaliseError(error) }))
    return true
  }
  if (action === 'toggle') {
    memory.controlEnabled = value === true
    if (memory.controlEnabled !== true) {
      for (const entry of pendingApprovals()) decideApproval(entry.id, false)
      devtools.revoke()
    }
    chrome.storage.local.set({ controlEnabled: memory.controlEnabled }).then(() => respond({ ok: true, controlEnabled: memory.controlEnabled }))
    return true
  }
  if (action === 'toggle-devtools') {
    memory.devtoolsEnabled = value === true
    const done = () => respond({ ok: true, devtoolsEnabled: memory.devtoolsEnabled, trustedInputEnabled: memory.trustedInputEnabled, devtools: devtools.state() })
    if (memory.devtoolsEnabled !== true) {
      // Turning the setting off must end any session that is running, or the
      // debugger would keep capturing after the user said stop. The capture
      // switch and trusted input go with it: nothing may stay attached behind
      // the user's back.
      for (const entry of pendingApprovals()) decideApproval(entry.id, false)
      memory.captureEnabled = false
      memory.captureTab = null
      memory.trustedInputEnabled = false
      chrome.storage.local.set({ captureEnabled: false, trustedInputEnabled: false })
      void persist()
      devtools.revoke().then(done, done)
    } else {
      devtools.resume()
      done()
    }
    chrome.storage.local.set({ devtoolsEnabled: memory.devtoolsEnabled })
    return true
  }
  if (action === 'toggle-trusted-input') {
    memory.trustedInputEnabled = value === true
    if (memory.trustedInputEnabled === true && memory.devtoolsEnabled !== true) {
      // Trusted input rides the debugger, so allowing it means allowing that
      // too: one switch the user can understand, no hidden second allowance.
      memory.devtoolsEnabled = true
      devtools.resume()
      chrome.storage.local.set({ devtoolsEnabled: true })
    } else if (memory.trustedInputEnabled !== true && memory.devtoolsEnabled !== true) {
      // Nothing else needs the debugger, so a session trusted input asked for
      // must not stay attached behind the user's back.
      devtools.revoke().catch(() => {})
    }
    chrome.storage.local.set({ trustedInputEnabled: memory.trustedInputEnabled })
    respond({ ok: true, trustedInputEnabled: memory.trustedInputEnabled, devtoolsEnabled: memory.devtoolsEnabled, devtools: devtools.state() })
    return true
  }
  if (action === 'approve' || action === 'refuse') {
    const found = decideApproval(String(value), action === 'approve')
    respond({ ok: found, approvals: pendingApprovals(), error: found ? undefined : { message: 'that request is already answered or expired' } })
    return true
  }
  if (action === 'approvals') {
    respond({ ok: true, approvals: pendingApprovals(), devtoolsEnabled: memory.devtoolsEnabled === true })
    return true
  }
  if (action === 'reconnect') {
    bridgeConfig = null
    lastPushed = null
    log('popup', 'user asked for a reconnect')
    ensureTransport().then(() => respond({ ok: true }), (error) => respond({ ok: false, error: String(error && error.message) }))
    return true
  }
  if (action === 'log') {
    respond({ ok: true, lines: logLines(numberOr(value, 40, 5, LOG_LIMIT)) })
    return undefined
  }
  if (action === 'diagnose') {
    log('popup', 'user ran the connection check')
    // Do not drop bridgeConfig here: pi stops publishing the token while a
    // connection is live, and re-discovery would then hand out an empty token.
    discoverBridge().then(async (config) => {
      if (config !== null) await pushConfigToOffscreen()
      respond({ ok: true, lines: logLines(40), found: config !== null })
    }, (error) => respond({ ok: false, error: String(error && error.message) }))
    return true
  }
  respond({ ok: false, error: `unknown popup action: ${action}` })
  return undefined
}
