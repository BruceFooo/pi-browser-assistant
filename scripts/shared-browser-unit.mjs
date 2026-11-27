// One browser, several pi: the real broker + the real pi-side session link + the
// real extension transport + the real service worker, with only chrome.* and the
// page faked.
//
// This is the regression harness for ADR-0002 (browser state is global): there is
// ONE followed tab, ONE set of pi-owned tabs, and a pi session is only a routing
// tag. What stays per pi is what describes the caller: caps and delta baselines.
//
//   node scripts/shared-browser-unit.mjs

import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { pickFreePort } from './free-port.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const extDir = join(root, 'chrome-extension')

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

// Two ordinary tabs a human already had open: neither is pi-owned, so pi may never
// close either of them, whichever pi follows it.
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
const sessionStore = {}
const localStore = {}
let alarmListener = null

globalThis.chrome = {
  runtime: {
    id: 'fakepibasharedbrowseridfake',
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

// ------------------------------------------------- one broker, two pi sessions

rmSync(join(root, '.tmp-shared'), { recursive: true, force: true })
mkdirSync(join(root, '.tmp-shared', 'data'), { recursive: true })
const bridgePort = await pickFreePort(57_770)
const sessionPort = await pickFreePort(bridgePort + 1)
// BROKER_PORT is read once, when protocol.ts is first imported, so a harness that
// wants a throwaway broker has to name it before anything imports the pi side.
process.env.PIWA_BROKER_PORT = String(sessionPort)
const { PibaBroker } = await import(pathToFileURL(join(root, 'src', 'broker.ts')).href)
const { SessionLink } = await import(pathToFileURL(join(root, 'src', 'session-link.ts')).href)

const broker = new PibaBroker(join(root, '.tmp-shared', 'data'), () => {}, {
  bridgePorts: [bridgePort],
  sessionPort,
})
const brokerState = await broker.start()
const token = readFileSync(join(root, '.tmp-shared', 'data', 'token'), 'utf8').trim()
console.log(`broker: extension link on ${brokerState.bridgePort}, sessions on ${brokerState.sessionPort}`)

// The extension probes these ports for a broker; it must end up with ONE link.
globalThis.__PIBA_PORTS__ = [brokerState.bridgePort]
await import(pathToFileURL(join(extDir, 'background.js')).href)
await import(pathToFileURL(join(extDir, 'offscreen.js')).href)

const linked = await until(() => broker.status.extensionLinked)
check('the extension links to the broker', linked, JSON.stringify(broker.status))

const linkA = new SessionLink(token, { key: 'sess-alpha', label: 'alpha pi', pid: 11, tools: ['browser_snapshot', 'browser_get_text'] }, () => {})
const linkB = new SessionLink(token, { key: 'sess-beta', label: 'beta pi', pid: 12, tools: ['browser_snapshot'] }, () => {})
await linkA.start()
await linkB.start()
check('two pi sessions share the one extension link',
  linkA.connected && linkB.connected,
  JSON.stringify({ a: linkA.status, b: linkB.status }))

let both = await popup('status')
check('the worker reports one browser state, linked',
  both?.connected === true,
  JSON.stringify(both ?? {}))
// The roster travels broker -> extension as an event, so give it a moment to land.
for (let attempt = 0; attempt < 30 && (both?.piCount ?? 0) < 2; attempt += 1) {
  await new Promise((resolve) => setTimeout(resolve, 100))
  both = await popup('status')
}
check('the worker reports how many pi share the browser', both?.piCount === 2, JSON.stringify(both?.piCount))
check('and the broker port the one link lives on',
  both?.broker?.bridgePort === brokerState.bridgePort,
  JSON.stringify(both?.broker))
check('the worker no longer reports one browser state per pi session',
  both?.sessions === undefined && both?.primary === undefined,
  JSON.stringify(Object.keys(both ?? {})))

// ------------------------------------------------- one followed tab, last wins

await linkA.call('browser_follow_tab', { tab: 4 })
const fromB = await linkB.call('browser_get_text', {})
check('a follow by one pi is the tab every pi drives', /Alpha page/.test(fromB.text ?? ''), JSON.stringify(fromB).slice(0, 140))

await linkB.call('browser_follow_tab', { tab: 7 })
const fromA = await linkA.call('browser_get_text', {})
check('the last follow wins for every pi', /Beta page/.test(fromA.text ?? ''), JSON.stringify(fromA).slice(0, 140))

const afterFollow = await popup('status')
check('the followed tab is stored once, not per pi', afterFollow?.followed === 7, JSON.stringify(afterFollow?.followed))

// ------------------------------------------------------- pi-owned tabs are one set

const openedByA = await linkA.call('browser_open_tab', { url: 'https://pi-a.test/page', active: false })
const aTab = openedByA.json?.tabId ?? openedByA.json?.tab
check('pi opened a tab', typeof aTab === 'number', JSON.stringify(openedByA.json))
const afterOpen = await popup('status')
check('the other pi sees that tab in the same pi-owned set', (afterOpen?.opened ?? []).includes(aTab), JSON.stringify(afterOpen?.opened))

const listFromB = await linkB.call('browser_list_tabs', {})
check("the other pi's tab is marked the same way as your own",
  /opened-by-pi/.test(listFromB.text ?? '') && !/opened-by-pi on pi/.test(listFromB.text ?? ''),
  listFromB.text?.slice(0, 400))

let denied = null
try {
  await linkB.call('browser_close_tab', { tab: 4 })
} catch (error) {
  denied = error
}
check('a tab a human opened is still off limits', denied?.code === 'denied-by-user' && tabs.has(4), JSON.stringify({ code: denied?.code, message: denied?.message }))

await linkB.call('browser_close_tab', { tab: aTab })
check('any pi may close a tab another pi opened', !tabs.has(aTab), JSON.stringify([...tabs.keys()]))

const openedByATab = await linkA.call('browser_open_tab', { url: 'https://pi-a2.test/page', active: false })
const aTab2 = openedByATab.json?.tabId ?? openedByATab.json?.tab
const openedByBTab = await linkB.call('browser_open_tab', { url: 'https://pi-b.test/page', active: false })
const bTab = openedByBTab.json?.tabId ?? openedByBTab.json?.tab
const released = await linkB.call('browser_release_tabs', {})
check('one release closes every pi-owned tab, whoever opened it',
  !tabs.has(aTab2) && !tabs.has(bTab) && tabs.has(4) && tabs.has(7),
  JSON.stringify({ released: released?.text, left: [...tabs.keys()] }))

// ------------------------------------- caps and delta baselines stay per pi

linkA.setCaps({ snapshotMaxChars: 1234, maxInteractiveItems: 21, screenshot: true, tools: ['browser_snapshot'] })
linkB.setCaps({ snapshotMaxChars: 5678, maxInteractiveItems: 33, screenshot: true, tools: ['browser_snapshot'] })
const viewA = await linkA.call('browser_snapshot', { tab: 4, delta: true })
const viewB = await linkB.call('browser_snapshot', { tab: 4, delta: true })
const pageCalls = pageLog.filter((entry) => entry.action === 'snapshot')
const budgets = pageCalls.map((entry) => entry.args?.maxChars)
const keys = pageCalls.map((entry) => entry.args?.viewKey)
check('each pi sizes a snapshot with its own budget',
  budgets.includes(1234) && budgets.includes(5678),
  JSON.stringify({ budgets, a: viewA.text, b: viewB.text }))
check('the item budget comes from the caller too',
  pageCalls.map((entry) => entry.args?.maxItems).includes(21) && pageCalls.map((entry) => entry.args?.maxItems).includes(33),
  JSON.stringify(pageCalls.map((entry) => entry.args?.maxItems)))
check('a delta baseline is kept per pi, never per browser',
  keys.includes('sess-alpha') && keys.includes('sess-beta'),
  JSON.stringify(keys))

// ------------------------------------------- a pi coming and going changes nothing

const beforeLeave = await popup('status')
linkB.stop()
const gone = await until(() => broker.status.sessionCount === 1, 20)
const afterLeave = await popup('status')
check('a pi that leaves takes no browser state with it',
  gone && afterLeave?.followed === beforeLeave?.followed,
  JSON.stringify({ before: beforeLeave?.followed, after: afterLeave?.followed, piCount: afterLeave?.piCount }))
const stillWorking = await linkA.call('browser_get_text', {})
check('the pi that stayed keeps working through the other one leaving',
  /Beta page/.test(stillWorking.text ?? ''), JSON.stringify(stillWorking).slice(0, 120))

// a new pi session finds the browser where the human left it
const linkC = new SessionLink(token, { key: 'sess-gamma', label: 'a fresh pi session', pid: 13, tools: [] }, () => {})
await linkC.start()
const foundByNewcomer = await linkC.call('browser_get_text', {})
check('a fresh pi session inherits the browser, not an empty slate',
  /Beta page/.test(foundByNewcomer.text ?? ''), JSON.stringify(foundByNewcomer).slice(0, 140))
const afterNewcomer = await popup('status')
const newcomerOpened = await linkC.call('browser_open_tab', { url: 'https://pi-c.test/page', active: false })
const listForNewcomer = await linkC.call('browser_list_tabs', {})
check('the tab list marks pi tabs without naming which pi',
  /opened-by-pi/.test(listForNewcomer.text ?? '') && !/opened-by-pi on pi/.test(listForNewcomer.text ?? ''),
  JSON.stringify({ piCount: afterNewcomer?.piCount, tab: newcomerOpened?.json, text: (listForNewcomer.text ?? '').slice(0, 300) }))

// --------------------------------------------------- no broker, no browser

// A pi must not rescue itself by binding a bridge port of its own: that is the
// mode this change removed (ADR-0001). Run it in a child process, because the
// port choice is decided once per process.
const orphan = spawnSync(process.execPath, ['--experimental-strip-types', '-e', `
  import { createConnection } from 'node:net'
  import { BrowserBridge } from ${JSON.stringify(pathToFileURL(join(root, 'src', 'bridge.ts')).href)}
  const bridge = new BrowserBridge(${JSON.stringify(join(root, '.tmp-shared', 'orphan'))}, () => {})
  bridge.setSessionInfo({ key: 'orphan-session' })
  const started = await bridge.start()
  const state = bridge.status
  const probe = await new Promise((resolve) => {
    const socket = createConnection(Number(process.env.PIWA_ORPHAN_PORT), '127.0.0.1')
    socket.on('connect', () => { socket.destroy(); resolve('something listens') })
    socket.on('error', () => resolve('nothing listens'))
  })
  console.log(JSON.stringify({ probe, started, listening: state.listening, connected: bridge.connected, lastError: state.lastError, link: state.link }))
`], {
  env: { ...process.env, PIWA_BROKER_PORT: String(sessionPort + 100), PIWA_ORPHAN_PORT: String(bridgePort + 100) },
  encoding: 'utf8',
  timeout: 30_000,
})
let orphanInfo = null
try {
  orphanInfo = JSON.parse(String(orphan.stdout ?? '').trim().split('\n').pop())
} catch {
  /* reported by the check below */
}
check('a pi with no broker binds no port of its own',
  orphanInfo !== null && orphanInfo.probe === 'nothing listens' && orphanInfo.listening === undefined && orphanInfo.connected === false,
  JSON.stringify({ stdout: orphan.stdout, stderr: orphan.stderr, status: orphan.status, info: orphanInfo }))
check('and says what to start',
  orphanInfo !== null && /broker/i.test(String(orphanInfo.lastError)) && /net start piba-broker|npm run broker/.test(String(orphanInfo.lastError)),
  JSON.stringify(orphanInfo))

linkA.stop()
linkC.stop()
broker.stop()
console.log(`\n${checks} checks, ${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
