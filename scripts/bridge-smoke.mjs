// Smoke test: a real broker, a real pi-side link, and a fake extension speaking
// the wire protocol directly against the broker's bridge endpoint. Checks the
// path a real Chrome takes - hello, tool call round trip, screenshot image,
// timeout, unknown tool, disconnect - without needing a browser.
//
//   node scripts/bridge-smoke.mjs

import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { pickFreePort } from './free-port.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const dataDir = join(root, '.tmp-smoke', 'data')

// The broker owns both endpoints the real setup uses: the bridge endpoint an
// extension dials and the session endpoint pi links to. PIWA_BROKER_PORT is read
// once when src/protocol.ts is imported, so it has to be set before the imports.
const bridgePort = await pickFreePort(47_970, 10)
const sessionPort = await pickFreePort(47_980, 10)
if (bridgePort === 0 || sessionPort === 0) throw new Error('no free ports for the smoke test')
process.env.PIWA_BROKER_PORT = String(sessionPort)

const { PibaBroker } = await import(pathToFileURL(join(root, 'src', 'broker.ts')).href)
const { BrowserBridge } = await import(pathToFileURL(join(root, 'src', 'bridge.ts')).href)

let failures = 0
const check = (label, ok, detail = '') => {
  if (ok) console.log(`ok   ${label}`)
  else { failures += 1; console.log(`FAIL ${label}${detail ? `: ${detail}` : ''}`) }
}

rmSync(join(root, '.tmp-smoke'), { recursive: true, force: true })
mkdirSync(dataDir, { recursive: true })

const broker = new PibaBroker(dataDir, (message) => console.log(`   · ${message}`), { bridgePorts: [bridgePort], sessionPort })
const brokerState = await broker.start()
console.log(`broker: extension link on ${brokerState.bridgePort}, pi sessions on ${brokerState.sessionPort}`)

const token = readFileSync(join(dataDir, 'token'), 'utf8').trim()
if (token.length < 32) throw new Error('the broker did not write a token')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const calls = []

// The fake extension speaks the wire protocol with Node's own global WebSocket,
// exactly like the offscreen document does, so no third-party client is involved.
const ext = new WebSocket(`ws://127.0.0.1:${bridgePort}/piba/bridge?token=${encodeURIComponent(token)}`)

ext.addEventListener('open', () => {
  // The extension opens the handshake: the broker answers hello.ok with its caps.
  ext.send(JSON.stringify({ t: 'hello', token, info: { version: '0.0.0-smoke', browser: 'fake', extensionId: 'smoke-test' } }))
})

ext.addEventListener('message', (event) => {
  const frame = JSON.parse(String(event.data))
  if (frame.t === 'tool.call') {
    calls.push({ id: frame.id, name: frame.name, s: frame.s, caps: frame.caps })
    if (frame.name === 'browser_snapshot') {
      ext.send(JSON.stringify({ t: 'tool.result', id: frame.id, ok: true, result: { text: 'fake tab contents' } }))
    } else if (frame.name === 'browser_screenshot') {
      ext.send(JSON.stringify({ t: 'tool.result', id: frame.id, ok: true, result: { image: { data: 'QUJD', mimeType: 'image/png' } } }))
    } else if (frame.name === 'browser_hangs') {
      // deliberately never answered
    } else {
      // protocol.ts has no tool.error frame: a refusal is a failed tool.result.
      ext.send(JSON.stringify({ t: 'tool.result', id: frame.id, ok: false, error: { code: 'unknown-tool', message: `the extension does not know ${frame.name}` } }))
    }
  }
})

const bridge = new BrowserBridge(dataDir, (type, detail) => console.log(`   · ${type}${detail ? ` ${detail}` : ''}`))
const started = await bridge.start()
check('the pi side linked to the broker', started === true && bridge.connected, JSON.stringify(bridge.status.link))

await until(() => bridge.status.link?.extensionLinked === true, 40)
check('the broker reported the extension link to pi', bridge.status.link?.extensionLinked === true, JSON.stringify(bridge.status.link))
check('and named the browser behind it', bridge.status.extension?.browser === 'fake', JSON.stringify(bridge.status.extension))

const snapshot = await bridge.call('browser_snapshot', {})
check('a snapshot round trips through the broker', /fake tab contents/.test(snapshot.text ?? ''), JSON.stringify(snapshot).slice(0, 160))
check('the call carried the session stamp and a caps object', calls.at(-1)?.s === bridge.sessionKey && calls.at(-1)?.caps !== undefined, JSON.stringify(calls.at(-1)))

const shot = await bridge.call('browser_screenshot', {})
check('a screenshot image survives the round trip', shot.image?.data === 'QUJD' && shot.image?.mimeType === 'image/png', JSON.stringify(shot.image))

let timeoutError = null
try {
  await bridge.call('browser_hangs', {}, { timeoutMs: 700 })
} catch (error) {
  timeoutError = error
}
check('a hung call times out with a usable code', timeoutError?.code === 'timeout', JSON.stringify({ code: timeoutError?.code, message: timeoutError?.message }))

const afterTimeout = await bridge.call('browser_snapshot', {})
check('the link still works after a timeout', /fake tab contents/.test(afterTimeout.text ?? ''), JSON.stringify(afterTimeout).slice(0, 120))

let unknownError = null
try {
  await bridge.call('browser_nonsense', {})
} catch (error) {
  unknownError = error
}
check('an unknown tool reports the extension error with its code', unknownError?.code === 'unknown-tool' && /does not know browser_nonsense/.test(unknownError?.message ?? ''), JSON.stringify({ code: unknownError?.code, message: unknownError?.message }))

ext.close()
await until(() => bridge.status.link?.extensionLinked === false, 40)
check('pi notices when the extension goes away', bridge.status.link?.extensionLinked === false, JSON.stringify(bridge.status.link))
check('and still knows the browser it had', bridge.status.extension === null, JSON.stringify(bridge.status.extension))

bridge.stop()
broker.stop()
await sleep(200)
check('the pi side ends disconnected', bridge.connected === false, JSON.stringify(bridge.status.link))

function until(predicate, tries) {
  return (async () => {
    for (let i = 0; i < tries; i += 1) {
      if (predicate()) return true
      await sleep(100)
    }
    return false
  })()
}

console.log(failures === 0 ? 'smoke ok' : `smoke failed: ${failures}`)
process.exit(failures === 0 ? 0 : 1)
