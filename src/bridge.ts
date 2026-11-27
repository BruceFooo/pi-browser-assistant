/**
 * The pi side of the browser bridge: a loopback HTTP server that carries a
 * WebSocket control channel to the "pi Browser Assistant" browser extension.
 *
 * Lifecycle: `start()` binds 127.0.0.1 on the first free port from
 * {@link BRIDGE_PORTS}, materialises a shared secret under the extension data
 * directory, and waits for the browser extension to discover it through
 * `GET /piba/config` and connect to `GET /piba/bridge`.
 *
 * Trust model: the socket is loopback-only, and the discovery endpoint hands
 * out the bearer token only to requests with no `Origin` or with an extension
 * `Origin`, so a web page cannot read it (no CORS headers are emitted either).
 * The token still gates the control channel: holding it means being allowed to
 * act as the user's browser.
 *
 * @module
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import type { Socket } from 'node:net'
import path from 'node:path'

import {
  BRIDGE_PATH,
  BRIDGE_PORTS,
  CALL_QUEUE_TTL_MS,
  CONFIG_PATH,
  DEFAULT_CALL_TIMEOUT_MS,
  DEFAULT_MAX_INTERACTIVE_ITEMS,
  DEFAULT_SNAPSHOT_MAX_CHARS,
  HEALTH_PATH,
  HELLO_TIMEOUT_MS,
  PING_INTERVAL_MS,
  clampSnapshotChars,
  parseFrame,
  type BridgeCaps,
  type ClientFrame,
  type ServerFrame,
  type ToolResult,
} from './protocol.ts'
import { CLOSE_GOING_AWAY, CLOSE_NORMAL, CLOSE_POLICY, acceptUpgrade, type WsConnection } from './ws.ts'
import { VERSION } from './version.ts'

/**
 * How long a sibling-bridge probe may take.
 *
 * The probe only runs to explain a `not-connected` failure, so it must never add
 * real latency to a tool call: loopback answers in about a millisecond, and a
 * port with nothing behind it fails immediately. Anything slower than this is a
 * port worth ignoring.
 */
const PEER_PROBE_TIMEOUT_MS = 400

/** Coarse bridge state surfaced to the pi UI and to `/piba status`. */
import { probeBroker, SessionLink, SessionLinkError, type BrokerRosterEntry } from './session-link.ts'

export interface BridgeState {
  listening: boolean
  port: number | null
  instanceId: string
  connected: boolean
  extension: { version?: string; browser?: string; extensionId?: string } | null
  connectedAt: number | null
  lastAction: string | null
  lastError: string | null
  tokenPath: string
  /** Set when this pi speaks through the broker instead of owning a loopback port. */
  viaBroker?: {
    sessionKey: string
    brokerPort: number
    extensionLinked: boolean
    sessions: number
    leftover: { followed: number | null; opened: number[] } | null
    reconnectAttempts: number
  } | null
}

/** A bridge call failure with a machine-readable code. */
export class BridgeError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'BridgeError'
    this.code = code
  }
}

interface PendingCall {
  resolve(result: ToolResult): void
  reject(error: BridgeError): void
  timer: ReturnType<typeof setTimeout>
  name: string
  enqueuedAt: number
}

/** Options for one browser call. */
export interface CallOptions {
  timeoutMs?: number
  /** Serialize against other calls with the same key (normally the tab id). */
  queueKey?: string | number
  signal?: AbortSignal
  snapshotMaxChars?: number
}

/** Sink for asynchronous notices pushed by the browser extension. */
export type BridgeEventListener = (type: string, detail?: string) => void

/**
 * Owns the server, the single active extension connection, and the pending
 * call table.
 */
export class BrowserBridge {
  private server: Server | null = null
  private conn: WsConnection | null = null
  private connGeneration = 0
  private helloTimer: ReturnType<typeof setTimeout> | undefined
  private pingTimer: ReturnType<typeof setTimeout> | undefined
  private lastPongAt = 0
  private nextCallId = 1
  private readonly pending = new Map<number, PendingCall>()
  private readonly queues = new Map<string | number, Promise<void>>()
  private readonly state: BridgeState = {
    listening: false,
    port: null,
    instanceId: randomUUID(),
    connected: false,
    extension: null,
    connectedAt: null,
    lastAction: null,
    lastError: null,
    tokenPath: '',
  }

  private snapshotMaxChars = DEFAULT_SNAPSHOT_MAX_CHARS
  /** The tool names pi registered, advertised to the extension in hello.ok caps. */
  private toolNames: string[] = []

  /** Where the unpacked browser extension lives, for human-readable hints. */
  chromeExtensionDir = ''

  private readonly conns = new Map<number, WsConnection>()

  /**
   * Set when this pi speaks through the broker. The link itself is process-scoped
   * (held on globalThis) because pi reloads its own extensions whenever a session
   * is created, switched, or compacted; this field is only the current activation's
   * handle on it.
   */
  private link: SessionLink | null = null

  /** Which pi session this activation speaks for, and the one it just left. */
  private sessionInfo: { key: string; label: string; previousKey?: string } = { key: '', label: '' }

  readonly dataDir: string

  private readonly onEvent: BridgeEventListener

  /**
   * Ports this bridge may bind for the legacy direct link. Same override knob as
   * the broker's (`PIWA_BRIDGE_PORTS`), because a test that wants to be hermetic
   * cannot share the fixed ports with a broker that is already running.
   */
  private readonly ports: readonly number[]

  constructor(dataDir: string, onEvent: BridgeEventListener = () => {}) {
    this.dataDir = dataDir
    this.onEvent = onEvent
    // An unset variable must fall back to BRIDGE_PORTS, not to port 0: `''.split(',')`
    // yields `['']` and `Number('')` is 0, so the list has to be rejected as empty and
    // each entry filtered like the broker does (`n > 0`) before it is trusted.
    const fromEnv = (process.env.PIWA_BRIDGE_PORTS ?? '')
      .split(',')
      .map((part) => Number(part.trim()))
      .filter((n) => Number.isInteger(n) && n > 0 && n < 65_536)
    this.ports = fromEnv.length > 0 ? fromEnv : BRIDGE_PORTS
  }

  /** Current bridge state (live object; read-only by convention). */
  get status(): BridgeState {
    if (this.link !== null) {
      const link = this.link
      this.state.connected = link.connected
      this.state.viaBroker = {
        sessionKey: link.status.sessionKey,
        brokerPort: link.status.brokerPort,
        extensionLinked: link.status.extensionLinked,
        sessions: link.roster.length,
        leftover: link.status.leftover,
        reconnectAttempts: link.status.reconnectAttempts,
      }
    }
    return this.state
  }

  /**
   * Name the pi session this bridge speaks for, and optionally the session it
   * replaced. Must be set before start(): the broker keys per-session browser
   * state (which tab is followed, which tabs pi opened) by this key, and
   * previousKey is how a switched, created, or compacted session inherits the
   * state of the one it came from.
   * @param info - session id, optional label, optional predecessor session id.
   */
  setSessionInfo(info: { key: string; label?: string; previousKey?: string }): void {
    this.sessionInfo = { key: info.key, label: info.label ?? '', previousKey: info.previousKey }
  }

  /**
   * The other pi sessions currently sharing this browser, when on the broker.
   * @returns the broker roster, or null when this pi owns its own port.
   */
  brokerRoster(): { extensionLinked: boolean; sessions: BrokerRosterEntry[] } | null {
    if (this.link === null) return null
    return { extensionLinked: this.link.status.extensionLinked, sessions: this.link.roster }
  }

  /** Whether a browser extension is connected and callable. */
  get connected(): boolean {
    if (this.link !== null) return this.link.connected
    return this.state.connected && this.conn !== null
  }

  /**
   * Attach to the browser: through the broker when one is running (the normal
   * case), otherwise by binding one loopback port and being linked directly - the
   * fallback that predates the broker, so a pi still works without it.
   * @returns the resulting state.
   */
  async start(): Promise<BridgeState> {
    if (this.server !== null || this.link !== null) return this.state
    this.state.tokenPath = path.join(this.dataDir, 'token')
    const token = this.loadOrCreateToken()
    if (await this.startViaBroker(token)) return this.state

    let lastError: unknown = null
    for (const port of this.ports) {
      try {
        this.state.port = await this.listen(port, token)
        this.state.listening = true
        this.state.lastError = null
        this.writeRuntimeFile()
        return this.state
      } catch (error) {
        lastError = error
      }
    }
    this.state.lastError = `all bridge ports busy: ${this.ports.join(', ')} (${String(lastError)})`
    return this.state
  }

  /** Close the extension connection and the server. */
  stop(): void {
    this.clearTimers()
    this.conn?.close(CLOSE_GOING_AWAY, 'pi session ended')
    this.conn = null
    this.state.connected = false
    for (const [, call] of this.pending) {
      clearTimeout(call.timer)
      call.reject(new BridgeError('bridge-closed', 'the browser bridge is shutting down'))
    }
    this.pending.clear()
    this.server?.close()
    this.server = null
    this.state.listening = false
    // On the broker the socket belongs to the process, not to this activation: pi
    // shuts the session down and reloads the extension a moment later, and taking
    // the link down here would cost a reconnect on every single switch.
    this.link = null
  }

  /**
   * Adopt the process-scoped broker link, creating it on first use.
   * @param token - the shared piba token, checked by both ends.
   * @returns true when the link is up and this bridge should stop trying to bind a port.
   */
  private async startViaBroker(token: string): Promise<boolean> {
    // Tests set this to stay hermetic. Without it a broker that happens to be live
    // wins the probe, this bridge then refuses to bind a port by design, and the
    // fake extension in the harness has nothing to dial.
    if (process.env.PIWA_BROKER_DISABLE === '1') return false
    const broker = await probeBroker()
    if (broker === null) return false

    const holder = globalThis as Record<string, SessionLink | undefined>
    const key = this.sessionInfo.key !== '' ? this.sessionInfo.key : `pi-process-${process.pid}`
    let link = holder.__PIBA_SESSION_LINK__
    if (link === undefined) {
      link = new SessionLink(
        token,
        { key, label: this.sessionInfo.label, pid: process.pid, tools: this.toolNames, previousKey: this.sessionInfo.previousKey },
        this.onEvent,
      )
      holder.__PIBA_SESSION_LINK__ = link
      await link.start({ retry: true })
    } else {
      // Same process, new session id: keep the socket and re-register, so the
      // broker hands this session the tab the previous one was following.
      await link.rekey({ key, label: this.sessionInfo.label, tools: this.toolNames, pid: process.pid })
      if (!link.connected) await link.start({ retry: true })
    }

    // A link that is not up yet is still the right link: a broker was live when we
    // probed and the link retries on its own. Binding a port of our own here is what
    // used to leave one browser link per pi session, so we only ever fall back when
    // probeBroker found no broker at all.
    if (!link.connected) {
      this.state.lastError = link.status.lastError ?? 'waiting for the piba broker to accept the link'
    }
    this.link = link
    this.state.listening = true
    this.state.port = null
    if (link.connected) this.state.lastError = null
    return true
  }

  /**
   * Run one browser action.
   * @param name - action name (also the tool name).
   * @param args - action arguments.
   * @param opts - timeout, abort signal, and queue key.
   * @returns the browser result.
   */
  async call(name: string, args: Record<string, unknown>, opts: CallOptions = {}): Promise<ToolResult> {
    if (this.link !== null) return await this.callViaBroker(name, args, opts)
    if (!this.state.listening) await this.start()
    if (this.link !== null) return await this.callViaBroker(name, args, opts)
    const key = opts.queueKey ?? (typeof args.tab === 'number' ? args.tab : 'controlled')
    return this.enqueue(key, () => this.dispatch(name, args, opts))
  }

  /**
   * Send one call through the broker, translating its errors to BridgeError so
   * the tool layer cannot tell the two transports apart.
   */
  private async callViaBroker(name: string, args: Record<string, unknown>, opts: CallOptions): Promise<ToolResult> {
    const link = this.link as SessionLink
    const key = opts.queueKey ?? (typeof args.tab === 'number' ? args.tab : 'controlled')
    try {
      const result = await link.call(name, args, { timeoutMs: opts.timeoutMs, queueKey: key, signal: opts.signal })
      this.state.lastAction = name
      return result
    } catch (error) {
      if (error instanceof SessionLinkError) throw new BridgeError(error.code, error.message)
      throw error
    }
  }

  /**
   * Ask the connected extension to release the tabs it opened.
   * Best effort: never throws.
   */
  async releaseTabs(): Promise<void> {
    if (!this.connected) return
    try {
      await this.call('browser_release_tabs', {})
    } catch {
      /* nothing to release */
    }
  }

  /** Push a server-originated event to the extension UI. */
  notifyExtension(type: string, detail?: string): void {
    this.send({ t: 'event', type, detail })
  }

  // ------------------------------------------------------------- internals

  /**
   * Bind one port and start serving the extension.
   * @param port - the port to try; 0 asks the OS for a free one.
   * @param token - the shared secret the extension must present.
   * @returns the port actually bound, which is not `port` when `port` is 0.
   */
  private listen(port: number, token: string): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => this.handleHttp(req, res, token))
      server.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
        const url = (req.url ?? '').split('?')[0]
        if (url !== BRIDGE_PATH) {
          socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
        this.acceptSocket(req, socket, head, token)
      })
      server.on('clientError', () => {
        this.state.lastError = 'rejected a malformed HTTP request'
      })
      server.once('error', reject)
      server.listen({ host: '127.0.0.1', port }, () => {
        server.removeListener('error', reject)
        this.server = server
        const bound = server.address()
        resolve(typeof bound === 'object' && bound !== null ? bound.port : port)
      })
    })
  }

  private handleHttp(req: IncomingMessage, res: ServerResponse, token: string): void {
    const url = (req.url ?? '').split('?')[0]
    const host = String(req.headers.host ?? '')
    // Reject DNS-rebinding attempts: only loopback Host values are served.
    if (!/^127\.0\.0\.1(:\d+)?$/.test(host) && !/^localhost(:\d+)?$/.test(host)) {
      res.writeHead(403, { 'content-type': 'application/json' }).end('{"error":"host not allowed"}')
      return
    }
    if (req.method === 'GET' && url === HEALTH_PATH) {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        .end(JSON.stringify({
          ok: true,
          version: VERSION,
          instanceId: this.state.instanceId,
          port: this.state.port,
          connected: this.state.connected,
        }))
      return
    }
    if (req.method === 'GET' && url === CONFIG_PATH) {
      const origin = req.headers.origin
      const allowed = origin === undefined
        || typeof origin !== 'string'
        || origin.startsWith('chrome-extension://')
        || origin.startsWith('moz-extension://')
      if (!allowed) {
        res.writeHead(403, { 'content-type': 'application/json' }).end('{"error":"origin not allowed"}')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        .end(JSON.stringify({
          version: VERSION,
          instanceId: this.state.instanceId,
          port: this.state.port,
          wsPath: BRIDGE_PATH,
          token: this.state.connected ? '' : token,
        }))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not found"}')
  }

  private acceptSocket(req: IncomingMessage, socket: Socket, head: Buffer, token: string): void {
    socket.setNoDelay(true)
    const generation = ++this.connGeneration
    const connection = acceptUpgrade(req, socket, head, {
      onMessage: (text) => this.handleFrame(generation, text, token),
      onClose: (code, reason) => {
        this.conns.delete(generation)
        if (generation !== this.connGeneration) return
        this.detachConnection(`closed (${code} ${reason || 'no reason'})`)
      },
      onPong: () => {
        this.lastPongAt = Date.now()
      },
    })
    if (connection === null) return
    this.conns.set(generation, connection)
    this.clearTimers()
    this.helloTimer = setTimeout(() => {
      if (!this.state.connected) connection.close(CLOSE_POLICY, 'hello timeout')
    }, HELLO_TIMEOUT_MS)
  }

  private handleFrame(generation: number, raw: string, token: string): void {
    if (generation !== this.connGeneration) return
    const frame = parseFrame(raw)
    if (frame === null) {
      this.send({ t: 'error', code: 'bad-args', message: 'unrecognised frame' })
      return
    }
    if (frame.t === 'hello') {
      if (!sameSecret(token, frame.token)) {
        this.conns.get(generation)?.close(CLOSE_POLICY, 'bad token')
        this.state.lastError = 'a browser extension hello was rejected: bad token'
        return
      }
      this.attach(frame.info ?? {}, generation)
      return
    }
    if (!this.state.connected) return
    switch (frame.t) {
      case 'tool.result':
        this.settle(frame.id, frame)
        return
      case 'pong':
        this.lastPongAt = Date.now()
        return
      case 'ping':
        // Same answer the broker gives: the extension's keepalive is not an error.
        this.send({ t: 'pong' })
        return
      case 'event':
        this.onEvent(frame.type, frame.detail)
        return
      default:
        this.send({ t: 'error', code: 'bad-args', message: 'frame not allowed here' })
    }
  }

  private attach(info: NonNullable<BridgeState['extension']>, generation: number): void {
    for (const [other, conn] of this.conns) {
      if (other !== generation && conn.alive) conn.close(CLOSE_NORMAL, 'replaced by a newer connection')
    }
    this.conn = this.conns.get(generation) ?? null
    this.connGeneration = generation
    this.state.connected = true
    this.state.extension = info
    this.state.connectedAt = Date.now()
    this.state.lastError = null
    if (this.helloTimer !== undefined) clearTimeout(this.helloTimer)
    this.helloTimer = undefined
    this.lastPongAt = Date.now()
    this.pingTimer = setInterval(() => this.keepalive(), PING_INTERVAL_MS)
    this.send({ t: 'hello.ok', caps: this.caps() })
    this.onEvent('connected', describeExtension(this.state.extension))
  }

  private caps(): BridgeCaps {
    return {
      snapshotMaxChars: this.snapshotMaxChars,
      maxInteractiveItems: DEFAULT_MAX_INTERACTIVE_ITEMS,
      screenshot: true,
      tools: [...this.toolNames],
    }
  }

  /**
   * Record which browser tools pi registered, so the extension (and the side panel's
   * raw-call dropdown) lists the tools that actually exist in this pi process.
   * @param names - the registered tool names.
   * @returns {void} nothing.
   */
  setToolNames(names: string[]): void {
    this.toolNames = [...names]
  }

  private keepalive(): void {
    if (!this.conn?.alive) return
    if (Date.now() - this.lastPongAt > PING_INTERVAL_MS * 3) {
      this.conn.close(CLOSE_POLICY, 'stale connection')
      this.detachConnection('stale connection')
      return
    }
    this.conn.ping()
  }

  private detachConnection(reason: string): void {
    if (!this.state.connected && this.conn === null) return
    this.conn = null
    this.clearTimers()
    this.state.connected = false
    this.state.extension = null
    this.state.lastError = `browser extension disconnected: ${reason}`
    for (const [, call] of this.pending) {
      clearTimeout(call.timer)
      call.reject(new BridgeError('bridge-closed', `the browser extension connection ended (${reason})`))
    }
    this.pending.clear()
    this.onEvent('disconnected', reason)
  }

  private clearTimers(): void {
    if (this.helloTimer !== undefined) clearTimeout(this.helloTimer)
    if (this.pingTimer !== undefined) clearInterval(this.pingTimer)
    this.helloTimer = undefined
    this.pingTimer = undefined
  }

  private settle(id: number, frame: Extract<ClientFrame, { t: 'tool.result' }>): void {
    const call = this.pending.get(id)
    if (call === undefined) return
    this.pending.delete(id)
    clearTimeout(call.timer)
    if (frame.ok) {
      call.resolve(frame.result ?? {})
      return
    }
    call.reject(new BridgeError(frame.error?.code ?? 'action-failed', frame.error?.message ?? 'the browser action failed'))
  }

  private dispatch(name: string, args: Record<string, unknown>, opts: CallOptions): Promise<ToolResult> {
    if (!this.state.listening) {
      return Promise.reject(new BridgeError('internal', this.state.lastError ?? 'the bridge is not listening'))
    }
    if (!this.connected) {
      return this.probePeers().then((peer) => {
        if (peer === null) {
          throw new BridgeError(
            'not-connected',
            'the "pi Browser Assistant" browser extension is not connected. Load it in Chrome/Edge '
            + `(chrome://extensions \u2192 Developer mode \u2192 Load unpacked) from ${this.chromeExtensionDir || '<pi extension dir>/chrome-extension'}, `
            + 'then run /piba in pi to check the link. Pages you visit are read as untrusted data.',
          )
        }
        throw new BridgeError(
          'not-connected',
          `the browser extension is linked to another pi session (port ${peer.port}, instance ${peer.instanceId.slice(0, 8)}), not to this one yet. `
          + 'One extension serves every pi session on this machine, and it re-scans loopback about every 20 seconds, so this session gets its own link on its own - try the call again shortly. '
          + 'If it does not arrive, open the extension side panel in Chrome and press Reconnect. Run /piba for this session\'s bridge port. '
          + 'Note that both sessions drive the same browser: a tab one session follows is visible to the other.',
        )
      })
    }
    const id = this.nextCallId++
    const timeoutMs = opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS
    this.snapshotMaxChars = clampSnapshotChars(opts.snapshotMaxChars ?? this.snapshotMaxChars)
    return new Promise<ToolResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        this.send({ t: 'tool.cancel', id })
        reject(new BridgeError('timeout', `${name} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer, name, enqueuedAt: Date.now() })
      const sent = this.send({ t: 'tool.call', id, name, args, expiresAt: Date.now() + CALL_QUEUE_TTL_MS })
      if (!sent) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(new BridgeError('bridge-closed', 'the browser extension socket is not writable'))
      }
      this.state.lastAction = `${name} @ ${new Date().toISOString()}`
    })
  }

  /**
   * What the other pi bridges on this machine say about themselves.
   *
   * Each pi session runs its own loopback bridge, so this is how one pi can tell
   * the user that the browser is shared with another session, and which of them
   * the extension is actually linked to.
   * @returns One entry per sibling port that answers the health endpoint.
   */
  async peers(): Promise<Array<{ port: number; instanceId: string; connected: boolean; version: string | null }>> {
    const found: Array<{ port: number; instanceId: string; connected: boolean; version: string | null }> = []
    for (const port of this.ports) {
      if (port === this.state.port) continue
      try {
        const response = await fetch(`http://127.0.0.1:${port}${HEALTH_PATH}`, {
          signal: AbortSignal.timeout(PEER_PROBE_TIMEOUT_MS),
          cache: 'no-store',
        })
        if (!response.ok) continue
        const body = (await response.json()) as { port?: unknown; instanceId?: unknown; connected?: unknown; version?: unknown }
        found.push({
          port: typeof body.port === 'number' ? body.port : port,
          instanceId: typeof body.instanceId === 'string' ? body.instanceId : 'unknown',
          connected: body.connected === true,
          version: typeof body.version === 'string' ? body.version : null,
        })
      } catch {
        // Nothing on that port, or it is not answering. A dead port cannot tell
        // us anything useful, so it must not slow the caller down.
      }
    }
    return found
  }

  /**
   * Ask the sibling bridge ports whether the extension already holds a link to
   * another pi session.
   *
   * Chrome allows one copy of the extension, and that copy keeps a link to every
   * pi bridge it can find. When this bridge is listening but nothing has
   * connected, the usual reason is timing rather than a missing extension: this pi
   * started after the extension's last scan of loopback. Naming the session that
   * does hold the link also tells the user their browser is being shared.
   * @returns The peer holding the link, or null when no sibling bridge answers.
   */
  private async probePeers(): Promise<{ port: number; instanceId: string } | null> {
    for (const peer of await this.peers()) {
      if (peer.connected) return { port: peer.port, instanceId: peer.instanceId }
    }
    return null
  }

  /** Serialize calls that touch the same tab so reads cannot interleave writes. */
  private enqueue<T>(key: string | number, run: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve()
    const current = previous.then(run, run)
    this.queues.set(key, current.then(() => undefined, () => undefined))
    return current
  }

  private send(frame: ServerFrame): boolean {
    if (!this.conn?.alive) return false
    return this.conn.send(JSON.stringify(frame))
  }

  private loadOrCreateToken(): string {
    try {
      mkdirSync(this.dataDir, { recursive: true })
    } catch {
      /* already exists */
    }
    if (existsSync(this.state.tokenPath)) {
      const existing = readFileSync(this.state.tokenPath, 'utf8').trim()
      if (existing.length >= 32) return existing
    }
    const token = randomBytes(32).toString('hex')
    writeFileSync(this.state.tokenPath, `${token}\n`, { mode: 0o600 })
    return token
  }

  private writeRuntimeFile(): void {
    try {
      writeFileSync(
        path.join(this.dataDir, 'runtime.json'),
        `${JSON.stringify({
          port: this.state.port,
          instanceId: this.state.instanceId,
          pid: process.pid,
          startedAt: new Date().toISOString(),
          version: VERSION,
        }, null, 2)}\n`,
      )
    } catch {
      /* diagnostics only */
    }
  }
}

/** Compare secrets without leaking length or content through timing. */
function sameSecret(expected: string, given: string): boolean {
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(given ?? '', 'utf8')
  if (a.length !== b.length) {
    // Still run a comparison so the branches stay roughly equal cost.
    timingSafeEqual(a, a)
    return false
  }
  return timingSafeEqual(a, b)
}

function describeExtension(info: BridgeState['extension']): string {
  if (info === null) return 'browser extension'
  return [info.browser, info.version ? `v${info.version}` : ''].filter(Boolean).join(' ') || 'browser extension'
}
