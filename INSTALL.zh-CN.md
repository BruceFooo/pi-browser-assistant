# pi Browser Assistant 安装使用教程

中文 | [English](INSTALL.md)

本文是手把手的完整教程。项目本身的架构说明、设计决策和故障排查见 [README.md](README.md)。

## 这是什么

pi Browser Assistant（piba）让你的 pi 编码代理（以及任何本机 agent）**控制你真实的、已登录的 Chrome/Edge 浏览器**——而不是一个隔离的无头浏览器。它分三层：

```
pi 会话（可同时 N 个）                        你的浏览器
  browser_* 工具
        │  ws 127.0.0.1:47870 /piba/session（每个 pi 进程一条）
        ▼
  piba-broker（中转层，常驻后台）
        │  ws 127.0.0.1:47860..47867 /piba/bridge（全机唯一一条）
        ▼
  Chrome 扩展 "pi Browser Assistant"
    └─ background.js（浏览器状态） → content.js（页面操作）
                                    devtools.js（网络/控制台/检查元素）
```

- **中转层是硬依赖**：没有 piba-broker，pi 就没有浏览器可用（没有降级模式）。
- **浏览器状态是全局的**：一份"被跟随标签页"+ 一份"pi 打开的标签页集合"，属于浏览器而非某个会话；多个 pi 共享浏览器时，对同一标签页的操作会被串行化。

## 前置条件

| 项 | 要求 |
|---|---|
| 操作系统 | Windows（broker 服务用 WinSW；手动 `npm run broker` 的话任何能跑 Node 的系统都行） |
| Node.js | ≥ 20（broker 和测试用 `--experimental-strip-types` 直接跑 TS，无需构建、无需 npm install） |
| 浏览器 | Chrome / Edge ≥ 116（Manifest V3） |
| agent | [pi coding agent](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)（本教程以 pi 为例） |

## 第一步：放置 pi 侧代码

pi 会自动加载 `~/.pi/agent/extensions/` 下的每个扩展目录，**不需要 npm install、不需要构建**。把本仓库放到：

```
C:\Users\<你的用户名>\.pi\agent\extensions\pi-browser-assistant\
```

验证：启动 pi，运行 `/piba`，应看到 broker 链路信息（此时可能提示 `no extension linked yet`，正常，浏览器侧还没装）。

如果 pi 还没装：

```
npm install -g @earendil-works/pi-coding-agent
```

## 第二步：启动 piba-broker（三选一）

### 方式 A：临时运行（最快体验）

在本目录开一个终端：

```
npm run broker
```

看到监听 47860-47870 的日志即可。窗口关掉 broker 就停了，适合先体验。

### 方式 B：注册为 Windows 服务（推荐，开机自启）

1. **取 WinSW 二进制**：从 [WinSW releases](https://github.com/winsw/winsw/releases) 下载 `WinSW-x64.exe`（约 18MB），改名为 `piba-broker.exe`，放进 `service\` 目录。二进制不进 git，需要自己下载。

2. **生成服务配置**：复制模板 `service\piba-broker.example.xml` 为 `service\piba-broker.xml`，按文件内注释把 `<改成…>` / `<项目目录>` / `<用户主目录>` / `<你的 node.exe 绝对路径>` 换成真实值。注意：
   - `PIWA_DATA_DIR` 必须指向 `~/.pi/agent/pi-browser-assistant`（token 和 broker.json 都在这里，三方对不上就连不上）；
   - 服务账户是 LocalSystem，拿不到 `USERPROFILE`，所以那一组 `env` 一个都不能少。

3. **安装并启动**（管理员 PowerShell/CMD，在本目录）：

   ```
   service\piba-broker.exe install
   net start piba-broker
   ```

4. 验证：`sc query piba-broker` 应为 `RUNNING`；浏览器访问 `http://127.0.0.1:47870/piba/health` 应返回 JSON。

卸载：`net stop piba-broker && service\piba-broker.exe uninstall`。

### 方式 C：先不启动

不启动 broker 时 pi 的浏览器工具会明确报错并提示怎么启动；以后跑起来 pi 和扩展都会自动重连，无需重启任何东西。

## 第三步：安装 Chrome 扩展

1. 打开 `chrome://extensions/`（Edge 是 `edge://extensions/`）。
2. 右上角打开 **开发者模式**。
3. 点 **加载已解压的扩展程序**，选择本仓库的 `chrome-extension/` 子目录。
4. 建议把扩展图标固定到工具栏。

扩展会自动探测 47860-47867 端口找到 broker（约每 20 秒重试一次），无需任何配置。

## 第四步：打开 Control 并验证

1. 打开任意网页，点扩展图标，把 **Control** 开关打开。
2. 回到 pi，运行 `/piba`，应显示 `connected`。
3. 试一下：让 pi 调用 `browser_snapshot`，它能读到你当前页面的结构，就是通了。

可选：在扩展弹窗或侧边面板打开 **Allow developer tools**，允许 pi 使用检查元素、网络抓包、控制台执行等高级工具（不开的话每次调用会在面板弹审批批，120 秒不批就拒绝）。

> 升级扩展代码后，记得在 `chrome://extensions` 页面点扩展卡片上的 **重新加载（↻）**——已加载的副本会一直跑旧代码。

## 日常使用

### 常用工具速查

在 pi 里直接说"打开某网站看看"即可，pi 会用这些工具：

| 场景 | 工具 |
|---|---|
| 看页面内容 | `browser_snapshot`（结构+可点元素编号）、`browser_get_text`（纯文本）、`browser_screenshot`（截图） |
| 点/输入/按键 | `browser_click`、`browser_type`、`browser_press`、`browser_scroll` |
| 标签页 | `browser_navigate`、`browser_open_tab`、`browser_list_tabs`、`browser_close_tab` |
| 页面内执行 JS | `browser_eval`（三级降梯：隔离环境 → 页面环境 → CDP） |
| 网络抓包 | `browser_watch_network {on:true}` 持续记录，`browser_devtools_list_requests` / `browser_devtools_get_request` / `browser_devtools_request_body` 查看 |
| 检查/改元素 | `browser_devtools_elements`、`browser_devtools_set_element_style`、`browser_devtools_set_element_attribute` |

### 元素编号规则（重要）

`browser_snapshot` 输出里 `[3] button "Bump counter"` 的 **3** 是句柄不是 CSS 选择器：

- 页面结构不变就一直有效；页面重排后旧编号会报错并提示重新 snapshot；
- iframe 有独立号段：顶层 `1..999`，frame 1 是 `1001..`，frame 2 是 `2001..`；
- `browser_snapshot {delta:true}` 只返回变化的部分，省 token。

### 多会话共存

多个 pi 会话可以同时用同一个浏览器（各有各的会话 key），但：

- 同一时间只有一个"被跟随标签页"，后 follow 的赢；
- 两个 pi 跟同一个标签页会互相干扰输入，侧边面板和 `/piba status` 能看到谁在开车。

### 与人共用浏览器

设计上就允许你继续用同一个 Chrome：pi 默认后台开标签页、不抢焦点；你 90 秒内动过窗口时，pi 的工具输出会带提醒；pi 永远不会关**你**打开的标签页。

## 运行测试（可选）

本目录下（只需 Node ≥ 20，无需安装依赖）：

```
npm test
```

9 个测试脚本、300+ 检查项：真实 broker + 假扩展的双 pi 并发、headless Chrome 页面侧、协议双向兼容、版本三文件同步校验等。逐个跑：`node scripts/<name>.mjs`。

## 常见问题

| 症状 | 原因/解法 |
|---|---|
| `not-connected: … Load it in Chrome/Edge` | 扩展没装 / 浏览器没开 / Control 开关没开 |
| `no broker listening on 127.0.0.1:47870` | broker 没跑。`net start piba-broker` 或 `npm run broker`；起来后 pi 和扩展自动重连 |
| 扩展一直 not connected | 看 `chrome://extensions` 里 service worker 的控制台日志；Chrome 157 的 offscreen `justification` 问题 README 里有说明 |
| 开发者工具全失败 "chrome.debugger is unavailable" | 安装的副本太旧，缺 `debugger`/`notifications` 权限，重新加载扩展 |
| 面板显示的 pi 数量不对 | 两个 pi 共享了会话 key；`/piba status` 看 broker 名册，重启显示旧名字的那侧 |

更多细节见 [README.md](README.md) 的 Troubleshooting 一节。
