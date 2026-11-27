// Two pi sessions, one browser: the real bridge (twice) + the real extension
// transport + the real service worker, with only chrome.* and the page faked.
//
// This is the regression harness for the shared-link behaviour. A single Chrome
// extension cannot be loaded twice, so every pi session on the machine has to be
// served by the one extension process: each gets its own websocket, its own
// followed tab and its own set of opened tabs, and no session may clean up
// another session's tabs.
//
//   node scripts/multi-session-unit.mjs

import { mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const extDir = join(root, 'chrome-extension')

// This harness covers the NO-BROKER path: two pi processes, two bridge ports, one extension
// worker. Pointed at the default port, a live piba-broker service on this machine would be
// adopted instead, which is the other mode and not the one under test here.
process.env.PIWA_BROKER_PORT = '59999'

let failures = 0
let checks = 0
function check(label, condition, extra = '') {
  checks += 1
  if (condition) {
    console.log(`ok   ${label}`)
  } else {
    failures += 1
    console.log(`FAIL ${label}${extra ? ` -> ${extra}` : ''}`)
  }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Wait until `predicate()` holds, or give up after `tries` polls. */
async function until(predicate, tries = 60, stepMs = 250) {
  for (let i = 0; i < tries; i += 1) {
    if (predicate()) return true
    await sleep(stepMs)
  }
  return false
}

// --------------------------------------------------------------- fake chrome

// Two ordinary browser tabs, one per session to follow, so a call with no `tab`
// argument proves which tab a given pi session is driving.
const tabs = new Map([
  [4, { id: 4, url: 'https://alpha.test/page', title: 'Alpha page', status: 'complete', active: true, windowId: 1 }],
  [7, { id: 7, url: 'https://beta.test/page', title: 'Beta page', status: 'complete', active: false, windowId: 1 }],
])
const frames = new Map([
  [4, [{ frameId: 0, url: 'https://alpha.test/page' }]],
  [7, [{ frameId: 0, url: 'https://beta.test/page' }]],
])
let nextTabId = 20
const pageLog = []
const transportReports = []
const sessionStore = {}
const localStore = {}
let alarmListener = null

globalThis.chrome = {
  runtime: {
    id: 'fakepibamultisessionidfakepiba',
    getManifest: () => ({ manifest_version: 3, name: 'pi Browser Assistant', version: '0.1.0' }),
    onMessage: { addListener: (fn) => workerListeners.push(fn) },
    onInstalled: { addListener: () => {} },
    onStartup: { addListener: () => {} },
    sendMessage: async (message) => routeToWorker(message),
    getContexts: async () => [],
  },
  storage: {
    session: {
      get: async (keys) => {
        const out = {}
        for (const key of Array.isArray(keys) ? keys : [keys]) if (key in sessionStore) out[key] = sessionStore[key]
        return out
      },
      set: async (values) => { Object.assign(sessionStore, values) },
    },
    local: {
      get: async (keys) => {
        const out = {}
        for (const key of Array.isArray(keys) ? keys : [keys]) if (key in localStore) out[key] = localStore[key]
        return out
      },
      set: async (values) => { Object.assign(localStore, values) },
    },
  },
  action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
  alarms: { create: (_name, _info) => {}, onAlarm: { addListener: (fn) => { alarmListener = fn } } },
  tabs: {
    query: async () => [...tabs.values()],
    get: async (id) => {
      const tab = tabs.get(id)
      if (tab === undefined) throw new Error(`No such tab id: ${id}`)
      return { ...tab }
    },
    update: async (id, props) => Object.assign(tabs.get(id), props),
    create: async ({ url }) => {
      const tab = { id: nextTabId++, url, title: 'new', status: 'complete', active: false, windowId: 1 }
      tabs.set(tab.id, tab)
      frames.set(tab.id, [{ frameId: 0, url }])
      return { ...tab }
    },
    remove: async (id) => { tabs.delete(id) },
    reload: async () => {}, goBack: async () => {}, goForward: async () => {},
    captureVisibleTab: async () => 'data:image/png;base64,QUJD',
    sendMessage: async (tabId, message, options) => {
      const frameId = options?.frameId ?? 0
      pageLog.push({ tabId, frameId, action: message.action, args: message.args })
      return pageReply(tabId, frameId, message.action, message.args)
    },
    onRemoved: { addListener: () => {} },
    onActivated: { addListener: () => {} },
  },
  windows: { WINDOW_ID_NONE: -1, onFocusChanged: { addListener: () => {} } },
  webNavigation: {
    getAllFrames: async ({ tabId }) => (frames.get(tabId) ?? []).map((frame) => ({ ...frame })),
    onCommitted: { addListener: () => {} },
    onHistoryStateUpdated: { addListener: () => {} },
  },
  scripting: { executeScript: async () => [{ frameId: 0, result: { ok: true, text: 'evaluated' } }] },
  sidePanel: { setPanelBehavior: async () => {}, open: async () => {} },
}

const workerListeners = []

function routeToWorker(message) {
  return new Promise((resolve) => {
    for (const fn of workerListeners) {
      const handled = fn(message, { id: 'offscreen' }, resolve)
      if (handled === true || message.piba === 'transport' || message.piba === 'keepalive') return
    }
    resolve(undefined)
  })
}

/** Ask the worker a popup question, exactly as the popup/panel does. */
function popup(action, value) {
  return routeToWorker({ piba: 'popup', action, value })
}

function pageReply(tabId, frameId, action, args) {
  const title = tabs.get(tabId)?.title ?? 'gone'
  if (action === 'snapshot') {
    return {
      ok: true,
      text: [
        `Title: ${title}`,
        `URL: ${tabs.get(tabId)?.url ?? ''}`,
        `Budget: ${args?.maxChars} chars, ${args?.maxItems} items, view ${args?.viewKey ?? 'default'}`,
      ].join('\n'),
    }
  }
  if (action === 'get_text') return { ok: true, text: `${title} body` }
  return { ok: true, text: `${action} in ${title}` }
}

// ------------------------------------------------------------ two pi bridges

rmSync(join(root, '.tmp-multi'), { recursive: true, force: true })
mkdirSync(join(root, '.tmp-multi'), { recursive: true })
const { BrowserBridge } = await import(pathToFileURL(join(root, 'src', 'bridge.ts')).href)

// Both bridges start BEFORE the extension is loaded, and the extension is told to
// probe only these two ports: a real pi session on 47860 would otherwise be
// picked up by the harness and the counts would drift with whatever the user has
// open.
const bridgeA = new BrowserBridge(join(root, '.tmp-multi', 'dataA'), () => {})
const bridgeB = new BrowserBridge(join(root, '.tmp-multi', 'dataB'), () => {})
const startedA = await bridgeA.start()
const startedB = await bridgeB.start()
console.log(`two pi bridges on ${startedA.port} and ${startedB.port}`)
globalThis.__PIBA_PORTS__ = [startedA.port, startedB.port]

await import(pathToFileURL(join(extDir, 'background.js')).href)
await import(pathToFileURL(join(extDir, 'offscreen.js')).href)

const bothLinked = await until(() => bridgeA.connected && bridgeB.connected)
check('one extension links to BOTH pi sessions', bothLinked, `A=${bridgeA.connected} B=${bridgeB.connected}`)
if (!bothLinked) {
  console.log('cannot continue without two links')
  bridgeA.stop()
  bridgeB.stop()
  process.exit(1)
}

// Each bridge must see a different hello: the extension identifies itself twice,
// once per socket, so neither pi can tell it is sharing the browser.
check('bridge A saw the extension identity', /fakepibamultisession/.test(JSON.stringify(bridgeA.status)), JSON.stringify(bridgeA.status))
check('bridge B saw the extension identity', /fakepibamultisession/.test(JSON.stringify(bridgeB.status)), JSON.stringify(bridgeB.status))

const statusBoth = await popup('status')
const sessions = statusBoth?.sessions ?? []
check('the worker reports two pi sessions', sessions.length === 2, JSON.stringify(sessions))
check('both sessions are reported as connected', sessions.filter((session) => session.connected === true).length === 2, JSON.stringify(sessions))
check('the legacy status fields still describe one session', statusBoth?.connected === true && typeof statusBoth?.port === 'number', JSON.stringify(statusBoth).slice(0, 200))

// ------------------------------------------------- each session drives its own tab

await bridgeA.call('browser_follow_tab', { tab: 4 })
await bridgeB.call('browser_follow_tab', { tab: 7 })

const fromA = await bridgeA.call('browser_get_text', {})
const fromB = await bridgeB.call('browser_get_text', {})
check('session A acts on the tab it follows', /Alpha page/.test(fromA.text ?? ''), JSON.stringify(fromA).slice(0, 140))
check('session B acts on the tab it follows', /Beta page/.test(fromB.text ?? ''), JSON.stringify(fromB).slice(0, 140))

const afterFollow = await popup('status')
const byPort = new Map((afterFollow.sessions ?? []).map((session) => [session.port, session]))
check('the followed tab is stored per session',
  byPort.get(startedA.port)?.followed === 4 && byPort.get(startedB.port)?.followed === 7,
  JSON.stringify([...byPort.values()].map((session) => ({ port: session.port, followed: session.followed }))))

// ------------------------------------------------------- opened tabs stay private

const openedByA = await bridgeA.call('browser_open_tab', { url: 'https://pi-a.test/page', active: false })
const aTab = openedByA.json?.tabId
check('session A opened a tab', typeof aTab === 'number', JSON.stringify(openedByA.json))

const listFromA = await bridgeA.call('browser_list_tabs', {})
const listFromB = await bridgeB.call('browser_list_tabs', {})
check("session A sees its own tab as pi's", /opened-by-pi(?! on pi)/.test(listFromA.text ?? ''), listFromA.text?.slice(0, 400))
check("session B sees the same tab as another pi's", /opened-by-pi on pi/.test(listFromB.text ?? ''), listFromB.text?.slice(0, 400))
check('session B is told the tab belongs to another pi', (listFromB.json?.tabs ?? []).some((tab) => tab.id === aTab && tab.openedByOtherPi === true), JSON.stringify(listFromB.json))

let denied = null
try {
  await bridgeB.call('browser_close_tab', { tab: aTab })
} catch (error) {
  denied = error
}
check('session B cannot close a tab owned by session A', denied?.code === 'denied-by-user' && tabs.has(aTab), JSON.stringify({ code: denied?.code, message: denied?.message }))

await bridgeB.call('browser_release_tabs', {})
check("release_tabs from B leaves A's tab alone", tabs.has(aTab), JSON.stringify([...tabs.keys()]))
await bridgeA.call('browser_release_tabs', {})
check('release_tabs from A closes its own tab', !tabs.has(aTab), JSON.stringify([...tabs.keys()]))

// -------------------------------------------------- delta baselines do not mix

// Both sessions read the same tab. Element numbering is shared (an index is valid
// for either), but a delta snapshot must be computed against the reader's own
// last view, otherwise session B is told "nothing changed" about a page it has
// never seen.
const viewA = await bridgeA.call('browser_snapshot', { tab: 4, delta: true })
const viewB = await bridgeB.call('browser_snapshot', { tab: 4, delta: true })
check('a first delta snapshot is answered per session', /view/.test(viewA.text ?? '') && /view/.test(viewB.text ?? ''), JSON.stringify({ a: viewA.text, b: viewB.text }))
const pageCalls = pageLog.filter((entry) => entry.action === 'snapshot')
const keys = pageCalls.map((entry) => entry.args?.viewKey)
check('the worker passes a per-session view key to the page',
  keys.includes(String(startedA.port)) && keys.includes(String(startedB.port)),
  JSON.stringify(keys))

// ------------------------------------------------------- a session that restarts

// The same port with a new pi instance id is a new conversation, not the old one:
// its followed tab and opened-tab bookkeeping must not carry over.
bridgeB.stop()
await until(() => bridgeB.connected === false, 20)
const bridgeB2 = new BrowserBridge(join(root, '.tmp-multi', 'dataB2'), () => {})
const startedB2 = await bridgeB2.start()
check('the replacement bridge took the same port', startedB2.port === startedB.port, `${startedB.port} -> ${startedB2.port}`)
const relinked = await until(() => bridgeA.connected && bridgeB2.connected)
check('the extension re-linked both sessions', relinked, `A=${bridgeA.connected} B2=${bridgeB2.connected}`)
if (relinked) {
  const restarted = await popup('status')
  const restartedB = (restarted.sessions ?? []).find((session) => session.port === startedB.port)
  check('the restarted session starts with no followed tab',
    restartedB !== undefined && restartedB.instanceId !== byPort.get(startedB.port)?.instanceId
    && (restartedB.followed === null || restartedB.followed === undefined),
    JSON.stringify(restartedB))
  const stillWorking = await bridgeA.call('browser_get_text', {})
  check('the untouched session kept working through the restart', /Alpha page/.test(stillWorking.text ?? ''), JSON.stringify(stillWorking).slice(0, 120))
}

// ------------------------- the broker stamps each call with the pi session key

// One extension link now serves every pi session, so the port alone cannot say who
// asked: the broker stamps `session` on the call and the worker keeps the followed
// tab and the pi-opened tabs under that key.
const knownTabs = new Set(tabs.keys())
const stamped = await routeToWorker({
  piba: 'call',
  session: 'sess-alpha',
  port: startedA.port,
  name: 'browser_open_tab',
  args: { url: 'https://example.test/gamma' },
})
check('a broker-stamped call opens its tab', stamped?.ok === true, JSON.stringify(stamped).slice(0, 160))
const gammaTab = [...tabs.keys()].find((id) => !knownTabs.has(id)) ?? null
const afterOpen = (await popup('status')).sessions ?? []
check('the stamped call is served by a session named after the pi session key',
  afterOpen.some((session) => session.key === 'sess-alpha' && session.opened.includes(gammaTab)),
  JSON.stringify(afterOpen.map((session) => ({ key: session.key, opened: session.opened }))))
const stampedFollow = await routeToWorker({
  piba: 'call',
  session: 'sess-alpha',
  port: startedA.port,
  name: 'browser_follow_tab',
  args: { tab: gammaTab },
})
check('a broker-stamped follow pins the tab for that pi session',
  stampedFollow?.ok === true && ((await popup('status')).sessions ?? []).find((session) => session.key === 'sess-alpha')?.followed === gammaTab,
  JSON.stringify(stampedFollow).slice(0, 160))

// pi forks a fresh session when it compacts the context, and switching sessions
// re-registers the same pi under a new key: the broker says which key handed the
// browser state over to which, and the worker has to move it instead of stranding it.
const migrated = await routeToWorker({
  piba: 'session.migrate',
  port: startedA.port,
  detail: JSON.stringify({ from: 'sess-alpha', to: 'sess-beta' }),
})
check('a pi session id migration is accepted', migrated?.ok === true, JSON.stringify(migrated).slice(0, 160))
const afterMigrate = (await popup('status')).sessions ?? []
const carried = afterMigrate.find((session) => session.key === 'sess-beta')
check('the migrated session kept the followed tab', carried?.followed === gammaTab, JSON.stringify(carried))
check('the migrated session kept the tabs pi opened', (carried?.opened ?? []).includes(gammaTab), JSON.stringify(carried))
check('the old session key is gone after the migration',
  !afterMigrate.some((session) => session.key === 'sess-alpha'),
  JSON.stringify(afterMigrate.map((session) => session.key)))

// The broker also broadcasts which pi sessions share the link, and a release stops
// attributing tabs to one of them without closing anything.
await routeToWorker({
  piba: 'sessions',
  port: startedA.port,
  detail: JSON.stringify({
    bridgePort: startedA.port,
    extensionLinked: true,
    sessions: [{ key: 'sess-beta', label: 'carried', pid: 11, opened: 1 }, { key: 'sess-gamma', label: 'fresh', pid: 12, opened: 0 }],
  }),
})
const roster = (await popup('status')).broker
check('the worker keeps the roster of pi sessions sharing the link',
  Array.isArray(roster?.sessions) && roster.sessions.length === 2 && roster.extensionLinked === true,
  JSON.stringify(roster))
await routeToWorker({ piba: 'session.release', port: startedA.port, detail: JSON.stringify({ key: 'sess-beta' }) })
const released = ((await popup('status')).sessions ?? []).find((session) => session.key === 'sess-beta')
check('a release stops attributing tabs to that pi session but leaves them open',
  released !== undefined && (released.opened ?? []).length === 0 && tabs.has(gammaTab),
  JSON.stringify({ released: released?.opened, gammaStillOpen: tabs.has(gammaTab) }))

// --------------------------------------------- a call with no port still works

// The older harnesses and any hand-made message carry no `port`; the worker has
// to answer them for its primary session instead of failing.
const portless = await routeToWorker({ piba: 'call', name: 'browser_list_tabs', args: {} })
check('a port-less call is served by the primary session', portless?.ok === true, JSON.stringify(portless).slice(0, 160))

bridgeA.stop()
bridgeB2.stop()
console.log(`\n${checks} checks, ${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
