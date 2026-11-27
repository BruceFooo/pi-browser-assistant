/**
 * pi Browser Assistant - panel logic, shared by two hosts:
 *   - the browser side panel (chrome.side_panel)
 *   - the DevTools panel (chrome.devtools.panels.create)
 * The DevTools-only block turns on when chrome.devtools exists, which is why one
 * file serves both: the two views must never drift apart.
 */
const $ = (id) => document.getElementById(id)
const el = {
  dot: $('dot'),
  status: $('status'),
  hint: $('hint'),
  meta: $('meta'),
  warn: $('warn'),
  log: $('log'),
  auto: $('auto'),
  tabs: $('tabs'),
  toolName: $('toolName'),
  toolArgs: $('toolArgs'),
  callResult: $('callResult'),
  devtools: $('devtools'),
  inspected: $('inspected'),
  capture: $('capture'),
  capturePick: $('captureTab'),
  approvals: $('approvals'),
}

const inDevtools = typeof chrome.devtools !== 'undefined' && !!chrome.devtools.inspectedWindow
let state = { connected: false, port: null, instanceId: null, lastError: null, controlEnabled: true, devtoolsEnabled: false, devtools: null, approvals: [], followed: null, opened: [], captureEnabled: false, captureTab: null, tools: [] }

/**
 * The tool list the panel offers as a dropdown. pi reports its real list in the
 * hello handshake (caps.tools) and that wins; this fallback only covers the
 * window before pi has answered, and has to be kept in step with src/tools.ts.
 */
const PANEL_FALLBACK_TOOLS = [
  'browser_snapshot', 'browser_get_text', 'browser_screenshot', 'browser_list_tabs',
  'browser_click', 'browser_type', 'browser_press', 'browser_scroll', 'browser_wait', 'browser_eval',
  'browser_navigate', 'browser_open_tab', 'browser_follow_tab', 'browser_close_tab',
  'browser_back', 'browser_forward', 'browser_reload', 'browser_release_tabs', 'browser_watch_network',
  'browser_console_eval', 'browser_console_logs', 'browser_console_release',
  'browser_devtools_elements', 'browser_devtools_set_element_style', 'browser_devtools_set_element_attribute',
  'browser_devtools_network', 'browser_devtools_list_requests', 'browser_devtools_get_request', 'browser_devtools_request_body',
]

/** Tools that go through the debugger, so they need the developer-tools allowance. */
const DEVTOOLS_TOOL_NAMES = new Set([
  'browser_console_eval', 'browser_console_logs', 'browser_console_release',
  'browser_devtools_elements', 'browser_devtools_set_element_style', 'browser_devtools_set_element_attribute',
  'browser_devtools_network', 'browser_devtools_list_requests', 'browser_devtools_get_request', 'browser_devtools_request_body',
])

/** Example arguments per tool, shown in the empty args box so the shape is obvious. */
const TOOL_ARG_HINTS = {
  browser_snapshot: '{"tab": 1, "delta": true}',
  browser_get_text: '{"tab": 1, "selector": "#results"}',
  browser_scroll: '{"direction": "down"}',
  browser_wait: '{"ms": 1500}',
  browser_eval: '{"expression": "document.title"}',
  browser_navigate: '{"url": "https://example.com"}',
  browser_open_tab: '{"url": "https://example.com", "active": false}',
  browser_follow_tab: '{"tab": 1, "activate": false}',
  browser_close_tab: '{"tab": 1}',
  browser_watch_network: '{"on": true, "tab": 1}',
  browser_press: '{"key": "Enter", "index": 3}',
  browser_type: '{"index": 3, "text": "hello"}',
  browser_click: '{"index": 3}',
  browser_devtools_network: '{"action": "start"}',
  browser_devtools_list_requests: '{"resourceType": "xhr", "limit": 10}',
  browser_devtools_elements: '{"index": 3, "properties": ["display", "color"]}',
  browser_devtools_set_element_style: '{"index": 3, "properties": [{"name": "background", "value": "red"}]}',
  browser_console_logs: '{"level": "error"}',
}

/** @type {Array<{id: number, url: string, title?: string, followed?: boolean}>} the tabs the panel knows about. */
let knownTabs = []

function ask(message) {
  return chrome.runtime.sendMessage(message).catch((error) => ({ ok: false, error: String(error && error.message ? error.message : error) }))
}

// ---------------------------------------------------------------------- status

function renderStatus() {
  const sessions = state.sessions ?? []
  const linkedCount = sessions.filter((session) => session.connected === true).length
  el.dot.classList.toggle('on', state.connected === true)
  el.status.textContent = state.connected
    ? (linkedCount > 1
      ? `connected to ${linkedCount} pi sessions (this panel shows port ${state.port})`
      : `connected to pi on port ${state.port}`)
    : 'not connected to pi'
  const dt = document.querySelector('button[data-action="toggle-devtools"]')
  if (dt !== null) dt.textContent = `Allow developer tools: ${state.devtoolsEnabled === true ? 'on' : 'off'}`
  renderApprovals(state.approvals ?? [])
  const toggle = document.querySelector('button[data-action="toggle"]')
  if (toggle !== null) toggle.textContent = `Allow control: ${state.controlEnabled ? 'on' : 'off'}`
  const rows = [
    ['bridge port', state.port === null ? '-' : state.port],
    ['pi instance', state.instanceId === null ? '-' : String(state.instanceId).slice(0, 13)],
    ['followed tab', state.followed === null || state.followed === undefined ? 'none' : `#${state.followed}`],
    ['pi tabs open', (state.opened ?? []).length],
    ['pi sessions', describeSessions(sessions)],
    ['last error', state.lastError === null ? 'none' : state.lastError],
    ['developer tools', state.devtoolsEnabled === true
      ? 'allowed without asking'
      : 'ask for each call'],
    ['debugger', describeCapture(state.devtools)],
    ['network capture', state.captureEnabled === true
      ? `on: tab #${state.captureTab} (attached, recording)`
      : 'off: the debugger attaches only when pi runs a developer-tools call'],
  ]
  el.meta.innerHTML = rows.map(([k, v]) => `<b>${escapeHtml(k)}</b><span>${escapeHtml(v)}</span>`).join('')
    + primarySwitcherHtml(sessions)
  renderToolPick()
  syncCapture()
  el.hint.textContent = state.connected
    ? 'pi can see this browser. The tools appear in the model session as browser_snapshot, browser_click and so on.'
    : 'Start pi (it opens a loopback listener automatically) and press Reconnect. If pi is already running, run "Run connection check" and read the log below.'
  el.warn.innerHTML = state.connected ? '' : '<div class="warn">Until pi is reached, no browser tool will work. The log below shows exactly where the attempt fails: port discovery, the socket, or the hello handshake.</div>'
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}

/**
 * One line naming every pi session this extension holds a link to.
 *
 * One pi session per terminal, one extension per browser, so a user running two
 * sessions needs to see which tab belongs to which of them - otherwise "the
 * followed tab" is ambiguous the moment both drive the same browser.
 * @param {Array<object>} sessions - the sessions array from the worker status.
 * @returns {string} A plain-text summary, 'none' when nothing is linked.
 */
function describeSessions(sessions) {
  if (!Array.isArray(sessions) || sessions.length === 0) return 'none'
  return sessions.map((session) => `${sessionPortTag(session)} ${sessionLabel(session)}: `
    + `tab ${session.followed === null || session.followed === undefined ? 'none' : `#${session.followed}`}, `
    + `${(session.opened ?? []).length} own tab(s)${session.primary ? ' [shown here]' : ''}`).join(' | ')
}

/**
 * Short name for one pi session: the name pi gave it, else the process it runs in.
 * @param {object} session - one entry from the worker status sessions array.
 * @returns {string} the label.
 */
function sessionLabel(session) {
  const label = String(session.label ?? '').trim()
  return label === '' ? `pi ${String(session.instanceId ?? '?').slice(0, 8)}` : label
}

/**
 * Where a session's link lives. A pi that owns its own bridge shows a port; a pi
 * hanging off the piba broker has no port of its own, so it is marked 'shared'.
 * @param {object} session - one entry from the worker status sessions array.
 * @returns {string} the tag to prefix the label with.
 */
function sessionPortTag(session) {
  return typeof session.port === 'number' ? `port ${session.port}` : 'shared'
}

/**
 * Buttons to point this panel at another pi session.
 *
 * The panel's Follow/Close-tabs controls act on one session at a time, so with
 * more than one linked the user needs a way to say which one. Rendered as raw
 * HTML because the row value carries controls, not text; the click is handled by
 * the delegated listener in the actions section.
 * @param {Array<object>} sessions - the sessions array from the worker status.
 * @returns {string} A `<b>/<span>` row, or '' when there is nothing to switch.
 */
function primarySwitcherHtml(sessions) {
  if (!Array.isArray(sessions) || sessions.length < 2) return ''
  const buttons = sessions
    .filter((session) => session.primary !== true)
    .map((session) => `<button data-action="primary" data-value="${escapeHtml(String(session.key))}">show ${escapeHtml(sessionLabel(session))}</button>`)
    .join('')
  if (buttons === '') return ''
  return `<b>this panel acts on</b><span>${buttons}</span>`
}

/**
 * One line about the chrome.debugger session, so "read the network" returning
 * nothing can be told apart from a capture that never started.
 * @param {object|null|undefined} state - the devtools state from the worker.
 * @returns {string} the description.
 */
function describeCapture(state) {
  if (state === null || state === undefined || state.supported !== true) return 'not available in this browser'
  if (state.attached !== true) return 'not attached (attaches on the first call)'
  const captures = (state.captures ?? []).map((c) => `tab ${c.tabId}: ${c.requests} requests / ${c.console} console`).join(', ')
  return `attached: ${captures || 'nothing recorded yet'}`
}

/**
 * Show developer-tools calls waiting for a decision, with the answers.
 * @param {Array<{id: string, name: string, summary: string, at: number}>} list - pending approvals.
 * @returns {void}
 */
function renderApprovals(list) {
  if (el.approvals === null) return
  el.approvals.textContent = ''
  if (list.length === 0) return
  const heading = document.createElement('div')
  heading.className = 'warn'
  heading.textContent = 'pi is waiting for your decision on a developer-tools call. An unanswered request is refused after two minutes.'
  el.approvals.appendChild(heading)
  for (const entry of list) {
    const row = document.createElement('div')
    row.className = 'row'
    const text = document.createElement('span')
    text.textContent = entry.summary
    row.appendChild(text)
    for (const [action, label] of [['approve', 'Approve'], ['refuse', 'Refuse']]) {
      const button = document.createElement('button')
      button.textContent = label
      button.addEventListener('click', async () => {
        await ask({ piba: 'popup', action, value: entry.id })
        await refreshStatus()
      })
      row.appendChild(button)
    }
    el.approvals.appendChild(row)
  }
}

async function refreshStatus() {
  const answer = await ask({ piba: 'popup', action: 'status' })
  if (answer && answer.ok) {
    state = answer
    renderStatus()
    return
  }
  // panel.html ships with the literal text "checking…". Staying on that default when the
  // worker never answers told the user nothing at all, so name the failure instead. The
  // two causes seen in the field: the service worker is not answering, and a panel page
  // that survived an extension reload ("Extension context invalidated."), which only a
  // close + reopen fixes.
  const why = answer && answer.error ? String(answer.error) : 'the extension worker answered nothing'
  // A page that survived chrome://extensions → Reload keeps its DOM but loses its
  // chrome.runtime binding; chrome.runtime.id is the cheap tell for that.
  const orphan = typeof chrome === 'undefined' || typeof chrome.runtime?.id === 'undefined'
  el.dot.classList.remove('on')
  el.status.textContent = orphan
    ? 'this page is left over from before the extension reload'
    : `the extension worker did not answer: ${why}`
  // The id is the tell that separates the two causes: a page whose extension is gone has
  // no chrome.runtime.id, a live page that the worker ignores does. Printing it (plus the
  // page's own href) means one screenshot is enough to diagnose this remotely.
  el.warn.innerHTML = `<div class="warn">This panel is not talking to the extension worker, so nothing on this page is live. Close the panel and open it again (or press F5). If it stays red, open chrome://extensions and read this extension's Errors button.<br>extension id: <code>${escapeHtml(String((typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id) || 'none (this page is orphaned)'))}</code><br>page: <code>${escapeHtml(String(location && location.href || ''))}</code><br>last error: <code>${escapeHtml(String((chrome && chrome.runtime && chrome.runtime.lastError && chrome.runtime.lastError.message) || 'none'))}</code></div>`
}

// -------------------------------------------------------------------- log view

let lastLog = ''

async function refreshLog() {
  const answer = await ask({ piba: 'popup', action: 'log', value: 80 })
  if (!answer || !answer.ok) return
  const text = (answer.lines ?? []).join('\n')
  if (text !== lastLog) {
    lastLog = text
    el.log.textContent = text === '' ? 'no entries yet' : text
    el.log.scrollTop = el.log.scrollHeight
  }
}

setInterval(() => {
  void refreshStatus()
  if (el.auto.checked) void refreshLog()
}, 1500)
void refreshStatus()
void refreshLog()

// --------------------------------------------------------------------- actions

document.querySelectorAll('button[data-action]').forEach((button) => {
  button.addEventListener('click', async () => {
    const action = button.dataset.action
    const payload = { piba: 'popup', action }
    if (action === 'follow') payload.value = await activeTabId()
    if (action === 'toggle') payload.value = state.controlEnabled !== true
    if (action === 'toggle-devtools') payload.value = state.devtoolsEnabled !== true
    const answer = await ask(payload)
    if (action === 'log' || action === 'diagnose') await refreshLog()
    if (action === 'copyLog') {
      try {
        await navigator.clipboard.writeText(lastLog)
        button.textContent = 'Copied'
        setTimeout(() => { button.textContent = 'Copy' }, 1200)
      } catch {
        button.textContent = 'Copy failed'
      }
      return
    }
    if (answer && answer.ok === false) {
      el.log.textContent = `${el.log.textContent}\n${action}: ${answer.error}`
    }
    await refreshStatus()
  })
})

// The meta rows are rendered at runtime, so their buttons cannot be wired up
// with the static listeners above: one delegated listener covers the session
// switcher.
el.meta.addEventListener('click', async (event) => {
  const button = event.target instanceof Element ? event.target.closest('button[data-action="primary"]') : null
  if (button === null) return
  await ask({ piba: 'popup', action: 'primary', value: button.dataset.value })
  await refreshStatus()
})

async function activeTabId() {
  if (inDevtools) return chrome.devtools.inspectedWindow.tabId
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  return tab ? tab.id : undefined
}

// ----------------------------------------------------------------------- tabs

async function refreshTabs() {
  // The extension answers this itself: the bridge only knows the tabs pi opened or
  // followed, and the picker needs every page tab in the browser.
  const answer = await ask({ piba: 'popup', action: 'tabs' })
  const rows = [['tab', 'state', 'url']]
  const list = answer && answer.ok && Array.isArray(answer.tabs) ? answer.tabs : []
  knownTabs = list
  for (const entry of list) {
    const state = entry.followed ? 'followed by pi' : entry.opened ? 'opened by pi' : entry.active ? 'in front of you' : 'yours'
    rows.push([entry.id, state, entry.url])
  }
  el.tabs.innerHTML = rows.map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`).join('')
  renderCapturePick()
}

// ------------------------------------------------------- the capture switch
// "Keep recording this tab" is the only way to see traffic that happened before
// pi thought to ask: Chrome sends Network events only while a debugger is
// attached, so the recording has to run ahead of the question.

function renderCapturePick() {
  const wanted = el.capturePick.value
  const options = ['<option value="">the tab in front of the user</option>']
  for (const entry of knownTabs) {
    const label = String(entry.title ?? entry.url ?? '').slice(0, 42)
    const tail = entry.active === true ? ' (in front of you)' : entry.followed ? ' (followed by pi)' : ''
    options.push(`<option value="${escapeHtml(entry.id)}">#${escapeHtml(entry.id)} ${escapeHtml(label)}${escapeHtml(tail)}</option>`)
  }
  el.capturePick.innerHTML = options.join('')
  if (wanted !== '' && knownTabs.some((entry) => String(entry.id) === wanted)) el.capturePick.value = wanted
}

function syncCapture() {
  el.capture.checked = state.captureEnabled === true
  el.capture.title = state.captureEnabled === true
    ? `recording tab ${state.captureTab}; the debugger stays attached to it, so Chrome cannot open its own DevTools there until you turn this off`
    : 'off: a developer-tools call attaches on its own and detaches when you stop the capture'
  const pick = state.captureTab === null || state.captureTab === undefined ? '' : String(state.captureTab)
  if (pick === '' || knownTabs.some((entry) => String(entry.id) === pick)) el.capturePick.value = pick
}

async function applyCapture() {
  const tabValue = el.capturePick.value
  const answer = await ask({ piba: 'popup', action: 'set-capture', value: { on: el.capture.checked, tab: tabValue === '' ? undefined : Number(tabValue) } })
  if (answer && answer.ok) {
    state.captureEnabled = el.capture.checked === true
    state.captureTab = tabValue === '' ? null : Number(tabValue)
    el.capture.title = String(answer.text ?? 'capture updated')
  } else {
    el.capture.checked = state.captureEnabled === true
    el.capture.title = answer && answer.error ? String(answer.error) : 'the capture switch was refused'
  }
  await refreshStatus()
}

function parseToolJson(answer) {
  try {
    const block = (answer.result && answer.result.content ? answer.result.content : []).find((part) => part.type === 'text')
    return block ? JSON.parse(block.text) : null
  } catch {
    return null
  }
}

$('reloadTabs').addEventListener('click', () => void refreshTabs())
el.capture.addEventListener('change', () => void applyCapture())
// Changing the tab while capture is on moves the recording to that tab.
el.capturePick.addEventListener('change', () => { if (el.capture.checked === true) void applyCapture() })
void refreshTabs()

// ------------------------------------------------------------------ raw calls

/**
 * Fill the raw-call tool dropdown. The list is whatever pi registered, so a tool
 * added on the pi side shows up here without touching the panel; developer-tools
 * tools are grouped because they need the allowance switch.
 * @returns {void} nothing.
 */
function renderToolPick() {
  const names = Array.isArray(state.tools) && state.tools.length > 0 ? state.tools : PANEL_FALLBACK_TOOLS
  // The panel re-renders every 1.5 s; rewriting the options would snap the drop-down
  // shut under whoever is using it, so only rewrite when the list really changed.
  const signature = names.join('\n')
  if (signature === renderedToolNames) return
  renderedToolNames = signature
  const wanted = el.toolName.value
  const group = (label, list) => list.length === 0
    ? []
    : [`<optgroup label="${escapeHtml(label)}">`, ...list.map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`), '</optgroup>']
  el.toolName.innerHTML = [
    ...group('page and tabs', names.filter((name) => !DEVTOOLS_TOOL_NAMES.has(name))),
    ...group('developer tools (need the allowance)', names.filter((name) => DEVTOOLS_TOOL_NAMES.has(name))),
  ].join('')
  if (names.includes(wanted)) el.toolName.value = wanted
  applyArgHint()
}

/** The tool list the drop-down was last built from, so a poll cannot interrupt a pick. */
let renderedToolNames = ''

/** Put the current tool's example arguments in the empty args box. */
function applyArgHint() {
  if (el.toolArgs.value.trim() !== '') return
  el.toolArgs.placeholder = TOOL_ARG_HINTS[el.toolName.value] ?? '{"tab": 1}'
}

el.toolName.addEventListener('change', () => applyArgHint())

$('sendCall').addEventListener('click', async () => {
  let args = {}
  if (el.toolArgs.value.trim() !== '') {
    try {
      args = JSON.parse(el.toolArgs.value)
    } catch (error) {
      el.callResult.className = 'err'
      el.callResult.textContent = `arguments are not valid JSON: ${String(error && error.message)}`
      return
    }
  }
  el.callResult.className = 'muted'
  el.callResult.textContent = `calling ${el.toolName.value.trim()} …`
  const answer = await ask({ piba: 'call', name: el.toolName.value.trim(), args })
  el.callResult.className = answer && answer.ok ? '' : 'err'
  el.callResult.textContent = JSON.stringify(answer, null, 2)
})

// ----------------------------------------------------- devtools-only inspector

if (inDevtools) {
  el.devtools.classList.add('live')
  const tabId = chrome.devtools.inspectedWindow.tabId

  const fillInspected = () => {
    chrome.devtools.inspectedWindow.eval('location.href', (href, exception) => {
      const rows = [
        ['inspected tab', `#${tabId}`],
        ['url', exception ? `eval failed: ${exception.value}` : String(href)],
        ['channel', 'chrome.debugger (DevTools protocol) for the DOM, console and network; pi uses the content script in the same page'],
      ]
      el.inspected.innerHTML = rows.map(([k, v]) => `<b>${escapeHtml(k)}</b><span>${escapeHtml(v)}</span>`).join('')
    })
  }
  fillInspected()

  $('devtoolsSnapshot').addEventListener('click', async () => {
    el.callResult.className = ''
    el.callResult.textContent = 'snapshotting the inspected page …'
    const answer = await ask({ piba: 'call', name: 'browser_snapshot', args: { tab: tabId, maxChars: 6000 } })
    el.callResult.textContent = toolText(answer)
    await refreshTabs()
  })

  const describeSelection = `((node) => {
    if (!node) return { error: 'no element selected in the Elements panel' }
    const rect = node.getBoundingClientRect()
    const text = (node.innerText || node.value || '').slice(0, 120)
    return {
      tag: node.tagName.toLowerCase(),
      id: node.id || null,
      pibaHandle: node.getAttribute('data-piba-el') || null,
      role: node.getAttribute('role') || null,
      name: (node.getAttribute('aria-label') || node.getAttribute('title') || text).slice(0, 120) || null,
      interactive: !!node.closest('a,button,input,select,textarea,summary,[contenteditable="true"],[tabindex]'),
      box: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
      inViewport: rect.top < innerHeight && rect.bottom > 0 && rect.width > 0 && rect.height > 0,
    }
  })($0)`

  $('devtoolsSelection').addEventListener('click', () => {
    el.callResult.className = ''
    el.callResult.textContent = 'reading the selection …'
    chrome.devtools.inspectedWindow.eval(describeSelection, (value, exception) => {
      if (exception) {
        el.callResult.className = 'err'
        el.callResult.textContent = `eval failed: ${exception.value || exception.description}`
        return
      }
      el.callResult.className = ''
      el.callResult.textContent = JSON.stringify(value, null, 2)
      const handle = value && value.pibaHandle
      el.callResult.textContent += handle
        ? `\n\npi numbers this element [${handle}] in the current snapshot of tab #${tabId} - browser_click {tab: ${tabId}, index: ${handle}} hits it, as long as the page has not re-rendered since.`
        : '\n\nthis element carries no pi handle yet: it was not in the last snapshot, so run browser_snapshot first (or it is hidden/too small/over the list cap).'
    })
  })

  $('devtoolsNote').addEventListener('click', async () => {
    const answer = await ask({ piba: 'popup', action: 'follow', value: tabId })
    el.callResult.className = answer && answer.ok ? '' : 'err'
    el.callResult.textContent = answer && answer.ok
      ? `pi now follows inspected tab #${tabId}. Ask pi for browser_snapshot and it will read this page.`
      : `could not follow this tab: ${answer && answer.error}`
    await refreshStatus()
  })
}

function toolText(answer) {
  if (!answer) return 'no answer from the extension'
  if (!answer.ok) return `call failed: ${JSON.stringify(answer.error ?? answer)}`
  const parts = answer.result && answer.result.content ? answer.result.content : []
  return parts.map((part) => (part.type === 'text' ? part.text : `[${part.type} image ${(part.mimeType || '').replace('image/', '')}]`)).join('\n')
}
