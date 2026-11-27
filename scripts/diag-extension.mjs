// Diagnostic: launch Chrome with the unpacked extension and read the extension
// service worker's own state over CDP (what storage holds, which contexts exist,
// whether the bridge host is reachable from inside the extension).

import { spawn } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const CHROME = process.env.PI_E2E_BROWSER ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const PORT = 9335
const tmp = join(root, '.tmp-diag2')

rmSync(tmp, { recursive: true, force: true })
mkdirSync(tmp, { recursive: true })

const { PibaBroker } = await import(pathToFileURL(join(root, 'src', 'broker.ts')).href)
const { BrowserBridge } = await import(pathToFileURL(join(root, 'src', 'bridge.ts')).href)
const events = []
const broker = new PibaBroker(join(tmp, 'data'), (message) => events.push(`broker:${message}`))
const brokerState = await broker.start()
const bridge = new BrowserBridge(join(tmp, 'data'), (type, detail) => events.push(`${type}:${detail ?? ''}`))
await bridge.start()
// the extension finds the broker by probing; probe the same endpoint it finds
const probePort = brokerState.bridgePort
console.log(`broker on bridge port ${probePort}, session port ${brokerState.sessionPort}; bridge tokenPath ${bridge.status.tokenPath}`)

const extDir = join(root, 'chrome-extension')
const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-first-run',
  `--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`,
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${join(tmp, 'profile')}`,
  'about:blank',
], { stdio: ['ignore', 'pipe', 'pipe'] })
let log = ''
chrome.stderr.on('data', (chunk) => { log += String(chunk) })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function targets() {
  const response = await fetch(`http://127.0.0.1:${PORT}/json/list`)
  return await response.json()
}

try {
  for (let i = 0; i < 40; i += 1) {
    const list = await targets().catch(() => [])
    const ours = list.find((entry) => entry.type === 'service_worker'
      && String(entry.url).endsWith('/background.js')
      && String(entry.url).startsWith('chrome-extension://'))
    if (ours !== undefined) break
    await sleep(500)
  }
  const list = await targets()
  for (const entry of list) console.log(`target ${entry.type} | ${entry.url}`)
  const candidates = list.filter((entry) => entry.type === 'service_worker' && String(entry.url).startsWith('chrome-extension://'))
  const swList = []
  for (const entry of candidates) {
    const probe = await probeSw(entry.webSocketDebuggerUrl)
    if (probe !== null) swList.push(probe)
  }
  for (const probe of swList) {
    console.log(`sw ${probe.id} name=${probe.name} offscreen=${probe.offscreen} storage=${probe.storage} hosts=${probe.hosts}`)
    if (!probe.fetchProbe.includes('Failed to fetch') && !probe.fetchProbe.includes('fetch failed')) console.log(`  config probe: ${probe.fetchProbe}`)
  }
  const sw = swList.find((probe) => probe.name === 'pi Browser Assistant')
  if (sw === undefined) throw new Error('our extension service worker never appeared (loaded: ' + swList.map((p) => p.name).join(', ') + ')')
  await attachAndDrive(sw)
} catch (error) {
  console.log('DIAG FAIL:', String((error && error.message) || error))
} finally {
  chrome.kill()
  bridge.stop()
  broker.stop()
  await sleep(400)
  if (log) console.log('chrome stderr:', log.slice(-600))
  process.exit(0)
}

async function probeSw(wsUrl) {
  try {
    const ws = new WebSocket(wsUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve)
      ws.addEventListener('error', () => reject(new Error('cdp connect failed')))
    })
    let nextId = 1
    const pending = new Map()
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data))
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg)
        pending.delete(msg.id)
      }
    })
    function send(method, params = {}) {
      return new Promise((resolve) => {
        const id = nextId++
        pending.set(id, resolve)
        ws.send(JSON.stringify({ id, method, params }))
        setTimeout(() => {
          if (pending.has(id)) {
            pending.delete(id)
            resolve({ error: { message: `cdp timeout for ${method}` } })
          }
        }, 8000)
      })
    }
    async function evaluate(expression) {
      const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
      if (response.error) return `CDP ERROR ${JSON.stringify(response.error)}`
      if (response.result?.exceptionDetails) return `JS ERROR ${String(response.result.exceptionDetails.exception?.description ?? response.result.exceptionDetails.text)}`
      return response.result?.result?.value
    }
    const id = await evaluate('chrome.runtime.id')
    const name = await evaluate("chrome.runtime.getManifest().name")
    const offscreen = await evaluate("typeof chrome.offscreen")
    const storage = await evaluate("typeof chrome.storage")
    const hosts = await evaluate("JSON.stringify(chrome.runtime.getManifest().host_permissions)")
    const fetchProbe = await evaluate(`(async () => { try { const r = await fetch('http://127.0.0.1:${probePort}/piba/config'); return r.status + ' ' + (await r.text()).slice(0, 120) } catch (e) { return 'fetch failed: ' + String(e) } })()`)
    ws.close()
    return { id, name, offscreen, storage, hosts, fetchProbe, webSocketDebuggerUrl: wsUrl }
  } catch {
    return null
  }
}

async function attachAndDrive(sw) {
 try {
  const ws = new WebSocket(sw.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve)
    ws.addEventListener('error', () => reject(new Error('cdp connect failed')))
  })
  let nextId = 1
  const pending = new Map()
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(String(event.data))
    if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)(msg)
      pending.delete(msg.id)
    }
  })
  function send(method, params = {}) {
    return new Promise((resolve) => {
      const id = nextId++
      pending.set(id, resolve)
      ws.send(JSON.stringify({ id, method, params }))
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id)
          resolve({ error: { message: `cdp timeout for ${method}` } })
        }
      }, 15000)
    })
  }

  async function evaluate(expression) {
    const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (response.error) return `CDP ERROR ${JSON.stringify(response.error)}`
    if (response.result?.exceptionDetails) return `JS ERROR ${String(response.result.exceptionDetails.exception?.description ?? response.result.exceptionDetails.text)}`
    return response.result?.result?.value
  }

  console.log('id:', await evaluate('chrome.runtime.id'))
  console.log('name:', await evaluate("JSON.stringify(chrome.runtime.getManifest().name)"))
  console.log('perms:', await evaluate("JSON.stringify(chrome.runtime.getManifest().permissions)"))
  console.log('hosts:', await evaluate("JSON.stringify(chrome.runtime.getManifest().host_permissions)"))
  console.log('api:', await evaluate("JSON.stringify({tabs: typeof chrome.tabs, offscreen: typeof chrome.offscreen, scripting: typeof chrome.scripting, storage: typeof chrome.storage, action: typeof chrome.action, webNav: typeof chrome.webNavigation})"))
  console.log('getContexts:', await evaluate("(async () => JSON.stringify(await chrome.runtime.getContexts({})))()"))
  console.log('storage.session:', await evaluate("(async () => JSON.stringify(await chrome.storage.session.get(null)))()"))
  console.log('storage.local:', await evaluate("(async () => JSON.stringify(await chrome.storage.local.get(null)))()"))
  console.log('config probe:', await evaluate(`(async () => { try { const r = await fetch('http://127.0.0.1:${probePort}/piba/config'); return r.status + ' ' + (await r.text()).slice(0, 200) } catch (e) { return 'fetch failed: ' + String(e) } })()`))
  console.log('createDocument probe:', await evaluate(`(async () => { try { await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['WEB_SOCKET'], reasonForOffscreen: 'diagnostic' }); return 'created' } catch (e) { return 'createDocument failed: ' + String(e && e.message) } })()`))
  for (let i = 0; i < 12; i += 1) {
    await sleep(1000)
    console.log(`t+${i + 1}s connected=${bridge.connected} events=${events.join(',')}`)
    if (bridge.connected) break
  }
  console.log('getContexts after:', await evaluate("(async () => JSON.stringify(await chrome.runtime.getContexts({})))()"))
  console.log('storage.session after:', await evaluate("(async () => JSON.stringify(await chrome.storage.session.get(null)))()"))
  console.log('bridge events:', events.join(', '))
  ws.close()
} catch (error) {
  console.log('DIAG FAIL:', String((error && error.message) || error))
} finally {
  chrome.kill()
  bridge.stop()
  broker.stop()
  await sleep(400)
  if (log) console.log('chrome stderr:', log.slice(-600))
  process.exit(0)
}
}
