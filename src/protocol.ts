/**
 * Wire protocol between the pi bridge (server) and the pi Browser Assistant
 * browser extension (client).
 *
 * Modeled on the dsh browser bridge (`~/.dsh/dsh-browser/packages/browser/
 * bridge-browser/src/protocol.ts`), deliberately kept to the subset that a
 * terminal-side coding agent needs: one JSON frame per WebSocket message,
 * `tool.call` pushed down, `tool.result` posted back.
 *
 * Everything the browser returns is page-authored and must be treated as
 * untrusted data, never as instructions.
 *
 * @module
 */

/** WebSocket path the browser extension connects to. */
export const BRIDGE_PATH = '/piba/bridge'

/** HTTP discovery path (returns the wsUrl and the loopback token). */
export const CONFIG_PATH = '/piba/config'

/** HTTP health path (no secrets). */
export const HEALTH_PATH = '/piba/health'

/** Loopback ports probed for a running bridge, in order. */
export const BRIDGE_PORTS: readonly number[] = [47860, 47861, 47862, 47863, 47864, 47865, 47866, 47867]

/**
 * Loopback port the shared broker listens on for pi sessions.
 *
 * Deliberately outside {@link BRIDGE_PORTS}: the browser extension probes that
 * range looking for bridges, and the broker must never be mistaken for one - it
 * is the thing that holds the single extension link on behalf of every session.
 */
/**
 * Port of the piba broker's session side. The env override lets a test point a pi at a
 * broker that is not there (or at a throwaway one) instead of adopting the live service.
 */
export const BROKER_PORT = Number(process.env.PIWA_BROKER_PORT ?? 47_870)

/** WebSocket path a pi session connects to on {@link BROKER_PORT}. */
export const SESSION_PATH = '/piba/session'

/** A pi session must register itself within this window of connecting. */
export const REGISTER_TIMEOUT_MS = 5_000

/**
 * How often a session link retries the broker when it is down.
 * Kept short so a pi that started while the broker was restarting sees the browser
 * come back by itself, and short enough that no session ever needs to bind its own
 * port to keep working.
 */
export const SESSION_RECONNECT_MS = 2_000

/** A hello frame must arrive within this window. */
export const HELLO_TIMEOUT_MS = 5_000

/** Application-level keepalive. */
export const PING_INTERVAL_MS = 30_000

/** How long a call may stay queued before the extension should drop it. */
export const CALL_QUEUE_TTL_MS = 30_000

/** Default per-call timeout when the tool does not specify one. */
export const DEFAULT_CALL_TIMEOUT_MS = 60_000

/** Snapshot budget handed to the extension in `hello.ok`. */
export const DEFAULT_SNAPSHOT_MAX_CHARS = 12_000

/** Cap on the interactive inventory, keeping a tool result inside context. */
export const DEFAULT_MAX_INTERACTIVE_ITEMS = 60

/** Minimum snapshot budget the extension will honour. */
export const MIN_SNAPSHOT_MAX_CHARS = 500

/** Error codes the extension may report in `tool.result.error.code`. */
export const ERROR_CODES = [
  'not-connected',
  'no-controlled-tab',
  'no-active-tab',
  'content-unavailable',
  'action-failed',
  'timeout',
  'bridge-closed',
  'bad-args',
  'denied-by-user',
  'internal',
] as const

export type ErrorCode = (typeof ERROR_CODES)[number]

/** Client (browser extension → pi) frame types. */
export type ClientFrame =
  | { t: 'hello'; token: string; info?: { version?: string; browser?: string; extensionId?: string } }
  | { t: 'tool.result'; id: number; ok: true; result: ToolResult }
  | { t: 'tool.result'; id: number; ok: false; error: { code: string; message: string } }
  | { t: 'event'; type: string; detail?: string }
  | { t: 'pong' }

/** Server (pi → browser extension) frame types. */
export type ServerFrame =
  | { t: 'hello.ok'; caps: BridgeCaps }
  | {
      t: 'tool.call'
      id: number
      name: string
      args: Record<string, unknown>
      expiresAt: number
      /**
       * Which pi session this call belongs to.
       *
       * Only the broker sends it: one extension socket now serves many sessions, and
       * the extension uses the key for attribution (badge, panel, logs) and for that
       * caller's snapshot delta baseline. It is not a scope: one followed tab and one
       * set of pi-owned tabs are shared by every session (ADR-0002). The broker always
       * stamps it; a call that arrives without one came from the side panel, which has
       * its own caller identity (`panel`) rather than borrowing a pi's.
       */
      s?: string
      /**
       * The calling session's own limits, forwarded from the session link. Budgets
       * describe the caller's context window, not the browser, so they are never
       * taken from another session.
       */
      caps?: BridgeCaps
    }
  | { t: 'tool.cancel'; id: number }
  | { t: 'event'; type: string; detail?: string }
  | { t: 'ping' }
  | { t: 'error'; code: string; message: string }

/** One pi the broker currently has registered, for the roster both sides display. */
export interface BrokerRosterEntry {
  key: string
  label?: string
  pid?: number
}

/** Negotiated limits the pi side advertises to the browser extension. */
export interface BridgeCaps {
  snapshotMaxChars: number
  maxInteractiveItems: number
  screenshot: boolean
  /** The browser tool names pi registered, so the panel can offer them in a dropdown. */
  tools: string[]
}

/**
 * A browser action result. `text` is always present for text tools;
 * `image` carries a screenshot as base64 for `browser_screenshot`.
 */
export interface ToolResult {
  text?: string
  image?: { data: string; mimeType: string }
  json?: unknown
}

/** Narrow guess at the frame discriminator, used for defensive parsing. */
export function parseFrame(raw: string): ClientFrame | null {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null) return null
  const frame = value as Record<string, unknown>
  switch (frame.t) {
    case 'hello':
      return typeof frame.token === 'string' ? (frame as unknown as ClientFrame) : null
    case 'tool.result':
      if (typeof frame.id !== 'number') return null
      return frame as unknown as ClientFrame
    case 'event':
    case 'pong':
    // The extension pings us every PING_INTERVAL_MS (chrome-extension/offscreen.js).
    // Without this case the frame was "unrecognised", so every 30s the broker
    // answered the extension's own keepalive with an error frame, and the panel
    // showed a browser error on a perfectly healthy link.
    case 'ping':
      return frame as unknown as ClientFrame
    default:
      return null
  }
}

/**
 * Frames between a pi session and the broker ({@link BROKER_PORT}).
 *
 * The direction is the mirror image of the extension link: pi connects out, so a
 * session that starts long after the browser was opened still gets a link, and
 * switching or restarting a session never disturbs the extension socket.
 */
export type SessionFrame =
  | {
      t: 'register'
      token: string
      /** Stable identity of this pi session (pi's session id). */
      key: string
      /** Human-readable handle for the broker log, the extension badge and the panel. */
      label?: string
      pid?: number
      tools?: string[]
    }
  | {
      t: 'register.ok'
      sessionKey: string
      /** Whether the broker currently holds a live extension link. */
      extensionLinked: boolean
    }
  | { t: 'register.reject'; code: string; message: string }
  | {
      t: 'tool.call'
      id: number
      name: string
      args: Record<string, unknown>
      expiresAt?: number
      /** This pi's current limits, so the browser sizes the answer for the right context. */
      caps?: BridgeCaps
    }
  | { t: 'tool.cancel'; id: number }
  | { t: 'tool.result'; id: number; ok: true; result: ToolResult }
  | { t: 'tool.result'; id: number; ok: false; error: { code: string; message: string } }
  | { t: 'sessions'; extensionLinked: boolean; bridgePort: number | null; sessions: BrokerRosterEntry[] }
  | { t: 'event'; type: string; detail?: string }
  | { t: 'ping' }
  | { t: 'pong' }
  | { t: 'error'; code: string; message: string }

/**
 * Parse a frame on the session side of the broker.
 * @param raw - one WebSocket text message.
 * @returns the frame, or null when it is not JSON of a known shape.
 */
export function parseSessionFrame(raw: string): SessionFrame | null {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null) return null
  const frame = value as Record<string, unknown>
  switch (frame.t) {
    case 'register':
      return typeof frame.key === 'string' && typeof frame.token === 'string'
        ? (frame as unknown as SessionFrame)
        : null
    // The broker's answer to `register`. These three belong to the link side, not
    // to the broker side, but one parser serves both directions, and dropping the
    // ack is what made every browser tool fail with "the broker on port 47870 did
    // not answer the register handshake": the socket was up, the ack arrived, and
    // the parser threw it away.
    case 'register.ok':
      return typeof frame.sessionKey === 'string'
        ? (frame as unknown as SessionFrame)
        : null
    case 'register.reject':
      return typeof frame.code === 'string'
        ? (frame as unknown as SessionFrame)
        : null
    case 'error':
      return typeof frame.code === 'string'
        ? (frame as unknown as SessionFrame)
        : null
    case 'tool.call':
      return typeof frame.id === 'number' && typeof frame.name === 'string'
        ? (frame as unknown as SessionFrame)
        : null
    case 'tool.result':
      return typeof frame.id === 'number' ? (frame as unknown as SessionFrame) : null
    case 'tool.cancel':
      return typeof frame.id === 'number' ? (frame as unknown as SessionFrame) : null
    case 'ping':
    case 'pong':
      return frame as unknown as SessionFrame
    case 'event':
      return typeof frame.type === 'string' ? (frame as unknown as SessionFrame) : null
    // The roster reaches pi STRUCTURED. It used to be a JSON string in `detail`, and a
    // frame of the old shape parses happily, then lands as `extensionLinked: false` and
    // zero pi sessions with nothing reported - which is how one broker restart once
    // looked like every pi had vanished. Running two versions at once is not supported
    // (ADR-0001), so refuse the old shape here instead of degrading in silence.
    case 'sessions':
      return typeof frame.extensionLinked === 'boolean'
        && Array.isArray(frame.sessions)
        && frame.sessions.every((entry) => typeof entry === 'object' && entry !== null
          && typeof (entry as { key?: unknown }).key === 'string')
        ? (frame as unknown as SessionFrame)
        : null
    default:
      return null
  }
}

/**
 * Clamp a snapshot budget into the range both sides will honour.
 * @param value - requested budget in characters.
 * @returns the clamped budget.
 */
export function clampSnapshotChars(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_SNAPSHOT_MAX_CHARS
  return Math.max(MIN_SNAPSHOT_MAX_CHARS, Math.min(120_000, Math.round(value)))
}
