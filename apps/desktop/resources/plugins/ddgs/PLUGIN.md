# 多引擎搜索 (ddgs)

聚合搜索：DuckDuckGo / Google / Bing / Brave / Yandex / Yahoo / Mojeek / Startpage / Wikipedia，
外加网页正文抓取（URL → Markdown）。

## 工具

| 工具 | 用途 |
|---|---|
| `plugin.ddgs.search` | 多引擎搜索，返回 `{title,url,snippet}` 列表；`backend=auto` 时自动挑一个能答的引擎 |
| `plugin.ddgs.extract` | 单页正文 → markdown / 纯文本 / 原始 HTML（无浏览器） |
| `plugin.ddgs.status` | 运行环境状态；`action=install` 启动首次安装，`action=check` 验证进程能答 |

## 运行环境

插件**不依赖系统 Python**：首次使用会把 python-build-standalone（3.12，约 40MB 压缩）下载到
`<数据目录>/pyruntime/`，再建自己的 venv（`<数据目录>/ddgs/venv`）并安装 `ddgs`（约 60MB 总计）。
删除插件不会删除这些目录（想彻底清理可手动删 `<数据目录>/ddgs`；`pyruntime` 由所有此类插件共享）。

安装状态经 `agent/plugins-cache/ddgs/status.json` 暴露给配置页；配置页的按钮写
`control.json`，由插件后台轮询执行（插件 UI 没有专属 IPC 通道，这是零宿主改动的通用做法）。

## 内部执行传输（MCP）

搜索/正文抓取**不在** Node 主进程里执行：`worker.py` 是一个私有的 **stdio MCP 服务器**
（JSON-RPC 2.0，换行分帧；`initialize` → `notifications/initialized` → `tools/list` →
`tools/call`），由 `mcpClient.mjs` 用插件自己的 venv 解释器拉起。服务器只暴露两个内部工具：
`search` / `extract`；公开的三个宿主工具（`plugin.ddgs.*`）仍由 `backend.js` 注册，名字、
参数、返回结构和配置页**完全不变**。失败路径语义也保持不变：上游报错 → MCP `isError` → 工具
抛错；单次调用超时/取消会杀掉子进程，下一次调用自动重启。

- 子进程环境是白名单（不继承 `process.env`），provider key 等秘密不会进入会联网的子进程。
- 协议版本 `2025-11-25`；`plugin.ddgs.status action=check` 会做一次真实 MCP `ping`。
- 离线自检：`node --import tsx apps/desktop/resources/plugins/ddgs/mcp.selfcheck.mjs`
  （用 `tests/fixture_ddgs.py` 替换上游 `ddgs` 包，真实子进程 + 真实管道，无网络）。

## 注意

- 引擎是**抓取实现**，个别引擎可能被限流或要求验证：`backend=auto` 会退到其它引擎，
  返回里带 `note` 说明；也可以用配置把默认引擎固定成更稳的那个。
- 搜索走本机网络（与内置 `web.fetch`/`web.search` 同一出口），不使用代理配置。

## 镜像 / 离线

- 运行时可换源：`FATIAO_PYTHON_SRC=<目录或 URL 前缀>`（python-build-standalone 资产位置）
- pip 走标准环境变量：`PIP_INDEX_URL` / `PIP_EXTRA_INDEX_URL`（只影响本插件的 venv 安装）
