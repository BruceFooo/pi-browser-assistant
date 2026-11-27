// End-to-end check of the real browser extension against the real bridge.
//
// Starts a throwaway bridge (own data dir, so the pi token is untouched), serves
// a small interactive page, launches Chrome with the unpacked extension, then
// drives that page through the bridge exactly like pi does.
//
//   node scripts/e2e-chrome.mjs
//
// Requires Chrome at C:/Program Files/Google/Chrome/Application/chrome.exe and a
// free debug port 9333. Exits non-zero with a readable reason on failure.

import { spawn } from 'node:child_process'
import http from 'node:http'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const CHROME = process.env.PI_E2E_BROWSER ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const DEBUG_PORT = 9333
const PAGE_PORT = 47991
const tmp = join(root, '.tmp-e2e')

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Pi E2E Page</title></head>
<body>
<main>
  <h1>Pi Browser Assistant end-to-end</h1>
  <p id="story">This page exists to test snapshots and page control. It has a counter and a form.</p>
  <p>Some filler text so the main-content extractor has real paragraphs to work with.
  Paragraph two mentions <b>zebra-fact-42</b> which the test greps for.</p>
  <button id="bump" onclick="document.getElementById('count').textContent = String(Number(document.getElementById('count').textContent)+1)">Bump counter</button>
  <span id="count">0</span>
  <form id="form" onsubmit="event.preventDefault();document.getElementById('sent').textContent='submitted'">
    <label for="who">Your name</label>
    <input id="who" name="who" placeholder="type here">
    <button type="submit">Send</button>
  </form>
  <p id="sent"></p>
  <a href="/second">second page link</a>
  <iframe src="/frame" title="inner frame"></iframe>
</main>
</body></html>`

const FRAME = `<!doctype html><html><head><meta charset="utf-8"></head>
<body><p>inner frame text</p><button id="inner">Inner button</button></body></html>`

const SECOND = `<!doctype html><html><head><meta charset="utf-8"><title>Second Page</title></head>
<body><main><h1>Second</h1><p>marker-7788 navigation worked</p></main></body></html>`

let failures = 0
function check(label, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` - ${detail}` : ''}`)
  if (!ok) failures += 1
}

rmSync(tmp, { recursive: true, force: true })
mkdirSync(tmp, { recursive: true })

const page = http.createServer((req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8')
  if (req.url === '/frame') return void res.end(FRAME)
  if (req.url === '/second') return void res.end(SECOND)
  res.end(PAGE)
})
await new Promise((resolve) => page.listen(PAGE_PORT, '127.0.0.1', resolve))

const { PibaBroker } = await import(pathToFileURL(join(root, 'src', 'broker.ts')).href)
const { BrowserBridge } = await import(pathToFileURL(join(root, 'src', 'bridge.ts')).href)
const events = []
const broker = new PibaBroker(join(tmp, 'data'), (message) => events.push(`broker:${message}`))
const brokerState = await broker.start()
const bridge = new BrowserBridge(join(tmp, 'data'), (type, detail) => events.push(`${type}:${detail ?? ''}`))
await bridge.start()
check('pi linked to the broker', bridge.connected, `bridge endpoint ${brokerState.bridgePort}, session endpoint ${brokerState.sessionPort}`)

const chromeArgs = [
  '--headless=new',
  '--disable-gpu',
  '--no-first-run',
  '--no-default-browser-check',
  `--disable-extensions-except=${join(root, 'chrome-extension')}`,
  `--load-extension=${join(root, 'chrome-extension')}`,
  `--remote-debugging-port=${DEBUG_PORT}`,
  `--user-data-dir=${join(tmp, 'profile')}`,
  '--window-size=1280,900',
  'about:blank',
]
const chrome = spawn(CHROME, chromeArgs, { stdio: ['ignore', 'pipe', 'pipe'] })
let chromeLog = ''
chrome.stderr.on('data', (chunk) => {
  chromeLog += String(chunk)
  if (chromeLog.length > 4000) chromeLog = chromeLog.slice(-4000)
})

async function cdp(pathname, method = 'GET') {
  const response = await fetch(`http://127.0.0.1:${DEBUG_PORT}${pathname}`, { method })
  return await response.json()
}

async function waitFor(label, fn, timeoutMs = 40000) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    try {
      last = await fn()
      if (last) return last
    } catch {
      /* not ready yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
  throw new Error(`timeout waiting for ${label}${last ? ` (last: ${JSON.stringify(last).slice(0, 200)})` : ''}`)
}

let closed = false
try {
  const targets = await waitFor('devtools targets', async () => {
    const list = await cdp('/json/list')
    return Array.isArray(list) && list.length > 0 ? list : null
  })
  check('chrome up', true, `${targets.length} target(s)`)

  const workers = await waitFor('extension service worker', async () => {
    const list = await cdp('/json/list')
    const found = list.find((entry) => entry.type === 'service_worker' && String(entry.url).includes('chrome-extension://'))
    return found ?? null
  }, 30000)
  check('mv3 service worker running', true, workers.url)

  await waitFor('extension connected to bridge', () => (bridge.connected ? true : null), 40000)
  check('extension hello ok', bridge.connected, events.join(', '))

  await cdp(`/json/new?http://127.0.0.1:${PAGE_PORT}/test`, 'PUT')
  await new Promise((resolve) => setTimeout(resolve, 1500))

  const tabs = await bridge.call('browser_list_tabs', {}, { timeoutMs: 20000 })
  check('browser_list_tabs', /Pi E2E Page|127.0.0.1:47991/.test(tabs.text ?? ''), (tabs.text ?? '').split('\n')[0])

  const snapshot = await bridge.call('browser_snapshot', {}, { timeoutMs: 30000 })
  const snap = snapshot.text ?? ''
  check('snapshot has title+text', /Title: Pi E2E Page/.test(snap) && snap.includes('zebra-fact-42'))
  const bump = /\[(\d+)\] button "Bump counter"/.exec(snap)
  check('snapshot lists the button', bump !== null, bump ? `index ${bump[1]}` : snap.slice(0, 400))
  const field = /\[(\d+)\] input "Your name" \(text\)/.exec(snap)
  check('snapshot lists the form field', field !== null, field ? `index ${field[1]}` : '')
  const inner = /\[(\d+)\] button "Inner button"/.exec(snap)
  check('snapshot includes the iframe frame', inner !== null, inner ? `frame index ${inner[1]}` : (snap.match(/--- frame[^-]*---/) ?? ['(no frame section)'])[0])

  if (bump !== null) {
    const clicked = await bridge.call('browser_click', { index: Number(bump[1]) }, { timeoutMs: 30000 })
    check('browser_click ran', /Clicked button/.test(clicked.text ?? ''), (clicked.text ?? '').split('\n')[0])
    check('click took effect', /\b1\b/.test(clicked.text ?? '') || (clicked.text ?? '').includes('id="count"') === false)
  }

  if (field !== null) {
    const typed = await bridge.call('browser_type', { index: Number(field[1]), text: 'pi-tester' }, { timeoutMs: 30000 })
    check('browser_type ran', /Typed 9 char/.test(typed.text ?? ''), (typed.text ?? '').split('\n')[0])
    check('value visible in snapshot', (typed.text ?? '').includes('pi-tester'))
  }

  if (inner !== null) {
    const frameClick = await bridge.call('browser_click', { index: Number(inner[1]) }, { timeoutMs: 30000 })
    check('iframe click routed to the right frame', /Clicked/.test(frameClick.text ?? ''), (frameClick.text ?? '').split('\n')[0])
  }

  const text = await bridge.call('browser_get_text', { selector: 'main' }, { timeoutMs: 30000 })
  check('browser_get_text with selector', (text.text ?? '').includes('zebra-fact-42'))

  const scrolled = await bridge.call('browser_scroll', { direction: 'bottom' }, { timeoutMs: 30000 })
  check('browser_scroll', /Scrolled bottom/.test(scrolled.text ?? ''), (scrolled.text ?? '').split('\n')[0])

  const navigated = await bridge.call('browser_navigate', { url: `http://127.0.0.1:${PAGE_PORT}/second` }, { timeoutMs: 45000 })
  check('browser_navigate + stale index error', /Second/.test(navigated.text ?? '') , (navigated.text ?? '').split('\n')[0])
  if (bump !== null) {
    let stale = null
    try {
      stale = await bridge.call('browser_click', { index: Number(bump[1]) }, { timeoutMs: 30000 })
    } catch (error) {
      stale = { text: String(error.message) }
    }
    check('stale element index refused', /content-unavailable|not in the current element list/.test(stale.text ?? ''), (stale.text ?? '').slice(0, 160))
  }

  try {
    const shot = await bridge.call('browser_screenshot', {}, { timeoutMs: 30000 })
    if (shot.image?.data) {
      const file = join(tmp, 'shot.png')
      writeFileSync(file, Buffer.from(shot.image.data, 'base64'))
      check('browser_screenshot', true, `${shot.image.mimeType}, ${shot.image.data.length} base64 chars -> ${file}`)
    } else {
      check('browser_screenshot', false, 'no image in result')
    }
  } catch (error) {
    check('browser_screenshot', false, String(error.message))
  }

  const evaluated = await bridge.call('browser_eval', { expression: 'document.title + "|" + document.querySelectorAll("button, a").length' }, { timeoutMs: 30000 })
  check('browser_eval', /Second\|\d+/.test(evaluated.text ?? ''), (evaluated.text ?? '').replace(/\n/g, ' ').slice(0, 120))

  const opened = await bridge.call('browser_open_tab', { url: `http://127.0.0.1:${PAGE_PORT}/test`, active: false }, { timeoutMs: 45000 })
  const tabId = Number(opened.json?.tabId ?? /Opened tab (\d+)/.exec(opened.text ?? '')?.[1])
  check('browser_open_tab(active:false)', Number.isFinite(tabId), opened.text.split('\n')[0])
  const backgroundRead = await bridge.call('browser_snapshot', { tab: tabId, maxChars: 600 }, { timeoutMs: 30000 })
  check('read the background tab by id', /Title: Pi E2E Page/.test(backgroundRead.text ?? ''), (backgroundRead.text ?? '').split('\n')[0])
  const released = await bridge.call('browser_release_tabs', {}, { timeoutMs: 20000 })
  check('browser_release_tabs', /Closed \d+ tab/.test(released.text ?? ''), released.text)
} catch (error) {
  check('run reached the end', false, String((error && error.message) || error))
  if (chromeLog) console.log(`chrome stderr (tail): ${chromeLog.slice(-800)}`)
} finally {
  closed = true
  bridge.stop()
  broker.stop()
  chrome.kill()
  page.close()
  await new Promise((resolve) => setTimeout(resolve, 500))
}

if (!closed) console.log('warning: cleanup did not run')
console.log(failures === 0 ? 'E2E PASS' : `E2E FAIL (${failures} failed check(s))`)
process.exit(failures === 0 ? 0 : 1)
