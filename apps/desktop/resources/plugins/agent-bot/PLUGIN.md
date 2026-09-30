# 养龙虾 / Agents（agent-bot）

一个插件同时做两件事：

1. **智能体管理** —— 建智能体（名字、身份、专属技能目录、是否复用全局技能、过程消息档位）；
2. **渠道网关** —— 微信 / Telegram / QQ / 飞书（含 Lark 品牌）/ Signal 的机器人，从旧的五个渠道包迁入。

流程（v7/v9）：在页面里选一个渠道并完成凭证/扫码配对 → 配对就绪后建智能体（名字 = 渠道名 + agent，身份空、复用全局技能）并绑定该渠道 → 对方在渠道里发来第一条消息后，智能体一条一条地问（名字 / 身份 / 是否复用全局技能），回答由 `agent-update` 落盘、下一轮问下一个问题；不回就一直是默认值。**没有任何渠道会主动发消息。** 面向用户的文案不报剩余问题数（没有 1/3 之类）。左栏只有一个入口「养龙虾」，页面是插件整页（`shell.main.plugin`）。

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
data/events.json                              渠道段「最近错误」用的事件环形缓冲（诊断用，不是状态页）
data/channels/<channel>/…                     各渠道自己的 bots/rooms/session-ids/outbox/cache
data/migrated.json                            旧渠道包一次性迁移标记（见 migrate.js）
```

* `roomKey = <agentId>|<channel>|<botId>|<peerKey>`；新会话 id = `plugin_sess_bot_<sha1(roomKey)[:16]>`，迁移过来的旧 id 保持映射（历史不断）。
* 智能体技能目录永远不碰 `agent/skills/**`；全局 `disabled.json` 对它不生效。
* 一个智能体只有一个渠道（一个机器人）；一个机器人只属于一个智能体。

## 运行路径与宿主端口

```
入站 → bindings → 智能体 → ensureSessionDir → host.call('agentRun', { …, skillPaths })
```

`skillPaths` 由 `skillpaths.js` 计算：智能体自己的技能目录（减去它自己的 disabled.json）+（`reuseFatiaoSkills` 时）发条全局启用技能集。关闭复用且目录为空 = 本次运行没有技能（fail-closed，不回退全局集）。宿主端口 `RunAgentGoalOpts.skillPaths` 校验每个路径都在 dataRoot 内。

`extension.js`（PORT B）按 `sessionId → 上下文 → 智能体 → 渠道模块` 路由到渠道 hooks；系统提示拼装 = 产品模板 + 智能体身份 + 过程消息规则 + 自己的技能目录行 + **这个智能体自己的记忆（策略 + 已存条目）** +（仅当引导 pending）+ 渠道附录（附录在最后，是必须生效的操作约束）。找不到上下文 / 智能体 / 渠道 → 什么都不发（fail-closed）。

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

页面（PORT A）只提供 `agentMemory({agentId, op:'list'|'clear'})`：条目由聊天写入，编辑页只显示一**行**计数（`记忆 · N 条`，取 `count`，不渲染条目内容、不给逐条操作）＋ 计数非零时的「清空记忆」按钮（Popconfirm 二次确认）。`list` 的响应仍带 `entries`（不含 `room`，避免把对方标识带进 UI），页面当前不使用它——以后要恢复明细不必改后端。

## 自检

```
node apps/desktop/resources/plugins/agent-bot/agents.selfcheck.mjs
node apps/desktop/resources/plugins/agent-bot/bindings.selfcheck.mjs
node apps/desktop/resources/plugins/agent-bot/onboarding.selfcheck.mjs
node apps/desktop/resources/plugins/agent-bot/sessionmap-core.selfcheck.mjs
node apps/desktop/resources/plugins/agent-bot/skillpaths.selfcheck.mjs
node apps/desktop/resources/plugins/agent-bot/memory.selfcheck.mjs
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
