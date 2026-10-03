# 手机号（agent-phone）

用你自己的 Twilio 手机号收发短信、拨打电话。**不经过任何服务器，也不需要公网地址** —— 所有调用都是本机直接请求 Twilio。

## 能做什么

- **发短信**：给任意手机号发一条短信（长短信会拆段，超过配置的段数会被拒绝）。
- **收短信**：**按需去 Twilio 查一次**（插件不做后台轮询）——你说「看看有没有新短信」、页面点一下刷新、或者让 Fatiao 定时来查，它才会去上游取；取回来的记录在本机，可以按号码、方向、时间筛选。
- **等验证码**：`wait-code` 会盯着新来的短信，把匹配到的验证码取出来返回（默认等 90 秒，可到 300 秒）。这是它自己的一次等待（约 30 秒一次地查），不是后台轮询。
- **打电话 · 播报**：接通后念一段你写的话再挂断（通知、确认、催办这类）。
- **打电话 · 回铃转接**：先拨你自己的手机，你接起来之后再接通对方；对方看到的来电显示是这个号码。真人对真人，agent 不在线也不会断。
- **通话录音**：默认开，录完存在本机，页面上一键用系统播放器打开。开启时通话开头会自动播报「本通话会被录音」。
- **多个号码**：一个 Twilio 账号下的号码可以全部加进号码池，指定默认号，也可以每次调用时指定用哪个号；每个号码单独记录、单独统计。

## 第一次怎么配

1. 在「插件 → 手机号」的页面里，把 Twilio 控制台首页的 **Account SID** 和 **Auth Token** 分别填进两个输入框（不是一整段粘贴：SID 框是明文、Auth Token 框是密码框），点「连接」→ 保存后立刻验证，并显示账号名和余额。
   - 用 API Key 也行：上面填 Account SID，Auth Token 那栏填 `SK 开头:密钥`。
   - 已经保存过之后，Auth Token 框留空表示「不修改」；只有 SID 框会用已保存的值预先填好。
2. 打开「手机号」页面 → 「从 Twilio 拉取号码」→ 把你想要的号码加进号码池。
3. 需要回铃转接的号码，填上「我的手机」。

## 注意

- **试用账号**只能给你在 Twilio 里验证过的手机号发短信/打电话，而且短信会带试用前缀；升级后才没有这些限制。
- **费用**：短信按段计费，语音按分钟计费。本插件不做消费闸门（这是产品决定，不是遗漏）：模型可以自己决定给谁发、给谁打。记录页能按号码看到条数、时长和上游返回的费用字段，用来自查。
- **没有「检查间隔」这个设置**：插件不会自己在后台定时查短信（一期就这个决定）。需要及时收到时，让 Fatiao 建一个定时任务来查，例如「每 5 分钟看一次手机号插件里有没有新短信，有就告诉我」。
- **短信模板/报备**：这是 Twilio 账号侧的事，跟本插件无关。美国号码给别人发短信需要完成 A2P 10DLC 注册，否则会被过滤/拦截。
- **美国长号发美国短信需要 A2P 10DLC 注册（真实机器上验证过）**：美国本地长号（long code）在完成 A2P 10DLC 的 brand + campaign 注册前，发往美国号码的短信会被运营商拦截，Twilio 记成 `undelivered`、`error_code=30034`、`error_message=null`。注册是 Twilio 控制台里的事，**不是本插件的 bug**。语音通话不受影响。为了让这种失败说得清：只要 Twilio 给了 error_code，记录里的原因就不会是空的 —— 优先用上游原文，否则用该错误码的说明（30034 会写明是 A2P 10DLC 拦截；30006 座机/无法接通；30007 被当成垃圾短信过滤）。

## 语言 / locale

- 所有用户可见文案都跟随 **应用当前的语言**（中文 zh / 英文 en，其它语言回落到英文）。文案集中在 `locales.json`（键是裸的 `nav.*` / `creds.*` / `numbers.*` / `records.*` / `diag.*` / `notice.*` / `err.*` / `twilio.*`），页面由宿主通过 `ctx.t('plugin.agent-phone.<key>')` 取，宿主用 `plugin.json` 的 `i18n` brick 注册。
- **后端（backend.js / config.js / numbers.js / twiml.js / providers/twilio.js）没有翻译器、也拿不到宿主语言**：页面每次调用服务都会把当前语言放进 `args.locale`；后端记住它、落盘到 `<数据目录>/agent/plugins/agent-phone/data/locale.json`，下次启动读回来。没有任何一次上报过时按 `en` 兜底。
- 通话开头会念的那句「本通话会被录音。」也跟随语言：拨号时后端把当前语言传给 TwiML 生成。

## 明确做不到的（一期范围）

- **别人打这个号码进来**：处理来电必须有一个平台能回调的公网地址，本插件没有、也不打算有。
- **通话过程中的交互**：对方按了哪个键、听对方说什么再决定下一步、中途改接给别人 —— 这些都要平台把按键/事件推给我们，同样需要公网地址。目前的通话都是在拨出前就把「要做什么」定死的。
- **录音自动转文字**：需要另外的语音识别服务（打包的 whisper 属于别的插件，包与包之间不能互相调用）。录音文件本身可以直接播放/下载。

## 数据放在哪

`<数据目录>/agent/plugins/agent-phone/`：

- `config.json` — 由应用写入的配置（凭证在这里，只在本机）
- `data/numbers.json` — 号码池
- `data/log.json` — 短信与通话记录（按配置的天数自动清理）
- `data/locale.json` — 最近一次由页面上报的语言（后端记住/读回，默认 `en`）
- `data/recordings/` — 通话录音（mp3）

点「清除配置」会连本机数据一起清 —— 号码池 `data/numbers.json`（编号重置到 `n1`）、`data/log.json` 记录与 `lastPollAt`、`data/recordings/`、`data/backfill.json`，且不可恢复；`data/locale.json` 只记语言偏好，不属于账号数据，不清。

## 开发者备忘

- 卡片（详情页）：`phoneStatus.options` 下发三项设置（含双语标签/当前值/上下限），`phoneSaveOptions({patch})` 单项保存。
- 工具（模型面）：`plugin.agent-phone.sms`、`plugin.agent-phone.call`、`plugin.agent-phone.numbers`（宿主的命名空间是点号；宿主座位执行，参数是扁平标量）。
- 页面（人面）：完整页面注册在 `shell.main.plugin` 座位，详情页里的卡片注册在 `plugin.config` 座位 —— **因为注册了 `plugin.config`，宿主就不再渲染 options.json 的通用表单**（`PluginConfigPage.tsx` 的 `!hasConfigSeat` 分支），所以配置项的输入控件必须由本包自己的 UI 提供：卡片里直接渲染了「播报音色 / 通话录音 / 记录保留天数」三项（标签、选项、上下限全部从 `options.json` + `config.js` 读，保存走 `phoneSaveOptions`，只 patch 改动的那一个键、绝不碰凭证）；只有「单条短信最大段数」仍是手改 `config.json`（进阶项）。
- **凭证项不得标 `required`**：`options.json` 里 `account-sid` / `auth-token` 是凭证，「清除配置」按钮要把它们写回空串 —— 而宿主的 `pluginsStore.setPluginConfig` 对声明了 `required` 的选项遇到空值会抛 `Option <key> is required`，标了就等于让这个按钮永远失败（表现为「清除配置失败」）。凭证的形状校验一直归本包（`config.js` 的 `validateAccountSid` / `validateAuthToken`，空凭证时 `credentialsOf` 返回 `null` 拒绝外呼，所以清空是安全的）。**清除顺序是先写宿主（凭证/设置）成功后才动本机数据，失败则本机数据一个字节不动**。
- **两个面各管一段（人面）**：`plugin.config` 的卡片 = 配置面（凭证两框 + 账号/余额/试用 + 「获取」+ 「打开/购买」+ 设置三项），`shell.main.plugin` 的完整页面 = 工作面（号码池 + 记录 + 上次检查 + 「返回」）；页面里点「返回」用 `fatiao:open-plugin-config {pluginId}` 回到卡片。没有凭证时卡片的主按钮就是「购买」（打开虚拟商买号页），页面上则只提示回上一页去填。
- **页面的信息密度**：同一屏里不重复说同一句话 —— 失败记录只显示一行短标签（`reason.short.<code>`，中英各一套），完整解释点「详情」展开；「刷新」全页只有一个（记录卡那个，语义 = 去上游查一次）；号码行的能力标签只在**缺失**时出现（`无短信` / `无语音`）；`停用 / 我的手机 / 移除` 收进「更多」里。
- **记录行是两行**：① 时间 + 费用 + 收发标志（Tag，未读另有红标）—— 顺序按用户要求「费用在时间的后面」：`10/1/2026, 9:37:28 PM` · `费用 0.0075 美元` · `发`；② `我们的号 → 对方号` + 上游原始状态词（`received`/`delivered`/`undelivered`…，通话另带「时长 Ns」）。费用来自 Twilio 的**负数字符串**（`-0.00750`），显示时取绝对值、去掉尾零（`fmtPrice`），货币写「美元」而不是裸 `USD`；价格为 0 也照样显示（失败的发送费用为 0，是有信息量的），缺值就省略这一段（第一行只剩时间 + 收发标志）。每行是一个 `Space`，**必须显式带 `display: flex`**：antd 的 `Space` 默认 `inline-flex`，兄弟节点会并排成一行 —— 这就是「还是没换行」的根因，jsdom 不做布局，看不出来，只能靠真浏览器量或钉 style。
- **历史回填（自动，无按键）**：记录账本只在本机（`data/records.json`），所以新设备/新 profile 的账本是空的；增量轮询只看最近一天。每次刷新（页面、`sms action:'inbox'`、`wait-code` 之后的检查都走同一条 `fetchNow`）在增量之后**再往回走一页**上游历史：一页 200 条、用 Twilio 的 `PageToken` 游标接着上一页继续（**不能用日期游标** —— `DateSent` 是「天」粒度，用日期重问会拿到同一页并静默漏掉边界那天剩下的部分），直到触到「记录保留天数」的下界或上游没有更早的为止。游标存在 `data/backfill.json`（每号一份：`{token, floorDays, exhausted}`）；`exhausted && floorDays === keepDays` 时直接跳过，不再白问上游；把保留天数改大就会重新往回走。**新机器第一次刷新最多走 5 页**（尽快把账本填满），之后每次 1 页。回填进来的行 `read: true`（一页旧历史不该点亮未读角标）。面板在记录卡末尾显示一行「已回填到 … · 目标 N 天」（`records.historyBackfill` / 完成时 `records.historyComplete`「历史（N 天内）」）。
- **播报音色 = 语言 → 音色 两级选择**：`config.js` 里 `VOICE_ROWS` 是 Twilio（Amazon Polly）音色表的快照（140 个音色 / 38 个语言地区，来自官方文档的 "Available voices and languages"），它负责**校验**（手改 `config.json` 写成 `Polly.Hans` 也认，`<Say>` 的 `language` 由它推导）；`PICKER_VOICES` 是**选择器展示的主流子集**（17 个常用语言 / 46 个音色，每个语言 1–4 个代表音色），卡片按「语言 → 音色」两级下拉呈现。旧值（`zh-female` 等）通过 `VOICE_ALIASES` 映射到规范音色，`voiceCatalog().current` 因此总能把旧配置落到正确的语言上。注意：**音色决定说话语言**，所以给 `call` 的播报内容要用同一种语言写；中文（普通话）Polly 只有女声 Zhiyu，男声那个是 Google 的 `Google.cmn-CN-Wavenet-B`，属于遗留项、也在选择器里。
- **按钮用图标**：宿主只给 `React + antd`（不含图标库），所以图标是包内联的 SVG（`mkIcon` + 一组 `*Icon`），每个纯图标按钮都带 `title`（取自它原来的文案键）和 `aria-label`；两字中文按钮在 antd 下会显示成「打 开」这种带空格的形态，这是宿主的全局行为。两个面都是 `height:100% + overflowY:auto` 的滚动容器（与其它包的写法一致）。
- **按需检查（无定时器）**：`backend.js` 里没有 `setInterval`，也没有常驻的 `setTimeout` 链；唯一的定时器是 `wait-code` 等待时用的 `sleep()`。真正去上游取数据的只有 `fetchNow()`，由三个入口触发：`sms` 工具的 `inbox` / `wait-code`（经 `fetchNow`/自身等待）、页面记录卡的刷新（`phoneRecords` 服务）。所以日历上不会有「插件在背后查我」的行为。
- 本机自检：`node apps/desktop/scripts/pluginPacks.selfcheck.mjs`；包自检：`ui.selfcheck.mjs`（客户端静态闸）/ `config` / `numbers` / `twilio` / `backend`。**`ui.selfcheck.mjs` 是为「改名漏改只在运行时炸」这类 bug 建的**：`ui/client.js` 是只带 `React + antd` 求值的字符串，`{ provider }` 忘了跟着改 `providerName` 时语法合法、fixture 也未必走到那个分支，只有在真机上点进空号码池才会 `provider is not defined` + 「entry crashed」。它静态检查：组件只声明一次、每个简写 `{ ident }` 都有真正的声明、**每个被调用的名字都有定义**（onClick 里引用一个已被删掉的函数时页面照常渲染、按钮点了毫无反应，控制台里才有 ReferenceError —— 这一条就是为它加的）、语言包两向对齐（用到的键必须在 zh/en，zh 的键也必须真的被某个翻译调用用到，运行时拼的键族在前缀白名单里登记）。
- i18n：`plugin.json` 的 `i18n` brick + `locales.json`（键裸写，宿主加 `plugin.agent-phone.` 前缀）；页面用 `ctx.t('plugin.agent-phone.<key>', 英文兜底)`，后端读同一份 `locales.json`，通过 `i18n.js` 的 `t(key, params, locale)` 取文。新增文案时 zh 和 en 都要写，占位符（`{name}`）两边一致 —— `config.selfcheck.mjs` 会校验目录完整性、双语齐全和占位符一致。
- 想在没有凭证的情况下跑通全流程：`FATIAO_PHONE_PROVIDER=mock`（见 `providers/mock.js`，页面里还有 `phoneMockInject` 服务可以塞一条「收到的短信」）。
