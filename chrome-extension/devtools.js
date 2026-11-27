/**
 * Developer tools over chrome.debugger: the high-privilege half of this
 * extension. One debugger session per tab, CDP events folded into a network
 * store and a console store, and the nine model-facing operations
 * implemented as text-producing handlers.
 *
 * The Chrome debugger API is injected, so the whole layer is testable against
 * a scripted debugger surface (see scripts/devtools-unit.mjs).
 *
 * Consent is NOT checked here: the background worker owns the approval gate
 * (a prompt per call unless the user allowed developer tools), and a second
 * hard gate in this layer would make that prompt unreachable.
 *
 * @module
 */

/** CDP protocol version requested from chrome.debugger. */
const CDP_VERSION = '1.3'

/** Domains enabled on attach. Network capture needs Page + Network; elements need DOM + CSS; trusted input needs Input. */
export const DEVTOOLS_DOMAINS = ['Page', 'DOM', 'CSS', 'Runtime', 'Network', 'Log', 'Input']

/** Default output budget for one developer-tools result. */
export const DEFAULT_DEVTOOLS_OUTPUT_CHARS = 24000

/** Response/request body bytes fetched per call; Chrome's own buffers are bounded. */
const BODY_CHAR_CAP = 65536

/** How many captured requests / console entries one tab keeps. */
const REQUEST_RING = 500
const CONSOLE_RING = 300

/** Attribute names that must never be written from here. */
const FORBIDDEN_ATTRS = new Set(['srcdoc', 'nonce', 'csp-nonce'])

/** Attributes that change what the page fetches or executes. */
const SCRIPT_ATTRS = /^(on[a-z]+|src|srcset|href|action|formaction|data|ping|xlink:href)$/i

/** Computed styles reported when the caller does not name any. */
const DEFAULT_STYLE_PROPS = ['display', 'position', 'width', 'height', 'margin', 'padding', 'color', 'background-color', 'font-size', 'font-weight', 'border', 'opacity', 'overflow', 'z-index']

/** Header names whose values stay out of the model's view unless asked for. */
const SENSITIVE_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'cookie2', 'set-cookie', 'set-cookie2', 'x-api-key', 'api-key', 'x-auth-token', 'auth-token', 'password', 'x-csrf-token', 'x-xsrf-token'])

/** URLs that look like credential endpoints: bodies stay hidden unless asked for. */
const SENSITIVE_BODY_URL = /(?:^|[^a-z])(auth|login|logout|signin|sign-in|signup|register|oauth|token|session|password|passwd|credential|apikey|api-key)(?:[^a-z]|$)/i

/** What a redacted value looks like. */
export const REDACTED = '[redacted]'

/** Pages chrome.debugger refuses, by URL scheme. */
const UNDEBUGGABLE_SCHEME = /^(chrome|chrome-untrusted|devtools|edge|brave|about|view-source):/i

/**
 * Why a page cannot be debugged, or undefined when it can.
 * @param {string|undefined} url - the controlled tab's URL.
 * @returns {string|undefined} a user-facing explanation.
 */
export function undebuggableReason(url) {
  if (url === undefined || url === '') return undefined
  const scheme = UNDEBUGGABLE_SCHEME.exec(url)?.[1]
  if (scheme === undefined) return undefined
  return `This page cannot be debugged: chrome.debugger refuses ${scheme}: pages. Switch the controlled tab to a normal http(s) page and retry.`
}

/** An error carrying the code the bridge reports back to pi. */
export class DevToolsError extends Error {
  /**
   * @param {string} code - machine-readable failure code.
   * @param {string} message - what the model should read.
   */
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/**
 * @param {{
 *   debuggerApi: object,
 *   log: (where: string, message: string, level?: string) => void,
 *   resolveTab: () => Promise<{tabId: number, url?: string, title?: string}|undefined>,
 *   handleAttr?: string,
 *   maxChars?: number,
 *   onStateChange?: (state: object) => void,
 * }} options - dependencies; debuggerApi and resolveTab are injected so the layer is testable.
 * @returns {{supported: () => boolean, state: () => object, handle: (name: string, args: object, tabArg?: number) => Promise<{text: string}>, trustedInput: (tabId: number, url: string|undefined, payload: object) => Promise<{text: string}>, releaseTab: (tabId: number) => void, revoke: () => Promise<void>, resume: () => void, prewarm: (tabId: number) => Promise<void>}} the layer.
 */
export function createDevToolsLayer(options) {
  const api = options.debuggerApi
  const log = options.log ?? (() => {})
  const maxChars = options.maxChars ?? DEFAULT_DEVTOOLS_OUTPUT_CHARS
  const handleAttr = options.handleAttr ?? 'data-piba-el'
  const sessions = new Map()
  let revoked = false
  /** Approvals that let exactly one call through while the setting stays off. */
  let allowOnceGrants = 0
  let failure = undefined

  const supported = () => api !== undefined && typeof api.attach === 'function' && typeof api.sendCommand === 'function'

  /**
   * @param {string} code - failure code.
   * @param {string} message - model-facing text.
   * @returns {never}
   */
  function fail(code, message) {
    failure = message
    notify()
    throw new DevToolsError(code, message)
  }

  function notify() {
    if (options.onStateChange !== undefined) options.onStateChange(state())
  }

  function state() {
    const open = [...sessions.values()].filter((session) => session.attached)
    return {
      supported: supported(),
      attached: open.length > 0,
      tabId: open.length === 0 ? undefined : open[0].tabId,
      captures: open.map((session) => ({ tabId: session.tabId, requests: session.requests.length, console: session.console.length, generation: session.generation })),
      ...(failure === undefined ? {} : { error: failure }),
    }
  }

  // ---------------------------------------------------------------- sessions

  /**
   * Attach, or return the live session for a tab.
   * @param {number} tabId - the tab to debug.
   * @param {string|undefined} url - its URL, used for the chrome:// guard.
   * @returns {Promise<object>} the session.
   */
  async function sessionFor(tabId, url) {
    const blocked = undebuggableReason(url)
    if (blocked !== undefined) fail('devtools-unavailable', blocked)
    const existing = sessions.get(tabId)
    if (existing !== undefined && existing.attached) return existing
    const session = existing ?? newSession(tabId)
    sessions.set(tabId, session)
    try {
      await api.attach({ tabId }, CDP_VERSION)
    } catch (error) {
      sessions.delete(tabId)
      fail('devtools-attach-failed', `Could not attach the debugger to tab ${tabId}: ${messageOf(error)}. Another debugger or DevTools panel may hold this tab - close it and retry.`)
    }
    session.attached = true
    log('devtools', `attached the debugger to tab ${tabId}`)
    for (const domain of DEVTOOLS_DOMAINS) {
      try {
        await send(tabId, `${domain}.enable`)
        session.domains.add(domain)
      } catch (error) {
        log('devtools', `${domain}.enable failed: ${messageOf(error)}`, 'warn')
      }
    }
    // A debugger session is what makes Chrome's own DevTools unusable on the
    // same tab, so say so once, where the user will see it.
    log('devtools', 'while the debugger is attached Chrome cannot open its own DevTools on this tab', 'warn')
    notify()
    return session
  }

  /**
   * @param {number} tabId - the tab the session belongs to.
   * @returns {object} a fresh, empty session record.
   */
  function newSession(tabId) {
    return {
      tabId,
      attached: false,
      domains: new Set(),
      contexts: new Map(),
      requests: [],
      requestById: new Map(),
      requestSeq: 0,
      console: [],
      consoleSeq: 0,
      generation: 1,
      events: {},
      navEvents: {},
    }
  }

  /**
   * @param {number} tabId - the tab to command.
   * @param {string} method - CDP method.
   * @param {object} [params] - CDP parameters.
   * @returns {Promise<any>} the CDP result.
   */
  async function send(tabId, method, params = {}) {
    try {
      return await api.sendCommand({ tabId }, method, params)
    } catch (error) {
      throw new DevToolsError('devtools-command-failed', `${method} failed: ${messageOf(error)}`)
    }
  }

  if (supported()) {
    api.onEvent.addListener((source, method, params) => {
      const session = sessions.get(source.tabId)
      if (session === undefined || !session.attached) return
      foldEvent(session, method, params)
    })
    api.onDetach.addListener((source, reason) => {
      const session = sessions.get(source.tabId)
      if (session === undefined) return
      session.attached = false
      log('devtools', `debugger detached from tab ${source.tabId} (${reason})`, 'warn')
      notify()
    })
  }

  /**
   * Fold one CDP event into the session's stores.
   * @param {object} session - the owning session.
   * @param {string} method - CDP event name.
   * @param {any} params - event payload.
   * @returns {void}
   */
  function foldEvent(session, method, params) {
    session.events[method] = (session.events[method] ?? 0) + 1
    if (method === 'Runtime.executionContextCreated') {
      const info = params?.context
      if (info !== undefined) session.contexts.set(String(info.auxData?.frameId ?? ''), { contextId: info.id, uniqueId: info.uniqueId, origin: info.origin, name: info.name, isDefault: info.auxData?.isDefault === true })
      return
    }
    if (method === 'Runtime.executionContextDestroyed') {
      const id = params?.executionContextId
      for (const [frameId, ctx] of session.contexts) if (ctx.contextId === id) session.contexts.delete(frameId)
      return
    }
    if (method === 'Page.frameNavigated' && params?.frame?.parentId === undefined) {
      // A new top-level document makes every captured index stale.
      clearCapture(session)
      return
    }
    if (method.startsWith('Network.')) {
      const kind = method.slice('Network.'.length)
      session.navEvents[kind] = (session.navEvents[kind] ?? 0) + 1
      ingestNetwork(session, method, params)
      return
    }
    if (method === 'Runtime.consoleAPICalled') {
      pushConsole(session, {
        level: params?.type === 'log' ? 'log' : String(params?.type ?? 'log'),
        text: (params?.args ?? []).map(describeObject).join(' '),
        url: params?.stackTrace?.callFrames?.[0]?.url,
        line: params?.stackTrace?.callFrames?.[0]?.lineNumber,
      })
      return
    }
    if (method === 'Runtime.exceptionThrown') {
      pushConsole(session, {
        level: 'exception',
        text: String(params?.exceptionDetails?.exception?.description ?? params?.exceptionDetails?.text ?? 'uncaught exception'),
        url: params?.exceptionDetails?.url,
        line: params?.exceptionDetails?.lineNumber,
      })
      return
    }
    if (method === 'Log.entryAdded') {
      const entry = params?.entry ?? {}
      pushConsole(session, { level: String(entry.level ?? 'log'), text: String(entry.text ?? ''), url: entry.url, line: entry.lineNumber, source: entry.source })
    }
  }

  /**
   * @param {object} session - the owning session.
   * @param {{level: string, text: string, url?: string, line?: number, source?: string}} entry - what was logged.
   * @returns {void}
   */
  function pushConsole(session, entry) {
    session.console.push({ index: ++session.consoleSeq, at: Date.now(), ...entry })
    if (session.console.length > CONSOLE_RING) session.console.splice(0, session.console.length - CONSOLE_RING)
  }

  /**
   * @param {object} session - the session whose capture is dropped.
   * @returns {void}
   */
  function clearCapture(session) {
    session.requests = []
    session.requestById.clear()
    session.requestSeq = 0
    session.generation += 1
  }

  /**
   * Reduce Network.* events into one entry per request.
   * @param {object} session - the owning session.
   * @param {string} method - CDP event name.
   * @param {any} params - event payload.
   * @returns {void}
   */
  function ingestNetwork(session, method, params) {
    const id = params?.requestId
    if (id === undefined) return
    if (method === 'Network.requestWillBeSent') {
      const entry = {
        requestId: id,
        index: ++session.requestSeq,
        url: String(params?.request?.url ?? ''),
        method: String(params?.request?.method ?? 'GET'),
        resourceType: params?.type ?? 'Other',
        requestHeaders: params?.request?.headers ?? {},
        hasPostData: params?.request?.hasPostData === true || params?.request?.postData !== undefined,
        postData: params?.request?.postData,
        initiator: params?.initiator?.type === 'script' ? `script @ ${String(params?.initiator?.stack?.callFrames?.[0]?.url ?? '?')}` : String(params?.initiator?.type ?? 'other'),
        startedAt: Date.now(),
        timestamp: params?.timestamp,
        status: undefined,
        statusText: undefined,
        responseHeaders: undefined,
        mimeType: undefined,
        fromServiceWorker: params?.frameId === undefined,
        encodedDataLength: 0,
        dataLength: 0,
        failed: undefined,
        finishedAt: undefined,
      }
      session.requests.push(entry)
      session.requestById.set(id, entry)
      if (session.requests.length > REQUEST_RING) {
        const dropped = session.requests.splice(0, session.requests.length - REQUEST_RING)
        for (const item of dropped) if (item.requestId !== undefined) session.requestById.delete(item.requestId)
      }
      return
    }
    const entry = session.requestById.get(id)
    if (entry === undefined) return
    if (method === 'Network.responseReceived') {
      entry.status = params?.response?.status
      entry.statusText = params?.response?.statusText
      entry.responseHeaders = params?.response?.headers ?? {}
      entry.mimeType = params?.response?.mimeType
    } else if (method === 'Network.dataReceived') {
      entry.dataLength += Number(params?.dataLength ?? 0)
      entry.encodedDataLength += Number(params?.encodedDataLength ?? 0)
    } else if (method === 'Network.loadingFinished') {
      entry.encodedDataLength = Number(params?.encodedDataLength ?? entry.encodedDataLength)
      entry.finishedAt = Date.now()
    } else if (method === 'Network.loadingFailed') {
      entry.failed = params?.blockedReason !== undefined ? `blocked (${params.blockedReason})` : String(params?.errorText ?? 'failed')
      entry.finishedAt = Date.now()
    }
  }

  // ----------------------------------------------------------------- locators

  /**
   * Resolve an element to a CDP nodeId. Our snapshot numbers are rebased per
   * frame ([1001] is frame 1), so an index also names its frame.
   * @param {object} session - the tab session.
   * @param {{selector?: string, index?: number, frame?: number}} args - the locator arguments.
   * @returns {Promise<{nodeId: number, frameId: string, what: string}>} the resolved node.
   */
  async function resolveNode(session, args) {
    const rawIndex = typeof args.index === 'number' ? args.index : undefined
    let frame = typeof args.frame === 'number' ? args.frame : 0
    let wanted = rawIndex
    if (rawIndex !== undefined && rawIndex >= 1000) {
      frame = Math.floor(rawIndex / 1000)
      wanted = rawIndex % 1000
    }
    if (wanted === undefined && (typeof args.selector !== 'string' || args.selector.trim() === '')) {
      fail('bad-args', 'Give exactly one of selector or index so the target element is unambiguous.')
    }
    const expression = wanted !== undefined
      ? `document.querySelector('[${handleAttr}="${wanted}"]') || document.querySelector('[${handleAttr}="${rawIndex}"]')`
      : `document.querySelector(${JSON.stringify(args.selector)})`
    const evaluated = await send(session.tabId, 'Runtime.evaluate', {
      expression: `(() => { const el = ${expression}; return el instanceof Element ? el : undefined })()`,
      ...(await contextArgs(session, frame)),
      objectGroup: 'piba-devtools',
    })
    if (evaluated?.result?.subtype !== 'node' && evaluated?.result?.type !== 'object') {
      const where = wanted !== undefined ? `element [${rawIndex}]` : `selector ${args.selector}`
      fail('element-not-found', `No ${where} in this document. Run browser_snapshot again: page changes drop handles, and index ${rawIndex ?? ''} may belong to another frame.`)
    }
    // The DOM agent only answers for nodes it has tracked. DOM.requestNode on its
    // own can hand back an id that DOM.describeNode then rejects with "Could not
    // find node with given id", so seed the document and resolve through the
    // backend node id, which the agent can always push into its own tree.
    await send(session.tabId, 'DOM.getDocument', { depth: 0 }).catch(() => ({}))
    let nodeId = 0
    const describedByObject = await send(session.tabId, 'DOM.describeNode', { objectId: evaluated.result.objectId }).catch(() => ({}))
    const backendNodeId = describedByObject?.node?.backendNodeId
    if (typeof backendNodeId === 'number') {
      const pushed = await send(session.tabId, 'DOM.pushNodesByBackendIdsToFrontend', { backendNodeIds: [backendNodeId] }).catch(() => ({}))
      nodeId = typeof pushed?.nodeIds?.[0] === 'number' ? pushed.nodeIds[0] : 0
    }
    if (nodeId === 0) {
      const fell = await send(session.tabId, 'DOM.requestNode', { objectId: evaluated.result.objectId }).catch(() => ({}))
      nodeId = typeof fell?.nodeId === 'number' ? fell.nodeId : 0
    }
    if (nodeId === 0) {
      const nowhere = wanted !== undefined ? `element [${rawIndex}]` : `selector ${args.selector}`
      fail('devtools-command-failed', `The debugger found the ${nowhere} in the page but could not get a DOM node id for it: DOM.getDocument, DOM.pushNodesByBackendIdsToFrontend and DOM.requestNode all came back empty. The page may have re-rendered: run browser_snapshot again and retry.`)
    }
    return {
      nodeId,
      objectId: evaluated.result.objectId,
      frameId: String(currentFrameId(session, frame)),
      what: wanted !== undefined ? `element [${rawIndex}]` : `selector ${args.selector}`,
    }
  }

  /**
   * Runtime.evaluate extras for one snapshot frame. Frames are numbered the way
   * the frame tree lists them (0 = top document), which is the same DOM order
   * browser_snapshot uses for its [1001]-style handle bands.
   * @param {object} session - the tab session.
   * @param {number} frame - the snapshot frame number (0 = top).
   * @returns {Promise<object>} extras for Runtime.evaluate, empty when the top
   *   document's context is the implicit one.
   */
  async function contextArgs(session, frame) {
    if (frame === 0) {
      const top = session.contexts.get('0')
      return top === undefined ? {} : { contextId: top.contextId }
    }
    const tree = await send(session.tabId, 'Page.getFrameTree')
    const frames = []
    walk(tree?.frameTree)
    if (frame > frames.length) {
      fail('frame-not-found', `frame ${frame} does not exist: this page has ${frames.length + 1} frame(s). Use frame 0 for the top document, or the frame number browser_snapshot reported.`)
    }
    const target = frames[frame - 1]
    // walk() collects frame objects, so the CDP id is target.id; contexts are keyed
    // by the same id (auxData.frameId), which is what a real browser reports.
    const context = session.contexts.get(String(target.id))
    if (context === undefined) {
      const known = [...session.contexts.keys()].join(', ') || 'none'
      fail('context-not-found', `frame ${frame} (${shortUrl(target.url ?? '')}, CDP id ${target.id}) has no JavaScript context yet. Contexts the debugger knows: ${known}. Reload the frame (browser_reload) or work in frame 0.`)
    }
    return { contextId: context.contextId }

    /**
     * @param {any} node - a frame-tree node.
     * @returns {void}
     */
    function walk(node) {
      for (const child of node?.childFrames ?? []) {
        frames.push(child.frame)
        walk(child)
      }
    }
  }

  /**
   * @param {object} session - the tab session.
   * @param {number} frame - the snapshot frame number.
   * @returns {string} the CDP frame id the context belongs to.
   */
  function currentFrameId(session, frame) {
    if (frame === 0) return '0'
    const ids = [...session.contexts.keys()].filter((id) => id !== '0')
    return ids[frame - 1] ?? '0'
  }

  /**
   * Photograph the tab through the debugger. Unlike chrome.tabs.captureVisibleTab
   * this needs no activation, so the human keeps their window and their focus
   * while pi looks at a background tab.
   * @param {object} session - the tab session.
   * @param {object} args - {quality, fullPage}.
   * @returns {Promise<{text: string, image: {data: string, mimeType: string}}>} the picture and a note.
   */
  async function opScreenshot(session, args) {
    const quality = Math.min(100, Math.max(10, numberOr(args.quality, 70)))
    const params = { format: 'jpeg', quality, captureBeyondViewport: args.fullPage === true }
    let shot
    try {
      shot = await send(session.tabId, 'Page.captureScreenshot', params)
    } catch (error) {
      fail('devtools-command-failed', `Page.captureScreenshot failed: ${String((error && error.message) || JSON.stringify(error))}`)
    }
    if (typeof shot?.data !== 'string' || shot.data.length === 0) fail('devtools-command-failed', 'Page.captureScreenshot returned no image data.')
    return {
      text: `Captured tab ${session.tabId} through the debugger (${args.fullPage === true ? 'beyond the viewport' : 'viewport only'}, quality ${quality}); your window and your focus were not touched.`,
      image: { data: shot.data, mimeType: 'image/jpeg' },
    }
  }

  // ----------------------------------------------------------------- handlers

  /**
   * Run one developer-tools operation.
   * @param {string} name - the tool name.
   * @param {object} args - tool arguments.
   * @param {number|undefined} tabArg - the tab the caller asked for, when it knows one.
   * @returns {Promise<{text: string}>} the model-facing text.
   */
  async function handle(name, args, tabArg) {
    if (!supported()) fail('devtools-unavailable', 'This browser build has no chrome.debugger, so developer tools are unavailable.')
    if (revoked) {
      // A per-call approval is itself a request, so let exactly one call past the
      // setting-off gate; a second one has to be approved as well.
      if (allowOnceGrants <= 0) fail('devtools-unavailable', 'The developer-tools session was revoked.')
      allowOnceGrants -= 1
    }
    const readOnly = name === 'browser_devtools_network' && args.action === 'status'
    const target = await options.resolveTab()
    const tabId = tabArg ?? target?.tabId
    if (tabId === undefined) fail('no-controlled-tab', 'No controlled tab: follow a tab first (browser_follow_tab) or pass tab.')
    if (readOnly) {
      const session = sessions.get(tabId)
      return finish(statusText(session, tabId))
    }
    const session = await sessionFor(tabId, target?.url)
    if (name === 'browser_devtools_screenshot') {
      const shot = await opScreenshot(session, args)
      return { text: shot.text, image: shot.image }
    }
    let text
    switch (name) {
      case 'browser_devtools_elements': text = await opElements(session, args); break
      case 'browser_devtools_set_element_style': text = await opSetStyle(session, args); break
      case 'browser_devtools_set_element_attribute': text = await opSetAttribute(session, args); break
      case 'browser_console_eval': text = await opEval(session, args); break
      case 'browser_console_logs': text = opConsoleLogs(session, args); break
      case 'browser_console_release': text = await opRelease(session, args); break
      case 'browser_devtools_network': text = await opNetwork(session, args); break
      case 'browser_devtools_list_requests': text = opListRequests(session, args); break
      case 'browser_devtools_get_request': text = await opGetRequest(session, args); break
      case 'browser_devtools_request_body': text = await opRequestBody(session, args); break
      default: fail('bad-args', `Unknown developer-tools operation ${name}.`)
    }
    return finish(text)
  }

  /**
   * @param {string} text - the rendered result.
   * @returns {{text: string}} the tool payload, inside the output budget.
   */
  function finish(text) {
    return { text: text.length > maxChars ? `${text.slice(0, maxChars)}\n[output truncated at ${maxChars} characters]` : text }
  }

  async function opElements(session, args) {
    const node = await resolveNode(session, args)
    const described = await send(session.tabId, 'DOM.describeNode', { nodeId: node.nodeId, depth: 0 })
    const html = await send(session.tabId, 'DOM.getOuterHTML', { nodeId: node.nodeId }).catch(() => ({ outerHTML: '' }))
    const wantedProps = Array.isArray(args.properties) && args.properties.length > 0 ? args.properties : DEFAULT_STYLE_PROPS
    const computed = await send(session.tabId, 'CSS.getComputedStyleForNode', { nodeId: node.nodeId }).catch(() => ({ computedStyle: [] }))
    const matched = await send(session.tabId, 'CSS.getMatchedStylesForNode', { nodeId: node.nodeId }).catch(() => ({}))
    const byName = new Map((computed.computedStyle ?? []).map((item) => [item.name, item.value]))
    const nodeInfo = described.node ?? {}
    const attrs = pairs(nodeInfo.attributes)
    const box = await boxOf((method, params) => send(session.tabId, method, params), node.nodeId)
    const lines = [
      `Element: ${identity(nodeInfo, attrs)} (${node.what})`,
      `Box: ${box}`,
      '',
      'outerHTML:',
      html.outerHTML === '' ? '  (not available)' : truncate(html.outerHTML, 2000).replace(/^/gm, '  '),
      '',
      'computed style:',
      ...wantedProps.map((prop) => `  ${prop}: ${byName.get(prop) ?? '(n/a)'}`),
      '',
      'inline style:',
      `  ${attrs.get('style') ?? '(none)'}`,
      '',
      'matched stylesheet rules (most specific first):',
      ...(formatMatched(matched) ?? ['  (none reported)']),
      '',
      'attributes:',
      ...(attrs.size === 0 ? ['  (none)'] : [...attrs.entries()].slice(0, 40).map(([key, value]) => `  ${key} = ${JSON.stringify(truncate(value, 200))}`)),
    ]
    return lines.join('\n')
  }

  async function opSetStyle(session, args) {
    const declarations = Array.isArray(args.properties) ? args.properties.filter((item) => item !== null && typeof item === 'object' && typeof item.name === 'string') : []
    if (declarations.length === 0) fail('bad-args', 'properties must list at least one {name, value} CSS declaration.')
    const node = await resolveNode(session, args)
    const described = await send(session.tabId, 'DOM.describeNode', { nodeId: node.nodeId, depth: 0 })
    const who = identity(described.node ?? {}, pairs(described.node?.attributes))
    if (args.mode === 'rule') {
      const matched = await send(session.tabId, 'CSS.getMatchedStylesForNode', { nodeId: node.nodeId })
      const rule = (matched.matchedCSSRules ?? [])[0]?.rule
      if (rule === undefined || rule.style?.styleSheetId === undefined || rule.style.range === undefined) {
        fail('rule-not-found', 'This element has no matched stylesheet rule to edit. Use mode "inline" (the default) to write the element style attribute instead.')
      }
      const edits = declarations.map((item) => ({
        range: rule.style.range,
        text: `${rule.style.range === undefined ? '' : ''}${declarations.map((d) => `${d.name}: ${d.value}${d.important === true ? ' !important' : ''};`).join(' ')}`.trim(),
      }))
      await send(session.tabId, 'CSS.setStyleRules', { styleSheetId: rule.style.styleSheetId, rules: [{ rule: { styleSheetId: rule.style.styleSheetId, selectorList: rule.selectorList, range: rule.style.range }, edits }] })
      return `Edited the stylesheet rule "${rule.selectorList?.selectors?.[0]?.text ?? rule.originName ?? 'rule'}" for ${who}:\n${declarations.map((item) => `  ${item.name}: ${item.value === '' ? '(cleared)' : item.value}`).join('\n')}\nThis lasts until the stylesheet is replaced (a reload can restore it).`
    }
    const evaluated = await send(session.tabId, 'Runtime.callFunctionOn', {
      objectId: node.objectId,
      functionDeclaration: `function (props) { for (const p of props) { if (p.value === '') this.style.removeProperty(p.name); else this.style.setProperty(p.name, p.value, p.important === true ? 'important' : ''); } return this.getAttribute('style') || '' }`,
      arguments: [{ value: declarations }],
      returnByValue: true,
    })
    if (typeof evaluated?.result?.value !== 'string') fail('devtools-command-failed', 'The style edit did not run: the element was not an HTMLElement.')
    return `Wrote the inline style of ${who}:\n  style = ${evaluated.result.value === '' ? '(empty)' : evaluated.result.value}\nA page reload reverts inline edits.`
  }

  async function opSetAttribute(session, args) {
    const name = typeof args.name === 'string' ? args.name.trim() : ''
    if (name === '') fail('bad-args', 'name is required.')
    if (FORBIDDEN_ATTRS.has(name.toLowerCase())) fail('attribute-forbidden', `The attribute "${name}" cannot be written through developer tools.`)
    const remove = args.remove === true
    const value = typeof args.value === 'string' ? args.value : undefined
    if (SCRIPT_ATTRS.test(name) && !remove) {
      fail('attribute-forbidden', `Refusing to write the script-capable attribute "${name}". Attributes that change what a page fetches or execute are not written here; use browser_console_eval when you mean to change page behaviour.`)
    }
    const node = await resolveNode(session, args)
    const described = await send(session.tabId, 'DOM.describeNode', { nodeId: node.nodeId, depth: 0 })
    const who = identity(described.node ?? {}, pairs(described.node?.attributes))
    const before = pairs(described.node?.attributes).get(name)
    if (!remove && value === undefined) {
      return `Read ${name} on ${who}:\n  ${name} = ${before === undefined ? '(not set)' : JSON.stringify(before)}`
    }
    if (remove) await send(session.tabId, 'DOM.removeAttribute', { nodeId: node.nodeId, name })
    else await send(session.tabId, 'DOM.setAttributeValue', { nodeId: node.nodeId, name, value })
    const after = remove ? undefined : value
    const verb = remove ? 'Removed' : 'Set'
    return `${verb} ${name} on ${who}:\n  ${name} = ${after === undefined ? '(removed)' : JSON.stringify(after)}\nwas: ${before === undefined ? '(not set)' : JSON.stringify(before)}`
  }

  async function opEval(session, args) {
    const expression = typeof args.expression === 'string' ? args.expression : ''
    if (expression.trim() === '') fail('bad-args', 'expression is required.')
    const budget = Math.max(200, numberOr(args.maxChars, Math.min(maxChars, 8000)))
    // Frame resolution first: a bad frame or a missing context is a guard error
    // with a code pi can act on, so it must not be swallowed as page output.
    const contextExtras = await contextArgs(session, numberOr(args.frame, 0))
    let response
    try {
      response = await send(session.tabId, 'Runtime.evaluate', {
        expression,
        ...contextExtras,
        awaitPromise: args.awaitPromise === true,
        returnByValue: true,
        includeCommandLineAPI: true,
        userGesture: true,
        generatePreview: args.includePreview === true,
        objectGroup: 'piba-devtools',
      })
    } catch (error) {
      if (error instanceof DevToolsError && error.code !== 'devtools-command-failed') throw error
      return `Evaluation failed:\n${messageOf(error)}`
    }
    if (response?.exceptionDetails !== undefined) {
      const details = response.exceptionDetails
      return `Evaluation threw:\n${details.exception?.description ?? details.text}\n${details.url !== undefined ? `at ${details.url}:${details.lineNumber ?? 0}:${details.columnNumber ?? 0}` : ''}`.trimEnd()
    }
    const value = response?.result
    if (value === undefined) return 'Evaluation returned nothing.'
    if ('value' in value) {
      const rendered = typeof value.value === 'string' ? value.value : JSON.stringify(value.value, null, 2)
      return `Evaluation result (${value.type === 'undefined' ? 'undefined' : value.type}):\n${truncate(String(rendered), budget)}`
    }
    const preview = value.preview?.properties?.map((p) => `${p.name}: ${p.value ?? p.subtype ?? ''}`).join(', ')
    return `Evaluation result (not JSON-serialisable):\n  ${value.description ?? value.subtype ?? value.type}${preview === undefined ? '' : `\n  { ${truncate(preview, budget)} }`}\nUse returnByValue-friendly values (strings, numbers, plain objects) or pass includePreview.`
  }

  function opConsoleLogs(session, args) {
    const limit = numberOr(args.limit, 50)
    const since = numberOr(args.sinceIndex, undefined)
    const level = typeof args.level === 'string' ? args.level : undefined
    const entries = session.console
      .filter((entry) => since === undefined || entry.index > since)
      .filter((entry) => level === undefined || entry.level === level || (level === 'error' && entry.level === 'exception'))
      .slice(-limit)
    if (entries.length === 0) {
      return `No console entries recorded${since === undefined ? '' : ` after index ${since}`}${level === undefined ? '' : ` at level ${level}`} (${session.console.length} kept since the debugger attached). Chrome only records what the page logs while the debugger is attached.`
    }
    return [
      `Console entries (${entries[0].index}-${entries[entries.length - 1].index} of ${session.console.length} kept):`,
      ...entries.map((entry) => `  [${entry.index}] ${entry.level}: ${truncate(entry.text, 400)}${entry.url === undefined ? '' : `  (${shortUrl(entry.url)}:${entry.line ?? 0})`}`),
    ].join('\n')
  }

  /**
   * Drop the object handles our evaluations left in the inspected page, so the
   * debugger stops keeping those objects alive.
   * @param {object} session - the tab session.
   * @param {object} args - tool arguments (objectGroup is optional).
   * @returns {Promise<string>} what was released.
   */
  async function opRelease(session, args) {
    const group = typeof args.objectGroup === 'string' && args.objectGroup !== '' ? args.objectGroup : 'piba-devtools'
    await send(session.tabId, 'Runtime.releaseObjectGroup', { objectGroup: group })
    return `Released the console object group "${group}" for tab ${session.tabId}. Object handles returned by earlier evaluations in that group are no longer kept alive by the debugger.`
  }

  async function opNetwork(session, args) {
    const action = typeof args.action === 'string' ? args.action : 'status'
    if (action === 'stop') {
      for (const domain of [...session.domains].reverse()) {
        await send(session.tabId, `${domain}.disable`).catch(() => {})
      }
      await api.detach({ tabId: session.tabId }).catch(() => {})
      session.attached = false
      sessions.delete(session.tabId)
      notify()
      return `${renderCapture(session, session.tabId, 'stop')}\nThe debugger is detached, so capture stopped; recorded indices are no longer valid.`
    }
    if (action === 'start') {
      if (!session.attached) await sessionFor(session.tabId, undefined)
      return renderCapture(session, session.tabId, 'start')
    }
    return statusText(session, session.tabId)
  }

  function opListRequests(session, args) {
    const limit = numberOr(args.limit, 50)
    const since = numberOr(args.sinceIndex, undefined)
    const pattern = matcher(args.urlPattern)
    const method = typeof args.method === 'string' && args.method !== '' ? args.method.toUpperCase() : undefined
    const type = typeof args.resourceType === 'string' && args.resourceType !== '' ? args.resourceType.toLowerCase() : undefined
    const min = numberOr(args.statusMin, undefined)
    const max = numberOr(args.statusMax, undefined)
    const entries = session.requests.filter((entry) => {
      if (since !== undefined && entry.index <= since) return false
      if (pattern !== undefined && !pattern(entry.url)) return false
      if (method !== undefined && entry.method.toUpperCase() !== method) return false
      if (type !== undefined && String(entry.resourceType).toLowerCase() !== type) return false
      if (min !== undefined && (entry.status ?? 0) < min) return false
      if (max !== undefined && (entry.status ?? 0) > max) return false
      if (args.failedOnly === true && entry.failed === undefined) return false
      return true
    })
    if (entries.length === 0) return `No captured requests match (${session.requests.length} captured in generation ${session.generation}). browser_devtools_network action=status shows what the debugger saw.`
    const shown = entries.slice(-limit)
    return [
      `Captured requests ${shown[0].index}-${shown[shown.length - 1].index} of ${entries.length} matching (capture generation ${session.generation}):`,
      ...shown.map((entry) => `  [${entry.index}] ${entry.method} ${shortUrl(entry.url)} -> ${entry.status ?? entry.failed ?? '(no response)'} ${entry.resourceType} ${entry.encodedDataLength}B ${durationOf(entry)}`),
      entries.length > shown.length ? `  (${entries.length - shown.length} older matches not shown)` : '',
    ].filter((line) => line !== '').join('\n')
  }

  async function opGetRequest(session, args) {
    const entry = requireEntry(session, args)
    const withHeaders = args.includeSensitiveHeaders === true
    const lines = [
      `Request [${entry.index}] (${entry.resourceType}, capture generation ${session.generation})`,
      `  ${entry.method} ${entry.url}`,
      `  status: ${entry.status ?? '(none)'} ${entry.statusText ?? ''} ${entry.failed === undefined ? '' : `failed: ${entry.failed}`}`.trimEnd(),
      `  started: ${new Date(entry.startedAt).toISOString()}  finished: ${entry.finishedAt === undefined ? '(still open)' : new Date(entry.finishedAt).toISOString()}`,
      `  encoded size: ${entry.encodedDataLength}B  decoded: ${entry.dataLength}B  mime: ${entry.mimeType ?? '(unknown)'}`,
      `  initiator: ${entry.initiator}`,
      '',
      'request headers:',
      ...formatHeaders(entry.requestHeaders, withHeaders),
      entry.hasPostData ? '' : '',
      entry.postData !== undefined ? `request payload:\n${truncate(entry.postData, 2000)}` : 'request payload: (none captured; use browser_devtools_request_body kind=request when the payload was not inlined)',
      '',
      'response headers:',
      ...formatHeaders(entry.responseHeaders ?? {}, withHeaders),
    ]
    if (args.includeBody === true) {
      const body = await fetchBody(session, entry, 'response', args.includeSensitiveBody === true)
      lines.push('', 'response body:', truncate(body.text, numberOr(args.maxChars, 4000)))
    }
    return lines.join('\n')
  }

  async function opRequestBody(session, args) {
    const entry = requireEntry(session, args)
    const kind = args.kind === 'request' ? 'request' : 'response'
    if (kind === 'response' && args.includeSensitiveBody !== true && SENSITIVE_BODY_URL.test(entry.url)) {
      return `Response body of [${entry.index}] ${shortUrl(entry.url)}: ${REDACTED}\nThis URL looks like a credential endpoint. Pass includeSensitiveBody=true to see it - the user can also decide to allow it.`
    }
    const body = await fetchBody(session, entry, kind, args.includeSensitiveBody === true)
    const limited = truncate(body.text, numberOr(args.maxChars, maxChars))
    return `${kind === 'request' ? 'Request payload' : 'Response body'} of [${entry.index}] ${shortUrl(entry.url)} (${body.json ? 'parsed as JSON and re-printed' : 'raw text'}${body.truncated ? `, truncated at ${BODY_CHAR_CAP} characters` : ''}):\n${limited}`
  }

  /**
   * @param {object} session - the tab session.
   * @param {object} args - tool arguments carrying the captured index.
   * @returns {object} the request entry.
   */
  function requireEntry(session, args) {
    const index = numberOr(args.index, undefined)
    if (index === undefined) fail('bad-args', 'index is required and must be a request index from browser_devtools_list_requests.')
    const entry = session.requests.find((item) => item.index === index)
    if (entry === undefined) {
      fail('request-not-found', `No captured request has index ${index} in capture generation ${session.generation} (${session.requests.length} entries). Call browser_devtools_list_requests again for current indices.`)
    }
    return entry
  }

  /**
   * @param {object} session - the tab session.
   * @param {object} entry - the captured request.
   * @param {'request'|'response'} kind - which body to read.
   * @param {boolean} allowSensitive - whether credential-looking bodies may be returned.
   * @returns {Promise<{text: string, truncated: boolean, json: boolean}>} the body.
   */
  async function fetchBody(session, entry, kind, allowSensitive) {
    if (kind === 'response' && !allowSensitive && SENSITIVE_BODY_URL.test(entry.url)) {
      return { text: REDACTED, truncated: false, json: false }
    }
    const command = kind === 'request' ? 'Network.getRequestPostData' : 'Network.getResponseBody'
    let raw
    try {
      raw = await send(session.tabId, command, { requestId: entry.requestId })
    } catch (error) {
      fail('body-unavailable', kind === 'request'
        ? `This request has no captured payload (${messageOf(error)}).`
        : `The response body is no longer available (${messageOf(error)}). Chrome only keeps bodies for requests it buffered while the debugger was attached.`)
    }
    const text = raw?.body ?? raw?.postData ?? entry.postData ?? ''
    if (text === '') fail('body-empty', kind === 'request' ? 'This request has no payload.' : 'This response has an empty body.')
    const decoded = raw?.base64Encoded === true ? `[base64, ${text.length} characters not decoded]` : text
    const sliced = decoded.slice(0, BODY_CHAR_CAP)
    let json = false
    let printable = sliced
    try {
      JSON.parse(sliced)
      json = true
    } catch {
      printable = sliced
    }
    return { text: json ? JSON.stringify(JSON.parse(sliced), null, 2) : printable, truncated: decoded.length > BODY_CHAR_CAP, json }
  }

  // ------------------------------------------------------------ trusted input

  /**
   * Translate the caller's modifier names into the CDP Input bitmask.
   * @param {any} modifiers - the press payload's modifier names, as given.
   * @returns {number} alt 1, ctrl 2, meta 4, shift 8, OR-ed together.
   */
  function modifierMask(modifiers) {
    let mask = 0
    for (const name of Array.isArray(modifiers) ? modifiers : []) {
      const modifier = String(name ?? '').toLowerCase()
      if (modifier === 'alt') mask |= 1
      else if (modifier === 'ctrl' || modifier === 'control') mask |= 2
      else if (modifier === 'meta' || modifier === 'command') mask |= 4
      else if (modifier === 'shift') mask |= 8
    }
    return mask
  }

  /**
   * Dispatch real input through the debugger. The content script resolved the
   * element and said where to act; Input.* commands produce isTrusted events a
   * page cannot tell from a human's input.
   * @param {number} tabId - the tab to act on.
   * @param {string|undefined} url - its URL, used for the chrome:// guard.
   * @param {{kind: string}} payload - what the content script resolved (click, type, press or scroll).
   * @returns {Promise<{text: string}>} what was dispatched.
   */
  async function trustedInput(tabId, url, payload) {
    if (!supported()) fail('devtools-unavailable', 'This browser build has no chrome.debugger, so developer tools are unavailable.')
    if (revoked) {
      // Same gate as handle(): a per-call approval lets exactly one call past
      // the setting-off gate; a second one has to be approved as well.
      if (allowOnceGrants <= 0) fail('devtools-unavailable', 'The developer-tools session was revoked.')
      allowOnceGrants -= 1
    }
    const session = await sessionFor(tabId, url)
    const kind = payload?.kind
    if (kind === 'click') return finish(await trustedClick(session, payload))
    if (kind === 'type') return finish(await trustedType(session, payload))
    if (kind === 'press') return finish(await trustedPress(session, payload))
    if (kind === 'scroll') return finish(await trustedScroll(session, payload))
    fail('bad-args', `Unknown trusted-input kind ${JSON.stringify(kind)}; expected click, type, press or scroll.`)
  }

  /**
   * @param {object} session - the tab session.
   * @param {object} payload - {x, y, button, clicks} from the content script.
   * @returns {Promise<string>} what was dispatched.
   */
  async function trustedClick(session, payload) {
    const x = numberOr(payload.x, 0)
    const y = numberOr(payload.y, 0)
    const button = payload.button === 'middle' || payload.button === 'right' ? payload.button : 'left'
    const clicks = Math.max(1, Math.min(3, numberOr(payload.clicks, 1)))
    const params = { x, y, button, clickCount: clicks }
    await send(session.tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...params })
    await send(session.tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...params })
    return `trusted click dispatched (${button}, ${clicks} click(s)) at ${x},${y}`
  }

  /**
   * @param {object} session - the tab session.
   * @param {object} payload - {text}; the field was focused and its value selected content-side.
   * @returns {Promise<string>} what was dispatched.
   */
  async function trustedType(session, payload) {
    const text = String(payload.text ?? '')
    await send(session.tabId, 'Input.insertText', { text })
    return `trusted typing dispatched (${text.length} character(s))`
  }

  /**
   * @param {object} session - the tab session.
   * @param {object} payload - {key, code, vk, modifiers, repeat}.
   * @returns {Promise<string>} what was dispatched.
   */
  async function trustedPress(session, payload) {
    const key = String(payload.key ?? '')
    const vk = numberOr(payload.vk, 0)
    const mask = modifierMask(payload.modifiers)
    const times = Math.max(1, Math.min(50, numberOr(payload.repeat, 1)))
    // A printable character with no modifier beyond shift is typed as text so
    // the page receives the character; every other key (Enter, arrows, chords)
    // is a raw key event.
    const typed = key.length === 1 && key.charCodeAt(0) >= 32 && (mask & ~8) === 0
    const base = { key, code: String(payload.code ?? ''), windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: mask }
    for (let i = 0; i < times; i += 1) {
      await send(session.tabId, 'Input.dispatchKeyEvent', typed ? { type: 'keyDown', ...base, text: key, unmodifiedText: key } : { type: 'rawKeyDown', ...base })
      await send(session.tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base })
    }
    const chord = Array.isArray(payload.modifiers) && payload.modifiers.length > 0 ? `${payload.modifiers.join('+')}+` : ''
    return `trusted key press dispatched (${chord}${key}, ${times} time(s))`
  }

  /**
   * @param {object} session - the tab session.
   * @param {object} payload - {x, y, deltaX, deltaY, direction}.
   * @returns {Promise<string>} what was dispatched.
   */
  async function trustedScroll(session, payload) {
    const deltaX = numberOr(payload.deltaX, 0)
    const deltaY = numberOr(payload.deltaY, 0)
    await send(session.tabId, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x: numberOr(payload.x, 0), y: numberOr(payload.y, 0), deltaX, deltaY })
    return `trusted scroll dispatched (${String(payload.direction ?? 'delta')}, deltaX ${deltaX}, deltaY ${deltaY})`
  }

  return {
    supported,
    state,
    handle,
    trustedInput,
    /**
     * Is a tab already under the debugger? Used to choose the quiet screenshot
     * path instead of activating a background tab.
     * @param {number} tabId - the tab to check.
     * @returns {boolean} true when an attached session exists for it.
     */
    hasSession(tabId) {
      const session = sessions.get(tabId)
      return session !== undefined && session.attached === true
    },
    /**
     * Drop a tab's debugger session (the tab closed, or pi released it).
     * @param {number} tabId - the tab to forget.
     * @returns {void}
     */
    releaseTab(tabId) {
      const session = sessions.get(tabId)
      if (session === undefined) return
      sessions.delete(tabId)
      if (session.attached) api.detach({ tabId }).catch(() => {})
      notify()
    },
    /** Detach everything and refuse further calls (the user turned the setting off). */
    async revoke() {
      revoked = true
      for (const session of sessions.values()) if (session.attached) await api.detach({ tabId: session.tabId }).catch(() => {})
      sessions.clear()
      failure = undefined
      notify()
    },
    /** Accept calls again after the user re-enables the setting. */
    resume() {
      revoked = false
      notify()
    },
    /**
     * Grant one call after the user approved it while the setting is off.
     * @returns {void}
     */
    allowOnce() {
      allowOnceGrants += 1
    },
    /**
     * Attach because the user asked for a running capture - the panel switch, or
     * an approved browser_watch_network call. This deliberately ignores the
     * "Allow developer tools" setting: the switch is the request, and turning
     * that setting off stops the capture too.
     * @param {number} tabId - the tab to record.
     * @param {string|undefined} url - its url, so a tab pi does not follow can be armed.
     * @returns {Promise<true|string>} true when the debugger is attached, otherwise the reason.
     */
    async armCapture(tabId, url) {
      if (!supported()) return 'this browser has no chrome.debugger'
      try {
        await sessionFor(tabId, url)
      } catch (error) {
        const reason = messageOf(error)
        log('devtools', `continuous capture could not attach to tab ${tabId}: ${reason}`, 'warn')
        return reason
      }
      return sessions.get(tabId)?.attached === true ? true : 'the debugger did not report an attached session'
    },
    /**
     * Attach ahead of a call so capture starts before the page issues traffic.
     * @param {number} tabId - the tab to prewarm.
     * @param {string|undefined} url - its url, when the caller knows one. Without
     * it only the followed tab can be prewarmed, which is why a capture started
     * from the panel on some other tab used to be a no-op.
     * @returns {Promise<void>} nothing.
     */
    async prewarm(tabId, url) {
      if (!supported() || revoked) return
      let targetUrl = url
      if (targetUrl === undefined) {
        const target = await options.resolveTab()
        if (target === undefined || target.tabId !== tabId) return
        targetUrl = target.url
      }
      await sessionFor(tabId, targetUrl)
    },
  }
}

// ------------------------------------------------------------------ rendering

/**
 * @param {object|undefined} session - the tab session.
 * @param {number} tabId - the tab it belongs to.
 * @param {string} action - what the caller asked for, for the header line.
 * @returns {string} the capture state block.
 */
/**
 * The read-only capture report: what the store holds plus which CDP events arrived.
 * @param {object | undefined} session - the tab session, when the tab is attached.
 * @param {number} tabId - the tab being reported.
 * @returns {string} the report.
 */
function statusText(session, tabId) {
  if (session === undefined) return renderCapture(undefined, tabId, 'status')
  const tally = Object.entries(session.events).map(([key, count]) => `${key}=${count}`).join(' ') || '(none)'
  return `${renderCapture(session, tabId, 'status')}\nEvent tally since attach: ${tally}`
}

function renderCapture(session, tabId, action) {
  if (session === undefined) return `Capture ${action}: not attached to tab ${tabId}; no requests recorded.`
  return [
    `Capture ${action}: ${session.attached ? 'attached' : 'detached'} to tab ${tabId}.`,
    `  requests recorded: ${session.requests.length} (capture generation ${session.generation}, newest index ${session.requestSeq})`,
    `  console entries recorded: ${session.console.length}`,
    `  domains enabled: ${session.domains.size > 0 ? [...session.domains].join(', ') : '(none)'}`,
    'While the debugger is attached Chrome cannot open its own DevTools on this tab.',
  ].join('\n')
}

/**
 * @param {any} attributes - CDP's flat [name, value, name, value] array.
 * @returns {Map<string, string>} the attributes.
 */
function pairs(attributes) {
  const out = new Map()
  const list = Array.isArray(attributes) ? attributes : []
  for (let i = 0; i + 1 < list.length; i += 2) out.set(String(list[i]), String(list[i + 1]))
  return out
}

/**
 * @param {object} node - a CDP DOM node.
 * @param {Map<string, string>} attrs - its attributes.
 * @returns {string} a short human identity.
 */
function identity(node, attrs) {
  const tag = (node.localName ?? node.nodeName ?? 'element').toLowerCase()
  const id = attrs.get('id')
  const cls = attrs.get('class')
  const classes = cls === undefined || cls === '' ? '' : `.${cls.trim().split(/\s+/).slice(0, 3).join('.')}`
  return `${tag}${id === undefined ? '' : `#${id}`}${classes}`
}

/**
 * @param {(method: string, params: object) => Promise<any>} sendTo - send a CDP command to this tab.
 * @param {number} nodeId - the node to measure.
 * @returns {Promise<string>} the box description.
 */
async function boxOf(sendTo, nodeId) {
  const model = await sendTo('DOM.getBoxModel', { nodeId }).catch(() => undefined)
  const m = model?.model
  if (m === undefined) return 'not rendered (display:none, detached, or inside a closed shadow tree)'
  return `content ${m.content?.[0]},${m.content?.[1]} to ${m.content?.[4]},${m.content?.[5]} (${m.width}x${m.height}), border ${m.border?.[4]}x${m.border?.[5]}, padding ${m.padding?.[4]}x${m.padding?.[5]}, margin ${m.margin?.[4]}x${m.margin?.[5]}`
}

/**
 * @param {object} matched - the CSS.getMatchedStylesForNode result.
 * @returns {string[]} rendered rule lines.
 */
function formatMatched(matched) {
  const rules = matched?.matchedCSSRules ?? []
  if (rules.length === 0) return ['  (none reported)']
  return rules.slice(0, 8).flatMap((entry) => {
    const selector = entry.rule?.selectorList?.selectors?.map((s) => s.text).join(', ') ?? '(unknown selector)'
    const declarations = (entry.rule?.style?.cssProperties ?? entry.rule?.style?.shorthandEntries ?? [])
      .filter((p) => typeof p?.name === 'string' && p.disabled !== true)
      .slice(0, 12)
      .map((p) => `${p.name}: ${p.value}`)
    return [`  ${selector}  [${entry.rule?.origin ?? 'unknown'}]`, ...declarations.map((line) => `    ${line}`)]
  })
}

/**
 * @param {object} headers - a header map.
 * @param {boolean} showSensitive - whether credential headers are shown.
 * @returns {string[]} rendered lines.
 */
function formatHeaders(headers, showSensitive) {
  const entries = Object.entries(headers ?? {})
  if (entries.length === 0) return ['  (none captured)']
  return entries.slice(0, 40).map(([name, value]) => `  ${name}: ${showSensitive || !SENSITIVE_HEADERS.has(name.trim().toLowerCase()) ? value : REDACTED}`)
}

/**
 * @param {string} url - the URL to shorten.
 * @returns {string} at most 120 characters, path kept.
 */
function shortUrl(url) {
  return url.length <= 120 ? url : `${url.slice(0, 60)}…${url.slice(-56)}`
}

/**
 * @param {object} entry - a captured request.
 * @returns {string} the elapsed time, when known.
 */
function durationOf(entry) {
  return entry.finishedAt === undefined ? '(open)' : `${entry.finishedAt - entry.startedAt}ms`
}

/**
 * @param {object} object - a CDP RemoteObject.
 * @returns {string} a short rendering.
 */
function describeObject(object) {
  if (object === null || typeof object !== 'object') return String(object)
  if ('value' in object) return typeof object.value === 'string' ? object.value : String(object.value)
  if (object.description !== undefined) return String(object.description)
  return `<${object.subtype ?? object.type ?? 'object'}>`
}

/**
 * @param {string} selector - the caller's urlPattern, substring or /regex/.
 * @returns {((url: string) => boolean)|undefined} the matcher.
 */
function matcher(selector) {
  if (typeof selector !== 'string' || selector === '') return undefined
  if (selector.length > 1 && selector.startsWith('/') && selector.endsWith('/')) {
    try {
      const re = new RegExp(selector.slice(1, -1), 'i')
      return (url) => re.test(url)
    } catch {
      return (url) => url.includes(selector)
    }
  }
  return (url) => url.includes(selector)
}

/**
 * @param {number|undefined} value - the candidate.
 * @param {number} fallback - what to use when absent or not finite.
 * @returns {number|undefined} the resolved number.
 */
function numberOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/**
 * @param {string} text - the text to cap.
 * @param {number} limit - maximum characters.
 * @returns {string} the text, with a truncation marker when capped.
 */
function truncate(text, limit) {
  const value = String(text ?? '')
  return value.length <= limit ? value : `${value.slice(0, limit)}… [+${value.length - limit} characters]`
}

/**
 * @param {any} error - whatever was thrown.
 * @returns {string} its message.
 */
function messageOf(error) {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null && 'message' in error) return String(error.message)
  return String(error)
}
