/**
 * pi Browser Assistant - transport (offscreen document).
 *
 * MV3 service workers are killed after ~30s idle, which would drop a WebSocket.
 * This document is the only place that holds the socket to the piba broker. It does
 * nothing except: find the broker on loopback, keep that one socket alive, forward
 * every pi's tool calls to the service worker (stamped with the pi they came from),
 * and send the answer back on the same socket.
 *
 * Several pi sessions can be live on this machine at once - a console window, a
 * second project, an RPC host such as a web UI. They all reach Chrome through the
 * one broker, which holds the single extension link on their behalf. The stamp is
 * not a scope: one followed tab and one set of pi-owned tabs serve every pi
 * (ADR-0002); it only says whose snapshot budget and delta baseline a call uses.
 */

// Same range the service worker probes; a harness may override it (see background.js).
const BRIDGE_PORTS = Array.isArray(globalThis.__PIBA_PORTS__) ? globalThis.__PIBA_PORTS__ : [47860, 47861, 47862, 47863, 47864, 47865, 47866, 47867]
const CONFIG_PATH = '/piba/config'
const BRIDGE_PATH = '/piba/bridge'
const HELLO_TIMEOUT_MS = 5000
const PING_INTERVAL_MS = 30000
const KEEPALIVE_INTERVAL_MS = 20000
const RECONNECT_BASE_MS = 500
const RECONNECT_CAP_MS = 10000
// How often to look for a pi that started after this document did. A pi cannot
// reach out to the extension, so adoption has to be pulled from this side; 20s
// keeps "start pi, use browser tools" nearly instant without hammering loopback.
const PROBE_INTERVAL_MS = 20000
// The version this document reports in `hello`. chrome.runtime.getManifest() is not
// available inside an offscreen document, so the old one-liner reported '0' forever and
// the broker log read `browser extension linked (chromium v0)` - a current extension
// looking like a stale one, which is the same trap src/version.ts documents for the pi
// side. Keep the cheap path, and fall back to our own manifest over the extension
// origin, which an offscreen page can read same-origin.
let extensionVersion = (() => {
  try {
    return chrome.runtime.getManifest().version ?? '0'
  } catch {
    return '0'
  }
})()
if (extensionVersion === '0') {
  void fetch(chrome.runtime.getURL('manifest.json'))
    .then((response) => response.json())
    .then((manifest) => {
      if (typeof manifest?.version === 'string') extensionVersion = manifest.version
    })
    .catch(() => {
      /* hello then says v0, as before */
    })
}

/** port -> Channel. */
const channels = new Map()
/**
 * The last token any bridge published. A bridge stops publishing its token while
 * an extension is linked to it, and every pi on this machine shares one token
 * file, so a token learned from bridge A authenticates bridge B too.
 */
let lastToken = ''
let probeTimer = null
let stoppingAll = false

// Everything the transport does is echoed to the service worker log ring, which
// the popup and the DevTools panel show. Without that a failed connection is a
// black box: this document has no UI of its own.
function note(message, level = 'info') {
  void chrome.runtime.sendMessage({ piba: 'transport.log', where: 'offscreen', msg: String(message).slice(0, 300), level }).catch(() => {})
}

start().catch((error) => report(null, { connected: false, error: String((error && error.message) || error) }))

chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  if (message === null || typeof message !== 'object') return undefined
  if (message.piba === 'reconnect') {
    stoppingAll = false
    for (const channel of channels.values()) {
      channel.backoffMs = RECONNECT_BASE_MS
      channel.teardown()
    }
    void probeNow().catch(() => {})
    respond({ ok: true, ports: [...channels.keys()] })
    return undefined
  }
  if (message.piba === 'transport.configs') {
    // The service worker found more than one loopback bridge (a stale pi that still
    // binds its own port alongside the broker).
    const configs = Array.isArray(message.configs) ? message.configs : []
    respond({ ok: true, ports: adopt(configs, { fromWorker: true }) })
    return undefined
  }
  if (message.piba === 'transport.config') {
    const incoming = message.config
    if (incoming === null || typeof incoming !== 'object' || typeof incoming.port !== 'number') return undefined
    const wanted = withToken(incoming)
    const channel = channelFor(wanted.port)
    if (channel.sameConfig(wanted) && channel.socketLive()) {
      note(`config for port ${wanted.port} is already in use, keeping the socket`)
      respond({ ok: true, ignored: 'already connected to this bridge' })
      return undefined
    }
    note(`reconnecting to port ${wanted.port} (same=${channel.sameConfig(wanted)}, live=${channel.socketLive()})`)
    respond({ ok: true })
    if (wanted.reconnect === true || channel.socketLive()) channel.teardown()
    void channel.start(wanted).catch(() => {})
    return undefined
  }
  return undefined
})

/**
 * Fill in a token the bridge did not send.
 * @param {object} config - a bridge config as published by /piba/config.
 * @returns {object} the same config with a usable token.
 */
function withToken(config) {
  if (typeof config.token === 'string' && config.token !== '') {
    lastToken = config.token
    return config
  }
  return { ...config, token: lastToken }
}

/**
 * @param {number} port - the bridge port.
 * @returns {Channel} the channel for that port, created when first seen.
 */
function channelFor(port) {
  let channel = channels.get(port)
  if (channel === undefined) {
    channel = new Channel(port)
    channels.set(port, channel)
  }
  return channel
}

/**
 * Open a channel for every bridge the worker reported.
 * @param {Array<object>} configs - bridge configs.
 * @param {{fromWorker?: boolean}} [opts] - whether the worker handed these over.
 * @returns {number[]} the ports that now have a channel.
 */
function adopt(configs, opts = {}) {
  for (const config of configs) {
    if (config === null || typeof config !== 'object' || typeof config.port !== 'number') continue
    const wanted = withToken(config)
    const channel = channelFor(wanted.port)
    if (channel.socketLive()) continue
    void channel.start(wanted, opts).catch(() => {})
  }
  return [...channels.keys()]
}

/**
 * One loopback WebSocket to one bridge endpoint (normally the piba broker).
 */
class Channel {
  /**
   * @param {number} port - the bridge port this channel serves.
   */
  constructor(port) {
    this.port = port
    this.config = null
    this.socket = null
    this.helloTimer = null
    this.helloOk = false
    this.failuresWithoutHello = 0
    this.pingTimer = null
    this.keepaliveTimer = null
    this.reconnectTimer = null
    this.backoffMs = RECONNECT_BASE_MS
    this.stopping = false
    this.starting = false
  }

  /**
   * @param {object} other - a bridge config.
   * @returns {boolean} whether this channel is already pointed at that bridge.
   */
  sameConfig(other) {
    return this.config !== null && other !== null && typeof other === 'object' && this.config.port === other.port && this.config.token === other.token
  }

  /** @returns {boolean} whether a socket is open or on its way up. */
  socketLive() {
    return this.socket !== null && (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING)
  }

  /**
   * Connect this channel, using the config the worker handed over when it is
   * trustworthy, and probing loopback ourselves when it is not.
   * @param {object} [fromWorker] - a config published by the service worker.
   * @param {{fromWorker?: boolean}} [opts] - provenance of that config.
   * @returns {Promise<void>} nothing.
   */
  async start(fromWorker, opts = {}) {
    if (this.starting || stoppingAll) return
    if (this.socketLive() && (fromWorker === undefined || fromWorker === null || this.sameConfig(fromWorker))) return
    this.starting = true
    // A config the worker hands over can be stale (pi moved to another port). Once
    // two sockets died before pi said hello, trusting it again would loop forever,
    // so from then on this channel probes the port range itself.
    const trustHanded = this.failuresWithoutHello < 2
    try {
      if (trustHanded && fromWorker !== undefined && fromWorker !== null && typeof fromWorker.port === 'number') {
        this.config = fromWorker
        note(`using the bridge config handed over by the service worker (port ${this.port})`)
        this.open()
        return
      }
      const found = await this.discover()
      if (this.socketLive()) return
      if (found === null) {
        this.report({ connected: false, error: `no piba broker answering on port ${this.port}` })
        this.scheduleReconnect()
        return
      }
      this.config = found
      note(`found pi by probing port ${this.port} from this document`)
      this.open()
    } finally {
      this.starting = false
    }
  }

  /** @returns {Promise<object|null>} this port's bridge config, when it answers. */
  async discover() {
    try {
      const response = await fetch(`http://127.0.0.1:${this.port}${CONFIG_PATH}`, {
        headers: { 'x-pi-browser-assistant': String(chrome.runtime.id) },
        cache: 'no-store',
      })
      if (!response.ok) return null
      const body = await response.json()
      if (typeof body.port === 'number' && typeof body.wsPath === 'string') {
        return withToken({ port: body.port, wsPath: body.wsPath, token: typeof body.token === 'string' ? body.token : '', instanceId: body.instanceId ?? null })
      }
      return null
    } catch {
      return null
    }
  }

  /** Open the WebSocket for this channel's config. */
  open() {
    this.stopping = false
    this.teardownSocket()
    const url = `ws://127.0.0.1:${this.config.port}${typeof this.config.wsPath === 'string' ? this.config.wsPath : BRIDGE_PATH}`
    note(`opening ${url}`)
    try {
      this.socket = new WebSocket(url)
    } catch (error) {
      this.report({ connected: false, error: `could not open ${url}: ${String(error)}` })
      note(`new WebSocket(${url}) threw: ${String((error && error.message) || error)}`, 'error')
      this.scheduleReconnect()
      return
    }
    // Every listener below is bound to THIS socket. A bridge restart leaves an old
    // socket whose close event lands after the new one is already open; without
    // the identity guard that late event would tear down the live socket, which
    // looks like an endless reconnect loop.
    const ws = this.socket
    this.helloOk = false
    this.socket.addEventListener('open', () => {
      if (ws !== this.socket) return
      note(`socket open on port ${this.port}, sending hello`)
      this.send({ t: 'hello', token: this.config.token, info: { version: extensionVersion, browser: 'chromium', extensionId: chrome.runtime.id } })
      this.helloTimer = setTimeout(() => {
        this.report({ connected: false, error: 'pi did not acknowledge hello', port: this.port })
        note(`pi on port ${this.port} accepted the socket but never answered hello`, 'error')
        this.teardownSocket()
        this.noteFailureWithoutHello()
        this.scheduleReconnect()
      }, HELLO_TIMEOUT_MS)
    })
    this.socket.addEventListener('message', (event) => {
      if (ws !== this.socket) return
      this.handleFrame(event.data)
    })
    this.socket.addEventListener('close', (event) => {
      if (ws !== this.socket) return
      this.teardownSocket()
      if (this.stopping) return
      this.report({ connected: false, error: `socket closed (${event.code} ${event.reason || 'no reason'})`, port: this.port })
      note(`port ${this.port}: socket closed (${event.code} ${event.reason || 'no reason'})`, 'error')
      if (!this.helloOk) this.noteFailureWithoutHello()
      this.scheduleReconnect()
    })
    this.socket.addEventListener('error', () => {
      /* the close handler does the reconnect */
    })
  }

  /**
   * Remember that this socket died before pi acknowledged it.
   *
   * Two such failures in a row mean the config this channel was given is stale
   * (pi restarted and got a different instance, or the port was released), so the
   * config is dropped and the next attempt probes that port again.
   * @returns {void}
   */
  noteFailureWithoutHello() {
    this.failuresWithoutHello += 1
    if (this.failuresWithoutHello >= 2) {
      this.config = null
      note(`port ${this.port} is not answering twice in a row, re-probing it`, 'error')
    }
  }

  /**
   * @param {string|number} raw - one frame from pi.
   * @returns {void} nothing.
   */
  handleFrame(raw) {
    let frame
    try {
      frame = JSON.parse(String(raw))
    } catch {
      return
    }
    if (frame === null || typeof frame !== 'object') return
    switch (frame.t) {
      case 'hello.ok':
        if (this.helloTimer !== null) clearTimeout(this.helloTimer)
        this.helloTimer = null
        this.helloOk = true
        this.failuresWithoutHello = 0
        this.backoffMs = RECONNECT_BASE_MS
        note(`pi acknowledged hello (port ${this.port})`)
        this.pingTimer = setInterval(() => this.send({ t: 'ping' }), PING_INTERVAL_MS)
        this.keepaliveTimer = setInterval(() => {
          void chrome.runtime.sendMessage({ piba: 'keepalive' }).catch(() => {})
        }, KEEPALIVE_INTERVAL_MS)
        this.report({ connected: true, port: this.port, instanceId: this.config.instanceId, caps: frame.caps })
        return
      case 'tool.call':
        void this.runTool(frame)
        return
      case 'tool.cancel':
        // The page action is already in flight; nothing useful to abort, but say
        // so rather than pretending the call never happened.
        this.send({
          t: 'tool.result',
          id: frame.id,
          ok: false,
          error: { code: 'timeout', message: 'cancelled by pi' },
        })
        return
      case 'ping':
        this.send({ t: 'pong' })
        return
      case 'event':
        // The broker's roster is bookkeeping rather than a log line: it says how many
        // pi share this one link, which is what the badge and the panel show.
        if (frame.type === 'sessions') {
          void chrome.runtime.sendMessage({
            piba: 'sessions',
            port: this.port,
            detail: frame.detail ?? '',
          }).catch(() => {})
        }
        this.report({ connected: true, port: this.port, event: `${frame.type ?? 'event'}${frame.detail ? `: ${frame.detail}` : ''}` })
        return
      case 'error':
        this.report({ connected: true, port: this.port, error: frame.message ?? 'bridge error' })
        return
      case 'pong':
        return
      default:
        return
    }
  }

  /**
   * Hand a tool call to the service worker, naming the pi it came from and the caps
   * that pi advertised: the budget for its snapshots and its delta baseline. The
   * stamp never selects browser state - there is one browser state for every pi.
   * @param {object} call - the `tool.call` frame.
   * @returns {Promise<void>} nothing.
   */
  async runTool(call) {
    let reply
    try {
      const response = await chrome.runtime.sendMessage({
        piba: 'call',
        port: this.port,
        // The broker stamps which pi session a call belongs to, because one socket
        // carries every pi on the machine. Without the stamp (a pi bound straight to
        // this endpoint) the port alone identifies the caller.
        session: typeof call.s === 'string' ? call.s : null,
        // Caps travel with the call, so two pi never size each other's snapshots.
        caps: call.caps !== null && typeof call.caps === 'object' ? call.caps : null,
        instanceId: this.config === null ? null : this.config.instanceId,
        id: call.id,
        name: call.name,
        args: call.args ?? {},
      })
      if (response && response.ok === true) {
        reply = { t: 'tool.result', id: call.id, ok: true, result: response.result ?? { text: '' } }
      } else {
        reply = {
          t: 'tool.result',
          id: call.id,
          ok: false,
          error: {
            code: response?.error?.code ?? 'internal',
            message: typeof response?.error?.message === 'string' ? response.error.message : 'the extension service worker did not answer',
          },
        }
      }
    } catch (error) {
      reply = {
        t: 'tool.result',
        id: call.id,
        ok: false,
        error: { code: 'internal', message: `extension worker error: ${String((error && error.message) || error)}` },
      }
    }
    this.send(reply)
  }

  /**
   * @param {object} frame - a protocol frame.
   * @returns {boolean} whether it went out.
   */
  send(frame) {
    if (this.socket === null || this.socket.readyState !== WebSocket.OPEN) return false
    this.socket.send(JSON.stringify(frame))
    return true
  }

  /** Close this channel's socket and clear its timers. */
  teardownSocket() {
    if (this.helloTimer !== null) clearTimeout(this.helloTimer)
    this.helloTimer = null
    if (this.pingTimer !== null) clearInterval(this.pingTimer)
    this.pingTimer = null
    if (this.keepaliveTimer !== null) clearInterval(this.keepaliveTimer)
    this.keepaliveTimer = null
    if (this.socket !== null) {
      try {
        if (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING) this.socket.close(1000, 'transport teardown')
      } catch {
        /* already gone */
      }
      this.socket = null
    }
  }

  /** Retry this channel with exponential backoff. */
  scheduleReconnect() {
    if (this.stopping || stoppingAll) return
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer)
    const delay = this.backoffMs
    this.backoffMs = Math.min(this.backoffMs * 2, RECONNECT_CAP_MS)
    this.reconnectTimer = setTimeout(() => {
      void this.start().catch(() => this.scheduleReconnect())
    }, delay)
  }

  /** Stop this channel and stop retrying it. */
  teardown() {
    this.stopping = true
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.teardownSocket()
  }

  /**
   * @param {object} patch - transport state to report to the service worker.
   * @returns {Promise<void>} nothing.
   */
  async report(patch) {
    await report(this, patch)
  }
}

/**
 * Bring up channels for every pi bridge we can see, and keep looking.
 * @returns {Promise<void>} nothing.
 */
async function start() {
  await probeNow()
  if (probeTimer === null) {
    probeTimer = setInterval(() => {
      void probeNow().catch(() => {})
    }, PROBE_INTERVAL_MS)
  }
}

/**
 * Ask the service worker what it found (it has host permissions, so its probes
 * are not subject to the browser's private-network fetch rules), then fill in with
 * our own probe of the whole range. Any bridge that answers gets its own channel;
 * a channel whose bridge disappeared is dropped so its port can be reused.
 * @returns {Promise<void>} nothing.
 */
async function probeNow() {
  if (stoppingAll) return
  const fromWorker = await askWorker()
  const found = await probeRange()
  const byPort = new Map()
  for (const config of [...fromWorker, ...found]) {
    if (config !== null && typeof config === 'object' && typeof config.port === 'number') byPort.set(config.port, config)
  }
  if (byPort.size === 0) {
    for (const channel of channels.values()) channel.teardown()
    channels.clear()
    report(null, { connected: false, error: `no piba broker answering on ${BRIDGE_PORTS.join(', ')}. Start it with \`net start piba-broker\` (or \`npm run broker\`), then press Reconnect here.` })
    note('port probing found nothing - if the broker is running, the fetch from here is being blocked (CORS / local network access)', 'error')
    return
  }
  const alive = []
  for (const port of byPort.keys()) alive.push(port)
  for (const [port, channel] of channels) {
    if (byPort.has(port)) continue
    channel.teardown()
    channels.delete(port)
    note(`dropping the channel on port ${port}: that pi is gone`)
  }
  adopt([...byPort.values()])
}

/**
 * @returns {Promise<Array<object>>} bridge configs the worker published (may be empty).
 */
async function askWorker() {
  // The service worker is the right place to probe pi: extension-initiated
  // requests from a worker with host permissions are not subject to CORS, while
  // a fetch from this document to http://127.0.0.1 is a cross-origin local
  // network request and can be blocked. So ask before trying ourselves.
  try {
    const answer = await chrome.runtime.sendMessage({ piba: 'transport.want-configs' })
    if (answer && Array.isArray(answer.configs)) return answer.configs
    if (answer && answer.config && typeof answer.config.port === 'number') return [answer.config]
    note(`the service worker has no bridge config yet${answer && answer.error ? `: ${answer.error}` : ''}`)
  } catch (error) {
    note(`the service worker did not answer the config request: ${String((error && error.message) || error)}`)
  }
  return []
}

/**
 * @returns {Promise<Array<object>>} one config per bridge port that answered.
 */
async function probeRange() {
  const configs = []
  const misses = []
  for (const port of BRIDGE_PORTS) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}${CONFIG_PATH}`, {
        headers: { 'x-pi-browser-assistant': String(chrome.runtime.id) },
        cache: 'no-store',
      })
      if (!response.ok) {
        misses.push(`${port}: HTTP ${response.status}`)
        continue
      }
      const body = await response.json()
      if (typeof body.port === 'number' && typeof body.wsPath === 'string') {
        configs.push({ port: body.port, wsPath: body.wsPath, token: typeof body.token === 'string' ? body.token : '', instanceId: body.instanceId ?? null })
      } else {
        misses.push(`${port}: config incomplete`)
      }
    } catch (error) {
      misses.push(`${port}: ${String(error && error.name)} ${String(error && error.message).slice(0, 90)}`)
    }
  }
  if (configs.length === 0 && misses.length > 0) note(`probing ${BRIDGE_PORTS.join('/')} failed: ${misses.join(' | ')}`)
  return configs
}

/**
 * @param {Channel|null} channel - the channel the report came from, if any.
 * @param {object} patch - transport state.
 * @returns {Promise<void>} nothing.
 */
async function report(channel, patch) {
  const port = channel === null ? patch.port ?? null : channel.port
  const instanceId = channel === null ? patch.instanceId ?? null : channel.config === null ? patch.instanceId ?? null : channel.config.instanceId
  try {
    await chrome.runtime.sendMessage({ piba: 'transport', port, instanceId, ...patch })
  } catch {
    /* worker asleep; the watchdog alarm will pick it up */
  }
}
