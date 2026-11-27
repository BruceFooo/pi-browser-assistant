/**
 * Unit test for the piba broker: one browser link, many pi sessions.
 *
 * Runs a real broker on throwaway ports with a fake Chrome extension and fake pi
 *   - a session registers, gets its own key, and finds the browser already linked by
 *     whoever got there first: it inherits nothing (ADR-0002);
 *   - tool calls are relayed with the session stamped on them and answered by id;
 *   - calls touching the same tab serialize ACROSS sessions, not just within one;
 *   - every pi on one browser sees one roster, and a pi leaving only shrinks it;
 *   - the roster frame reaches pi structured (extensionLinked / bridgePort / sessions);
 *   - a wrong token is refused, and a second socket for the same session key
 *     replaces the first instead of counting as another pi.
 *
 * @module scripts/broker-unit
 */

import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import net from 'node:net'
import { PibaBroker } from '../src/broker.ts'

let passed = 0
const failures = []

/**
 * Assert and count.
 * @param {boolean} ok - whether the check held.
 * @param {string} what - what was being checked.
 */
function check(ok, what) {
  if (ok) passed += 1
  else failures.push(what)
}

/**
 * Grab a free TCP port.
 * @returns {Promise<number>} the port.
 */
async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = /** @type {net.AddressInfo} */ (srv.address()).port
      srv.close(() => resolve(port))
    })
  })
}

/**
 * Open a WebSocket and buffer every frame until one matches.
 * @param {string} url - the ws url.
 * @returns {{ws: WebSocket, next: (pred: (frame: object) => boolean, ms?: number) => Promise<object>}} handle.
 */
function connect(url) {
  const ws = new WebSocket(url)
  /** @type {object[]} */
  const inbox = []
  /** @type {Array<{pred: (frame: object) => boolean, resolve: (frame: object) => void, reject: (e: Error) => void}>} */
  const waiters = []
  ws.addEventListener('message', (event) => {
    let frame = null
    try {
      frame = JSON.parse(String(event.data))
    } catch {
      return
    }
    const index = waiters.findIndex((w) => w.pred(frame))
    if (index >= 0) {
      const [waiter] = waiters.splice(index, 1)
      waiter.resolve(frame)
      return
    }
    inbox.push(frame)
  })
  const opened = new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(undefined))
    ws.addEventListener('error', () => reject(new Error(`websocket to ${url} failed`)))
  })
  return {
    ws,
    next: (pred, ms = 3000) => {
      const already = inbox.findIndex(pred)
      if (already >= 0) return Promise.resolve(inbox.splice(already, 1)[0])
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const at = waiters.findIndex((w) => w.pred === pred)
          if (at >= 0) waiters.splice(at, 1)
          reject(new Error(`no matching frame within ${ms}ms`))
        }, ms)
        waiters.push({
          pred,
          resolve: (frame) => {
            clearTimeout(timer)
            resolve(frame)
          },
          reject,
        })
      })
    },
    opened,
  }
}

/**
 * Send a JSON frame.
 * @param {WebSocket} ws - the socket.
 * @param {object} frame - the payload.
 */
function send(ws, frame) {
  ws.send(JSON.stringify(frame))
}

const dataDir = mkdtempSync(join(tmpdir(), 'piba-broker-test-'))
const bridgePort = await freePort()
const sessionPort = await freePort()
// The broker's bridge port cannot be closed and reopened on a fixed port from
// inside one process, and a real browser behaves the same way: the service unit
// restarts the whole process. So the rejoin half of this file runs against a
// second broker in a sibling test process, started with PIWA_TEST_PORTS pointing
// at the ports chosen here.
process.env.PIWA_TEST_PORTS = JSON.stringify({ bridgePort, sessionPort })

const broker = new PibaBroker(dataDir, () => {}, { bridgePorts: [bridgePort], sessionPort })
const token = readFileSync(join(dataDir, 'token'), 'utf8').trim()
await broker.start()

try {
  // discovery says "broker", so the extension never mistakes it for a plain bridge
  const health = await (await fetch(`http://127.0.0.1:${sessionPort}/piba/health`)).json()
  check(health.role === 'broker', `health reports role=broker (got ${JSON.stringify(health)})`)
  check(health.sessionPort === sessionPort, 'health advertises the session port')

  // the extension end: one link for everybody
  const ext = connect(`ws://127.0.0.1:${bridgePort}/piba/bridge?source=chrome-extension&token=${token}`)
  await ext.opened
  send(ext.ws, { t: 'hello', token, info: { version: 'test', instanceId: 'ext-unit', toolNames: ['browser_open_tab', 'browser_snapshot'] } })
  const hello = await ext.next((f) => f.t === 'hello.ok')
  check(hello.t === 'hello.ok', 'the extension gets hello.ok')
  check(hello.caps !== undefined, 'hello.ok carries the broker caps')

  // session A registers on the broker port
  const a = connect(`ws://127.0.0.1:${sessionPort}/piba/session?token=${token}`)
  await a.opened
  send(a.ws, { t: 'register', token, key: 'sess-a', label: '会话 A', pid: 4242, tools: ['browser_snapshot'] })
  const okA = await a.next((f) => f.t === 'register.ok')
  check(okA.sessionKey === 'sess-a', `session A got its own key (got ${okA.sessionKey})`)
  check(okA.extensionLinked === true, 'register.ok tells the session the browser is linked')

  // a call is relayed with the session stamped on it and answered by the session's own id
  send(a.ws, { t: 'tool.call', id: 1, name: 'browser_open_tab', args: { url: 'https://example.test' } })
  const relay = await ext.next((f) => f.t === 'tool.call')
  check(relay.s === 'sess-a', `the call carries the session tag (got ${relay.s})`)
  check(typeof relay.id === 'number', 'the extension-side call id is numeric')
  send(ext.ws, { t: 'tool.result', id: relay.id, ok: true, result: { text: 'opened tab 7', json: { tab: 7 } } })
  const backA = await a.next((f) => f.t === 'tool.result')
  check(backA.id === 1 && backA.ok === true, 'the answer comes back under the session-local id')
  check(JSON.stringify(backA.result ?? {}).includes('tab 7'), 'the result payload survives the relay')

  // session B joins the same broker: it gets the browser as it stands, and both
  // of them hear the roster (there is nothing to inherit - one browser, one state).
  const b = connect(`ws://127.0.0.1:${sessionPort}/piba/session?token=${token}`)
  await b.opened
  send(b.ws, { t: 'register', token, key: 'sess-b', label: '会话 B', pid: 4242 })
  const okB = await b.next((f) => f.t === 'register.ok')
  check(okB.sessionKey === 'sess-b', 'session B got its own key')
  check(okB.extensionLinked === true, 'B finds the browser already linked, as it is')
  check(okB.leftover === undefined, 'B inherits nothing from A')
  const rosterB = await b.next((f) => f.t === 'sessions')
  check(rosterB.extensionLinked === true && Array.isArray(rosterB.sessions) && rosterB.sessions.length === 2, `the roster reaches the new pi as structured fields (${JSON.stringify(rosterB).slice(0, 160)})`)
  const rosterA = await a.next((f) => f.t === 'sessions' && Array.isArray(f.sessions) && f.sessions.length === 2)
  check(Array.isArray(rosterA.sessions) && rosterA.sessions.some((entry) => entry.key === 'sess-b'), 'A learns B joined the same browser')
  send(b.ws, { t: 'tool.call', id: 1, name: 'browser_get_text', args: {} })
  const relayB = await ext.next((f) => f.t === 'tool.call' && f.name === 'browser_get_text')
  check(relayB.s === 'sess-b', 'B is relayed to the same extension link')
  send(ext.ws, { t: 'tool.result', id: relayB.id, ok: true, result: { text: 'shared browser' } })
  const backB = await b.next((f) => f.t === 'tool.result')
  check(backB.id === 1 && /shared browser/.test(JSON.stringify(backB.result ?? {})), 'B gets an answer from the one browser')

  // two sessions, same tab: the second call must wait for the first answer
  let inFlight = 0
  let overlapped = false
  let answered = 0
  const pump = () => {
    ext.ws.addEventListener('message', (event) => {
      const frame = JSON.parse(String(event.data))
      if (frame.t !== 'tool.call') return
      inFlight += 1
      if (inFlight > 1) overlapped = true
      setTimeout(() => {
        inFlight -= 1
        answered += 1
        send(ext.ws, { t: 'tool.result', id: frame.id, ok: true, result: { content: [{ type: 'text', text: `done ${frame.s}` }] } })
      }, 40)
    })
  }
  pump()
  send(a.ws, { t: 'tool.call', id: 2, name: 'browser_snapshot', args: { tab: 7 } })
  send(b.ws, { t: 'tool.call', id: 2, name: 'browser_snapshot', args: { tab: 7 } })
  const resA = await a.next((f) => f.t === 'tool.result' && f.id === 2)
  const resB = await b.next((f) => f.t === 'tool.result' && f.id === 2)
  check(resA.ok && resB.ok && !overlapped, `calls on one tab serialized across sessions (overlap=${overlapped})`)
  check(answered === 2, 'both calls were answered')

  // a pi going away changes nothing for the other: the roster shrinks, the
  // browser state stays where it always was - in the extension.
  b.ws.close()
  const rosterAfterLeave = await a.next((f) => f.t === 'sessions' && Array.isArray(f.sessions) && f.sessions.length === 1)
  check(Array.isArray(rosterAfterLeave.sessions) && rosterAfterLeave.sessions.length === 1 && rosterAfterLeave.sessions[0].key === 'sess-a', `the roster follows a pi leaving (${JSON.stringify(rosterAfterLeave.sessions)})`)
  check(rosterAfterLeave.extensionLinked === true, 'and the browser is still linked for the pi that stayed')

  // a wrong token never gets to call tools
  const bad = connect(`ws://127.0.0.1:${sessionPort}/piba/session?token=${'x'.repeat(token.length)}`)
  await bad.opened
  send(bad.ws, { t: 'register', token: 'wrong', key: 'sess-bad' })
  const rejected = await bad.next((f) => f.t === 'register.reject')
  check(rejected.code === 'not-connected', `a bad token is refused (${rejected.code})`)

  // one pi holding two sockets used to show up as two pi: the map is keyed by socket,
  // and a socket the pi left behind answers pings on its own, so nothing dropped it.
  const dup1 = connect(`ws://127.0.0.1:${sessionPort}/piba/session?token=${token}`)
  await dup1.opened
  send(dup1.ws, { t: 'register', token, key: 'sess-dup', label: 'dup one', pid: 99 })
  await dup1.next((f) => f.t === 'register.ok')
  const dup2 = connect(`ws://127.0.0.1:${sessionPort}/piba/session?token=${token}`)
  await dup2.opened
  send(dup2.ws, { t: 'register', token, key: 'sess-dup', label: 'dup two', pid: 99 })
  const okDup = await dup2.next((f) => f.t === 'register.ok')
  check(okDup.sessionKey === 'sess-dup', 'a newer socket registering the same key is accepted')
  const rosterDup = await dup2.next((f) => f.t === 'sessions' && Array.isArray(f.sessions))
  check(
    Array.isArray(rosterDup.sessions) && rosterDup.sessions.filter((entry) => entry.key === 'sess-dup').length === 1,
    `one session key holds one roster entry (${JSON.stringify(rosterDup.sessions)})`,
  )
  const dup1Closed = await new Promise((resolve) => {
    dup1.ws.addEventListener('close', () => resolve(true))
    setTimeout(() => resolve(false), 2000)
  })
  check(dup1Closed, 'the older socket for that key is closed by the broker')
  send(dup2.ws, { t: 'tool.call', id: 9, name: 'browser_get_text', args: {} })
  const relayDup = await ext.next((f) => f.t === 'tool.call' && f.s === 'sess-dup')
  const backDup = await dup2.next((f) => f.t === 'tool.result' && f.id === 9)
  check(backDup.ok === true, 'the surviving socket keeps calling tools after the older one went')

  // The same socket may register again: pi does that when its session is switched or
  // renamed mid-life (src/session-link.ts setKey / setLabel). It used to be refused, so
  // the key and label stayed frozen at whatever the process started with and a switch
  // never reached the panel or the routing.
  send(dup2.ws, { t: 'register', token, key: 'sess-renamed', label: 'renamed mid-life', pid: 99 })
  const okMoved = await dup2.next((f) => f.t === 'register.ok')
  check(okMoved.sessionKey === 'sess-renamed', 'a re-register on the same socket is accepted')
  // Constrain on the payload, not just the frame type: every register and drop pushes a
  // roster frame, so an unconstrained next() here would return one buffered earlier.
  const rosterMoved = await dup2.next((f) => f.t === 'sessions' && Array.isArray(f.sessions)
    && f.sessions.some((entry) => entry.key === 'sess-renamed'))
  // One entry for the new key, the old key gone, and no second entry added: the roster
  // holds one row per pi session, so the panel cannot count a pi that is not there.
  const renamedEntries = rosterMoved.sessions.filter((entry) => entry.key === 'sess-renamed')
  check(
    renamedEntries.length === 1
      && renamedEntries[0].label === 'renamed mid-life'
      && !rosterMoved.sessions.some((entry) => entry.key === 'sess-dup'),
    `a re-register renames the entry instead of adding one (${JSON.stringify(rosterMoved.sessions)})`,
  )

  // The hand-off file is diagnostics only: pi finds the broker by probing the
  // fixed BROKER_PORT, and the extension learns the ports from GET /piba/config.
  // It must NOT carry the token: /piba/config withholds the token while a browser
  // holds the link (src/broker.ts handleHttp) so a second local process cannot
  // hijack a live link, and writing it here would undo that on purpose.
  const handoff = JSON.parse(readFileSync(join(dataDir, 'broker.json'), 'utf8'))
  check(handoff.token === undefined, 'broker.json does not leak the broker token')

  // the hand-off file advertises both ports for the extension and for pi
  const brokerFile = JSON.parse(readFileSync(join(dataDir, 'broker.json'), 'utf8'))
  check(brokerFile.sessionPort === sessionPort && brokerFile.bridgePort === bridgePort, 'broker.json advertises the ports')
} finally {
  broker.stop()
  rmSync(dataDir, { recursive: true, force: true })
}

console.log(`broker-unit: ${passed} checks, ${failures.length} failures`)
for (const failure of failures) console.log(`  FAIL: ${failure}`)
process.exitCode = failures.length === 0 ? 0 : 1
