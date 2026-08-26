# fatiao-windows — Windows操作 / Windows Ops

Desktop automation tools: **mouse.\* / key.\* / vision.\* / window.\*** and
**sound alerts** (`system.beep` / `system.playSound`, via winmm) — the koffi
native family. These are bridged into the agent only while this plugin's
`windowsOps` capability is enabled.

## 风险告知 / Risk notice

- **免批执行（Stage-1）**：键鼠注入（mouse.\* / key.\*）、窗口写操作
  （window.set\* / bind / clickClient）与截屏读取（vision.\*）在启用时**无需用户
  批准**即可执行。启用即意味着授权这些操作。
- **process.kill 永拒**：该工具被硬性加入 deny 名单，任何情况下都不会桥接给 agent。
- **读取类同样免批**：vision.capture（截屏）、key.getState、window.getState 等
  读取在启用时也直接放行——它们可观察用户当前屏幕与输入状态。
- **提示音随包开关**：`system.beep` / `system.playSound` 与键鼠/窗口/视觉同一门控，启用随包放行、禁用随包关闭。
- 语义为**启用即放开，禁用即全关**：不存在部分启用。

## 开关语义 / Enable/disable semantics

- 启用（capability `windowsOps` ON）→ koffi 全家族进入 Stage-1 免批列表。
- 禁用 → 全家族 fail-closed 拒绝；systemPrompt 工具清单不列出相关工具，agent 不可调。

## 等价包重亮 / Re-enabling

若已存在功能等价的内置包（如 future 桌面自动化套件），重亮本包会同时放行其全部
键鼠/窗口/视觉操作。迁移或叠加启用前，请重新确认风险告知。
