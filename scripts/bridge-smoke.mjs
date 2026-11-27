/**
 * End-to-end smoke test for the pi side of the browser bridge, driven by a
 * fake browser extension using Node's built-in WebSocket client.
 *
 * Run: node scripts/bridge-smoke.mjs
 *
 * It exercises: port binding, /piba/health, /piba/config token handout,
 * hello/hello.ok capability negotiation, a text call round trip, a screenshot
 * round trip, timeouts, and rejection of a bad token.
 */

// Same isolation as scripts/transport-unit.mjs: with a live broker on 47870 the
// bridge adopts the broker link instead of binding a port, and this smoke test
// needs a port of its own to point its fake extension at.
import { pickFreePort } from './free-port.mjs'
process.env.PIWA_BRIDGE_PORTS ??= String(await pickFreePort())
process.env.PIWA_BROKER_DISABLE ??= '1'

import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const { BrowserBridge } = await import(new URL('../src/bridge.ts', import.meta.url).href)

const dataDir = mkdtempSync(path.join(tmpdir(), 'piba-smoke-'))
const events = []
const bridge = new BrowserBridge(dataDir, (type, detail) => events.push(`${type}:${detail ?? ''}`))

const state = await bridge.start()
if (!state.listening) throw new Error(`bridge did not listen: ${state.lastError}`)
const base = `http://127.0.0.1:${state.port}`
console.log(`listening on ${base}`)

const health = await (await fetch(`${base}/piba/health`)).json()
if (health.ok !== true) throw new Error(`health failed: ${JSON.stringify(health)}`)

const config = await (await fetch(`${base}/piba/config`)).json()
if (typeof config.token !== 'string' || config.token.length < 32) throw new Error('no token from /piba/config')
const fileToken = readFileSync(path.join(dataDir, 'token'), 'utf8').trim()
if (fileToken !== config.token) throw new Error('/piba/config token does not match the token file')
console.log('health + config ok')

// A cross-origin discovery request must be refused (web pages cannot read the token).
const denied = await fetch(`${base}/piba/config`, { headers: { origin: 'https://example.com' } })
if (denied.status !== 403) throw new Error(`cross-origin config was not refused (${denied.status})`)
console.log('cross-origin config refused ok')

async function connect(token, label) {
  const ws = new WebSocket(`ws://127.0.0.1:${state.port}/piba/bridge`)
  const frames = []
  ws.addEventListener('message', (event) => frames.push(JSON.parse(String(event.data))))
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', () => reject(new Error(`${label}: socket error`)), { once: true })
  })
  ws.send(JSON.stringify({ t: 'hello', token, info: { version: 'smoke', browser: 'fake' } }))
  return { ws, frames }
}

const bad = await connect('deadbeef'.repeat(8), 'bad')
await new Promise((resolve) => setTimeout(resolve, 300))
if (bad.ws.readyState !== bad.ws.CLOSED) throw new Error('bad token connection stayed open')
console.log('bad token rejected ok')

const client = await connect(config.token, 'good')
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('no hello.ok')), 3000)
  client.ws.addEventListener('message', (event) => {
    if (JSON.parse(String(event.data)).t === 'hello.ok') {
      clearTimeout(timer)
      resolve()
    }
  })
})
console.log(`hello.ok caps ${JSON.stringify(client.frames.find((f) => f.t === 'hello.ok').caps)}`)
if (!bridge.connected) throw new Error('bridge did not record the connection')

// Answer calls as a fake extension would.
client.ws.addEventListener('message', (event) => {
  const frame = JSON.parse(String(event.data))
  if (frame.t !== 'tool.call') return
  if (frame.name === 'browser_snapshot') {
    client.ws.send(JSON.stringify({ t: 'tool.result', id: frame.id, ok: true, result: { text: 'Title: Smoke\n[1] link "Home"' } }))
    return
  }
  if (frame.name === 'browser_screenshot') {
    client.ws.send(JSON.stringify({
      t: 'tool.result', id: frame.id, ok: true,
      result: { text: 'captured', image: { data: Buffer.from('fake-png').toString('base64'), mimeType: 'image/png' } },
    }))
    return
  }
  if (frame.name === 'slow') {
    return // never answered: the timeout path must fire
  }
  client.ws.send(JSON.stringify({ t: 'tool.result', id: frame.id, ok: false, error: { code: 'action-failed', message: 'unsupported in smoke' } }))
})

const snapshot = await bridge.call('browser_snapshot', {})
if (!snapshot.text?.includes('Title: Smoke')) throw new Error(`snapshot round trip failed: ${JSON.stringify(snapshot)}`)
const shot = await bridge.call('browser_screenshot', {})
if (!shot.image?.data) throw new Error('screenshot round trip failed')
console.log('text + image round trips ok')

const timeout = await bridge.call('slow', {}, { timeoutMs: 500 }).then(() => null, (error) => error)
if (!(timeout && timeout.code === 'timeout')) throw new Error(`timeout path broken: ${String(timeout)}`)
console.log('timeout path ok')

const failure = await bridge.call('unknown_tool', {}).then(() => null, (error) => error)
if (!(failure && failure.code === 'action-failed')) throw new Error(`error path broken: ${String(failure)}`)
console.log('error propagation ok')

// Disconnect must reject pending calls and flip the state.
const pending = bridge.call('slow', {}, { timeoutMs: 5000 }).then(() => null, (error) => error)
client.ws.close()
const closed = await pending
if (!(closed && closed.code === 'bridge-closed')) throw new Error(`disconnect path broken: ${String(closed)}`)
if (bridge.connected) throw new Error('bridge still reports connected after disconnect')
console.log('disconnect path ok')

bridge.stop()
console.log(`events: ${events.join(', ')}`)
console.log('SMOKE PASS')
