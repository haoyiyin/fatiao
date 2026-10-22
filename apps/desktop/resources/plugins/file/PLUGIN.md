# file — 文件搜索 / File Search

Search inside the Fatiao **data directory** quickly by filename or content: `file.search`
matches file names and `file.grep` searches file contents, both backed by the native
`fff` index. These are bridged into the agent only while this plugin's `file`
capability is enabled.

## 用途 / Purpose

- **按名搜索（file.search）**：在 dataRoot 域内按文件名快速定位文件。
- **内容搜索（file.grep）**：在 dataRoot 域内按文件内容检索匹配文件。

搜索范围限定在 **dataRoot 域内**，不越界访问 dataRoot 之外的位置。

## 语言 / Language

运行时返回文案跟随界面语言：后端读 `<dataRoot>/ui-locale`，其次 `FATIAO_UI_LOCALE`，默认 `zh`；
四个失败/提示串（`pathMissing` / `nativeLoadFailed` / `indexInitFailed` / `searchFailed`）来自本包
`locales.json` 的 `zh` / `en` 两份表。工具描述本身是「中文 / English」单串双语（宿主没有按语言分发的
描述表，家族包统一如此）。
Runtime copy follows the UI locale: the backend reads `<dataRoot>/ui-locale`, then
`FATIAO_UI_LOCALE`, defaulting to `zh`; the four failure strings come from this pack's
`locales.json` (`zh` / `en`). Tool descriptions are bilingual in one string.

<!-- ponytail: 本包 tools.json 的描述是给宿主「声明/列表」面看的；file 族的模型可见描述副本仍在
     apps/desktop/src/main/tools/fileSearch.ts（familyTools 只覆盖 fn，不覆盖 description）。
     改描述时必须两处一起改，升级路径 = 让 familyTools 也用 spec.description 覆盖 host ToolDef。 -->

## 风险告知 / Risk notice

- **搜索启用即生效**：`file.search` / `file.grep` 在启用时即生效。
- **范围限定 dataRoot**：搜索只覆盖 dataRoot 域，避免越界。
- **禁用即关闭**：禁用该 capability 后，`file.*` 全部 fail-closed 拒绝。

## 开关语义 / Enable/disable semantics

- 启用（capability `file` ON）→ `file.search` / `file.grep` 工具可用。
- 禁用 → `file.*` 全部 fail-closed 拒绝；相关工具不再桥接进 agent 的 tools 列表（模型不可见、不可调）。

## 等价包重亮 / Re-enabling

若已存在功能等价的内置包，重亮本包会同时放行其全部 `file.*` 搜索操作。迁移或叠加
启用前，请重新确认风险告知。
