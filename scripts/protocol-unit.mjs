// 回归：每条 socket 的两种方向，收的那一侧必须认得发的那一侧真正会发的每一种 t。
//
// 线上炸过两次，都是「解析器缺 case」这一类：
// 1) src/broker.ts 会发 register.ok / register.reject / error，parseSessionFrame 却没有这三种
//    case → 落到 default 返回 null → pi 侧 SessionLink 把注册成功的回执丢掉，1.5s 超时后报
//    「the broker on port 47870 did not answer the register handshake」，浏览器工具全线不可用。
// 2) 扩展每 30s 发 {t:'ping'}（chrome-extension/offscreen.js:316），parseFrame 没有 ping 这个
//    case → broker 回 {t:'error', code:'bad-args', message:'unrecognised frame'} →
//    offscreen.js:352 把它 report 成状态里的错误 → 面板上出现「browser 插件报错/断开」，
//    而链路其实是好的。
// broker-unit / shared-browser-unit 都用裸 WS 客户端直连 broker，绕过了这两个解析器，
// 所以它们全绿也照样把这两条放上线了 —— 这个文件就是补那一类。
//
// 用法：node --experimental-strip-types scripts/protocol-unit.mjs
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseFrame, parseSessionFrame } from '../src/protocol.ts'
import { VERSION } from '../src/version.ts'

const failed = []
const results = []
function check(name, ok, detail = '') {
	results.push(`${ok ? 'ok   ' : 'FAIL '} ${name}${detail ? ` -> ${detail}` : ''}`)
	if (!ok) failed.push(name)
}

// ---- 1. 具体帧形状 ----
// 会话侧：broker → pi（SessionLink 解析），以及 pi → broker（broker 解析同一个函数）。
const SESSION_FRAMES = [
	{ t: 'register.ok', sessionKey: 'k1', extensionLinked: true },
	{ t: 'register.ok', sessionKey: 'k1', extensionLinked: false },
	{ t: 'register.reject', code: 'not-allowed', message: 'token 不对' },
	{ t: 'error', code: 'bad-args', message: 'unrecognised frame' },
	{ t: 'tool.result', id: 7, content: [{ type: 'text', text: 'ok' }] },
	{ t: 'event', type: 'extension.linked', detail: 'Chrome 1.5.0' },
	{ t: 'event', type: 'extension.unlinked', detail: 'closed' },
	{ t: 'sessions', extensionLinked: true, bridgePort: 47861, sessions: [{ key: 'k1', label: 'pi', pid: 1 }] },
	{ t: 'pong' },
	{ t: 'register', key: 'k1', token: 't1', label: 'pi', pid: 1, tools: ['browser_navigate'] },
	{ t: 'tool.call', id: 7, name: 'browser_list_tabs', args: {} },
	{ t: 'tool.cancel', id: 7 },
	{ t: 'ping' },
]
for (const frame of SESSION_FRAMES) {
	const got = parseSessionFrame(JSON.stringify(frame))
	check(`会话侧解析器收下 ${frame.t}`, got !== null && got?.t === frame.t, got === null ? '解析成 null（这一帧会被丢掉）' : `t=${got?.t}`)
}

// 扩展侧（bridge socket）：parseFrame 只负责「扩展发上来」的这一半，
// 下行帧由 chrome-extension/offscreen.js 自己 switch，不经过 protocol.ts。
const EXT_UP_FRAMES = [
	{ t: 'hello', token: 't1', info: { version: '1.5.0', browser: 'chromium' } },
	{ t: 'tool.result', id: 3, ok: true, content: [{ type: 'text', text: 'x' }] },
	{ t: 'event', type: 'log', detail: 'linked' },
	{ t: 'ping' },
	{ t: 'pong' },
]
for (const frame of EXT_UP_FRAMES) {
	const got = parseFrame(JSON.stringify(frame))
	check(`扩展上行帧被收下 ${frame.t}`, got !== null && got?.t === frame.t, got === null ? '解析成 null（broker 会回 unrecognised frame）' : `t=${got?.t}`)
}

// 形状不对仍然要拒：加 case 不等于照单全收。
check('缺 sessionKey 的 register.ok 仍然被拒', parseSessionFrame(JSON.stringify({ t: 'register.ok', extensionLinked: true })) === null)
check('缺 code 的 register.reject 仍然被拒', parseSessionFrame(JSON.stringify({ t: 'register.reject', message: 'x' })) === null)
check('缺 token 的 hello 仍然被拒', parseFrame(JSON.stringify({ t: 'hello', info: {} })) === null)
check('未知 t 仍然返回 null', parseSessionFrame(JSON.stringify({ t: 'not.a.frame' })) === null)
// sessions 帧曾经有两种形状：发给 pi 是结构化清单，发给扩展是一个 JSON 字符串。
// 现在 pi 侧只认结构化那一种：旧版发来的字符串帧必须被拒，而不是静默变成
// 「扩展没连上 + 零个 pi」——版本混用不支持（ADR-0001），宁可当场报错。
check('sessions 帧必须是结构化的：缺 extensionLinked 被拒', parseSessionFrame(JSON.stringify({ t: 'sessions', bridgePort: 1, sessions: [] })) === null)
check('sessions 帧必须是结构化的：detail 字符串那种被拒', parseSessionFrame(JSON.stringify({ t: 'sessions', extensionLinked: true, detail: '{"sessions":[]}' })) === null)
check('sessions 帧里每一项都要有字符串 key', parseSessionFrame(JSON.stringify({ t: 'sessions', extensionLinked: true, bridgePort: 1, sessions: [{ label: 'pi' }] })) === null)

// ---- 2. 交叉检查：从源码里抽出「每条链路上发出去的 t」，喂给对面那一侧的解析器 ----
// 上面那张表是人手写的，会漏；这一层是防以后又加一种帧却忘了改对面。
const read = rel => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
const SRC = {
	broker: read('../src/broker.ts'),
	link: read('../src/session-link.ts'),
	bridge: read('../src/bridge.ts'),
	offscreen: read('../chrome-extension/offscreen.js'),
}
/**
 * Pull the `t` values a sender puts on the wire. The guard keeps a call that
 * carries no frame (e.g. `sendToSession(link, frame)`) from borrowing the next
 * call's frame type.
 * @param src - the source file.
 * @param call - the sending function name to anchor on.
 * @returns the distinct frame types seen.
 */
function sentTypes(src, call) {
	const re = new RegExp(`${call}\\((?:(?!send[A-Za-z]*\\()[\\s\\S]){0,140}?t: '([a-z_.]+)'`, 'g')
	return [...new Set([...src.matchAll(re)].map(m => m[1]))].sort()
}

const sessionDown = sentTypes(SRC.broker, 'sendToSession')
const sessionUp = [...sentTypes(SRC.link, 'sendRaw'), ...sentTypes(SRC.link, 'socket.send')]
const extDown = sentTypes(SRC.broker, 'sendToExtension')
const extUp = sentTypes(SRC.offscreen, 'this.send')

check(`broker 发给 pi 的 ${sessionDown.length} 种帧，pi 侧解析器都认`, sessionDown.every(t => parseSessionFrame(JSON.stringify({ t, sessionKey: 'k', code: 'c', id: 1, type: 'x', detail: 'd', ok: true, extensionLinked: true, bridgePort: 1, sessions: [] })) !== null), sessionDown.filter(t => parseSessionFrame(JSON.stringify({ t, sessionKey: 'k', code: 'c', id: 1, type: 'x', extensionLinked: true, bridgePort: 1, sessions: [] })) === null).join(', '))
check(`pi 发给 broker 的 ${sessionUp.length} 种帧，broker 侧解析器都认`, sessionUp.length > 0 && sessionUp.every(t => parseSessionFrame(JSON.stringify({ t, key: 'k', token: 't', id: 1, name: 'n', args: {}, type: 'x', detail: 'd' })) !== null), sessionUp.join(', '))
check(`pi 上行帧里带 tools 清单的那种，解析器也认（register 要 key+token）`, parseSessionFrame(JSON.stringify({ t: 'register', key: 'k', token: 't', label: 'pi', pid: 1, tools: ['browser_navigate'] })) !== null)
check(`broker 发给扩展的 ${extDown.length} 种帧，offscreen.js 里都有分支`, extDown.every(t => new RegExp(`case '${t}':`).test(SRC.offscreen)), extDown.filter(t => !new RegExp(`case '${t}':`).test(SRC.offscreen)).join(', '))
check(`扩展发上来的 ${extUp.length} 种帧，parseFrame 都认`, extUp.length > 0 && extUp.every(t => parseFrame(JSON.stringify({ t, token: 't', id: 1, info: {} })) !== null), extUp.filter(t => parseFrame(JSON.stringify({ t, token: 't', id: 1, info: {} })) === null).join(', '))

// 版本号只留一份（src/version.ts）。它曾经是三处硬编码（broker.ts 0.4.0、bridge.ts 0.3.0、
// package.json 0.5.0），排查时因此把一台跑着当天代码的 broker 误判成「0.4.0 的旧进程」。
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
check(`src/version.ts 的 VERSION 与 package.json 一致（${pkg.version}）`, VERSION === pkg.version, `version.ts=${VERSION} package.json=${pkg.version}`)

// chrome://extensions 上那行版本号是用户唯一能自己确认「重载真的生效了」的凭据。
// 它以前从没和 package.json 对过（面板坏的那一晚，屏幕上是 0.3.0，仓库里已经是 0.5.0），
// 于是「重载没生效」和「代码有 bug」两种解释分不开。三处必须一起跳。
const manifest = JSON.parse(readFileSync(new URL('../chrome-extension/manifest.json', import.meta.url), 'utf8'))
check(`chrome-extension/manifest.json 的版本与 package.json 一致（${pkg.version}）`, manifest.version === pkg.version, `manifest=${manifest.version} package.json=${pkg.version}`)

console.log(results.join('\n'))
console.log(`帧清单：pi↓ ${sessionDown.join('/')} | pi↑ ${sessionUp.join('/')} | 扩展↓ ${extDown.join('/')} | 扩展↑ ${extUp.join('/')}`)
console.log(failed.length === 0
	? `protocol 回归通过：${results.length} 项`
	: `protocol 回归失败 ${failed.length}/${results.length} 项：${failed.join('; ')}`)
process.exit(failed.length === 0 ? 0 : 1)
