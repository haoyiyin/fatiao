# Windows Desktop Smoke Checklist

> **Do NOT claim smoke passed until every box is checked.**  
> P5 C# delete is **BLOCKED** until this checklist is all PASS (or risk-accept + tag `pre-csharp-delete`).

---

## ⚠️ RISK-ACCEPT

| Field | Value |
|-------|-------|
| **Date** | 2026-07-28 |
| **Operator** | waived P1.3 package + P3 smoke on Windows |
| **Gate** | Proceed to P5 C# delete with mandatory git tag `pre-csharp-delete` |
| **Residual risk** | koffi asar, no packaged installer verified on this host |

---

**Prerequisites:**

```powershell
pnpm package:desktop
# or
pnpm package:dir
```

AppData root (after first launch): `%AppData%\Fatiao`

---

## 1. Launch & Window

- [ ] **1.1** Double-click the packaged `.exe` → app launches, window title shows **发条**
- [ ] **1.2** While app is running, double-click `.exe` again → second instance is suppressed, existing window is **focused** (single-instance)

## 2. Tools Registration

- [ ] **2.1** `toolsList` includes `mouse.moveTo`
- [ ] **2.2** `toolsList` includes `vision.getColor`
- [ ] **2.3** `toolsList` includes `window.*` tools (e.g. `window.getActive`, `window.getList`, `window.focus`)

## 3. Tool Invocation

- [ ] **3.1** `toolsInvoke mouse.moveTo` with valid `x, y` → cursor moves to that position
- [ ] **3.2** `toolsInvoke vision.getColor` with valid `x, y` → returns `ok` + color value

## 4. Data Directory

- [ ] **4.1** `%AppData%\Fatiao` exists after first run
- [ ] **4.2** Contains `Generate/`, `Command/`, `素材库/` directories (created on first run if not pre-existing)

## 5. Process & Packaging

- [ ] **5.1** Process is **not** running elevated (Task Manager → Details → Elevated column = No)
- [ ] **5.2** No `fatiao-sidecar.exe` process visible (confirmed C# sidecar absent)
- [ ] **5.3** Package identity in `electron-builder` config: `productName` = **发条**
- [ ] **5.4** Package identity: `appId` = **com.fatiao.desktop**
- [ ] **5.5** Installer/launcher runs as **asInvoker** (no admin prompt on launch)

## 6. Mock Agent Smoke (Optional)

- [ ] **6.1** Connect a mock agent → agent can invoke tools and receive responses

## 7. Agent Sandbox (Phase 1+2)

- [ ] **7.1** 设置页可见「沙箱模式」开关；非 Windows 系统开关禁用，显示提示「当前系统不支持」
- [ ] **7.2** 默认关闭；关闭时 pi 行为与旧版一致（进程内 plan → execute）
- [ ] **7.3** Windows + 开沙箱 + `FATIAO_LLM_API_KEY` 有值：跑任务时 Task Manager 可见额外 Electron/node 子进程（`cli.js --mode rpc` / `rpcToolsExt.js`）；任务结束后退出
- [ ] **7.4** 沙箱开：`mouse.moveTo` 等 tool 正常执行（主进程 koffi；worker 仅规划不接触 automation）
- [ ] **7.5** 沙箱开：取消任务 → 子进程结束（abort + 2s kill；job 亦杀树）
- [ ] **7.6** 沙箱开 + worker 缺失 / token 或 CreateProcessAsUser 失败：聊天明确错误，不静默退回进程内
- [ ] **7.7** `%AppData%\Fatiao\settings.json` 持久化 `agentSandbox`（手动开关 → 改文件 → 重启 → 开关状态一致）
- [ ] **7.8** Phase 2：杀主进程后 worker 不残留（Job `KILL_ON_JOB_CLOSE`）
- [ ] **7.9** Phase 2：worker 以 restricted token 启动（失败应 7.6 显错；成功则 LLM/tool 环仍通）
- [ ] **7.10** 知悉：worker 仍可 HTTPS 出站（LLM）；非全网沙箱

---

## 8. Model Auth (Settings)

- [ ] **8.1** 设置 Drawer 可见「模型」区（外观/语言/沙箱/模型）
- [ ] **8.2** 无凭据时模型区显示 empty 文案；agent 走 mock
- [ ] **8.3** API key 登录 → status 显示 stored；响应/DevTools 中无 key 回显
- [ ] **8.4** logout 清除 stored 凭据；可回 mock
- [ ] **8.5** 选默认模型 → `%AppData%\Fatiao\settings.json` `llmProvider`/`llmModel` 持久化
- [ ] **8.6** env `FATIAO_LLM_API_KEY`：模型区显示只读/不可 logout
- [ ] **8.7** OAuth（optional Windows）：浏览器打开；完成后刷新见 configured
- [ ] **8.8** `%AppData%\Fatiao\agent\auth.json` + `models.json` 存在且非空 after login（stored）
- [ ] **8.9** 无 env 仅 stored：NL `agentRun` 走 pi（optional；需真 key）

---

## Sign-Off

| Check | Result (PASS / FAIL) | Operator | Date |
|-------|----------------------|----------|------|
| 1.1 Launch & title | | | |
| 1.2 Single-instance focus | | | |
| 2.1 toolsList mouse.moveTo | | | |
| 2.2 toolsList vision.getColor | | | |
| 2.3 toolsList window.* | | | |
| 3.1 mouse.moveTo invocation | | | |
| 3.2 vision.getColor invocation | | | |
| 4.1 AppData dir exists | | | |
| 4.2 Generate/Command/素材库 | | | |
| 5.1 Not elevated | | | |
| 5.2 No fatiao-sidecar.exe | | | |
| 5.3 productName 发条 | | | |
| 5.4 appId com.fatiao.desktop | | | |
| 5.5 asInvoker | | | |
| 6.1 Mock agent smoke (no API key / FATIAO_AGENT_MODE=mock) | | | |
| 6.2 agentRun requires sessionId (Zod fail without) | | | |
| 6.3 Multi-session: cancel session A does not kill B | | | |
| 6.4 Switch sidebar mid-run: run continues; running flag | | | |
| 6.5 agentSubscribe reattach after reload (optional) | | | |
| 6.6 pi NL path with API key (optional): tool_start mid-run | | | |
| 6.7 Concurrent cap message when >3 runs (optional) | | | |
| 7.1 设置「沙箱模式」可见；非 Windows 禁用 | | | |
| 7.2 默认关；关时行为一致 | | | |
| 7.3 沙箱开可见 sandboxed RPC 子进程 | | | |
| 7.4 沙箱开 tool 正常执行 | | | |
| 7.5 沙箱开取消子进程结束 | | | |
| 7.6 worker 缺失/失败明确错误 | | | |
| 7.7 settings.json 持久化 agentSandbox | | | |
| 7.8 杀主进程 worker 不残留 (job) | | | |
| 7.9 restricted token 启动路径 | | | |
| 7.10 网络残留知悉 (HTTPS LLM) | | | |
| 8.1 设置「模型」区可见 | | | |
| 8.2 无凭据 empty 文案 + mock | | | |
| 8.3 API key login 无 key 回显 | | | |
| 8.4 logout 清除 stored | | | |
| 8.5 默认模型 settings.json 持久化 | | | |
| 8.6 env key 只读/不可 logout | | | |
| 8.7 OAuth 浏览器打开 + 刷新 | | | |
| 8.8 agent/auth.json + models.json 存在非空 | | | |
| 8.9 stored only → pi NL（optional） | | | |

**LLM config (main only):** env `FATIAO_LLM_API_KEY` / `FATIAO_LLM_PROVIDER` / `FATIAO_LLM_MODEL`；stored 凭据 `%AppData%\Fatiao\agent\auth.json` + `models.json`（`ModelRuntime` SoR）；旧 `llm.json` 兼容；Settings UI「模型」区可管理。

## 9. Workflow 枢轴（n8n-like 图 / runner / 自动化）

> 计划：`~/.pi/plans/20260731-fatiao-workflow-n8n-pivot.md`

- [ ] **9.1** 新任务对话 → agent 调用 `workflow.apply` → 右栏出现流程图（非仅 artifact 列表）
- [ ] **9.2** `%AppData%\Fatiao\workflows\` 下有 `{id}.json` + `index.json`
- [ ] **9.3** 拖拽节点位置 / 连线 → 重开 app 图仍在（patch 写盘）
- [ ] **9.4** 右栏 ▶ 运行：节点高亮 running→ok；⏹ 可取消
- [ ] **9.5** 设置「工作流运行」模拟 dry：mouse 不动；真实 real：`mouse.moveTo` 生效（与「沙箱模式」独立）
- [ ] **9.6** Maximize 产出：Sider + chat 均不可见；还原后侧栏状态正常
- [ ] **9.7** `toolsList` 含 `workflow.get` / `workflow.apply`；**无** agent 侧 `workflow.run`（仅 UI/scheduler）
- [ ] **9.8** 控制流 fixture（可选）：if 真/假边；loop 有限次；wait + cancel
- [ ] **9.9** 自动化：选 workflowId、interval≥30s、maxRuns=1、enable → app 保持打开触发一次后停；`%AppData%\Fatiao\automations.json` 持久化
- [ ] **9.10** 密钥不出现在 workflow JSON

| Check | PASS/FAIL | Notes |
|-------|-----------|-------|
| 9.1 agent 编图 → canvas | | |
| 9.2 workflows 落盘 | | |
| 9.3 拖拽写回 | | |
| 9.4 Run/Stop 高亮 | | |
| 9.5 dry vs real | | |
| 9.6 全屏 maximize | | |
| 9.7 workflow tools | | |
| 9.8 控制流（可选） | | |
| 9.9 自动化 timer | | |
| 9.10 无密钥进图 | | |

**Overall:** **WAIVED (risk-accept)** — see RISK-ACCEPT banner above

---

## Notes

- All checks must be performed on a **Windows** machine using the packaged output.
- If any check FAILS, document the failure in the notes below before proceeding to P4/P5.
- Once all checks PASS (or risk-accepted with `pre-csharp-delete` tag), C# delete (P5) is unblocked.

**Failure notes / risk-accept:**
