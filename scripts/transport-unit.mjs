// Full-stack harness: the real broker + the real pi-side session link + the real
// extension transport (offscreen.js) + the real service worker (background.js),
// with only chrome.* and the page faked. Verifies the wire protocol both ways,
// including caps, error propagation, cancellation, and what happens when the
// broker disappears and comes back.
//
//   node scripts/transport-unit.mjs

// Isolate this harness from whatever is live on this machine. The broker owns
// both endpoints here: the port pi links to (PIWA_BROKER_PORT, read once when
// src/protocol.ts is imported, so it has to be set before the imports below) and
// the port the extension links to (PIWA_BRIDGE_PORTS, so the extension probes
// exactly this one and never a live piba service).
import { pickFreePort } from './free-port.mjs'

const bridgePort = await pickFreePort(47_990, 10)
const sessionPort = await pickFreePort(48_010, 10)
if (bridgePort === 0 || sessionPort === 0) throw new Error('no free ports for the transport tests')
process.env.PIWA_BROKER_PORT = String(sessionPort)
process.env.PIWA_BRIDGE_PORTS = String(bridgePort)

import { mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const extDir = join(root, 'chrome-extension')
const dataDir = join(root, '.tmp-transport', 'data')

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

// ------------------------------------------------------------- broker and pi

rmSync(join(root, '.tmp-transport'), { recursive: true, force: true })
mkdirSync(dataDir, { recursive: true })

const { PibaBroker } = await import(pathToFileURL(join(root, 'src', 'broker.ts')).href)
const brokerLog = []
let broker = new PibaBroker(dataDir, (message) => brokerLog.push(message), { bridgePorts: [bridgePort], sessionPort })
const brokerState = await broker.start()
console.log(`broker: extension link on ${brokerState.bridgePort}, pi sessions on ${brokerState.sessionPort}`)

// Keep discovery inside this test: the extension must probe only this broker.
globalThis.__PIBA_PORTS__ = [brokerState.bridgePort]

const { BrowserBridge } = await import(pathToFileURL(join(root, 'src', 'bridge.ts')).href)
const events = []
const bridge = new BrowserBridge(dataDir, (type, detail) => events.push(`${type}:${detail ?? ''}`))
const linked = await bridge.start()
check('the pi side registered with the broker', linked === true, JSON.stringify(bridge.status))

// ----------------------------------------------------- load extension scripts

await import(pathToFileURL(join(extDir, 'background.js')).href)
await import(pathToFileURL(join(extDir, 'offscreen.js')).href)

const connected = await until(() => bridge.connected && bridge.status.link?.extensionLinked === true, 40)
check('the extension linked itself to the broker', connected, `events=${events.join(',')}`)
check('the pi side sees which browser is behind the link', bridge.status.extension?.browser === 'chromium', JSON.stringify(bridge.status.extension))
check('transport report reached the worker', transportReports.some((report) => report.connected === true), JSON.stringify(transportReports))
check('the pi side is told the browser is linked', bridge.status.link?.extensionLinked === true, JSON.stringify(bridge.status.link))

if (!connected) {
  console.log('cannot continue without a link')
  bridge.stop()
  broker.stop()
  process.exit(1)
}

// ------------------------------------------------------------------- calls

const snap = await bridge.call('browser_snapshot', {})
check('snapshot travelled pi -> broker -> offscreen -> worker -> page', /Chapter 3/.test(snap.text ?? ''), JSON.stringify(snap).slice(0, 160))
check('iframe snapshot appended', /iframe 6: https:\/\/learn\.test\/notes/.test(snap.text ?? '') || /frame 6: https:\/\/learn\.test\/notes/.test(snap.text ?? ''), snap.text?.slice(-160))
check('default caps applied to the page budget', /Budget: \d+ chars, \d+ items/.test(snap.text ?? ''), snap.text)

const narrowed = await bridge.call('browser_snapshot', {}, { snapshotMaxChars: 1234 })
check('a per-call budget reaches the page', /Budget: 1234 chars/.test(narrowed.text ?? ''), narrowed.text)

const routed = await bridge.call('browser_click', { index: 1001 })
check('click routed to the iframe owning the index', /clicked 1001 in frame6/.test(routed.text ?? ''), JSON.stringify(routed))
check('iframe frameId passed to the page', pageLog.at(-1)?.frameId === 6, JSON.stringify(pageLog.at(-1)))

let pageError = null
try {
  await bridge.call('browser_click', { index: 999 })
} catch (error) {
  pageError = error
}
check('page error surfaces with its code and message', pageError?.code === 'action-failed' && /no element 999/.test(pageError?.message ?? ''), JSON.stringify({ code: pageError?.code, message: pageError?.message }))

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
check('the link is still usable after a cancelled call', /lesson text/.test(afterCancel.text ?? ''), JSON.stringify(afterCancel).slice(0, 120))
check('the link survived the cancellation', bridge.connected === true, JSON.stringify(bridge.status))

// --------------------------------------------------- the broker goes away

// What an operator actually sees: the broker (the service, or `npm run broker`)
// is stopped or restarted, and nobody restarts pi or reloads the extension.
broker.stop()
await until(() => bridge.connected === false, 20)
check('pi notices the broker is gone', bridge.connected === false, JSON.stringify(bridge.status.link))

broker = new PibaBroker(dataDir, (message) => brokerLog.push(message), { bridgePorts: [bridgePort], sessionPort })
await broker.start()

const backUp = await until(() => bridge.connected && bridge.status.link?.extensionLinked === true, 60)
check('pi re-registered with the new broker on its own', backUp, `events=${events.slice(-6).join(',')}`)
check('and still knows the broker port it is on', bridge.status.link?.brokerPort === sessionPort, JSON.stringify(bridge.status.link))
if (backUp) {
  const again = await bridge.call('browser_get_text', {})
  check('calls work after the broker came back', /lesson text/.test(again.text ?? ''), JSON.stringify(again).slice(0, 120))
}

// ------------------------------------------------------------ nothing there

// Stop the broker for good and ask the extension to look again: it must say the
// broker is missing, not that pi is not listening.
broker.stop()
bridge.stop()
await sleep(400)
transportReports.length = 0
for (const fn of workerListeners) fn({ piba: 'reconnect' }, { id: 'offscreen' }, () => {})
await sleep(2500)
const failure = transportReports.find((report) => report.connected === false && /piba broker answering/.test(String(report.error)))
check('a missing broker is reported to the worker by name', failure !== undefined, JSON.stringify(transportReports.slice(-3)))

console.log(`\n${checks} checks, ${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
