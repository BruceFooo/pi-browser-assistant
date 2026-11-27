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

// Several pi sessions can be live on this machine at once, and the offscreen
// document keeps one socket per bridge. Everything that belongs to ONE pi (which
// tab it follows, which tabs it opened, the snapshot budget that pi asked for) is
// therefore kept per session, so that one pi cannot close or re-follow another
// pi's tabs and one pi's budget cannot shrink another pi's snapshots. What stays
// browser-global is deliberately shared: the element numbering bands (the same
// page gives the same numbers), the user's switches, the capture, and the consent
// approvals.

/**
 * One pi session's view of the browser.
 * @param {string} key - the session key (the bridge port, or 'default' for calls
 *   that arrive without a port).
 * @param {number|null} port - the bridge port, when known.
 * @param {string|null} instanceId - the bridge instance, when known.
 * @returns {object} a fresh session.
 */
function newSession(key, port, instanceId) {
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
    followed: null,
    opened: new Set(),
  }
}

/** In-memory mirror of chrome.storage.session state (service worker restarts). */
const memory = {
  /** session key -> session. */
  sessions: new Map(),
  /** the session port-less calls and the panel act on. */
  primary: null,
  generations: new Map(),
  /** the last transport-level failure (no bridge found, no offscreen document). */
  lastError: null,
  /** the roster the piba broker last broadcast: pi sessions sharing one link. */
  brokerRoster: null,
  controlEnabled: true,
  devtoolsEnabled: false,
  captureEnabled: false,
  captureTab: null,
}

/**
 * @param {number|string|null} port - the bridge port a message names, if any.
 * @param {string|null} [instanceId] - the bridge instance id, when known.
 * @param {{create?: boolean}} [opts] - pass create:false to only look up.
 * @returns {object} the session that message belongs to.
 */
function sessionFor(port, instanceId = null, opts = {}) {
  const key = typeof port === 'number' ? String(port) : String(port ?? memory.primary ?? 'default')
  let session = memory.sessions.get(key)
  if (session === undefined) {
    if (opts.create === false) return null
    session = newSession(key, typeof port === 'number' ? port : null, instanceId)
    memory.sessions.set(key, session)
  }
  // A bridge that restarts on the same port is a new pi session: its followed tab
  // and its opened tabs belong to a pi process that no longer exists.
  if (instanceId !== null && session.instanceId !== null && session.instanceId !== instanceId) {
    log('sw', `pi on port ${key} restarted (instance ${String(session.instanceId).slice(0, 8)} -> ${String(instanceId).slice(0, 8)}): dropping its followed tab and its ${session.opened.size} opened tab(s)`)
    session.followed = null
    session.opened = new Set()
  }
  if (instanceId !== null) session.instanceId = instanceId
  return session
}

/** @returns {Array<object>} every known session. */
function sessionList() {
  return [...memory.sessions.values()]
}

/**
 * The session to use when a message does not name one: the one the user or pi
 * last used, else the newest linked one.
 * @returns {object} a session (created when this is the first message at all).
 */
function primarySession() {
  const known = sessionList()
  if (known.length === 0) return sessionFor('default')
  const wanted = memory.primary === null ? null : memory.sessions.get(memory.primary)
  if (wanted !== null && wanted !== undefined) return wanted
  const linked = known.filter((session) => session.connected).sort((a, b) => b.seenAt - a.seenAt)
  return linked.length > 0 ? linked[0] : known.sort((a, b) => b.seenAt - a.seenAt)[0]
}

/** @returns {boolean} whether any pi session is linked right now. */
function anyConnected() {
  return sessionList().some((session) => session.connected)
}

/**
 * A piba broker tells us a pi session changed its id: pi forks a fresh session when
 * it compacts the context, and a session switch re-registers the same pi under a new
 * key. The followed tab and the tabs pi opened belong to that pi session, not to the
 * id, so carry them over instead of orphaning them.
 * @param {string} detail - JSON `{from,to,close}` as the broker sends it; `close` is the
 * list of tabs the old session opened that the switch wants shut (never the followed tab).
 * @returns {void} nothing.
 */
function migrateSession(detail) {
  const parsed = parseDetail(detail)
  const from = typeof parsed.from === 'string' ? parsed.from : ''
  const to = typeof parsed.to === 'string' ? parsed.to : ''
  if (from === '' || to === '' || from === to) return
  const previous = memory.sessions.get(from)
  if (previous === undefined) return
  const current = memory.sessions.get(to)
  if (current === undefined) {
    memory.sessions.delete(from)
    previous.key = to
    memory.sessions.set(to, previous)
  } else {
    if (current.followed === null) current.followed = previous.followed
    for (const tabId of previous.opened) current.opened.add(tabId)
    memory.sessions.delete(from)
  }
  const kept = memory.sessions.get(to)
  if (kept === undefined) return
  if (memory.primary === from) memory.primary = to
  // The broker sends `close` when a pi switched session inside one process: the tabs the
  // previous session opened are shut, except the one it was following (that one is the
  // handoff). It sends `close: []` when the pi process itself came back, so a restart or
  // a crash keeps the browser exactly as the human left it.
  const close = Array.isArray(parsed.close)
    ? parsed.close.filter((id) => typeof id === 'number' && Number.isFinite(id) && id !== kept.followed)
    : []
  for (const tabId of close) kept.opened.delete(tabId)
  if (close.length > 0) void closeOrphanedTabs(close)
  log('sw', `pi session ${to.slice(0, 8)} took over the browser state of ${from.slice(0, 8)} (followed ${String(kept.followed)}, ${kept.opened.size} pi-owned tab(s))`)
  void persist()
}

/**
 * Close tabs a pi session left behind after a switch. Only ever called with tab ids the
 * broker attributes to that session, so a human's own tabs are never touched.
 * @param {number[]} tabIds - tabs to close.
 * @returns {Promise<void>} resolves once each tab is gone or found already closed.
 */
async function closeOrphanedTabs(tabIds) {
  let closed = 0
  for (const tabId of tabIds) {
    try {
      await chrome.tabs.remove(tabId)
      closed += 1
    } catch {
      // Already closed, or Chrome refused (an app window): not worth failing the handoff.
    }
  }
  if (closed > 0) log('sw', `closed ${closed} tab(s) the previous pi session had open`)
}

/**
 * Remember the roster of pi sessions the broker is multiplexing over this one link,
 * so the panel can say how many pi are sharing the browser.
 * @param {string} detail - JSON `{bridgePort,extensionLinked,sessions:[{key,label,pid,opened}]}`.
 * @returns {void} nothing.
 */
function noteBrokerRoster(detail) {
  const parsed = parseDetail(detail)
  if (!Array.isArray(parsed.sessions)) return
  memory.brokerRoster = {
    at: Date.now(),
    bridgePort: typeof parsed.bridgePort === 'number' ? parsed.bridgePort : null,
    extensionLinked: parsed.extensionLinked === true,
    sessions: parsed.sessions,
  }
  // The roster is the only place the extension learns what a broker-fed session is
  // called, and the panel labels sessions by name now that they have no port.
  for (const entry of parsed.sessions) {
    const key = typeof entry.key === 'string' ? entry.key : ''
    const label = typeof entry.label === 'string' ? entry.label.trim() : ''
    const session = key === '' ? undefined : memory.sessions.get(key)
    if (session !== undefined && label !== '') session.label = label
  }
  log('sw', `broker roster: ${parsed.sessions.length} pi session(s) share one extension link (${parsed.sessions.map((entry) => String(entry.key ?? '').slice(0, 8)).join(', ')})`)
}

/**
 * A pi asked the broker to stop treating its tabs as owned (the counterpart of
 * browser_release_tabs), so forget what we attributed to that session key.
 * @param {string} detail - JSON `{key,detail}` as the broker sends it.
 * @returns {void} nothing.
 */
function releaseSessionState(detail) {
  const parsed = parseDetail(detail)
  const key = typeof parsed.key === 'string' ? parsed.key : ''
  const session = key === '' ? null : memory.sessions.get(key)
  if (session === null || session === undefined) return
  log('sw', `pi session ${key.slice(0, 8)} released its ${session.opened.size} tab(s); the tabs stay open and are no longer pi-owned`)
  session.opened = new Set()
  session.followed = null
  void persist()
}

/**
 * @param {string|undefined} detail - a JSON payload the broker attached to an event.
 * @returns {object} the parsed payload, or an empty object when it is not JSON.
 */
function parseDetail(detail) {
  try {
    const parsed = JSON.parse(String(detail ?? ''))
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * Name the session a call belongs to and make it the primary one, so the panel
 * and port-less messages follow the pi that is actually working.
 * @param {number|null} port - the bridge port named by the message, if any.
 * @param {string|null} [instanceId] - the bridge instance id, when known.
 * @returns {object} the session.
 */
function touchSession(port, instanceId = null) {
  const session = sessionFor(port, instanceId)
  session.seenAt = Date.now()
  // A number is a bridge port and a non-empty string is a broker session key: both
  // mean this pi is the one working, so the panel and port-less messages follow it.
  if (typeof port === 'number' || (typeof port === 'string' && port !== '') || memory.primary === null) {
    memory.primary = session.key
  }
  return session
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
        log('sw', `pi on port ${port} withholds its token while an extension is connected; keeping the token already in hand`)
        return bridgeConfig
      }
      bridgeConfig = {
        port: body.port,
        wsPath: body.wsPath,
        token: body.token,
        instanceId: body.instanceId ?? null,
        version: body.version ?? null,
      }
      log('sw', `found pi on port ${port} (instance ${String(bridgeConfig.instanceId).slice(0, 8)}, pi ${String(bridgeConfig.version)})`)
      return bridgeConfig
    } catch (error) {
      misses.push(`${port}: ${String(error && error.name)} ${String(error && error.message).slice(0, 90)}`)
    }
  }
  memory.lastError = `no pi bridge answering on ${BRIDGE_PORTS.join(', ')}`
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
        })
        continue
      }
      if (spareToken === '') {
        misses.push(`${port}: withholds its token and no other bridge has given us one`)
        continue
      }
      found.push({
        port: body.port,
        wsPath: body.wsPath,
        token: spareToken,
        instanceId: body.instanceId ?? null,
        version: body.version ?? null,
      })
    } catch (error) {
      misses.push(`${port}: ${String(error && error.name)} ${String(error && error.message).slice(0, 90)}`)
    }
  }
  if (found.length === 0) {
    log('sw', `no pi bridge answering on ${BRIDGE_PORTS.join(', ')} (${misses.join(' | ')})`, 'error')
    return []
  }
  const ports = found.map((config) => config.port).join(',')
  if (ports !== lastAllPorts) {
    lastAllPorts = ports
    // One line per pi session, because that is the unit an operator reasons about.
    for (const config of found) {
      log('sw', `found pi on port ${config.port} (instance ${String(config.instanceId).slice(0, 8)}, pi ${String(config.version)})`)
    }
    log('sw', `pi bridges on port(s) ${ports}`)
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
 * The tab developer tools work on: the followed tab of `session`, else the active tab.
 * @param {object} session - the session whose followed tab to prefer.
 * @returns {Promise<{tabId: number, url?: string, title?: string}|undefined>} the target.
 */
async function devtoolsTarget(session) {
  let tabId = session.followed
  if (tabId === null || tabId === undefined) {
    const active = await chrome.tabs.query({ active: true, currentWindow: false })
    tabId = active.length > 0 ? active[0].id : undefined
  }
  if (tabId === null || tabId === undefined) return undefined
  const tab = await chrome.tabs.get(tabId).catch(() => undefined)
  return { tabId, url: tab?.url, title: tab?.title }
}

// devtools.js asks for a fallback tab only when the call carried no `tab` argument.
// The layer is built once, so it resolves through this pointer: callDevTools names
// the session that is in flight, and an in-flight-less resolve (the panel's capture
// button) means "whichever pi the user is looking at".
let devtoolsSession = null

const devtools = createDevToolsLayer({
  debuggerApi: typeof chrome.debugger === 'undefined' ? undefined : chrome.debugger,
  log,
  resolveTab: () => devtoolsTarget(devtoolsSession ?? primarySession()),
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
async function callDevTools(name, args, session) {
  devtoolsSession = session ?? primarySession()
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
    // The offscreen document stamps which bridge a call arrived on. Without that
    // stamp (older harnesses, or a single pi) the call lands on the primary
    // session, which is what a lone pi has always meant.
    const session = touchSession(
      typeof message.session === 'string' && message.session !== '' ? message.session : (typeof message.port === 'number' ? message.port : null),
      message.instanceId ?? null,
    )
    if (typeof message.session === 'string' && message.session !== '') {
      // The broker negotiated caps once for the whole link, and a session entry
      // created by a call stamp has none of its own: inherit them so one pi's
      // snapshots are not sized by the defaults.
      session.caps = { ...sessionFor(typeof message.port === 'number' ? message.port : null, message.instanceId ?? null).caps }
    }
    handleCall(message.name, message.args || {}, session).then((result) => {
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
    respond({ ok: true, followed: primarySession().followed })
    return undefined
  }
  if (kind === 'transport') {
    const session = sessionFor(message.port ?? null, message.instanceId ?? null)
    const before = session.connected
    session.connected = message.connected === true
    session.lastError = message.error ?? null
    if (message.caps) session.caps = { ...session.caps, ...message.caps }
    session.seenAt = Date.now()
    if (session.connected) memory.primary = session.key
    if (before !== session.connected || message.error) {
      log('sw', session.connected
        ? `transport: connected to pi on port ${session.key}`
        : `transport: port ${session.key} is not connected${message.error ? `: ${message.error}` : ''}`, session.connected ? 'info' : 'error')
      log('sw', `linked pi sessions now: ${sessionList().filter((entry) => entry.connected).map((entry) => entry.key).join(', ') || 'none'}`)
    }
    void paintBadge()
    respond({ ok: true })
    return undefined
  }
  if (kind === 'session.migrate') {
    migrateSession(message.detail)
    respond({ ok: true })
    return undefined
  }
  if (kind === 'sessions') {
    noteBrokerRoster(message.detail)
    void paintBadge()
    respond({ ok: true })
    return undefined
  }
  if (kind === 'session.release') {
    releaseSessionState(message.detail)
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
  for (const session of sessionList()) {
    session.opened.delete(tabId)
    if (session.followed === tabId) session.followed = null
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
    const stored = await chrome.storage.session.get(['sessions', 'generations', 'captureTab'])
    if (Array.isArray(stored.sessions)) {
      for (const entry of stored.sessions) {
        if (entry === null || typeof entry !== 'object') continue
        const key = String(entry.key ?? '')
        // A session we already know about is live: its caps and connection state come from
        // the extension side and must not be rolled back to a stored snapshot. ensureTransport()
        // runs this on every watchdog alarm, and replacing a live session there used to empty
        // its tool list and mark it disconnected. Only unseen keys are worker-restart survivors.
        if (key === '' || memory.sessions.has(key)) continue
        const session = newSession(key, typeof entry.port === 'number' ? entry.port : null, entry.instanceId ?? null)
        session.connected = entry.connected === true
        if (entry.caps !== null && typeof entry.caps === 'object') {
          session.caps = { ...session.caps, ...entry.caps }
        }
        session.lastError = entry.lastError ?? null
        session.label = typeof entry.label === 'string' ? entry.label : null
        session.seenAt = typeof entry.seenAt === 'number' ? entry.seenAt : 0
        session.followed = typeof entry.followed === 'number' ? entry.followed : null
        session.opened = new Set(Array.isArray(entry.opened) ? entry.opened : [])
        memory.sessions.set(key, session)
      }
    }
    if (typeof memory.primary === 'string' && !memory.sessions.has(memory.primary)) memory.primary = null
    if (typeof stored.captureTab === 'number') memory.captureTab = stored.captureTab
    if (stored.generations && typeof stored.generations === 'object') {
      memory.generations = new Map(Object.entries(stored.generations).map(([k, v]) => [Number(k), v]))
    }
    const local = await chrome.storage.local.get(['controlEnabled', 'devtoolsEnabled', 'captureEnabled', 'primary'])
    memory.controlEnabled = local.controlEnabled !== false
    memory.devtoolsEnabled = local.devtoolsEnabled === true
    memory.captureEnabled = local.captureEnabled === true
    if (typeof local.primary === 'string' && memory.sessions.has(local.primary)) memory.primary = local.primary
  } catch {
    /* first run */
  }
}

async function persist() {
  await chrome.storage.session.set({
    sessions: sessionList().map((session) => ({
      key: session.key,
      port: session.port,
      label: session.label ?? null,
      instanceId: session.instanceId,
      connected: session.connected,
      lastError: session.lastError ?? null,
      seenAt: session.seenAt,
      caps: {
        snapshotMaxChars: session.caps.snapshotMaxChars,
        maxInteractiveItems: session.caps.maxInteractiveItems,
        screenshot: session.caps.screenshot,
        tools: session.caps.tools,
      },
      followed: session.followed,
      opened: [...session.opened],
    })),
    captureTab: memory.captureTab,
    generations: Object.fromEntries(memory.generations),
  })
  // Which session the panel should act on is a user-visible choice, so it lives in
  // chrome.storage.local with the other switches.
  try {
    await chrome.storage.local.set({ primary: memory.primary ?? null })
  } catch {
    /* storage is best effort */
  }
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
  const linked = sessionList().filter((session) => session.connected)
  try {
    await chrome.action.setBadgeText({ text: linked.length > 0 ? 'on' : '--' })
    await chrome.action.setBadgeBackgroundColor({ color: linked.length > 0 ? '#2ea043' : '#6e7781' })
    await chrome.action.setTitle({
      title: linked.length > 0
        ? `pi Browser Assistant: linked to ${linked.length} pi session${linked.length === 1 ? '' : 's'} on port${linked.length === 1 ? '' : 's'} ${linked.map((session) => session.key).join(', ')}${primarySession().followed !== null ? ` (following tab ${primarySession().followed})` : ''}`
        : 'pi Browser Assistant: not linked to pi (start pi, then reload this page)',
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

async function handleCall(name, args, session) {
  const mine = session ?? primarySession()
  if (DEVTOOLS_TOOLS.has(name)) return await callDevTools(name, args, mine)
  switch (name) {
    case 'browser_snapshot': return await callSnapshot(args, mine)
    case 'browser_get_text': return await callPage(args, 'get_text', mine)
    case 'browser_navigate': return await callNavigate(args, mine)
    case 'browser_reload': return await callHistory(args, 'reload', mine)
    case 'browser_back': return await callHistory(args, 'back', mine)
    case 'browser_forward': return await callHistory(args, 'forward', mine)
    case 'browser_open_tab': return await openTab(args, mine)
    case 'browser_list_tabs': return await listTabs(mine)
    case 'browser_follow_tab': return await followTab(args, mine)
    case 'browser_close_tab': return await closeTab(args, mine)
    case 'browser_release_tabs': return await releaseTabs(mine)
    case 'browser_click': return await callPage(args, 'click', mine)
    case 'browser_type': return await callPage(args, 'type', mine)
    case 'browser_press': return await callPage(args, 'press', mine)
    case 'browser_scroll': return await callPage(args, 'scroll', mine)
    case 'browser_wait': return await callPage(args, 'wait', mine)
    case 'browser_screenshot': return await screenshot(args, mine)
    case 'browser_eval': return await evalInPage(args, mine)
    case 'browser_ping': return { text: await pingAll(mine) }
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

async function targetTab(args, session) {
  const mine = session ?? primarySession()
  const tabId = typeof args.tab === 'number' ? args.tab : mine.followed
  if (tabId === null || tabId === undefined) {
    const active = await chrome.tabs.query({ active: true, currentWindow: false })
    const fallback = active.find((tab) => tab.url && /^https?:/.test(tab.url))
    if (fallback === undefined) {
      throw new ActionError('no-controlled-tab', 'no tab is followed and no http(s) tab is active. Open a page, or run browser_open_tab / browser_follow_tab first.')
    }
    mine.followed = fallback.id
    await persist()
    return fallback
  }
  try {
    const tab = await chrome.tabs.get(tabId)
    if (mine.followed === null || mine.followed === tabId) {
      mine.followed = tabId
      await persist()
    }
    return tab
  } catch {
    memory.generations.delete(tabId)
    if (mine.followed === tabId) mine.followed = null
    throw new ActionError('no-controlled-tab', `tab ${tabId} no longer exists. Call browser_list_tabs, then browser_follow_tab or browser_open_tab.`)
  }
}

function pageArgs(extra, session) {
  const caps = (session ?? primarySession()).caps
  return {
    ...extra,
    maxChars: numberOr(extra.maxChars, caps.snapshotMaxChars, 500, 120000),
    maxItems: numberOr(extra.maxItems, caps.maxInteractiveItems, 5, 400),
    // The content script keeps a delta baseline per view, so two pi sessions
    // reading the same tab do not each inherit the other's element numbering.
    viewKey: (session ?? primarySession()).key,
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

async function callSnapshot(args, session) {
  await requireControl()
  const tab = await targetTab(args, session)
  const generation = generationOf(tab.id)
  const frames = await framesOf(tab.id)
  const budget = pageArgs(args, session)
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

async function callPage(args, action, session) {
  await requireControl()
  const tab = await targetTab(args, session)
  const generation = generationOf(tab.id)
  const position = args.index !== undefined ? frameIndexOf(args.index) : 0
  const frames = await framesOf(tab.id)
  const frame = frames[position] ?? frames[0]
  const frameArgs = { ...pageArgs(args, session), generation, frameId: frame.frameId, base: frameBase(position) }
  if (action !== 'snapshot' && position > 0) frameArgs.maxChars = Math.min(frameArgs.maxChars, 3000)
  try {
    const result = await sendToFrame(tab.id, frame.frameId, action, frameArgs)
    return { text: `${result.text}${await presenceNote(tab.id)}` }
  } catch (error) {
    if (error instanceof ActionError && error.code === 'content-unavailable') {
      await injectContent(tab.id)
      try {
        const retry = await sendToFrame(tab.id, frame.frameId, action, frameArgs)
        return { text: `${retry.text}${await presenceNote(tab.id)}` }
      } catch {
        /* fall through to the original error */
      }
    }
    throw error
  }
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

async function callNavigate(args, session) {
  await requireControl()
  const tab = await targetTab(args, session)
  const url = httpUrl(args.url)
  bumpGeneration(tab.id)
  const updated = await chrome.tabs.update(tab.id, { url })
  await waitComplete(updated.id)
  const snapshot = await callSnapshot({ ...args, tab: tab.id, delta: false }, session)
  return { text: `Navigated tab ${tab.id} to ${url}\n\n${snapshot.text}` }
}

async function callHistory(args, direction, session) {
  await requireControl()
  const tab = await targetTab(args, session)
  bumpGeneration(tab.id)
  if (direction === 'reload') await chrome.tabs.reload(tab.id)
  else if (direction === 'back') await chrome.tabs.goBack(tab.id)
  else await chrome.tabs.goForward(tab.id)
  await waitComplete(tab.id)
  const snapshot = await callSnapshot({ ...args, tab: tab.id, delta: false }, session)
  const where = direction === 'reload' ? 'Reloaded' : direction === 'back' ? 'Went back' : 'Went forward'
  return { text: `${where} tab ${tab.id} (now ${tab.url || 'unknown url'}).\n\n${snapshot.text}` }
}

async function openTab(args, session) {
  await requireControl()
  const mine = session ?? primarySession()
  const url = httpUrl(args.url)
  const active = args.active !== false
  const tab = await chrome.tabs.create({ url, active })
  if (tab.id !== undefined) mine.opened.add(tab.id)
  if (active) {
    mine.followed = tab.id
    await persist()
  }
  await waitComplete(tab.id)
  const fresh = await chrome.tabs.get(tab.id)
  return {
    text: `Opened tab ${tab.id} (${active ? 'active, now followed' : 'background; the followed tab is unchanged'})\nURL: ${fresh.url}\nTitle: ${fresh.title || '(no title yet)'}\n\nRead it with browser_snapshot {"tab": ${tab.id}} or browser_get_text {"tab": ${tab.id}}.`,
    json: { tabId: tab.id },
  }
}

async function listTabs(session) {
  const mine = session ?? primarySession()
  const tabs = await chrome.tabs.query({})
  const lines = []
  for (const tab of tabs) {
    if (tab.url === undefined) continue
    const marks = []
    if (mine.followed === tab.id) marks.push('followed')
    if (mine.opened.has(tab.id)) marks.push('opened-by-pi')
    for (const other of sessionList()) {
      if (other.key !== mine.key && (other.followed === tab.id || other.opened.has(tab.id))) {
        marks.push(`${other.opened.has(tab.id) ? 'opened-by-pi' : 'followed'} on pi ${other.key}`)
      }
    }
    if (tab.active) marks.push('active')
    lines.push(`[${tab.id}] ${tab.status === 'complete' ? '' : '(...) '}${(tab.title || '(no title)').slice(0, 80)}\n      ${tab.url}${marks.length > 0 ? `  << ${marks.join(', ')}` : ''}`)
  }
  if (lines.length === 0) return { text: 'No readable tabs.' }
  const peers = sessionList().filter((other) => other.key !== mine.key && other.connected)
  return {
    text: `${tabs.length} tab(s). Follow a tab with browser_follow_tab {"tab": id}, then drive it.${peers.length > 0 ? `\nOther pi sessions are linked too (port${peers.length === 1 ? '' : 's'} ${peers.map((other) => other.key).join(', ')}): a tab they opened is marked, and browser_release_tabs only closes yours.` : ''}\n\n${lines.join('\n')}`,
    json: { tabs: tabs.map((tab) => ({ id: tab.id, url: tab.url, title: tab.title, followed: mine.followed === tab.id, openedByOtherPi: sessionList().some((other) => other.key !== mine.key && other.opened.has(tab.id)) })) },
  }
}

async function followTab(args, session) {
  const mine = session ?? primarySession()
  const tabId = typeof args.tab === 'number' ? args.tab : null
  if (tabId === null) throw new ActionError('bad-args', 'browser_follow_tab needs a tab id from browser_list_tabs')
  const tab = await chrome.tabs.get(tabId)
  mine.followed = tabId
  await persist()
  await paintBadge()
  if (args.activate !== false) await chrome.tabs.update(tabId, { active: true })
  return { text: `Now following tab ${tabId}: ${tab.url || '(no url)'}` }
}

async function closeTab(args, session) {
  const mine = session ?? primarySession()
  const tabId = typeof args.tab === 'number' ? args.tab : null
  if (tabId === null) throw new ActionError('bad-args', 'browser_close_tab needs a tab id')
  const owned = mine.opened.has(tabId)
  const other = sessionList().find((entry) => entry.key !== mine.key && entry.opened.has(tabId))
  if (!owned && other !== undefined) {
    throw new ActionError('denied-by-user', `tab ${tabId} was opened by the pi session on port ${other.key}, not by you. browser_release_tabs closes only your own tabs, and closing another pi's tab out from under it would break its work. Ask that session, or ask the user to close it in the browser.`)
  }
  await chrome.tabs.remove(tabId)
  mine.opened.delete(tabId)
  if (mine.followed === tabId) mine.followed = null
  await persist()
  return { text: `Closed tab ${tabId}.` }
}

async function releaseTabs(session) {
  const mine = session ?? primarySession()
  const ids = [...mine.opened]
  let closed = 0
  for (const id of ids) {
    try {
      await chrome.tabs.remove(id)
      closed += 1
    } catch {
      /* already gone */
    }
  }
  mine.opened.clear()
  if (mine.followed !== null && ids.includes(mine.followed)) mine.followed = null
  await persist()
  return { text: `Closed ${closed} tab(s) that pi opened.` }
}

async function pingAll(session) {
  const tab = await targetTab({}, session ?? primarySession())
  const result = await sendToFrame(tab.id, 0, 'ping', { generation: generationOf(tab.id) })
  return `tab ${tab.id} alive: ${result.url}`
}

async function screenshot(args, session) {
  await requireControl()
  const mine = session ?? primarySession()
  const tab = await targetTab(args, mine)
  if (mine.caps.screenshot !== true) throw new ActionError('internal', 'screenshots are not enabled by the bridge')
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
async function evalInPage(args, session) {
  await requireControl()
  const tab = await targetTab(args, session ?? primarySession())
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
  const mine = primarySession()
  if (action === 'status') {
    respond({
      // Both pages gate on this key (`popup.js:29`, `panel.js:230`): a reply without it
      // is rendered as "the extension worker did not answer" even though the worker
      // answered in full. That is exactly how the whole panel once went red while the
      // badge stayed green and pi's tools worked.
      ok: true,
      // What the piba broker last broadcast: which pi sessions share this link.
      broker: memory.brokerRoster,
      // The fields below mirror the primary session, which is what a single pi (the
      // common case) always is. `sessions` lists every pi this browser serves.
      connected: anyConnected(),
      port: mine.port,
      instanceId: mine.instanceId,
      lastError: mine.lastError ?? memory.lastError,
      followed: mine.followed,
      opened: [...mine.opened],
      sessions: sessionList().map((session) => ({
        key: session.key,
        port: session.port,
        label: session.label ?? null,
        instanceId: session.instanceId,
        connected: session.connected,
        lastError: session.lastError,
        followed: session.followed,
        opened: [...session.opened],
        primary: session.key === memory.primary,
      })),
      controlEnabled: memory.controlEnabled !== false,
      devtoolsEnabled: memory.devtoolsEnabled === true,
      devtools: devtools.state(),
      tools: Array.isArray(mine.caps.tools) ? mine.caps.tools : [],
      captureEnabled: memory.captureEnabled === true,
      captureTab: memory.captureTab,
      approvals: pendingApprovals(),
      ports: BRIDGE_PORTS,
    })
    return undefined
  }
  if (action === 'primary') {
    // Let the user point the panel (and the DevTools page, whose panel has no
    // bridge of its own) at one particular pi session.
    const wanted = String(value ?? '')
    if (!memory.sessions.has(wanted)) return respond({ ok: false, error: `no pi session on ${wanted}` })
    memory.primary = wanted
    persist().then(() => paintBadge()).catch(() => {})
    respond({ ok: true, primary: wanted })
    return undefined
  }
  if (action === 'follow') {
    // The side panel has no inspected page, so the caller may name the tab. From
    // DevTools the inspected tab is the obvious one and arrives in `value`.
    const wanted = typeof value === 'number' ? value : null
    if (wanted !== null) {
      mine.followed = wanted
      persist().then(() => paintBadge()).catch(() => {})
      respond({ ok: true, followed: wanted })
      return undefined
    }
    chrome.tabs.query({ active: true, currentWindow: true }, async (tabs) => {
      const tab = tabs[0]
      if (tab === undefined || tab.id === undefined) return respond({ ok: false, error: 'no active tab' })
      mine.followed = tab.id
      await persist()
      await paintBadge()
      respond({ ok: true, followed: tab.id })
    })
    return true
  }
  if (action === 'unfollow') {
    mine.followed = null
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
          followed: mine.followed === tab.id,
          opened: mine.opened.has(tab.id),
          windowId: tab.windowId,
        }))
      respond({ ok: true, tabs })
    })
    return true
  }
  if (action === 'close-tabs') {
    releaseTabs(mine).then((result) => respond({ ok: true, text: result.text }), (error) => respond({ ok: false, error: normaliseError(error) }))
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
    const done = () => respond({ ok: true, devtoolsEnabled: memory.devtoolsEnabled, devtools: devtools.state() })
    if (memory.devtoolsEnabled !== true) {
      // Turning the setting off must end any session that is running, or the
      // debugger would keep capturing after the user said stop. The capture
      // switch goes with it: nothing may stay attached behind the user's back.
      for (const entry of pendingApprovals()) decideApproval(entry.id, false)
      memory.captureEnabled = false
      memory.captureTab = null
      chrome.storage.local.set({ captureEnabled: false })
      void persist()
      devtools.revoke().then(done, done)
    } else {
      devtools.resume()
      done()
    }
    chrome.storage.local.set({ devtoolsEnabled: memory.devtoolsEnabled })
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
