---
name: 主动消息 Proactive
description: 按设置页的间隔（默认每小时）看一眼本地发生了什么，只有真的值得打扰时才在主 chat 写一条 1-3 句的消息；没有变化就完全静默、零模型调用。 / Looks at local activity on the configured interval (hourly by default) and only writes a 1-3 sentence message into the main chat when it genuinely deserves to interrupt; no change means total silence and zero model calls.
version: 1.1.0
---

## 主动消息 Proactive

一个纯插件（`api:2`、`bricks:['tools']`）：**插件的启用 / 停用就是总开关**，不读旧的 `settings.json` 里那个保留字段；设置页只调它的行为，不再有第二个开关。
A pure plugin (`api:2`, `bricks:['tools']`): **enabling / disabling the pack as a whole IS the switch** — the legacy field left in old `settings.json` is not read, and the settings page only tunes behaviour, it is not a second switch.

### 它怎么跑 How it runs

- `app-ready` / `plugin-enabled` 后 **60 秒**跑第一次，此后按设置页的**检查间隔**跑（默认每小时，可选 30 / 60 / 120 / 240 分钟；`setInterval`，`.unref()`）；`before-quit` / `plugin-disabled` 停掉。
  First run **60s** after `app-ready` / `plugin-enabled`, then on the **check interval** from the settings page (default hourly; 30 / 60 / 120 / 240 minutes; `setInterval`, `.unref()`); stopped on `before-quit` / `plugin-disabled`.
- 沙箱 worker seat（`bridge.seat === 'worker'`）**不启动**（worker 会重放 `app-ready`，起了就是双份调度）。
  The sandbox worker seat (`bridge.seat === 'worker'`) **never starts** (the worker replays `app-ready`; starting there would double-schedule).
- 时钟在包内（`backend.js`），主进程没有任何 proactive 调度器；`src/main/agent/proactive/**` 已删除。
  The clock lives in the pack (`backend.js`); the main process has no proactive scheduler — `src/main/agent/proactive/**` was deleted.

### 设置页 Settings page

三个组，全部在 `options.json` 里，由宿主的通用插件配置页渲染；每一项都被 `backend.js` 真正读取（`optionsContract.selfcheck.mjs` 逐键证明，禁止摆设 option）。
Three groups, all in `options.json`, rendered by the host's generic plugin config page; every entry is actually read by `backend.js` (`optionsContract.selfcheck.mjs` proves it key by key — no decorative options).

| 键 Key | 类型 Type | 默认 Default | 作用 Effect |
|---|---|---|---|
| `interval` | `select` `30`/`60`/`120`/`240` | `"60"`（分钟 minutes） | tick 间隔；下次 beat 就地重排定时器，不用重启 Cadence; the next beat re-arms the timer in place, no restart |
| `watchSessions` | `boolean` | `true` | 会话变化是否算增量 Whether session changes count as a delta |
| `watchArtifacts` | `boolean` | `true` | 产物变化 Whether artifact changes count |
| `watchJobs` | `boolean` | `true` | 定时任务运行 Whether scheduled job runs count |
| `watchApprovals` | `boolean` | `true` | 审批记录 Whether approval rows count |
| `quietHours` | `string` `HH:MM-HH:MM` | `""`（全天 allowed） | 窗口内不打扰；越午夜（`23:00-08:00`）合法，填错当没填 Suppresses dispatch inside the window; wrapping past midnight is valid, garbage means no window |

配置在**每次 beat 开头**通过宿主服务 `getPluginConfig` 现读（宿主保存设置不会重载包后端），读失败一律回落到默认值。
The config is read through the host service `getPluginConfig` at the **top of every beat** (saving settings does not reload a pack backend); any failure falls back to the defaults.

- 关掉的来源**一行都不贡献**，且它原来的水位保持不动；重新打开时第一次 beat 只为自己取基线（`state.seen.watch` 记着上次开着哪些），所以不会把整段历史当成一次洪峰。
  A switched-off source contributes **no rows** and keeps its old watermark; its first beat after re-enabling only takes a private baseline (`state.seen.watch` records what was watched last time), so the back catalogue never arrives as one flood.
- 勿扰时段内的 beat 记 `verdict:'quiet'` / `decidedBy:'rule:quiet-hours'`，只推进 `lastCheckAt` / `checks` / `decisions`，**不**推进 `seen`、**不**推进 `lastDispatchAt`——窗口结束后同一个增量照常投递（与 dispatch 失败同一条重试规则）。
  A beat inside quiet hours records `verdict:'quiet'` / `decidedBy:'rule:quiet-hours'` and advances only `lastCheckAt` / `checks` / `decisions` — never `seen`, never `lastDispatchAt` — so the same delta is delivered once the window ends (the same retry rule as a failed dispatch).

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

`status` 工具（`tools.json` 里唯一的 native 工具）返回：`ticking`、`intervalMs`、`lastCheckAt`、`lastDispatchAt`、`lastVerdict`（`baseline` / `silent-no-delta` / `quiet` / `dispatched`）、`lastDelta`（四类增量条数）、`seen`（水位），以及 `config`（`{intervalMs, sources, quietHours}`）——用它回答“为什么它这么安静”。
The `status` tool (the only native tool in `tools.json`) returns `ticking`, `intervalMs`, `lastCheckAt`, `lastDispatchAt`, `lastVerdict` (`baseline` / `silent-no-delta` / `quiet` / `dispatched`), `lastDelta` (per-source counts), `seen` (the watermarks) and `config` (`{intervalMs, sources, quietHours}`) — that is how you answer "why is it so quiet".

### 门 Gates

```bash
node apps/desktop/resources/plugins/proactive/backend.selfcheck.mjs
node apps/desktop/resources/plugins/proactive/optionsContract.selfcheck.mjs
```
