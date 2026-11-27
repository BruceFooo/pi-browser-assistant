/**
 * Minimal RFC 6455 WebSocket *server*, dependency-free.
 *
 * Scope: loopback, single text-message-per-frame clients (a browser
 * extension sending JSON control frames). Supports the 16-bit and 64-bit
 * length forms, masked client frames, control frames (ping/pong/close) and
 * fragmented messages. No extensions, no TLS, no permessage-deflate.
 *
 * @module
 */

import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

/** Hard cap on a single reassembled message (control frames are tiny). */
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024

const OPCODE_CONTINUATION = 0x0
const OPCODE_TEXT = 0x1
const OPCODE_BINARY = 0x2
const OPCODE_CLOSE = 0x8
const OPCODE_PING = 0x9
const OPCODE_PONG = 0xa

/** Close codes used by this bridge. */
export const CLOSE_NORMAL = 1000
export const CLOSE_POLICY = 1008
export const CLOSE_GOING_AWAY = 1001

export interface WsConnectionOptions {
  /** Called once per reassembled text message. */
  onMessage(text: string): void
  /** Called once when the socket is gone (either side). */
  onClose(code: number, reason: string): void
  /** Called when the peer answers our ping. */
  onPong?(): void
}

/** One accepted browser-extension connection. */
export class WsConnection {
  private buffer: Buffer = Buffer.alloc(0)
  private fragments: Buffer[] = []
  private fragmentOpcode = 0
  private closed = false
  private sentClose = false

  private readonly socket: Duplex

  private readonly opts: WsConnectionOptions

  constructor(socket: Duplex, opts: WsConnectionOptions) {
    this.socket = socket
    this.opts = opts
    socket.on('data', (chunk: Buffer) => this.consume(chunk))
    socket.on('error', () => this.finish(CLOSE_POLICY, 'socket error'))
    socket.on('close', () => this.finish(CLOSE_GOING_AWAY, 'socket closed'))
    socket.on('end', () => this.finish(CLOSE_GOING_AWAY, 'socket ended'))
  }

  /** Whether the socket has not been torn down yet. */
  get alive(): boolean {
    return !this.closed
  }

  /**
   * Send a text frame.
   * @param text - JSON payload.
   * @returns whether the frame was handed to the socket.
   */
  send(text: string): boolean {
    if (this.closed) return false
    try {
      this.socket.write(encodeFrame(OPCODE_TEXT, Buffer.from(text, 'utf8')))
      return true
    } catch {
      return false
    }
  }

  /** Send an application ping (kept separate from TCP keepalive). */
  ping(): void {
    if (!this.closed) this.writeRaw(encodeFrame(OPCODE_PING, Buffer.alloc(0)))
  }

  /** Initiate a clean close. */
  close(code = CLOSE_NORMAL, reason = ''): void {
    if (this.sentClose) return
    this.sentClose = true
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason))
    payload.writeUInt16BE(code, 0)
    payload.write(reason, 2, 'utf8')
    this.writeRaw(encodeFrame(OPCODE_CLOSE, payload))
    this.socket.end()
    this.finish(code, reason)
  }

  private writeRaw(frame: Buffer): void {
    try {
      this.socket.write(frame)
    } catch {
      /* the error/close handler will settle state */
    }
  }

  private finish(code: number, reason: string): void {
    if (this.closed) return
    this.closed = true
    this.opts.onClose(code, reason)
  }

  /** Feed bytes that arrived buffered past the upgrade headers. */
  pushHead(chunk: Buffer): void {
    this.consume(chunk)
  }

  private consume(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    for (;;) {
      const parsed = this.readFrame()
      if (parsed === null) return
      this.handleFrame(parsed.fin, parsed.opcode, parsed.payload)
      if (this.closed) return
    }
  }

  private readFrame(): { fin: boolean; opcode: number; payload: Buffer } | null {
    const buf = this.buffer
    if (buf.length < 2) return null
    const fin = (buf[0] & 0x80) !== 0
    const opcode = buf[0] & 0x0f
    const masked = (buf[1] & 0x80) !== 0
    let length = buf[1] & 0x7f
    let offset = 2
    if (length === 126) {
      if (buf.length < offset + 2) return null
      length = buf.readUInt16BE(offset)
      offset += 2
    } else if (length === 127) {
      if (buf.length < offset + 8) return null
      const big = buf.readBigUInt64BE(offset)
      if (big > BigInt(MAX_MESSAGE_BYTES)) {
        this.close(CLOSE_POLICY, 'message too large')
        return null
      }
      length = Number(big)
      offset += 8
    }
    let mask: Buffer | undefined
    if (masked) {
      if (buf.length < offset + 4) return null
      mask = buf.subarray(offset, offset + 4)
      offset += 4
    }
    if (buf.length < offset + length) return null
    let payload = buf.subarray(offset, offset + length)
    if (mask !== undefined) {
      const out = Buffer.allocUnsafe(length)
      for (let i = 0; i < length; i += 1) out[i] = payload[i] ^ mask[i & 3]
      payload = out
    }
    this.buffer = buf.subarray(offset + length)
    return { fin, opcode, payload }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    switch (opcode) {
      case OPCODE_TEXT:
      case OPCODE_BINARY:
      case OPCODE_CONTINUATION: {
        if (this.fragmentOpcode === 0) this.fragmentOpcode = opcode
        this.fragments.push(payload)
        if (!fin) return
        const total = this.fragments.reduce((sum, part) => sum + part.length, 0)
        if (total > MAX_MESSAGE_BYTES) {
          this.fragments = []
          this.fragmentOpcode = 0
          this.close(CLOSE_POLICY, 'message too large')
          return
        }
        const message = Buffer.concat(this.fragments, total).toString('utf8')
        this.fragments = []
        this.fragmentOpcode = 0
        this.opts.onMessage(message)
        return
      }
      case OPCODE_PING:
        this.writeRaw(encodeFrame(OPCODE_PONG, payload))
        return
      case OPCODE_PONG:
        this.opts.onPong?.()
        return
      case OPCODE_CLOSE: {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : CLOSE_NORMAL
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : ''
        this.writeRaw(encodeFrame(OPCODE_CLOSE, payload.subarray(0, Math.min(payload.length, 2))))
        this.socket.end()
        this.finish(code, reason)
        return
      }
      default:
        this.close(CLOSE_POLICY, 'unknown opcode')
    }
  }
}

/** Build an unmasked server frame. */
function encodeFrame(opcode: number, payload: Buffer): Buffer {
  let header: Buffer
  if (payload.length < 126) {
    header = Buffer.alloc(2)
    header[1] = payload.length
  } else if (payload.length < 0x1_00_00) {
    header = Buffer.alloc(4)
    header[1] = 126
    header.writeUInt16BE(payload.length, 2)
  } else {
    header = Buffer.alloc(10)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(payload.length), 2)
  }
  header[0] = 0x80 | opcode
  return Buffer.concat([header, payload])
}

/**
 * Complete the opening handshake for an upgrade request.
 * @param req - the upgrade request.
 * @param socket - the raw socket.
 * @param head - bytes already buffered past the headers.
 * @param opts - connection callbacks.
 * @returns the connection, or null when the request is not a valid handshake.
 */
export function acceptUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  opts: WsConnectionOptions,
): WsConnection | null {
  const key = req.headers['sec-websocket-key']
  const version = req.headers['sec-websocket-version']
  if (typeof key !== 'string' || version !== '13') {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    socket.destroy()
    return null
  }
  const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64')
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n`
      + '\r\n',
  )
  const connection = new WsConnection(socket, opts)
  if (head.length > 0) connection.pushHead(head)
  return connection
}
