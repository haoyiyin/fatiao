# 养龙虾 / Agents（agent-bot）

一个插件同时做两件事：

1. **智能体管理** —— 建智能体（名字、身份、专属技能目录、是否复用全局技能、过程消息档位）；
2. **渠道网关** —— 微信 / Telegram / QQ / 飞书（含 Lark 品牌）/ Signal 的机器人，从旧的五个渠道包迁入。

流程（v7/v15）：为智能体选一个渠道（创建时选，或事后在它的编辑页加）并完成该渠道的配对（微信扫码登录 / Signal 链机 QR / 单账号渠道的凭证）→ 配对就绪即绑定该智能体（名字 = 渠道名 + agent，身份空、复用全局技能）→ 对方在渠道里发来第一条消息后，智能体一条一条地问（名字 / 身份 / 是否复用全局技能），回答由 `agent-update` 落盘、下一轮问下一个问题；不回就一直是默认值。**没有任何渠道会主动发消息。** 面向用户的文案不报剩余问题数（没有 1/3 之类）。左栏只有一个入口「养龙虾」，页面是插件整页（`shell.main.plugin`）。

## 数据布局（全部在插件自己的 `data/`，随 dataRoot jail）

```
data/agents.json                              智能体列表
data/agents/<agentId>/skills/<slug>/SKILL.md  该智能体自己的技能目录（唯一可写技能区）
data/agents/<agentId>/disabled.json           可选：隐藏某技能而不删除
data/agents/<agentId>/memory.json             该智能体自己的长期记忆（只有它自己看得到）
data/bindings.json                            智能体 → 渠道绑定（一 agent 一渠道）
data/onboarding.json                          引导状态（一步一个问题：step/answered/done/24h 过期；见 onboarding.js）
data/sessions.json                            sessionId → {agent, channel, bot, peer} 上下文
data/session-ids.json                         没有 rotation 的渠道用包级 sticky 映射
data/rooms.json                               包级 `/new` 轮换计数
data/agents/<agentId>/jobs.json               该智能体自己的定时任务（只有它自己看得到）
data/events.json                              渠道段「最近错误」用的事件环形缓冲（诊断用，不是状态页）
data/channels/<channel>/config.json             该渠道的通道级配置（enabled / 分片 / 单文件上限…）
data/channels/<channel>/bots.json               该渠道的 bot 列表（每个 bot 一行 = 某智能体在此渠道的那个账号；一个智能体最多一行）
data/channels/<channel>/accounts/<botId>/…      该账号自己的凭证与状态（微信：config/state/account/sync/delivered/sessions；Signal：config/state/delivered）
data/channels/<channel>/…                       渠道其余私有文件（rooms/session-ids/outbox/cache）
data/migrated.json                            旧渠道包一次性迁移标记（见 migrate.js）
```

* `roomKey = <agentId>|<channel>|<botId>|<peerKey>`；新会话 id = `plugin_sess_bot_<sha1(roomKey)[:16]>`，迁移过来的旧 id 保持映射（历史不断）。
* 智能体技能目录永远不碰 `agent/skills/**`；全局 `disabled.json` 对它不生效。
* 一个智能体在一个渠道最多一个 bot；一个 bot 只属于一个智能体（**多账号 = 多 bot**，不是账号池）。详见下节。

## 多账号 = 多 bot

「多账号」只表示**多个智能体各自的 bot 能在同一渠道共存**——不是「渠道里有一个账号池供挑选/复用」。每个智能体在每个渠道最多拥有一个自己的 bot（账号），界面与单账号渠道（telegram / qq / feishu）**同形**：

* **配对永远只配一个「新」账号**（微信扫码登录 / Signal 链机 QR）：没有已有账号列表、没有「可选用」、没有「添加账号」，也**看不见**其他智能体的账号；你只会看到自己那个 bot。
* **取消创建即清空**：关闭弹窗 / 取消 / 提前结束该次创建流程 → 该流程产生的 draft 记录 **连同它的凭证与数据目录一起清掉**，不留无人拥有的残留。
* **删除智能体 或 断开它的渠道** → 该 bot 的记录 + 凭证目录自动清空（`bots.json` 里那一行 + `accounts/<botId>/`）。
* **换绑 = 转移**：新智能体配对**已经属于旧智能体**的账号（同一 accountId / 同一手机号再扫一次）→ 这条 bot 记录**转移给新智能体**；旧智能体**自动失去该渠道连接、显示不在线、不再工作**（旧智能体本身不删）。后端按账号身份去重：同一身份在 `bots.json` 只允许一条记录，配对到已存在的身份返回既有 botId，由创建流程 adopt → `bind()` 的接管语义完成换绑。
* **残留记录**：盘上若存在「无人拥有」的历史记录（旧逻辑 / 旧版本留下的），**不做破坏性删除**（不静默删用户数据），但新界面**不再展示**它们；`backend` 仍按其自身 `enabled` 决定是否轮询。若之后要求「顺手清掉」，再加一次性迁移。

## 运行路径与宿主端口

```
入站 → bindings → 智能体 → ensureSessionDir → host.call('agentRun', { …, skillPaths })
```

`skillPaths` 由 `skillpaths.js` 计算：智能体自己的技能目录（减去它自己的 disabled.json）+（`reuseFatiaoSkills` 时）发条全局启用技能集。关闭复用且目录为空 = 本次运行没有技能（fail-closed，不回退全局集）。宿主端口 `RunAgentGoalOpts.skillPaths` 校验每个路径都在 dataRoot 内。

`extension.js`（PORT B）按 `sessionId → 上下文 → 智能体 → 渠道模块` 路由到渠道 hooks；系统提示拼装 = 产品模板 + 智能体身份 + 过程消息规则 + 自己的技能目录行 + **这个智能体自己的记忆（策略 + 已存条目）** +（仅当引导 pending）+ 渠道附录（附录在最后，是必须生效的操作约束）。找不到上下文 / 智能体 / 渠道 → 什么都不发（fail-closed）。

### 会话标题 = 智能体名字

每个渠道会话在左侧任务列表里的标题 = `<智能体名> · <渠道名>`（例：`微信 agent · 微信`、`工作助理 · 飞书`、`Telegram agent · Telegram`）。渠道名的语言跟随**该智能体自己创建时记录的 locale**（`agents.json` 的 `locale` 字段，`agents.js#normalizeAgent` 是唯一写入者）——在哪个语言的界面里建的，就一直用那个语言（zh → `微信`，其它语言 → `WeChat`）。

标题在四个时刻对齐，且每次都**再断言（re-assert）**，所以智能体名字永远压过任何其它写手：

* 会话在**第一条消息时物化**（`channels/registry.js#ensureSession`，`ensureSessionDir` 之后 best-effort 补一次）；
* **智能体改名**（页面 `agentsUpdate` 与聊天里的 `agent-update` 工具）→ 该智能体**所有**已知会话；
* **每轮 run 结束**（`extension.js` 的 `agent_settled`）→ 该会话再断言一次；
* **启动回填**（`backend.js`，主座位 `setDataRoot` / `app-ready`，每绑定只跑一次）→ 升级后把**旧对话一次性改名**。

宿主端口 = `setSessionTitle`（`host.call`，通用、幂等、**只改已存在的会话**：未知 / 已删 / 墓碑 id → `session not found`，绝不新建、绝不复活）。标题纯由 `sessiontitle.js` 合成（`<名> · <渠道名>`，上限 60 字符，一侧为空则只留另一侧）；渠道名从渠道模块自己的导出解析（`labelForBrand(brand, lang)` / `label`），只有模块缺失才回退到包内 `DEFAULT_LABELS`。回填以 `data/sessions.json` 为准（上限 2000 条会话上下文），所以**同名智能体会得到同名标题行**。任何一次标题写入失败都只是跳过，绝不影响 run / 创建 / 工具调用。

**每个智能体自己的长期记忆（`memory.js` + `data/agents/<agentId>/memory.json`）：** 所有内容按 **agentId** 存，不按 sessionId —— 同一个智能体的多个联系人共享它的记忆（像一个助理记得住所有对话），别的智能体、以及发条桌面会话永远读不到（注入只在渠道会话解析成功后才发生）。三个桶 `user` / `memory` / `failure` 各有字符预算（user 5000 / memory 5000 / failure 10000，单条 ≤1000），写满时工具会报「满了，先整理旧条目」。系统提示里注入摘要（上限 2000 字符，截断后写明还有几条并用 `agent-memory-search` 查）；写入走两条 agent-seat 工具。**自动学习**：每轮 run 结束时（`agent_settled`）若这一轮的用户+助手文本 ≥ 300 字符，用宿主一次性 LLM 端口（`completeOnce`）把对话提炼成 add/replace/remove 操作再落盘，每轮最多一次、整包串行（宿主每包在飞 LLM 有上限），失败/超时一律静默跳过——学习永远不会影响回复。内容落盘前过一遍扫描器（注入话术 / API key / JWT / 私钥一律拒收）。

**座位隔离（v9）：** `backend.js` 在主座位拥有渠道 runtime（网络连接 / 轮询）；沙箱 agent worker 会为 agent-seat 工具再加载一次同一个模块，但其 `app-ready` 一律不启停任何 runtime（worker 缺少 run 级端口，在那里轮询只会把「dispatch failed」发给真实用户）。worker 侧照常通过 `extension.js` 使用渠道模块（hooks / 媒体 / 进度）。

## 渠道适配器契约

见 `channels/CONTRACT.md`（冻结）。要点：

* `channels/<id>/index.js` 自发现（`channels/registry.js` 列目录，无共享清单）；
* `createRuntime(deps)` 无副作用；`start()/stop()` 拥有连接；`hooks` 只发送不监听；
* 渠道自己的设置放 `dataDir(channel)/config.json`；`options.json` 只有网关总开关；
* `filekey.js` / `qr.js` 是包根唯一共享副本，渠道不得再带一份；
* 每个渠道在 `ui/client.js` 里有一段 `// ── channel: <id> ──` 标记（自检会查）。

## 工具

* `send-file`（native）：把本机文件发回「当前会话所属渠道」。目标从运行上下文（`ctx.sessionId` → `data/sessions.json`）解析，绝不使用「最近一个聊天」；`dataRoot/agent` 下的文件一律拒发。
* `agent-update`（native, seat:agent）：把用户回的答案写进当前对话所属的智能体（`name` / `persona`（身份）/ `reuseFatiaoSkills`，只传回答了的字段）；agentId 由会话的引导记录解析（兜底：该渠道的绑定），写成功后引导标记 done，不再追问。
* `agent-memory`（native, seat:agent）：写当前对话所属智能体**自己**的记忆 —— `action` = add / replace / remove，`target` = user / memory / failure，replace/remove 需要 `old-text`（原文里唯一能定位的片段）。agentId 从 `ctx.sessionId` 解析（和 agent-update 同一条链），模型永远拿不到也传不进别的智能体的 id。
* `agent-memory-search`（native, seat:agent）：按关键词搜当前智能体自己的记忆（可选 `target` / `limit`），用于「是不是已经记过」和摘要被截断时读剩下的条目。
* `agent-cron`（native，**host 座位**（tools.json 不写 `seat` ⇒ 主进程 pack 实例，两种模式下都可用）：管理**当前对话这个智能体自己**的定时任务。`action` = list / get / create / update / delete / enable / disable / run；`create` 需要 `prompt` + `schedule-kind`（`interval`+`every-minutes` / `daily`+`at` / `weekly`+`days`(CSV,0=周日)+`at` / `once`+`once-at` ISO8601），其余 action 需要 `job-id`。参数是**扁平 kebab-case**（同 automation 的 `job` 工具，camelCase/snake_case 也认）。agentId 一律从 `ctx.sessionId`（`data/sessions.json`）解析，**永远不接受模型传 id**；`target` 直接抄当前会话（channel/botId/peerKey/chatId/messageThreadId/chatType），所以「结果发回哪里」用户不需要说、也改不了。`run` = 立刻在本对话里跑一次，**fire-and-forget**（一次 run 几分钟，await 会把模型这一轮挂死）。

页面（PORT A）只提供 `agentCron({agentId, op:'list'|'toggle'|'remove'|'run', jobId?})`：列表带 `scheduleText`（zh）+ `scheduleTextEn`（en，UI 按 `uiLang()` 选）、`nextRunAt`、`lastStatus`、`channel`；**不返回** `peerKey`/`chatId`/`roomKey`/`target`（回复地址不出后端，同 `agentMemory` 隐藏 `room`）。页面不提供新建表单 —— 任务由聊天创建。

## 每个智能体自己的定时任务（v14，纯插件 cron）

* **存储 = `data/agents/<agentId>/jobs.json`**（`cron.js`，`{version:1,nextNum,jobs:[…]}`，原子写；id `c<n>` 只增不复用；`MAX_JOBS_PER_AGENT=20`、`RUNS_HISTORY=20`、`prompt ≤4000`）。**按 agentId 隔离**：别的智能体、以及发条桌面会话永远看不到、也改不到（工具解析出的 agentId 决定文件；agent 被删除时目录随 `rmSync` 一起消失）。
* **触发 = 包自己的 tick**：`backend.js` 在 `app-ready`/`plugin-enabled` 上 `startCron()`（30s、`unref()`、主座位 only），`before-quit`/`plugin-disabled` 与 disposer 上 `stopCron()`。**不声明 `capabilities.schedule`**（那个门早就是死的残留），也没有宿主的调度器参与。
* **到期规则（`cron.js` 是唯一实现，tick 只调用）**：`interval` 从 `lastRunAt`（新建时 = 创建时刻，所以第一次触发是「一个完整间隔之后」）算周期；`daily`/`weekly` 用**本地墙钟**；`once` 存 ISO 瞬间，跑完自动停用。错过窗口：daily/weekly 超过 `GRACE_MS`（1h）、once 超过 `ONCE_GRACE_MS`（24h）只记**一条** `skipped`（「错过了触发时间，已跳过」）不补跑；interval 的宽限就是它自己的间隔（睡一夜醒来仍会跑一次，不会雪崩）。同一个 job 同一时刻只允许一次在飞（`cronFiring`），触发后 `lastRunAt` 前移，所以同一次到期不会重复执行。
* **发回渠道是复用的，不是新通道**：tick 用 `roomKeyFor(agentId, channel, botId, peerKey)` → `sessionIdFor(...)` 取**该对话自己的 sticky 会话**，`rememberSessionId` 处理 tombstone 重绑，再走 `deps.runAgent({sessionId, goal, agent, room})` —— 与入站消息完全同一条路。于是 `extension.js` 照常把这一轮的助手文本路由到该渠道的 `agentSettled`，**适配器本来就负责把最终回复发出去**：包不需要新的出站 API，也不违反「渠道不主动发消息」（这条 run 是用户自己定的任务触发的，reply 走的是既有回复管道）。
* **定时那一轮的提示词**：`scheduledGoal()` 拼一个确定性的双语标记（`定时任务触发：<prompt>` + 「回复会自动发回原来的聊天，不要反问/不要先确认」+ 英文同义句）。因为会话 id 不变，这一轮仍然拿到该智能体的身份、过程消息档位、它自己的技能目录、它自己的记忆和渠道附录 —— 是完整的 agent turn，不是一次性补全。
* **fail-closed**：绑定不存在、或绑定的渠道/bot 与 `target` 不一致（用户换绑/解绑过）→ 不跑，只记 `skipped`「渠道已解绑，未执行」；该渠道没加载或**被关掉**（渠道级开关关着时适配器本来也发不出去）→ 不跑，记 `skipped`「渠道已关闭，未执行」；agent 被删 → 任务随目录消失；包停用/主进程没起 → 不 tick。`agentRun` 返回 `ok:false` 记 `fail` 并保留 message。
* **UI**：智能体编辑页「定时任务 · N 条」区块（`CronSection`），无任务时整块不渲染；每行 = 名字（或 prompt 首行）+ 日程文本 + 下次/上次 + 状态，操作为 启用/停用、立即执行、删除（Popconfirm 二次确认，同「清空记忆」）。
* **`__cron` 测试缝**（`{tick,start,stop,fire,setNow,resetNow}`）：cron 路径里所有时钟都走模块级 `nowFn`，自检可以注入时钟精确驱动到期/错过判定，不必真等 30 秒。

页面（PORT A）只提供 `agentMemory({agentId, op:'list'|'clear'})`：条目由聊天写入，编辑页只显示一**行**计数（`记忆 · N 条`，取 `count`，不渲染条目内容、不给逐条操作）＋ 计数非零时的「清空记忆」按钮（Popconfirm 二次确认）。`list` 的响应仍带 `entries`（不含 `room`，避免把对方标识带进 UI），页面当前不使用它——以后要恢复明细不必改后端。

## 自检

```
node apps/desktop/resources/plugins/agent-bot/agents.selfcheck.mjs
node apps/desktop/resources/plugins/agent-bot/bindings.selfcheck.mjs
node apps/desktop/resources/plugins/agent-bot/onboarding.selfcheck.mjs
node apps/desktop/resources/plugins/agent-bot/sessionmap-core.selfcheck.mjs
node apps/desktop/resources/plugins/agent-bot/sessiontitle.selfcheck.mjs
node apps/desktop/resources/plugins/agent-bot/skillpaths.selfcheck.mjs
node apps/desktop/resources/plugins/agent-bot/memory.selfcheck.mjs
node apps/desktop/resources/plugins/agent-bot/cron.selfcheck.mjs
node apps/desktop/resources/plugins/agent-bot/cronDelivery.selfcheck.mjs
node apps/desktop/resources/plugins/agent-bot/routing.selfcheck.mjs
node apps/desktop/resources/plugins/agent-bot/backend.selfcheck.mjs
node apps/desktop/resources/plugins/agent-bot/seat.selfcheck.mjs
node apps/desktop/resources/plugins/agent-bot/migrate.selfcheck.mjs
node apps/desktop/resources/plugins/agent-bot/extension.selfcheck.mjs
node apps/desktop/resources/plugins/agent-bot/channels/registry.selfcheck.mjs
node apps/desktop/resources/plugins/agent-bot/ui/ui.selfcheck.mjs
node apps/desktop/resources/plugins/agent-bot/channels/<channel>/*.selfcheck.mjs
```

全部离线（假 transport / stub hostCall / 临时目录），不碰真实 dataRoot、不发网络请求。

## 迁移

`migrate.js` 把五个旧渠道包的数据搬进本插件：**每个旧机器人一个智能体**（名字带序号）、保留 sticky 会话 id、删旧包 + 写墓碑 + 清 `chrome.json` pins；`migrated.json` 记版本，带 v1 标记的安装跑一次「拆分」补丁（v1 把多机器人绑在同一 agent 上，违反一 agent 一渠道）。全部幂等。
