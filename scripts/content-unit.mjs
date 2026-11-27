// Real-DOM harness for chrome-extension/content.js.
//
// Chrome is launched headless WITHOUT the extension (branded Chrome ignores
// --load-extension), the test page is served locally, and content.js is injected
// into every frame's main world with Page.addScriptToEvaluateOnNewDocument. A
// tiny stub captures the runtime.onMessage listener so the harness can call page
// actions exactly as the extension background does.
//
//   node scripts/content-unit.mjs

import { createServer } from 'node:http'
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const CHROME = process.env.PI_E2E_BROWSER ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const PORT = 47993
const tmp = join(root, '.tmp-content')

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

// ------------------------------------------------------------------ test page

const FRAME_HTML = `<!doctype html><html><head><title>PIBA inner frame</title></head><body>
<h2>Notes frame</h2>
<p>Frame body text FRAME-ALPHA-2211 with a <b>bold</b> run.</p>
<button id="inner" onclick="window.__innerClicks=(window.__innerClicks||0)+1">Inner button</button>
<label for="note">Inner note</label><input id="note" type="text">
</body></html>`

const MAIN_HTML = `<!doctype html><html><head><title>PIBA content page</title>
<style>main{max-width:720px}.spacer{height:2400px}iframe{width:420px;height:200px;border:1px solid #ccc}</style>
</head><body>
<nav><a href="/other">Home</a><a href="/next">Next lesson</a></nav>
<main>
  <h1>Chapter 3: Loops</h1>
  <p id="lead">Counter now <span id="count">0</span>.</p>
  <p>Second paragraph carrying marker ALPHA-7788 so text checks are unambiguous.</p>
  <button id="bump" onclick="window.__bumps=(window.__bumps||0)+1;document.getElementById('count').textContent=String(window.__bumps)">Bump counter</button>
  <button hidden>Hidden button that must never appear</button>
  <div role="button" tabindex="0" id="rolebtn" onclick="window.__roleClicks=(window.__roleClicks||0)+1">Role button</div>
  <form onsubmit="return false">
    <label for="name">Your name</label><input id="name" type="text" value="">
    <label for="pw">Password</label><input id="pw" type="password" value="hunter2">
    <label for="fruit">Fruit</label><select id="fruit"><option>apple</option><option>pear</option></select>
    <label for="agree">Agree to terms</label><input id="agree" type="checkbox">
    <label for="notes">Notes</label><textarea id="notes" rows="3">note text</textarea>
  </form>
  <details><summary>More detail</summary><p>collapsed text ZEBRA-4411</p></details>
  <div contenteditable="true" id="editor">editable area</div>
  <iframe id="fr" src="/frame" title="Notes"></iframe>
  <div class="spacer">spacer</div>
  <button id="deep">Deep button far down</button>
  <p id="tail">TAIL-MARKER-9931</p>
</main>
</body></html>`

const server = createServer((req, res) => {
  if (req.url === '/frame') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    return res.end(FRAME_HTML)
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(MAIN_HTML)
})
await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve))

const PORT2 = 47991
// A second origin, so a genuinely cross-origin iframe can be tested.
const xserver = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(`<!doctype html><html><head><title>PIBA cross-origin frame</title></head><body>
<button id="xbtn" onclick="window.__xClicks=(window.__xClicks||0)+1">Cross button</button>
</body></html>`)
})
await new Promise((resolve) => xserver.listen(PORT2, '127.0.0.1', resolve))

// ------------------------------------------------------------------ chrome up

async function freePort() {
  const probe = createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  return port
}

rmSync(tmp, { recursive: true, force: true })
mkdirSync(tmp, { recursive: true })
const CDP_PORT = await freePort()
const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--mute-audio',
  `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${join(tmp, 'profile')}`,
  `about:blank`,
], { stdio: ['ignore', 'ignore', 'pipe'] })
let chromeLog = ''
chrome.stderr.on('data', (chunk) => { chromeLog += String(chunk) })

function killChromeTree() {
  try {
    execFileSync('taskkill', ['/T', '/F', '/PID', String(chrome.pid)], { stdio: 'ignore' })
  } catch {
    /* best effort */
  }
}
process.on('exit', killChromeTree)

const pageTarget = await waitForTarget()
function waitForTarget() {
  return (async () => {
    for (let i = 0; i < 40; i += 1) {
      const list = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json()).catch(() => [])
      const page = list.find((entry) => entry.type === 'page')
      if (page !== undefined) return page
      await sleep(300)
    }
    throw new Error('no CDP page target')
  })()
}

// ---------------------------------------------------------------- CDP client

const ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve)
  ws.addEventListener('error', () => reject(new Error('cdp connect failed')))
})
let nextId = 1
const pending = new Map()
const contexts = new Map()
ws.addEventListener('message', (event) => {
  const msg = JSON.parse(String(event.data))
  if (msg.id !== undefined && pending.has(msg.id)) {
    pending.get(msg.id)(msg)
    pending.delete(msg.id)
    return
  }
  if (msg.method === 'Runtime.executionContextCreated') {
    const info = msg.params.context
    if (info.auxData?.isDefault === true) contexts.set(info.auxData.frameId, { contextId: info.id, origin: info.origin, name: info.name })
  }
})
function cdp(method, params = {}) {
  return new Promise((resolve) => {
    const id = nextId++
    pending.set(id, resolve)
    ws.send(JSON.stringify({ id, method, params }))
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id)
        resolve({ error: { message: `cdp timeout for ${method}` } })
      }
    }, 20000)
  })
}
async function evaluateIn(contextId, expression) {
  const response = await cdp('Runtime.evaluate', { expression, contextId, awaitPromise: true, returnByValue: true })
  if (response.error) return { error: `cdp: ${JSON.stringify(response.error)}` }
  if (response.result?.exceptionDetails) return { error: `js: ${String(response.result.exceptionDetails.exception?.description ?? response.result.exceptionDetails.text)}` }
  return { value: response.result?.result?.value }
}

// ---------------------------------------------------- inject content.js + stub

const stub = `
window.__PIBA_STUB__ = { listener: null }
Object.defineProperty(window, 'chrome', { configurable: true, writable: true, value: {
  runtime: { id: 'unit-test', onMessage: { addListener: (fn) => { window.__PIBA_STUB__.listener = fn } } },
} })
window.__pibaCall = (action, args) => new Promise((resolve) => {
  const listener = window.__PIBA_STUB__.listener
  if (listener === null) return resolve({ ok: false, error: { code: 'internal', message: 'content.js registered no listener' } })
  listener({ piba: 'page', action, args: args || {} }, {}, resolve)
});
;
`
const contentSource = readFileSync(join(root, 'chrome-extension', 'content.js'), 'utf8')
await cdp('Runtime.enable')
await cdp('Page.enable')
const injected = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `${stub}\n${contentSource}` })
if (injected.error) {
  console.log('cannot inject content.js', JSON.stringify(injected.error))
  chrome.kill()
  process.exit(1)
}
await cdp('Page.navigate', { url: `http://127.0.0.1:${PORT}/` })

let topFrame = null
let innerFrame = null
for (let i = 0; i < 40 && innerFrame === null; i += 1) {
  await sleep(250)
  const tree = await cdp('Page.getFrameTree')
  const frames = []
  const walk = (node) => {
    frames.push(node.frame)
    for (const child of node.childFrames ?? []) walk(child)
  }
  if (tree.result?.frameTree) walk(tree.result.frameTree)
  topFrame = frames.find((frame) => /^http:\/\/127\.0\.0\.1/.test(frame.url) && !frame.url.endsWith('/frame')) ?? null
  innerFrame = frames.find((frame) => frame.url.endsWith('/frame')) ?? null
}
check('top frame and same-origin iframe both present', topFrame !== null && innerFrame !== null, JSON.stringify({ topFrame, innerFrame }))

function ctxFor(frame) {
  const entry = contexts.get(frame.id)
  if (entry === undefined) throw new Error(`no execution context for frame ${frame.id} (${frame.url}) - have ${[...contexts.keys()].join(',')}`)
  return entry.contextId
}
async function refreshFrame(frame) {
  const tree = await cdp('Page.getFrameTree')
  const frames = []
  const walk = (node) => {
    frames.push(node.frame)
    for (const child of node.childFrames ?? []) walk(child)
  }
  if (tree.result?.frameTree) walk(tree.result.frameTree)
  const fresh = frames.find((entry) => entry.url === frame.url)
  if (fresh === undefined) throw new Error(`frame ${frame.url} is gone`)
  for (let i = 0; i < 20 && !contexts.has(fresh.id); i += 1) await sleep(150)
  return fresh
}
async function evalFrame(frame, expression) {
  let result = await evaluateIn(ctxFor(frame), expression)
  if (result.error && /specified id|No context/.test(result.error)) {
    contexts.clear()
    await cdp('Runtime.enable')
    for (let i = 0; i < 20 && !contexts.has(frame.id); i += 1) await sleep(150)
    result = await evaluateIn(ctxFor(frame), expression)
  }
  return result
}
async function page(frame, action, args = {}) {
  const result = await evalFrame(frame, `window.__pibaCall(${JSON.stringify(action)}, ${JSON.stringify(args)})`)
  if (result.error) return { ok: false, error: { code: 'harness', message: result.error } }
  return result.value
}
async function dom(frame, expression) {
  const result = await evalFrame(frame, expression)
  return result.error ? `ERR ${result.error}` : result.value
}

await sleep(400)
const ping = await page(topFrame, 'ping')
check('content.js registered and answers ping', ping.ok === true && ping.text === 'pong' && /PIBA content page/.test(String(ping.title)), JSON.stringify(ping))

// ------------------------------------------------------------------- snapshot

const full = await page(topFrame, 'snapshot', { maxChars: 12000, maxItems: 60, generation: 0, base: 1 })
const text = String(full.text ?? '')
console.log('---- top frame snapshot ----\n' + text + (full.error ? `\nERROR ${JSON.stringify(full.error)}` : '') + '\n---- end ----')
check('snapshot reports title and url', /^Title: PIBA content page/m.test(text) && /URL: http:\/\/127\.0\.0\.1:47993\//m.test(text), text.slice(0, 120))
check('main text extracted', /marker ALPHA-7788/.test(text), text.slice(0, 200))
check('nav links listed with href', /\[\d+\] link "Next lesson" -> /.test(text), text)
check('button listed', /\[\d+\] button "Bump counter"/.test(text), text)
check('role=button listed', /\[\d+\] button "Role button"/.test(text), text)
check('details/summary listed', /\[\d+\] disclosure "More detail"/.test(text), text)
check('contenteditable listed as an editable field', /\[\d+\] div "editable area" \(editable\)/.test(text), text)
check('hidden button excluded', !/Hidden button that must never appear/.test(text), text)
check('off-viewport element flagged', /\[\d+\] button "Deep button far down"[^\n]*outside viewport/.test(text), text)
check('form fields section', /Form fields:/.test(text) && /input "Your name" \(text\)/.test(text), text)
check('password value masked', /input "Password"[^\n]*value="•+/.test(text) && !/hunter2/.test(text), text)
check('select and checkbox and textarea listed', /select "Fruit" \(select\)/.test(text) && /input "Agree to terms" \(checkbox\)/.test(text) && /textarea "Notes" \(textarea\)/.test(text), text)
check('collapsed details text not in main text', !/ZEBRA-4411/.test(text), text)

function indexOf_(label) {
  const match = new RegExp(`\\[(\\d+)\\] [^\\n]*${label}`).exec(text)
  return match === null ? -1 : Number(match[1])
}
const bumpIndex = indexOf_('"Bump counter"')
const nameIndex = indexOf_('"Your name"')
const agreeIndex = indexOf_('"Agree to terms"')
const deepIndex = indexOf_('"Deep button far down"')
check('indices parsed from the snapshot', bumpIndex > 0 && nameIndex > 0 && agreeIndex > 0 && deepIndex > 0, JSON.stringify({ bumpIndex, nameIndex, agreeIndex, deepIndex }))

// ---------------------------------------------------------------- actions

const clicked = await page(topFrame, 'click', { index: bumpIndex, generation: 0, base: 1 })
check('click by index fired the page handler', (await dom(topFrame, 'window.__bumps')) === 1, JSON.stringify(clicked).slice(0, 200))
check('click returns a fresh snapshot', /Counter now 1/.test(String(clicked.text)), String(clicked.text).slice(0, 160))
check('index stayed stable across the click', String(clicked.text).includes(`[${bumpIndex}] button "Bump counter"`), String(clicked.text).slice(0, 200))

const roleClick = await page(topFrame, 'click', { selector: '#rolebtn', generation: 0, base: 1 })
check('click by selector worked', (await dom(topFrame, 'window.__roleClicks')) === 1, JSON.stringify(roleClick).slice(0, 160))

const typed = await page(topFrame, 'type', { index: nameIndex, text: 'Ada Lovelace', replace: true, generation: 0, base: 1 })
check('type by index set the input value', (await dom(topFrame, 'document.getElementById("name").value')) === 'Ada Lovelace', JSON.stringify(typed).slice(0, 160))
await page(topFrame, 'type', { index: nameIndex, text: ' (append)', replace: false, generation: 0, base: 1 })
check('replace:false appends', (await dom(topFrame, 'document.getElementById("name").value')) === 'Ada Lovelace (append)', await dom(topFrame, 'document.getElementById("name").value'))

await page(topFrame, 'click', { index: agreeIndex, generation: 0, base: 1 })
check('checkbox click toggled checked', (await dom(topFrame, 'document.getElementById("agree").checked')) === true, 'checkbox state')

await dom(topFrame, 'document.getElementById("name").focus()')
await dom(topFrame, 'document.getElementById("name").focus()')
const pressed = await page(topFrame, 'press', { key: 'Tab', focused: true, generation: 0, base: 1 })
check('Tab moved focus to the password field', (await dom(topFrame, 'document.activeElement.id')) === 'pw', `activeElement=${String(pressed.text).match(/focused:[^)]]*/)?.[0]}`)

const scrolled = await page(topFrame, 'scroll', { direction: 'bottom', generation: 0, base: 1 })
const scrollY = await dom(topFrame, 'Math.round(window.scrollY)')
check('scroll bottom moved the viewport', typeof scrollY === 'number' && scrollY > 1000, `scrollY=${scrollY}`)
check('deep button now inside the viewport', /button "Deep button far down"\n/.test(String(scrolled.text)) || /button "Deep button far down"$/.test(String(scrolled.text)), String(scrolled.text).match(/Deep button[^\n]*/)?.[0])
await page(topFrame, 'scroll', { direction: 'top', generation: 0, base: 1 })
check('scroll top went back', (await dom(topFrame, 'Math.round(window.scrollY)')) < 50, await dom(topFrame, 'Math.round(window.scrollY)'))

// -------------------------------------------------------------------- queries

const sel = await page(topFrame, 'get_text', { selector: '#tail', maxChars: 500 })
check('get_text with a selector returns that region', /TAIL-MARKER-9931/.test(String(sel.text)), JSON.stringify(sel).slice(0, 160))
const badSel = await page(topFrame, 'get_text', { selector: '#definitely-not-there' })
check('get_text with a dead selector reports bad-args', badSel.ok === false && badSel.error?.code === 'bad-args', JSON.stringify(badSel.error))

const queried = await page(topFrame, 'snapshot', { query: { text: 'button' }, maxChars: 4000, maxItems: 60, generation: 0, base: 1 })
check('query narrows the listing', /button "Bump counter"/.test(String(queried.text)) && !/link "Home"/.test(String(queried.text)), String(queried.text).slice(0, 300))

const capped = await page(topFrame, 'snapshot', { maxChars: 4000, maxItems: 4, generation: 0, base: 1 })
check('maxItems caps the list and says so', /more interactive elements not listed \(cap 4\)/.test(String(capped.text)), String(capped.text).match(/cap 4[^\n]*/)?.[0])
const numbered = (String(capped.text).match(/^\s+\[\d+\]/gm) ?? []).length
check('capped listing really has 4-ish entries', numbered > 0 && numbered <= 12, `numbered=${numbered}`)

const tight = await page(topFrame, 'snapshot', { maxChars: 150, maxItems: 60, generation: 0, base: 1 })
check('small maxChars truncates page text with a hint', /page text truncated/.test(String(tight.text)), String(tight.text).match(/truncated[^\n]*/)?.[0] ?? String(tight.text).slice(-120))

// ------------------------------------------------------------ stale numbering

const stale = await page(topFrame, 'click', { index: 9876, generation: 0, base: 1 })
check('unknown index refused with a re-snapshot hint', stale.ok === false && stale.error?.code === 'content-unavailable' && /re-number/.test(stale.error?.message ?? ''), JSON.stringify(stale.error))

await dom(topFrame, 'document.getElementById("deep").remove()')
const regenerated = await page(topFrame, 'snapshot', { maxChars: 4000, maxItems: 60, generation: 1, base: 1 })
check('new generation restarts numbering at the base', /\[1\] /.test(String(regenerated.text)), String(regenerated.text).slice(0, 200))
check('removed element gone from the new listing', !/Deep button far down/.test(String(regenerated.text)), String(regenerated.text).match(/Deep button[^\n]*/)?.[0])
const staleAfterGen = await page(topFrame, 'click', { index: deepIndex, generation: 1, base: 1 })
check('old-generation index rejected after a generation bump', staleAfterGen.ok === false && staleAfterGen.error?.code === 'content-unavailable', JSON.stringify(staleAfterGen.error))

// --------------------------------------------------------------------- delta

const base1 = await page(topFrame, 'snapshot', { maxChars: 12000, maxItems: 60, generation: 1, base: 1 })
await dom(topFrame, 'document.getElementById("count").textContent = "77"')
const deltaText = await page(topFrame, 'snapshot', { delta: true, maxChars: 12000, maxItems: 60, generation: 1, base: 1 })
console.log('---- delta snapshot (text change) ----\n' + String(deltaText.text) + '\n---- end ----')
check('text change falls back to a full snapshot with a note', /Counter now 77/.test(String(deltaText.text)) && /page text changed since the previous snapshot/.test(String(deltaText.text)), String(deltaText.text).slice(0, 220))
await dom(topFrame, 'document.querySelector("nav").insertAdjacentHTML("beforeend", \'<a href="/late">Late lesson</a>\')')
const deltaEl = await page(topFrame, 'snapshot', { delta: true, maxChars: 12000, maxItems: 60, generation: 1, base: 1 })
console.log('---- delta snapshot (element change) ----\n' + String(deltaEl.text) + '\n---- end ----')
check('element-only change shown as a compact delta', /\+\s*\[\d+\] link "Late lesson"/.test(String(deltaEl.text)) && String(deltaEl.text).length < String(base1.text).length, String(deltaEl.text).slice(0, 300))
const deltaSame = await page(topFrame, 'snapshot', { delta: true, maxChars: 12000, maxItems: 60, generation: 1, base: 1 })
check('unchanged page reports a one-line delta', /^Unchanged since the previous snapshot/m.test(String(deltaSame.text)) && String(deltaSame.text).length < String(base1.text).length / 4, String(deltaSame.text).slice(0, 200))

// ---------------------------------------------------------------- iframe side

const innerFrame2 = innerFrame === null ? null : await refreshFrame(innerFrame)
check('same-origin iframe still reachable', innerFrame2 !== null && innerFrame2.id !== undefined, JSON.stringify({ innerFrame, innerFrame2 }))
const inner = await page(innerFrame2, 'snapshot', { maxChars: 4000, maxItems: 60, generation: 1, base: 1001 })
const innerText = String(inner.text ?? '')
check('iframe snapshot rebased to 1001', /\[1001\] button "Inner button"/.test(innerText), innerText)
check('iframe main text read', /FRAME-ALPHA-2211/.test(innerText), innerText)
check('iframe form field listed', /input "Inner note" \(text\)/.test(innerText), innerText)
const innerClick = await page(innerFrame2, 'click', { index: 1001, generation: 1, base: 1001 })
check('iframe click by rebased index worked', (await dom(innerFrame2, 'window.__innerClicks')) === 1, JSON.stringify(innerClick).slice(0, 160))
const innerStale = await page(innerFrame2, 'click', { index: bumpIndex, generation: 1, base: 1001 })
check('top-frame index rejected inside the iframe', innerStale.ok === false && innerStale.error?.code === 'content-unavailable', JSON.stringify(innerStale.error))
await page(innerFrame2, 'type', { index: 1002, text: 'typed in frame', replace: true, generation: 1, base: 1001 })
check('iframe input typed', (await dom(innerFrame2, 'document.getElementById("note").value')) === 'typed in frame', await dom(innerFrame2, 'document.getElementById("note").value'))


// ---------------------------------------------------------- trusted payloads
// args.trusted makes an interaction action stop after positioning and return
// a payload for the background's devtools layer, dispatching nothing.

const bumpsBeforeTrusted = await dom(topFrame, 'window.__bumps')
const trustedClick = await page(topFrame, 'click', { selector: '#bump', trusted: true, generation: 1, base: 1 })
const bumpsAfterTrusted = await dom(topFrame, 'window.__bumps')
const bumpCenter = await dom(topFrame, '(() => { const r = document.getElementById("bump").getBoundingClientRect(); return Math.round(r.left + r.width / 2) + "," + Math.round(r.top + r.height / 2) })()')
check('trusted click returns a payload and fires no page handler',
  trustedClick.ok === true && trustedClick.trusted?.kind === 'click' && bumpsAfterTrusted === bumpsBeforeTrusted,
  JSON.stringify(trustedClick).slice(0, 200))
check('trusted click payload points at the element center',
  trustedClick.trusted !== undefined && `${trustedClick.trusted.x},${trustedClick.trusted.y}` === String(bumpCenter),
  `payload=${trustedClick.trusted?.x},${trustedClick.trusted?.y} expected=${bumpCenter}`)
check('trusted click payload carries button, clicks, role and label',
  trustedClick.trusted?.button === 'left' && trustedClick.trusted?.clicks === 1 && trustedClick.trusted?.role === 'button' && trustedClick.trusted?.label === 'Bump counter',
  JSON.stringify(trustedClick.trusted))

await dom(topFrame, 'document.getElementById("name").value = "old text"')
const trustedType = await page(topFrame, 'type', { selector: '#name', text: 'new text', trusted: true, generation: 1, base: 1 })
const nameSelection = await dom(topFrame, 'document.getElementById("name").selectionStart + "," + document.getElementById("name").selectionEnd')
const nameValueAfterTrusted = await dom(topFrame, 'document.getElementById("name").value')
check('trusted type returns a payload without touching the value',
  trustedType.ok === true && trustedType.trusted?.kind === 'type' && trustedType.trusted?.text === 'new text' && nameValueAfterTrusted === 'old text',
  JSON.stringify(trustedType).slice(0, 200))
check('trusted type selected the existing value for insertText to replace', nameSelection === '0,8', `selection=${nameSelection}`)

const trustedEdit = await page(topFrame, 'type', { selector: '#editor', text: 'replaced', trusted: true, generation: 1, base: 1 })
const editorSelection = await dom(topFrame, 'String(getSelection())')
check('trusted type selects all contenteditable content', editorSelection === 'editable area', `selection="${editorSelection}"`)

const trustedEnter = await page(topFrame, 'press', { key: 'enter', trusted: true, generation: 1, base: 1 })
check('trusted press maps Enter to key, code and vk',
  trustedEnter.ok === true && trustedEnter.trusted?.kind === 'press' && trustedEnter.trusted?.key === 'Enter' && trustedEnter.trusted?.code === 'Enter' && trustedEnter.trusted?.vk === 13,
  JSON.stringify(trustedEnter).slice(0, 200))
const trustedA = await page(topFrame, 'press', { key: 'a', modifiers: ['shift'], repeat: 3, trusted: true, generation: 1, base: 1 })
check('trusted press maps a with modifiers and repeat',
  trustedA.trusted?.key === 'a' && trustedA.trusted?.code === 'KeyA' && trustedA.trusted?.vk === 65 && trustedA.trusted?.modifiers?.[0] === 'shift' && trustedA.trusted?.repeat === 3,
  JSON.stringify(trustedA.trusted))

const scrollYBeforeTrusted = await dom(topFrame, 'Math.round(window.scrollY)')
const trustedDown = await page(topFrame, 'scroll', { direction: 'down', trusted: true, generation: 1, base: 1 })
const trustedUpTop = await page(topFrame, 'scroll', { direction: 'top', trusted: true, generation: 1, base: 1 })
const viewportCenter = await dom(topFrame, 'Math.round(innerWidth / 2) + "," + Math.round(innerHeight / 2)')
const scrollYAfterTrusted = await dom(topFrame, 'Math.round(window.scrollY)')
check('trusted scroll returns viewport-center coordinates with a positive down delta',
  trustedDown.ok === true && trustedDown.trusted?.kind === 'scroll' && `${trustedDown.trusted?.x},${trustedDown.trusted?.y}` === String(viewportCenter) && trustedDown.trusted?.deltaX === 0 && trustedDown.trusted?.deltaY > 0,
  JSON.stringify(trustedDown).slice(0, 200))
check('trusted scroll top asks for a full-page jump up',
  trustedUpTop.trusted?.deltaY === -10000000 && trustedUpTop.trusted?.direction === 'top',
  JSON.stringify(trustedUpTop.trusted))
check('trusted scroll never scrolls the page itself', scrollYBeforeTrusted === scrollYAfterTrusted, `before=${scrollYBeforeTrusted} after=${scrollYAfterTrusted}`)

const innerClicksBeforeTrusted = await dom(innerFrame2, 'window.__innerClicks')
const innerTrusted = await page(innerFrame2, 'click', { selector: '#inner', trusted: true, generation: 1, base: 1001 })
const innerClicksAfterTrusted = await dom(innerFrame2, 'window.__innerClicks')
const innerExpected = await dom(topFrame, '(() => { const fr = document.getElementById("fr"); const r = fr.getBoundingClientRect(); const b = fr.contentDocument.getElementById("inner").getBoundingClientRect(); return Math.round(r.left + fr.clientLeft + b.left + b.width / 2) + "," + Math.round(r.top + fr.clientTop + b.top + b.height / 2) })()')
check('trusted click inside an iframe adds the accumulated frame offset',
  innerTrusted.ok === true && innerClicksAfterTrusted === innerClicksBeforeTrusted
    && `${innerTrusted.trusted?.x},${innerTrusted.trusted?.y}` === String(innerExpected),
  `payload=${innerTrusted.trusted?.x},${innerTrusted.trusted?.y} expected=${innerExpected}`)

await dom(topFrame, `document.body.insertAdjacentHTML("beforeend", '<iframe id="xfr" src="http://127.0.0.1:${PORT2}/" style="width:200px;height:80px"></iframe>')`)
let xFrame = null
for (let i = 0; i < 40 && xFrame === null; i += 1) {
  await sleep(250)
  const tree = await cdp('Page.getFrameTree')
  const frames = []
  const walk = (node) => {
    frames.push(node.frame)
    for (const child of node.childFrames ?? []) walk(child)
  }
  if (tree.result?.frameTree) walk(tree.result.frameTree)
  xFrame = frames.find((frame) => frame.url?.startsWith(`http://127.0.0.1:${PORT2}/`)) ?? null
}
check('cross-origin iframe loaded', xFrame !== null, 'no frame from the second origin arrived')
if (xFrame !== null) {
  const xTrusted = await page(xFrame, 'click', { selector: '#xbtn', trusted: true, generation: 0, base: 1 })
  check('trusted input refuses a cross-origin frame',
    xTrusted.ok === false && xTrusted.error?.code === 'trusted-input-unavailable' && /cross-origin/.test(xTrusted.error?.message ?? ''),
    JSON.stringify(xTrusted).slice(0, 200))
  check('refused trusted click fired nothing in the cross-origin frame',
    (await dom(xFrame, 'window.__xClicks')) === undefined, String(await dom(xFrame, 'window.__xClicks')))
}
// ------------------------------------------------------------------ wait/ping

const waited = await page(topFrame, 'wait', { ms: 30, generation: 1, base: 1 })
check('wait returns a snapshot', waited.ok === true && /Title: PIBA content page/.test(String(waited.text)), JSON.stringify(waited).slice(0, 120))
const silentWait = await page(topFrame, 'wait', { ms: 30, silent: true, generation: 1, base: 1 })
check('wait with silent returns the snapshot without the Waited prefix',
  silentWait.ok === true && /^Title: PIBA content page/.test(String(silentWait.text)) && !String(silentWait.text).includes('Waited'),
  JSON.stringify(silentWait).slice(0, 120))
const badAction = await page(topFrame, 'frobnicate', {})
check('unknown page action reported', badAction.ok === false && /unsupported page action/.test(badAction.error?.message ?? ''), JSON.stringify(badAction.error))

ws.close()
chrome.kill()
server.close()
xserver.close()
await sleep(500)
if (chromeLog) console.log('chrome stderr:', chromeLog.slice(-500))
console.log(`\n${checks} checks, ${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
