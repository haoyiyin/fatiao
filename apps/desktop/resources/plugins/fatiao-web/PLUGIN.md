# fatiao-web — 联网搜索 / Web Access

Web fetching and search: **web.fetch** (headless page capture) and **web.search**
(multi-engine free search). These are bridged into the agent only while this
plugin's `web` capability is enabled.

## 风险告知 / Risk notice

- **免批执行（Stage-1）**：HTTPS 网页抓取（web.fetch）与多引擎搜索
  （web.search）在启用时**无需用户批准**即可执行。启用即意味着授权这些操作。
- **子进程不覆盖**：关闭本插件后，agent 仍可通过 bash 起 `curl` 等子进程发起网络
  请求——网络锁不覆盖子进程。本插件是**受控抓取通道**，用于让 agent 以受审阅、可
  统计的方式访问网络，而非唯一的网络路径。
- 语义为**启用即放开，禁用即全关**：不存在部分启用。

## 开关语义 / Enable/disable semantics

- 启用（capability `web` ON）→ web.fetch / web.search 进入 Stage-1 免批列表。
- 禁用 → 全家族 fail-closed 拒绝；systemPrompt 工具清单不列出相关工具，agent 不可调
  （但子进程网络路径不受此门控约束）。

## 等价包重亮 / Re-enabling

若已存在功能等价的内置包（如 future 综合网络访问套件），重亮本包会同时放行其全部
抓取与搜索操作。迁移或叠加启用前，请重新确认风险告知。
