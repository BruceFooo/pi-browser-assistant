// 回归：safeUi 必须把「读 ctx.ui」这一步也包在 try 里。
//
// 崩溃现场（网关每次启动都炸，pi 子进程退出码 3221226505）：
//   Error: This extension ctx is stale after session replacement or reload. …
//       at ExtensionRunner.assertActive (…/chunk-VEJDBY3O.js:504:13441)
//       at get ui (…/chunk-VEJDBY3O.js:504:16239)
//       at SessionLink.onEvent (…/pi-browser-assistant/src/index.ts:105:17)
//   Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file src\win\async.c, line 94
// 原因是 safeUi(ctx?.ui, …) 在组参数时就跑了那个会抛的 getter，try 还没进去。
//
// 用法：node --experimental-strip-types scripts/safe-ui-unit.mjs
import { isStaleCtxError, safeUi } from '../src/safe-ui.ts'

let failed = 0
const results = []
function check(name, ok, detail = '') {
	results.push(`${ok ? 'ok   ' : 'FAIL '} ${name}${detail ? ` -> ${detail}` : ''}`)
	if (!ok) failed += 1
}

const STALE = 'This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload().'

// 1. 会抛 stale 的 getter：必须被咽下，且不执行 use。
let used = 0
let threw = null
try {
	safeUi(() => {
		throw new Error(STALE)
	}, () => {
		used += 1
	})
} catch (error) {
	threw = error
}
check('读 ctx.ui 时抛 stale 也不会把异常漏出去（这就是那次崩溃）', threw === null && used === 0, threw ? `抛了：${threw.message.slice(0, 40)}` : `use 执行 ${used} 次`)

// 2. 其它异常必须照旧抛出，别把真 bug 咽掉。
let realThrew = null
try {
	safeUi(() => {
		throw new Error('TypeError: cannot read widget of undefined')
	}, () => {})
} catch (error) {
	realThrew = error
}
check('非 stale 的异常仍然抛出', realThrew instanceof Error && realThrew.message.includes('TypeError'), String(realThrew?.message))

// 3. use 里抛 stale 也咽下（surface 在调用中途失效）。
let useThrew = null
try {
	safeUi(() => ({}), () => {
		throw new Error(STALE)
	})
} catch (error) {
	useThrew = error
}
check('use 中途失效也被咽下', useThrew === null, String(useThrew?.message))

// 4. use 里抛真错误仍然抛出。
let useReal = null
try {
	safeUi(() => ({}), () => {
		throw new Error('boom')
	})
} catch (error) {
	useReal = error
}
check('use 里的真错误仍然抛出', useReal?.message === 'boom', String(useReal?.message))

// 5. getter 返回 undefined/null：什么都不做，不炸。
let nullUsed = 0
safeUi(() => undefined, () => {
	nullUsed += 1
})
check('ctx 还没就绪（undefined）时静默跳过', nullUsed === 0)

// 6. 判定函数认这条文案。
check('isStaleCtxError 认 pi 的原文', isStaleCtxError(new Error(STALE)) === true)
check('isStaleCtxError 不认别的错误', isStaleCtxError(new Error('ECONNRESET')) === false)

// 7. 正常路径仍然工作（状态行不能因为这次改动变成永不下发）。
let seen = null
safeUi(() => ({ setStatus: (id, text) => { seen = [id, text] } }), (ui) => ui.setStatus('piba', 'browser: linked'))
check('正常 ui 照常调用', Array.isArray(seen) && seen[1] === 'browser: linked', JSON.stringify(seen))

// 8. 反证：拿一个 ui 是会抛的 getter 的 ctx（就是 pi 换完会话后的那个对象）：
//    旧写法 `safeUi(ctx.ui, …)` 在组参数时就炸，新写法 `safeUi(() => ctx.ui, …)` 不会。
const retiredCtx = {
	get ui() {
		throw new Error(STALE)
	},
}
const oldSafeUi = (ui, use) => {
	if (ui === null || ui === undefined) return
	try {
		use(ui)
	} catch (error) {
		if (!isStaleCtxError(error)) throw error
	}
}
let oldThrew = null
try {
	oldSafeUi(retiredCtx.ui, () => {})
} catch (error) {
	oldThrew = error
}
check('反证：旧写法 safeUi(ctx.ui, …) 在取参数时就炸', oldThrew !== null && isStaleCtxError(oldThrew), String(oldThrew?.message?.slice(0, 30)))
let newThrew = null
try {
	safeUi(() => retiredCtx.ui, () => {})
} catch (error) {
	newThrew = error
}
check('新写法同一个已失效的 ctx 不炸', newThrew === null, String(newThrew?.message?.slice(0, 30)))

console.log(results.join('\n'))
console.log(failed === 0 ? `safe-ui 回归通过：${results.length} 项` : `safe-ui 回归失败 ${failed}/${results.length} 项`)
process.exit(failed === 0 ? 0 : 1)
