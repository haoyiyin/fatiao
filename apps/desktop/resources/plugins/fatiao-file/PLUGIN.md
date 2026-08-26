# fatiao-file — 文件搜索 / File Search

Search inside the Fatiao **data directory** quickly by filename or content: `file.search`
matches file names and `file.grep` searches file contents, both backed by the native
`fff` index. These are bridged into the agent only while this plugin's `file`
capability is enabled.

## 用途 / Purpose

- **按名搜索（file.search）**：在 dataRoot 域内按文件名快速定位文件。
- **内容搜索（file.grep）**：在 dataRoot 域内按文件内容检索匹配文件。

搜索范围限定在 **dataRoot 域内**，不越界访问 dataRoot 之外的位置。

## 风险告知 / Risk notice

- **搜索免批（Stage-1）**：`file.search` / `file.grep` 在启用时**无需用户批准**即可执行。
- **范围限定 dataRoot**：搜索只覆盖 dataRoot 域，避免越界。
- **禁用即关闭**：禁用该 capability 后，`file.*` 全部 fail-closed 拒绝。

## 开关语义 / Enable/disable semantics

- 启用（capability `file` ON）→ `file.search` / `file.grep` 进入 Stage-1 免批列表。
- 禁用 → `file.*` 全部 fail-closed 拒绝；systemPrompt 工具清单不列出相关工具，agent 不可调。

## 等价包重亮 / Re-enabling

若已存在功能等价的内置包，重亮本包会同时放行其全部 `file.*` 搜索操作。迁移或叠加
启用前，请重新确认风险告知。
