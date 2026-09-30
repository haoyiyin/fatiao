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

- 漏了会怎样：`apps/desktop/scripts/verify-bundled-payloads.mjs`（已接进全部 `package*` 脚本）**拒绝打包**；
  包内 `backend.selfcheck.mjs` 也会红，并打印上面这条命令。
- 运行时解析顺序：**`CLOUDFLARED_PATH` → 本平台内置 → PATH 上的 `cloudflared`**；都没有就报错并给安装指引。
- 升级内置版本：重跑同一个 fetch 脚本（抓 Cloudflare latest release，mac 两个平台从 `.tgz` 解出）。

## 自检

```bash
node apps/desktop/resources/plugins/cf-publish/backend.selfcheck.mjs
node apps/desktop/scripts/pluginPacks.selfcheck.mjs   # 仓库根目录跑
```
