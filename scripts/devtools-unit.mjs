/**
 * Unit harness for chrome-extension/devtools.js: a scripted chrome.debugger
 * surface (attach/detach/sendCommand/event listeners) plus a fake CDP peer that
 * answers the methods the developer-tools layer uses. Mirrors the intents of
 * dsh-browser's devtools-controller.spec.ts: capture accounting, element
 * resolution across frames, edits, redaction, and the stale-index contract.
 *
 * Run: node scripts/devtools-unit.mjs
 */

import { createDevToolsLayer, undebuggableReason, REDACTED } from '../chrome-extension/devtools.js'

let failures = 0
let checks = 0

/** Node ids the fake DOM agent has pushed to the client; Chrome rejects the rest. */
const tracked = new Set([1])

function check(label, condition, detail = '') {
  checks += 1
  if (condition === true) {
    console.log(`  ok   ${label}`)
    return
  }
  failures += 1
  console.log(`  FAIL ${label}${detail === '' ? '' : ` -> ${detail}`}`)
}

function contains(label, text, needle) {
  check(label, typeof text === 'string' && text.includes(needle), `expected to contain ${JSON.stringify(needle)} in:\n${text}`)
}

// ---------------------------------------------------------------- fake debugger

/** @param {object} [options] - scripted behaviour overrides. */
function createFakeDebugger(options = {}) {
  const listeners = { event: [], detach: [] }
  const api = {
    attached: new Map(),
    calls: [],
    enabled: new Set(),
    attach: async (target, version) => {
      api.calls.push(['attach', target.tabId, version])
      if (options.attachFails === true) throw new Error('Another debugger is already attached')
      api.attached.set(target.tabId, version)
    },
    detach: async (target) => {
      api.calls.push(['detach', target.tabId])
      api.attached.delete(target.tabId)
    },
    sendCommand: async (target, method, params) => {
      api.calls.push([method, target.tabId, params])
      if (method.endsWith('.enable')) {
        api.enabled.add(method)
        // Chrome replays the existing execution contexts as soon as Runtime is
        // enabled, so the fake peer must do the same or the layer would never
        // learn the iframe's context id.
        if (method === 'Runtime.enable') {
          for (const [frameId, contextId] of DOC.contexts) {
            api.emit(target.tabId, 'Runtime.executionContextCreated', { context: { id: contextId, origin: frameId === '0' ? 'https://app.example' : 'https://inner.example', name: '', uniqueId: `u${frameId}`, auxData: { isDefault: true, frameId, type: 'default' } } })
          }
        }
        return {}
      }
      if (method.endsWith('.disable')) return {}
      return answer(method, params ?? {}, api)
    },
    onEvent: { addListener: (fn) => listeners.event.push(fn) },
    onDetach: { addListener: (fn) => listeners.detach.push(fn) },
    /** Fire a CDP event at the layer. */
    emit(tabId, method, params) {
      for (const fn of listeners.event) fn({ tabId }, method, params)
    },
    detachExternally(tabId, reason) {
      for (const fn of listeners.detach) fn({ tabId }, reason)
    },
  }
  return api
}

/** The document the fake CDP peer serves. */
const DOC = {
  elements: [
    { handle: '7', tag: 'button', attrs: { id: 'go', class: 'primary big', 'data-state': 'idle' }, outer: '<button id="go" class="primary big" data-state="idle">Go</button>', box: { content: [10, 20, 110, 20, 110, 60, 10, 60], width: 100, height: 40, padding: [8, 8, 108, 8, 108, 52, 8, 52], border: [7, 7, 109, 7, 109, 53, 7, 53], margin: [4, 4, 112, 4, 112, 56, 4, 56] } },
    { handle: '12', tag: 'a', attrs: { href: '/next' }, outer: '<a href="/next">Next</a>', box: { content: [0, 0, 40, 0, 40, 16, 0, 16], width: 40, height: 16 } },
  ],
  frameTree: {
    frameTree: {
      frame: { id: '0', url: 'https://app.example/reports' },
      childFrames: [{ frame: { id: 'CFF4', url: 'https://inner.example/embed', parentId: '0' }, childFrames: [] }],
    },
  },
  contexts: new Map([['0', 1], ['CFF4', 2]]),
  requests: new Map([
    ['r1', { requestId: 'r1', url: 'https://app.example/api/report?id=42', method: 'GET', status: 200, mimeType: 'application/json', responseHeaders: { 'content-type': 'application/json', 'set-cookie': 'sid=super-secret-value' }, requestHeaders: { accept: 'application/json', authorization: 'Bearer abc.def' }, body: '{"rows":7,"ok":true}', encoded: 260 }],
    ['r2', { requestId: 'r2', url: 'https://app.example/api/session/login', method: 'POST', status: 401, mimeType: 'application/json', responseHeaders: { 'content-type': 'application/json' }, requestHeaders: { 'content-type': 'application/json' }, postData: '{"user":"fqq","password":"hunter2"}', body: '{"error":"bad credentials"}', encoded: 120 }],
    ['r3', { requestId: 'r3', url: 'https://app.example/slow.js', method: 'GET', status: undefined, mimeType: undefined, responseHeaders: {}, requestHeaders: {}, failed: 'net::ERR_ABORTED', encoded: 0 }],
  ]),
}

/** Answer one CDP method the way Chrome would, for the fixtures above. */
function answer(method, params, api) {
  switch (method) {
    case 'Page.getFrameTree':
      return DOC.frameTree
    case 'Runtime.evaluate': {
      const expression = String(params.expression ?? '')
      if (expression.includes('JSON.stringify')) return { result: { type: 'string', value: '{"h2":["Quarterly","Costs"]}' } }
      if (expression.includes('document.querySelector')) {
        const wanted = /data-piba-el="(\d+)"/.exec(expression)?.[1] ?? /querySelector\("([^"]+)"\)/.exec(expression)?.[1]
        const element = DOC.elements.find((item) => String(item.handle) === wanted || item.tag === wanted || `#${item.attrs.id}` === wanted)
        if (element === undefined) return { result: { type: 'undefined', subtype: 'undefined', objectId: undefined } }
        return { result: { type: 'object', subtype: 'node', className: 'HTMLButtonElement', objectId: `obj-${element.handle}` } }
      }
      if (expression.startsWith('1+1')) return { result: { type: 'number', value: 2 } }
      if (expression.includes('throw')) return { exceptionDetails: { text: 'Uncaught', url: 'https://app.example/app.js', lineNumber: 11, columnNumber: 3, exception: { type: 'object', subtype: 'error', description: 'TypeError: cannot read x' } } }
      if (expression.includes('location.href')) return { result: { type: 'string', value: DOC.frameTree.frameTree.frame.url } }
      if (expression.includes('Symbol')) return { result: { type: 'object', subtype: 'symbol', description: 'Symbol(x)' } }
      return { result: { type: 'undefined' } }
    }
    case 'Runtime.callFunctionOn': {
      const element = DOC.elements.find((item) => `obj-${item.handle}` === params.objectId)
      if (element === undefined) return { result: { type: 'object', className: 'Object', objectId: params.objectId } }
      const props = Array.isArray(params.arguments?.[0]?.value) ? params.arguments[0].value : []
      const written = props.map((p) => `${p.name}: ${p.value}${p.important === true ? ' !important' : ''}`).join('; ')
      element.attrs.style = written
      return { result: { type: 'string', value: written } }
    }
    case 'Runtime.releaseObjectGroup':
      return {}
    case 'DOM.getDocument':
      // Chrome only knows the nodes it has already pushed to the client.
      return { node: { nodeId: 1, nodeType: 9, nodeName: '#document', backendNodeId: 1, childNodeCount: DOC.elements.length } }
    case 'DOM.requestNode': {
      // Chrome answers, but with an id its DOM agent has not tracked: every later
      // call for that id fails with "Could not find node with given id". This is
      // the real behaviour a selector-only resolve hits, so keep it faithful.
      const handle = String(params.objectId ?? '').replace('obj-', '')
      if (!DOC.elements.some((item) => String(item.handle) === handle)) throw new Error('Cannot find given element.')
      return { nodeId: 7777 }
    }
    case 'DOM.pushNodesByBackendIdsToFrontend': {
      const nodeIds = (params.backendNodeIds ?? []).map((backend) => {
        const element = DOC.elements.find((item) => 900 + Number(item.handle) === Number(backend))
        if (element === undefined) return 0
        tracked.add(Number(element.handle))
        return Number(element.handle)
      })
      return { nodeIds }
    }
    case 'DOM.describeNode': {
      if (params.objectId !== undefined) {
        const handle = String(params.objectId).replace('obj-', '')
        const element = DOC.elements.find((item) => String(item.handle) === handle)
        if (element === undefined) throw new Error('Cannot find given JavaScript object id.')
        return { node: { nodeName: (element.tag ?? 'div').toUpperCase(), localName: element.tag ?? 'div', backendNodeId: 900 + Number(handle), attributes: Object.entries({ ...element.attrs }).flatMap(([key, value]) => [key, value]) } }
      }
      if (!tracked.has(Number(params.nodeId))) throw new Error('Could not find node with given id')
      const element = DOC.elements.find((item) => item.handle === String(params.nodeId))
      const attributes = Object.entries({ ...(element?.attrs ?? {}) }).flatMap(([key, value]) => [key, value])
      return { node: { nodeId: params.nodeId, nodeName: (element?.tag ?? 'div').toUpperCase(), localName: element?.tag ?? 'div', attributes, objectId: `obj-${params.nodeId}`, backendNodeId: 900 + Number(params.nodeId) } }
    }
    case 'DOM.getOuterHTML': {
      const element = DOC.elements.find((item) => item.handle === String(params.nodeId))
      return { outerHTML: element?.outer ?? '' }
    }
    case 'DOM.getBoxModel': {
      const element = DOC.elements.find((item) => item.handle === String(params.nodeId))
      if (element?.box === undefined) throw new Error('Node with given id does not belong to the document')
      return { model: element.box }
    }
    case 'DOM.setAttributeValue': {
      const element = DOC.elements.find((item) => item.handle === String(params.nodeId))
      element.attrs[params.name] = params.value
      return {}
    }
    case 'DOM.removeAttribute': {
      const element = DOC.elements.find((item) => item.handle === String(params.nodeId))
      delete element.attrs[params.name]
      return {}
    }
    case 'CSS.getComputedStyleForNode':
      return { computedStyle: [{ name: 'display', value: 'inline-block' }, { name: 'position', value: 'static' }, { name: 'width', value: '100px' }, { name: 'height', value: '40px' }, { name: 'color', value: 'rgb(255, 255, 255)' }, { name: 'font-size', value: '14px' }] }
    case 'CSS.getMatchedStylesForNode': {
      const style = {
        styleSheetId: 'ss1',
        range: { startLine: 0, startColumn: 0, endLine: 2, endColumn: 1 },
        cssProperties: [{ name: 'background', value: '#0a7' }, { name: 'border-radius', value: '6px' }],
      }
      const rule = { origin: 'regular', selectorList: { selectors: [{ text: '.primary' }] }, style }
      return { matchedCSSRules: [{ rule }] }
    }
    case 'CSS.setStyleRules':
      return { cssProperties: [{ name: String(params.cssRules ?? '').includes('color') ? 'background' : 'background', value: '#000' }] }
    case 'Network.getResponseBody': {
      const request = DOC.requests.get(params.requestId)
      if (request === undefined) throw new Error('No data found for the given requestId')
      return { body: request.body ?? '', base64Encoded: false }
    }
    case 'Network.getRequestPostData': {
      const request = DOC.requests.get(params.requestId)
      if (request?.postData === undefined) throw new Error('No request data found for given requestId')
      return { postData: request.postData }
    }
    case 'Input.dispatchMouseEvent':
    case 'Input.dispatchKeyEvent':
    case 'Input.insertText':
      return {}
    default:
      throw new Error(`unhandled CDP method in the fake peer: ${method}`)
  }
}

// ----------------------------------------------------------------------- layer

const logs = []
const target = { tabId: 31, url: 'https://app.example/reports', title: 'Reports' }

function newLayer(api, overrides = {}) {
  return createDevToolsLayer({
    debuggerApi: api,
    log: (where, message, level) => logs.push(`${where}/${level ?? 'info'}: ${message}`),
    resolveTab: async () => target,
    ...overrides,
  })
}

async function errorOf(promise) {
  try {
    await promise
    return undefined
  } catch (error) {
    return error
  }
}

// ----------------------------------------------------------------------- suite

console.log('devtools: page guard')
check('chrome:// is refused', undebuggableReason('chrome://extensions/') !== undefined)
check('http is allowed', undebuggableReason('https://x.example/') === undefined)
check('about:blank is refused', undebuggableReason('about:blank') !== undefined)

{
  const api = createFakeDebugger()
  const layer = newLayer(api)
  const guarded = newLayer(api, { resolveTab: async () => ({ tabId: 31, url: 'chrome://extensions/' }) })
  const guard = await errorOf(guarded.handle('browser_console_eval', { expression: '1+1' }))
  check('a chrome:// tab never attaches', guard?.code === 'devtools-unavailable', String(guard?.code))
  check('nothing was attached', api.attached.size === 0)
}

{
  const api = createFakeDebugger({ attachFails: true })
  const layer = newLayer(api)
  const error = await errorOf(layer.handle('browser_console_logs', {}))
  check('a failed attach is reported with advice', error?.code === 'devtools-attach-failed' && /Another debugger or DevTools panel may hold this tab/.test(error.message), error?.message)
}

{
  const api = createFakeDebugger()
  const layer = newLayer(api)
  const evaluation = await layer.handle('browser_console_eval', { expression: 'JSON.stringify([...document.querySelectorAll("h2")].map(h => h.textContent))' })
  contains('evaluate returns the string result', evaluation.text, 'Evaluation result (string):')
  contains('evaluate returns the value', evaluation.text, '["Quarterly","Costs"]')
  const thrown = await layer.handle('browser_console_eval', { expression: 'throw new Error("x")' })
  contains('evaluate reports a thrown error', thrown.text, 'Evaluation threw:')
  contains('evaluate quotes the description', thrown.text, 'TypeError: cannot read x')
  contains('evaluate gives the throw site', thrown.text, 'app.example/app.js:11:3')
  const objectResult = await layer.handle('browser_console_eval', { expression: 'Symbol("x")' })
  contains('non-serialisable results are described', objectResult.text, 'not JSON-serialisable')
  check('attach happened once', api.calls.filter((c) => c[0] === 'attach').length === 1)
  check('domains were enabled', api.enabled.has('Network.enable') && api.enabled.has('DOM.enable'), [...api.enabled].join(','))
  contains('the DevTools conflict is announced', logs.join('\n'), "Chrome cannot open its own DevTools on this tab")

  const logs2 = await layer.handle('browser_console_logs', {})
  contains('console is empty before events', logs2.text, 'No console entries recorded')
  api.emit(31, 'Runtime.consoleAPICalled', { type: 'warning', args: [{ type: 'string', value: 'deprecated api' }], stackTrace: { callFrames: [{ url: 'https://app.example/app.js', lineNumber: 41 }] } })
  api.emit(31, 'Runtime.exceptionThrown', { exceptionDetails: { text: 'Uncaught', url: 'https://app.example/app.js', lineNumber: 7, exception: { description: 'ReferenceError: foo is not defined' } } })
  api.emit(31, 'Log.entryAdded', { entry: { level: 'error', text: 'Failed to load resource: 404', url: 'https://app.example/slow.js', lineNumber: 0, source: 'network' } })
  const logs3 = await layer.handle('browser_console_logs', {})
  contains('console entries are numbered', logs3.text, '[1] warning: deprecated api')
  contains('exceptions are folded in', logs3.text, '[2] exception: ReferenceError: foo is not defined')
  contains('log entries from other domains are folded in', logs3.text, '[3] error: Failed to load resource: 404')
  const errorsOnly = await layer.handle('browser_console_logs', { level: 'error' })
  contains('level filter maps error to exception', errorsOnly.text, '[2] exception')
  check('level filter drops the warning', !errorsOnly.text.includes('[1] warning'), errorsOnly.text)
  const after = await layer.handle('browser_console_logs', { sinceIndex: 2 })
  check('sinceIndex pages forward', after.text.includes('[3] error') && !after.text.includes('[1] warning'), after.text)

  const release = await layer.handle('browser_console_release', {})
  contains('object groups are released', release.text, 'Released the console object group "piba-devtools"')
}

{
  const api = createFakeDebugger()
  const layer = newLayer(api)
  const read = await layer.handle('browser_devtools_elements', { index: 7 })
  contains('element identity is rendered', read.text, 'Element: button#go.primary.big (element [7])')
  contains('outerHTML is rendered', read.text, '<button id="go" class="primary big" data-state="idle">Go</button>')
  contains('computed style is rendered', read.text, 'display: inline-block')
  contains('matched rules are rendered', read.text, '.primary  [regular]')
  contains('matched declarations are rendered', read.text, 'background: #0a7')
  contains('attributes are rendered', read.text, 'data-state = "idle"')
  contains('the box model is rendered', read.text, 'content 10,20 to 110,60 (100x40)')

  const styled = await layer.handle('browser_devtools_set_element_style', { index: 7, properties: [{ name: 'background-color', value: 'red', important: true }, { name: 'display', value: '' }] })
  contains('inline style edit reports the written style', styled.text, 'style = background-color: red !important')
  const call = api.calls.find((c) => c[0] === 'Runtime.callFunctionOn')
  check('inline edits go through callFunctionOn', call !== undefined, JSON.stringify(api.calls.map((c) => c[0])))

  const ruleMode = await layer.handle('browser_devtools_set_element_style', { index: 7, mode: 'rule', properties: [{ name: 'background', value: '#000' }] })
  contains('rule mode edits the stylesheet rule', ruleMode.text, 'Edited the stylesheet rule ".primary"')

  const forbidden = await errorOf(layer.handle('browser_devtools_set_element_attribute', { index: 7, name: 'src', value: 'https://evil.example/x.js' }))
  check('script-capable attributes are refused', forbidden?.code === 'attribute-forbidden', forbidden?.message)
  contains('the refusal points at console eval', forbidden.message, 'browser_console_eval')
  const nonce = await errorOf(layer.handle('browser_devtools_set_element_attribute', { index: 7, name: 'nonce', value: 'x' }))
  check('nonce is refused outright', nonce?.code === 'attribute-forbidden', nonce?.message)

  const written = await layer.handle('browser_devtools_set_element_attribute', { index: 7, name: 'data-state', value: 'queued' })
  contains('an allowed attribute is written', written.text, 'data-state = "queued"')
  contains('the previous value is reported', written.text, 'was: "idle"')
  const readBack = await layer.handle('browser_devtools_set_element_attribute', { index: 7, name: 'data-state' })
  contains('omitting value reads the attribute', readBack.text, 'Read data-state on button#go.primary.big')
  const removed = await layer.handle('browser_devtools_set_element_attribute', { index: 12, name: 'href', remove: true })
  contains('remove deletes it', removed.text, 'Removed href on a')

  const missing = await errorOf(layer.handle('browser_devtools_elements', { index: 999 }))
  check('a stale handle is a clear error', missing?.code === 'element-not-found', missing?.message)
  contains('the stale-handle advice is given', missing.message, 'Run browser_snapshot again')
  const both = await errorOf(layer.handle('browser_devtools_elements', {}))
  check('a locator is required', both?.code === 'bad-args', both?.message)
}

{
  const api = createFakeDebugger()
  const layer = newLayer(api)
  // Frames: an iframe handle [1002] must be evaluated in the iframe's context.
  api.emit(31, 'Runtime.executionContextCreated', { context: { id: 1, origin: 'https://app.example', name: '', uniqueId: 'u0', auxData: { isDefault: true, frameId: '0', type: 'default' } } })
  api.emit(31, 'Runtime.executionContextCreated', { context: { id: 2, origin: 'https://inner.example', name: '', uniqueId: 'u1', auxData: { isDefault: true, frameId: 'CFF4', type: 'default' } } })
  DOC.elements.push({ handle: '2', tag: 'input', attrs: { name: 'q' }, outer: '<input name="q">', box: { content: [0, 0, 10, 0, 10, 10, 0, 10], width: 10, height: 10 } })
  const iframeRead = await layer.handle('browser_devtools_elements', { index: 1002 })
  contains('an iframe handle is resolved in its frame', iframeRead.text, 'input (element [1002])')
  const frameCall = api.calls.filter((c) => c[0] === 'Runtime.evaluate').at(-1)
  check('the iframe context id was used', frameCall?.[2]?.contextId === 2, JSON.stringify(frameCall?.[2]))
  const badFrame = await errorOf(layer.handle('browser_console_eval', { expression: '1+1', frame: 4 }))
  check('a missing frame is reported', badFrame?.code === 'frame-not-found', badFrame?.message)
}

{
  const api = createFakeDebugger()
  const layer = newLayer(api)
  const before = await layer.handle('browser_devtools_network', { action: 'status' })
  contains('status before attach does not attach', before.text, 'not attached to tab 31')
  check('status did not attach', api.attached.size === 0)

  // Chrome only delivers Network.* to a debugger that enabled the domain, so the
  // capture store stays empty until capture has been started.
  const started = await layer.handle('browser_devtools_network', { action: 'start' })
  contains('start attaches and reports the tally', started.text, 'Capture start: attached to tab 31')
  check('start attached the debugger', api.attached.has(31))

  api.emit(31, 'Network.requestWillBeSent', { requestId: 'r1', frameId: '0', timestamp: 1, type: 'XHR', request: { url: 'https://app.example/api/report?id=42', method: 'GET', headers: { accept: 'application/json', authorization: 'Bearer abc.def' } } })
  api.emit(31, 'Network.responseReceived', { requestId: 'r1', type: 'XHR', response: { url: 'https://app.example/api/report?id=42', status: 200, statusText: 'OK', headers: { 'content-type': 'application/json', 'set-cookie': 'sid=super-secret-value' }, mimeType: 'application/json' } })
  api.emit(31, 'Network.dataReceived', { requestId: 'r1', dataLength: 260, encodedDataLength: 260 })
  api.emit(31, 'Network.loadingFinished', { requestId: 'r1', timestamp: 2, encodedDataLength: 260 })
  api.emit(31, 'Network.requestWillBeSent', { requestId: 'r2', frameId: '0', timestamp: 3, type: 'XHR', request: { url: 'https://app.example/api/session/login', method: 'POST', headers: { 'content-type': 'application/json' }, postData: '{"user":"fqq","password":"hunter2"}' } })
  api.emit(31, 'Network.responseReceived', { requestId: 'r2', type: 'XHR', response: { url: 'https://app.example/api/session/login', status: 401, statusText: 'Unauthorized', headers: { 'content-type': 'application/json' }, mimeType: 'application/json' } })
  api.emit(31, 'Network.loadingFinished', { requestId: 'r2', timestamp: 4, encodedDataLength: 120 })
  api.emit(31, 'Network.requestWillBeSent', { requestId: 'r3', frameId: '0', timestamp: 5, type: 'Script', request: { url: 'https://app.example/slow.js', method: 'GET', headers: {} } })
  api.emit(31, 'Network.loadingFailed', { requestId: 'r3', type: 'Script', timestamp: 6, errorText: 'net::ERR_ABORTED', canceled: false })

  const status = await layer.handle('browser_devtools_network', { action: 'status' })
  contains('status counts the recorded requests', status.text, 'requests recorded: 3')
  contains('status tallies CDP events', status.text, 'Network.requestWillBeSent=3')
  contains('the conflict warning is repeated', status.text, 'Chrome cannot open its own DevTools')

  const listed = await layer.handle('browser_devtools_list_requests', {})
  contains('list numbers requests from 1', listed.text, '[1] GET https://app.example/api/report?id=42 -> 200 XHR 260B')
  contains('list shows a failure', listed.text, '[3] GET https://app.example/slow.js -> net::ERR_ABORTED Script')
  const filtered = await layer.handle('browser_devtools_list_requests', { urlPattern: '/report' })
  check('urlPattern filters', filtered.text.includes('[1]') && !filtered.text.includes('[2]'), filtered.text)
  const byStatus = await layer.handle('browser_devtools_list_requests', { statusMin: 400 })
  contains('statusMin filters', byStatus.text, '[2] POST https://app.example/api/session/login -> 401')
  check('statusMin drops the 200', !byStatus.text.includes('-> 200'), byStatus.text)
  const failed = await layer.handle('browser_devtools_list_requests', { failedOnly: true })
  contains('failedOnly keeps failures', failed.text, 'net::ERR_ABORTED')
  const paged = await layer.handle('browser_devtools_list_requests', { sinceIndex: 2 })
  check('sinceIndex pages forward', paged.text.includes('[3]') && !paged.text.includes('[1]'), paged.text)

  const detail = await layer.handle('browser_devtools_get_request', { index: 1 })
  contains('detail prints the request line', detail.text, 'GET https://app.example/api/report?id=42')
  contains('detail prints the status', detail.text, 'status: 200 OK')
  contains('detail redacts set-cookie', detail.text, `set-cookie: ${REDACTED}`)
  contains('detail redacts authorization', detail.text, `authorization: ${REDACTED}`)
  const open = await layer.handle('browser_devtools_get_request', { index: 1, includeSensitiveHeaders: true })
  contains('opt-in returns the credential headers', open.text, 'sid=super-secret-value')
  contains('opt-in returns the bearer token', open.text, 'Bearer abc.def')
  const body = await layer.handle('browser_devtools_get_request', { index: 1, includeBody: true })
  contains('includeBody prints the parsed body', body.text, '"rows": 7')

  const loginBody = await layer.handle('browser_devtools_request_body', { index: 2, kind: 'response' })
  contains('a credential url body is redacted', loginBody.text, REDACTED)
  contains('the redaction explains itself', loginBody.text, 'credential endpoint')
  const loginOpen = await layer.handle('browser_devtools_request_body', { index: 2, kind: 'request', includeSensitiveBody: true })
  contains('a credential url payload needs the opt-in', loginOpen.text, 'hunter2')
  const plainBody = await layer.handle('browser_devtools_request_body', { index: 1 })
  contains('an ordinary response body is returned', plainBody.text, '"rows": 7')
  const noBody = await errorOf(layer.handle('browser_devtools_request_body', { index: 3 }))
  check('a failed request reports no body', noBody?.code === 'body-empty', noBody?.message)
  contains('and says so in plain words', noBody.message, 'has an empty body')
  const stale = await errorOf(layer.handle('browser_devtools_get_request', { index: 99 }))
  check('an unknown index is reported as stale', stale?.code === 'request-not-found' && /capture generation 1/.test(stale.message), stale?.message)

  api.emit(31, 'Page.frameNavigated', { frame: { id: '0', url: 'https://app.example/other' } })
  const afterNav = await errorOf(layer.handle('browser_devtools_get_request', { index: 1 }))
  check('a top-frame navigation invalidates indices', afterNav?.code === 'request-not-found' && /capture generation 2/.test(afterNav.message), afterNav?.message)

  const stopped = await layer.handle('browser_devtools_network', { action: 'stop' })
  contains('stop reports the capture it drops', stopped.text, 'capture generation 2')
  contains('stop warns the indices are gone', stopped.text, 'no longer valid')
  check('stop detached', api.attached.size === 0)
}

{
  const api = createFakeDebugger()
  const layer = newLayer(api, { maxChars: 400 })
  const long = await layer.handle('browser_console_eval', { expression: 'JSON.stringify', maxChars: 4000 })
  check('the per-call result is capped by the layer budget', long.text.length < 4000, String(long.text.length))
}

{
  const api = createFakeDebugger()
  const layer = newLayer(api)
  await layer.handle('browser_console_eval', { expression: '1+1' })
  await layer.revoke()
  const revoked = await errorOf(layer.handle('browser_console_logs', {}))
  check('revoke refuses further calls', revoked?.code === 'devtools-unavailable', revoked?.message)
  check('revoke detached', api.attached.size === 0)
  layer.resume()
  const again = await layer.handle('browser_console_logs', {})
  contains('resume accepts calls again', again.text, 'No console entries recorded')
  api.detachExternally(31, 'target_closed')
  check('an external detach is logged', logs.some((line) => line.includes('debugger detached from tab 31 (target_closed)')), logs.slice(-3).join(' | '))
  const unsupported = createDevToolsLayer({ debuggerApi: undefined, resolveTab: async () => target })
  const gone = await errorOf(unsupported.handle('browser_console_eval', { expression: '1' }))
  check('a browser without chrome.debugger says so', gone?.code === 'devtools-unavailable' && /no chrome.debugger/.test(gone.message), gone?.message)
}

{
  const api = createFakeDebugger()
  const layer = newLayer(api)
  const url = 'https://app.example/reports'
  const mouse = () => api.calls.filter((c) => c[0] === 'Input.dispatchMouseEvent')
  const keys = () => api.calls.filter((c) => c[0] === 'Input.dispatchKeyEvent')

  const noDebugger = createDevToolsLayer({ debuggerApi: undefined, resolveTab: async () => target })
  const unsupported = await errorOf(noDebugger.trustedInput(31, url, { kind: 'click', x: 1, y: 2 }))
  check('trusted input needs chrome.debugger', unsupported?.code === 'devtools-unavailable' && /no chrome.debugger/.test(unsupported.message), unsupported?.message)
  const guarded = await errorOf(layer.trustedInput(31, 'chrome://extensions/', { kind: 'click', x: 1, y: 2 }))
  check('trusted input refuses a chrome:// tab', guarded?.code === 'devtools-unavailable', guarded?.message)
  check('trusted input attached nothing', api.attached.size === 0)

  const clicked = await layer.trustedInput(31, url, { kind: 'click', x: 320, y: 240 })
  contains('a default click is reported', clicked.text, 'trusted click dispatched (left, 1 click(s)) at 320,240')
  check('the Input domain was enabled', api.enabled.has('Input.enable'))
  let presses = mouse().filter((c) => c[2].type !== 'mouseWheel')
  check('click presses then releases', presses.length === 2 && presses[0][2].type === 'mousePressed' && presses[1][2].type === 'mouseReleased', JSON.stringify(presses.map((c) => c[2].type)))
  check('the default click is a single left click at the point', presses[0][2].button === 'left' && presses[0][2].clickCount === 1 && presses[0][2].x === 320 && presses[0][2].y === 240 && presses[1][2].button === 'left' && presses[1][2].clickCount === 1, JSON.stringify(presses[0][2]))

  const doubled = await layer.trustedInput(31, url, { kind: 'click', x: 10, y: 20, button: 'middle', clicks: 2 })
  contains('a modified click reports its button and count', doubled.text, 'trusted click dispatched (middle, 2 click(s)) at 10,20')
  presses = mouse().filter((c) => c[2].type !== 'mouseWheel')
  check('the button and click count reach CDP', presses[2][2].button === 'middle' && presses[2][2].clickCount === 2 && presses[3][2].button === 'middle' && presses[3][2].clickCount === 2, JSON.stringify(presses[2][2]))

  const typed = await layer.trustedInput(31, url, { kind: 'type', text: 'hello' })
  contains('typing is reported', typed.text, 'trusted typing dispatched')
  const inserts = api.calls.filter((c) => c[0] === 'Input.insertText')
  check('typing inserts the text once', inserts.length === 1 && inserts[0][2].text === 'hello', JSON.stringify(inserts.map((c) => c[2])))

  const pressed = await layer.trustedInput(31, url, { kind: 'press', key: 'a', code: 'KeyA', vk: 65, modifiers: ['shift'], repeat: 2 })
  contains('a key press is reported', pressed.text, 'trusted key press dispatched')
  check('two presses dispatch four key events', keys().length === 4, String(keys().length))
  const down = keys()[0][2]
  check('a printable char is typed as text', down.type === 'keyDown' && down.text === 'a' && down.unmodifiedText === 'a', JSON.stringify(down))
  check('the virtual key code and shift mask are sent', down.code === 'KeyA' && down.windowsVirtualKeyCode === 65 && down.nativeVirtualKeyCode === 65 && down.modifiers === 8, JSON.stringify(down))
  check('each keyDown is followed by a keyUp', keys()[1][2].type === 'keyUp' && keys()[2][2].type === 'keyDown' && keys()[3][2].type === 'keyUp', JSON.stringify(keys().map((c) => c[2].type)))

  const entered = await layer.trustedInput(31, url, { kind: 'press', key: 'Enter', code: 'Enter', vk: 13, modifiers: ['ctrl', 'alt'] })
  const raw = keys().at(-2)[2]
  check('a named key is a raw key event', raw.type === 'rawKeyDown' && raw.text === undefined, JSON.stringify(raw))
  check('enter keeps its virtual key code', raw.key === 'Enter' && raw.windowsVirtualKeyCode === 13 && raw.nativeVirtualKeyCode === 13, JSON.stringify(raw))
  check('ctrl and alt combine into mask 3', raw.modifiers === 3, String(raw.modifiers))

  const scrolled = await layer.trustedInput(31, url, { kind: 'scroll', x: 400, y: 300, deltaX: 0, deltaY: 10000000, direction: 'bottom' })
  const wheels = mouse().filter((c) => c[2].type === 'mouseWheel')
  check('scroll dispatches one mouseWheel', wheels.length === 1 && wheels[0][2].x === 400 && wheels[0][2].y === 300 && wheels[0][2].deltaX === 0 && wheels[0][2].deltaY === 10000000, JSON.stringify(wheels.map((c) => c[2])))
  contains('scroll reports the direction', scrolled.text, 'trusted scroll dispatched (bottom')

  const unknown = await errorOf(layer.trustedInput(31, url, { kind: 'tap' }))
  check('an unknown kind is a bad arg', unknown?.code === 'bad-args', unknown?.message)

  await layer.revoke()
  const refused = await errorOf(layer.trustedInput(31, url, { kind: 'type', text: 'x' }))
  check('revoked trusted input is refused', refused?.code === 'devtools-unavailable' && /revoked/.test(refused.message), refused?.message)
  layer.allowOnce()
  const allowed = await layer.trustedInput(31, url, { kind: 'type', text: 'once' })
  contains('an allowOnce grant lets one call through', allowed.text, 'trusted typing dispatched')
  const refusedAgain = await errorOf(layer.trustedInput(31, url, { kind: 'type', text: 'x' }))
  check('a second call after one grant is refused', refusedAgain?.code === 'devtools-unavailable', refusedAgain?.message)
}

console.log(`\n${checks} checks, ${failures} failures`)
if (failures > 0) process.exitCode = 1
