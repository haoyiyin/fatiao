# fatiao-clipboard — 剪贴板 / Clipboard

Read and write system clipboard **text**: the agent can read the current clipboard
content directly or write new text into it. These are bridged into the agent only
while this plugin's `clipboard` capability is enabled.

## 用途 / Purpose

- **读取（read）**：获取系统剪贴板当前文本内容，供 agent 分析、整理或迁移。
- **写入（write）**：将文本直接写入系统剪贴板，便于用户后续粘贴。

## 风险告知 / Risk notice

- **读写均免批（Stage-1）**：读取与写入剪贴板在启用时**无需用户批准**即可执行。
  启用即意味着授权这些操作。
- **禁用即关闭**：禁用该 capability 后，读取与写入全部 fail-closed 拒绝。

## 开关语义 / Enable/disable semantics

- 启用（capability `clipboard` ON）→ 剪贴板读写进入 Stage-1 免批列表。
- 禁用 → 读写全部 fail-closed 拒绝；systemPrompt 工具清单不列出相关工具，agent 不可调。

## 等价包重亮 / Re-enabling

若已存在功能等价的内置包，重亮本包会同时放行其全部剪贴板读写操作。迁移或叠加
启用前，请重新确认风险告知。
