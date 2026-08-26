# fatiao-browser — 内置浏览器控制 / Browser Control

Built-in browser, 9 tools: **open / read / screenshot / status / back / forward /
refresh / click / type** — the full surface for the agent to browse and operate
web pages. These are bridged into the agent only while this plugin's `browser`
capability is enabled.

## 风险告知 / Risk notice

- **全族免批（Stage-1）**：包括**写类操作**——click（点击）、type（输入）等，在
  启用时**无需用户批准**即可执行。**用户安装即接受**，启用即意味着授权 agent 直接
  操作网页（导航、点击、输入、截图、刷新等）。
- **禁用即全部关闭**：禁用该 capability 后，整个浏览器工具族 fail-closed 拒绝；
  systemPrompt 工具清单不列出相关工具，agent 不可调。不存在部分启用。

## 开关语义 / Enable/disable semantics

- 启用（capability `browser` ON）→ 9 工具全家族进入 Stage-1 免批列表。
- 禁用 → 全家族 fail-closed 拒绝；agent 无法调用任何内置浏览器工具。

## 等价包重亮 / Re-enabling

若已存在功能等价的内置包（如 future 浏览器自动化套件），重亮本包会同时放行其全部
导航、点击、输入与截图操作。迁移或叠加启用前，请重新确认风险告知。
