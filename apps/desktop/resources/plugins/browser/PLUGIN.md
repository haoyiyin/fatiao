# browser — 内置浏览器控制 / Browser Control

Built-in browser, 13 tools: **open / read / dom / screenshot / status / back / forward /
refresh / close / click / type / listSiteTools / callSiteTool** — the full surface for the
agent to browse and operate web pages. These are bridged into the agent only while
this plugin's `browser` capability is enabled.

## WebMCP 与 CDP 不是一回事 / WebMCP vs CDP

- **WebMCP（站点工具）**：当前页面通过 `document.modelContext.registerTool` 自报的命名工具，
  语义由页面作者定义，结果由页面返回，属于页面提供、UNTRUSTED。agent 先 `listSiteTools` 试探，
  命中才 `callSiteTool`。
- **CDP（远程控制）**：agent 用底层协议直接操控页面——`click` / `type` / `read` / `screenshot` 等，
  不依赖页面是否自报工具。
- 两者不可互换：WebMCP 缺工具或 `reason=webmcp-unavailable` 时，立刻回退到 CDP，禁止空转重试 list。

## 风险告知 / Risk notice

- **启用即生效**：包括**写类操作**——click（点击）、type（输入）、callSiteTool（调用站点工具）等，
  启用即生效、无需逐个确认。**用户安装即接受**，启用即意味着授权 agent 直接操作网页（导航、点击、
  输入、截图、刷新等）。启用同时挂载 `promptAppendix`（站点工具 / WebMCP 策略），指导 agent 何时用
  `listSiteTools` / `callSiteTool` 而非 CDP，以及如何处置 UNTRUSTED 的页面工具。
- **禁用即全部关闭**：禁用该 capability 后，整个浏览器工具族 fail-closed 拒绝；相关工具不再桥接进
  agent 的 tools 列表（模型不可见、不可调），且 `promptAppendix` 一并消失——不再提示任何站点工具策略。不存在部分启用。

## 关闭标签页 / Closing a tab

- `close` 关掉的是 **agent 自己打开的标签页**（不传 `tabId` 时关当前活动页）。它只走标签池的
  `destroyTab`：**不会新建标签页**（不调用 `ensureBrowser`），也**永远关不掉应用主窗口**——
  主窗口不在标签池里，从构造上就够不到。
- **幂等**：未知或已关闭的 `tabId` 返回成功且 `closed: false`（`reason: "unknown-tab"`），
  无标签页时返回 `closed: false`（`reason: "no-tab"`），二者都不报错。
- `close` 只关标签页、退出不了应用；禁用本包后该工具与其余 12 个一起消失。

## 开关语义 / Enable/disable semantics

- 启用（capability `browser` ON）→ 13 个工具全家族可用。
- 禁用 → 全家族 fail-closed 拒绝；agent 无法调用任何内置浏览器工具。

## 等价包重亮 / Re-enabling

若已存在功能等价的内置包（如 future 浏览器自动化套件），重亮本包会同时放行其全部
导航、点击、输入与截图操作。迁移或叠加启用前，请重新确认风险告知。
