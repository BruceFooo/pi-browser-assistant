/**
 * Guards for the one pi extension API that can kill a whole process: `ctx.ui` after
 * the session was replaced.
 *
 * pi retires an extension activation's context when the session is replaced
 * (`ctx.newSession()`, `ctx.fork()`, `ctx.switchSession()`, `ctx.reload()`), and the
 * `ui` property is a GETTER that throws instead of returning undefined:
 *
 *     Error: This extension ctx is stale after session replacement or reload. …
 *         at ExtensionRunner.assertActive (…/chunks/chunk-VEJDBY3O.js:504:13441)
 *         at get ui (…/chunks/chunk-VEJDBY3O.js:504:16239)
 *
 * That matters here because the browser bridge reports events from a socket call
 * back, i.e. at a moment the extension does not control, and an exception escaping
 * one of those callbacks reaches `process.nextTick(() => { throw err })` and takes
 * the entire pi process down with `Assertion failed: !(handle->flags &
 * UV_HANDLE_CLOSING), file src\win\async.c, line 94` (exit code 3221226505).
 *
 * So the context must be reached lazily, INSIDE the guard: writing
 * `safeUi(ctx?.ui, …)` evaluates the throwing getter while building the argument
 * list, before any try/catch exists — which is exactly how the gateway's pi child
 * crashed on every boot.
 *
 * @param error - something thrown by an extension callback.
 * @returns true when it is pi telling us the context was retired.
 */
export function isStaleCtxError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('stale after session replacement')
}

/**
 * Read `ctx.ui` and use it, tolerating only a retired context.
 * @param getUi - thunk that produces the ui surface; reading it may throw.
 * @param use - the call to make on it; may also throw if the surface went away mid-call.
 */
export function safeUi(getUi: () => any, use: (u: any) => void): void {
  let ui: any
  try {
    ui = getUi()
  } catch (error) {
    if (!isStaleCtxError(error)) throw error
    return
  }
  if (ui === null || ui === undefined) return
  try {
    use(ui)
  } catch (error) {
    if (!isStaleCtxError(error)) throw error
  }
}
