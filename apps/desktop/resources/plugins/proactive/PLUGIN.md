---
name: 主动消息 Proactive
description: 按设置页的间隔（默认每小时）看一眼本地发生了什么（会话 / 产物），只有真的值得打扰时才在主会话写一条 1-3 句的消息并顺手把该做的事做掉；没有变化就完全静默、零模型调用；也可以切到「只记录不打扰」模式，照常判定但一个字都不发、一件事都不做。 / Looks at local activity on the configured interval (hourly by default) — conversations and artifacts — and, only when it genuinely deserves to interrupt, writes a 1-3 sentence message into the main conversation and carries out the action that goes with it; no change means total silence and zero model calls, and an observe gear judges as usual while sending and doing nothing at all.
version: 1.5.0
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
- 多机器人安装下，一拍会依次跑**每个已启用的机器人**（顺序执行，互不阻塞）；单机器人安装的返回对象与旧版逐字段一致。某个机器人失败只记它自己的 `error`，不会拖垮其他机器人。
  On a multi-bot install one beat visits **every enabled bot** sequentially; one bot's failure records its own `error` and never aborts the others. A single-bot install returns exactly the same object as before.

### 多机器人 Multiple bots

机器人清单来自 `<dataRoot>/bots/bots.json`；`default` 永远存在（读不到清单时也只有它）。不安全 / 不合法的 id（带 `/`、`.`、`..` 之类）直接忽略，损坏的清单按「只有 default」处理——**绝不**因为一份坏清单让包变哑巴。
The bot roster comes from `<dataRoot>/bots/bots.json`; `default` always exists (and is the only one when the file is missing). Unsafe ids (containing `/`, `.`, `..`, …) are ignored and a corrupt roster is treated as "default only" — a broken roster must **never** silence the pack.

- **按机器人启用 / 停用**：`default` 沿用 `<dataRoot>/agent/plugins/disabled.json`；其他机器人读同目录的 `disabled-bots.json`（`{ "<slug>": ["<botId>", …] }`）。只要还有一个机器人启用，包后端就不停；全部停用才算这个包停用（才会触发 `plugin-disabled` / `disposePackBackend`）。设置页的开关仍然作用于当前机器人。
  **Per-bot enablement**: `default` keeps `<dataRoot>/agent/plugins/disabled.json`; other bots use `disabled-bots.json` in the same directory (`{ "<slug>": ["<botId>", …] }`). The pack backend stays loaded while **any** bot has it enabled; it is disposed only when every bot has it off (which is what emits `plugin-disabled` / `disposePackBackend`). The settings toggle still applies to the current bot.
- **状态 / 日志 / 静音按机器人隔离**：`default` 继续用 `<dataRoot>/agent/plugins/proactive/data/`；其他机器人用 `data/bots/<botId>/`（`state.json` / `decisions.jsonl` / `proposals.jsonl`）。一个机器人的水位、判决、静音和提案不会出现在另一个机器人里。
  **Per-bot state / logs / mutes**: `default` keeps `<dataRoot>/agent/plugins/proactive/data/`; every other bot gets `data/bots/<botId>/` (`state.json` / `decisions.jsonl` / `proposals.jsonl`). One bot's watermarks, verdicts, mutes and proposals never appear in another's.
- **事实按机器人过滤**：会话行按 `botId`（或 `main_<botId>` 命名）归属；产物先看自己的 `botId`，没有就按所属会话归属，再没有才归 `default`；`draft:true` 的会话和它名下的产物一律不算事实。产物索引先读 `<dataRoot>/library/index.json`，再补读旧的 `<dataRoot>/artifacts/index.json`（按 id 去重）。
  **Facts are filtered per bot**: a session row belongs to its `botId` (or its `main_<botId>` name); an artifact uses its own `botId`, else its owning session, else `default`; `draft:true` sessions and their artifacts are never facts. Artifacts are read from `<dataRoot>/library/index.json` first, then any id still missing from the legacy `<dataRoot>/artifacts/index.json` (deduped by id).
- **投递到各自的对话**：`default` 仍是 `sessionId:'main'`；其他机器人是 `sessionId:'main_<botId>'`，并显式带上 `botId`。模型选择优先用该机器人的 `defaultModel`，没有才回落到 `settings.json`。
  **Dispatch into each bot's own conversation**: `default` still uses `sessionId:'main'`; another bot uses `sessionId:'main_<botId>'` with an explicit `botId`. Model choice prefers that bot's `defaultModel`, falling back to `settings.json`.
- `tick(now, {botId})` 只跑指定的一个机器人（不枚举清单），给测试和未来的按机器人手动触发用。
  `tick(now, {botId})` ticks exactly that one bot (no roster walk), for tests and future per-bot manual triggers.
- `status` / `mute` / `unmute` 作用于**调用方所属的机器人**：先看显式安全的 `botId`，再看 `ctx.botId`，再看会话索引里的 owner，再看 `main_<botId>` 命名，最后才回落到 `default`；返回值里的 `botId` 说明这是谁的答案。
  `status` / `mute` / `unmute` operate on **the calling bot**: an explicit safe `botId` wins, then `ctx.botId`, then the session owner in the index, then the `main_<botId>` name, and only then `default`; the returned `botId` says whose answer it is.

### 设置页 Settings page

全部在 `options.json` 里，由宿主的通用插件配置页渲染；每一项都被 `backend.js` 真正读取（`optionsContract.selfcheck.mjs` 逐键证明，禁止摆设 option）。
All of it lives in `options.json`, rendered by the host's generic plugin config page; every entry is actually read by `backend.js` (`optionsContract.selfcheck.mjs` proves it key by key — no decorative options).

| 键 Key | 类型 Type | 默认 Default | 作用 Effect |
|---|---|---|---|
| `interval` | `select` `30`/`60`/`120`/`240` | `"60"`（分钟 minutes） | 检查间隔；下一个 beat 就地重排定时器，不用重启 Check interval; the next beat re-arms the timer in place, no restart |
| `mode` | `select` `auto`/`observe` | `"auto"` | 判定值得打扰时是在主会话发一条（`auto`），还是只记下「本来会说什么」（`observe`）Whether a worthwhile beat writes one message into the main conversation (`auto`) or only records what it would have said (`observe`) |
| `quietHours` | `string` `HH:MM-HH:MM` | `""`（全天 allowed） | 窗内不打扰；越午夜（`22:00-08:00`）合法，填错当没填 Suppresses dispatch inside the window; wrapping past midnight is valid, garbage means no window |

**来源只有两个：会话与产物**（QA-1028 #3，用户口径）。定时任务运行与审批记录**不是**来源——这两个文件还在盘上，本包不读它们；`pluginJobs.json` / `logs/approvals.jsonl` 里发生了什么都不会触发一次检查。
**Only two sources: conversations and artifacts** (QA-1028 #3, the user's own words). Scheduled job runs and approval rows are **not** sources — both files still exist on disk and this pack never reads them; nothing that happens in `pluginJobs.json` / `logs/approvals.jsonl` can trigger a check.

两个来源**一直是开着的**：设置页上没有、也不会再有按来源的开关了（QA-1028 #3b 把它们删掉了）。旧 `config.json` 里残留的 `watchSessions:false` / `watchArtifacts:false` 一律**忽略**，绝不会因为一份陈旧配置把包变成哑巴。
Both sources are **always on**: per-source switches were removed from the settings page (QA-1028 #3b) and will not come back. A stale `watchSessions:false` / `watchArtifacts:false` left in an old `config.json` is **ignored** — a stale config must never silence the pack.

`quietHours` 在每个机器人自己的 state 里生效——A 的勿扰时段不会让 B 闭嘴。
`quietHours` applies to each bot's own state — A's quiet hours never silence B.

`quietHours` 在设置页上不是裸文本框：一个开关 + 两个时间选择器（HH:mm）+ 两个快捷项「22:00-08:00」「关闭」，写入的仍是同一个 `HH:MM-HH:MM` 字符串；盘上是个解析不出来的手填值时，那一条回退成普通文本框并原样保留（绝不吞掉用户自己敲的值）。
`quietHours` is not a bare text box on the settings page: one switch + two time pickers (HH:mm) + two presets 「22:00-08:00」/「关闭」, writing the SAME `HH:MM-HH:MM` string. When the stored value is hand-typed and unparseable, that row degrades to a plain text input that keeps the value verbatim (a user-typed value is never lost).

配置在**每次 beat 开头**通过宿主服务 `getPluginConfig` 现读（宿主保存设置不会重载包后端），读失败一律回落到默认值。
The config is read through the host service `getPluginConfig` at the **top of every beat** (saving settings does not reload a pack backend); any failure falls back to the defaults.

- 勿扰时段内的 beat 记 `verdict:'quiet'` / `decidedBy:'rule:quiet-hours'`，只推进 `lastCheckAt` / `checks` / `decisions`，**不**推进 `seen`、**不**推进 `lastDispatchAt`——窗口结束后同一个增量照常投递（与 dispatch 失败同一条重试规则）。
  A beat inside quiet hours records `verdict:'quiet'` / `decidedBy:'rule:quiet-hours'` and advances only `lastCheckAt` / `checks` / `decisions` — never `seen`, never `lastDispatchAt` — so the same delta is delivered once the window ends (the same retry rule as a failed dispatch).

### 检查模式 Mode

`mode` 只管**判定值得打扰之后**做什么，判定本身完全一样；默认 `auto`，老用户升级后行为一点不变。一个解析不出来的 `mode` 值一律回落到 `auto`——配置读坏绝不能把包变成哑巴。
`mode` only decides what happens **after** a beat is judged worth interrupting; the judgement itself is identical. It defaults to `auto`, so an upgraded install behaves exactly as before. An unparseable `mode` value falls back to `auto` — a broken config must never silence the pack.

- `auto`（默认）：判定值得打扰 ⇒ 恰好一次 `agentRun`，在主会话里发一条 1-3 句的消息**并把该做的动作做掉**（#228）。goal 里带一块 `WHAT YOU MAY DO THIS RUN`（`action` / `target` / `why`），那一句 `action` 是**自由文本**——判定者想到什么就写什么，包不拿词表卡它，运行时用顺手的工具去做；**动作和消息是一体两面**：只发消息不做动作、或只做动作不发消息，都只算半拍。`SILENT` 现在的含义是**两样都没发生**：没有消息，也没有动作。目标不存在了（例如产物在排队重试期间被删）就什么都不做、回 `SILENT`，**绝不换一件事做**。
  `auto` (default): a worthwhile beat ⇒ exactly one `agentRun` that writes one 1-3 sentence message into the main conversation **and carries out the action that goes with it** (#228). The goal carries a `WHAT YOU MAY DO THIS RUN` block (`action` / `target` / `why`); that `action` is **free text** — the judge writes what it means, the pack never checks it against a list, and the run uses whatever tools fit. **The action and the message are two halves of one beat**: a message without the action, or an action without the message, is only half a beat. `SILENT` now means **neither happened**: no message and no action. If the target no longer exists (say the artifact was deleted while the dispatch was queued), do nothing and reply `SILENT` — **never substitute a different action**.
- `observe`（只记录不打扰）：照常判定，但**一个字都不发、一件事都不做**，一次 `agentRun` 都不会发生（判定走 `completeOnce`，它没有聊天面，什么都漏不出去；判定提示词里**没有**那块 `WHAT YOU MAY DO`，因为它执行不了任何东西）。三种结局：
  `observe` (record only, stay silent): judge as usual but send **nothing at all and do nothing at all** — not one `agentRun` happens (the judgement goes through `completeOnce`, which has no chat surface, so nothing can leak; its prompt has **no** `WHAT YOU MAY DO` block, because it cannot carry anything out). Three outcomes:

| 判定结果 Judgement | verdict | 落到日志里的东西 What lands in the log |
|---|---|---|
| 不值得打扰 Not worth interrupting | `silent-judged` | `why`（判定者给的一句话原因）`why` (the judge's one-line reason) |
| 值得打扰，且点名的 id 就在这拍的增量里 Worth it, citing an id that IS in this beat's delta | `would-dispatch` | `wouldSay`（本来会发的那段话，截到 `MAX_MESSAGE_CHARS`）+ `evidence` + `why` + `proposal`（提案行的 id，两份日志互相引用） |
| 点名的 id 都不在这拍的增量里，或者回话根本解析不出来 Cites only ids outside the delta, or an unparseable reply | `unattributed` | `why`（例如 `judge cited unknown ids` / `unparseable judge reply`） |

- `would-dispatch` 就是「本来会发什么」：那段话只写进 `decisions.jsonl` 的 `wouldSay`，不会出现在任何一个会话里。想先看几天它到底会不会乱说话，就切到 `observe`，然后翻 `decisions.jsonl`。
  `would-dispatch` is "what it would have said": the text goes into `decisions.jsonl` as `wouldSay` and never into any conversation. To see for a few days whether it would have said anything silly, switch to `observe` and read `decisions.jsonl`.
- `unattributed` **绝不投递**——归不到这拍增量上的判定不算证据，宁可什么也不发。这一拍仍算「看过了」（水位照常推进），不会下一拍再问一遍。
  `unattributed` is **never dispatched** — a judgement that cannot be attributed to this beat's delta is not evidence, so nothing is sent. The beat still counts as looked at (the watermarks advance), so the next beat does not ask again.
- `completeOnce` 抛错或回 `ok:false` ⇒ `dispatch-failed`，**不**推进 `seen`，下一拍照常重试（与 `agentRun` 被拒同一条规则）。
  `completeOnce` throwing or answering `ok:false` ⇒ `dispatch-failed`, `seen` is **not** advanced, and the next beat retries (the same rule as a rejected `agentRun`).

判定者的回话必须是**严格 JSON**，没有散文、没有代码围栏：
The judge's reply must be **strict JSON** — no prose, no code fence:

```json
{"interrupt": true, "action": "<one of todo.create / artifact.rename / agent.produce / artifact.edit, or empty>", "message": "<1-3 sentences, or empty>", "evidence": ["<session|artifact id>"], "why": "<one line>"}
```

### 提案 Proposals（记录它想做什么；`auto` 真的去做）Proposals (the record of what it means to do; `auto` actually does it)

一次 `would-dispatch` 的 `observe` 拍不只记下「本来会说什么」，还记下「本来会**做什么**」：同一拍往该机器人的 `proposals.jsonl` 追加一行（`default` 在 `<dataRoot>/agent/plugins/proactive/data/proposals.jsonl`，其他机器人在 `data/bots/<botId>/proposals.jsonl`）。`auto` 拍用**同一套推导**得到同一形状的意图，把它交给运行（见上面的 `WHAT YOU MAY DO THIS RUN`），并把运行返回的 `runId` 记在 `dispatched` 判决行上——于是 `proposals.jsonl` → `decisions.jsonl`（`runId`）→ `approvals.jsonl`（`runId` + `callerSlug`）是一条一次就能连起来的链，不需要第四个文件。
An `observe`-mode `would-dispatch` beat records not only what it *would have said* but what it *would have **done***: the same beat appends one row to `<dataRoot>/agent/plugins/proactive/data/proposals.jsonl`. An `auto` beat derives the same intent from the same rows, hands it to the run (see `WHAT YOU MAY DO THIS RUN` above) and records the run id the host echoed on the `dispatched` decision row — so `proposals.jsonl` → `decisions.jsonl` (`runId`) → `approvals.jsonl` (`runId` + `callerSlug`) is one join across three files that already existed, with no fourth file.

**提案依然是记录，不是授权**（#228 的三条用户决定是终局）：`action` 是**自由文本**，判定者写什么就是什么，包不拿动词表卡它；`kind` 是**封闭的分组标签**，只用来归类，**不是权限**。这一波没有加任何权限表 / 授权语法 / 审批界面，`approvals: 'skip'` 一点没变（用户选的，风险他接受）。唯一的授权值仍然是 `mode:observe`（用户打开干跑，授权的是「写这条记录」本身）。`observe` 拍**什么都不执行**：没有新宿主服务、没有权限变更、没有 `agentRun`。
**A proposal is still a record, not a permission** (#228's three user decisions are final): `action` is **free text** — the judge writes what it means and the pack never checks it against a verb list — and `kind` is a **closed grouping label**: grouping only, **not a permission**. This wave adds no policy table, no authority grammar and no approval UI, and `approvals: 'skip'` is untouched (the user picked it and accepts the risk). The only grant value is still `mode:observe` (the user turning the dry run on authorizes *writing the record*). An `observe` beat executes **nothing**: no new host service, no permission change, no `agentRun`.

一行一个 JSON 对象（append-only，`appendFileSync` 包在 try/catch 里，写失败只 `console.warn`、永不阻塞一拍；只留最近 **200** 行，与 `decisions.jsonl` 用同一套 trim-to-newest 机制）：
One JSON object per line (append-only, `appendFileSync` inside try/catch, a failed write is a `console.warn` and never blocks a beat; only the newest **200** rows are kept — the same trim-to-newest mechanism as `decisions.jsonl`):

```json
{"id":"<deltaId>","at":1740000000000,"deltaId":"a1b2c3d4e5f60718","action":"rename the Q3 sheet to something clearer","kind":"artifact","target":"artifact:<id>","why":"<one line>","scope":"<one line>","evidence":[{"source":"artifacts","id":"<id>","at":1740000000000}],"grant":"mode:observe"}
```

- `id` 就是这一拍已有的内容寻址 `deltaId`（sha256 前 16 位）——一个增量一条提案，**不另造第二个 id**；同一个 `deltaId` 的重复拍不会写第二条。
  `id` IS the beat's existing content-addressed `deltaId` (first 16 hex chars of the sha256) — one proposal per delta, **no second id is invented**; a replayed beat with the same `deltaId` writes no second row.
- `action` 是**自由文本**（#228 用户决定，终局）：一行、非空、`≤ MAX_ACTION_CHARS`（120），清洗规则与 `scope` 完全一样（折叠空白、去掉控制字符、超长截断）。**没有动词词表**——一句话就是一句话。唯一写不进去的是「清洗完什么都不剩」的值：那这一拍**什么都不写**，并在日志里 `warn` 一次（每个坏值一次，不是每拍一次）。
  `action` is **free text** (#228 user decision, final): one line, non-empty, `≤ MAX_ACTION_CHARS` (120), sanitised exactly like `scope` (whitespace collapsed, control characters stripped, overlong truncated). **There is no verb list** — a sentence is a sentence. The only value that cannot be recorded is one that sanitises to nothing: that beat writes **nothing** and `warn`s once (once per offending value, not once per beat).
- `kind` 是**唯一剩下的封闭词表**，而且只是**分组**（`backend.js` 导出的 `PROPOSAL_KINDS`，`docsContract.selfcheck.mjs` 逐值与下表比对，加第四个而不改文档就红）。判定者**可以**在自己的 JSON 里点名它：在集合内就用它的，在集合外**回落到按证据行推导的那个**——**绝不因此丢掉整条提案**（旧行为是「词表外就什么都不写」，那个行为只属于 `action`，`kind` 明令禁止重演）：

  `kind` is the **one closed list left**, and it is **grouping only** (`PROPOSAL_KINDS`, exported by `backend.js`; `docsContract.selfcheck.mjs` compares it value by value with the table below, so a fourth value without a doc change goes red). The judge **may** name it in its JSON: in-set ⇒ that label wins, out-of-set ⇒ it **falls back to the label derived from the evidence rows** — and it **never discards the proposal** (the old "out of vocabulary ⇒ write nothing" behaviour belonged to `action`; `kind` is explicitly forbidden from repeating it):

| 分组 Kind | 含义 Meaning |
|---|---|
| `todo` | 一个对话里冒出了要跟进的事 / a conversation turned into something to follow up |
| `artifact` | 一个文档 / 产物的内容值得整理 / a document or artifact gained content worth tidying |
| `agent` | 值得起一次产出东西的运行 / a run that produces something is warranted |

  推导规则和 `#226` 的 `proposalActionFor` 一模一样，只是标签换了：产物行 ⇒ `artifact`，会话行 ⇒ `todo`；`agent` 从不自动推导（包分不出「这个对话想要一次产出运行」和「想要一条 todo」），只能由判定者点名。什么都没点名、也没有可用证据行时用 `todo`——一个值得打扰的拍子必须说得出它要做什么，否则那块 `WHAT YOU MAY DO` 就是空的。
  The derivation is exactly what `#226`'s `proposalActionFor` did, only the labels changed: an artifact row ⇒ `artifact`, a conversation row ⇒ `todo`. `agent` is never derived (the pack cannot tell "this conversation wants a producer run" from "it wants a todo"); only the judge can name it. With no named kind and no usable evidence row the label is `todo` — a beat that decided to act must be able to say what it will do, or the `WHAT YOU MAY DO` block would be empty.

- `target` 只有三种形态：`session:<会话 id>` / `artifact:<产物 id>` / `main`。**永远不是路径**——和 `#223` 的静音 key 同一条规则：增量事实里本来就不带路径，所以记录里出现路径就只是一个包圆不回来的断言。词表打开之后，**动词不再蕴含 target**（`agent.produce` 之类没了），target 一律由**证据行**推导（`proposalTargetFor`：会话行 ⇒ `session:<id>`，产物行 ⇒ `artifact:<id>`），没有可用证据行时回落到 `main`——这样一条提案**永远能被记下来**，包不会因为推不出 target 就闭嘴。
  `target` has exactly three forms: `session:<sessionId>` / `artifact:<artifactId>` / `main`. **Never a path** — the same rule as #223's mute keys: the delta facts carry no path at all, so a path in the record would be a claim the pack cannot back. With the vocabulary open, **an action no longer implies a target** (`agent.produce` and friends are gone), so the target is always derived from the **evidence rows** (`proposalTargetFor`: a session row ⇒ `session:<id>`, an artifact row ⇒ `artifact:<id>`), falling back to `main` when there is no usable row — so a proposal can **always be recorded**, and the pack never goes quiet merely because it could not infer a target.
- `why` 一行，≤ `MAX_WHY_CHARS`；`scope` 一行声明它声称的影响面，≤ `MAX_SCOPE_CHARS`（120）；`evidence` 与判决行同一批 `deltaEvidence()` 行（`{source, id, at}`，最多 `MAX_ITEMS_PER_SECTION` 条）。
  `why` is one line, ≤ `MAX_WHY_CHARS`; `scope` is one line stating the claimed blast radius, ≤ `MAX_SCOPE_CHARS` (120); `evidence` is the same `deltaEvidence()` rows a verdict row carries (`{source, id, at}`, capped at `MAX_ITEMS_PER_SECTION` rows).
- 写入顺序是固定的：(a) 先写提案行，(b) 再写 `would-dispatch` 判决行并在 `proposal` 字段里带上**同一个 id**（两份日志互相引用），(c) 仍然**一个字都不发**。没写进盘的提案不会被引用——`proposal` 字段只在真的写成功时出现，两份日志不会互相指向不存在的东西。
  The write order is fixed: (a) the proposal row first, (b) then the `would-dispatch` decision row carrying the **same id** in its `proposal` field (the two logs cross-reference each other), (c) still **not one byte is sent**. A proposal that did not land is never referenced — `proposal` only appears when the write actually succeeded, so the two logs can never point at something that does not exist.
- **`auto` 拍不写提案行**：它直接做。它把同一套推导出来的意图交给运行，把 `runId` 记在 `dispatched` 行上，然后结束。所以「它到底做了什么」的答案在 `decisions.jsonl`（`dispatched` + `runId`）和该次运行自己的 `approvals.jsonl` 行里，不需要一份平行的提案记录。
  **An `auto` beat writes no proposal row**: it acts. It hands the same derived intent to the run, records the `runId` on the `dispatched` row and returns — so "what did it actually do" is answered by `decisions.jsonl` (`dispatched` + `runId`) plus that run's own `approvals.jsonl` rows, with no parallel proposal record to keep in sync.
- **`stale`：过期意图一律拒绝**（#228）。`pendingDispatch` + 6 小时去重窗口意味着一个增量可能在判定几个小时后才真正投递（投递失败下一拍重试）。所以**投递前**要用**重新读一遍**的本地事实核对意图的 `target` 还在不在：`artifact:<id>` 必须仍在产物行里、`session:<id>` 必须仍在会话行里、`main` 永远有效。不在了就记一行 `verdict:'stale'`（保留 `deltaId`）、**一次 `agentRun` 都不发**、**不**推进 `lastDispatchId` / `lastRunId`，并清掉 `pendingDispatch`，下一拍从干净状态重新判定。留在队列里的意图连同它的动作和 target 一起写在 `pendingDispatch` 里，所以「重试」核对的是**当初判定的那件事**，不是重试时凑巧看到的东西。
  **`stale`: a stale intent is always refused** (#228). `pendingDispatch` plus the 6-hour dedupe window mean a delta can be dispatched hours after it was judged (a failed dispatch retries next beat). So **before dispatching**, the pack re-reads the local facts and checks the intent's `target` still exists: `artifact:<id>` must still be in the artifact rows, `session:<id>` must still be in the session rows, and `main` is always valid. If it is gone the beat records `verdict:'stale'` (keeping the `deltaId`), makes **zero `agentRun` calls**, does **not** advance `lastDispatchId` / `lastRunId`, and clears `pendingDispatch` so the next beat starts from a clean slate. The queued intent — action, target and all — is written into `pendingDispatch`, so the retry re-verifies **what was judged**, not whatever it happens to see at retry time.
- `status` 报 `proposals: {count, newest}`（`newest` 是最后一行，没有就是 `null`）和 `lastRunId`（上一次被接受的投递返回的运行 id，没有就是 `''`），所以「它本来会做什么」和「它上一次真的做了什么」都有答案。
  `status` reports `proposals: {count, newest}` (`newest` is the last row, `null` when there is none) and `lastRunId` (the run id the last accepted dispatch returned, `''` when there is none), so "what would it have done" and "what did it actually do last time" both have an answer.

### 静音一个对象 Muting one subject

除了设置页，还有两个 native 工具（`tools.json`）让主会话里的助手直接调：
Besides the settings page there are two native tools (`tools.json`) the assistant can call straight from the main conversation:

- `mute({key, note?, permanent?})`：静音**一个**会话或产物。`key` 只有 `session:<会话 id>` 和 `artifact:<产物 id>` 两种形态——增量事实里不带路径，所以没有 `path:` 形态（编一个出来就是在记录里撒谎）。`note` 是一句可选原因，会跟着这条静音记录存下来。`permanent:true` ⇒ 永久静音（`until:0`）；否则默认静音 **7 天**（`MUTE_DEFAULT_MS`）。返回 `{ok:true, muted:[…]}`；key 不合法 ⇒ `{ok:false, message}`，什么都不写。
  `mute({key, note?, permanent?})` mutes **one** conversation or artifact. `key` has exactly two forms — `session:<sessionId>` and `artifact:<artifactId>` — because the delta facts carry no path, so there is no `path:` form (inventing one would be a lie in the record). `note` is an optional one-line reason kept with the mute. `permanent:true` ⇒ muted for good (`until:0`); otherwise **7 days** by default (`MUTE_DEFAULT_MS`). Returns `{ok:true, muted:[…]}`; a bad key ⇒ `{ok:false, message}` and nothing is written.
- `unmute({key})`：解除静音，让这个会话或产物重新会打扰你；返回 `{ok:true, removed, muted:[…]}`（`removed` 说明这次真的移掉了一条），对没被静音的 key 也成功（幂等，只是 `removed:false`，什么都不会变）。
  `unmute({key})` lifts the mute so that conversation or artifact can interrupt you again; returns `{ok:true, removed, muted:[…]}` (`removed` says whether one was actually lifted) and also succeeds for a key that was never muted (idempotent — `removed:false`, nothing changes).
- 被静音的会话 / 产物**一行都不贡献**到增量里，所以它再变也不会触发投递；静音列表最多 **50** 条（留最新的），到期的那条在判定时直接不再生效，并在下一次成功的 state 写入时被清掉。静音只影响**以后**的判定，不撤回已经发出去的消息。
  A muted session / artifact contributes **no rows** to the delta, so its later changes cannot trigger a dispatch; the mute list is capped at **50** entries (newest kept), an expired entry simply stops applying at judgement time and is pruned by the next successful state write. Mutes affect **future** judgements only — a message already sent is not recalled.
- 静音只写进**调用方机器人**的 state；A 静音的会话不会让 B 也闭嘴。
  A mute is written only into the **calling bot's** state; a subject muted for A never silences B.
- `status` 报 `muted`（该机器人自己的），所以「为什么它今天这么安静」也有答案（被静音了？还是真的没变化？）。
  `status` reports `muted` (that bot's own), so "why is it so quiet today" has an answer too (muted, or genuinely nothing new?).

### 同一个增量至多投递一次 At most one dispatch per delta

`deltaId` 是这拍增量内容的 sha256 前 16 位（对排序后的 `<source>|<id>|<at>` 行取哈希）——内容一样，id 就一样。
`deltaId` is the first 16 hex chars of a sha256 over the beat's delta content (the sorted `<source>|<id>|<at>` lines) — same content, same id.

- 同一个 id 在 **6 小时**（`DISPATCH_DEDUPE_MS`）内再来一次 ⇒ verdict `duplicate`：推进 `seen`、清掉 `pendingDispatch`，**一次模型调用都不花**。这不只是省 token——它也是「投递成功了但 state 没写下去」的补救：投递前先把 `pendingDispatch` 和一行 `{verdict:'dispatching'}` 落盘，下一个 beat 因此认得出这是老增量，而不是再发一遍。
  The same id inside **6 hours** (`DISPATCH_DEDUPE_MS`) ⇒ verdict `duplicate`: advance `seen`, clear `pendingDispatch`, and spend **no model call at all**. That is not just token thrift — it is also the repair for "the dispatch succeeded but the state write did not": `pendingDispatch` plus a `{verdict:'dispatching'}` row hit the disk **before** the call, so the next beat recognises an old delta instead of sending it twice.
- 真的变了（多了一行，或者某一行的 `at` 更新了）⇒ 新的 id ⇒ 立刻照常投递。
  A genuinely changed delta (a new row, or a newer `at` on a row) ⇒ a new id ⇒ dispatched immediately as usual.

### 静默是免费的 Silence is free

每次 tick 先只读本地事实：`sessions/index.json`、`library/index.json`（旧的 `artifacts/index.json` 作为补漏），与该机器人自己的 `state.json` 里的 last-seen 水位比对；`default` 的 state 仍在 `<dataRoot>/agent/plugins/proactive/data/state.json`，其他机器人在 `data/bots/<botId>/state.json`。
Each tick reads local facts only — `sessions/index.json`, `library/index.json` (with the legacy `artifacts/index.json` filling gaps) — and compares them against that bot's own last-seen watermarks in `state.json`; `default` still lives at `<dataRoot>/agent/plugins/proactive/data/state.json`, every other bot at `data/bots/<botId>/state.json`.

- **首次运行**只记基线（`lastVerdict:'baseline'`），不打扰。
  The **first run** only records a baseline (`lastVerdict:'baseline'`) and stays silent.
- **没有新行** ⇒ 记 `lastCheckAt` 直接返回，**零 `host.call`、零模型调用**。
  **No new rows** ⇒ record `lastCheckAt` and return: **zero `host.call`s, zero model calls**.
- **有新行** ⇒ 正好一次模型交互：`auto` 是 `agentRun`，`observe` 是 `completeOnce`（见上面的检查模式）。
  **New rows** ⇒ exactly one model interaction: `agentRun` in `auto`, `completeOnce` in `observe` (see the mode section above).

  ```js
  host.call('agentRun', {
    sessionId: botId === 'default' ? 'main' : `main_${botId}`,
    botId,
    goal: '<每小时主动消息判定 + 撰写指令>',
    hiddenUserTurn: true,
    permissionMode: { approvals: 'skip' },
    callerSlug: 'proactive',
  })
  ```

  goal 里写明：这是每小时一次的主动消息判定，**只有真的值得打扰**才写一条 1-3 句、跟随 `<dataRoot>/ui-locale` 语言的消息并点名具体会话 / 产物；否则**只回 `SILENT`**（**六个**大写字母，且只能是这一个词），别的什么都不要写。`SILENCE` / `silence` / `silent` / 带引号或 Markdown 包裹的 `SILENT` / 带句号感叹号的 `SILENT` / 夹带别的话的 `SILENT` 都**不是**哨兵。
  The goal says: this is the hourly proactive check; **only if it genuinely deserves interrupting** write one 1-3 sentence message in the `<dataRoot>/ui-locale` language naming the concrete session / artifact; otherwise reply with **exactly `SILENT`** (**six** capital letters, and that word alone) and nothing else. `SILENCE` / `silence` / `silent` / `SILENT` wrapped in quotes or Markdown / `SILENT` with a trailing period or bang / `SILENT` with any extra words are **not** sentinels.

`hiddenUserTurn` 让触发提示词不进聊天面。`SILENT` 的那一行**两头都丢**：重载后由投影丢（`packages/shared/src/sessionProjection.ts#isDroppedRow`，并用 `isTolerantSilentReplyText` 认出包装 / 标点变体），live 由 `agentIpc` 在把事件发给渲染器之前丢（proactive 的 assistant 文本先留住，到 `done` / `error` 才判一次：是哨兵就一个字节都不发，不是就整段发一次）。同一套 live 过滤也丢掉**所有** `assistant_thinking`，不再只对某一个 caller——推理过程永远不进聊天。隐藏用户轮里的 assistant 文本如果只是 `silence` / `SILENT` 变体，重载时也一并丢掉；普通对话里说的 “silent” 不会被误伤。哨兵常量只有一份（`packages/shared` 的 `SILENT_REPLY_MARKER`），本包硬编码同一个字面量，`backend.selfcheck.mjs` 与 `sessionProjection.selfcheck.mjs` 两处逐字比对防漂移。
`hiddenUserTurn` keeps the trigger prompt out of the chat. A `SILENT` reply is dropped on **both** paths: the projection drops it on reload (`packages/shared/src/sessionProjection.ts#isDroppedRow`, using `isTolerantSilentReplyText` for wrapped / punctuated variants), and the live path drops it in `agentIpc` before the event reaches the renderer (a proactive run's assistant text is held and judged once at `done` / `error`: sentinel ⇒ not one byte is sent, otherwise the whole text is sent once). The same live filter now drops **every** `assistant_thinking` event, not just one caller's — reasoning never reaches the chat. Inside a hidden user turn, assistant text that is only `silence` / a `SILENT` variant is also dropped on reload; a normal conversation saying “silent” is not affected. There is exactly ONE sentinel constant (`SILENT_REPLY_MARKER` in `packages/shared`); this pack hardcodes the same literal and `backend.selfcheck.mjs` plus `sessionProjection.selfcheck.mjs` compare them byte-for-byte.

### 判定 Verdicts

`decisions.jsonl` 里每一行的 `verdict` 只可能是下面 12 个值之一（`backend.js` 导出的 `VERDICTS` 就是这张表，`docsContract.selfcheck.mjs` 逐值比对，删一个就红）。
The `verdict` on every `decisions.jsonl` row is exactly one of these 12 values (`VERDICTS`, exported by `backend.js`, is this very list — `docsContract.selfcheck.mjs` compares them value by value, deleting one goes red).

- `baseline` — 首次运行：只取水位，不打扰 / first ever beat: take the watermarks, stay silent
- `silent-no-delta` — 没有新行：零 host 调用 / nothing new: zero host calls
- `quiet` — 勿扰时段内：增量留着以后再说 / inside quiet hours: the delta is kept for later
- `silent-judged` — 仅 observe：判定者说「不值得打扰」 / observe only: the judge said it is not worth interrupting
- `would-dispatch` — 仅 observe：判定者说「值得」，但一个字都没发 / observe only: the judge said it IS worth it; nothing was sent
- `unattributed` — 仅 observe：判定者的回话归不到这拍的增量上 / observe only: the judge reply could not be attributed to this beat's delta
- `dispatched` — auto：`agentRun` 被接受 / auto: `agentRun` accepted
- `duplicate` — 这个增量最近已经投递过 / this exact delta was already dispatched recently
- `dispatch-failed` — 宿主拒绝或抛错 / the host rejected it or threw
- `busy` — 上一拍还没跑完 / a beat was already running
- `stale` — auto：排队重试期间意图的 target 已经不存在了，拒绝执行 / auto: the intent's target no longer exists when the retry re-reads the facts, so it is refused
- `error` — 真的没预料到的错 / truly unexpected

### 每次判决都有归因 Every verdict is attributed

每次 tick 都在该机器人的 `decisions.jsonl` 追加一行（`default` 在 `<dataRoot>/agent/plugins/proactive/data/decisions.jsonl`，其他机器人在 `data/bots/<botId>/decisions.jsonl`）：`{at, verdict, delta, decidedBy, model?}`。`verdict` 就是 tick 返回的那个状态（见上面那张 12 值表）；`delta` 是两类增量条数串（`sessions/artifacts=1/0`）；`decidedBy` 零模型调用路径为 `rule:baseline` / `rule:no-delta` / `rule:quiet-hours` / `rule:busy` / `rule:stale`，真调了模型是 `model:<provider>/<modelId>`（拿不到就 `model:unknown`）。**只要这一拍真的判定过一个增量**，行里还会带上 `evidence: [{source, id, at}]`（最多 `MAX_ITEMS_PER_SECTION` 条，就是被判的那几行），非 `dispatched` 的模型判定再带一句 `why`；observe 模式下「本来会发什么」在 `wouldSay`。`dispatched` 行带 `runId`（宿主回的话），这就是把提案 → 判决 → 审批记录连起来的那把钥匙。文件只留最近 **200** 行，写失败只 `console.warn`，永不影响 tick。`state.json` 的 `decisions` 是累计写入条数，`status` 工具报它。
Every tick appends one row to `<dataRoot>/agent/plugins/proactive/data/decisions.jsonl`: `{at, verdict, delta, decidedBy, model?}`. `verdict` is the tick's own status (the 12-value table above); `delta` is the per-source count string (`sessions/artifacts=1/0`); `decidedBy` is `rule:baseline` / `rule:no-delta` / `rule:quiet-hours` / `rule:busy` / `rule:stale` on the zero-model paths and `model:<provider>/<modelId>` on a real model call (`model:unknown` when unresolvable). **Whenever the beat actually judged a delta**, the row also carries `evidence: [{source, id, at}]` (capped at `MAX_ITEMS_PER_SECTION` — the very rows that were judged) and every non-`dispatched` model verdict carries a one-line `why`; in observe mode "what it would have sent" is in `wouldSay`. A `dispatched` row carries `runId` (whatever the host echoed) — that is the key that joins proposal → decision → approval records. The file keeps only the newest **200** rows, a failed write is a `console.warn` and never affects the tick, and `state.json`'s `decisions` (total rows written) is reported by the `status` tool.

### 永不抛 Never throws

任何失败（host 抛错 / `ok:false` / state 坏 / 写盘失败）都只 `console.warn`，tick 照样 resolve；**state 只在投递成功后推进**，失败的那个 delta 下一次重试。
Any failure (host throws / `ok:false` / corrupt state / unwritable dir) is a `console.warn` only and the tick still resolves; **state advances only after a successful dispatch** — a failed delta is retried next time.

### 排障 Troubleshooting

`status` 工具（`tools.json` 里三个 native 工具之一，另外两个是 `mute` / `unmute`）返回：`botId`（这份状态属于哪个机器人）、`ticking`、`intervalMs`、`lastCheckAt`、`lastDispatchAt`、`lastRunId`（上一次被接受的投递返回的运行 id，没有就是 `''`）、`lastVerdict`（上面那 12 个值之一）、`lastDelta`（两类增量条数）、`muted`（当前静音的对象）、`proposals`（`{count, newest}`，提案日志的条数与最后一行）、`seen`（水位），以及 `config`（`{intervalMs, sources, quietHours}`）——再加上设置页上的 `mode`，够回答「为什么它这么安静」：没变化？勿扰时段？被静音了？`observe` 模式下判定不值得打扰？还是意图过期被 `stale` 拒绝了？
The `status` tool (one of the three native tools in `tools.json`, the other two being `mute` / `unmute`) returns `botId` (whose state this is), `ticking`, `intervalMs`, `lastCheckAt`, `lastDispatchAt`, `lastRunId` (the run id the last accepted dispatch returned, `''` when there is none), `lastVerdict` (one of the 12 values above), `lastDelta` (per-source counts), `muted` (what is currently muted), `proposals` (`{count, newest}` — how many proposal rows and the last one), `seen` (the watermarks) and `config` (`{intervalMs, sources, quietHours}`) — plus `mode` from the settings page, which is enough to answer "why is it so quiet": nothing new? quiet hours? muted? did `observe` mode judge it as not worth interrupting? or was the intent refused as `stale`?

### 门 Gates

```bash
node apps/desktop/resources/plugins/proactive/backend.selfcheck.mjs
node apps/desktop/resources/plugins/proactive/optionsContract.selfcheck.mjs
node apps/desktop/resources/plugins/proactive/docsContract.selfcheck.mjs
node apps/desktop/resources/plugins/proactive/copy.selfcheck.mjs
```
