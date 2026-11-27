// Unit harness for the extension's own pages (popup.html+popup.js,
// panel.html+panel.js): runs the real page scripts against a fake DOM built
// from the real HTML ids and a fake chrome.runtime, so a lost element entry or
// a lost payload line fails here instead of as "no extension worker" in the
// user's browser.
//
//   node scripts/ui-unit.mjs
//
// The seam is the whole page: popup.js and panel.js run unmodified, the DOM is
// stubbed from the ids the HTML actually ships, and the checks assert what the
// user sees (the Status row, the devtools note) and what the worker receives
// (toggle payloads). Missing ids stay missing - getElementById returns
// undefined for them, exactly like a real page whose HTML lost the element.

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const extDir = join(here, '..', 'chrome-extension')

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

// ---------------------------------------------------------------- fake DOM

function makeElement() {
  const listeners = {}
  return {
    textContent: '',
    innerHTML: '',
    className: '',
    hidden: false,
    checked: false,
    disabled: false,
    value: '',
    scrollTop: 0,
    scrollHeight: 0,
    style: {},
    dataset: {},
    children: [],
    listeners,
    classList: {
      add(...names) { this.names = [...(this.names ?? []), ...names] },
      remove(...names) { this.names = (this.names ?? []).filter((n) => !names.includes(n)) },
      toggle(name, on) {
        this.names = this.names ?? []
        if (on === undefined) on = !this.names.includes(name)
        if (on && !this.names.includes(name)) this.names.push(name)
        if (!on) this.names = this.names.filter((n) => n !== name)
      },
    },
    addEventListener(type, fn) {
      (listeners[type] ??= []).push(fn)
    },
    appendChild(child) {
      this.children.push(child)
      return child
    },
  }
}

/**
 * Build the page a real browser would give the script: one element per id the
 * HTML actually contains, plus the data-action buttons the HTML ships.
 * @param {string} html - the page HTML.
 * @returns {{document: object, elements: Map<string, object>, buttons: Array<{action: string, el: object}>}} the page.
 */
function makePage(html) {
  const ids = [...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1])
  const elements = new Map()
  const document = {
    getElementById: (id) => elements.get(id),
    createElement: () => makeElement(),
    querySelector: (selector) => {
      const m = /^button\[data-action="([^"]+)"\]$/.exec(selector)
      if (m === null) return null
      return pageButtons.find((b) => b.action === m[1])?.el ?? null
    },
    querySelectorAll: (selector) => {
      if (selector !== 'button[data-action]') return []
      return pageButtons.map((b) => b.el)
    },
  }
  for (const id of ids) elements.set(id, makeElement())
  const pageButtons = [...html.matchAll(/<button[^>]*data-action="([^"]+)"[^>]*>/g)]
    .map((m) => {
      const el = makeElement()
      el.dataset.action = m[1]
      return { action: m[1], el }
    })
  return { document, elements, buttons: pageButtons }
}

// ---------------------------------------------------------------- fake worker

const STATUS = {
  ok: true,
  connected: true,
  piCount: 1,
  piSessions: ['pid 4242'],
  broker: { bridgePort: 47860 },
  followed: 12,
  followedBy: null,
  opened: [12],
  lastError: null,
  controlEnabled: true,
  devtoolsEnabled: false,
  trustedInputEnabled: false,
  devtools: { supported: true, attached: false },
  tools: [],
  captureEnabled: false,
  captureTab: null,
  approvals: [],
  ports: [47860, 47867],
}

/**
 * Answer popup actions the way the real worker does (background.js
 * handlePopup): the same keys, so a page that reads a lost key fails here.
 * @param {object} message - what the page sent.
 * @returns {object} the worker's response.
 */
function answerFor(message) {
  if (message?.piba !== 'popup') return { ok: true }
  switch (message.action) {
    case 'status': return { ...STATUS }
    case 'log': return { ok: true, lines: [] }
    case 'tabs': return { ok: true, tabs: [{ id: 12, url: 'https://example.com/', title: 'Example', active: true, followed: true, opened: false, windowId: 2 }] }
    case 'toggle': return { ok: true, controlEnabled: message.value === true }
    case 'toggle-devtools': return { ok: true, devtoolsEnabled: message.value === true, trustedInputEnabled: false, devtools: { supported: true, attached: false } }
    case 'toggle-trusted-input': return { ok: true, trustedInputEnabled: message.value === true, devtoolsEnabled: message.value === true, devtools: { supported: true, attached: false } }
    case 'approvals': return { ok: true, approvals: [] }
    case 'follow': return { ok: true, followed: 12 }
    default: return { ok: true }
  }
}

/**
 * Run one real page script in a sandbox with the fake page and chrome.
 * @param {string} js - the page script source.
 * @param {ReturnType<typeof makePage>} page - the fake page.
 * @param {object} chromeFake - the fake chrome API.
 * @returns {{sent: Array<object>, timers: Array<Function>}} what the page sent and its pending timers.
 */
function runPage(js, page, chromeFake) {
  const sent = []
  const timers = []
  chromeFake.runtime.sendMessage = async (message) => {
    sent.push(message)
    return answerFor(message)
  }
  const sandbox = {
    document: page.document,
    chrome: chromeFake,
    location: { href: 'chrome-extension://fake/page.html' },
    navigator: { clipboard: { writeText: async () => {} } },
    setInterval: (fn) => { timers.push(fn); return 0 },
    clearInterval: () => {},
    setTimeout: (fn) => { timers.push(fn); return 0 },
    clearTimeout: () => {},
    console,
  }
  vm.createContext(sandbox)
  vm.runInContext(js, sandbox, { filename: 'page.js' })
  return { sent, timers }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 20))

async function fire(element, type) {
  for (const fn of element.listeners[type] ?? []) {
    try { await fn() } catch (error) { element.lastError = String(error && error.message ? error.message : error) }
  }
}

// ---------------------------------------------------------------- popup

{
  const page = makePage(readFileSync(join(extDir, 'popup.html'), 'utf8'))
  const { sent } = runPage(readFileSync(join(extDir, 'popup.js'), 'utf8'), page, {
    runtime: { id: 'fake' },
  })
  await flush()
  check('popup status renders linked', page.elements.get('state').textContent === 'linked to pi',
    `status row shows "${page.elements.get('state').textContent}", error box shows "${page.elements.get('error').textContent}"`)
  check('popup error box stays hidden', page.elements.get('error').hidden === true,
    `error text: "${page.elements.get('error').textContent}"`)
  check('popup devtools note rendered', page.elements.get('devtools-note').textContent !== '',
    'renderDevTools never wrote the note')

  const trusted = page.elements.get('trusted-input')
  trusted.checked = true
  await fire(trusted, 'change')
  const trustedSent = sent.find((m) => m.action === 'toggle-trusted-input')
  check('popup trusted toggle sends its value', trustedSent !== undefined && trustedSent.value === true,
    trustedSent === undefined ? 'no toggle-trusted-input message sent' : `value ${String(trustedSent.value)}`)

  const devtools = page.elements.get('devtools')
  devtools.checked = true
  await fire(devtools, 'change')
  const dtSent = sent.find((m) => m.action === 'toggle-devtools')
  check('popup devtools toggle sends its value', dtSent !== undefined && dtSent.value === true,
    dtSent === undefined ? 'no toggle-devtools message sent' : `value ${String(dtSent.value)}`)
}

// ---------------------------------------------------------------- panel

{
  const page = makePage(readFileSync(join(extDir, 'panel.html'), 'utf8'))
  const { sent } = runPage(readFileSync(join(extDir, 'panel.js'), 'utf8'), page, {
    runtime: { id: 'fake' },
    tabs: { query: async () => [{ id: 12 }] },
  })
  await flush()
  check('panel status renders connected', page.elements.get('status').textContent.includes('connected'),
    `status row shows "${page.elements.get('status').textContent}"`)

  const clickByAction = async (action) => {
    const button = page.buttons.find((b) => b.action === action)
    if (button === undefined) throw new Error(`no button for ${action}`)
    const before = sent.length
    await fire(button.el, 'click')
    await flush()
    return sent.slice(before).find((m) => m.action === action)
  }

  const dt = await clickByAction('toggle-devtools')
  check('panel devtools toggle sends on when off', dt !== undefined && dt.value === true,
    dt === undefined ? 'no toggle-devtools message sent' : `value ${String(dt.value)}`)

  const ti = await clickByAction('toggle-trusted-input')
  check('panel trusted toggle sends on when off', ti !== undefined && ti.value === true,
    ti === undefined ? 'no toggle-trusted-input message sent' : `value ${String(ti.value)}`)

  const control = await clickByAction('toggle')
  check('panel control toggle sends off when on', control !== undefined && control.value === false,
    control === undefined ? 'no toggle message sent' : `value ${String(control.value)}`)
}

// ---------------------------------------------------------------- el wiring

/**
 * The el map must cover every el.<key> the script touches: a key lost from the
 * map reads as undefined at click time, which is how a whole page silently
 * degrades. Covers the replacement-instead-of-addition edit class.
 * @param {string} label - page name.
 * @param {string} js - the page script.
 * @param {RegExp} entryPattern - matches one el map entry and captures the key.
 */
function checkElMap(label, js, entryPattern) {
  const declared = [...js.matchAll(entryPattern)].map((m) => m[1])
  const used = [...new Set([...js.matchAll(/\bel\.(\w+)\b/g)].map((m) => m[1]))]
  const missing = used.filter((key) => !declared.includes(key))
  check(`${label} el map covers every el.* usage`, missing.length === 0,
    `missing from the el map: ${missing.join(', ')}`)
}

checkElMap('popup', readFileSync(join(extDir, 'popup.js'), 'utf8'), /^\s{2}(\w+): document\.getElementById\('/gm)
checkElMap('panel', readFileSync(join(extDir, 'panel.js'), 'utf8'), /^\s{2}(\w+): \$\('/gm)

// ---------------------------------------------------------------- result

console.log(failures === 0 ? `ui-unit PASS (${checks} checks)` : `ui-unit FAIL (${failures} failed, ${checks} checks)`)
process.exit(failures === 0 ? 0 : 1)
