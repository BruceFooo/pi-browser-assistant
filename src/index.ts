/**
 * pi Browser Assistant - pi side.
 *
 * Registers browser_* tools that drive a real browser tab through the
 * companion "pi Browser Assistant" browser extension, plus the `/piba`
 * command for link diagnostics.
 *
 * Design notes:
 * - Nothing is started in the factory: the link to the browser is attached on
 *   session_start (or on the first browser tool call), and only the local handle
 *   is dropped on session_shutdown.
 * - pi reloads its own extensions whenever a session is created, switched, or
 *   compacted. The browser link therefore lives on the process (globalThis), not
 *   on this activation: see bridge.startViaBroker() and session-link.ts.
 * - The bridge is loopback-only and page-authored text is never interpreted.
 *
 * @module
 */

import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

import { BrowserBridge } from './bridge.ts'
import { isStaleCtxError, safeUi } from './safe-ui.ts'
import { registerBrowserTools } from './tools.ts'

const STATUS_ID = 'pi-browser-assistant'

export default function (pi: ExtensionAPI): void {
  const agentDir = path.join(os.homedir(), '.pi', 'agent')
  const srcDir = path.dirname(fileURLToPath(import.meta.url))
  // chrome-extension/ sits next to src/ when loaded from this folder; the plain
  // fallback covers a flattened single-file install.
  const extensionDir = existsSync(path.join(srcDir, '..', 'chrome-extension'))
    ? path.resolve(srcDir, '..', 'chrome-extension')
    : path.join(srcDir, 'chrome-extension')
  let ctx: any = null

  // `ctx.ui` is a getter that THROWS once a session switch retires this activation,
  // and an exception escaping a socket callback kills the whole pi process. The
  // guard therefore takes a thunk (see safe-ui.ts for the crash it prevents): pass
  // `() => ctx?.ui`, never `ctx?.ui`, or the getter runs outside the try.

  /** Refresh the status line, tolerating a context retired mid-refresh. */
  function refresh(): void {
    safeUi(() => ctx?.ui, (ui) => refreshUi(ui))
  }

  /** Refresh the status line from bridge state. */
  function refreshUi(ui: any): void {
    const status = bridge.status
    if (!status.listening) {
      ui.setStatus?.(STATUS_ID, 'browser: bridge not listening')
      return
    }
    if (status.viaBroker !== undefined && status.viaBroker !== null) {
      const via = status.viaBroker
      ui.setStatus?.(
        STATUS_ID,
        bridge.connected
          ? `browser: linked via broker (${via.sessions} pi session${via.sessions === 1 ? '' : 's'} sharing one link)`
          : `browser: broker up, extension ${via.extensionLinked ? 'linked to another pi' : 'not linked yet'}`,
      )
      return
    }
    ui.setStatus?.(
      STATUS_ID,
      bridge.connected
        ? `browser: linked (port ${status.port}, ${describe(bridge)})`
        : `browser: waiting for extension (port ${status.port})`,
    )
  }

  const bridge = new BrowserBridge(
    path.join(agentDir, 'pi-browser-assistant'),
    (type, detail) => {
      // Bridge events arrive on whatever thread the socket woke up on, which can
      // be after the activation that registered this listener was retired.
      safeUi(() => ctx?.ui, (ui) => {
        if (type === 'connected') ui.notify?.(`browser extension connected (${detail ?? ''})`, 'info')
        if (type === 'disconnected') ui.notify?.(`browser extension disconnected: ${detail ?? 'closed'}`, 'warning')
      })
      refresh()
    },
  )
  bridge.chromeExtensionDir = extensionDir

  registerBrowserTools(pi, bridge)

  pi.on('session_start', async (_event, context) => {
    ctx = context
    // This activation may be the second, tenth, or forked-from-compaction child of
    // one pi process. Name the session it speaks for, and the one it replaced: the
    // broker uses that pair to carry the followed tab and pi's own tab list across
    // the switch, instead of treating every switch as a fresh pi that never opened
    // a page.
    const holder = globalThis as Record<string, string | undefined>
    const key = sessionKeyOf(context)
    const previousKey = holder.__PIBA_LAST_SESSION_KEY__
    holder.__PIBA_LAST_SESSION_KEY__ = key
    bridge.setSessionInfo({ key, previousKey: previousKey !== undefined && previousKey !== key ? previousKey : undefined })
    await bridge.start()
    refresh()
    // The handoff line goes to whichever activation is current when it is sent:
    // bridge.start() awaits, and a session switch during that await retires the
    // context this handler was called with.
    announceHandoff(bridge, ctx ?? context)
  })

  pi.on('session_shutdown', async () => {
    // Drops only this activation's handle. The socket stays with the process, so a
    // session switch costs nothing: the next activation adopts the same link.
    bridge.stop()
  })

  pi.registerCommand('piba', {
    description: 'pi Browser Assistant: link status, token, tab cleanup',
    arguments: '[status|token|restart|tabs|close-tabs]',
    handler: async (args, context) => {
      ctx = context
      const sub = (args ?? 'status').trim().split(/\s+/)[0] || 'status'
      if (sub === 'restart') {
        bridge.stop()
        await bridge.start()
        const where = bridge.status.viaBroker !== undefined && bridge.status.viaBroker !== null
          ? `through the broker (session ${bridge.status.viaBroker.sessionKey.slice(0, 8)})`
          : `on 127.0.0.1:${bridge.status.port ?? '-'}`
        safeUi(() => context.ui, (ui) => ui.notify(`browser bridge restarted ${where}`, 'info'))
      }
      if (sub === 'tabs' && bridge.connected) {
        const result = await bridge.call('browser_list_tabs', {}, { timeoutMs: 20_000 })
        safeUi(() => context.ui, (ui) => ui.notify(result.text ?? 'no tabs reported', 'info'))
      }
      if (sub === 'close-tabs') {
        await bridge.releaseTabs()
        safeUi(() => context.ui, (ui) => ui.notify('closed the tabs pi opened (followed tab released)', 'info'))
      }
      if (sub === 'token') {
        safeUi(() => context.ui, (ui) => ui.notify(`bridge token file: ${bridge.status.tokenPath}`, 'info'))
      }
      const status = bridge.status
      const via = status.viaBroker ?? null
      const peers = via === null ? await bridge.peers() : []
      // One extension serves every pi on this machine, so a user with several
      // sessions open needs to know what shares the link.
      const roster = bridge.brokerRoster()
      const lines = [
        'pi Browser Assistant',
        via === null
          ? `server:   ${status.listening ? `127.0.0.1:${status.port}` : `not listening (${status.lastError ?? 'unknown'})`}`
          : `server:   piba broker 127.0.0.1:${via.brokerPort} -> one extension link, shared by ${roster === null ? 1 : Math.max(1, roster.sessions.length)} pi session(s)`,
        `link:     ${bridge.connected ? `connected to ${describe(bridge)}` : 'no browser extension connected'}`,
        via === null
          ? `peers:    ${(await bridge.peers()).length === 0
            ? 'no other pi bridge on this machine'
            : (await bridge.peers()).map((peer) => `port ${peer.port} ${peer.connected ? 'linked to the extension' : 'idle'} (pi ${peer.version ?? '?'}, instance ${peer.instanceId.slice(0, 8)})`).join('; ')}`
          : `sessions: ${(roster?.sessions ?? []).length === 0
            ? 'this session is the only one on the broker'
            : (roster?.sessions ?? []).map((s) => `${s.key.slice(0, 8)}${s.label ? ` (${s.label})` : ''} opened ${s.opened}`).join('; ')}`,
        `last:     ${status.lastAction ?? '-'}`,
        `install:  chrome://extensions -> Developer mode -> Load unpacked -> ${bridge.chromeExtensionDir}`,
      ]
      if (via !== null && via.leftover !== null && via.leftover !== undefined && (via.leftover.followed !== null || via.leftover.opened.length > 0)) {
        lines.push(`carried:  previous session left followed tab ${via.leftover.followed ?? '-'} and pi-opened tabs ${via.leftover.opened.join(', ') || '-'}`)
      }
      if (!bridge.connected) {
        lines.push(
          via !== null
            ? 'note:     the broker holds one link for every pi session, so the extension should already be attached - press Reconnect in its side panel, or reload it at chrome://extensions'
            : peers.some((peer) => peer.connected)
              ? 'note:     the extension keeps one link per pi session and re-scans loopback every 20s, so this session is linked on its own shortly; or press Reconnect in the extension side panel'
              : 'note:     start pi (it binds a bridge port automatically), then reload the extension if it is already open',
        )
      }
      safeUi(() => context.ui, (ui) => ui.setWidget?.(STATUS_ID, lines))
      refresh()
    },
  })

  // Surface connection changes without the user having to ask.
}

/**
 * The pi session id, used as the broker's per-session key.
 *
 * Read fresh from the context each time on purpose: a captured SessionManager
 * reference goes stale once pi replaces the session (fork, compaction).
 * @param context - the extension context from session_start.
 * @returns the session id, or a process-stable fallback.
 */
function sessionKeyOf(context: any): string {
  try {
    const id = context?.sessionManager?.getSessionId?.()
    if (typeof id === 'string' && id !== '') return id
  } catch {
    /* fall back below */
  }
  return `pi-process-${process.pid}`
}

/**
 * Tell the user what the broker carried over from the previous session of this
 * process, so a switch never looks like a lost browser connection.
 * @param bridge - this activation's bridge, already started.
 * @param context - the extension context from session_start.
 */
function announceHandoff(bridge: BrowserBridge, context: any): void {
  const via = bridge.status.viaBroker
  if (via === undefined || via === null || via.leftover === null || via.leftover === undefined) return
  if (via.leftover.followed === null && via.leftover.opened.length === 0) return
  const text = `浏览器状态已接上上一个 pi 会话：跟随标签 ${via.leftover.followed ?? '无'}，上次 pi 开过的标签 ${via.leftover.opened.join(', ') || '无'}（要清掉就 /piba close-tabs）`
  try {
    context.ui.notify?.(text, 'info')
  } catch (error) {
    if (!isStaleCtxError(error)) throw error
  }
}

function describe(bridge: BrowserBridge): string {
  const info = bridge.status.extension
  if (info === null) return 'browser extension'
  return [info.browser, info.version].filter(Boolean).join(' ') || 'browser extension'
}
