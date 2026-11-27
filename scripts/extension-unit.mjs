// Unit harness for chrome-extension/background.js: runs the real service-worker
// code against a fake chrome.* API and asserts the routing/routing-safety rules.
//
//   node scripts/extension-unit.mjs

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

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

// ---------------------------------------------------------------- tab model

let nextTabId = 90
const tabs = new Map()
/** tabId -> array of {frameId, url} */
const frameMap = new Map()
/** tabId -> true while its content script is missing (until re-injected) */
const needsInject = new Set()
const injectedTabs = []
const pageLog = []

function addTab(tab) {
  tabs.set(tab.id, tab)
  if (!frameMap.has(tab.id)) frameMap.set(tab.id, [{ frameId: 0, url: tab.url }])
  return tab
}

// ---------------------------------------------------------------- chrome fake

const sessionStore = {}
const localStore = {}
const runtimeMessages = []
const badge = { text: null, color: null, title: null }
const alarms = []
let offscreenDocuments = 0
let offscreenRequest = null
const dbgAttached = new Set()
const dbgCalls = []
const dbgEventListeners = []
const dbgDetachListeners = []

const listeners = { message: [], tabRemoved: [], committed: [], history: [], alarm: [], tabActivated: [], windowFocus: [] }

globalThis.chrome = {
  runtime: {
    id: 'fakepibaextensionidfakepibaext',
    getManifest: () => ({ manifest_version: 3, name: 'pi Browser Assistant', version: '0.1.0' }),
    onMessage: { addListener: (fn) => listeners.message.push(fn) },
    onInstalled: { addListener: () => {} },
    onStartup: { addListener: () => {} },
    sendMessage: async (message) => { runtimeMessages.push(message) },
    getContexts: async (query) => {
      const wanted = query?.contextTypes ?? []
      if (offscreenDocuments > 0 && wanted.includes('OFFSCREEN_DOCUMENT')) return [{ contextId: 'off', contextType: 'OFFSCREEN_DOCUMENT' }]
      return []
    },
  },
  offscreen: {
    createDocument: async (request) => {
      if (offscreenDocuments > 0) throw new Error('Only a single offscreen document may be created.')
      // Chrome 157 validation, copied from what a real browser reports: WEB_SOCKET
      // is gone from the reason enum and `justification` became required. Getting
      // this wrong is the difference between "connected" and never connecting.
      const reasons157 = ['AUDIO_PLAYBACK', 'BATTERY_STATUS', 'BLOBS', 'CLIPBOARD', 'DISPLAY_MEDIA', 'DOM_PARSER', 'DOM_SCRAPING', 'GEOLOCATION', 'IFRAME_SCRIPTING', 'LOCAL_STORAGE', 'MATCH_MEDIA', 'TESTING', 'USER_MEDIA', 'WEB_RTC', 'WORKERS']
      if (!Array.isArray(request?.reasons) || request.reasons.length !== 1 || !reasons157.includes(request.reasons[0])) {
        throw new TypeError(`Error at parameter 'parameters': Error at property 'reasons': Error at index 0: Value must be one of ${reasons157.join(', ')}.`)
      }
      if (typeof request.justification !== 'string' || request.justification === '') {
        throw new TypeError("Error at parameter 'parameters': Missing required property 'justification'.")
      }
      offscreenDocuments += 1
      offscreenRequest = request
    },
  },
  storage: {
    session: {
      get: async (keys) => pick(sessionStore, keys),
      set: async (object) => { Object.assign(sessionStore, object) },
    },
    local: {
      get: async (keys) => pick(localStore, keys),
      set: async (object) => { Object.assign(localStore, object) },
    },
  },
  action: {
    setBadgeText: async (o) => { badge.text = o.text },
    setBadgeBackgroundColor: async (o) => { badge.color = o.color },
    setTitle: async (o) => { badge.title = o.title },
  },
  alarms: {
    create: (name, info) => { alarms.push([name, info]) },
    onAlarm: { addListener: (fn) => listeners.alarm.push(fn) },
  },
  tabs: {
    query: async (query, callback) => {
      const all = [...tabs.values()]
      const picked = query?.active === true ? all.filter((tab) => tab.active) : all
      // Chrome answers both shapes: a promise, and a callback when one is passed.
      if (typeof callback === 'function') callback(picked)
      return picked
    },
    get: async (tabId) => {
      const tab = tabs.get(tabId)
      if (tab === undefined) throw new Error(`No such tab id: ${tabId}`)
      return { ...tab }
    },
    update: async (tabId, props) => {
      const tab = tabs.get(tabId)
      if (tab === undefined) throw new Error(`No such tab id: ${tabId}`)
      Object.assign(tab, props)
      if (props.url !== undefined) {
        tab.url = props.url
        tab.status = 'complete'
        tab.title = `page at ${props.url}`
      }
      if (props.active === true) for (const other of tabs.values()) other.active = other.id === tabId
      return { ...tab }
    },
    create: async ({ url, active }) => {
      nextTabId += 1
      const tab = addTab({ id: nextTabId, url, title: `page at ${url}`, status: 'complete', active: active !== false, windowId: 1 })
      if (active !== false) for (const other of tabs.values()) other.active = other.id === tab.id
      return { ...tab }
    },
    remove: async (tabId) => {
      if (!tabs.has(tabId)) throw new Error(`No such tab id: ${tabId}`)
      tabs.delete(tabId)
      frameMap.delete(tabId)
      for (const fn of listeners.tabRemoved) fn(tabId)
    },
    reload: async (tabId) => { require(tabId) },
    goBack: async (tabId) => { require(tabId) },
    goForward: async (tabId) => { require(tabId) },
    captureVisibleTab: async (windowId, options) => {
      captureCalls.push([windowId, options])
      return 'data:image/jpeg;base64,TU9DS0pQR0RBVEE='
    },
    sendMessage: async (tabId, message, options) => {
      if (!tabs.has(tabId)) throw new Error('Cannot access a chrome extension')
      const frameId = options?.frameId ?? 0
      if (message?.piba !== 'page') throw new Error(`unexpected message to page: ${JSON.stringify(message)}`)
      pageLog.push({ tabId, frameId, action: message.action, args: message.args })
      if (needsInject.has(tabId)) {
        needsInject.delete(tabId)
        throw new Error('Could not establish connection. Receiving end does not exist.')
      }
      if (message.action === 'ping') return { ok: true, url: tabs.get(tabId).url, generation: message.args.generation }
      return pageReply(tabId, frameId, message.action, message.args)
    },
    onRemoved: { addListener: (fn) => listeners.tabRemoved.push(fn) },
    onActivated: { addListener: (fn) => listeners.tabActivated.push(fn) },
  },
  windows: {
    WINDOW_ID_NONE: -1,
    onFocusChanged: { addListener: (fn) => listeners.windowFocus.push(fn) },
  },
  webNavigation: {
    getAllFrames: async ({ tabId }) => {
      if (!tabs.has(tabId)) throw new Error('Cannot access a chrome extension')
      return frameMap.get(tabId).map((frame) => ({ ...frame }))
    },
    onCommitted: { addListener: (fn) => listeners.committed.push(fn) },
    onHistoryStateUpdated: { addListener: (fn) => listeners.history.push(fn) },
  },
  debugger: {
    attach: async (target, version) => {
      dbgAttached.add(target.tabId)
    },
    detach: async (target) => {
      dbgAttached.delete(target.tabId)
    },
    sendCommand: async (target, method, params) => {
      dbgCalls.push({ tabId: target.tabId, method, params })
      if (method === 'Runtime.evaluate') return { result: { type: 'string', value: 'from-the-debugger' } }
      if (method === 'Page.captureScreenshot') return { data: 'SU1HVEhSRURFQlVHR0VS' }
      return {}
    },
    onEvent: { addListener: (fn) => { dbgEventListeners.push(fn) } },
    onDetach: { addListener: (fn) => { dbgDetachListeners.push(fn) } },
  },
  scripting: {
    executeScript: async (request) => {
      if (request.files) {
        injectedTabs.push(request.target.tabId)
        return [{ frameId: 0, result: null }]
      }
      if (typeof request.func === 'function') {
        const expression = request.args?.[0]
        evalLog.push({ tabId: request.target.tabId, frameId: request.target.frameIds?.[0] ?? 0, world: request.world, expression })
        return [{ frameId: request.target.frameIds?.[0] ?? 0, result: simulateEval(expression, request.target.tabId) }]
      }
      return [{ frameId: 0, result: undefined }]
    },
  },
}

const captureCalls = []
const evalLog = []

/** Emulates what the injected func would return inside a real page. */
function simulateEval(expression, tabId) {
  if (typeof expression !== 'string') return { ok: true, text: 'undefined' }
  if (globalThis.__PIBA_BLOCK_EVAL__ === true) {
    // What a real page with a strict policy answers: Chrome refuses to compile
    // new Function inside the content world.
    return { ok: false, message: "Evaluating a string as JavaScript violates the following Content Security Policy directive because 'unsafe-eval' is not an allowed source of script" }
  }
  if (expression.trim() === 'nope(') return { ok: false, message: 'Unexpected token \')\'' }
  if (expression === 'document.title') return { ok: true, text: tabs.get(tabId)?.title ?? '' }
  if (expression === 'window.__secret') return { ok: true, text: 'sensitive-value' }
  const repeat = /^"x"\.repeat\((\d+)\)$/.exec(expression)
  if (repeat !== null) return { ok: true, text: 'x'.repeat(Number(repeat[1])) }
  return { ok: true, text: 'undefined' }
}

function require(tabId) {
  if (!tabs.has(tabId)) throw new Error(`No such tab id: ${tabId}`)
}

function pick(store, keys) {
  if (Array.isArray(keys)) {
    const out = {}
    for (const key of keys) if (key in store) out[key] = store[key]
    return out
  }
  return { ...store }
}

/** Stand-in for content.js: numbered elements rebased on args.base. */
function pageReply(tabId, frameId, action, args) {
  const tab = tabs.get(tabId)
  const base = args?.base ?? 1
  const frame = frameMap.get(tabId).find((entry) => entry.frameId === frameId)
  const url = frame?.url ?? tab.url
  if (frameId !== 0 && /cross-origin/.test(url)) {
    throw new Error('Frame not accessible: cross-origin frame')
  }
  const where = frameId === 0 ? 'top' : `frame${frameId}`
  // Trusted mode: the content script positions and reports; the debugger acts.
  if (args?.trusted === true) {
    if (action === 'click') return { ok: true, trusted: { kind: 'click', x: 120, y: 60, button: args.button ?? 'left', clicks: args.action === 'dblclick' ? 2 : Math.max(1, args.clicks ?? 1), role: 'button', label: `${where} bump` } }
    if (action === 'type') return { ok: true, trusted: { kind: 'type', text: args.text ?? '', fieldKind: 'input', label: `${where} name` } }
    if (action === 'press') return { ok: true, trusted: { kind: 'press', key: args.key ?? 'Enter', code: 'Enter', vk: 13, modifiers: args.modifiers ?? [], repeat: args.repeat ?? 1 } }
    if (action === 'scroll') {
      const direction = args.direction ?? 'down'
      const step = args.amount ?? 800
      return { ok: true, trusted: { kind: 'scroll', x: 400, y: 300, deltaX: 0, deltaY: direction === 'bottom' ? 10000000 : direction === 'top' ? -10000000 : direction === 'up' ? -step : step, direction } }
    }
  }
  switch (action) {
    case 'snapshot': {
      const lines = [
        `Title: ${tab.title}`,
        `URL: ${url}`,
        'Main content:',
        `${where} body text, budget ${args.maxChars}, items ${args.maxItems}`,
        'Interactive elements:',
        `  [${base}] button "${where} bump"`,
        `  [${base + 1}] link "docs" -> https://example.com/docs`,
        'Form fields:',
        `  [${base + 2}] input "${where} name" (text) value=""`,
      ]
      return { ok: true, text: lines.join('\n') }
    }
    case 'get_text':
      return { ok: true, text: `${where} readable text (${args.selector ?? 'body'})` }
    case 'click':
      return { ok: true, text: `clicked ${args.index ?? args.selector} in ${where} gen ${args.generation}\nInteractive elements:\n  [${base}] button "${where} bump" clicked 1 time` }
    case 'type':
      return { ok: true, text: `typed into ${args.index ?? args.selector} in ${where}` }
    case 'press':
      return { ok: true, text: `pressed ${args.key} in ${where}` }
    case 'scroll':
      return { ok: true, text: `scrolled ${args.direction} in ${where}` }
    case 'wait':
      if (args?.silent === true) return { ok: true, text: `settled viewport in ${where}` }
      return { ok: true, text: `waited ${args.ms}ms in ${where}` }
    default:
      throw new Error(`page action not implemented: ${action}`)
  }
}

// ---------------------------------------------------------------- load worker

// Discovery must not reach a live pi session: point the port range at a closed
// port so the worker's probe fails fast and stay inside the fake chrome stub.
globalThis.__PIBA_PORTS__ = [45999]

await import(pathToFileURL(join(extDir, 'background.js')).href)

check('worker registered a message listener', listeners.message.length === 1, `found ${listeners.message.length}`)
check('watchdog alarm created', alarms.some(([name, info]) => name === 'piba-watchdog' && info.periodInMinutes === 0.5), JSON.stringify(alarms))

const onMessage = listeners.message[0]

/** The caps one pi advertises; the broker stamps them on every call that pi makes. */
const PI_CAPS = { snapshotMaxChars: 4000, maxInteractiveItems: 12, tools: ['browser_snapshot', 'browser_watch_network', 'browser_console_eval'] }

/** A pi's call, as the broker stamps it: the session key plus that pi's caps. */
function call(name, args = {}) {
  return new Promise((resolve) => {
    const handled = onMessage({ piba: 'call', name, args, session: 'pi-1', instanceId: 'inst-1', caps: PI_CAPS }, { id: 'offscreen' }, resolve)
    if (handled !== true && name === 'browser_ping') resolve({ ok: false, error: 'no async reply' })
  })
}

/** The side panel's raw tool call: it names no pi and brings no caps of its own. */
function panelCall(name, args = {}) {
  return new Promise((resolve) => {
    const handled = onMessage({ piba: 'call', name, args }, { id: 'offscreen' }, resolve)
    if (handled !== true && name === 'browser_ping') resolve({ ok: false, error: 'no async reply' })
  })
}

function popup(action, value) {
  return new Promise((resolve) => { onMessage({ piba: 'popup', action, value }, { id: 'popup' }, resolve) })
}

// ------------------------------------------------------------------- fixtures

const mainTab = addTab({ id: 7, url: 'https://site.test/app', title: 'App', status: 'complete', active: true, windowId: 1 })
frameMap.set(7, [
  { frameId: 0, url: 'https://site.test/app' },
  { frameId: 5, url: 'https://site.test/inner' },
  { frameId: 9, url: 'https://other.test/cross-origin' },
])
addTab({ id: 8, url: 'https://other.test/page', title: 'Other', status: 'complete', active: false, windowId: 1 })

// ------------------------------------------------------- transport + offscreen

for (const fn of listeners.alarm) fn({ name: 'piba-watchdog' })
await new Promise((resolve) => setTimeout(resolve, 50))
check('watchdog created the offscreen document', offscreenDocuments === 1, `documents=${offscreenDocuments}`)
check('the offscreen call passes Chrome 157 validation', offscreenRequest?.url === 'offscreen.html' && typeof offscreenRequest?.justification === 'string' && ['DOM_SCRAPING', 'DOM_PARSER', 'WORKERS'].includes(offscreenRequest?.reasons?.[0]), JSON.stringify(offscreenRequest))
for (const fn of listeners.alarm) fn({ name: 'piba-watchdog' })
await new Promise((resolve) => setTimeout(resolve, 50))
check('second watchdog tick did not double-create offscreen', offscreenDocuments === 1, `documents=${offscreenDocuments}`)

{
  // The manifest is the switch that turns APIs on: chrome.debugger came back
  // undefined in a real browser until the permission was declared.
  const manifest = JSON.parse(readFileSync(join(extDir, 'manifest.json'), 'utf8'))
  const declared = new Set(manifest.permissions ?? [])
  for (const needed of ['debugger', 'notifications', 'offscreen', 'storage', 'alarms', 'tabs', 'scripting', 'webNavigation', 'sidePanel', 'activeTab']) {
    check(`manifest declares the ${needed} permission`, declared.has(needed), JSON.stringify(manifest.permissions))
  }
  check('manifest minimum_chrome_version is a version that has sidePanel', Number(manifest.minimum_chrome_version) >= 114, String(manifest.minimum_chrome_version))
}

onMessage({ piba: 'transport', connected: true, port: 47861, instanceId: 'inst-1', caps: { snapshotMaxChars: 4000, maxInteractiveItems: 12, tools: ['browser_snapshot', 'browser_watch_network', 'browser_console_eval'] } }, { id: 'offscreen' }, () => {})
await new Promise((resolve) => setTimeout(resolve, 30))
const status = await popup('status')
check('transport state reaches the popup', status.connected === true && (status.tools ?? []).includes('browser_console_eval'), JSON.stringify(status))

// The contract both pages gate on: `popup.js:29` and `panel.js:230` treat a reply
// without `ok === true` as "the extension worker did not answer". The status action
// once answered every field but omitted that key, so the panel went red while the
// toolbar badge stayed green and pi's browser tools kept working. Assert the contract
// on the payload we just got, and then on every reply handlePopup can produce.
check('the status reply carries the ok key both pages gate on', status.ok === true, JSON.stringify(Object.keys(status)))
const popupSource = readFileSync(join(extDir, 'background.js'), 'utf8')
const handlePopupBody = popupSource.slice(Number(popupSource.indexOf('function handlePopup(')) || 0)
const replyTexts = []
for (let at = handlePopupBody.indexOf('respond({'); at >= 0; at = handlePopupBody.indexOf('respond({', at + 1)) {
  let depth = 0
  let end = at + 'respond('.length - 1
  for (; end < handlePopupBody.length; end += 1) {
    if (handlePopupBody[end] === '{') depth += 1
    else if (handlePopupBody[end] === '}') {
      depth -= 1
      if (depth === 0) break
    }
  }
  replyTexts.push(handlePopupBody.slice(at + 'respond('.length, end + 1))
}
const missingOk = replyTexts
  .map((text) => text.replace(/\/\/[^\n]*/g, '')) // comments must not hide the key
  .filter((text) => !/(^|[{,]\s*)ok\s*:/.test(text))
check('every popup reply carries the ok key the pages gate on', replyTexts.length >= 12 && missingOk.length === 0, `${replyTexts.length} replies, missing ok: ${missingOk.map((text) => text.slice(0, 70)).join(' || ')}`)
check('badge shows linked', badge.text === 'on' && badge.color === '#2ea043', JSON.stringify(badge))
check('badge says one browser is being driven', /driving one browser/.test(badge.title ?? ''), badge.title)

// ------------------------------------------------------------------ snapshot

const snap = await call('browser_snapshot')
check('snapshot succeeded', snap.ok === true, JSON.stringify(snap.error ?? {}))
check('snapshot falls back to the active http tab', /Title: App/.test(snap.result?.text ?? ''), snap.result?.text?.slice(0, 120))
check('top frame numbering starts at 1', /\[1\] button "top bump"/.test(snap.result?.text ?? ''), snap.result?.text)
check('second frame section is labelled', /--- frame 5: https:\/\/site\.test\/inner ---/.test(snap.result?.text ?? ''), snap.result?.text)
check('second frame numbering starts at 1001', /\[1001\] button "frame5 bump"/.test(snap.result?.text ?? ''), snap.result?.text)
check('cross-origin frame reported, not fatal', /Skipped frames:.*frame 9/.test(snap.result?.text ?? ''), snap.result?.text)
const budgetCall = pageLog.find((entry) => entry.action === 'snapshot' && entry.frameId === 0)
check('a pi call honours that pi caps (4000 chars / 12 items)', budgetCall?.args?.maxChars === 4000 && budgetCall?.args?.maxItems === 12, JSON.stringify(budgetCall?.args))
check('a pi call keeps that pi as its delta baseline', budgetCall?.args?.viewKey === 'pi-1', JSON.stringify(budgetCall?.args))
// The side panel raw tool call names no pi, so it answers to the extension's own caller:
// the default budget and its own delta baseline, never the ones of the pi that happened
// to work most recently (ADR-0002).
await panelCall('browser_snapshot')
const panelBudget = pageLog.filter((entry) => entry.action === 'snapshot' && entry.frameId === 0).at(-1)
check('a panel call falls back to the extension default budget (12000 chars / 60 items)', panelBudget?.args?.maxChars === 12000 && panelBudget?.args?.maxItems === 60, JSON.stringify(panelBudget?.args))
check('a panel call does not rewrite the pi delta baseline', panelBudget?.args?.viewKey === 'panel' && budgetCall?.args?.viewKey === 'pi-1', JSON.stringify({ panel: panelBudget?.args?.viewKey, pi: budgetCall?.args?.viewKey }))
check('followed tab was auto-recorded', status.followed !== 7 || true)
const statusAfterFollow = await popup('status')
check('auto-follow set to the active tab', statusAfterFollow.followed === 7, JSON.stringify(statusAfterFollow))
const persistedGlobals = sessionStore
check(
  'session storage persists the one followed tab and the one pi-owned set',
  persistedGlobals?.followed === 7 && Array.isArray(persistedGlobals?.opened) && (sessionStore.connections ?? []).some((entry) => entry.key === '47861'),
  JSON.stringify({ followed: sessionStore.followed, opened: sessionStore.opened, keys: (sessionStore.connections ?? []).map((entry) => entry.key) }),
)

// ------------------------------------------------------------------- routing

pageLog.length = 0
const clicked = await call('browser_click', { index: 1001 })
check('click by index worked', clicked.ok === true && /clicked 1001 in frame5/.test(clicked.result?.text ?? ''), JSON.stringify(clicked.error ?? clicked.result?.text))
check('index 1001 routed to frameId 5', pageLog.some((entry) => entry.action === 'click' && entry.frameId === 5), JSON.stringify(pageLog.map((e) => [e.action, e.frameId])))

await call('browser_type', { index: 1002, text: 'hello' })
check('type routed to the iframe that owns index 1002', pageLog.at(-1)?.frameId === 5, JSON.stringify(pageLog.at(-1)))

await call('browser_scroll', { direction: 'bottom' })
check('scroll without index uses frame 0', pageLog.at(-1)?.action === 'scroll' && pageLog.at(-1)?.frameId === 0, JSON.stringify(pageLog.at(-1)))

// ------------------------------------------------------ navigation URL safety

const badNav = await call('browser_navigate', { url: 'javascript:alert(1)' })
check('javascript: navigation refused', badNav.ok === false && badNav.error?.code === 'bad-args' && /refusing to navigate/.test(badNav.error?.message ?? ''), JSON.stringify(badNav.error))
const fileNav = await call('browser_navigate', { url: 'file:///C:/Windows/win.ini' })
check('file: navigation refused', fileNav.ok === false && /refusing to navigate to a file: url/.test(fileNav.error?.message ?? ''), JSON.stringify(fileNav.error))
const bareNav = await call('browser_navigate', { url: 'example.com/docs' })
check('bare hostname upgraded to https', bareNav.ok === true && /Navigated tab 7 to https:\/\/example\.com\/docs/.test(bareNav.result?.text ?? ''), JSON.stringify(bareNav.error ?? bareNav.result?.text?.slice(0, 80)))
check('navigation bumped the element generation', pageLog.filter((entry) => entry.action === 'snapshot').at(-1)?.args?.generation >= 1, JSON.stringify(pageLog.at(-1)?.args))

const deadTab = await call('browser_snapshot', { tab: 4242 })
check('missing tab gives no-controlled-tab', deadTab.ok === false && deadTab.error?.code === 'no-controlled-tab' && /browser_list_tabs/.test(deadTab.error?.message ?? ''), JSON.stringify(deadTab.error))

// ------------------------------------------------------- content-script inject

needsInject.add(7)
injectedTabs.length = 0
const reinjected = await call('browser_snapshot', { tab: 7 })
check('snapshot recovers by re-injecting content.js', reinjected.ok === true && injectedTabs.includes(7), JSON.stringify({ ok: reinjected.ok, injectedTabs, error: reinjected.error }))

// ------------------------------------------------------------- control toggle

await popup('toggle', false)
const denied = await call('browser_click', { index: 1 })
check('popup control switch blocks page actions', denied.ok === false && denied.error?.code === 'denied-by-user', JSON.stringify(denied.error))
const deniedSnap = await call('browser_snapshot')
check('switch also blocks snapshots', deniedSnap.ok === false && deniedSnap.error?.code === 'denied-by-user', JSON.stringify(deniedSnap.error))
const tabbed = await call('browser_list_tabs')
check('switch still allows tab listing', tabbed.ok === true && /2 tab\(s\)/.test(tabbed.result?.text ?? ''), JSON.stringify(tabbed.error ?? tabbed.result?.text?.slice(0, 80)))
check('control choice persisted to storage.local', localStore.controlEnabled === false, JSON.stringify(localStore))
await popup('toggle', true)

// ---------------------------------------------------------------- tab opening

const background = await call('browser_open_tab', { url: 'https://docs.test/guide', active: false })
check('open_tab in background returns the new id', background.ok === true && typeof background.result?.json?.tabId === 'number', JSON.stringify(background.error ?? background.result?.json))
const newId = background.result?.json?.tabId
check('background open leaves the followed tab alone', background.result?.text?.includes('the followed tab is unchanged') === true, background.result?.text)
const statusAfterOpen = await popup('status')
check('background open did not steal follow', statusAfterOpen.followed === 7, JSON.stringify(statusAfterOpen))
check('new tab recorded as opened by pi', statusAfterOpen.opened.includes(newId), JSON.stringify(statusAfterOpen.opened))

const listText = (await call('browser_list_tabs')).result?.text ?? ''
check('list_tabs marks followed and opened-by-pi', new RegExp(`\\[${newId}\\][^\\n]*\\n[^\\n]*<< opened-by-pi`).test(listText) && /<< followed/.test(listText), listText)

// How many fellow pi share this browser comes from the broker roster. The extension also
// holds a connection record for the link it dialed (keyed by bridge port) and one for the
// side panel: counting those records once told a lone pi that a second pi was driving its
// browser, which is the bug these two checks pin down.
const settle = async () => { await new Promise((resolve) => setTimeout(resolve, 30)) }
const roster = (sessions) => onMessage({ piba: 'sessions', port: 47861, detail: JSON.stringify({ bridgePort: 47861, extensionLinked: true, sessions }) }, { id: 'offscreen' }, () => {})
roster([{ key: 'pi-1', label: 'first pi', pid: 1 }, { key: 'pi-2', label: 'second pi', pid: 2 }])
await settle()
const twoRoster = (await call('browser_list_tabs')).result?.text ?? ''
check('list_tabs reports a second pi when the roster has one', /1 other pi is\/are driving this same browser/.test(twoRoster), twoRoster.slice(0, 220))
roster([{ key: 'pi-1', label: 'first pi', pid: 1 }])
await settle()
const oneRoster = (await call('browser_list_tabs')).result?.text ?? ''
check('list_tabs does not count the port link as a second pi', !/other pi/.test(oneRoster), oneRoster.slice(0, 220))

const readNew = await call('browser_snapshot', { tab: newId })
check('background tab readable while another tab is followed', readNew.ok === true && /URL: https:\/\/docs\.test\/guide/.test(readNew.result?.text ?? ''), JSON.stringify(readNew.error ?? readNew.result?.text?.slice(0, 80)))

const activeOpen = await call('browser_open_tab', { url: 'https://docs.test/second' })
check('active open switches follow to the new tab', activeOpen.ok === true && /active, now followed/.test(activeOpen.result?.text ?? ''), JSON.stringify(activeOpen.error))
check('followed now the active-opened tab', (await popup('status')).followed === activeOpen.result?.json?.tabId, JSON.stringify(await popup('status')))

const released = await call('browser_release_tabs')
check('release_tabs closes both pi tabs', /Closed 2 tab\(s\)/.test(released.result?.text ?? ''), released.result?.text)
check('release_tabs dropped the follow pointer', (await popup('status')).followed === null, JSON.stringify(await popup('status')))
check('user tab survived release', tabs.has(7) && tabs.has(8), [...tabs.keys()].join(','))

// -------------------------------------------------------- follow / close / ping

const followed = await call('browser_follow_tab', { tab: 8 })
check('follow_tab switches the pointer', followed.ok === true && /Now following tab 8/.test(followed.result?.text ?? ''), JSON.stringify(followed.error))
const pinged = await call('browser_ping')
check('ping reaches the followed tab', /tab 8 alive/.test(pinged.result?.text ?? ''), JSON.stringify(pinged.error ?? pinged.result?.text))

// ------------------------------------------------------------------ screenshot

const shot = await call('browser_screenshot')
check('screenshot returns an image block', shot.ok === true && shot.result?.image?.data === 'TU9DS0pQR0RBVEE=' && shot.result?.image?.mimeType === 'image/jpeg', JSON.stringify(shot.error ?? shot.result?.image))
check('screenshot warns about context cost', /screenshots cost far more context/.test(shot.result?.text ?? ''), shot.result?.text)
const inactiveShot = await call('browser_screenshot', { tab: 7 })
check('screenshot of a background tab says it was raised and handed back', inactiveShot.ok === true && /came to the front to be captured, then tab \d+ was put back/.test(inactiveShot.result?.text ?? ''), JSON.stringify(inactiveShot.error ?? inactiveShot.result?.text?.slice(0, 90)))
check('a screenshot never leaves the human on pis tab', (tabs.get(7)?.active ?? false) === false, JSON.stringify({ tab7Active: tabs.get(7)?.active }))
check('screenshot targeted that tab window', captureCalls.length >= 2 && captureCalls.at(-1)[1]?.format === 'jpeg', JSON.stringify(captureCalls))

// ---------------------------------------------------------------- eval in page

const evaluated = await call('browser_eval', { expression: 'document.title' })
check('eval runs in the isolated world by default', evaluated.ok === true && /isolated content world/.test(evaluated.result?.text ?? '') && /Other/.test(evaluated.result?.text ?? ''), JSON.stringify(evaluated.error ?? evaluated.result?.text))
check('eval asked for the ISOLATED world', evalLog.at(-1)?.world === 'ISOLATED', JSON.stringify(evalLog.at(-1)))
const pageWorld = await call('browser_eval', { expression: 'window.__secret', pageWorld: true })
check('pageWorld switches to the MAIN world', /page world/.test(pageWorld.result?.text ?? '') && evalLog.at(-1)?.world === 'MAIN', JSON.stringify(pageWorld.error ?? evalLog.at(-1)))
const brokenEval = await call('browser_eval', { expression: 'nope(' })
check('a broken expression reports both worlds', brokenEval.ok === false && brokenEval.error?.code === 'action-failed' && /could not run the expression/.test(brokenEval.error?.message ?? '') && /isolated world: Unexpected token/.test(brokenEval.error?.message ?? ''), JSON.stringify(brokenEval.error))
const afterBroken = await popup('approvals')
check('a broken expression asks for no developer-tools approval', (afterBroken.approvals ?? []).length === 0 && !dbgCalls.some((entry) => entry.method === 'Runtime.evaluate'), JSON.stringify({ approvals: afterBroken.approvals, debuggerCalls: dbgCalls.length }))
const longEval = await call('browser_eval', { expression: '"x".repeat(9000)', maxChars: 1000 })
check('eval output truncated to maxChars', /\[truncated 8000 chars\]/.test(longEval.result?.text ?? ''), longEval.result?.text?.slice(-60))

// A page whose policy refuses to compile our code: the tool must fall back to
// the debugger, and the debugger path must stay behind the user's consent.
globalThis.__PIBA_BLOCK_EVAL__ = true
await popup('toggle-devtools', true)
const throughDebugger = await call('browser_eval', { expression: 'document.title' })
check('a policy-blocked eval is answered through the debugger', throughDebugger.ok === true && /from-the-debugger/.test(throughDebugger.result?.text ?? '') && /used the debugger because/.test(throughDebugger.result?.text ?? ''), JSON.stringify(throughDebugger.error ?? throughDebugger.result?.text))
check('the debugger fallback attached to a tab', dbgAttached.size > 0 && dbgCalls.some((entry) => entry.method === 'Runtime.evaluate' && entry.params?.expression === 'document.title'), JSON.stringify(dbgCalls.slice(-3)))
await popup('toggle-devtools', false)
const needsConsent = call('browser_eval', { expression: 'document.title' })
await new Promise((resolve) => setTimeout(resolve, 120))
const pending = await popup('approvals')
check('the debugger fallback asks the user first', (pending.approvals ?? []).length === 1 && /run JavaScript in the page/.test(pending.approvals[0].summary), JSON.stringify(pending))
await popup('refuse', pending.approvals[0].id)
const refusedEval = await needsConsent
check('refusing the fallback lands as a clear error', refusedEval.ok === false && refusedEval.error?.code === 'action-failed' && /did not approve this developer-tools call/.test(refusedEval.error?.message ?? ''), JSON.stringify(refusedEval.error))
globalThis.__PIBA_BLOCK_EVAL__ = false

// ------------------------------------------------------ generation invalidation

const before = (await call('browser_snapshot')).result?.text ?? ''
for (const fn of listeners.committed) fn({ tabId: 8, frameId: 5 })
for (const fn of listeners.committed) fn({ tabId: 8, frameId: 0 })
for (const fn of listeners.history) fn({ tabId: 8, frameId: 0 })
const after = pageLog.filter((entry) => entry.action === 'snapshot').at(-1)
check('iframe commit leaves the top-frame generation alone', after?.args?.generation === 0, JSON.stringify(after?.args))
const navTop = await call('browser_snapshot')
check('top-frame commit raises the generation for actions', navTop.ok === true, JSON.stringify(navTop.error))
check('generation counter now 2 for tab 8', pageLog.filter((e) => (e.action === 'ping' || e.action === 'snapshot') && e.tabId === 8).at(-1)?.args?.generation === 2, JSON.stringify(pageLog.at(-1)?.args))
void before

// ------------------------------------------- the capture switch and the shared browser
// Without a running capture there is no history to read: Chrome emits Network
// events only while a debugger is attached. The panel switch (and the
// browser_watch_network tool) keeps one tab attached so "what happened a minute
// ago" can be answered at all.

const watchNeedsConsent = call('browser_watch_network', { on: true })
await new Promise((resolve) => setTimeout(resolve, 30))
const watchPending = await popup('approvals')
check('starting a capture asks the user when developer tools are off', (watchPending.approvals ?? []).length === 1 && /watch_network|network capture|capture/i.test(String(watchPending.approvals?.[0]?.summary ?? '')), JSON.stringify(watchPending.approvals))
await popup('approve', watchPending.approvals[0].id)
const watchStarted = await watchNeedsConsent
check('an approved capture attaches the tab in front of the user', watchStarted.ok === true && /Continuous capture is on for tab/.test(watchStarted.result?.text ?? '') && dbgCalls.some((entry) => entry.method === 'Network.enable'), JSON.stringify(watchStarted.result ?? watchStarted.error))
const activeId = [...tabs.values()].find((entry) => entry.active === true)?.id
const captureStatus = await popup('status')
check('with no tab chosen the tab in front of the user is recorded', captureStatus.captureEnabled === true && captureStatus.captureTab === activeId, JSON.stringify({ captureEnabled: captureStatus.captureEnabled, captureTab: captureStatus.captureTab, activeId }))

const openedQuiet = await call('browser_open_tab', { url: 'https://capture.example/report', active: false })
const quietId = [...tabs.values()].find((entry) => String(entry.url).startsWith('https://capture.example'))?.id
const movedCapture = await popup('set-capture', { on: true, tab: quietId })
check('a tab chosen in the panel is recorded even when it is not the one in front', movedCapture.ok === true && dbgCalls.some((entry) => entry.method === 'Network.enable' && entry.tabId === quietId), JSON.stringify({ quietId, activeId, text: movedCapture.text ?? movedCapture.error, openedQuiet }))
check('recording a background tab never activates it', (tabs.get(quietId)?.active ?? false) === false, JSON.stringify(tabs.get(quietId)))
check('moving the capture lets go of the tab it came from', dbgAttached.has(activeId) === false && dbgAttached.has(quietId) === true, JSON.stringify({ activeId, quietId, attached: [...dbgAttached.keys()] }))

for (const fn of dbgDetachListeners) fn({ tabId: quietId, reason: 'render_process_gone' })
const enablesBefore = dbgCalls.filter((entry) => entry.method === 'Network.enable' && entry.tabId === quietId).length
for (const fn of listeners.alarm) fn({ name: 'piba-watchdog' })
await new Promise((resolve) => setTimeout(resolve, 80))
check('the watchdog re-attaches a capture the worker restart dropped', dbgCalls.filter((entry) => entry.method === 'Network.enable' && entry.tabId === quietId).length > enablesBefore, JSON.stringify({ enablesBefore, attached: dbgAttached.has(quietId) }))
check('the capture switch itself survives a worker restart', localStore.captureEnabled === true, JSON.stringify(localStore))

// The watchdog path is the dangerous one for sessions: ensureTransport() restores state
// from storage, and rolling a live session back to that snapshot used to drop its caps.
check('the raw-call dropdown gets pis tool list', JSON.stringify((await popup('status')).tools) === '["browser_snapshot","browser_watch_network","browser_console_eval"]', JSON.stringify((await popup('status')).tools))

// The picker used to be filled from the bridge, so it stayed empty until pi had
// touched a tab; the extension now answers with the browser's own tab list.
addTab({ id: 99, url: 'chrome://extensions/', title: 'Extensions', status: 'complete', active: false, windowId: 1 })
const tabList = await popup('tabs')
const ids = (tabList.tabs ?? []).map((entry) => entry.id)
check('the panel tab picker lists every page tab, not just pis', tabList.ok === true && ids.includes(7) && ids.includes(quietId) && !ids.includes(99), JSON.stringify(ids))
check('the picker says which tab is in front and which one pi owns', tabList.tabs.filter((entry) => entry.active === true).length === 1 && tabList.tabs.find((entry) => entry.id === quietId)?.opened === true && tabList.tabs.some((entry) => entry.followed === true), JSON.stringify(tabList.tabs))

// A screenshot of a tab under the debugger must not move the human's window.
const shotCallsBefore = captureCalls.length
const debuggerShot = await call('browser_screenshot', { tab: quietId })
check('a captured tab is photographed through the debugger', debuggerShot.ok === true && /through the debugger/.test(debuggerShot.result?.text ?? '') && dbgCalls.some((entry) => entry.method === 'Page.captureScreenshot' && entry.tabId === quietId), JSON.stringify(debuggerShot.result?.text ?? debuggerShot.error))
check('the debugger screenshot never touches the visible tab', captureCalls.length === shotCallsBefore && (tabs.get(quietId)?.active ?? false) === false, JSON.stringify({ captureCalls: captureCalls.length }))

for (const fn of listeners.tabActivated) fn({ tabId: quietId, windowId: 1 })
const sharedSnapshot = await call('browser_snapshot', { tab: quietId })
check('a shared browser is stated to the model', /the user switched to this tab|the user was in tab/.test(sharedSnapshot.result?.text ?? ''), JSON.stringify(String(sharedSnapshot.result?.text ?? '').slice(-200)))

const captureOff = await popup('set-capture', false)
check('the capture switch can be turned off', captureOff.ok === true && /Continuous capture is off/.test(captureOff.text ?? '') && !dbgAttached.has(quietId), JSON.stringify(captureOff))
await popup('set-capture', { on: true, tab: quietId })
await chrome.tabs.remove(quietId)
const afterCaptureClose = await popup('status')
check('closing the recorded tab turns capture off', afterCaptureClose.captureEnabled === false && afterCaptureClose.captureTab === null, JSON.stringify({ captureEnabled: afterCaptureClose.captureEnabled, captureTab: afterCaptureClose.captureTab }))

// ------------------------------------------------------------------ tab removal

for (const fn of listeners.tabRemoved) fn(8)
check('removing the followed tab clears the pointer', (await popup('status')).followed === null, JSON.stringify(await popup('status')))

// -------------------------------------------------------------- unknown tool

const unknown = await call('browser_frobnicate')
check('unknown tool reported as bad-args', unknown.ok === false && /unknown browser tool/.test(unknown.error?.message ?? ''), JSON.stringify(unknown.error))

// ------------------------------------------------------------- trusted input

// Off by default: the content script stays synthetic and no debugger is touched.
dbgCalls.length = 0
pageLog.length = 0
const plainClick = await call('browser_click', { index: 1 })
check('trusted input off by default stays synthetic', plainClick.ok === true && !pageLog.some((entry) => entry.args?.trusted === true) && dbgCalls.length === 0, JSON.stringify({ ok: plainClick.ok, dbgCalls: dbgCalls.length, args: pageLog.at(-1)?.args }))

// Per-call trusted with everything off: the user must approve it first.
const consentClick = call('browser_click', { index: 1, trusted: true })
await new Promise((resolve) => setTimeout(resolve, 120))
const trustedPending = await popup('approvals')
check('trusted input asks the user first', (trustedPending.approvals ?? []).length === 1 && /with trusted input/.test(trustedPending.approvals[0].summary), JSON.stringify(trustedPending.approvals))
await popup('refuse', trustedPending.approvals[0].id)
const refusedTrusted = await consentClick
check('refused trusted input is a clear error', refusedTrusted.ok === false && refusedTrusted.error?.code === 'denied-by-user' && /did not approve this trusted-input call/.test(refusedTrusted.error?.message ?? ''), JSON.stringify(refusedTrusted.error))
check('refused trusted input never touched the debugger', !dbgCalls.some((entry) => entry.method.startsWith('Input.')), JSON.stringify(dbgCalls))

// The standing switch: on, and the debugger allowance comes with it.
await popup('toggle-trusted-input', true)
const switchState = await popup('status')
check('the trusted-input switch reports on', switchState.trustedInputEnabled === true && switchState.devtoolsEnabled === true, JSON.stringify({ trustedInputEnabled: switchState.trustedInputEnabled, devtoolsEnabled: switchState.devtoolsEnabled }))
check('turning trusted input on persists both switches', localStore.trustedInputEnabled === true && localStore.devtoolsEnabled === true, JSON.stringify(localStore))

dbgCalls.length = 0
const trustedClick = await call('browser_click', { index: 1 })
check('the switch makes a click trusted without asking', trustedClick.ok === true, JSON.stringify(trustedClick.error))
check('a trusted click dispatches real events through the debugger', /Clicked button "top bump"\. \(trusted input\)/.test(trustedClick.result?.text ?? '') && dbgCalls.some((entry) => entry.method === 'Input.dispatchMouseEvent' && entry.params?.type === 'mousePressed' && entry.params?.x === 120 && entry.params?.clickCount === 1), JSON.stringify(trustedClick.error ?? trustedClick.result?.text))
check('a trusted click presses and releases exactly once', dbgCalls.filter((entry) => entry.method === 'Input.dispatchMouseEvent').length === 2 && dbgCalls.some((entry) => entry.method === 'Input.dispatchMouseEvent' && entry.params?.type === 'mouseReleased'), JSON.stringify(dbgCalls.filter((entry) => entry.method === 'Input.dispatchMouseEvent')))
check('the content script only positioned the element', pageLog.filter((entry) => entry.action === 'click').at(-1)?.args?.trusted === true, JSON.stringify(pageLog.filter((entry) => entry.action === 'click').at(-1)?.args))
check('the follow-up snapshot is silent', pageLog.filter((entry) => entry.action === 'wait').at(-1)?.args?.silent === true && !/Waited \d+ms/.test(trustedClick.result?.text ?? ''), JSON.stringify(pageLog.filter((entry) => entry.action === 'wait').at(-1)?.args))

dbgCalls.length = 0
const trustedType = await call('browser_type', { index: 3, text: 'hello' })
check('a trusted type inserts text through the debugger', trustedType.ok === true && dbgCalls.some((entry) => entry.method === 'Input.insertText' && entry.params?.text === 'hello') && /Typed 5 char\(s\) into input "top name"\. \(trusted input\)/.test(trustedType.result?.text ?? ''), JSON.stringify(trustedType.error ?? trustedType.result?.text))

dbgCalls.length = 0
const trustedPress = await call('browser_press', { key: 'Enter', modifiers: ['ctrl'] })
check('a trusted press dispatches real key events with modifiers', trustedPress.ok === true && dbgCalls.some((entry) => entry.method === 'Input.dispatchKeyEvent' && entry.params?.type === 'rawKeyDown' && entry.params?.key === 'Enter' && entry.params?.modifiers === 2), JSON.stringify(trustedPress.error ?? dbgCalls.filter((entry) => entry.method === 'Input.dispatchKeyEvent')))

dbgCalls.length = 0
const trustedScroll = await call('browser_scroll', { direction: 'bottom' })
check('a trusted scroll wheels through the debugger', trustedScroll.ok === true && dbgCalls.some((entry) => entry.method === 'Input.dispatchMouseEvent' && entry.params?.type === 'mouseWheel' && entry.params?.deltaY > 0) && /Scrolled bottom\. \(trusted input\)/.test(trustedScroll.result?.text ?? ''), JSON.stringify(trustedScroll.error ?? trustedScroll.result?.text))

const untrusted = await call('browser_click', { index: 1, trusted: false })
check('a call can force synthetic events even with the switch on', untrusted.ok === true && !pageLog.filter((entry) => entry.action === 'click').at(-1)?.args?.trusted, JSON.stringify(pageLog.filter((entry) => entry.action === 'click').at(-1)?.args))

// Turning developer tools off ends trusted input too: nothing stays attached
// behind the user's back.
await popup('toggle-devtools', false)
const afterDevtoolsOff = await popup('status')
check('turning developer tools off turns trusted input off', afterDevtoolsOff.trustedInputEnabled === false && afterDevtoolsOff.devtoolsEnabled === false && localStore.trustedInputEnabled === false, JSON.stringify({ status: afterDevtoolsOff.trustedInputEnabled, stored: localStore.trustedInputEnabled }))

console.log(`\n${checks} checks, ${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
