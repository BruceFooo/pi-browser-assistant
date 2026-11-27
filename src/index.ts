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
 *   on this activation: see bridge.start() and session-link.ts.
 * - The link goes to the piba broker, which owns the one extension link for the
 *   whole browser (docs/adr/0001). This side never binds a port.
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
import { safeUi } from './safe-ui.ts'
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

  /** Name the browser behind the link, when the extension told us what it is. */
  function describeBrowser(info: { version?: string, browser?: string } | null): string {
    if (info === null) return ''
    const parts = [info.browser, info.version ? `v${info.version}` : ''].filter(Boolean)
    return parts.length === 0 ? '' : ` (${parts.join(' ')})`
  }

  /** Refresh the status line from bridge state. */
  function refreshUi(ui: any): void {
    const status = bridge.status
    const link = status.link
    if (link === null) {
      ui.setStatus?.(STATUS_ID, 'browser: piba broker not running (net start piba-broker)')
      return
    }
    if (bridge.connected) {
      const others = link.sessions - 1
      const which = describeBrowser(status.extension)
      ui.setStatus?.(
        STATUS_ID,
        others > 0
          ? `browser: linked${which} (${link.sessions} pi sharing one browser)`
          : `browser: linked${which}`,
      )
      return
    }
    ui.setStatus?.(
      STATUS_ID,
      link.extensionLinked
        ? 'browser: another pi holds the extension link'
        : 'browser: broker up, no extension linked yet',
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
    // Name the session this activation speaks for. The key is attribution only -
    // the panel says which pi followed a tab - it no longer scopes any browser
    // state, so a session switch inherits nothing and orphans nothing (ADR-0002).
    bridge.setSessionInfo({ key: sessionKeyOf(context) })
    await bridge.start()
    refresh()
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
        const link = bridge.status.link
        const where = link === null
          ? '- the piba broker is not running (net start piba-broker, or npm run broker)'
          : `to the broker (session ${link.sessionKey.slice(0, 8)}, ${link.sessions} pi on it)`
        safeUi(() => context.ui, (ui) => ui.notify(`browser link restarted ${where}`, 'info'))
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
      const link = status.link
      // One browser, shared by every pi on this machine. Say who else is on it.
      const roster = bridge.brokerRoster()
      const lines = [
        'pi Browser Assistant',
        link === null
          ? `broker:   not running (${status.lastError ?? 'unknown'}) - start it with \`net start piba-broker\` or \`npm run broker\``
          : `broker:   127.0.0.1:${link.brokerPort} -> one extension link, shared by ${link.sessions === 0 ? 'an unknown number of' : link.sessions} pi session(s)${link.sessions === 0 ? ' (the broker has sent no roster yet)' : ''}`,
        `link:     ${bridge.connected ? `registered as session ${link?.sessionKey.slice(0, 8)}` : `not registered (${status.lastError ?? 'the extension link is not up'})`}`,
        `browser:  ${link !== null && link.extensionLinked
          ? `one Chrome is linked to the broker${describeBrowser(status.extension)}`
          : 'no Chrome linked yet - load the extension and press Reconnect'}`,
        `sessions: ${roster.length === 0
          ? 'the broker has not sent a roster yet'
          : roster.map((s) => `${s.key.slice(0, 8)}${s.label ? ` (${s.label})` : ''}`).join('; ')}`,
        `last:     ${status.lastAction ?? '-'}`,
        `install:  chrome://extensions -> Developer mode -> Load unpacked -> ${bridge.chromeExtensionDir}`,
      ]
      if (!bridge.connected) {
        lines.push('note:     the broker holds one link for every pi on this machine, so the extension should already be attached - press Reconnect in its side panel, or reload it at chrome://extensions')
      }
      safeUi(() => context.ui, (ui) => ui.setWidget?.(STATUS_ID, lines))
      refresh()
    },
  })

  // Surface connection changes without the user having to ask.
}

/**
 * The pi session id, used as the broker's session key.
 *
 * Read fresh from the context each time on purpose: a captured SessionManager
 * reference goes stale once pi replaces the session (fork, compaction). The key
 * is only ever used to attribute actions in the panel.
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
