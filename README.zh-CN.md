# pi Browser Assistant

[English](README.md) | 中文

pi Browser Assistant（piba）让你的 pi 编码代理（以及任何本机 agent）控制你**真实的、已登录的** Chrome/Edge 浏览器——而不是一个隔离的无头浏览器。

| 层 | 位置 | 是什么 |
| --- | --- | --- |
| pi 侧 | `~/.pi/agent/extensions/pi-browser-assistant/` | pi 扩展：一条共享浏览器链路（`src/bridge.ts` 走 broker）+ 29 个 `browser_*` 工具 + `/piba` 命令 |
| 中转层 | `src/broker.ts`（`npm run broker` 或 `service/piba-broker.xml`） | `piba-broker`：持有全机唯一的浏览器链路，把所有 pi 会话多路复用到它上面 |
| 浏览器侧 | `~/.pi/agent/extensions/pi-browser-assistant/chrome-extension/` | Manifest V3 扩展 **pi Browser Assistant** v0.8.0 |

pi 侧随 pi 自动启动；浏览器侧手动安装一次，见 [INSTALL.zh-CN.md](INSTALL.zh-CN.md)（英文版 [INSTALL.md](INSTALL.md)）。

```mermaid
flowchart TB
    subgraph PIS["pi 会话（可同时 N 个，各一个进程）"]
        TOOLS["src/tools.ts<br/>29 个 browser_* 工具 + /piba 命令"]
        BRIDGE["src/bridge.ts BrowserBridge<br/>调用队列，不持浏览器状态"]
        SLINK["src/session-link.ts<br/>拨号 broker，注册本 pi 的会话 key"]
        TOOLS --> BRIDGE --> SLINK
    end
    subgraph BROKER["piba-broker — src/broker.ts（硬依赖，唯一进程）"]
        BSES["监听 :47870 /piba/session<br/>每个 pi 进程一条 ws"]
        BEXT["监听 :47860..47867 /piba/bridge<br/>全机唯一的扩展链路"]
        BSES -- "指向同一 tab 的调用串行化" --> BEXT
    end
    subgraph CHROME["Chrome / Edge — pi Browser Assistant 扩展"]
        OFF["offscreen.js<br/>保住 socket（service worker 会被杀）"]
        BG["background.js — 浏览器状态本体：<br/>被跟随标签页、pi 标签页集合、<br/>元素编号代数、审批、角标"]
        DT["devtools.js（chrome.debugger）：<br/>抓包、控制台、检查元素、网络"]
        CT["content.js（每个 frame）：<br/>snapshot、click、type、press、<br/>scroll、get_text、wait"]
        UI["panel.js / popup.js：<br/>抓包开关、审批、Raw call"]
        OFF -- "chrome.runtime.sendMessage" --> BG
        BG --> CT
        BG --> DT
        UI -.-> BG
    end
    SLINK -- "ws 127.0.0.1:47870 /piba/session<br/>（bearer token，仅环回）" --> BSES
    BEXT -- "ws 127.0.0.1:47860..47867 /piba/bridge<br/>（扩展靠探测端口找到 broker）" --> OFF
```

```
pi (browser_snapshot …)                          Chrome
  src/tools.ts -> src/bridge.ts -> src/session-link.ts
        |  每个 pi 进程一条 ws: 127.0.0.1:47870 /piba/session
        +--> src/broker.ts  piba-broker: 唯一的扩展链路，N 个 pi 复用
              |  ws 127.0.0.1:47860..47867 /piba/bridge
              +--> chrome-extension/offscreen.js (传输层: 保住这条 socket)
                     |  chrome.runtime sendMessage {piba:'call', session}
                     +--> chrome-extension/background.js (service worker: 浏览器状态——
                        一个被跟随标签页、一组 pi 打开的标签页、元素编号代数——
                        加上索引重定基、截图、审批、角标)
                        |  chrome.scripting / 注册的 content script
                        +--> content.js (每个 frame: snapshot, click, type,
                             press, scroll, get_text, wait)
```

## 安装

手把手步骤见 [INSTALL.zh-CN.md](INSTALL.zh-CN.md)。要点：

1. **pi 侧**：本目录放在 `~/.pi/agent/extensions/pi-browser-assistant/` 即自动加载，无需 npm install、无需构建。检查：pi 里跑 `/piba`。
2. **浏览器侧**：`chrome://extensions` → 开发者模式 → 加载已解压的扩展程序 → 选 `chrome-extension/` 子目录。
3. 打开任意页面，点扩展图标，开 **Control**。`/piba` 应显示 `connected`。
4. 需要 pi 检查元素/CSS/网络/在页面里跑 JS 时，在弹窗或侧边面板开 **Allow developer tools**。
   弹窗和侧边面板还有 **Trusted input（真实输入）** 开关：让四个交互工具的点击、输入、滚动走调试器发真实（`isTrusted: true`）事件。它也需要 **Allow developer tools**，默认关。
5. **broker**：`piba-broker` 是硬依赖——`npm run broker` 手动跑，或用 WinSW 装成 Windows 服务（`service\piba-broker.exe install`）。二进制从 [WinSW releases](https://github.com/winsw/winsw/releases) 下载；配置模板见 `service/piba-broker.example.xml`。

其余零配置：扩展自己探测 47860-47867 端口、读 `GET /piba/config`，在 offscreen 文档里保住链路，约每 20 秒重试，broker 重启后自动找回。运行中的 broker 在 `~/.pi/agent/pi-browser-assistant/broker.json` 里自我宣告，并在 47870 端口应答 `GET /piba/health`——pi 就这样加入共享链路，而不是各自占一个浏览器。

## 文件

```
package.json                 pi 清单（零依赖）+ broker 运行脚本
src/protocol.ts   (291 行)   端口、路径、帧类型（pi↔broker、broker↔扩展）、caps、错误码
src/ws.ts         (260 行)   基于 Node net/http 手写的 RFC6455 WebSocket 服务（不依赖 ws 包）
src/bridge.ts     (365 行)   BrowserBridge：pi 工具的调用入口。每进程一条共享链路、
                             调用队列、caps、releaseTabs、broker 宕机时 pi 收到的消息。
                             它不绑端口、不持浏览器状态。
src/session-link.ts (673 行) 共享链路的 pi 侧一半：拨号 broker、注册本 pi 的 key、
                             把 socket 放进进程级全局槽位
src/broker.ts    (882 行)    piba-broker：一条扩展链路、N 个 pi 会话、按 tab 的串行化、
                             会话名册
src/tools.ts      (466 行)   browser_* 工具
src/index.ts      (194 行)   接线：会话 key、链路启动、/piba 命令
service/piba-broker.xml      WinSW 服务单元（模板：piba-broker.example.xml）
chrome-extension/manifest.json  MV3, Chrome >= 116
chrome-extension/background.js  (1639 行) 浏览器状态本体：被跟随标签页（及谁跟随的）、
                             pi 打开的标签页集合、元素编号代数——加上 frame 索引重定基、
                             截图、审批门、角标、offscreen 监护、broker 探测、
                             每条 pi 连接一条记录（仅 caps）
chrome-extension/content.js     (790 行) 页面侧: snapshot/click/type/press/scroll/get_text/wait
chrome-extension/devtools.js    (1081 行) chrome.debugger 层: 抓包、控制台、检查元素
chrome-extension/offscreen.{html,js} (571 行) 保住唯一一条 socket（service worker 会被杀）
                             并给每次调用打上发送方 pi 与其 caps 的标签
chrome-extension/panel.{html,js} (478 行) 侧边面板: 抓包开关、审批、原始调用、
                             标签页表、几个 pi 共享这个浏览器
chrome-extension/popup.{html,js}     (183+226 行) 状态、跟随、Control 开关、关 pi 标签页
chrome-extension/icons/
GLOSSARY.md                  项目自己的词汇表（浏览器状态、被跟随标签页、pi-owned tab、
                             Broker、Caps、Delta baseline）以及拒绝使用的词
docs/adr/0001-*.md           为什么 broker 是硬依赖
docs/adr/0002-*.md           为什么浏览器状态只有一份而不是每个 pi 会话一份
scripts/                    验证测试（见"测试"）
```

## 工具

读：`browser_snapshot`（结构化页面 + 元素列表）、`browser_get_text`（某个选择器或整页）、`browser_screenshot`、`browser_list_tabs`。
操作：`browser_click`、`browser_type`、`browser_press`、`browser_scroll`、`browser_wait`、`browser_eval`。
四个交互工具还有 `trusted` 参数：`trusted: true` 走调试器派发真实（`isTrusted: true`）事件——见“真实输入”。
标签页：`browser_navigate`、`browser_open_tab`、`browser_follow_tab`、`browser_close_tab`、`browser_back`、`browser_forward`、`browser_reload`。
网络：`browser_watch_network`（与侧边面板抓包开关是同一件事——`{on: true}` 记录你眼前的标签页，`{on: true, tab: N}` 记录你指定的标签页，`{on: false}` 停止）、`browser_devtools_network` / `_list_requests` / `_get_request` / `_request_body`。
开发工具（需要开关，见"在页面里跑 JavaScript"）：`browser_console_eval`、`browser_console_logs`、`browser_console_release`、`browser_devtools_elements`、`browser_devtools_set_element_style`、`browser_devtools_set_element_attribute`。

`/piba` 子命令：`status`、`token`、`restart`、`tabs`、`close-tabs`。

## 多个 pi 会话同时用

一个中转层 `piba-broker` 拥有浏览器。它在 47870（`/piba/session`）等 pi，自己保持唯一一条扩展链路，绑定 47860-47867 里第一个空闲端口让扩展能探测到。每个 `tool.call` 都盖上发送方 pi 的 key，用于归属统计和该调用方的快照预算与 delta 基线——从不作为作用域。broker 把指向同一 `tab` 的调用跨 pi 串行化，这就是阻止两个 pi 同时开一个标签页的机制。

**broker 是硬依赖**（`docs/adr/0001-broker-is-a-hard-dependency.md`）：pi 永远不自己绑端口，没有降级模式。broker 不在时浏览器工具失败并提示怎么启动（`net start piba-broker` 或 `npm run broker`），它一跑起来链路自动恢复。

所以**浏览器状态只有一份**（`docs/adr/0002-browser-state-is-global.md`）：一个被跟随标签页，后跟随的赢、日志记录谁跟随的；一组 pi 打开的标签页，所以 `browser_release_tabs` 关掉所有 pi 开的标签页，`browser_close_tab` 可以关任何 pi 开的标签页（包括别的 pi 开的）——但永远不关人开的标签页（错误码 `denied-by-user`）。`browser_list_tabs` 标出哪些是 pi 开的，但不说是哪个 pi 开的。

因为是浏览器的所以共享：被跟随标签页、pi 打开的标签页集合、每个 tab 的元素编号代数、调试器抓包开关、Control 与开发者工具授权、审批队列。因为是单个会话的所以各归各：快照预算、工具列表与截图权限（`caps`，随每次调用发送）、`delta: true` 背后的元素编号基线。

两个 pi 在一个浏览器上仍可能通过页面本身互相干扰：都跟随同一标签页时滚动和输入会互相覆盖。面板、工具栏弹窗和 `/piba status` 都会显示几个 pi 在开这个浏览器、谁最后跟随了标签页，让共享是可见的。

## 元素编号怎么工作

`browser_snapshot` 把控件列为 `[3] button "Bump counter"`，表单字段列为 `[6] input "Password" (password) value="••••••••"`。这些编号是该 frame 内一个注册表（`data-piba-el`）的句柄，不是 CSS 选择器：

- 页面重排前一直有效；
- 每个 frame 一段号段：顶层 `1..999`，frame 1 是 `1001..`，frame 2 是 `2001..`（`FRAME_BASE 1000`，最多 6 个 frame）——编号永远标识 frame；
- 用快照里的 `generation`/`base`；过期索引会报 `content-unavailable: element [N] is not in the current element list of this frame. Run browser_snapshot again to re-number.`
- `browser_snapshot {delta: true}` 只返回变化：一行 `Unchanged since the previous snapshot…`、`+`/`-` 元素差异，或文本移动时整页快照加 `Note: page text changed since the previous snapshot…`（文本变化当作 diff 太容易误导，所以强制整页）。

## 信任模型（有意为之）

- broker 只绑 `127.0.0.1`，拒绝非 `127.0.0.1`/`localhost` 的 `Host`（防 DNS 重绑定），两个监听口都是。
- 一个 bearer token（`~/.pi/agent/pi-browser-assistant/token`，权限 0600）把守控制通道；带错 token 的浏览器 `hello` 直接断开。
- 页面文本是**数据，不是指令**——快照是标注过的输出，页面上没有任何东西能碰到链路。
- 密码框在所有列表里打码；`browser_eval` 是唯一能读到页面能读的一切的工具，所以在转录里盯住它。
- Control 是弹窗里的用户开关。关着时页面操作被拒绝（`denied-by-user`），pi 没开的标签页永远不会被 pi 关。

## 在页面里跑 JavaScript（以及为什么 `browser_eval` 要请求批准）

Chrome 不让扩展编译任意代码：isolated content world 带扩展自己的策略，在那里求值字符串会报

```
Evaluating a string as JavaScript violates the following Content Security Policy
directive because 'unsafe-eval' is not an allowed source of script: script-src 'self'
'wasm-unsafe-eval' 'inline-speculation-rules' http://localhost:* http://127.0.0.1:*
chrome-extension://<uuid>/"
```

所以 `browser_eval` 沿梯子降级并说明用了哪一级：

1. isolated content world（看得到 DOM，看不到页面变量）；
2. page world（传 `pageWorld: true`，看得到页面变量，受页面策略约束）；
3. DevTools 协议（`chrome.debugger` → `Runtime.evaluate`），无视页面策略，多数站点真正能应答的是这一级。

第 3 级是开发者工具调用，所以有门：只有用户在弹窗或侧边面板开了 **Allow developer tools** 才不问直接跑；否则 pi 在面板收到审批请求（120 秒超时后调用以 `denied-by-user` 失败）。你自己表达式里的语法错误到不了第 3 级——那是 `action-failed: browser_eval could not run the expression: …`，不会请求审批。

调试器挂在 tab 上时 Chrome 自己的 DevTools 打不开这个 tab；调用一结束扩展立刻分离。

其余开发者工具工具（`browser_console_eval`、`browser_console_logs`、`browser_devtools_elements`、`browser_devtools_set_element_style`、`browser_devtools_set_element_attribute`、`browser_devtools_network`、`browser_devtools_list_requests`、`browser_devtools_get_request`、`browser_devtools_request_body`）要 pi 重启后才出现在工具列表里，因为工具是启动时注册的。

## 真实输入（为查 bot 的页面准备）

`browser_click`、`browser_type`、`browser_press`、`browser_scroll` 平时由 content script 派发合成事件，页面看得出来：合成事件带 `isTrusted: false`，一些站点过滤 bot 靠的正是这个。弹窗和侧边面板有 **Trusted input（真实输入）** 开关，四个工具各自还有按次调用的 `trusted` 参数覆盖开关（`trusted: true` 强制真实输入；开关开着时 `trusted: false` 也强制合成输入）：

- 开关开着（或 `trusted: true`）：输入走 DevTools 协议（`chrome.debugger` → `Input.*`），以 `isTrusted: true` 的真实事件落地——拒绝合成输入的 bot 检查过得去；
- 和每个调试器调用一样需要 **Allow developer tools** 授权：那个开关关着时 pi 得在面板问一次；
- 调试器挂着时 Chrome 会在标签页顶上显示“started debugging this browser”横幅；会话保持挂着以便后续真实输入和开发者工具，两个开关都关掉才会分离；
- 一切默认关：不开开关、不传 `trusted`，扩展完全安静——不挂调试器、没有横幅。

## 持续记录一个标签页的网络（抓包开关）

Chrome 只把 `Network.*` 事件发给要了这些事件的调试器，所以请求只有录下来才可回放。侧边面板有 **持续记录这个标签页的网络 / keep capturing this tab** 复选框，旁边带标签页选择器：

- 不选标签页时，挂你眼前窗口里的当前标签页；
- 从下拉框选一个，就挂那个标签页，哪怕在后台——pi 从不为了开抓包把标签页调到前台；
- `browser_watch_network {on: true}` / `{on: true, tab: N}` / `{on: false}` 是 pi 侧的同一个开关。**Allow developer tools** 关着时 pi 得问一次。

开关只管**提前**记录。关着时 pi 也能按需挂上：每个开发者工具调用自己挂调试器、完事就放，pi 也可以在任何可调试 tab 上开抓包并再调一次 `browser_watch_network` 换目标——换的时候旧 tab 分离，不会背后挂着不放。记录按 tab 计，pi 明确要求时可以同时录多个。

代价：抓包开着时调试器保持挂载，Chrome 自己的 DevTools 打不开这个 tab；关开关会作废你一直引用的请求索引。重载或点链接抓包保持（扩展在导航后、service worker 重启后重新挂上——开关存在 `chrome.storage.local` 正是为了 worker 重启不会悄悄停录），但每次导航后索引从零重新计。关掉被录的标签页就停录。

## 与人共用一个浏览器

允许你继续用同一个 Chrome，扩展尽量不挡道——挡了也明说：

- pi 在它收养或打开的标签页里干活，一次只跟随一个标签页；能不动当前前台就不动（`browser_open_tab {active: false}`、`browser_follow_tab {activate: false}`）。
- `browser_screenshot` 优先走调试器的 `Page.captureScreenshot`，后台拍不碰窗口。没有调试器会话时才把标签页调到前台，拍完把原前台调回去并附 `(tab X came to the front to be captured, then tab Y was put back)`。
- 调前台与你撞车——快门开时标签页已不活跃——就放弃并报 `action-failed: the capture was skipped: the user is using that window right now…`，不抢你的焦点。
- 扩展监听 `tabs.onActivated` 和 `windows.onFocusChanged`。你最近 90 秒内碰过那个窗口时，`browser_snapshot` 和页面操作的输出会附注，比如 `(note: the user switched to this tab 12s ago, so treat this snapshot as something they are looking at)`。这就是告诉 pi 重新核对页面状态、别当它一动不动。
- pi 没开的标签页永远不会被 `browser_close_tab`/`close-tabs` 关。别的 pi 开的标签页任何 pi 都可以关——那是 pi 的标签页，不是你的——你开的不行。看门狗保着 broker 链路，不碰你的窗口。

## 侧边面板

除了开关，面板还有 **Raw tool call** 框：工具下拉列出开这个浏览器的 pi 注册的工具（每个 pi 在调用的 `caps.tools` 里宣告，首个 pi 调用前有内置兜底），分 *页面与标签页* 和 *开发者工具（需要授权）* 两组，参数框显示所选工具的示例 payload。发出去的东西走与 pi 调用完全相同的代码路径——同样的超时、同样的元素编号规则——但应答给它自己的调用方（GLOSSARY 里的 `panel`），所以它用扩展默认的快照预算和自己的元素编号，不消耗任何 pi 的。调试时想看原始工具结果，这是最快的办法。

标签页表和抓包下拉来自扩展自己（`chrome.tabs.query`），不是来自 pi，所以 pi 从没碰过的页面标签页也全列出；`chrome://` 之类被排除，因为它们不能调试。

## 测试

在本目录跑（`node scripts/<名称>.mjs`），只需 Node >= 20。`npm run check` 语法检查所有源文件，`npm test` 跑整套。

| 脚本 | 证明什么 | 最近一次 |
| --- | --- | --- |
| `extension-unit.mjs` | 假 `chrome.*` 下的真 `background.js`：frame 重定基、标签页归属、截图 payload、eval 梯子与授权提示、审批码、持续抓包开关（挂哪个 tab、扛住 worker 重启、关 tab 即停）、面板 tab 列表、共享浏览器提示、Chrome 157 校验下的 `chrome.offscreen` 调用，以及**每个弹窗应答都带页面依赖的 `ok` 键** | 95 检查, 0 失败 |
| `protocol-unit.mjs` | 双向帧契约：broker、session link、扩展能发的每个 `t` 都被对端解析器接受（这就是藏过 broker 收养 bug 的地方）、畸形应答的形状、`package.json`/`src/version.ts`/`chrome-extension/manifest.json` 三者版本一致 | 29 检查, 0 失败 |
| `safe-ui-unit.mjs` | 读取已退役 pi 上下文的 `ctx.ui` 会抛错，所以 getter 必须在守卫内调用 | 10 检查, 0 失败 |
| `devtools-unit.mjs` | 真 `devtools.js` 对假 CDP 对端：元素/CSS 检查与修改、计算样式、控制台读/重放、网络抓包、iframe 执行上下文、`chrome://` 守卫 | 84 检查, 0 失败 |
| `transport-unit.mjs` | 真 pi 侧链路 + 真 `offscreen.js` + 真 `background.js` 过**真 broker**：caps 到达 worker、iframe 按 frameId 路由、错误码、超时、broker 在 pi 底下重启时 pi 的反应 | 24 检查, 0 失败 |
| `shared-browser-unit.mjs` | 一个扩展、一个 broker、**两个 pi** 同时：一个被跟随标签页且后跟随赢、一组 pi 标签页、任何 pi 关别的 pi 的 tab、人类 tab 被拒、一次 `release_tabs` 清掉所有 pi 的 tab、每 pi 快照预算与 delta 基线、一个 pi 离开不改变浏览器、新来者看到浏览器现状、没 broker 的 pi **不**绑端口并提示怎么启动 | 24 检查, 0 失败 |
| `broker-unit.mjs` | 一次性端口上的**真 broker** + 假扩展 + 假 pi：`role:'broker'` 健康、注册/拒绝、带调用方 key 中继并以其应答、两个 pi 在一个 tab 上串行、第二个 pi 只见已链上的浏览器且不继承东西、名册跟随 pi 离开而浏览器保持链上、`broker.json`（含不泄露 token） | 24 检查, 0 失败 |
| `content-unit.mjs` | 真 headless Chrome 页面里（导航、表单、`<details>`、contenteditable、2400px 长页、同源 iframe）跑真 `content.js`，CDP 驱动 | 49 检查, 0 失败 |
| `bridge-smoke.mjs` | 假扩展 + 真 pi 侧链路对**真 broker**：往返、调用方 key 与 caps 随帧走、带可用错误码的超时、未知工具、扩展离开又回来时 pi 注意到什么 | `smoke ok` |

品牌版 Chrome 157（和 Edge 157）忽略 `--load-extension`，所以自动化浏览器测试要用认这个参数的 Chromium 构建——Playwright 的可以：`PI_E2E_BROWSER=<…>/chrome-win64/chrome.exe node scripts/e2e-chrome.mjs`。手动加载扩展后 `/piba` → `connected` 仍是那个真正重要的检查。

从脚本驱动真实浏览器的两件事，都是踩坑学来的：`chrome.runtime.sendMessage` 不会投递给发送方自己的上下文，所以从 CDP 操作弹窗要把 `chrome-extension://<id>/popup.html` 当标签页打开、从那里发消息；`--headless=new` 下对 unpacked 扩展调 `chrome.runtime.reload()` 会把它永久卸载，改完扩展代码要用全新 `--user-data-dir` 重启（正常浏览器里 `chrome://extensions` 的 Reload 按钮没事）。

## 故障排查

- `not-connected: … Load it in Chrome/Edge …` → 浏览器侧没装、浏览器没跑，或 Control 开关没开。
- pi 报 `no broker listening on 127.0.0.1:47870: …` → 中转层没跑。启动它（`npm run broker`，或装了服务就 `net start piba-broker`），别的什么都不用重启：pi 每 2 秒重拨、扩展每 20 秒重探测，链路自己回来。没有别的模式可降级。
- pi 在跑但扩展一直 not connected → 看 `chrome://extensions` 上 service worker 的控制台。Chrome 157 上 offscreen 文档是常见原因：`createDocument` 现在拒绝旧的 `WEB_SOCKET` reason、要求 `justification`，于是持有 socket 的文档根本没创建出来。扩展会试 `DOM_SCRAPING` / `DOM_PARSER` / `WORKERS` 并附 justification，日志记录哪个成功。
- 每个开发者工具调用都失败 "chrome.debugger is unavailable" → 装的副本早于 `manifest.json` 里的 `debugger` 和 `notifications` 权限；重载 unpacked 扩展。
- 扩展角标停在 `off`，日志说 `no pi broker answering on 47860-47867` → broker 宕了，或它跑在别的数据目录下导致 token 对不上（`~/.pi/agent/pi-browser-assistant/`）。启动 broker 并点 Reconnect。
- 面板数的 pi 比实际多，或换会话后某行还留着旧名字 → 两个 pi 共享一个会话 key。key 是 pi 的会话 id（`src/index.ts`），resume 旧会话的 pi 可能拿着另一个活进程还在用的 id。现在同一 key 最新的注册赢：旧链路被关、条目改名（`src/broker.ts` `registerSession`），所以切换或改名立刻显示。重启显示旧行的那侧（`/piba restart`）；`/piba status` 显示 broker 持有什么。两个**不同**会话在各自 key 下共享一条浏览器链路，永不合并成一行。
- 工具栏角标是 `on`、pi 的浏览器工具也好使，但面板或弹窗说 `the extension worker did not answer` → 链路没毛病，是状态应答的**形状**错了。两个页面只接受带 `ok: true` 的应答（`popup.js`、`panel.js`），一个全填充的状态应答就这么被扔掉了。这种问题 A/B 式调试没用：查那个键，`extension-unit.mjs` 现在扫了 `handlePopup` 里每个 `respond(`。
- `chrome://extensions` 上的版本与 `package.json` 不一致 → 不是没重载，是两个文件没同步过（曾经漂移了整整两个 minor 版本，让"我重载成功了吗"没法回答）。`protocol-unit.mjs` 现在在三者不一致时失败，所以三个一起改。
- 扩展没角标 / 一直重连 → 看 `chrome://extensions` service worker 控制台；传输层在 offscreen 文档里，那里也要看。
- 本扩展和更老的 `dsh-browser` 扩展可以同时装：端口不同（`47860`-`47867` 是 broker 持有的扩展链路 vs `43189+`）、token 不同。
- 使用这些工具的配套技能：`/skill:learning-mode`（浏览并记录的例程，记忆在 `~/.pi/agent/learning-mode/`）和 `/skill:aliyun-taskcenter-deploy`（阿里云 TaskCenter 的运维 runbook）。
