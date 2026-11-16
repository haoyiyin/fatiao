# Cloudflare 发布（cf-publish）

把你给的地址（本机端口、`IP:端口` 或完整 http(s) 地址）发到公网，拿到一个 `https://随机词.trycloudflare.com` 临时地址；**可以同时发布多个地址**（最多 5 个），每个各有一条隧道、各有自己的链接。

- **不需要 Cloudflare 账号**，不需要 API token，不涉及任何凭证。
- 走的是 Cloudflare Quick Tunnel（`cloudflared tunnel --url ...`），随包内置各平台 `cloudflared` 二进制。

## 用法

- 插件配置页（设置 → 插件 → Cloudflare 发布）：**手填要发布的地址**（如 `3000` 或 `192.168.1.5:8080`）→ 「发布」→ 复制链接给别人。不扫描本机端口。
- 对话里：`把 3000 端口发布出去` / `发布好了吗` / `停止发布`。

工具：`publish-service`（`target` 必须是用户说出来的地址）、`stop-publish`（可带 `target` 只停一个，留空停全部）、`publish-status`（列出全部）。

## 边界（必须让用户知道）

- 地址是临时且随机的：进程停掉立即失效（`530`），重启换新地址。
- 最多同时发布 5 个地址，各自一条隧道、各自一个链接。
- 并发硬上限约 200 个 in-flight 请求，超了返回 `429`；不支持 SSE。
- 无 SLA，Cloudflare 明确说只用于测试/开发。

要固定地址 + 自有域名：得先在 Cloudflare 账号里建命名隧道（remotely-managed），
把 tunnel token 交给 cloudflared；那条路见 `cloudflare-deploy` 技能。

## 二进制（**不进 git —— 打包前必须准备**）

`bin/<platform>-<arch>/cloudflared`（darwin-arm64 / darwin-x64 / win32-x64 / linux-x64，共约 170MB）
**不在 git 里**：`.gitignore` 的 `**/bin/` 已覆盖，与 `officecli` / `decisions` 的载荷同一惯例，只存在于工作树。
打包时它随 `resources/plugins/**` 一起进安装包，所以本机打包不受影响；但**任何干净 clone 必须先补**：

```bash
node apps/desktop/resources/plugins/cf-publish/scripts/fetch-cloudflared.mjs
```

- 漏了会怎样：按 2026-10-02 的决定（见 `apps/desktop/scripts/verify-bundled-payloads.mjs` 里的注释），
  本包已不在 `REQUIRED` 里，载荷只存在于工作树、随 workshop item 分发。所以「完全没有 `bin/`」是合法工作树，
  `backend.selfcheck.mjs` 只打印上面那条命令；但「只装了一半」会红 —— 那是 fetch 中途失败，运行时会按平台随机坏。
- 运行时解析顺序：**`CLOUDFLARED_PATH` → 本平台内置 → PATH 上的 `cloudflared`**；都没有就报错并给安装指引。
  `CLOUDFLARED_PATH` 一旦设了就以它为准：指向的文件不存在（或不是普通文件）会立刻报错，
  **不会**偷偷回退到内置或 PATH 上的另一个 `cloudflared`——否则同一个工作树会因为 `bin/` 有没有 staged 而跑不同的二进制。
- 升级内置版本：重跑同一个 fetch 脚本（抓 Cloudflare latest release，mac 两个平台从 `.tgz` 解出）。

## 内部结构（MCP）

隧道的进程与状态**不在宿主进程里**：本包自带一个私有的 MCP stdio 服务端
（`mcp/server.mjs`，换行分隔的 JSON-RPC 2.0），由薄适配层 `backend.js` 作为子进程拉起。

```
宿主 pluginRuntime
  └─ backend.js            只做转发：服务名、工具名、_meta 上下文、dispose
       └─ mcp/client.mjs   stdio 客户端（initialize → initialized → tools/list → tools/call）
            └─ mcp/server.mjs   真正的 MCP 服务端
                 ├─ mcp/engine.mjs   隧道进程表、就绪判定、并发上限、回收
                 └─ mcp/targets.mjs  目标解析、路径、配置、子进程 env 白名单
```

- 协议：`initialize` / `notifications/initialized` / `ping` / `tools/list` / `tools/call` /
  `notifications/cancelled` / `shutdown` + stdin EOF；未知方法是 `-32601`，坏 JSON 是 `-32700`，
  非法调用上下文是 `-32602`，工具失败是 `isError: true` 的结果而不是协议崩溃。
- 调用上下文走 MCP 自带的 `params._meta['fatiao/ctx']`（`sessionId` / `runId` / `seat` / `cwd`），
  **不是**伪造的工具参数，模型无法用它越权；形状校验失败即 `-32602`。
- 取消/超时会 abort 对应调用并杀掉它拉起的 `cloudflared`；stdin 关闭、插件停用、宿主退出
  都会回收全部子进程（`register()` 同时把 disposer 交给宿主，所以走宿主自己的
  dispose 路径也不会漏）。
- 子进程环境是白名单（`PATH` / `HOME` / `TMPDIR` / 代理 / `CLOUDFLARED_PATH` …），
  宿主进程里的 provider key **不会**传给服务端，也不会传给 `cloudflared`。
- 这不是账号管理型 Cloudflare MCP：它只做 Quick Tunnel，不需要 token，不做 DNS / 隧道 CRUD。

## 自检

```bash
node apps/desktop/resources/plugins/cf-publish/backend.selfcheck.mjs   # 适配层 + 状态机
node apps/desktop/resources/plugins/cf-publish/mcp.selfcheck.mjs       # MCP 协议与进程边界
node apps/desktop/scripts/pluginPacks.selfcheck.mjs                    # 仓库根目录跑
```

`mcp.selfcheck.mjs` 会真的 spawn `mcp/server.mjs` 并用真实管道通话：一部分用本文件里手写的裸
JSON-RPC 客户端（不 import `mcp/client.mjs`，避免"用被验证的代码验证它自己"），另一部分通过
`backend.js` 走完整适配链路，并检查 `cloudflared` 的父进程是服务端而不是加载 `backend.js` 的进程。
`cloudflared` 用替身脚本（打印 quick tunnel banner / 注册连接 / 直接失败），**不联网**、不需要真隧道。

除协议与生命周期外，它还固定了几条容易回归的契约：调用上下文的 `cwd` 只在目录真实存在时交给
`cloudflared`（会话目录被删也不能让发布失败，但 `status` 仍报告调用来源）、`register()` 返回的
宿主 disposer 同样回收子进程、以及服务端按绝对路径作为普通 node 脚本启动（`resources/plugins/**`
不进 `app.asar`，与 `knowledge` 包的 worker 同一形态）。
