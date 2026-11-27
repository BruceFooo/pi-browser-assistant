/**
 * The piba broker: one browser extension link, any number of pi sessions.
 *
 * Why this exists. Chrome allows exactly one copy of the browser extension, and
 * the extension holds the WebSocket (it dials a loopback bridge). When every pi
 * session ran its own bridge, every session needed its own port and its own
 * link: pi reloads its extensions when a session is created or switched, so a
 * switch closed the old bridge and bound a new port, and the extension only
 * notices a new bridge when it next scans loopback. That made switching sessions
 * on a phone console feel like losing the browser.
 *
 * The broker collapses that into a single link:
 *
 *   pi session  --ws-->  BROKER_PORT (47870)  --ws-->  extension (47860-47867)
 *
 * - To the extension the broker is just another pi bridge: same discovery
 *   endpoints, same hello/token handshake, same tool frames. The only addition is
 *   the optional `s` field on `tool.call`, which names the pi session a call
 *   belongs to so the extension keeps each session's followed tab, snapshot
 *   baseline and tab ownership apart.
 * - To a pi session the broker is a server it connects OUT to, so a session that
 *   starts after the browser was opened, or after a switch or a restart, simply
 *   registers and works. No port hunting, no re-scan wait, no lost link.
 *
 * Lifetime: the broker is meant to run as a machine service (see
 * `service/piba-broker.xml`). If it is not running, pi falls back to the older
 * per-session bridge, which still works - it just has the old switching cost.
 *
 * Security: unchanged. Everything is loopback-only, the shared token gates both
 * sides, the discovery endpoint only hands the token to requests with no Origin
 * or an extension Origin, and page content remains untrusted data.
 *
 * @module
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import type { Socket } from 'node:net'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  BRIDGE_PATH,
  BRIDGE_PORTS,
  BROKER_PORT,
  CALL_QUEUE_TTL_MS,
  CONFIG_PATH,
  DEFAULT_CALL_TIMEOUT_MS,
  DEFAULT_MAX_INTERACTIVE_ITEMS,
  DEFAULT_SNAPSHOT_MAX_CHARS,
  HEALTH_PATH,
  HELLO_TIMEOUT_MS,
  PING_INTERVAL_MS,
  REGISTER_TIMEOUT_MS,
  SESSION_MEMORY_TTL_MS,
  SESSION_PATH,
  parseFrame,
  parseSessionFrame,
  type BridgeCaps,
  type ClientFrame,
  type ServerFrame,
  type SessionFrame,
  type ToolResult,
} from './protocol.ts'
import { CLOSE_GOING_AWAY, CLOSE_NORMAL, CLOSE_POLICY, acceptUpgrade, type WsConnection } from './ws.ts'
import { VERSION } from './version.ts'

/** Per-session browser state the broker keeps, so a re-linked session is told what it left behind. */
interface SessionMemory {
  key: string
  label: string
  /** The tab this session was last following. */
  followed: number | null
  /** Tabs this session opened. The extension enforces this; the broker mirrors it for hints and for migration. */
  opened: Set<number>
  seenAt: number
}

/** One connected pi session. */
interface SessionLink {
  id: number
  ws: WsConnection
  key: string
  label: string
  pid: number | null
  tools: string[]
  /** The session's own call-id space; the broker maps it to the extension's. */
  pending: Map<number, number>
  lastPongAt: number
  registerTimer: ReturnType<typeof setTimeout> | undefined
}

/** A call in flight towards the extension. */
interface RelayCall {
  session: number
  sessionId: number
  name: string
  /** The args the session sent, kept so a result can update tab bookkeeping. */
  args: Record<string, unknown>
  timer: ReturnType<typeof setTimeout>
  /**
   * Unblocks the queue this call was holding. The per-tab queue must stay busy
   * for the whole round trip - releasing it as soon as the call was written
   * would let two sessions drive the same tab at the same time.
   */
  resolve: () => void
}

/** What `/piba health` and the broker's own log report. */
export interface BrokerState {
  listening: boolean
  /** The port the extension dials (a member of BRIDGE_PORTS). */
  bridgePort: number | null
  /** The port pi sessions dial. */
  sessionPort: number
  instanceId: string
  extensionLinked: boolean
  extension: { version?: string; browser?: string; extensionId?: string } | null
  sessionCount: number
  lastError: string | null
}

/** Sink for broker notices (stderr in the service, the test harness otherwise). */
export type BrokerLog = (message: string, level?: 'info' | 'warn' | 'error') => void

/**
 * Holds the extension link and multiplexes pi sessions over it.
 */
export class PibaBroker {
  private bridgeServer: Server | null = null
  private sessionServer: Server | null = null
  private extConn: WsConnection | null = null
  private extGeneration = 0
  private helloTimer: ReturnType<typeof setTimeout> | undefined
  private pingTimer: ReturnType<typeof setTimeout> | undefined
  private sessionPingTimer: ReturnType<typeof setInterval | undefined>
  private lastPongAt = 0
  private nextExtCallId = 1
  private nextSessionId = 1
  private readonly relay = new Map<number, RelayCall>()
  /** session link id -> session's call id -> broker call id. */
  private readonly sessionCalls = new Map<number, Map<number, number>>()
  private readonly sessions = new Map<number, SessionLink>()
  private readonly memory = new Map<string, SessionMemory>()
  /** pid -> the session key that process last used, so a fork inherits its tabs. */
  private readonly lastKeyByPid = new Map<number, string>()
  private readonly queues = new Map<string | number, Promise<void>>()
  private toolNames = new Set<string>()
  private stopping = false

  /**
   * Ports the broker listens on. Defaults are the compiled-in ones; the env overrides exist so
   * the tests can run a whole broker on throwaway ports instead of fighting a live one.
   */
  readonly bridgePorts: readonly number[]
  readonly sessionPort: number

  private readonly state: BrokerState = {
    listening: false,
    bridgePort: null,
    sessionPort: BROKER_PORT,
    instanceId: randomUUID(),
    extensionLinked: false,
    extension: null,
    sessionCount: 0,
    lastError: null,
  }

  readonly dataDir: string
  private readonly token: string
  private readonly log: BrokerLog

  /**
   * @param dataDir - shared data directory holding the token (defaults to the pi extension's).
   * @param log - where to report what the broker is doing.
   * @param opts - port overrides (also `PIWA_BRIDGE_PORTS` / `PIWA_BROKER_PORT`).
   */
  constructor(
    dataDir: string,
    log: BrokerLog = (message) => process.stderr.write(`[piba-broker] ${message}\n`),
    opts: { bridgePorts?: readonly number[]; sessionPort?: number } = {},
  ) {
    this.dataDir = dataDir
    this.log = log
    const fromEnv = (process.env.PIWA_BRIDGE_PORTS ?? '')
      .split(',')
      .map((part) => Number(part.trim()))
      .filter((n) => Number.isInteger(n) && n > 0 && n < 65_536)
    this.bridgePorts = opts.bridgePorts ?? (fromEnv.length > 0 ? fromEnv : BRIDGE_PORTS)
    const sessionFromEnv = Number(process.env.PIWA_BROKER_PORT)
    this.sessionPort = opts.sessionPort ?? (Number.isInteger(sessionFromEnv) && sessionFromEnv > 0 ? sessionFromEnv : BROKER_PORT)
    this.state.sessionPort = this.sessionPort
    this.token = loadOrCreateToken(dataDir)
  }

  /** Live broker state (read-only by convention). */
  get status(): BrokerState {
    this.state.sessionCount = this.sessions.size
    return this.state
  }

  /**
   * Bind both listeners.
   * @returns the resulting state.
   */
  async start(): Promise<BrokerState> {
    if (this.state.listening) return this.state
    let lastError: unknown = null
    for (const port of this.bridgePorts) {
      try {
        await this.listenBridge(port)
        this.state.bridgePort = port
        break
      } catch (error) {
        lastError = error
      }
    }
    if (this.state.bridgePort === null) {
      this.state.lastError = `no free bridge port in ${this.bridgePorts.join(', ')} (${String(lastError)})`
      throw new Error(this.state.lastError)
    }
    try {
      await this.listenSessions(this.sessionPort)
    } catch (error) {
      this.bridgeServer?.close()
      this.bridgeServer = null
      this.state.bridgePort = null
      this.state.lastError = `the session port ${this.sessionPort} is busy: ${String(error)}`
      throw new Error(this.state.lastError)
    }
    this.state.listening = true
    this.state.lastError = null
    this.sessionPingTimer = setInterval(() => this.keepaliveSessions(), PING_INTERVAL_MS)
    this.writeBrokerFile()
    this.log(`listening: extension link on ${this.state.bridgePort}, pi sessions on ${this.sessionPort}`)
    return this.state
  }

  /** Close every socket and listener. */
  stop(): void {
    this.stopping = true
    this.clearTimers()
    if (this.sessionPingTimer !== undefined) clearInterval(this.sessionPingTimer)
    this.sessionPingTimer = undefined
    this.extConn?.close(CLOSE_GOING_AWAY, 'broker stopping')
    this.extConn = null
    for (const [, call] of this.relay) {
      clearTimeout(call.timer)
      this.rejectSessionCall(call, 'bridge-closed', 'the broker is shutting down')
    }
    this.relay.clear()
    for (const [, session] of this.sessions) session.ws.close(CLOSE_GOING_AWAY, 'broker stopping')
    this.sessions.clear()
    this.sessionCalls.clear()
    this.bridgeServer?.close()
    this.sessionServer?.close()
    this.bridgeServer = null
    this.sessionServer = null
    this.state.listening = false
    this.state.extensionLinked = false
    this.state.sessionCount = 0
  }

  // ------------------------------------------------------- extension facing

  private listenBridge(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => this.handleBridgeHttp(req, res))
      server.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
        if ((req.url ?? '').split('?')[0] !== BRIDGE_PATH) {
          socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
        this.acceptBridgeSocket(req, socket, head)
      })
      server.once('error', reject)
      server.listen({ host: '127.0.0.1', port }, () => {
        server.removeListener('error', reject)
        this.bridgeServer = server
        resolve()
      })
    })
  }

  private handleBridgeHttp(req: IncomingMessage, res: ServerResponse): void {
    if (!loopbackHost(req)) {
      res.writeHead(403, { 'content-type': 'application/json' }).end('{"error":"host not allowed"}')
      return
    }
    const url = (req.url ?? '').split('?')[0]
    if (req.method === 'GET' && url === HEALTH_PATH) {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({
        ok: true,
        version: VERSION,
        role: 'broker',
        instanceId: this.state.instanceId,
        port: this.state.bridgePort,
        connected: this.state.extensionLinked,
        sessions: this.sessions.size,
      }))
      return
    }
    if (req.method === 'GET' && url === CONFIG_PATH) {
      // Same origin gate as a plain bridge: a web page must not read the token.
      const origin = req.headers.origin
      const allowed = origin === undefined
        || typeof origin !== 'string'
        || origin.startsWith('chrome-extension://')
        || origin.startsWith('moz-extension://')
      if (!allowed) {
        res.writeHead(403, { 'content-type': 'application/json' }).end('{"error":"origin not allowed"}')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({
        version: VERSION,
        role: 'broker',
        instanceId: this.state.instanceId,
        port: this.state.bridgePort,
        wsPath: BRIDGE_PATH,
        token: this.state.extensionLinked ? '' : this.token,
      }))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not found"}')
  }

  private acceptBridgeSocket(req: IncomingMessage, socket: Socket, head: Buffer): void {
    socket.setNoDelay(true)
    const generation = ++this.extGeneration
    const connection = acceptUpgrade(req, socket, head, {
      onMessage: (text) => this.handleBridgeFrame(generation, text),
      onClose: (code, reason) => {
        if (generation !== this.extGeneration) return
        this.detachExtension(`closed (${code} ${reason || 'no reason'})`)
      },
      onPong: () => {
        this.lastPongAt = Date.now()
      },
    })
    if (connection === null) return
    this.extConn = connection
    this.clearTimers()
    this.helloTimer = setTimeout(() => {
      if (!this.state.extensionLinked) connection.close(CLOSE_POLICY, 'hello timeout')
    }, HELLO_TIMEOUT_MS)
  }

  private handleBridgeFrame(generation: number, raw: string): void {
    if (generation !== this.extGeneration) return
    const frame = parseFrame(raw)
    if (frame === null) {
      this.sendToExtension({ t: 'error', code: 'bad-args', message: 'unrecognised frame' })
      return
    }
    if (frame.t === 'hello') {
      if (!sameSecret(this.token, frame.token)) {
        this.extConn?.close(CLOSE_POLICY, 'bad token')
        this.state.lastError = 'an extension hello was rejected: bad token'
        this.log('an extension hello was rejected: bad token', 'warn')
        return
      }
      this.attachExtension(frame.info ?? {})
      return
    }
    if (!this.state.extensionLinked) return
    switch (frame.t) {
      case 'tool.result':
        this.settleExtensionCall(frame)
        return
      case 'pong':
        this.lastPongAt = Date.now()
        return
      case 'ping':
        // The extension keeps us honest too (offscreen.js sends {t:'ping'} every 30s).
        // Answer it, instead of calling the keepalive an unrecognised frame.
        this.sendToExtension({ t: 'pong' })
        return
      case 'event':
        // Extension-originated notices go to every session that cares.
        for (const [, session] of this.sessions) this.sendToSession(session, { t: 'event', type: frame.type, detail: frame.detail })
        return
      default:
        this.sendToExtension({ t: 'error', code: 'bad-args', message: 'frame not allowed here' })
    }
  }

  private attachExtension(info: NonNullable<BrokerState['extension']>): void {
    this.state.extensionLinked = true
    this.state.extension = info
    this.state.lastError = null
    if (this.helloTimer !== undefined) clearTimeout(this.helloTimer)
    this.helloTimer = undefined
    this.lastPongAt = Date.now()
    this.pingTimer = setInterval(() => this.keepaliveExtension(), PING_INTERVAL_MS)
    this.sendToExtension({ t: 'hello.ok', caps: this.caps() })
    this.log(`browser extension linked (${describeExtension(info)}); ${this.sessions.size} session(s) waiting`)
    for (const [, session] of this.sessions) {
      this.sendToSession(session, { t: 'event', type: 'extension.linked', detail: describeExtension(info) })
    }
  }

  private detachExtension(reason: string): void {
    if (!this.state.extensionLinked && this.extConn === null) return
    this.extConn = null
    this.clearTimers()
    this.state.extensionLinked = false
    this.state.extension = null
    this.state.lastError = `browser extension disconnected: ${reason}`
    for (const [, call] of this.relay) {
      clearTimeout(call.timer)
      this.rejectSessionCall(call, 'bridge-closed', `the browser extension link ended (${reason})`)
    }
    this.relay.clear()
    this.log(`browser extension unlinked: ${reason}`, 'warn')
    for (const [, session] of this.sessions) this.sendToSession(session, { t: 'event', type: 'extension.unlinked', detail: reason })
  }

  private keepaliveExtension(): void {
    if (!this.extConn?.alive) return
    if (Date.now() - this.lastPongAt > PING_INTERVAL_MS * 3) {
      this.extConn.close(CLOSE_POLICY, 'stale connection')
      this.detachExtension('stale connection')
      return
    }
    this.extConn.ping()
  }

  /**
   * Drop sessions that stopped answering. A dead socket left registered would
   * keep showing a session in the panel and keep owning tabs nobody is driving.
   */
  private keepaliveSessions(): void {
    const cutoff = Date.now() - PING_INTERVAL_MS * 3
    for (const [, session] of [...this.sessions]) {
      if (session.key === '') continue
      if (session.lastPongAt >= cutoff) {
        session.ws.ping()
        continue
      }
      session.ws.close(CLOSE_POLICY, 'stale connection')
      this.dropSession(session)
      this.log(`dropped a silent pi session: ${session.label}`, 'warn')
    }
  }

  private caps(): BridgeCaps {
    return {
      snapshotMaxChars: DEFAULT_SNAPSHOT_MAX_CHARS,
      maxInteractiveItems: DEFAULT_MAX_INTERACTIVE_ITEMS,
      screenshot: true,
      // Every session registers the same tool list (same extension code in every
      // pi), so the union is what the panel should offer.
      tools: [...this.toolNames],
    }
  }

  // -------------------------------------------------------- session facing

  private listenSessions(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => this.handleSessionHttp(req, res))
      server.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
        if ((req.url ?? '').split('?')[0] !== SESSION_PATH) {
          socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
        this.acceptSessionSocket(req, socket, head)
      })
      server.once('error', reject)
      server.listen({ host: '127.0.0.1', port }, () => {
        server.removeListener('error', reject)
        this.sessionServer = server
        resolve()
      })
    })
  }

  private handleSessionHttp(req: IncomingMessage, res: ServerResponse): void {
    if (!loopbackHost(req)) {
      res.writeHead(403, { 'content-type': 'application/json' }).end('{"error":"host not allowed"}')
      return
    }
    const url = (req.url ?? '').split('?')[0]
    // The health endpoint is how a pi decides whether a broker exists before it
    // falls back to running its own bridge. No secrets, and deliberately no
    // /piba/config here: the extension must never mistake this port for a bridge.
    if (req.method === 'GET' && (url === HEALTH_PATH || url === '/')) {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({
        ok: true,
        version: VERSION,
        role: 'broker',
        instanceId: this.state.instanceId,
        sessionPort: this.sessionPort,
        bridgePort: this.state.bridgePort,
        extensionLinked: this.state.extensionLinked,
        sessions: [...this.sessions.values()].map((session) => ({
          key: session.key,
          label: session.label,
          pid: session.pid,
        })),
      }))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not found"}')
  }

  private acceptSessionSocket(req: IncomingMessage, socket: Socket, head: Buffer): void {
    socket.setNoDelay(true)
    const id = this.nextSessionId++
    let link: SessionLink | null = null
    const connection = acceptUpgrade(req, socket, head, {
      onMessage: (text) => this.handleSessionFrame(id, text),
      onClose: () => {
        if (link !== null) this.dropSession(link)
        else this.sessions.delete(id)
      },
      onPong: () => {
        if (link !== null) link.lastPongAt = Date.now()
      },
    })
    if (connection === null) return
    // An unregistered socket is a pi that connected and said nothing: it holds a
    // slot on a loopback port that other pi sessions need.
    const registerTimer = setTimeout(() => {
      if (link !== null) return
      connection.close(CLOSE_POLICY, 'register timeout')
      this.sessions.delete(id)
    }, REGISTER_TIMEOUT_MS)
    link = {
      id,
      ws: connection,
      key: '',
      label: '',
      pid: null,
      tools: [],
      pending: new Map(),
      lastPongAt: Date.now(),
      registerTimer,
    }
    this.sessions.set(id, link)
  }

  private handleSessionFrame(id: number, raw: string): void {
    const link = this.sessions.get(id)
    if (link === undefined) return
    const frame = parseSessionFrame(raw)
    if (frame === null) {
      this.sendToSession(link, { t: 'error', code: 'bad-args', message: 'unrecognised frame' })
      return
    }
    if (frame.t === 'register') {
      if (link.key !== '') {
        this.sendToSession(link, { t: 'register.reject', code: 'bad-args', message: 'this socket is already registered' })
        return
      }
      if (!sameSecret(this.token, frame.token)) {
        this.sendToSession(link, { t: 'register.reject', code: 'not-connected', message: 'bad token: this pi does not share the broker token' })
        link.ws.close(CLOSE_POLICY, 'bad token')
        return
      }
      this.registerSession(link, frame)
      return
    }
    if (link.key === '') return
    switch (frame.t) {
      case 'tool.call':
        this.relayToExtension(link, frame)
        return
      case 'tool.cancel':
        this.cancelSessionCall(link, frame.id)
        return
      case 'pong':
        link.lastPongAt = Date.now()
        return
      case 'ping':
        this.sendToSession(link, { t: 'pong' })
        return
      case 'event':
        this.handleSessionEvent(link, frame.type, frame.detail)
        return
      default:
        this.sendToSession(link, { t: 'error', code: 'bad-args', message: 'frame not allowed here' })
    }
  }

  /**
   * Adopt a session, hand it what it left behind, and tell every other session
   * who is on the browser now.
   */
  private registerSession(link: SessionLink, frame: Extract<SessionFrame, { t: 'register' }>): void {
    if (link.registerTimer !== undefined) clearTimeout(link.registerTimer)
    link.registerTimer = undefined
    link.key = frame.key
    link.label = frame.label ?? frame.key.slice(0, 12)
    link.pid = typeof frame.pid === 'number' ? frame.pid : null
    link.tools = Array.isArray(frame.tools) ? frame.tools.filter((name) => typeof name === 'string') : []
    for (const name of link.tools) this.toolNames.add(name)

    // A pi that switched session inside the same process gets the previous
    // session's browser state: pi's fork/compaction or a switch keeps the same
    // human sitting at the same browser, and "which tabs did I open" must not
    // reset to nothing.
    const inheritedKey = this.inheritKeyFor(frame, link)
    const memory = this.memoryFor(link.key, link.label, inheritedKey)
    if (inheritedKey !== null && inheritedKey !== link.key) {
      // A switch asks the extension to close what the previous session opened, except
      // the tab it was following - that one is the handoff. An empty list means the pi
      // process itself came back (reload, crash, restart), where the tabs stay open.
      const bySwitch = typeof frame.previousKey === 'string' && frame.previousKey === inheritedKey
      const close = bySwitch ? [...memory.opened].filter(tab => tab !== memory.followed) : []
      this.sendToExtension({ t: 'event', type: 'session.migrate', detail: JSON.stringify({ from: inheritedKey, to: link.key, close }) })
      for (const tab of close) memory.opened.delete(tab)
      this.log(`session state moved ${inheritedKey} -> ${link.key} (${memory.opened.size} tab(s)${close.length > 0 ? `, asked the extension to close ${close.length}` : ''})`)
    }
    if (link.pid !== null) this.lastKeyByPid.set(link.pid, link.key)

    this.sendToSession(link, {
      t: 'register.ok',
      sessionKey: link.key,
      extensionLinked: this.state.extensionLinked,
      leftover: { followed: memory.followed, opened: [...memory.opened] },
    })
    this.broadcastSessions()
    this.log(`session registered: ${link.label} (${link.key.slice(0, 8)}) -> ${this.sessions.size} live`)
  }

  /** Which older session key, if any, this session inherits browser state from. */
  private inheritKeyFor(frame: Extract<SessionFrame, { t: 'register' }>, link: SessionLink): string | null {
    if (typeof frame.previousKey === 'string' && frame.previousKey !== '' && this.memory.has(frame.previousKey)) return frame.previousKey
    if (link.pid !== null) {
      const previous = this.lastKeyByPid.get(link.pid)
      if (previous !== undefined && previous !== link.key && this.memory.has(previous)) return previous
    }
    return null
  }

  /** Per-session browser memory, created (or inherited) on demand. */
  private memoryFor(key: string, label: string, inheritFrom: string | null): SessionMemory {
    let memory = this.memory.get(key)
    if (memory === undefined) {
      const source = inheritFrom === null ? null : this.memory.get(inheritFrom) ?? null
      memory = {
        key,
        label,
        followed: source?.followed ?? null,
        opened: new Set(source?.opened ?? []),
        seenAt: Date.now(),
      }
      this.memory.set(key, memory)
    }
    memory.label = label
    memory.seenAt = Date.now()
    return memory
  }

  private dropSession(link: SessionLink): void {
    if (!this.sessions.delete(link.id)) return
    if (link.registerTimer !== undefined) clearTimeout(link.registerTimer)
    for (const [sessionId, extId] of link.pending) {
      const call = this.relay.get(extId)
      if (call === undefined) continue
      this.relay.delete(extId)
      clearTimeout(call.timer)
      call.resolve()
      // The pi is gone; the page action may still land, but nobody is waiting for
      // it, and a stale result must not be attributed to a session that no longer
      // exists. Ask the extension to drop it from its queue.
      this.sendToExtension({ t: 'tool.cancel', id: extId })
    }
    link.pending.clear()
    this.sessionCalls.delete(link.id)
    const left = link.key === '' ? undefined : this.memory.get(link.key)
    if (left !== undefined) left.seenAt = Date.now()
    this.sweepMemory()
    this.broadcastSessions()
    this.log(`session left: ${link.label || link.key} (${this.sessions.size} live)`)
  }

  /** Forget sessions that have been gone long enough that nobody will resume them. */
  private sweepMemory(): void {
    const cutoff = Date.now() - SESSION_MEMORY_TTL_MS
    const live = new Set([...this.sessions.values()].map((session) => session.key))
    for (const [key, memory] of this.memory) {
      if (live.has(key)) continue
      if (memory.seenAt >= cutoff) continue
      this.memory.delete(key)
    }
    for (const [pid, key] of this.lastKeyByPid) {
      if (!this.memory.has(key)) this.lastKeyByPid.delete(pid)
    }
  }

  /**
   * A session-side notice. `session.release` means the pi asked the extension to
   * stop treating its tabs as owned; anything else is forwarded to the extension
   * so its panel can show what the other sessions are doing.
   * @param link - the session that sent it.
   * @param type - notice type.
   * @param detail - optional payload.
   */
  private handleSessionEvent(link: SessionLink, type: string, detail: string | undefined): void {
    if (type === 'session.release') {
      const memory = this.memory.get(link.key)
      if (memory !== undefined) {
        memory.opened.clear()
        memory.followed = null
        memory.seenAt = Date.now()
      }
      this.sendToExtension({ t: 'event', type: 'session.release', detail: JSON.stringify({ key: link.key, detail: detail ?? '' }) })
      return
    }
    this.sendToExtension({ t: 'event', type, detail })
  }

  private broadcastSessions(): void {
    const detail = JSON.stringify({
      bridgePort: this.state.bridgePort,
      extensionLinked: this.state.extensionLinked,
      sessions: [...this.sessions.values()].map((session) => ({
        key: session.key,
        label: session.label,
        pid: session.pid,
        opened: this.memory.get(session.key)?.opened.size ?? 0,
      })),
    })
    for (const [, session] of this.sessions) this.sendToSession(session, { t: 'sessions', detail })
    // The extension owns the per-session followed tab and tab list, so it wants the
    // roster too - carried as an event frame, because `sessions` is a session-side
    // frame type the extension's parser does not know.
    this.sendToExtension({ t: 'event', type: 'sessions', detail })
  }

  // --------------------------------------------------------------- relay

  /**
   * Forward one session's call to the extension, stamped with that session's key,
   * and serialize it against other calls touching the same tab.
   */
  private relayToExtension(link: SessionLink, frame: Extract<SessionFrame, { t: 'tool.call' }>): void {
    const key = queueKeyFor(frame.name, frame.args)
    void this.enqueue(key, () => this.dispatch(link, frame)).catch(() => {
      /* dispatch reports its own failures back to the session */
    })
  }

  private dispatch(link: SessionLink, frame: Extract<SessionFrame, { t: 'tool.call' }>): Promise<void> {
    if (!this.state.extensionLinked || !this.extConn?.alive) {
      this.sendToSession(link, {
        t: 'tool.result',
        id: frame.id,
        ok: false,
        error: {
          code: 'not-connected',
          message: 'the broker is running but no browser extension is linked to it. Load "pi Browser Assistant" in Chrome (chrome://extensions \u2192 Developer mode \u2192 Load unpacked), then press Reconnect in its side panel.',
        },
      })
      return Promise.resolve()
    }
    const extId = this.nextExtCallId++
    const timeoutMs = DEFAULT_CALL_TIMEOUT_MS
    let settle: () => void = () => {}
    const settled = new Promise<void>((resolve) => {
      settle = resolve
    })
    const timer = setTimeout(() => {
      if (!this.relay.delete(extId)) return
      link.pending.delete(frame.id)
      this.sendToExtension({ t: 'tool.cancel', id: extId })
      this.sendToSession(link, {
        t: 'tool.result',
        id: frame.id,
        ok: false,
        error: { code: 'timeout', message: `${frame.name} timed out after ${timeoutMs}ms waiting for the browser` },
      })
      settle()
    }, timeoutMs)
    this.relay.set(extId, { session: link.id, sessionId: frame.id, name: frame.name, args: frame.args ?? {}, timer, resolve: settle })
    link.pending.set(frame.id, extId)
    let perSession = this.sessionCalls.get(link.id)
    if (perSession === undefined) {
      perSession = new Map()
      this.sessionCalls.set(link.id, perSession)
    }
    perSession.set(extId, frame.id)
    const sent = this.sendToExtension({
      t: 'tool.call',
      id: extId,
      name: frame.name,
      args: frame.args ?? {},
      expiresAt: Date.now() + CALL_QUEUE_TTL_MS,
      s: link.key,
    })
    if (!sent) {
      this.relay.delete(extId)
      link.pending.delete(frame.id)
      clearTimeout(timer)
      this.sendToSession(link, {
        t: 'tool.result',
        id: frame.id,
        ok: false,
        error: { code: 'bridge-closed', message: 'the broker could not write to the browser extension' },
      })
      settle()
      return settled
    }
    return settled
  }

  private settleExtensionCall(frame: Extract<ClientFrame, { t: 'tool.result' }>): void {
    const call = this.relay.get(frame.id)
    if (call === undefined) return
    this.relay.delete(frame.id)
    clearTimeout(call.timer)
    call.resolve()
    const link = this.sessions.get(call.session)
    if (link === undefined) return
    link.pending.delete(call.sessionId)
    this.sessionCalls.get(link.id)?.delete(frame.id)
    if (frame.ok) {
      this.recordBrowserState(call.name, call.args, frame.result, link)
      this.sendToSession(link, { t: 'tool.result', id: call.sessionId, ok: true, result: frame.result ?? {} })
      return
    }
    this.sendToSession(link, {
      t: 'tool.result',
      id: call.sessionId,
      ok: false,
      error: { code: frame.error?.code ?? 'action-failed', message: frame.error?.message ?? 'the browser action failed' },
    })
  }

  /**
   * Mirror the tab bookkeeping the extension keeps, so a session that reconnects
   * is told what it left behind and a fork can inherit it.
   *
   * The extension remains the authority (it enforces "you may only close tabs you
   * opened"); this mirror only drives hints.
   */
  private recordBrowserState(name: string, args: Record<string, unknown>, result: ToolResult | undefined, link: SessionLink): void {
    const memory = this.memoryFor(link.key, link.label, null)
    const tab = typeof args.tab === 'number' ? args.tab : null
    if (name === 'browser_open_tab') {
      const opened = newTabIdFrom(result)
      if (opened === null) return
      memory.opened.add(opened)
      memory.followed = opened
    } else if (name === 'browser_follow_tab' && tab !== null) {
      memory.followed = tab
    } else if (name === 'browser_close_tab' && tab !== null) {
      memory.opened.delete(tab)
      if (memory.followed === tab) memory.followed = null
    } else if (name === 'browser_release_tabs') {
      memory.opened.clear()
      memory.followed = null
    }
    memory.seenAt = Date.now()
  }

  private cancelSessionCall(link: SessionLink, sessionId: number): void {
    const extId = link.pending.get(sessionId)
    if (extId === undefined) return
    link.pending.delete(sessionId)
    const call = this.relay.get(extId)
    if (call === undefined) return
    this.relay.delete(extId)
    clearTimeout(call.timer)
    call.resolve()
    this.sendToExtension({ t: 'tool.cancel', id: extId })
    this.sendToSession(link, {
      t: 'tool.result',
      id: sessionId,
      ok: false,
      error: { code: 'timeout', message: 'cancelled by pi' },
    })
  }

  private rejectSessionCall(call: RelayCall, code: string, message: string): void {
    call.resolve()
    const link = this.sessions.get(call.session)
    if (link === undefined) return
    link.pending.delete(call.sessionId)
    this.sendToSession(link, { t: 'tool.result', id: call.sessionId, ok: false, error: { code, message } })
  }

  /** Serialize calls that touch the same tab, across every session. */
  private enqueue(key: string | number, run: () => Promise<void>): Promise<void> {
    const previous = this.queues.get(key) ?? Promise.resolve()
    const current = previous.then(run, run)
    this.queues.set(key, current.then(() => undefined, () => undefined))
    return current
  }

  // ------------------------------------------------------------ plumbing

  private sendToExtension(frame: ServerFrame): boolean {
    if (!this.extConn?.alive) return false
    return this.extConn.send(JSON.stringify(frame))
  }

  private sendToSession(link: SessionLink, frame: SessionFrame): boolean {
    if (!link.ws.alive) return false
    return link.ws.send(JSON.stringify(frame))
  }

  private clearTimers(): void {
    if (this.helloTimer !== undefined) clearTimeout(this.helloTimer)
    if (this.pingTimer !== undefined) clearInterval(this.pingTimer)
    this.helloTimer = undefined
    this.pingTimer = undefined
  }

  private writeBrokerFile(): void {
    try {
      mkdirSync(this.dataDir, { recursive: true })
      writeFileSync(
        path.join(this.dataDir, 'broker.json'),
        `${JSON.stringify({
          sessionPort: this.sessionPort,
          bridgePort: this.state.bridgePort,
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

/**
 * Calls that touch the same tab must not interleave, and with one extension link
 * they can now collide across sessions - session A's write inside session B's
 * read is exactly the bug the per-bridge queue used to prevent.
 */
function queueKeyFor(name: string, args: Record<string, unknown>): string | number {
  const tab = (args as { tab?: unknown })?.tab
  if (typeof tab === 'number') return tab
  return `controlled:${name === 'browser_snapshot' || name === 'browser_get_text' ? 'read' : 'write'}`
}

/**
 * Read the new tab id out of a `browser_open_tab` result.
 *
 * The extension is the authority on tab ids (it is what decides who owns a tab);
 * this mirror only drives the "you left N tabs behind" hint, so a result whose
 * shape is not recognised is skipped rather than guessed at.
 * @param result - the tool result the extension sent back.
 * @returns the new tab id, or null when it cannot be read.
 */
function newTabIdFrom(result: ToolResult | undefined): number | null {
  if (result === undefined || result === null) return null
  const json = result.json as { tab?: unknown } | undefined
  if (json !== undefined && typeof json.tab === 'number') return json.tab
  const prose = /tab[^\d]{0,4}(\d+)/i.exec(String(result.text ?? ''))
  return prose === null ? null : Number(prose[1])
}

function loopbackHost(req: IncomingMessage): boolean {
  const host = String(req.headers.host ?? '')
  return /^127\.0\.0\.1(:\d+)?$/.test(host) || /^localhost(:\d+)?$/.test(host)
}

/** Compare secrets without leaking length or content through timing. */
function sameSecret(expected: string, given: string): boolean {
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(given ?? '', 'utf8')
  if (a.length !== b.length) {
    timingSafeEqual(a, a)
    return false
  }
  return timingSafeEqual(a, b)
}

function loadOrCreateToken(dataDir: string): string {
  const tokenPath = path.join(dataDir, 'token')
  try {
    mkdirSync(dataDir, { recursive: true })
  } catch {
    /* already exists */
  }
  if (existsSync(tokenPath)) {
    const existing = readFileSync(tokenPath, 'utf8').trim()
    if (existing.length >= 32) return existing
  }
  const token = randomBytes(32).toString('hex')
  writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 })
  return token
}

function describeExtension(info: BrokerState['extension']): string {
  if (info === null) return 'browser extension'
  return [info.browser, info.version ? `v${info.version}` : ''].filter(Boolean).join(' ') || 'browser extension'
}

/** Start a broker from the command line (`npm run broker`). */
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dataDir = process.env.PIWA_DATA_DIR ?? path.join(process.env.HOME ?? '.', '.pi', 'agent', 'pi-browser-assistant')
  const broker = new PibaBroker(dataDir)
  void broker.start().catch((error: unknown) => {
    process.stderr.write(`piba-broker failed to start: ${String((error as Error)?.message ?? error)}\n`)
    process.exit(1)
  })
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      broker.stop()
      process.exit(0)
    })
  }
}
