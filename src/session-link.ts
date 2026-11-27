/**
 * The pi side of the piba broker.
 *
 * pi reloads its extension every time a session is created, switched, forked or
 * resumed — that reload used to be why each session ended up with its own browser
 * link. This client therefore lives on `globalThis`, one instance per pi *process*:
 * a reload adopts the instance that is already connected, so N sessions of one pi
 * keep one link, and the broker keeps their actions in one global queue.
 *
 * The broker owns the extension connection, the call-id space and the per-tab
 * queues; this client owns an id allocator, a queue of its own (so two calls in
 * the same pi never race), a timeout, and a reconnect loop that does not die when
 * the extension does. It speaks the `SessionFrame` dialect from protocol.ts.
 */
import {
  BROKER_PORT,
  CALL_QUEUE_TTL_MS,
  DEFAULT_CALL_TIMEOUT_MS,
  DEFAULT_MAX_INTERACTIVE_ITEMS,
  DEFAULT_SNAPSHOT_MAX_CHARS,
  HEALTH_PATH,
  SESSION_PATH,
  SESSION_RECONNECT_MS,
  clampSnapshotChars,
  parseSessionFrame,
  type BrokerRosterEntry,
  type BridgeCaps,
  type SessionFrame,
  type ToolResult,
} from './protocol.ts'

/** What the link looks like to the bridge and to the piba panel. */
export interface SessionLinkState {
  /** True while the WebSocket to the broker is open and registered. */
  connected: boolean
  /** False on purpose: a session link never listens; only the broker does. */
  listening: false
  /** Port the broker answers on. */
  brokerPort: number | null
  /** The session key this link is registered as (pi's session id). */
  sessionKey: string
  /** True when the broker reports a live extension behind the link. */
  extensionLinked: boolean
  /** What the browser-side extension reported about itself, when the broker passed it through. */
  extension: { version?: string, browser?: string, extensionId?: string } | null
  /** instanceId of the broker this link is registered with. */
  brokerInstanceId: string | null
  /** Last link failure, for the status line. */
  lastError: string | null
  /** Consecutive reconnect attempts since the link last connected. */
  reconnectAttempts: number
}

/** Callback shape reused from bridge.ts. */
export type SessionEventListener = (type: string, detail?: string) => void

/** Options for one call. */
export interface SessionCallOptions {
  /** Milliseconds before the call is abandoned. */
  timeoutMs?: number
  /** Serialization bucket. Defaults to the `tab` argument, like the bridge. */
  queueKey?: string | number
  /** Abandon the call when the tool call is aborted. */
  signal?: AbortSignal
  /** Snapshot budget for this call, as part of the caller's caps. */
  snapshotMaxChars?: number
}

/** Error carrying a stable code for the tool layer. */
export class SessionLinkError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

interface PendingCall {
  resolve: (result: ToolResult) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
  name: string
  queuedAt: number
  /** True once the frame reached the broker, so a drop knows it may have run. */
  sent: boolean
}

/** Someone waiting for the link to come back. */
interface LinkWaiter {
  resolve: () => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout> | undefined
}

interface BrokerInfo {
  role?: string
  version?: string
  instanceId?: string
  listening?: boolean
  sessionCount?: number
  extensionLinked?: boolean
  sessions?: unknown
}

/** A session the broker currently has registered, for `/piba` and the panel. */
export type { BrokerRosterEntry } from './protocol.ts'

const OPEN_HANDSHAKE_MS = 2_000
/**
 * How long one connection attempt waits for the socket plus the `register.ok`
 * before giving up. Kept well under SESSION_RECONNECT_MS so a failing attempt
 * never stacks on top of the retry cadence.
 */
const REGISTER_HANDSHAKE_MS = 1_500

/**
 * Ask the fixed broker port whether a broker is up. Used once per bridge start:
 * finding one means this pi must not bind a port of its own.
 * @param timeoutMs - how long to wait for the health probe.
 */
export async function probeBroker(timeoutMs = 800): Promise<BrokerInfo | null> {
  const url = `http://127.0.0.1:${BROKER_PORT}${HEALTH_PATH}`
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    if (!response.ok) return null
    const info = (await response.json()) as BrokerInfo
    return info.role === 'broker' ? info : null
  } catch {
    return null
  }
}

/**
 * One pi session's link to the broker. Lives on `globalThis` (see index.ts) so an
 * extension reload adopts the socket instead of opening a second one.
 */
export class SessionLink {
  /** The session key this link last registered as. */
  private keyInternal: string
  private label: string
  private pid: number
  private tools: string[]

  /**
   * This pi's own limits, stamped on every call. They size the answer for this
   * caller's context window, so they are never shared with another session.
   */
  private caps: BridgeCaps = {
    snapshotMaxChars: DEFAULT_SNAPSHOT_MAX_CHARS,
    maxInteractiveItems: DEFAULT_MAX_INTERACTIVE_ITEMS,
    screenshot: true,
    tools: [],
  }

  private socket: WebSocket | null = null
  /** Bumped on every deliberate close so a stale socket cannot retrigger anything. */
  private generation = 0
  private nextCallId = 1
  private readonly pending = new Map<number, PendingCall>()
  private readonly queues = new Map<string | number, Promise<void>>()
  /** Last time each queue key was used, so idle ones can be dropped. */
  private readonly queueTouched = new Map<string | number, number>()
  private keepalive: ReturnType<typeof setInterval> | undefined
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private connecting: Promise<boolean> | null = null
  private waiters: LinkWaiter[] = []
  private stopped = false

  private readonly state: SessionLinkState = {
    connected: false,
    listening: false,
    brokerPort: null,
    sessionKey: '',
    extensionLinked: false,
    extension: null,
    brokerInstanceId: null,
    lastError: null,
    reconnectAttempts: 0,
  }

  /** Kept alive while pending calls exist, for the error message. */
  private lastProbe: BrokerInfo | null = null
  /** The roster as the broker itself last reported it, on every register and change. */
  private rosterFromBroker: BrokerRosterEntry[] = []
  private probeInFlight: Promise<BrokerInfo | null> | null = null

  /** The shared piba token the broker checks on register. */
  private readonly token: string
  /** Where link/extension events go (the bridge's own listener). */
  private readonly onEvent: SessionEventListener

  constructor(
    token: string,
    info: { key: string; label?: string; pid?: number; tools?: string[] },
    onEvent: SessionEventListener = () => {},
  ) {
    this.token = token
    this.onEvent = onEvent
    this.keyInternal = info.key
    this.label = info.label ?? ''
    this.pid = info.pid ?? process.pid
    this.tools = info.tools ?? []
    this.caps = { ...this.caps, tools: this.tools }
    this.state.sessionKey = info.key
  }

  /** Snapshot of the link state. */
  get status(): SessionLinkState {
    return { ...this.state }
  }

  /** The session key this link speaks for right now. */
  get key(): string {
    return this.keyInternal
  }

  /** True while the socket is registered with the broker. */
  get connected(): boolean {
    return this.state.connected
  }

  /**
   * Pass one notice through to the extension (and from there to its panel) on
   * behalf of this session: `browser: ...` lines the human can see even when the
   * pi's own terminal is not in front of them.
   * @param type - notice type, e.g. `browser:user-closed-tab`.
   * @param detail - optional payload.
   * @returns true when the frame went out.
   */
  notify(type: string, detail?: string): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN) return false
    this.sendRaw({ t: 'event', type, detail })
    return true
  }

  /**
   * Name the session this link speaks for. The key is attribution only - the
   * browser state is shared (ADR-0002) - but the panel and the other sessions have
   * to be told, so a change mid-life re-registers on the open socket.
   * @param key - the session key pi is speaking for now.
   */
  setKey(key: string): void {
    if (key === this.keyInternal) return
    this.keyInternal = key
    this.state.sessionKey = key
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.sendRaw({ t: 'register', token: this.token, key: this.keyInternal, label: this.label, pid: this.pid, tools: this.tools })
    }
  }

  /**
   * Rename this session for the panel and the broker log.
   * @param label - human-readable handle.
   */
  setLabel(label: string): void {
    if (label === this.label) return
    this.label = label
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.sendRaw({ t: 'register', token: this.token, key: this.keyInternal, label: this.label, pid: this.pid, tools: this.tools })
    }
  }

  /** Which sessions the broker currently has registered, as reported by the broker. */
  get roster(): BrokerRosterEntry[] {
    return this.rosterFromBroker
  }

  /**
   * Open (or join an in-flight attempt at) the link.
   * @param opts.retry - keep retrying in the background after a failed attempt, so a
   * pi that loaded while the broker was restarting gets a browser a few seconds later.
   * There is no second link to fall back to: the broker is a hard dependency (ADR-0001).
   * @returns true if the link is registered by the time the promise resolves.
   */
  async start(opts: { retry?: boolean } = {}): Promise<boolean> {
    if (this.stopped) this.stopped = false
    if (this.state.connected) return true
    if (this.connecting !== null) return await this.connecting
    this.connecting = this.attempt()
    const up = await this.connecting
    this.connecting = null
    if (!up && opts.retry && !this.stopped) this.scheduleRetry()
    return up
  }

  /** Stop the link and fail everything in flight. */
  stop(): void {
    this.stopped = true
    this.clearTimers()
    const socket = this.socket
    this.socket = null
    this.generation += 1
    try {
      socket?.close()
    } catch {
      /* already gone */
    }
    this.state.connected = false
    this.state.brokerPort = null
    this.rejectAll(new SessionLinkError('bridge-closed', 'the browser bridge is shutting down'))
  }

  /**
   * Run one browser action through the broker.
   * @param name - action name (also the tool name).
   * @param args - action arguments.
   * @param options - timeout, abort signal, queue key.
   */
  async call(name: string, args: Record<string, unknown>, options: SessionCallOptions = {}): Promise<ToolResult> {
    if (!this.state.connected) {
      // A call that lands while the link is mid-reconnect waits for the link
      // instead of failing, because the link comes back on its own.
      const timeoutMs = Math.max(1, Math.min(options.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS, 15_000))
      await this.waitConnected(timeoutMs)
    }
    const key = options.queueKey ?? (typeof args.tab === 'number' ? args.tab : 'controlled')
    return this.enqueue(key, () => this.dispatch(name, args, options))
  }

  /** Ask the browser to release the tabs pi opened. Best effort. */
  async releaseTabs(): Promise<void> {
    if (!this.state.connected) return
    try {
      await this.call('browser_release_tabs', {})
    } catch {
      /* nothing to release */
    }
  }

  /**
   * Set this pi's limits for the calls that follow.
   * @param caps - the limits to advertise; omitted fields keep their current value.
   */
  setCaps(caps: Partial<BridgeCaps>): void {
    this.caps = {
      ...this.caps,
      ...(caps.snapshotMaxChars !== undefined ? { snapshotMaxChars: clampSnapshotChars(caps.snapshotMaxChars) } : {}),
      ...(caps.maxInteractiveItems !== undefined ? { maxInteractiveItems: caps.maxInteractiveItems } : {}),
      ...(caps.screenshot !== undefined ? { screenshot: caps.screenshot } : {}),
      ...(caps.tools !== undefined ? { tools: [...caps.tools] } : {}),
    }
  }

  /** The limits this link stamps on its calls. */
  get capsAdvertised(): BridgeCaps {
    return { ...this.caps, tools: [...this.caps.tools] }
  }

  /** Keep the tool list fresh, since the broker reports it to the panel. */
  setTools(tools: string[]): void {
    this.tools = [...tools]
    this.caps = { ...this.caps, tools: this.tools }
  }

  /** Resolve once the link is registered; reject after `timeoutMs`. */
  waitConnected(timeoutMs: number): Promise<void> {
    if (this.state.connected) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      const entry: LinkWaiter = { resolve, reject, timer: undefined }
      entry.timer = setTimeout(() => {
        this.dropWaiter(entry)
        reject(new SessionLinkError('bridge-down', `the piba broker is not answering on 127.0.0.1:${BROKER_PORT}; start it with \`npm run broker\``))
      }, timeoutMs)
      this.waiters.push(entry)
    })
  }

  private dropWaiter(entry: LinkWaiter): void {
    const at = this.waiters.indexOf(entry)
    if (at >= 0) this.waiters.splice(at, 1)
    if (entry.timer !== undefined) clearTimeout(entry.timer)
  }

  /**
   * One connection attempt: open, register, wait for `register.ok`.
   * @returns true when the broker accepted the registration.
   */
  private attempt(): Promise<boolean> {
    return new Promise<boolean>(resolve => {
      const generation = ++this.generation
      let settled = false
      let socket: WebSocket
      try {
        socket = new WebSocket(`ws://127.0.0.1:${BROKER_PORT}${SESSION_PATH}`)
      } catch (error) {
        this.state.lastError = error instanceof Error ? error.message : String(error)
        resolve(false)
        return
      }
      const finish = (up: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (!up && this.socket === socket) {
          this.socket = null
          try {
            socket.close()
          } catch {
            /* already gone */
          }
        }
        resolve(up)
      }
      const timer = setTimeout(() => {
        this.state.lastError = `the broker on port ${BROKER_PORT} did not answer the register handshake`
        finish(false)
      }, REGISTER_HANDSHAKE_MS)

      socket.addEventListener('open', () => {
        this.socket = socket
        this.state.brokerPort = BROKER_PORT
        this.sendRaw({ t: 'register', token: this.token, key: this.keyInternal, label: this.label, pid: this.pid, tools: this.tools })
      })
      socket.addEventListener('message', event => {
        if (this.socket !== socket) return
        const frame = parseSessionFrame(String((event as MessageEvent).data ?? ''))
        if (frame === null) return
        if (frame.t === 'register.ok') {
          this.state.connected = true
          this.state.sessionKey = frame.sessionKey
          this.state.extensionLinked = frame.extensionLinked === true
          this.state.brokerInstanceId = this.lastProbe?.instanceId ?? null
          this.state.lastError = null
          this.state.reconnectAttempts = 0
          this.clearRetryTimer()
          this.startKeepalive()
          this.flushWaiters()
          this.onEvent('connected', `session ${frame.sessionKey.slice(0, 8)}`)
          finish(true)
          return
        }
        if (frame.t === 'register.reject') {
          this.state.lastError = `${frame.code}: ${frame.message}`
          this.onEvent('disconnected', this.state.lastError)
          finish(false)
          return
        }
        this.handleFrame(frame)
      })
      socket.addEventListener('close', () => {
        if (this.socket === socket) this.socket = null
        if (this.generation !== generation) return
        this.state.connected = false
        this.state.extensionLinked = false
        this.clearKeepalive()
        const why = this.state.lastError ?? 'the broker link closed'
        this.rejectAll(new SessionLinkError('bridge-down', why))
        this.failWaiters(new SessionLinkError('bridge-down', why))
        this.onEvent('disconnected', why)
        // The broker restarting is routine operations, not an error a human has to
        // notice: this link re-registers on its own, and the browser state it lost
        // never existed - the browser state lives in the extension (ADR-0002).
        if (this.socket === null) this.scheduleRetry()
        finish(false)
      })
      socket.addEventListener('error', () => {
        // `close` follows, and that carries the detail; nothing to add here.
      })
    })
  }

  /** Background retry loop. Survives an extension reload because it is the link's own timer. */
  private scheduleRetry(): void {
    if (this.retryTimer !== undefined || this.stopped || this.state.connected) return
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined
      this.state.reconnectAttempts += 1
      this.probe()
        .then(info => {
          if (info === null) {
            this.state.lastError = `no piba broker on 127.0.0.1:${BROKER_PORT} (attempt ${this.state.reconnectAttempts})`
            this.scheduleRetry()
            return
          }
          void this.start({ retry: true }).then(up => {
            if (!up) this.scheduleRetry()
          })
        })
        .catch(() => this.scheduleRetry())
    }, SESSION_RECONNECT_MS)
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer)
      this.retryTimer = undefined
    }
  }

  /** Ask the broker who is registered, and whether an extension is behind it. */
  private async probe(): Promise<BrokerInfo | null> {
    if (this.probeInFlight !== null) return await this.probeInFlight
    this.probeInFlight = probeBroker().then(info => {
      this.probeInFlight = null
      if (info !== null) this.lastProbe = info
      return info
    })
    return await this.probeInFlight
  }

  /** Route one call and wait for its result. */
  private async dispatch(name: string, args: Record<string, unknown>, options: SessionCallOptions): Promise<ToolResult> {
    if (this.socket === null || !this.state.connected) {
      throw new SessionLinkError('bridge-down', this.state.lastError ?? 'the piba broker link is closed')
    }
    const id = this.nextCallId++
    const timeoutMs = options.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS
    return await new Promise<ToolResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        this.sendRaw({ t: 'tool.cancel', id })
        reject(new SessionLinkError('timeout', `${name} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer, name, queuedAt: Date.now(), sent: false })
      const abort = () => this.cancel(id)
      options.signal?.addEventListener('abort', abort)
      const caps = options.snapshotMaxChars !== undefined
        ? { ...this.caps, snapshotMaxChars: clampSnapshotChars(options.snapshotMaxChars) }
        : this.caps
      this.sendRaw({ t: 'tool.call', id, name, args, expiresAt: Date.now() + timeoutMs, caps })
      const call = this.pending.get(id)
      if (call !== undefined) call.sent = true
      if (options.signal?.aborted === true) this.cancel(id)
    })
  }

  /** Abort an in-flight call without waiting for the round trip. */
  cancel(id: number): void {
    const call = this.pending.get(id)
    if (call === undefined) return
    this.pending.delete(id)
    clearTimeout(call.timer)
    this.sendRaw({ t: 'tool.cancel', id })
    call.reject(new SessionLinkError('aborted', `the tool call ${call.name} was aborted`))
  }

  /** Handle broker-originated frames. */
  private handleFrame(frame: SessionFrame): void {
    switch (frame.t) {
      case 'tool.result': {
        const call = this.pending.get(frame.id)
        this.pending.delete(frame.id)
        if (call === undefined) return
        clearTimeout(call.timer)
        if (frame.ok) call.resolve(frame.result)
        else call.reject(new SessionLinkError(frame.error?.code ?? 'action-failed', frame.error?.message ?? `the browser refused ${call.name}`))
        return
      }
      case 'event':
        if (frame.type === 'extension.linked') {
          this.state.extensionLinked = true
          this.state.extension = parseExtensionInfo(frame.detail)
        }
        if (frame.type === 'extension.unlinked') {
          this.state.extensionLinked = false
          this.state.extension = null
        }
        this.onEvent(frame.type, frame.detail)
        return
      case 'sessions':
        // The broker's own view of the link plus who else is on it. This is what
        // keeps /piba status honest after the broker restarts underneath us.
        this.state.extensionLinked = frame.extensionLinked === true
        this.rosterFromBroker = Array.isArray(frame.sessions) ? frame.sessions : []
        this.onEvent('sessions', `${this.rosterFromBroker.length} pi on this broker`)
        return
      case 'error':
        this.state.lastError = `${frame.code}: ${frame.message}`
        this.onEvent(frame.code, frame.message)
        return
      case 'pong':
        return
      default:
        return
    }
  }

  /** Serialize calls per queue key so two calls in the same session never race. */
  private enqueue(key: string | number, run: () => Promise<ToolResult>): Promise<ToolResult> {
    const previous = this.queues.get(key) ?? Promise.resolve()
    let release!: () => void
    const ticket = new Promise<void>(resolve => {
      release = resolve
    })
    this.queueTouched.set(key, Date.now())
    this.pruneQueues()
    // The chain waits for the ticket rather than for `run()`, so a failing call
    // cannot poison the queue for the calls behind it.
    this.queues.set(key, previous.then(() => ticket).catch(() => undefined))
    return previous.then(() => run()).finally(release)
  }

  /** Drop queue entries nothing has touched for CALL_QUEUE_TTL_MS. */
  private pruneQueues(): void {
    if (this.queueTouched.size < 64) return
    const cut = Date.now() - CALL_QUEUE_TTL_MS
    for (const [k, at] of this.queueTouched) {
      if (at < cut) {
        this.queueTouched.delete(k)
        this.queues.delete(k)
      }
    }
  }

  private sendRaw(frame: SessionFrame): void {
    if (this.socket === null || this.socket.readyState !== 1) return
    this.socket.send(JSON.stringify(frame))
  }

  private startKeepalive(): void {
    this.clearKeepalive()
    this.keepalive = setInterval(() => {
      if (this.socket === null) return
      this.sendRaw({ t: 'ping' })
    }, 30_000)
  }

  private clearKeepalive(): void {
    if (this.keepalive !== undefined) {
      clearInterval(this.keepalive)
      this.keepalive = undefined
    }
  }

  private clearTimers(): void {
    this.clearKeepalive()
    this.clearRetryTimer()
  }

  private flushWaiters(): void {
    const list = this.waiters
    this.waiters = []
    for (const entry of list) entry.resolve()
  }

  private failWaiters(error: Error): void {
    const list = this.waiters
    this.waiters = []
    for (const entry of list) entry.reject(error)
  }

  private rejectAll(error: Error): void {
    for (const [, call] of this.pending) {
      clearTimeout(call.timer)
      call.reject(error)
    }
    this.pending.clear()
  }
}

/**
 * The broker passes what the extension said about itself as JSON in the
 * `extension.linked` event, so pi can name the browser it is driving.
 * @param detail - the event payload, expected to be a JSON object.
 * @returns the extension identity, or null when the payload is not one.
 */
function parseExtensionInfo(detail: string | undefined): SessionLinkState['extension'] {
  let parsed: unknown = null
  try {
    parsed = JSON.parse(String(detail ?? '{}'))
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object') return null
  const info = parsed as { version?: unknown, browser?: unknown, extensionId?: unknown }
  const text = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined)
  const version = text(info.version)
  const browser = text(info.browser)
  const extensionId = text(info.extensionId)
  if (version === undefined && browser === undefined && extensionId === undefined) return null
  return { version, browser, extensionId }
}
