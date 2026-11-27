/**
 * pi Browser Assistant - page side (content script, isolated world).
 *
 * Answers the page actions the extension background relays: snapshot,
 * get_text, click, type, press, scroll, wait. Everything runs against the
 * real, logged-in page. Rendered page text is data: this script never
 * evaluates or follows anything it reads from a page.
 *
 * Interaction events dispatched here are synthetic (isTrusted false). A call
 * with args.trusted true instead stops after resolving and positioning the
 * element and returns a payload for the background's devtools layer to
 * replay as real input over the chrome.debugger protocol.
 *
 * Element numbering is stable per document: an element keeps its number until
 * it disappears, and the background bumps `generation` on navigation so stale
 * numbers are dropped instead of silently pointing somewhere else.
 */

(() => {
  if (window.__PIBA_LOADED__ === true) return
  window.__PIBA_LOADED__ = true

  const ID_ATTR = 'data-piba-el'
  const DEFAULT_MAX_CHARS = 12000
  const DEFAULT_MAX_ITEMS = 60

  const INTERACTIVE_SELECTOR = [
    'a[href]', 'area[href]', 'button', 'input', 'select', 'textarea', 'summary',
    'details', 'option', 'label[for]', 'video[controls]', 'audio[controls]',
    '[role="button"]', '[role="link"]', '[role="checkbox"]', '[role="radio"]',
    '[role="tab"]', '[role="menuitem"]', '[role="menuitemcheckbox"]', '[role="switch"]',
    '[role="combobox"]', '[role="searchbox"]', '[role="option"]', '[role="slider"]',
    '[role="textbox"]', '[role="treeitem"]', '[role="expander"]', '[role="row"]',
    '[onclick]', '[onmousedown]', '[onchange]', '[onsubmit]',
    '[contenteditable="true"]', '[contenteditable=""]',
    '[tabindex]',
  ].join(', ')

  const FORM_SELECTOR = 'input, select, textarea, [contenteditable="true"], [contenteditable=""], [role="combobox"], [role="textbox"], [role="searchbox"], [role="checkbox"], [role="radio"], [role="switch"], [role="slider"]'

  /** Per-frame registry, alive for the lifetime of this document. */
  const state = {
    generation: -1,
    expectedBase: -1,
    nextId: 1,
    idByElement: new WeakMap(),
    elementById: new Map(),
    /** viewKey (one pi session) -> the last view that session saw. */
    lastViews: new Map(),
  }
  // Delta baselines are kept per pi session; drop the oldest once there are more
  // sessions than a machine is likely to have open.
  const MAX_VIEW_BASELINES = 12

  chrome.runtime.onMessage.addListener((message, _sender, respond) => {
    if (message === null || typeof message !== 'object' || message.piba !== 'page') return undefined
    run(message.action, message.args || {})
      .then(respond)
      .catch((error) => respond({
        ok: false,
        error: { code: error && error.code ? error.code : 'action-failed', message: String((error && error.message) || error) },
      }))
    return true
  })

  class PageError extends Error {
    constructor(code, message) {
      super(message)
      this.code = code
    }
  }

  async function run(action, args) {
    bumpGeneration(args)
    switch (action) {
      case 'snapshot': return snapshot(args)
      case 'get_text': return getText(args)
      case 'click': return click(args)
      case 'type': return type(args)
      case 'press': return press(args)
      case 'scroll': return scroll(args)
      case 'wait': return wait(args)
      case 'ping': return { ok: true, text: 'pong', url: location.href, title: document.title }
      default: throw new PageError('bad-args', `unsupported page action: ${action}`)
    }
  }

  // The background gives each frame a numbering base (1, 1001, 2001, ...) so an
  // index alone identifies both the frame and the element.
  function bumpGeneration(args) {
    const generation = typeof args.generation === 'number' ? args.generation : 0
    const base = typeof args.base === 'number' && args.base >= 1 ? args.base : 1
    if (generation === state.generation) {
      if (base !== state.expectedBase) {
        state.expectedBase = base
        state.idByElement = new WeakMap()
        state.elementById = new Map()
        state.nextId = base
        state.lastViews.clear()
      }
      return
    }
    state.generation = generation
    state.expectedBase = base
    state.idByElement = new WeakMap()
    state.elementById = new Map()
    state.nextId = base
    state.lastViews.clear()
  }

  // ------------------------------------------------------------- inventory

  function adjacentFocusable(el, backwards) {
    const selector = 'a[href],button,input,select,textarea,summary,[contenteditable="true"],[tabindex]'
    const nodes = [...document.querySelectorAll(selector)]
    let at = nodes.indexOf(el)
    if (at === -1) return backwards ? null : nodes.find((node) => focusable(node)) ?? null
    for (let i = at + (backwards ? -1 : 1); i >= 0 && i < nodes.length; i += backwards ? -1 : 1) {
      if (focusable(nodes[i])) return nodes[i]
    }
    return null
  }

  function focusable(el) {
    if (el.isConnected === false || el.disabled === true) return false
    if (typeof el.tabIndex === 'number' && el.tabIndex < 0) return false
    if (el.getAttribute?.('tabindex') === '-1') return false
    return isVisible(el)
  }

  function isVisible(el) {
    if (el === document.body || el === document.documentElement) return false
    if (el.hidden === true || el.getAttribute('hidden') !== null) return false
    if (el.getAttribute('aria-hidden') === 'true' && !isFocusable(el)) return false
    const style = getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false
    if (style.pointerEvents === 'none' && !isFocusable(el)) return false
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }

  function isFocusable(el) {
    const tabindex = el.getAttribute('tabindex')
    return tabindex !== null && tabindex !== '-1'
  }

  function inViewport(el) {
    const rect = el.getBoundingClientRect()
    return rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth
  }

  function insideModal(el) {
    return el.closest('[role="dialog"], [aria-modal="true"], dialog[open]') !== null
  }

  function roleOf(el) {
    const explicit = el.getAttribute('role')
    if (explicit) return explicit
    const tag = el.tagName.toLowerCase()
    switch (tag) {
      case 'a': case 'area': return 'link'
      case 'button': return 'button'
      case 'summary': return 'disclosure'
      case 'details': return 'disclosure'
      case 'select': return el.multiple ? 'listbox' : 'combobox'
      case 'option': return 'option'
      case 'textarea': return 'textarea'
      case 'video': case 'audio': return 'media'
      case 'label': return 'label'
      case 'input': {
        const type = (el.type || 'text').toLowerCase()
        if (type === 'checkbox') return 'checkbox'
        if (type === 'radio') return 'radio'
        if (type === 'submit' || type === 'button' || type === 'reset' || type === 'image') return 'button'
        if (type === 'range') return 'slider'
        if (type === 'file') return 'file'
        if (type === 'color') return 'color'
        return 'input'
      }
      default:
        if (el.isContentEditable) return 'editable'
        if (isFocusable(el)) return 'focusable'
        return tag
    }
  }

  function nameOf(el) {
    const aria = el.getAttribute('aria-label')
    if (aria) return oneLine(aria)
    const labelledBy = el.getAttribute('aria-labelledby')
    if (labelledBy) {
      const parts = labelledBy.split(/\s+/).map((id) => {
        const node = document.getElementById(id)
        return node === null ? '' : oneLine(textOf(node))
      }).filter(Boolean)
      if (parts.length > 0) return parts.join(' ')
    }
    const alt = el.getAttribute('alt')
    if (alt) return oneLine(alt)
    const title = el.getAttribute('title')
    if (title) return oneLine(title)
    const placeholder = el.getAttribute('placeholder')
    if (placeholder) return oneLine(placeholder)
    const value = el.getAttribute('value')
    if (value && /^(submit|button|reset)$/.test((el.type || '').toLowerCase())) return oneLine(value)
    const inner = oneLine(textOf(el))
    if (inner) return inner
    const name = el.getAttribute('name')
    return name ? oneLine(name) : ''
  }

  function textOf(el) {
    if (el.tagName === 'IMG' || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') return ''
    return el.innerText !== undefined ? el.innerText : (el.textContent || '')
  }

  function oneLine(value) {
    return String(value).replace(/\s+/g, ' ').trim()
  }

  function hrefOf(el) {
    const raw = el.getAttribute('href')
    if (raw === null) return ''
    try {
      const url = new URL(raw, document.baseURI)
      // Keep same-origin links compact; show foreign links in full.
      return url.origin === location.origin
        ? `${url.pathname}${url.search}${url.hash}`
        : url.href
    } catch {
      return raw
    }
  }

  function isSensitive(el) {
    const type = (el.type || '').toLowerCase()
    if (type === 'password') return true
    const probe = `${el.name || ''} ${el.id || ''} ${el.getAttribute('aria-label') || ''}`.toLowerCase()
    return /(pass|passwd|secret|token|otp|pin|cvv|card[-_ ]?number|credit)/.test(probe)
  }

  function collectInteractive(root) {
    const seen = new Set()
    const out = []
    for (const el of root.querySelectorAll(INTERACTIVE_SELECTOR)) {
      if (seen.has(el)) continue
      seen.add(el)
      if (el.getAttribute('role') === 'presentation' || el.getAttribute('aria-hidden') === 'true' && !isFocusable(el)) continue
      if (el.tagName === 'A' && el.getAttribute('href') === null) continue
      if (el.tagName === 'LABEL') continue
      if (el.tagName === 'DETAILS') continue
      if (el.tagName === 'OPTION') {
        const select = el.closest('select')
        if (select === null) continue
        if (el.parentElement !== select) continue
      }
      if (!isVisible(el)) continue
      out.push(el)
    }
    // Drop pure containers that wrap another control (a clickable card around a
    // button, a focusable row around a link): keep the innermost meaningful control.
    const wrapped = new Set()
    for (const el of out) {
      if (el.tagName === 'A' || isFormControl(el)) continue
      for (const child of el.querySelectorAll(INTERACTIVE_SELECTOR)) {
        if (out.includes(child)) {
          wrapped.add(el)
          break
        }
      }
    }
    return dedupe(out.filter((el) => !wrapped.has(el)))
  }

  function isFormControl(el) {
    try {
      return el.matches(FORM_SELECTOR)
    } catch {
      return false
    }
  }

  function dedupe(elements) {
    const seen = new Set()
    const out = []
    for (const el of elements) {
      const key = el
      if (seen.has(key)) continue
      seen.add(key)
      out.push(el)
    }
    return out
  }

  function assignIds(elements) {
    const current = new Set(elements)
    for (const [id, el] of state.elementById) {
      if (!current.has(el)) {
        state.elementById.delete(id)
        el.removeAttribute?.(ID_ATTR)
      }
    }
    let added = 0
    for (const el of elements) {
      if (state.idByElement.has(el)) continue
      const id = state.nextId++
      state.idByElement.set(el, id)
      state.elementById.set(id, el)
      el.setAttribute?.(ID_ATTR, String(id))
      added += 1
    }
    return { added }
  }

  function formKind(el) {
    const tag = el.tagName.toLowerCase()
    if (tag === 'input') {
      const type = (el.type || 'text').toLowerCase()
      if (['submit', 'button', 'reset', 'image', 'hidden'].includes(type)) return null
      return type
    }
    if (tag === 'select') return 'select'
    if (tag === 'textarea') return 'textarea'
    if (el.isContentEditable) return 'editable'
    const role = el.getAttribute('role')
    if (role === 'combobox' || role === 'searchbox' || role === 'textbox') return role
    if (role === 'checkbox' || role === 'radio' || role === 'switch') return role
    if (role === 'slider') return 'slider'
    return null
  }

  function formValue(el) {
    const kind = formKind(el)
    if (kind === null) return ''
    if (kind === 'checkbox' || kind === 'radio' || kind === 'switch') {
      return el.checked === true || el.getAttribute('aria-checked') === 'true' ? 'checked' : 'unchecked'
    }
    if (kind === 'select') {
      const option = el.selectedOptions ? el.selectedOptions[0] : null
      return option === null ? '' : oneLine(option.text).slice(0, 80)
    }
    if (kind === 'editable') return oneLine(textOf(el)).slice(0, 80)
    if (kind === 'slider') return String(el.value ?? el.getAttribute('aria-valuenow') ?? '')
    if (kind === 'file') return (el.files && el.files.length > 0) ? `${el.files.length} file(s)` : ''
    const raw = String(el.value ?? '')
    if (isSensitive(el)) return raw.length === 0 ? '' : '•'.repeat(Math.min(raw.length, 24))
    return raw.slice(0, 120)
  }

  function fieldLabel(el) {
    if (el.labels && el.labels.length > 0) return oneLine(textOf(el.labels[0])) || nameOf(el)
    const id = el.id
    if (id) {
      const label = document.querySelector(`label[for="${CSS.escape(id)}"]`)
      if (label !== null) return oneLine(textOf(label))
    }
    const wrapping = el.closest('label')
    if (wrapping !== null) return oneLine(textOf(wrapping))
    return nameOf(el)
  }

  // ---------------------------------------------------------------- layout

  function cleanText(value) {
    return String(value)
      .replace(/\r/g, '')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .split('\n')
      .map((line) => line.trim())
      .join('\n')
      .trim()
  }

  function elementText(el) {
    // innerText is layout-aware: <script>/<style> text, [hidden], display:none and
    // closed <details> bodies never appear in it, and block boundaries become newlines.
    const lines = []
    for (const block of el.querySelectorAll('h1,h2,h3,h4,h5,h6,p,li,dt,dd,blockquote,pre,tr,figcaption,label,button,a,summary')) {
      const text = oneLine(block.innerText !== undefined ? block.innerText : block.textContent)
      if (text.length > 0 && text.length < 400) lines.push(text)
    }
    const whole = cleanText(el.innerText !== undefined ? el.innerText : el.textContent)
    return whole.length > 0 ? whole : lines.join('\n')
  }

  function mainText() {
    const main = document.querySelector('main, [role="main"]')
    if (main !== null) return elementText(main)
    const articles = document.querySelectorAll('article')
    if (articles.length === 1) return elementText(articles[0])
    let best = null
    let bestScore = 0
    for (const candidate of document.querySelectorAll('section, div, [class]')) {
      const paragraphs = candidate.querySelectorAll('p, li, h2, h3').length
      if (paragraphs < 3) continue
      const text = candidate.innerText || ''
      const score = text.length * Math.min(paragraphs, 6)
      if (score > bestScore) {
        bestScore = score
        best = candidate
      }
    }
    if (best !== null) return elementText(best)
    return elementText(document.body)
  }

  // -------------------------------------------------------------- snapshot

  function snapshot(args) {
    const maxChars = typeof args.maxChars === 'number' ? args.maxChars : DEFAULT_MAX_CHARS
    const maxItems = typeof args.maxItems === 'number' ? args.maxItems : DEFAULT_MAX_ITEMS
    let scope = document.body
    if (args.region) {
      const found = document.querySelector(args.region)
      if (found === null) throw new PageError('bad-args', `region selector matched nothing: ${args.region}`)
      scope = found
    }
    let elements = collectInteractive(scope)
    const notes = []

    if (args.query) {
      const text = (args.query.text || '').toLowerCase()
      const selector = args.query.selector
      const limit = args.query.limit || 30
      elements = elements.filter((el) => {
        if (selector !== undefined && selector !== '') {
          try { if (!el.matches(selector)) return false } catch { return false }
        }
        if (text === '') return true
        const haystack = `${nameOf(el)} ${roleOf(el)} ${hrefOf(el)} ${fieldLabel(el)}`.toLowerCase()
        return haystack.includes(text)
      })
      if (elements.length > limit) {
        notes.push(`query matched ${elements.length} elements, showing first ${limit}`)
        elements = elements.slice(0, limit)
      }
    }

    assignIds(elements)

    const modal = elements.filter((el) => insideModal(el))
    const visible = elements.filter((el) => inViewport(el) && !insideModal(el))
    const offscreen = elements.filter((el) => !inViewport(el) && !insideModal(el))
    visible.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
    const listed = [...modal, ...visible, ...offscreen]
    const shown = listed.slice(0, maxItems)
    if (listed.length > shown.length) {
      notes.push(`${listed.length - shown.length} more interactive elements not listed (cap ${maxItems}); narrow with query or region`)
    }

    const controlLines = []
    const formLines = []
    for (const el of shown) {
      const id = state.idByElement.get(el)
      const name = truncate(nameOf(el), 70)
      const kind = formKind(el)
      const marks = []
      if (el.disabled === true || el.getAttribute('aria-disabled') === 'true') marks.push('disabled')
      if (insideModal(el)) marks.push('in dialog')
      else if (!inViewport(el)) marks.push('outside viewport')
      if (el.getAttribute('aria-expanded') === 'true') marks.push('expanded')
      const suffix = marks.length > 0 ? ` (${marks.join(', ')})` : ''
      if (kind !== null && el.tagName !== 'A') {
        const label = truncate(fieldLabel(el), 50) || '(unlabelled)'
        const value = formValue(el)
        formLines.push(`  [${id}] ${el.tagName.toLowerCase()} "${label}" (${kind})${value ? ` value="${truncate(value, 60)}"` : ''}${suffix}`)
        continue
      }
      const href = hrefOf(el)
      controlLines.push(`  [${id}] ${roleOf(el)}${name ? ` "${name}"` : ' (no name)'}${href ? ` -> ${truncate(href, 90)}` : ''}${suffix}`)
    }

    const body = scope === document.body ? mainText() : elementText(scope)
    const textBudget = Math.max(120, maxChars - controlLines.join('\n').length - formLines.join('\n').length - 200)
    const text = truncate(body, textBudget, '\n[page text truncated - raise maxChars, use browser_get_text with a selector, or scroll for later sections]')

    const lines = []
    lines.push(`Title: ${oneLine(document.title)}`)
    lines.push(`URL: ${location.href}`)
    lines.push(`Status: ${document.readyState}${document.activeElement && document.activeElement !== document.body ? ` (focused: ${truncate(nameOf(document.activeElement), 40) || document.activeElement.tagName.toLowerCase()})` : ''}`)
    lines.push(`Frame: ${window === window.top ? 'top' : `frameId ${args.frameId ?? '?'}`} ${location.host}`)
    lines.push('')
    lines.push('Main content:')
    lines.push(text)
    lines.push('')
    lines.push('Interactive elements:')
    lines.push(controlLines.length > 0 ? controlLines.join('\n') : '  (none listed)')
    if (formLines.length > 0) {
      lines.push('')
      lines.push('Form fields:')
      lines.push(formLines.join('\n'))
    }

    const rendered = lines.join('\n')
    const view = { controlLines, formLines, textHash: hash(text) }
    const delta = renderDelta(args, view, rendered)
    const trailer = []
    if (notes.length > 0) trailer.push(`Notes: ${notes.join('; ')}`)
    trailer.push('Element numbers are valid for this frame until the page navigates; after navigation call browser_snapshot again.')
    return {
      ok: true,
      text: `${delta === null ? rendered : delta}\n\n${trailer.join('\n')}`,
      url: location.href,
      title: oneLine(document.title),
      counts: { interactive: shown.length, total: elements.length },
      reindexed: delta === null ? false : delta.includes('reindexed'),
    }
  }

  /**
   * Compare this snapshot with what the asking pi session last saw.
   *
   * The baseline has to be per pi session. Two sessions looking at the same frame
   * would otherwise be told "unchanged since the previous snapshot" about a
   * snapshot one of them never took, and each full snapshot would wipe the other's
   * baseline. The key comes from the background (that session's bridge), while the
   * registry above stays shared - which is what makes an element index valid for
   * either session.
   * @param {object} args - the snapshot request; `args.viewKey` names the session.
   * @param {object} view - the view just built from this frame.
   * @param {string} full - the complete rendered snapshot text.
   * @returns {string|null} the delta text, or null when the full text is the answer.
   */
  function renderDelta(args, view, full) {
    const key = typeof args.viewKey === 'string' && args.viewKey !== '' ? args.viewKey : 'default'
    const previous = state.lastViews.get(key) ?? null
    rememberView(key, view)
    if (args.delta !== true) return null
    if (previous === null) return null
    if (previous.textHash !== view.textHash) return `${full}\n\nNote: page text changed since the previous snapshot; showing the full snapshot instead of a delta.`
    const before = new Set([...previous.controlLines, ...previous.formLines])
    const after = new Set([...view.controlLines, ...view.formLines])
    const added = [...after].filter((line) => !before.has(line))
    const removed = [...before].filter((line) => !after.has(line))
    if (added.length === 0 && removed.length === 0) {
      return 'Unchanged since the previous snapshot (same title, text and elements).'
    }
    if (added.length + removed.length > after.size * 0.5) return `${full}\n\nNote: the element list changed substantially; showing the full snapshot.`
    const out = ['Changed since the previous snapshot:']
    if (added.length > 0) out.push(...added.map((line) => `+${line}`))
    if (removed.length > 0) out.push(...removed.map((line) => `-${line}`))
    return out.join('\n')
  }

  /**
   * Remember a baseline for one pi session, evicting the least recently used.
   * @param {string} key - the session the baseline belongs to.
   * @param {object} view - the view to remember.
   * @returns {void} nothing.
   */
  function rememberView(key, view) {
    state.lastViews.delete(key)
    state.lastViews.set(key, view)
    while (state.lastViews.size > MAX_VIEW_BASELINES) {
      state.lastViews.delete(state.lastViews.keys().next().value)
    }
  }

  function getText(args) {
    let target = document.body
    if (args.selector) {
      const found = document.querySelectorAll(args.selector)
      if (found.length === 0) throw new PageError('bad-args', `selector matched nothing: ${args.selector}`)
      if (found.length > 1) {
        return {
          ok: true,
          text: `selector matched ${found.length} elements; showing the first:\n\n${truncate(elementText(found[0]), args.maxChars || DEFAULT_MAX_CHARS)}`,
          url: location.href,
          title: oneLine(document.title),
        }
      }
      target = found[0]
    }
    const text = truncate(elementText(target), args.maxChars || DEFAULT_MAX_CHARS)
    return { ok: true, text, url: location.href, title: oneLine(document.title) }
  }

  // -------------------------------------------------------------- interaction

  function resolve(args) {
    if (typeof args.index === 'number') {
      const el = state.elementById.get(args.index)
      if (el === undefined || !el.isConnected) {
        throw new PageError('content-unavailable', `element [${args.index}] is not in the current element list of this frame. Run browser_snapshot again to re-number.`)
      }
      return el
    }
    if (args.selector) {
      const found = document.querySelectorAll(args.selector)
      if (found.length === 0) throw new PageError('bad-args', `selector matched nothing: ${args.selector}`)
      if (found.length > 1) throw new PageError('bad-args', `selector matched ${found.length} elements; be more specific or use an index from browser_snapshot`)
      return found[0]
    }
    if (args.focused === true) {
      const el = document.activeElement
      if (el === null || el === document.body) throw new PageError('bad-args', 'nothing is focused in this frame')
      return el
    }
    throw new PageError('bad-args', 'an element needs an index from browser_snapshot, a selector, or focused:true')
  }

  async function settle(ms) {
    await new Promise((resolve) => setTimeout(resolve, ms))
  }

  async function waitForSettle() {
    const started = Date.now()
    while (Date.now() - started < 1500) {
      if (document.readyState === 'complete') break
      await settle(50)
    }
    await settle(120)
  }

  async function click(args) {
    const el = resolve(args)
    await scrollIntoView(el)
    if (args.trusted === true) {
      el.focus?.()
      const rect = el.getBoundingClientRect()
      const offset = frameOffset()
      const button = ['left', 'middle', 'right'].includes(args.button) ? args.button : 'left'
      const clicks = Math.max(1, Math.min(args.clicks || (args.action === 'dblclick' ? 2 : 1), 3))
      return {
        ok: true,
        trusted: {
          kind: 'click',
          x: Math.round(rect.left + rect.width / 2 + offset.x),
          y: Math.round(rect.top + rect.height / 2 + offset.y),
          button,
          clicks,
          role: roleOf(el),
          label: truncate(nameOf(el), 60) || roleOf(el),
        },
      }
    }
    const rect = el.getBoundingClientRect()
    const x = rect.left + rect.width / 2
    const y = rect.top + rect.height / 2
    const detail = Math.max(1, args.clicks || (args.action === 'dblclick' ? 2 : 1))
    el.focus?.()
    const base = {
      bubbles: true, cancelable: true, view: window,
      clientX: x, clientY: y, screenX: x, screenY: y,
      button: 0, buttons: 1, detail,
    }
    el.dispatchEvent(new PointerEvent('pointerover', { ...base, pointerId: 1, pointerType: 'mouse' }))
    el.dispatchEvent(new PointerEvent('pointerdown', { ...base, pointerId: 1, pointerType: 'mouse' }))
    el.dispatchEvent(new MouseEvent('mousedown', base))
    el.dispatchEvent(new PointerEvent('pointerup', { ...base, pointerId: 1, pointerType: 'mouse' }))
    el.dispatchEvent(new MouseEvent('mouseup', base))
    el.dispatchEvent(new MouseEvent('click', base))
    if (detail > 1 || args.action === 'dblclick') {
      el.dispatchEvent(new MouseEvent('dblclick', { ...base, detail: 2 }))
    }
    await waitForSettle()
    const label = truncate(nameOf(el), 60) || roleOf(el)
    const result = snapshot({ ...args, delta: false })
    return { ...result, text: `Clicked ${roleOf(el)} "${label}".\n\n${result.text}` }
  }

  async function type(args) {
    const el = args.focused === true && args.index === undefined && args.selector === undefined
      ? resolve({ focused: true })
      : resolve(args)
    await scrollIntoView(el)
    el.focus?.()
    if (args.trusted === true) {
      if (args.replace !== false) selectAllForReplace(el)
      return {
        ok: true,
        trusted: {
          kind: 'type',
          text: String(args.text ?? ''),
          fieldKind: formKind(el) || roleOf(el),
          label: truncate(fieldLabel(el), 40) || truncate(nameOf(el), 40) || 'unlabelled',
        },
      }
    }
    const text = String(args.text ?? '')
    const replace = args.replace !== false
    if (el.isContentEditable) {
      const current = el.innerText || ''
      el.innerText = replace ? text : current + text
      placeCaretAtEnd(el)
    } else {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
      const next = replace ? text : String(el.value ?? '') + text
      if (setter) setter.call(el, next)
      else el.value = next
      try { el.setSelectionRange?.(next.length, next.length) } catch { /* unsupported input types */ }
    }
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    await waitForSettle()
    const result = snapshot({ ...args, delta: false })
    const kind = formKind(el) || roleOf(el)
    return { ...result, text: `Typed ${text.length} char(s) into ${kind} "${truncate(fieldLabel(el), 40) || truncate(nameOf(el), 40) || 'unlabelled'}".\n\n${result.text}` }
  }

  function placeCaretAtEnd(el) {
    const range = document.createRange()
    range.selectNodeContents(el)
    range.collapse(false)
    const selection = getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
  }

  /**
   * Select an editable element's whole current content so a CDP insertText
   * replaces it instead of appending. Selection API only - no input events.
   * @param {Element} el - the input, textarea or contenteditable element.
   * @returns {void} nothing.
   */
  function selectAllForReplace(el) {
    try {
      if (el.isContentEditable) {
        const range = document.createRange()
        range.selectNodeContents(el)
        const selection = getSelection()
        selection?.removeAllRanges()
        selection?.addRange(range)
        return
      }
      if (typeof el.setSelectionRange === 'function') el.setSelectionRange(0, String(el.value ?? '').length)
    } catch {
      /* input types that do not support selection ranges */
    }
  }

  /**
   * Accumulated offset of this frame's viewport origin within the top page's
   * viewport, in CSS pixels. Trusted input coordinates are page-viewport
   * coordinates, so an element inside an iframe must add where the iframe sits.
   * @returns {{x: number, y: number}} this frame's offset in the page viewport.
   */
  function frameOffset() {
    let x = 0
    let y = 0
    let view = window
    while (view !== view.top) {
      const frame = view.frameElement
      if (frame === null) {
        throw new PageError('trusted-input-unavailable', 'trusted input cannot position this cross-origin frame; retry without trusted, or act on the top frame')
      }
      const rect = frame.getBoundingClientRect()
      x += rect.left + frame.clientLeft
      y += rect.top + frame.clientTop
      view = frame.ownerDocument.defaultView
    }
    return { x, y }
  }

  const KEY_ALIASES = {
    enter: 'Enter', tab: 'Tab', escape: 'Escape', esc: 'Escape', backspace: 'Backspace',
    delete: 'Delete', space: ' ', pageup: 'PageUp', pagedown: 'PageDown', home: 'Home', end: 'End',
    arrowup: 'ArrowUp', arrowdown: 'ArrowDown', arrowleft: 'ArrowLeft', arrowright: 'ArrowRight',
    up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight',
  }

  function keyName(raw) {
    const lower = String(raw).toLowerCase()
    if (KEY_ALIASES[lower] !== undefined) return KEY_ALIASES[lower]
    if (raw.length === 1) return raw
    return raw.charAt(0).toUpperCase() + raw.slice(1)
  }

  function keyCode(name) {
    if (name.length === 1) {
      if (/[a-zA-Z]/.test(name)) return `Key${name.toUpperCase()}`
      if (/[0-9]/.test(name)) return `Digit${name}`
      return ''
    }
    return name
  }

  // Chrome Windows virtual-key codes for Input.dispatchKeyEvent; 0 means
  // "no known code" and the devtools layer sends the key event anyway.
  const VIRTUAL_KEY_CODES = {
    Backspace: 8, Tab: 9, Enter: 13, ' ': 32, PageUp: 33, PageDown: 34,
    End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46,
  }

  /**
   * Windows virtual-key code for a normalized key name (F1-F12 -> 112-123,
   * a-z -> 65-90, 0-9 -> 48-57).
   * @param {string} name - the normalized key name from keyName().
   * @returns {number} the virtual-key code, or 0 when unknown.
   */
  function virtualKey(name) {
    if (VIRTUAL_KEY_CODES[name] !== undefined) return VIRTUAL_KEY_CODES[name]
    if (/^F([1-9]|1[0-2])$/.test(name)) return 111 + Number(name.slice(1))
    if (/^[a-zA-Z0-9]$/.test(name)) return name.toUpperCase().charCodeAt(0)
    return 0
  }

  async function press(args) {
    const el = (args.index === undefined && args.selector === undefined)
      ? (document.activeElement === document.body ? document.body : resolve({ focused: true }))
      : resolve(args)
    await scrollIntoView(el)
    el.focus?.()
    if (args.trusted === true) {
      const name = keyName(args.key)
      return {
        ok: true,
        trusted: {
          kind: 'press',
          key: name,
          code: keyCode(name),
          vk: virtualKey(name),
          modifiers: args.modifiers || [],
          repeat: Math.max(1, Math.min(args.repeat || 1, 50)),
        },
      }
    }
    const name = keyName(args.key)
    const code = keyCode(name)
    const modifiers = args.modifiers || []
    const init = {
      bubbles: true, cancelable: true, view: window,
      key: name, code,
      ctrlKey: modifiers.includes('ctrl'),
      altKey: modifiers.includes('alt'),
      shiftKey: modifiers.includes('shift'),
      metaKey: modifiers.includes('meta'),
      repeat: false,
    }
    const times = Math.max(1, Math.min(args.repeat || 1, 50))
    for (let i = 0; i < times; i += 1) {
      el.dispatchEvent(new KeyboardEvent('keydown', init))
      if (name === 'Enter' || name === ' ') {
        const text = name === ' ' ? ' ' : ''
        if (el.isContentEditable) {
          el.innerText = (el.innerText || '') + text
          el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text }))
        } else if (el.value !== undefined && el.tagName !== 'SELECT' && text !== '') {
          el.value = String(el.value) + text
          el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text }))
        }
      }
      el.dispatchEvent(new KeyboardEvent('keypress', init))
      el.dispatchEvent(new KeyboardEvent('keyup', init))
    }
    if (name === 'Tab') {
      // Synthetic key events never move focus on their own, so emulate the browser's
      // tab order here; otherwise pressing Tab in a form does nothing at all.
      const next = adjacentFocusable(el, modifiers.includes('shift'))
      if (next !== null) next.focus?.()
    }
    if (name === 'Enter' && el.tagName === 'INPUT') {
      const form = el.closest('form')
      if (form !== null && typeof form.requestSubmit === 'function') {
        try { form.requestSubmit() } catch { /* the page may handle Enter itself */ }
      }
    }
    await waitForSettle()
    const result = snapshot({ ...args, delta: false })
    return { ...result, text: `Pressed ${modifiers.length > 0 ? `${modifiers.join('+')}+` : ''}${name}.\n\n${result.text}` }
  }

  async function scroll(args) {
    const direction = args.direction || 'down'
    const step = args.amount || Math.max(200, Math.floor(innerHeight * 0.9))
    if (args.trusted === true) {
      const offset = frameOffset()
      const deltaY = direction === 'top' ? -10000000
        : direction === 'bottom' ? 10000000
          : (direction === 'down' ? step : -step)
      return {
        ok: true,
        trusted: {
          kind: 'scroll',
          x: Math.round(offset.x + innerWidth / 2),
          y: Math.round(offset.y + innerHeight / 2),
          deltaX: 0,
          deltaY,
          direction,
        },
      }
    }
    if (direction === 'top') window.scrollTo({ top: 0, behavior: 'instant' })
    else if (direction === 'bottom') window.scrollTo({ top: document.body.scrollHeight, behavior: 'instant' })
    else window.scrollBy({ top: direction === 'down' ? step : -step, behavior: 'instant' })
    await settle(250)
    const result = snapshot({ ...args, delta: args.delta === true })
    const y = Math.round(scrollY)
    const height = Math.max(1, document.body.scrollHeight)
    return { ...result, text: `Scrolled ${direction} to y=${y} of ${height}.\n\n${result.text}` }
  }

  async function wait(args) {
    const ms = Math.max(0, Math.min(args.ms === undefined ? 1500 : args.ms, 20000))
    await settle(ms)
    const result = snapshot({ ...args, delta: args.delta === true })
    // silent is internal: the background wants the bare snapshot text.
    if (args.silent === true) return result
    return { ...result, text: `Waited ${ms}ms.\n\n${result.text}` }
  }

  async function scrollIntoView(el) {
    if (typeof el.scrollIntoViewIfNeeded === 'function') el.scrollIntoViewIfNeeded(false)
    else el.scrollIntoView({ block: 'center', inline: 'nearest' })
    await settle(80)
  }

  function truncate(value, limit, marker = '\n[truncated]') {
    const text = String(value ?? '')
    if (text.length <= limit) return text
    return `${text.slice(0, limit)}${marker}`
  }

  function hash(value) {
    let h = 2166136261
    for (let i = 0; i < value.length; i += 1) {
      h ^= value.charCodeAt(i)
      h = Math.imul(h, 16777619)
    }
    return h.toString(16)
  }
})()
