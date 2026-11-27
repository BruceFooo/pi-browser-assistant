// Full-stack harness: the real pi-side bridge + the real extension transport
// (offscreen.js) + the real service worker (background.js), with only chrome.*
// and the page faked. Verifies the wire protocol both ways, including caps,
// error propagation, cancellation and reconnection.
//
//   node scripts/transport-unit.mjs

// Isolate this harness from whatever is live on this machine. The fixed bridge
// ports (47860-47867) and the broker port (47870) are usually occupied by the
// real piba broker; if the bridge sees a live broker it adopts that link and
// deliberately binds no port at all, which leaves the fake extension here with
// nothing to dial and turns this test into an environment test.
// One explicit free port (not 0) because a later check needs the replacement
// bridge to come back on the SAME port the extension was told to probe.
import { pickFreePort } from './free-port.mjs'
if (!process.env.PIWA_BRIDGE_PORTS || !process.env.PIWA_BROKER_DISABLE) {
  const freePort = await pickFreePort()
  if (freePort === 0) throw new Error('no free port in 47990..48009 for the bridge tests')
  process.env.PIWA_BRIDGE_PORTS ??= String(freePort)
  process.env.PIWA_BROKER_DISABLE ??= '1'
}

import { spawn } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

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

// --------------------------------------------------------------- fake chrome

const tabs = new Map([
  [4, { id: 4, url: 'https://learn.test/chapter', title: 'Chapter 3', status: 'complete', active: true, windowId: 1 }],
])
const frames = new Map([[4, [{ frameId: 0, url: 'https://learn.test/chapter' }, { frameId: 6, url: 'https://learn.test/notes' }]]])
const pageLog = []
const transportReports = []
const keepalives = []
let slowUntil = 0

globalThis.chrome = {
  runtime: {
    id: 'fakepibatransportidfakepibatransp',
    getManifest: () => ({ manifest_version: 3, name: 'pi Browser Assistant', version: '0.1.0' }),
    onMessage: { addListener: (fn) => workerListeners.push(fn) },
    onInstalled: { addListener: () => {} },
    onStartup: { addListener: () => {} },
    sendMessage: async (message) => {
      if (message?.piba === 'transport') transportReports.push(message)
      if (message?.piba === 'keepalive') keepalives.push(Date.now())
      if (message?.piba === 'transport.log') console.log(`   · ${message.where}: ${message.msg}`)
      return routeToWorker(message)
    },
    getContexts: async () => [],
  },
  storage: {
    session: { get: async () => ({}), set: async () => {} },
    local: { get: async () => ({}), set: async () => {} },
  },
  action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
  alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
  tabs: {
    query: async () => [...tabs.values()],
    get: async (id) => {
      const tab = tabs.get(id)
      if (tab === undefined) throw new Error(`No such tab id: ${id}`)
      return { ...tab }
    },
    update: async (id, props) => Object.assign(tabs.get(id), props),
    create: async ({ url }) => {
      const tab = { id: 5, url, title: 'new', status: 'complete', active: false, windowId: 1 }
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
      if (message.action === 'ping') return { ok: true, url: tabs.get(tabId).url }
      if (Date.now() < slowUntil) await sleep(1500)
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

function pageReply(tabId, frameId, action, args) {
  const where = frameId === 0 ? 'top' : `frame${frameId}`
  const base = args?.base ?? 1
  if (action === 'snapshot') {
    return {
      ok: true,
      text: [
        `Title: ${tabs.get(tabId).title}`,
        `URL: ${tabs.get(tabId).url}`,
        `Budget: ${args.maxChars} chars, ${args.maxItems} items, gen ${args.generation}`,
        'Interactive elements:',
        `  [${base}] button "${where} next lesson"`,
      ].join('\n'),
    }
  }
  if (action === 'click' && args?.index === 999) {
    return { ok: false, error: { code: 'action-failed', message: 'no element 999 in the current list' } }
  }
  if (action === 'click') return { ok: true, text: `clicked ${args?.index} in ${where}` }
  if (action === 'get_text') return { ok: true, text: `${where} lesson text` }
  if (action === 'eval') return { ok: true, text: 'evaluated' }
  return { ok: true, text: `${action} in ${where}` }
}

// ------------------------------------------------------------------- bridge

rmSync(join(root, '.tmp-transport'), { recursive: true, force: true })
mkdirSync(join(root, '.tmp-transport'), { recursive: true })
const { BrowserBridge } = await import(pathToFileURL(join(root, 'src', 'bridge.ts')).href)
const events = []
let bridge = new BrowserBridge(join(root, '.tmp-transport', 'data'), (type, detail) => events.push(`${type}:${detail ?? ''}`))
const state = await bridge.start()
console.log(`bridge listening on ${state.port}`)

// Keep discovery inside this test: the extension must probe only the bridge we
// started, never a live pi session that happens to hold 47860.
globalThis.__PIBA_PORTS__ = [state.port]

// ----------------------------------------------------- load extension scripts

await import(pathToFileURL(join(extDir, 'background.js')).href)
await import(pathToFileURL(join(extDir, 'offscreen.js')).href)

let connected = false
for (let i = 0; i < 40 && !connected; i += 1) {
  await sleep(250)
  connected = bridge.connected
}
check('extension connected to the bridge', connected, `events=${events.join(',')}`)
check('bridge saw the extension identity', /fakepibatransportid/.test(JSON.stringify(bridge.status)), JSON.stringify(bridge.status))
check('transport report reached the worker', transportReports.some((report) => report.connected === true), JSON.stringify(transportReports))
check('worker badge went green', transportReports.length > 0)

if (!connected) {
  console.log('cannot continue without a connection')
  bridge.stop()
  process.exit(1)
}

// ------------------------------------------------------------- diagnostics

const logAnswer = await routeToWorker({ piba: 'popup', action: 'log', value: 50 })
const logText = (logAnswer?.lines || []).join('\n')
check('the worker logged port discovery', /found pi on port/.test(logText), logText.slice(0, 200))
check('the offscreen document logged the hello handshake', /pi acknowledged hello/.test(logText), logText.slice(0, 300))
const diag = await routeToWorker({ piba: 'popup', action: 'diagnose' })
check('the connection check finds the bridge', diag?.ok === true && diag?.found === true, JSON.stringify(diag).slice(0, 200))

// ------------------------------------------------------------------- calls

const snap = await bridge.call('browser_snapshot', {})
check('snapshot travelled bridge -> offscreen -> worker -> page', /Chapter 3/.test(snap.text ?? ''), JSON.stringify(snap).slice(0, 160))
check('iframe snapshot appended', /frame 6: https:\/\/learn\.test\/notes/.test(snap.text ?? ''), snap.text?.slice(-160))
check('caps applied to the page budget', /Budget: 12000 chars, 60 items/.test(snap.text ?? ''), snap.text)

const routed = await bridge.call('browser_click', { index: 1001 })
check('click routed to the iframe owning the index', /clicked 1001 in frame6/.test(routed.text ?? ''), JSON.stringify(routed))
check('iframe frameId passed to the page', pageLog.at(-1)?.frameId === 6, JSON.stringify(pageLog.at(-1)))

let pageError = null
try {
  await bridge.call('browser_click', { index: 999 })
} catch (error) {
  pageError = error
}
check('page error surfaces as a bridge error', pageError?.code === 'action-failed' && /no element 999/.test(pageError?.message ?? ''), JSON.stringify({ code: pageError?.code, message: pageError?.message }))

const shot = await bridge.call('browser_screenshot', {})
check('screenshot image survived the JSON round trip', shot.image?.mimeType === 'image/png' && shot.image?.data === 'QUJD', JSON.stringify(shot.image))

const opened = await bridge.call('browser_open_tab', { url: 'https://other.test/page', active: false })
check('open_tab returns the new tab id', opened.json?.tabId === 5, JSON.stringify(opened.json))
const readBack = await bridge.call('browser_snapshot', { tab: 5 })
check('background tab readable by id', /https:\/\/other\.test\/page/.test(readBack.text ?? ''), JSON.stringify(readBack).slice(0, 120))
await bridge.releaseTabs()
check('release_tabs closed the pi tab', !tabs.has(5), JSON.stringify([...tabs.keys()]))

// ------------------------------------------------------------- cancellation

slowUntil = Date.now() + 1200
let timedOut = null
try {
  await bridge.call('browser_snapshot', {}, { timeoutMs: 300 })
} catch (error) {
  timedOut = error
}
check('slow page call times out on the pi side', timedOut?.code === 'timeout', JSON.stringify({ code: timedOut?.code, message: timedOut?.message }))
await sleep(1600)
const afterCancel = await bridge.call('browser_get_text', {})
check('bridge still usable after a cancelled call', /lesson text/.test(afterCancel.text ?? ''), JSON.stringify(afterCancel).slice(0, 120))
check('connection survived the cancellation', bridge.connected === true, JSON.stringify(bridge.status))

// ------------------------------------------------------- reconnect after loss

const firstPort = state.port
bridge.stop()
await sleep(300)
check('bridge close reported as disconnected', bridge.connected === false, JSON.stringify(bridge.status))
bridge = new BrowserBridge(join(root, '.tmp-transport', 'data2'), (type, detail) => events.push(`2:${type}:${detail ?? ''}`))
const second = await bridge.start()
check('replacement bridge reused the port', second.port === firstPort, `${firstPort} -> ${second.port}`)
let reconnected = false
for (let i = 0; i < 60 && !reconnected; i += 1) {
  await sleep(250)
  reconnected = bridge.connected
}
check('extension reconnected to the new bridge', reconnected, `events=${events.slice(-6).join(',')}`)
if (reconnected) {
  const again = await bridge.call('browser_get_text', {})
  check('calls work after reconnect', /lesson text/.test(again.text ?? ''), JSON.stringify(again).slice(0, 120))
}

// ------------------------------------------------------------ no bridge found

// Restart with nothing listening: the extension must degrade to a clear error.
bridge.stop()
await sleep(400)
transportReports.length = 0
for (const fn of workerListeners) fn({ piba: 'reconnect' }, { id: 'offscreen' }, () => {})
await sleep(2500)
const failure = transportReports.find((report) => report.connected === false && /no pi bridge answering/.test(String(report.error)))
check('discovery failure reported to the worker', failure !== undefined, JSON.stringify(transportReports.slice(-3)))

spawn('node', ['-e', '0'], { stdio: 'ignore' })
console.log(`\n${checks} checks, ${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
