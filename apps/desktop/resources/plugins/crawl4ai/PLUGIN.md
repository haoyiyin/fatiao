# 网页爬虫 (crawl4ai)

用真实 Chromium 渲染页面并转 Markdown：单页抓取（可选截图）与站内 BFS 深爬（逐页写文件 + `index.md`）。
默认**复用系统已装的 Chrome（macOS）/ Edge（Windows）**，没有才需要下载 playwright 自带的 Chromium（约 150MB，配置页一键）。

## 工具

| 工具 | 用途 |
|---|---|
| `plugin.crawl4ai.fetch` | 单页 → Markdown（JS 渲染 / 反爬站点），可选 `screenshot=true` 存 PNG |
| `plugin.crawl4ai.crawl` | 从起始 URL BFS 深爬，最多 `max-pages` 页，每页一个 `.md` + `index.md` |
| `plugin.crawl4ai.status` | 运行环境状态；`install` / `install-browsers` / `check` / `restart` / `stop` |

## 产出文件与发卡

深爬结果写在 `out-dir` 下：

```
<out-dir>/<host>/<path>.md
<out-dir>/index.md
```

**要把结果发到聊天里，必须传 `out-dir` = 会话工作目录**（agent 先 `bash pwd` 拿到），
再 `artifact.import` 那份 `index.md` 或单页 md。不传时写到应用数据目录，`artifact.import` 的
会话 jail 到不了那里。

## 运行环境

首次使用下载 python-build-standalone（约 40MB）+ `crawl4ai`（约 600MB）到
`<数据目录>/crawl4ai/venv`；crawl4ai 自己的缓存/日志被 `FATIAO_CRAWL4AI_DIR` 钉在
`<数据目录>/crawl4ai/`，不写用户主目录。

## 超时与分页

沙箱模式下单个工具调用 **120 秒**上限，因此：

- `crawl` 默认 90 秒预算，到点返回**已完成的部分**（`truncated: true`），不是失败；
- 想爬更多：调大 `max-pages`／`time-budget`（≤105）分几次调用，或用 `max-depth=0` 只要首页。
- `max-pages` = **产出页数**（上游 BFS 的 off-by-one 与 `.zip/.pdf/图片/CSS/JS` 之类非页面 URL 都已在插件侧修正/过滤，实测 `max-pages=3` → 正好 3 个不同页面）。
- 同一页的 `https://host` 与 `https://host/` 会按规范化 URL 去重（`duplicates_skipped` 计数），不再写 `index_2.md` 占名额。

## 镜像 / 离线

- 运行时可换源：`FATIAO_PYTHON_SRC=<目录或 URL 前缀>`（python-build-standalone 资产位置）
- pip 走标准环境变量：`PIP_INDEX_URL` / `PIP_EXTRA_INDEX_URL`（只影响本插件的 venv 安装）
