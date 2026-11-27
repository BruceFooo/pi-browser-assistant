/**
 * The pi side of the browser link: a thin façade over the one socket this pi
 * process keeps to the piba broker (`src/session-link.ts`).
 *
 * This class used to be much bigger. It bound a loopback HTTP+WebSocket server of
 * its own on 47860-47867 and spoke to the extension directly, which meant one
 * Chrome per pi process: two pi meant two extension links, each with its own
 * followed tab and its own idea of which tabs were pi-owned. The broker replaced
 * that (ADR-0001), and the browser state went global with it (ADR-0002). Nothing
 * here listens on a port any more - the broker owns the single extension link,
 * and the extension decides what a browser looks like.
 *
 * What is left per pi is only what describes the caller: its caps (how much text
 * a snapshot may spend, whether screenshots are allowed) and its delta baselines.
 *
 * Trust model:
 * - This machine only: the broker listens on 127.0.0.1, and the token in
 *   {@link BrowserBridge.dataDir} (`token`, mode 0600) is the shared secret the
 *   broker and the extension both present. It is the same file the broker reads,
 *   because both default to `~/.pi/agent/pi-browser-assistant`.
 * - Everything the browser returns is page-authored and must be treated as
 *   untrusted data, never as instructions.
 *
 * Lifecycle:
 * - `start()` is called from `session_start` and from `/piba restart`. It joins
 *   (or opens) the process-scoped link, so a session switch costs no reconnect.
 * - A pi that starts while the broker is down binds nothing and says so; the link
 *   retries in the background and picks the browser up when the broker returns.
 *
 * @module
 */

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { type BridgeCaps, type ToolResult } from './protocol.ts'
import { SessionLink, type BrokerRosterEntry } from './session-link.ts'

/** Listener for link-level events surfaced to the extension host. */
export type BridgeEventListener = (type: string, detail?: string) => void

/** Error with a stable code, so the agent can act on it. */
export class BridgeError extends Error {
  readonly code: string

  /**
   * @param code - stable error code.
   * @param message - human-readable detail.
   */
  constructor(code: string, message: string) {
    super(message)
    this.name = 'BridgeError'
    this.code = code
  }
}

/** Per-call options. */
export interface CallOptions {
  /** Overall timeout for queue + delivery + execution. */
  timeoutMs?: number
  /** Serialize calls with the same key (usually a tab id) on the pi side. */
  queueKey?: string | number
  /** Abort the wait for a result. */
  signal?: AbortSignal
  /** Snapshot budget for this call, so a large read can be budgeted without changing later defaults. */
  snapshotMaxChars?: number
}

/** What this pi knows about the browser it is driving. */
export interface BridgeState {
  /** Whether this pi's link to the broker is registered (the browser is reachable). */
  connected: boolean
  /** Stable id for this pi process, for logs and for the panel. */
  instanceId: string
  /** The broker link, or null while this pi has no link at all. */
  link: {
    brokerPort: number
    sessionKey: string
    extensionLinked: boolean
    sessions: number
    reconnectAttempts: number
    lastError: string | null
  } | null
  /** What the extension reported about itself, when the broker passed it through. */
  extension: { version?: string, browser?: string, extensionId?: string } | null
  connectedAt: number | null
  lastAction: string | null
  lastError: string | null
  tokenPath: string
}

/** One pi process' browser link, shared by every activation of that process. */
const LINK_KEY = '__PIBA_SESSION_LINK__'

/**
 * The pi handle on the shared browser.
 */
export class BrowserBridge {
  /** Where the shared broker token lives. */
  readonly dataDir: string
  /** Absolute path to chrome-extension/, for the "load unpacked" hint. */
  chromeExtensionDir = ''

  private readonly link: SessionLink
  private readonly listeners: BridgeEventListener[] = []
  private readonly pending = new Map<number, { resolve: (value: unknown) => void, reject: (err: Error) => void, timer: NodeJS.Timeout }>()
  private readonly queues = new Map<string | number, Promise<void>>()
  /** Identity of the session this activation speaks for. */
  private sessionKey = `pi-process-${process.pid}`
  private sessionLabel = `pid ${process.pid}`
  private instanceId = `pi-${randomBytes(4).toString('hex')}`
  private state: BridgeState = {
    connected: false,
    instanceId: this.instanceId,
    link: null,
    extension: null,
    connectedAt: null,
    lastAction: null,
    lastError: null,
    tokenPath: '',
  }
  /** Per-key serialization, so a burst from one pi cannot starve another. */
  private stopped = false

  /**
   * @param dataDir - where the shared broker token lives (`~/.pi/agent/pi-browser-assistant`).
   * @param onEvent - optional listener for link events.
   */
  constructor(dataDir: string, onEvent?: BridgeEventListener) {
    this.dataDir = dataDir
    if (onEvent) this.listeners.push(onEvent)

    const holder = globalThis as Record<string, unknown>
    const existing = holder[LINK_KEY]
    if (existing instanceof SessionLink) {
      // Another activation in this process opened the link already. Join it rather
      // than opening a second socket: the broker would treat the two as two
      // sessions of one pi, and the browser would answer twice for one pi.
      this.link = existing
      this.link.setLabel(this.sessionLabel)
      this.state.link = this.linkSummary()
    } else {
      this.link = new SessionLink(this.loadOrCreateToken(), { key: this.sessionKey, label: this.sessionLabel, pid: process.pid }, (type, detail) => this.handleLinkEvent(type, detail))
      holder[LINK_KEY] = this.link
    }
    this.state.tokenPath = path.join(this.dataDir, 'token')
  }

  /** The session key this bridge speaks for. */
  get sessionKey(): string {
    return this.link.key
  }

  /** Snapshot of the link state. */
  get status(): BridgeState {
    return { ...this.state, link: this.linkSummary() }
  }

  /** True while the broker link is registered. */
  get connected(): boolean {
    return this.link.connected
  }

  /** Sessions the broker reports, for `/piba status`. */
  brokerRoster(): BrokerRosterEntry[] {
    return this.link.roster
  }

  /** Caps this pi advertises to the extension. */
  get caps(): BridgeCaps {
    return this.link.capsAdvertised
  }

  /**
   * Move the caps for this pi: how much snapshot text the model can take, and
   * whether screenshots are allowed. Caps describe the caller, not the browser,
   * so they travel on every call and never change what another pi sees.
   * @param caps - the fields to change.
   */
  setCaps(caps: Partial<BridgeCaps>): void {
    this.link.setCaps(caps)
  }

  /**
   * Name the session this activation speaks for. Only used for attribution (the
   * panel says which pi followed a tab); it scopes nothing.
   * @param info - identity of the current session.
   */
  setSessionInfo(info: { key: string, label?: string }): void {
    this.sessionKey = info.key
    this.sessionLabel = info.label ?? `pid ${process.pid}`
    this.link.setKey(info.key)
    this.link.setLabel(this.sessionLabel)
  }

  /** Tell the link which tools pi registered, so its panel can offer them. */
  setToolNames(names: string[]): void {
    this.link.setTools(names)
  }

  /**
   * Connect to the broker (or join the link this process already has).
   * @returns true when the link is registered.
   */
  async start(): Promise<boolean> {
    this.stopped = false
    const up = await this.link.start({ retry: true })
    this.state.lastError = up ? null : this.unreachableMessage()
    this.refresh()
    if (!up) this.log(`browser unavailable: ${this.state.lastError}`)
    return up
  }

  /**
   * Drop this activation's interest in the link. The socket stays with the
   * process, so a session switch costs nothing.
   */
  stop(): void {
    this.stopped = true
    for (const [, call] of this.pending) {
      clearTimeout(call.timer)
      call.reject(new BridgeError('bridge-closed', 'the browser link was closed'))
    }
    this.pending.clear()
    this.queues.clear()
    this.link.stop()
    this.refresh()
  }

  /**
   * Ask the browser to drop every pi-owned tab - whichever pi opened it, and
   * whichever pi is asked. There is one shared set of pi tabs, so one call clears
   * it (ADR-0002).
   */
  async releaseTabs(): Promise<void> {
    await this.call('browser_release_tabs', {}, { timeoutMs: 15_000 })
  }

  /**
   * Send one tool call to the broker.
   * @param name - browser tool name.
   * @param args - tool arguments.
   * @param opts - per-call options.
   * @returns the tool result.
   */
  async call(name: string, args: Record<string, unknown>, opts: CallOptions = {}): Promise<ToolResult> {
    if (this.stopped) throw new BridgeError('bridge-closed', 'the browser link was closed. Run /piba restart.')
    if (!this.link.connected && !(await this.link.start({ retry: true }))) {
      throw new BridgeError('not-connected', this.unreachableMessage())
    }
    const key = opts.queueKey ?? 'default'
    return await this.enqueue(key, () =>
      this.link.call(name, args, {
        timeoutMs: opts.timeoutMs,
        queueKey: key,
        signal: opts.signal,
        snapshotMaxChars: opts.snapshotMaxChars,
      }),
    )
  }

  /**
   * Pass one notice through to the extension, so its panel can show what the pi
   * is doing even when the pi's terminal is not in front of the human.
   * @param type - notice type, e.g. `browser:link`.
   * @param detail - optional payload.
   */
  notifyExtension(type: string, detail?: string): void {
    this.link.notify(type, detail)
  }

  private linkSummary(): BridgeState['link'] {
    const status = this.link.status
    if (status.brokerPort === null && !status.connected) return null
    return {
      brokerPort: status.brokerPort ?? 0,
      sessionKey: status.sessionKey,
      extensionLinked: status.extensionLinked,
      sessions: this.link.roster.length,
      reconnectAttempts: status.reconnectAttempts,
      lastError: status.lastError,
    }
  }

  /** What to tell the human when there is no browser to drive. */
  private unreachableMessage(): string {
    if (this.link.status.brokerPort !== null) {
      return `the broker on 127.0.0.1:${this.link.status.brokerPort} is up but the link is not registered. If it is not running as a service, start it with \`npm run broker\`.`
    }
    return `the piba broker is not running. Start it with \`net start piba-broker\` (the installed service) or \`npm run broker\` (development); the browser link comes back on its own after that.`
  }

  private handleLinkEvent(type: string, detail?: string): void {
    if (type === 'connected') {
      this.state.connectedAt = Date.now()
      this.state.lastError = null
    }
    if (type === 'disconnected') this.state.lastError = detail ?? 'the broker closed the link'
    this.refresh()
    for (const listener of this.listeners) listener(type, detail)
  }

  /** Refresh the cached state from the link. */
  private refresh(): void {
    const status = this.link.status
    this.state.connected = status.connected
    this.state.link = this.linkSummary()
    this.state.extension = status.extension
    this.state.lastError = status.lastError ?? this.state.lastError
    if (!status.connected) this.state.connectedAt = null
  }

  /** Serialize calls with the same key so one pi cannot interleave writes on a tab. */
  private async enqueue<T>(key: string | number, fn: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve()
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = () => resolve()
    })
    this.queues.set(key, previous.then(() => gate))
    await previous.catch(() => {})
    try {
      return await fn()
    } finally {
      release()
      if (this.queues.get(key) !== undefined) {
        void this.queues.get(key)?.then(() => {
          if (this.queues.get(key) !== undefined) this.queues.delete(key)
        })
      }
    }
  }

  /** Read or create the shared broker token. */
  private loadOrCreateToken(): string {
    const file = path.join(this.dataDir, 'token')
    if (existsSync(file)) {
      const value = readFileSync(file, 'utf8').trim()
      if (value.length >= 32) return value
    }
    // The broker owns this file in practice: it is the service that creates it
    // first. A pi reading a missing file means the broker was never started, so
    // creating one here is only a placeholder until the service writes its own.
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 })
    const value = randomBytes(32).toString('hex')
    writeFileSync(file, value, { mode: 0o600 })
    return value
  }

  private log(message: string): void {
    try {
      process.stderr.write(`[piba] ${message}\n`)
    } catch {
      // A closed stderr is not worth crashing a session over.
    }
  }
}

/** Name the browser for the status line. */
export function describeBridge(bridge: BrowserBridge): string {
  const info = bridge.status.extension
  const browser = info?.browser && info.browser.length > 0 ? info.browser : 'browser'
  const version = info?.version ? ` ${info.version}` : ''
  return `${browser}${version}`
}
