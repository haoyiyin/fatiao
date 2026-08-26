# fatiao-notify — 桌面通知 / Desktop Notify

Send system **desktop notifications**: the agent can pop up notification bubbles
or alerts to the user. Bridged into the agent only while this plugin's
`systemNotify` capability is enabled.

## 用途 / Purpose

- **通知（notify）**：向用户桌面弹出系统通知气泡，告知任务进展、完成或需要关注的事项。

## 风险告知 / Risk notice

- **发通知免批（Stage-1）**：发送桌面通知在启用时**无需用户批准**即可执行。
  启用即意味着授权该操作。
- **禁用即关闭**：禁用该 capability 后，通知发送 fail-closed 拒绝。

## 开关语义 / Enable/disable semantics

- 启用（capability `systemNotify` ON）→ 通知发送进入 Stage-1 免批列表。
- 禁用 → 通知发送 fail-closed 拒绝；systemPrompt 工具清单不列出相关工具，agent 不可调。

## 等价包重亮 / Re-enabling

若已存在功能等价的内置包，重亮本包会同时放行其全部通知发送操作。迁移或叠加启用前，
请重新确认风险告知。
