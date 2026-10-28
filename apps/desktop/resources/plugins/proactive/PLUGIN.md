---
name: 主动消息 Proactive
description: 每小时看一眼本地发生了什么，只有真的值得打扰时才在主 chat 写一条 1-3 句的消息；没有变化就完全静默、零模型调用。 / Looks at local activity once an hour and only writes a 1-3 sentence message into the main chat when it genuinely deserves to interrupt; no change means total silence and zero model calls.
version: 1.0.0
---

## 主动消息 Proactive

一个纯插件（`api:2`、`bricks:['tools']`）：**插件启用就是开关**，没有额外的设置项，也不读旧的 `settings.json` 里那个保留字段。
A pure plugin (`api:2`, `bricks:['tools']`): **enabling the pack IS the switch** — no extra setting, and the legacy field left in old `settings.json` is not read.

### 它怎么跑 How it runs

- `app-ready` / `plugin-enabled` 后 **60 秒**跑第一次，此后 **每小时**一次（`setInterval(60 * 60 * 1000)`，`.unref()`）；`before-quit` / `plugin-disabled` 停掉。
  First run **60s** after `app-ready` / `plugin-enabled`, then **once an hour** (`setInterval(60 * 60 * 1000)`, `.unref()`); stopped on `before-quit` / `plugin-disabled`.
- 沙箱 worker seat（`bridge.seat === 'worker'`）**不启动**（worker 会重放 `app-ready`，起了就是双份调度）。
  The sandbox worker seat (`bridge.seat === 'worker'`) **never starts** (the worker replays `app-ready`; starting there would double-schedule).
- 时钟在包内（`backend.js`），主进程没有任何 proactive 调度器；`src/main/agent/proactive/**` 已删除。
  The clock lives in the pack (`backend.js`); the main process has no proactive scheduler — `src/main/agent/proactive/**` was deleted.

### 静默是免费的 Silence is free

每次 tick 先只读本地事实：`sessions/index.json`、`artifacts/index.json`、`pluginJobs.json`、`logs/approvals.jsonl`，与 `<dataRoot>/agent/plugins/proactive/data/state.json` 里的 last-seen 水位比对。
Each tick reads local facts only — `sessions/index.json`, `artifacts/index.json`, `pluginJobs.json`, `logs/approvals.jsonl` — and compares them against the last-seen watermarks in `<dataRoot>/agent/plugins/proactive/data/state.json`.

- **首次运行**只记基线（`lastVerdict:'baseline'`），不打扰。
  The **first run** only records a baseline (`lastVerdict:'baseline'`) and stays silent.
- **没有新行** ⇒ 记 `lastCheckAt` 直接返回，**零 `host.call`、零模型调用**。
  **No new rows** ⇒ record `lastCheckAt` and return: **zero `host.call`s, zero model calls**.
- **有新行** ⇒ 恰好一次 `agentRun`：
  **New rows** ⇒ exactly one `agentRun`:

  ```js
  host.call('agentRun', {
    sessionId: 'main',
    goal: '<每小时主动消息判定 + 撰写指令>',
    hiddenUserTurn: true,
    permissionMode: { approvals: 'skip' },
    callerSlug: 'proactive',
  })
  ```

  goal 里写明：这是每小时一次的主动消息判定，**只有真的值得打扰**才写一条 1-3 句、跟随 `<dataRoot>/ui-locale` 语言的消息并点名具体会话 / 产物 / 任务；否则**只回 `SILENT`**（五个大写字母），别的什么都不要写。
  The goal says: this is the hourly proactive check; **only if it genuinely deserves interrupting** write one 1-3 sentence message in the `<dataRoot>/ui-locale` language naming the concrete session / artifact / job; otherwise reply with **exactly `SILENT`** and nothing else.

`hiddenUserTurn` 让触发提示词不进聊天面；`SILENT` 的那一行由投影与 live 事件路径一起丢掉（哨兵常量在 `packages/shared/src/sessionProjection.ts#SILENT_REPLY_MARKER`，本包硬编码同一个字面量，由 `backend.selfcheck.mjs` 逐字比对防漂移）。
`hiddenUserTurn` keeps the trigger prompt out of the chat; a `SILENT` reply is dropped by the projection and the live event path (the sentinel constant lives in `packages/shared/src/sessionProjection.ts#SILENT_REPLY_MARKER`; this pack hardcodes the same literal and its `backend.selfcheck.mjs` compares them byte-for-byte).

### 每次判决都有归因 Every verdict is attributed

每次 tick 都在 `<dataRoot>/agent/plugins/proactive/data/decisions.jsonl` 追加一行：`{at, verdict, delta, decidedBy, model?}`。`verdict` 就是 tick 返回的那个状态（`baseline` / `silent-no-delta` / `dispatched` / `dispatch-failed`，另有 `busy` / `error`）；`delta` 是四类增量条数串；`decidedBy` 零模型调用路径为 `rule:baseline` / `rule:no-delta`，真调了模型是 `model:<provider>/<modelId>`（拿不到就 `model:unknown`）。文件只留最近 **200** 行，写失败只 `console.warn`，永不影响 tick。`state.json` 的 `decisions` 是累计写入条数，`status` 工具报它。
Every tick appends one row to `<dataRoot>/agent/plugins/proactive/data/decisions.jsonl`: `{at, verdict, delta, decidedBy, model?}`. `verdict` is the tick's own status (`baseline` / `silent-no-delta` / `dispatched` / `dispatch-failed`, plus `busy` / `error`); `delta` is the per-source count string; `decidedBy` is `rule:baseline` / `rule:no-delta` on the zero-model paths and `model:<provider>/<modelId>` on a real dispatch (`model:unknown` when unresolvable). The file keeps only the newest **200** rows, a failed write is a `console.warn` and never affects the tick, and `state.json`'s `decisions` (total rows written) is reported by the `status` tool.

### 永不抛 Never throws

任何失败（host 抛错 / `ok:false` / state 坏 / 写盘失败）都只 `console.warn`，tick 照样 resolve；**state 只在 dispatch 成功后推进**，失败的那个 delta 下一小时重试。
Any failure (host throws / `ok:false` / corrupt state / unwritable dir) is a `console.warn` only and the tick still resolves; **state advances only after a successful dispatch** — a failed delta is retried next hour.

### 排障 Troubleshooting

`status` 工具（`tools.json` 里唯一的 native 工具）返回：`ticking`、`intervalMs`、`lastCheckAt`、`lastDispatchAt`、`lastVerdict`（`baseline` / `silent-no-delta` / `dispatched`）、`lastDelta`（四类增量条数）、`seen`（水位）。
The `status` tool (the only native tool in `tools.json`) returns `ticking`, `intervalMs`, `lastCheckAt`, `lastDispatchAt`, `lastVerdict` (`baseline` / `silent-no-delta` / `dispatched`), `lastDelta` (per-source counts), `decisions` (rows written to `decisions.jsonl`) and `seen` (the watermarks).

### 门 Gates

```bash
node apps/desktop/resources/plugins/proactive/backend.selfcheck.mjs
```
