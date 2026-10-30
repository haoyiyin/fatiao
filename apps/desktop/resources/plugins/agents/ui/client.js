// agents/ui/client.js — the 养龙虾 / Agents page.
//
// Pure plugin UI, wrapped by the host with `new Function('React','antd', source)`:
// React and antd arrive as closure symbols, everything else comes through ctx:
//   { slots, t, chrome, config, assets, fatiao, settings, host: { call }, net }
// antd's icon package is NOT injected — every glyph below is inline SVG or text.
//
// v7 shape: the page is TWO views.
//   LIST — every agent on its own full-width row (name + channel badge + status
//          dot + pencil + trash). Clicking a row (or the pencil) opens EDIT;
//          an empty list renders NOTHING (the header button is the affordance).
//   EDIT — the single-page editor (name / persona / reuse / 过程消息) with the
//          agent's own memory block (read-only + 清空记忆) and its channel block
//          directly underneath, plus 「← 返回」 top-left.
//
// Creating = the 「创建智能体」 MODAL, channel FIRST and agent LAST:
//   1. pick one of the five channels (feishu and Lark are two entries). Every
//      channel is MULTI-ACCOUNT: nothing is ever greyed out for being "owned".
//   2. the SAME modal shows that channel's pairing/credential panel with NO
//      agent (agent: null). The panel talks to the channel; the channel writes
//      its own bot/account record and nothing is bound yet.
//   3. the moment the channel reports ready the page calls
//      agentCreateWithChannel({channel, brand?, locale, botId?}) — the name is
//      `<channel label> agent`, the persona is empty, reuse is on — then shows
//      the success line, drops the QR and closes on 完成. Dismissing earlier
//      creates NOTHING (no half-configured agent) AND drops the channel-side
//      draft record the pairing just wrote, so no unowned account is left
//      behind. The page never navigates to the edit view from this flow.
//
// 「多账号」 = one bot per agent, NOT a pool: every channel keeps one record per
// agent, the panel only ever renders THIS agent's own record, and pairing always
// produces a NEW one. Picking 微信 / Signal in the create flow therefore shows a
// single scan-to-pair entry — never a list of existing accounts to reuse.
// The three onboarding questions are asked by the agent itself, ONE per turn,
// once the user messages it: no channel ever sends the first message, and no
// panel promises it will (the post-pair line just points at the channel).
//
// Every channel panel keeps the same shape: the primary action (scan / connect /
// token) is the only thing visible by default; a collapsed 「手动填写」 layer
// (credentials) and a collapsed 「高级」 layer (allowlist, policies, chunking,
// delays, size limits, baseUrl, runtime) hold everything else.
//
// Registers three seats, all with id === 'agents':
//   shell.nav.item     — sidebar entry (gated by the manifest pin), robot glyph
//   shell.main.plugin  — the full page
//   plugin.config      — a card that opens the page
//
// Everything persistent goes through PORT A services on the pack backend:
//   agentsList | agentsAdd | agentsUpdate | agentsRemove
//   bindingsList (read-only) | channelSet({agentId, channel}) | channelClear({agentId})
//   agentCreateWithChannel({channel, brand, locale}) | agentOnboardStart({agentId, locale})
//   status | channelCall({channel, method, args})
//   agentMemory({agentId, op}) — the selected agent's memory: op 'list' reads it
//   (entries are written by chatting with the agent), op 'clear' wipes it.
//   agentCron({agentId, op, jobId?}) — one agent's OWN scheduled tasks: op 'list'
//   reads them (jobs are created by chatting with the agent, never here),
//   'toggle' flips enabled, 'remove' deletes, 'run' fires now. The block renders
//   only when the agent has jobs; the delivery target never reaches the page.
// skillsAdd / bindingsAdd / bindingsRemove no longer exist — own skills are
// created BY CHATTING with the agent, channels are bound by channelSet.
//
// Channel status/diagnostic events carry a SHORT reason code (not-allowed,
// group-policy, unbound-bot, bot-disabled, channel-off, stale-event, run-failed,
// pair-expired). This file renders it through the `reason.<code>` copy table
// (unknown codes show verbatim) and offers 允许 TA for a `denied` sender by
// calling the channel's botsAllowPeer. A `not-allowed` drop is NOT an error: it
// never renders under 最近错误, only as the denied hint line.
//
// The channel panels are ONE file on purpose (the loader forbids imports); each
// channel keeps a `// ── channel: <id> ──` section marker and talks to its own
// adapter only through `channelCall(<id>, <method>, args)`. The agent's channel
// is its single bot record: editing means botsUpdate({botId, patch}).
//
// Copy policy (same as the rest of the product): Chinese for zh locales, English
// otherwise. No internal words in user-facing copy.

return (ctx) => {
  const h = React.createElement
  const { slots, t, chrome, settings } = ctx
  const host = ctx.host || null

  const Text = antd.Typography ? antd.Typography.Text : 'span'
  const Title = antd.Typography && antd.Typography.Title ? antd.Typography.Title : 'h5'
  const Btn = antd.Button
  const Input = antd.Input || 'input'
  const TextArea = antd.Input && antd.Input.TextArea ? antd.Input.TextArea : 'textarea'
  const Password = (antd.Input && antd.Input.Password) || 'input'
  const InputNumber = antd.InputNumber || 'input'
  const Switch = antd.Switch || 'input'
  const Select = antd.Select || 'select'
  const Popconfirm = antd.Popconfirm || 'span'
  const Tag = antd.Tag || 'span'
  const Space = antd.Space || 'div'
  const Card = antd.Card || 'div'
  const Alert = antd.Alert || 'div'
  const Progress = antd.Progress || 'span'
  const Modal = antd.Modal || 'div'
  const Collapse = antd.Collapse || 'div'
  const CollapsePanel = (antd.Collapse && antd.Collapse.Panel) || 'div'
  const Radio = antd.Radio || { Group: 'div', Button: 'button' }

  // ── copy table (agent level; each channel section merges its own keys) ────

  const COPY = {
    zh: {
      'nav.title': '养龙虾',
      'page.title': '养龙虾',
      'page.subtitle': '创建你的本地智能体，随时随地联系Fatiao。',
      'list.heading': '智能体',
      'list.add': '创建智能体',
      'list.full': '数量已达上限，先删一个再新建。',
      'list.none': '未绑定渠道',
      'list.delete': '删除',
      'list.edit': '编辑',
      'list.back': '← 返回',
      'list.deleteConfirm': '删除这个智能体？它自己的技能目录会被删除，绑定的渠道会解除绑定。',
      'list.unnamed': '未命名',
      'create.pick': '选一个要连接的渠道',
      'create.pickHint': '选一个渠道，在这里完成扫码或填写凭证，它就能收发消息。',
      'create.wait': '把下面这个渠道配好，连通后就会创建智能体。',
      'create.creating': '正在创建智能体…',
      'create.success': '智能体「{name}」已创建',
      'create.failed': '创建失败，没有创建任何东西。',
      'create.retry': '重试',
      'create.done': '完成',
      'pair.go': '快去 {channel} 联系 Fatiao 吧，它会接着问你几个问题。',
      'common.ok': '确定',
      'common.cancel': '取消',
      'basic.name': '名字',
      'basic.persona': '身份（加到灵魂末尾，只对这个智能体生效）',
      'basic.personaPlaceholder': '例如：你是「小发」，说话简短、直接给结论，不寒暄。',
      'basic.reuse': '复用全局技能',
      'basic.reuseHint': '打开后，这个智能体也能用整个应用的技能；关掉则只用它自己的技能目录（目录为空就是没有技能）。',
      'basic.progress': '过程消息',
      'basic.progress.off': '只发最终回复',
      'basic.progress.chat': '只发进度',
      'basic.progress.verbose': '详细（每步）',
      'basic.progressHint': '工具在跑时是否在聊天里显示进度；「详细」连中间叙述和每个工具都会发。',
      'basic.save': '保存',
      'basic.saved': '已保存',
      'mem.title': '记忆',
      'mem.count': '{n} 条',
      'mem.clear': '清空记忆',
      'mem.clearConfirm': '清空这个智能体的记忆？它自己写下的内容会全部删掉，之后重新积累。',
      'cron.title': '定时任务',
      'cron.count': '{n} 条',
      'cron.untitled': '未命名任务',
      'cron.next': '下次',
      'cron.last': '上次',
      'cron.never': '未运行',
      'cron.enable': '启用',
      'cron.disable': '停用',
      'cron.run': '立即执行',
      'cron.delete': '删除',
      'cron.deleteConfirm': '删除这个定时任务？删掉后就不会再触发，已经积累的执行记录也会一起清除。',
      'cron.status.ok': '成功',
      'cron.status.fail': '失败',
      'cron.status.skipped': '已跳过',
      'cron.status.running': '执行中',
      'ch.pick': '选择渠道',
      'ch.hint': '一个智能体绑一个渠道：选中它，再把下面的凭证填完或扫码。这个渠道收到的消息由这个智能体回答。',
      'ch.advanced': '高级',
      'ch.credentials': '手动填写 / 已有凭证',
      'ch.denied': '有陌生人来消息，已拦下',
      'ch.allow': '允许 TA',
      'reason.not-allowed': '对方不在白名单，点「允许 TA」即可加入',
      'reason.group-policy': '群聊策略不允许这条消息，已忽略',
      'reason.unbound-bot': '这个机器人还没有绑定智能体',
      'reason.bot-disabled': '机器人已停用',
      'reason.channel-off': '渠道已关闭',
      'reason.stale-event': '过期消息，已跳过',
      'reason.run-failed': '这次回复没有跑完',
      'reason.pair-expired': '二维码已过期，重新生成即可',
      'reason.bot-taken': '这个账号已改由别的智能体使用，原智能体显示不在线',
      'ch.switched': '已换到新渠道，原渠道已解绑。',
      'ch.clear': '移除渠道',
      'ch.clearConfirm': '移除这个渠道？连接和配置会一起清除，之后要重新连接才能再用。',
      'ch.personaNote': '身份和过程消息由这个智能体统一设置，机器人不用单独填。',
      'ch.lastError': '最近错误',
      'ch.dmPolicy': '私聊策略',
      'ch.dmPolicy.allowlist': '仅白名单',
      'ch.dmPolicy.open': '不限制',
      'ch.groupPolicy': '群聊策略',
      'ch.groupPolicy.mention': '仅 @ 机器人',
      'ch.groupPolicy.all': '所有消息',
      'ch.groupPolicy.off': '不处理群聊',
      'ch.allowlist': '白名单',
      'ch.allowlistHint': '每行一个，留空表示谁都不允许。',
      'ch.allowlistEmpty': '白名单是空的：现在谁都不能私聊它。把你的 id 填进来，或把私聊策略改成「所有人」。',
      'ch.chunkChars': '文本分片长度',
      'ch.chunkDelayMs': '分片间隔(毫秒)',
      'ch.maxFileMB': '单文件上限(MB)',
      'ch.save': '保存',
      'ch.cancel': '取消',
      'ch.test': '验证',
      'ch.reconnect': '重连',
      'ch.enable': '启用',
      'state.disabled': '已停用',
      'state.offline': '未连接',
      'state.connected': '已连接',
      'state.error': '连接异常',
      'config.title': '养龙虾 / Agents',
      'config.body': '智能体和渠道绑定都在「养龙虾」页面里管理。',
      'config.open': '打开养龙虾',
      'channel.err.E_BOT_LABEL': '请先给这个机器人起个名字',
      'channel.err.E_BOT_TOKEN': '机器人令牌格式不对，应该像 123456789:AA… （在 @BotFather 里复制）',
      'channel.err.E_BOT_TOKEN_DUPLICATE': '这个令牌已经在列表里了：同一个机器人只能挂一个连接',
      'channel.err.E_BOT_NOT_FOUND': '机器人不存在：{arg}',
      'error.host': '设置接口不可用，请重启应用后再试。',
    },
    en: {
      'nav.title': 'Agents',
      'page.title': 'Agents',
      'page.subtitle': 'Create a local agent and reach Fatiao anywhere.',
      'list.heading': 'Agents',
      'list.add': 'Create agent',
      'list.full': 'You have reached the limit — delete one first.',
      'list.none': 'No channel bound',
      'list.delete': 'Delete',
      'list.edit': 'Edit',
      'list.back': '← Back',
      'list.deleteConfirm': 'Delete this agent? Its own skill directory is removed and its channel is unbound.',
      'list.unnamed': 'Unnamed',
      'create.pick': 'Pick the channel to connect',
      'create.pickHint': 'Pick a channel and finish the scan or the credentials here — after that it can send and receive messages.',
      'create.wait': 'Finish setting up the channel below; the agent is created once it connects.',
      'create.creating': 'Creating the agent…',
      'create.success': 'Agent “{name}” created',
      'create.failed': 'Creation failed — nothing was created.',
      'create.retry': 'Retry',
      'create.done': 'Done',
      'pair.go': 'Go say hi to Fatiao in {channel} — it will ask you a few questions next.',
      'common.ok': 'OK',
      'common.cancel': 'Cancel',
      'basic.name': 'Name',
      'basic.persona': 'Identity (added to the end of Soul, this agent only)',
      'basic.personaPlaceholder': 'e.g. You are “Xiao Fa”: short replies, conclusions first, no small talk.',
      'basic.reuse': 'Reuse global skills',
      'basic.reuseHint': 'On: this agent also gets the whole app’s skills. Off: only its own skill directory (an empty directory means no skills).',
      'basic.progress': 'Progress messages',
      'basic.progress.off': 'Final reply only',
      'basic.progress.chat': 'Progress only',
      'basic.progress.verbose': 'Verbose (every step)',
      'basic.progressHint': 'Whether tool progress shows in the chat; “verbose” also sends narration and every tool.',
      'basic.save': 'Save',
      'basic.saved': 'Saved',
      'mem.title': 'Memory',
      'mem.count': '{n} entries',
      'mem.clear': 'Clear memory',
      'mem.clearConfirm': 'Clear this agent’s memory? Everything it wrote for itself is removed; it collects again from scratch.',
      'cron.title': 'Scheduled',
      'cron.count': '{n}',
      'cron.untitled': 'Untitled task',
      'cron.next': 'Next',
      'cron.last': 'Last',
      'cron.never': 'Never',
      'cron.enable': 'Enable',
      'cron.disable': 'Disable',
      'cron.run': 'Run now',
      'cron.delete': 'Delete',
      'cron.deleteConfirm': 'Delete this scheduled task? It will stop firing and its run history is removed too.',
      'cron.status.ok': 'OK',
      'cron.status.fail': 'Failed',
      'cron.status.skipped': 'Skipped',
      'cron.status.running': 'Running',
      'ch.pick': 'Channel',
      'ch.hint': 'One channel per agent: pick it, then finish the form or scan below. Messages that arrive on it run as this agent.',
      'ch.advanced': 'Advanced',
      'ch.credentials': 'Enter / update credentials',
      'ch.denied': 'A stranger messaged; blocked',
      'ch.allow': 'Allow this sender',
      'reason.not-allowed': 'The sender is not on the allowlist — use “Allow this sender” to add them',
      'reason.group-policy': 'Ignored: the group policy does not allow this message',
      'reason.unbound-bot': 'This bot is not bound to an agent yet',
      'reason.bot-disabled': 'The bot is turned off',
      'reason.channel-off': 'The channel is turned off',
      'reason.stale-event': 'Stale message — skipped',
      'reason.run-failed': 'The reply did not finish',
      'reason.pair-expired': 'The QR code expired — generate a new one',
      'reason.bot-taken': 'Another agent now uses this account; the previous one shows offline',
      'ch.switched': 'Switched to the new channel; the previous one was unbound.',
      'ch.clear': 'Remove channel',
      'ch.clearConfirm': 'Remove this channel? Its connection and settings are cleared — you will need to connect it again.',
      'ch.personaNote': 'Identity and progress messages are set on the agent, not per bot.',
      'ch.lastError': 'Last error',
      'ch.dmPolicy': 'Direct message policy',
      'ch.dmPolicy.allowlist': 'Allowlist only',
      'ch.dmPolicy.open': 'Unrestricted',
      'ch.groupPolicy': 'Group policy',
      'ch.groupPolicy.mention': '@-mentions only',
      'ch.groupPolicy.all': 'Every message',
      'ch.groupPolicy.off': 'Ignore groups',
      'ch.allowlist': 'Allowlist',
      'ch.allowlistHint': 'One per line; empty means nobody is allowed.',
      'ch.allowlistEmpty': 'The allowlist is empty, so nobody can DM it yet. Add your id above, or switch the DM policy to Everyone.',
      'ch.chunkChars': 'Text chunk size',
      'ch.chunkDelayMs': 'Chunk delay (ms)',
      'ch.maxFileMB': 'Max file size (MB)',
      'ch.save': 'Save',
      'ch.cancel': 'Cancel',
      'ch.test': 'Test',
      'ch.reconnect': 'Reconnect',
      'ch.enable': 'Enable',
      'state.disabled': 'Disabled',
      'state.offline': 'Offline',
      'state.connected': 'Connected',
      'state.error': 'Error',
      'config.title': 'Agents',
      'config.body': 'Agents and their channel bindings live on the Agents page.',
      'config.open': 'Open Agents',
      'channel.err.E_BOT_LABEL': 'Give this bot a name first',
      'channel.err.E_BOT_TOKEN': 'That bot token is not the right shape — it should look like 123456789:AA… (copy it from @BotFather)',
      'channel.err.E_BOT_TOKEN_DUPLICATE': 'That token is already on the list — one connection per bot',
      'channel.err.E_BOT_NOT_FOUND': 'No such bot: {arg}',
      'error.host': 'Settings interface unavailable — restart the app and try again.',
    },
  }

  /** Merges one channel's copy into both language tables. */
  const copy = (zh, en) => {
    Object.assign(COPY.zh, zh)
    Object.assign(COPY.en, en)
  }

  const uiLang = () => (/^zh/i.test(String((settings && settings.locale) || '')) ? 'zh' : 'en')
  const tk = (key) => {
    const id = 'plugin.agents.' + key
    let overlay
    try { overlay = typeof t === 'function' ? t(id) : undefined } catch { overlay = undefined }
    if (typeof overlay === 'string' && overlay !== '' && overlay !== id) return overlay
    const table = uiLang() === 'zh' ? COPY.zh : COPY.en
    if (Object.prototype.hasOwnProperty.call(table, key)) return table[key]
    return Object.prototype.hasOwnProperty.call(COPY.en, key) ? COPY.en[key] : key
  }
  // Sidebar entry label: the host locale overlay wins (locales.json ships
  // plugin.agents.nav.title for every UI locale), the inline table is the
  // fallback. The host returns the key verbatim when nothing is registered, so
  // that is the "no overlay" signal (same idiom as knowledge's t(...) || '知识库').
  const navTitle = () => {
    const id = 'plugin.agents.nav.title'
    let overlay
    try {
      overlay = typeof t === 'function' ? t(id) : undefined
    } catch {
      overlay = undefined
    }
    if (typeof overlay === 'string' && overlay !== '' && overlay !== id) return overlay
    return tk('nav.title')
  }
  // A channel event carries a SHORT reason code; known codes are localized here
  // (the diagnostics line must never read like a bare machine token), unknown
  // codes are shown verbatim so a new backend code is still visible.
  const reasonText = (code) => {
    const c = String(code || '')
    if (!c) return ''
    const table = uiLang() === 'zh' ? COPY.zh : COPY.en
    return Object.prototype.hasOwnProperty.call(table, 'reason.' + c) ? table['reason.' + c] : c
  }
  // Locale-aware separators for the one line the UI builds itself (the denied
  // sender list). Every other separator lives in the copy tables; a hardcoded
  // '：' / '、' would leak Chinese punctuation into the English UI.
  const labelSep = () => (uiLang() === 'zh' ? '：' : ': ')
  const listSep = () => (uiLang() === 'zh' ? '、' : ', ')
  // Collapsed layers: everything a channel needs beyond its primary action.
  // The children are SPREAD, not passed as an array: a keyless element array is
  // a React list and logs a "unique key" warning for every panel.
  const fold = (key, label, children) =>
    h(CollapsePanel, { key: key, header: label }, h('div', null, ...(Array.isArray(children) ? children : [children])))
  const folds = (key, panels) => h(Collapse, { key: key, ghost: true }, ...(Array.isArray(panels) ? panels : [panels]))
  // Senders a channel rejected: the status payload keeps them on the bot record
  // (`denied`, like the QQ adapter) — one id or a list of ids/objects.
  const deniedIds = (bot) => {
    const raw = bot && bot.denied
    if (!raw) return []
    const list = Array.isArray(raw) ? raw : [raw]
    return list
      .map((x) => (typeof x === 'string' ? x : String((x && (x.id || x.openId || x.peer || x.sender || x.senderId)) || '')))
      .filter(Boolean)
  }
  const chromeGate = (seat) => (chrome && typeof chrome.get === 'function' ? chrome.get('agents', seat) : true)

  // ── shared helpers ────────────────────────────────────────────────────────

  const call = async (method, args) => {
    if (!host || typeof host.call !== 'function') throw new Error(tk('error.host'))
    return await host.call(method, args)
  }
  const callChannel = (channel, method, args) => call('channelCall', { channel: channel, method: method, args: args || {} })

  /**
   * #199: a backend rejection carries its CODE in the message as a leading
   * `[E_SOMETHING]` / `[E_SOMETHING:arg]` marker (the PORT A chain forwards only
   * `{ ok:false, message }`, so the code has to ride there to survive the trip).
   *
   * The user-facing text then comes from the locale table (`channel.err.<CODE>`,
   * shipped in every locale of locales.json and mirrored inline for zh/en), NOT
   * from the backend sentence — the six `bots.js` validations used to be
   * hard-coded Chinese in an English UI. `{arg}` takes the code's argument (a
   * bot id). An UNKNOWN code, or one with no copy, falls back to the message
   * VERBATIM (marker stripped): a future backend code stays visible instead of
   * rendering blank or a raw `channel.err.…` key.
   */
  const ERR_CODE_RE = /^\s*\[([A-Z][A-Z0-9_]*)(?::([^\]]*))?\]\s*/
  const codedError = (e) => {
    const err = e || null
    const msg = err && typeof err.message === 'string' ? err.message : String(e === undefined || e === null ? '' : e)
    const m = ERR_CODE_RE.exec(msg)
    const declared = err && typeof err.code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(err.code) ? err.code : ''
    if (!m && !declared) return null
    return { code: m ? m[1] : declared, arg: m && m[2] !== undefined ? m[2] : '', rest: m ? msg.slice(m[0].length) : msg }
  }
  const errText = (e) => {
    const msg = e && e.message ? e.message : String(e || 'error')
    const hit = codedError(e)
    if (!hit) return msg
    const key = 'channel.err.' + hit.code
    const text = tk(key)
    // tk() echoes the key when nothing is registered: that is "no copy for this
    // code", so show the backend's own sentence instead of a machine token.
    if (typeof text !== 'string' || text === '' || text === key) return hit.rest || msg
    return hit.arg ? text.replace('{arg}', hit.arg) : text
  }
  const fmtBytes = (n) => {
    const mb = Number(n) / (1024 * 1024)
    if (!Number.isFinite(mb) || mb <= 0) return ''
    return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${Math.round(mb)} MB`
  }
  const maskPeer = (id) => {
    const s = String(id || '')
    return s.length <= 6 ? s : `${s.slice(0, 3)}***${s.slice(-3)}`
  }
  const numOr = (v, dflt) => {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : dflt
  }
  const channelLabel = (channels, id) => {
    const found = (Array.isArray(channels) ? channels : []).find((c) => c && c.channel === id)
    const l = found && found.label
    if (!l) return String(id || '')
    return uiLang() === 'zh' ? l.zh || l.en || id : l.en || l.zh || id
  }

  /**
   * ONE bot/account record inside a channel status snapshot, resolved BY ID.
   * The old `|| bots[0]` fallback silently handed an unknown/renamed id the
   * channel's FIRST record — harmless with one account, another agent's account
   * once a channel holds N. An unknown id now resolves to nothing.
   */
  const botOf = (snap, botId) => {
    const want = String(botId || '')
    if (!want) return null
    const bots = Array.isArray(snap && snap.bots) ? snap.bots : []
    return bots.find((b) => b && String(b.id) === want) || null
  }

  /** Ready = the channel itself reports the account/bot connected. */
  const snapshotReady = (snap, botId) => {
    if (!snap) return false
    const bot = botOf(snap, botId)
    if (bot && bot.connected === true) return true
    // With an explicit bot id an unknown record proves nothing (never fall back
    // to the channel-level state of some other account).
    if (String(botId || '') !== '') return false
    const state = String(snap.state || '')
    return state === 'connected' || state === 'online' || state === 'starting'
  }

  /**
   * Configured = the channel already holds a credentialed record / signed-in
   * account. With an explicit bot id only THAT account counts: a freshly bound
   * agent owns a bare empty-credential shell, so the page must show the pairing
   * UI instead of a 移除渠道 button — and another account being configured must
   * never light up this binding.
   */
  const snapshotConfigured = (snap, botId) => {
    if (!snap) return false
    const want = String(botId || '')
    const bot = botOf(snap, botId)
    if (want !== '') {
      return Boolean(
        bot &&
          (bot.hasToken === true ||
            bot.hasSecret === true ||
            bot.connected === true ||
            bot.enabled === true ||
            String(bot.appId || '').trim() !== '' ||
            String(bot.accountId || bot.phone || '').trim() !== ''),
      )
    }
    const state = String(snap.state || '')
    return Boolean(
      snap.connected === true ||
        String(snap.accountId || '').trim() !== '' ||
        String(snap.maskedAccount || '').trim() !== '' ||
        state === 'connected' ||
        state === 'paused',
    )
  }

  /** The account's display name: 微信 accountId / Signal phone / label. */
  const accountNameOf = (bot) =>
    String((bot && (bot.accountId || bot.phone || bot.maskedAccount || bot.label || bot.id)) || '')

  // ── QrView: run-length <rect> drawing of a pair matrix ({size, rows}) ──────
  // The wire format is a matrix, NOT a data: URL (a data URL silently renders as
  // a blank <img> in the host).
  const QrView = ({ qr, px = 220, label }) => {
    const size = (qr && Number(qr.size)) || 0
    const rows = qr && Array.isArray(qr.rows) ? qr.rows : null
    if (!size || !rows || rows.length < size) return null
    const rects = []
    for (let y = 0; y < size; y++) {
      const row = String(rows[y] || '')
      let x = 0
      while (x < size) {
        if (row[x] !== '1') {
          x += 1
          continue
        }
        let run = 1
        while (x + run < size && row[x + run] === '1') run += 1
        rects.push(h('rect', { key: y + ':' + x, x: x, y: y, width: run, height: 1 }))
        x += run
      }
    }
    return h(
      'svg',
      {
        viewBox: '0 0 ' + size + ' ' + size,
        width: px,
        height: px,
        role: 'img',
        'aria-label': label || 'QR',
        style: { background: '#fff', borderRadius: 8, padding: 6, boxSizing: 'content-box', flex: '0 0 auto' },
      },
      h('rect', { x: 0, y: 0, width: size, height: size, fill: '#fff' }),
      h('g', { fill: '#000' }, rects),
    )
  }

  const field = (label, control, hint) =>
    h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 12 } },
      h(Text, { type: 'secondary' }, label),
      control,
      hint ? h(Text, { type: 'secondary', style: { fontSize: 12 } }, hint) : null,
    )

  const stateBadge = (color, key) => h('span', { style: { color: color, fontSize: 12 } }, '● ', tk(key))

  /**
   * The post-pair line: the user must message the agent first (the three
   * onboarding questions ride on that inbound turn). No channel ever promises to
   * send the first message.
   */
  const PostPairLine = ({ label }) =>
    h(
      'div',
      { style: { color: '#52c41a', fontSize: 12, margin: '8px 0', lineHeight: 1.6 } },
      String(tk('pair.go')).replace('{channel}', String(label || '')),
    )

  /**
   * Allocates the channel's own bot record for a create-flow panel that has no
   * agent yet (telegram has no scan flow, so the token IS the record). Reports
   * the id the channel allocated so the page can hand it to
   * agentCreateWithChannel (which adopts it).
   */
  const addDraftBot = (channel, patch) => {
    const listIds = (r) => ((r && r.bots) || []).map((b) => String((b && b.id) || '')).filter(Boolean)
    return callChannel(channel, 'botsList', {})
      .catch(() => null)
      .then((before) => {
        const known = new Set(listIds(before))
        return callChannel(channel, 'botsAdd', { bot: patch || {}, ...(patch || {}) }).then((res) => {
          const direct = String((res && res.bot && res.bot.id) || '')
          if (direct) return direct
          const fresh = listIds(res).find((id) => !known.has(id))
          if (fresh) return fresh
          return callChannel(channel, 'botsList', {})
            .catch(() => null)
            .then((after) => listIds(after).find((id) => !known.has(id)) || '')
        })
      })
  }

  /**
   * 中途取消创建（关弹窗/取消）must leave NOTHING behind: the wechat / signal panel
   * allocates the channel's record itself, so the cancelled flow has to drop that
   * exact record (per-account removal also deletes its credential directory).
   * Signal additionally has an in-flight link process to stop first.
   *
   * Only the channels that pair through a pre-agent draft record are handled —
   * for the others the record is written by the channel at the moment it becomes
   * ready, so there is nothing to roll back.
   */
  const dropDraftAccount = (channel, botId) => {
    const id = String(botId || '')
    if (!id) return Promise.resolve(null)
    if (channel === 'wechat') return callChannel('wechat', 'botsRemove', { botId: id }).catch(() => null)
    if (channel === 'signal') {
      return callChannel('signal', 'pairCancel', { botId: id })
        .catch(() => null)
        .then(() => callChannel('signal', 'botsRemove', { botId: id }))
        .catch(() => null)
    }
    return Promise.resolve(null)
  }

  /** Polls one channel's own status; nil while no channel is bound. */
  const useChannelStatus = (channel, intervalMs) => {
    const [snap, setSnap] = React.useState(null)
    const [error, setError] = React.useState('')
    const refresh = React.useCallback(() => {
      if (!channel) {
        setSnap(null)
        return Promise.resolve(null)
      }
      return callChannel(channel, 'status', {})
        .then((s) => {
          setSnap(s || null)
          setError('')
          return s
        })
        .catch((e) => {
          setSnap(null)
          setError(errText(e))
          return null
        })
    }, [channel])
    React.useEffect(() => {
      let alive = true
      // Never let the previous channel's snapshot mark the new one ready.
      setSnap(null)
      setError('')
      void refresh()
      const timer = setInterval(() => {
        if (alive) void refresh()
      }, intervalMs)
      return () => {
        alive = false
        clearInterval(timer)
      }
    }, [refresh, intervalMs])
    return [snap, refresh, error]
  }

  /**
   * The single bot record this agent owns in one channel (`{botId, patch}`).
   *
   * `excludeIds` are the records OTHER agents already bind: the create flow's
   * draft panel has no agent yet, and its old `bots[0]` fallback happily showed
   * (and would have reused) another agent's bot — the picker must only ever see
   * free records. An explicit botId that is excluded resolves to null instead
   * of silently showing someone else's account.
   */
  const useBotRecord = (channel, botId, excludeIds) => {
    const [record, setRecord] = React.useState(null)
    const excluded = new Set((excludeIds || []).map((id) => String(id)))
    const reload = React.useCallback(() => {
      if (!channel) return Promise.resolve(null)
      return callChannel(channel, 'botsList', {})
        .then((r) => {
          const bots = (Array.isArray(r && r.bots) ? r.bots : []).filter((b) => b && !excluded.has(String(b.id)))
          const want = String(botId || '')
          const hit = want ? bots.find((b) => String(b.id) === want) || null : bots[0] || null
          setRecord(hit)
          return hit
        })
        .catch(() => null)
    }, [channel, botId, excludeIds && excludeIds.join('|')])
    React.useEffect(() => {
      void reload()
    }, [reload])
    return [record, reload]
  }

  // ── channel: telegram ─────────────────────────────────────────────────────
  copy(
    {
      'tg.note': '消息在本机处理，文件也保存在本机；每次对话都会出现在任务列表里。',
      'tg.baseUrl': '服务地址',
      'tg.baseUrlHint': '只有自建 Bot API 镜像才需要改，留空用官方地址。失焦即保存。',
      'tg.form.step': '1. 在 Telegram 里打开 @BotFather',
      'tg.form.stepHint':
        'Telegram 不支持扫码配对：给 @BotFather 发送 /newbot，按提示起名，它会把机器人令牌回给你。把令牌粘到下面即可，长期有效，直到你在 @BotFather 里撤销。',
      'tg.form.open': '打开 @BotFather',
      'tg.form.token': '机器人令牌',
      'tg.form.tokenKept': '已保存的令牌；不改就保持原样。',
      'tg.form.tokenPlaceholder': '123456789:AA…（从 @BotFather 复制）',
      'tg.form.required': '请填写机器人令牌',
      'tg.verify.ok': '验证通过',
    },
    {
      'tg.note': 'Messages are handled on this machine and files stay here too; every conversation shows up in the task list.',
      'tg.baseUrl': 'Service base URL',
      'tg.baseUrlHint': 'Only needed for a self-hosted Bot API mirror; leave empty for the official one. Saves on blur.',
      'tg.form.step': '1. Open @BotFather in Telegram',
      'tg.form.stepHint':
        'Telegram has no QR pairing for bots: send /newbot to @BotFather, pick a name, and it replies with the bot token. Paste it below — it stays valid until you revoke it in @BotFather.',
      'tg.form.open': 'Open @BotFather',
      'tg.form.token': 'Bot token',
      'tg.form.tokenKept': 'Saved token — leave it to keep the current one.',
      'tg.form.tokenPlaceholder': '123456789:AA… (copy it from @BotFather)',
      'tg.form.required': 'The bot token is required',
      'tg.verify.ok': 'Verified',
    },
  )

  const TelegramPanel = ({ botId, status, busy, setBusy, onError, onChanged, onReady, onBotId, label, refreshStatus, excludeBotIds, draft }) => {
    // In the create flow there is no agent yet: the CHANNEL status describes some
    // other agent's bot, so state/online may only come from THIS draft's record.
    const statusForState = draft === true ? null : status
    const [record, reloadRecord] = useBotRecord('telegram', botId, excludeBotIds)
    const [form, setForm] = React.useState(null)
    const [notice, setNotice] = React.useState('')

    const formFrom = (bot) => ({
      token: (bot.secret && bot.secret.token) || '',
      tokenStored: bot.hasToken === true,
      allowedUserIds: (bot.allowedUserIds || []).join('\n'),
      dmPolicy: bot.dmPolicy === 'open' ? 'open' : 'allowlist',
      groupPolicy: ['mention', 'all', 'off'].includes(bot.groupPolicy) ? bot.groupPolicy : 'mention',
      chunkChars: Number(bot.chunkChars) || 3500,
      chunkDelayMs: Number(bot.chunkDelayMs) || 1200,
      maxFileMB: Number(bot.maxFileMB) || 25,
    })
    React.useEffect(() => {
      if (record && form === null) setForm(formFrom(record))
      // Create flow: no record exists yet — seed an empty form so the token can
      // be typed (the channel allocates its own bot id on save).
      else if (!botId && form === null) setForm(formFrom({}))
    }, [record, form, botId])

    const run = (promise, done) => {
      setBusy(true)
      onError('')
      return promise
        .then((r) => {
          setBusy(false)
          if (typeof done === 'function') done(r)
          return refreshStatus()
        })
        .catch((e) => {
          setBusy(false)
          onError(errText(e))
        })
    }
    const set = (patch) => setForm((prev) => ({ ...prev, ...patch }))
    const done = () => {
      void reloadRecord()
      onChanged()
    }
    // Primary action = the token (Telegram has no QR pairing). The patch is the
    // credential only: saving IS the opt-in (v4 removed the per-bot switch).
    const saveToken = () => {
      if (!form) return
      if (!form.token.trim() && !form.tokenStored) return onError(tk('tg.form.required'))
      if (!botId) {
        // Create flow, no agent yet: the channel writes its own bot record and
        // the page hands the allocated id to agentCreateWithChannel later.
        setBusy(true)
        onError('')
        return addDraftBot('telegram', { label: String(label || 'Telegram'), enabled: true, secret: { token: form.token } })
          .then((id) => {
            if (!id) throw new Error('channel did not return a bot id')
            if (typeof onBotId === 'function') onBotId(id)
            setNotice('')
            return refreshStatus()
          })
          .catch((e) => onError(errText(e)))
          .finally(() => setBusy(false))
      }
      return run(callChannel('telegram', 'botsUpdate', { botId: botId, patch: { enabled: true, secret: { token: form.token || '' } } }), () => {
        setNotice('')
        done()
      })
    }
    const saveAdvanced = () => {
      if (!form) return
      return run(
        callChannel('telegram', 'botsUpdate', {
          botId: botId,
          patch: {
            dmPolicy: form.dmPolicy,
            allowedUserIds: form.allowedUserIds,
            groupPolicy: form.groupPolicy,
            chunkChars: numOr(form.chunkChars, 3500),
            chunkDelayMs: Math.max(0, Math.trunc(Number(form.chunkDelayMs) || 0)),
            maxFileMB: numOr(form.maxFileMB, 25),
          },
        }),
        done,
      )
    }

    const hasToken = Boolean(record && record.hasToken)

    return h(
      'div',
      null,
      h(Text, { type: 'secondary', style: { fontSize: 12 } }, tk('tg.note')),
      h('div', { style: { height: 10 } }),
      h(Btn, { size: 'small', disabled: busy, onClick: () => void callChannel('telegram', 'openBotFather', {}).catch(() => {}) }, tk('tg.form.open')),
      h('div', { style: { fontSize: 12, color: '#8c8c8c', lineHeight: 1.7, margin: '6px 0 10px' } }, [
        h('div', { key: 'a' }, tk('tg.form.step')),
        h('div', { key: 'b' }, tk('tg.form.stepHint')),
      ]),
      form === null
        ? null
        : h(
            'div',
            null,
            field(
              tk('tg.form.token'),
              h(Password, {
                value: form.token,
                disabled: busy,
                placeholder: tk('tg.form.tokenPlaceholder'),
                autoComplete: 'off',
                onChange: (e) => set({ token: e.target.value, tokenStored: false }),
              }),
              form.tokenStored ? tk('tg.form.tokenKept') : null,
            ),
            h(
              'div',
              { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 } },
              h(Btn, { type: 'primary', disabled: busy, onClick: saveToken }, tk('ch.save')),
              h(
                Btn,
                {
                  disabled: busy || !hasToken,
                  onClick: () =>
                    void run(callChannel('telegram', 'botsVerify', { botId: botId }), (r) => {
                      setNotice(`${tk('tg.verify.ok')}：@${(r && r.username) || '?'}`)
                      if (typeof onReady === 'function') onReady()
                    }),
                },
                tk('ch.test'),
              ),
              h(Btn, { disabled: busy || !hasToken, onClick: () => void run(callChannel('telegram', 'botsReconnect', { botId: botId })) }, tk('ch.reconnect')),
              notice ? h(Text, { type: 'success', style: { fontSize: 12 } }, notice) : null,
            ),
            snapshotReady(statusForState, botId) ? h(PostPairLine, { label: label || 'Telegram' }) : null,
            h('div', { style: { marginBottom: 8, fontSize: 12, color: '#8c8c8c' } }, tk('ch.personaNote')),
            // Telegram is manual-only: who may talk to the bot is part of the
            // SAME decision as the token, so both stay out of 高级 — an empty
            // allowlist under the allowlist policy silently mutes the bot.
            field(
              tk('ch.dmPolicy'),
              h(
                Select,
                { value: form.dmPolicy, style: { width: 240 }, disabled: busy, onChange: (v) => set({ dmPolicy: v }) },
                h(Select.Option, { value: 'allowlist' }, tk('ch.dmPolicy.allowlist')),
                h(Select.Option, { value: 'open' }, tk('ch.dmPolicy.open')),
              ),
            ),
            field(
              tk('ch.allowlist'),
              h(TextArea, {
                value: form.allowedUserIds,
                rows: 3,
                disabled: busy,
                spellCheck: false,
                placeholder: '123456789\n@someone',
                onChange: (e) => set({ allowedUserIds: e.target.value }),
              }),
              form.dmPolicy === 'allowlist' && !String(form.allowedUserIds || '').trim() ? tk('ch.allowlistEmpty') : tk('ch.allowlistHint'),
            ),
            folds('tg.layers', [
              fold('tg.advanced', tk('ch.advanced'), [
                field(
                  tk('ch.groupPolicy'),
                  h(
                    Select,
                    { value: form.groupPolicy, style: { width: 240 }, disabled: busy, onChange: (v) => set({ groupPolicy: v }) },
                    h(Select.Option, { value: 'mention' }, tk('ch.groupPolicy.mention')),
                    h(Select.Option, { value: 'all' }, tk('ch.groupPolicy.all')),
                    h(Select.Option, { value: 'off' }, tk('ch.groupPolicy.off')),
                  ),
                ),
                h(
                  'div',
                  { style: { display: 'flex', gap: 16, flexWrap: 'wrap' } },
                  field(tk('ch.chunkChars'), h(InputNumber, { value: form.chunkChars, min: 200, max: 4000, disabled: busy, onChange: (v) => set({ chunkChars: numOr(v, 3500) }) })),
                  field(tk('ch.chunkDelayMs'), h(InputNumber, { value: form.chunkDelayMs, min: 0, max: 60000, disabled: busy, onChange: (v) => set({ chunkDelayMs: Math.max(0, Math.trunc(Number(v) || 0)) }) })),
                  field(tk('ch.maxFileMB'), h(InputNumber, { value: form.maxFileMB, min: 1, max: 500, disabled: busy, onChange: (v) => set({ maxFileMB: numOr(v, 25) }) })),
                ),
                field(
                  tk('tg.baseUrl'),
                  h(Input, {
                    defaultValue: (status && status.baseUrl) || 'https://api.telegram.org',
                    disabled: busy,
                    style: { maxWidth: 360 },
                    onBlur: (e) => void run(callChannel('telegram', 'globalSet', { patch: { baseUrl: e.target.value.trim() || 'https://api.telegram.org' } })),
                  }),
                  tk('tg.baseUrlHint'),
                ),
                h(Btn, { type: 'primary', disabled: busy, onClick: saveAdvanced }, tk('ch.save')),
              ]),
            ]),
          ),
    )
  }

  // ── channel: wechat ───────────────────────────────────────────────────────
  copy(
    {
      'wx.note': '仅支持微信单聊；群聊不可用。文件保存在本机，消息会出现在任务列表里。',
      'wx.connect': '连接微信',
      'wx.connectHint': '这个智能体还没有自己的微信号。点下面的按钮，用微信扫码并在手机上确认，这个号就归它了。',
      'wx.qrHint': '用微信扫码并在手机上确认',
      'wx.qrExpired': '二维码已过期，点「连接微信」重新获取',
      'wx.state.disabled': '已关闭',
      'wx.state.logged-out': '未登录',
      'wx.state.waiting-qr': '等待扫码',
      'wx.state.scaned': '已扫码',
      'wx.state.connected': '已连接',
      'wx.state.paused': '已暂停（登录过期，需重新扫码）',
      'wx.state.expired': '二维码已过期',
      'wx.state.error': '异常',
      'wx.dmPolicyHint': '扫码配对后自动设为「仅白名单」，并把扫码的微信号加进去；之后可随时切换。',
      'wx.removeConfirm': '删除这个微信号？它的登录凭证会被清除，之后要重新扫码才能再用。',
      'wx.qrFor': '正在为 {name} 登录',
    },
    {
      'wx.note': 'Direct messages only; group chats are not supported. Files are kept on this machine, and every conversation shows up in the task list.',
      'wx.connect': 'Connect WeChat',
      'wx.connectHint': 'This agent has no WeChat account yet. Click the button and scan with WeChat, then confirm on your phone — the account then belongs to this agent.',
      'wx.qrHint': 'Scan with WeChat and confirm on your phone',
      'wx.qrExpired': 'QR code expired. Click “Connect WeChat” to get a new one',
      'wx.state.disabled': 'Disabled',
      'wx.state.logged-out': 'Not signed in',
      'wx.state.waiting-qr': 'Waiting for scan',
      'wx.state.scaned': 'Scanned',
      'wx.state.connected': 'Connected',
      'wx.state.paused': 'Paused (sign-in expired, scan again)',
      'wx.state.expired': 'QR code expired',
      'wx.state.error': 'Error',
      'wx.dmPolicyHint': 'Pairing sets “allowlist only” and adds the account that scanned the QR; you can switch later.',
      'wx.removeConfirm': 'Delete this WeChat account? Its sign-in is cleared and you will scan again to use it.',
      'wx.qrFor': 'Signing in {name}',
    },
  )

  /**
   * WeChat = ONE bot per agent. The channel keeps one record per AGENT (「多账号」
   * means several agents each hold their own bot — never a pool to pick from), so
   * this panel renders exactly THIS agent's record: state dot + state text, the
   * enable switch, 重连, 删除 (= 断开渠道, clears the credential) and the folded
   * 高级. While the agent owns no signed-in account yet the panel shows ONE
   * entry: pair a brand-new account by scanning. It never lists the channel's
   * other records and never reuses one.
   */
  const WechatPanel = ({ botId, status, busy, setBusy, onError, onChanged, onReady, onBotId, label, refreshStatus, excludeBotIds, draft, onClearChannel }) => {
    // In the create flow there is no agent yet: the CHANNEL status describes
    // whatever account another agent already bound, so only THIS flow's own
    // record may drive the badge / the post-pair line.
    const statusForState = draft === true ? null : status
    const [record, reloadRecord] = useBotRecord('wechat', botId, excludeBotIds)
    const [qr, setQr] = React.useState(null)
    const [now, setNow] = React.useState(() => Date.now())
    const [allowlist, setAllowlist] = React.useState(null)
    const [acct, setAcct] = React.useState(null)
    const qrRef = React.useRef(null)

    React.useEffect(() => {
      let alive = true
      const clock = setInterval(() => {
        if (alive) setNow(Date.now())
      }, 1000)
      return () => {
        alive = false
        clearInterval(clock)
      }
    }, [])

    // THIS agent's own record, resolved BY ID — never the channel's first
    // record (with N records that would be another agent's account).
    const own = botId ? botOf(status, botId) || record || null : null
    const state = String((own && own.state) || 'logged-out')
    const hasToken = Boolean(own && own.hasToken === true)
    const paired = Boolean(own && (hasToken || own.connected === true))
    const connected = paired && draft !== true && Boolean(own && own.connected === true)

    // The per-account dmPolicy / allowlist are read through the channel
    // (botId-scoped) and seeded ONCE per record, so the 3 s status poll never
    // resets an in-flight edit.
    React.useEffect(() => {
      let alive = true
      setAllowlist(null)
      setAcct(null)
      if (!botId) return () => { alive = false }
      void Promise.all([
        callChannel('wechat', 'allowlistText', { botId: botId }).catch(() => null),
        callChannel('wechat', 'globalGet', { botId: botId }).catch(() => null),
      ]).then(([text, cfg]) => {
        if (!alive) return
        setAllowlist((prev) => (prev !== null ? prev : text && typeof text.text === 'string' ? text.text : ''))
        const policy = (text && text.dmPolicy) || (cfg && cfg.dmPolicy)
        if (policy) setAcct({ dmPolicy: policy === 'open' ? 'open' : 'allowlist' })
      })
      return () => { alive = false }
    }, [botId])

    // The scan belongs to ONE record and has two endings:
    //   * that record connects → the code goes away;
    //   * the same WeChat identity is already on file under an OLDER agent's
    //     record → the channel ADOPTS it and reports the resolved id in
    //     `status.pairing`. The create flow must hand THAT id over, so
    //     agentCreateWithChannel adopts it and the account transfers (the old
    //     agent loses the connection and reads offline).
    React.useEffect(() => {
      const pair = status && status.pairing
      if (draft === true && pair && pair.status === 'confirmed' && pair.botId) {
        qrRef.current = null
        setQr(null)
        if (typeof onBotId === 'function') onBotId(String(pair.botId))
        if (typeof onReady === 'function') onReady()
        return
      }
      const cur = qrRef.current
      if (!cur || !cur.botId) return
      const row = botOf(status, cur.botId)
      if (!row) return
      if (row.connected === true || String(row.state) === 'connected') {
        qrRef.current = null
        setQr(null)
        if (typeof onBotId === 'function') onBotId(String(cur.botId))
        if (typeof onReady === 'function') onReady()
      }
    }, [status, draft, onReady, onBotId])

    const run = (promise, done) => {
      setBusy(true)
      onError('')
      return promise
        .then((r) => {
          setBusy(false)
          if (typeof done === 'function') done(r)
          return refreshStatus()
        })
        .catch((e) => {
          setBusy(false)
          onError(errText(e))
        })
    }
    const done = () => {
      void reloadRecord()
      onChanged()
    }

    const showQr = (id, res) => {
      const matrix = res && res.qr && Number(res.qr.size) > 0 ? res.qr : null
      const ttl = Number(res && res.expiresInMs)
      const rec = { botId: String(id || ''), matrix: matrix, expiresAt: Date.now() + (Number.isFinite(ttl) && ttl > 0 ? ttl : 300000) }
      qrRef.current = rec
      setQr(rec)
      if (rec.botId && typeof onBotId === 'function') onBotId(rec.botId)
    }
    const idOf = (res) => String((res && res.bot && res.bot.id) || (res && res.id) || '')

    // 「连接微信」 = pair a NEW account, always:
    //   * the record already exists (edit view — the binder made the agent its
    //     own empty record), so the scan signs THAT record in;
    //   * no record yet (create flow) → the channel allocates one draft record
    //     and starts its login; the page adopts that exact id afterwards.
    const connect = () => {
      if (botId) return startLogin(botId)
      setBusy(true)
      onError('')
      return callChannel('wechat', 'botsAdd', { bot: { label: String(label || 'WeChat'), enabled: false }, enabled: false })
        .then((res) => {
          const id = idOf(res)
          if (!id) throw new Error('channel did not return a bot id')
          if (res && res.qr) return showQr(id, res)
          return callChannel('wechat', 'loginStart', { botId: id }).then((r) => showQr(id, r))
        })
        .then(() => refreshStatus())
        .catch((e) => onError(errText(e)))
        .finally(() => setBusy(false))
    }
    const startLogin = (id) => run(callChannel('wechat', 'loginStart', { botId: id }), (r) => showQr(id, r))

    // 取消 stops showing the code. In the create flow the record the flow just
    // allocated goes with it (credential directory included) — a cancelled
    // pairing must not leave an unowned account behind. In the edit view the
    // record is the agent's OWN (bound, not a leftover), so it stays and a later
    // scan simply signs it in again.
    const cancelPair = () => {
      const cur = qrRef.current
      qrRef.current = null
      setQr(null)
      if (!cur || !cur.botId || draft !== true) return
      setBusy(true)
      onError('')
      callChannel('wechat', 'botsRemove', { botId: cur.botId })
        .then(() => refreshStatus())
        .then(done)
        .catch((e) => onError(errText(e)))
        .finally(() => setBusy(false))
    }
    const reconnect = () => {
      // No credential at all, or a sign-in that expired: only a fresh scan can
      // bring this record back. Everything else is a restart of THIS record.
      if (!hasToken || state === 'paused' || state === 'expired' || state === 'error') return startLogin(botId)
      return run(callChannel('wechat', 'botsReconnect', { botId: botId }), done)
    }
    const toggle = (enabled) => run(callChannel('wechat', 'botsSetEnabled', { botId: botId, enabled: enabled === true }), done)
    // 删除 = 断开渠道: the bound record unbinds the agent AND clears the
    // credential. The create flow has no binding yet — it drops the draft record.
    const removeOwn = () => {
      if (draft !== true && typeof onClearChannel === 'function') return onClearChannel()
      return run(callChannel('wechat', 'botsRemove', { botId: botId }), done)
    }
    const saveAccount = (patch) => run(callChannel('wechat', 'globalSet', { botId: botId, patch: patch }), done)

    const expired = Boolean(qr && qr.expiresAt && now > qr.expiresAt)
    const qrName = accountNameOf(botOf(status, qr && qr.botId) || own || {})
    const focusCfg = (status && status.config) || {}
    const dmPolicy = (acct && acct.dmPolicy) || (own && own.dmPolicy === 'open' ? 'open' : 'allowlist')
    const stateColor = (s) =>
      s === 'connected' ? '#52c41a' : s === 'error' || s === 'expired' ? '#ff4d4f' : s === 'paused' || s === 'scaned' ? '#faad14' : s === 'waiting-qr' ? '#1677ff' : '#8c8c8c'

    return h(
      'div',
      null,
      h('div', { style: { fontSize: 12, color: '#8c8c8c', lineHeight: 1.7, margin: '0 0 8px' } }, tk('wx.note')),
      // ONE status line for this agent's own record: dot + state text + the
      // per-record controls. Nothing here can ever name another agent's account.
      own
        ? h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 8 } },
            stateBadge(stateColor(state), 'wx.state.' + state),
            accountNameOf(own) ? h(Tag, { color: connected ? 'green' : undefined }, accountNameOf(own)) : null,
            h('span', { style: { flex: 1 } }),
            paired ? h(Switch, { checked: own.enabled !== false, disabled: busy, 'aria-label': tk('ch.enable'), onChange: (v) => toggle(v === true) }) : null,
            paired ? h(Btn, { size: 'small', disabled: busy, onClick: reconnect }, tk('ch.reconnect')) : null,
            paired
              ? h(
                  Popconfirm,
                  { title: draft === true ? tk('wx.removeConfirm') : tk('ch.clearConfirm'), onConfirm: removeOwn, okText: tk('common.ok'), cancelText: tk('common.cancel') },
                  h(
                    Btn,
                    {
                      size: 'small',
                      danger: true,
                      disabled: busy,
                      'aria-label': draft === true ? tk('list.delete') : tk('ch.clear'),
                      title: draft === true ? tk('list.delete') : tk('ch.clear'),
                    },
                    h(TrashIcon, null),
                  ),
                )
              : null,
          )
        : null,
      connected ? h(PostPairLine, { label: label || 'WeChat' }) : null,
      // Primary action — the ONLY entry while this agent owns no account yet:
      // pair a brand-new one. No account list, no 「可选用」, no 添加账号.
      !paired
        ? h(
            'div',
            { style: { border: '1px solid var(--ft-border, #e5e7eb)', borderRadius: 8, padding: 12, margin: '10px 0', display: 'flex', flexDirection: 'column', gap: 8 } },
            h('div', { style: { color: '#8c8c8c', fontSize: 12, lineHeight: 1.7 } }, tk('wx.connectHint')),
            h(
              'div',
              { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' } },
              h(Btn, { type: 'primary', disabled: busy || Boolean(qr), onClick: connect }, tk('wx.connect')),
              qr ? h(Btn, { disabled: busy, onClick: cancelPair }, tk('ch.cancel')) : null,
            ),
            qr && qr.matrix
              ? h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, marginTop: 4 } },
                  QrView({ qr: qr.matrix, label: tk('wx.qrHint') }),
                  h('div', { style: { fontSize: 12, color: expired ? '#ff4d4f' : '#8c8c8c' } }, expired ? tk('wx.qrExpired') : tk('wx.qrHint')),
                  qrName ? h('div', { style: { fontSize: 12, color: '#8c8c8c' } }, String(tk('wx.qrFor')).replace('{name}', qrName)) : null,
                )
              : null,
          )
        : null,
      // 高级: this account's dmPolicy / allowlist plus the channel's chunking.
      // Only rendered once a record exists to write them to.
      botId
        ? folds('wx.layers', [
            fold('wx.advanced', tk('ch.advanced'), [
              field(
                tk('ch.dmPolicy'),
                h(
                  Select,
                  { value: dmPolicy, style: { width: 260 }, disabled: busy, onChange: (v) => void saveAccount({ dmPolicy: v }) },
                  h(Select.Option, { value: 'allowlist' }, tk('ch.dmPolicy.allowlist')),
                  h(Select.Option, { value: 'open' }, tk('ch.dmPolicy.open')),
                ),
                tk('wx.dmPolicyHint'),
              ),
              field(
                tk('ch.allowlist'),
                h(TextArea, {
                  value: allowlist === null ? '' : allowlist,
                  rows: 3,
                  disabled: busy || allowlist === null,
                  spellCheck: false,
                  onChange: (e) => setAllowlist(e.target.value),
                  onBlur: (e) => void saveAccount({ allowedUserIds: e.target.value }),
                }),
                dmPolicy === 'allowlist' && allowlist !== null && !String(allowlist).trim() ? tk('ch.allowlistEmpty') : tk('ch.allowlistHint'),
              ),
              h(
                'div',
                { style: { display: 'flex', gap: 16, flexWrap: 'wrap' } },
                field(tk('ch.chunkChars'), h(InputNumber, { value: Number(focusCfg.chunkChars) || 1800, min: 200, max: 2000, disabled: busy || !status, onBlur: (e) => void run(callChannel('wechat', 'globalSet', { patch: { chunkChars: numOr(e.target.value, 1800) } })) })),
                field(tk('ch.maxFileMB'), h(InputNumber, { value: Number(focusCfg.maxFileMB) || 25, min: 1, max: 100, disabled: busy || !status, onBlur: (e) => void run(callChannel('wechat', 'globalSet', { patch: { maxFileMB: numOr(e.target.value, 25) } })) })),
              ),
            ]),
          ])
        : null,
    )
  }

  // ── channel: qq ───────────────────────────────────────────────────────────
  copy(
    {
      'qq.pair.connect': '扫码绑定',
      'qq.pair.hint': '用手机 QQ 扫码完成绑定',
      'qq.pair.waiting': '等待扫码…',
      'qq.pair.expired': '二维码已过期，点「扫码绑定」重新获取。',
      'qq.pair.bound': '已绑定：机器人已创建并连接。',
      'qq.pair.failed': '绑定失败',
      'qq.pair.manual': '手动填写',
      'qq.pair.manualNote': '高级用法：在 QQ 开放平台自行创建机器人，然后填入 AppID / AppSecret。',
      'qq.form.step': '打开 QQ 开放平台的机器人创建页（手机 QQ 扫码登录）→ 点「创建机器人」→ 复制 AppID 和 AppSecret。AppSecret 只在创建时显示一次，丢了要在平台上重置。',
      'qq.form.openPlatform': '打开 QQ 开放平台',
      'qq.form.secretKept': '已保存（留空则不改；填新值会覆盖）',
      'qq.form.required': '请填写 AppID 和 AppSecret',
      'qq.allow.title': '身份白名单',
      'qq.allow.hint': '每行一个 user_openid（私聊）或 member_openid（群成员）。对方先给机器人发一条消息，被拦下时会显示在下面，点「允许 TA」即可加入。留空表示谁都不允许。',
      'qq.state.online': '在线',
      'qq.state.connecting': '连接中',
      'qq.state.retrying': '重连中',
      'qq.state.idle': '未启动',
      'qq.state.stopped': '已停止',
      'qq.state.error': '异常',
      'qq.state.disabled': '已关闭',
      'qq.state.incomplete': '待填写凭证',
    },
    {
      'qq.pair.connect': 'Scan to bind',
      'qq.pair.hint': 'Scan with phone QQ to finish binding',
      'qq.pair.waiting': 'Waiting for scan…',
      'qq.pair.expired': 'QR expired — click “Scan to bind” to get a new one.',
      'qq.pair.bound': 'Bound: the bot was created and connected.',
      'qq.pair.failed': 'Binding failed',
      'qq.pair.manual': 'Enter manually',
      'qq.pair.manualNote': 'Advanced: create a bot on the QQ open platform yourself, then paste its AppID / AppSecret.',
      'qq.form.step': 'Open the QQ bot creation page (sign in by scanning with phone QQ) → click “Create bot” → copy the AppID and AppSecret. The secret is shown once; reset it on the platform if you lose it.',
      'qq.form.openPlatform': 'Open QQ open platform',
      'qq.form.secretKept': 'Saved (leave empty to keep it; paste a new value to replace)',
      'qq.form.required': 'AppID and AppSecret are required',
      'qq.allow.title': 'Identity allowlist',
      'qq.allow.hint': 'One user_openid (direct message) or member_openid (group member) per line. When a sender is blocked, the id shows below and can be added with one click. Empty means nobody is allowed.',
      'qq.state.online': 'Online',
      'qq.state.connecting': 'Connecting',
      'qq.state.retrying': 'Reconnecting',
      'qq.state.idle': 'Not started',
      'qq.state.stopped': 'Stopped',
      'qq.state.error': 'Error',
      'qq.state.disabled': 'Disabled',
      'qq.state.incomplete': 'Credentials missing',
    },
  )

  const QqPanel = ({ botId, status, busy, setBusy, onError, onChanged, onReady, onBotId, label, refreshStatus, excludeBotIds, draft }) => {
    // v13: a draft panel must ignore the channel-level status — it describes the
    // bot ANOTHER agent already bound (that is how 已连接/在线 leaked into the
    // create flow). Only this draft's own record may drive the badge.
    const statusForState = draft === true ? null : status
    const [record, reloadRecord] = useBotRecord('qq', botId, excludeBotIds)
    const [form, setForm] = React.useState(null)
    const [notice, setNotice] = React.useState('')
    const [pair, setPair] = React.useState(null)
    const pairRef = React.useRef(null)

    const formFrom = (bot) => ({
      appIdInput: '',
      appSecretInput: '',
      allowedText: Array.isArray(bot.allowedUserIds) ? bot.allowedUserIds.join('\n') : String(bot.allowedUserIds || ''),
      dmPolicy: bot.dmPolicy === 'open' ? 'open' : 'allowlist',
      groupPolicy: ['mention', 'all', 'off'].includes(bot.groupPolicy) ? bot.groupPolicy : 'mention',
      chunkChars: Number(bot.chunkChars) || 1500,
      chunkDelayMs: Number(bot.chunkDelayMs) || 1200,
      maxFileMB: Number(bot.maxFileMB) || 20,
    })
    React.useEffect(() => {
      if (record && form === null) setForm(formFrom(record))
    }, [record, form])

    React.useEffect(() => {
      let alive = true
      const poll = setInterval(() => {
        if (!alive) return
        const cur = pairRef.current
        if (!cur || cur.status !== 'pending') return
        callChannel('qq', 'pairPoll', {})
          .then((r) => {
            const st = String((r && r.status) || 'pending')
            if (st === 'completed') {
              pairRef.current = null
              setPair(null)
              setForm(null)
              // Create flow: the scan allocated the channel's own bot record —
              // report its id so agentCreateWithChannel can adopt it.
              if (r && r.botId && typeof onBotId === 'function') onBotId(String(r.botId))
              setNotice(tk('qq.pair.bound'))
              void reloadRecord()
              void refreshStatus()
              onChanged()
              if (typeof onReady === 'function') onReady()
            } else if (st === 'expired' || st === 'error') {
              pairRef.current = { ...cur, status: st, error: String((r && r.error) || '') }
              setPair(pairRef.current)
            }
          })
          .catch(() => {})
      }, 2000)
      return () => {
        alive = false
        clearInterval(poll)
      }
    }, [reloadRecord, refreshStatus, onChanged])

    const run = (promise, done) => {
      setBusy(true)
      onError('')
      return promise
        .then((r) => {
          setBusy(false)
          if (typeof done === 'function') done(r)
          return refreshStatus()
        })
        .catch((e) => {
          setBusy(false)
          onError(errText(e))
        })
    }

    const closePair = () => {
      const cur = pairRef.current
      if (cur && cur.status === 'pending') void callChannel('qq', 'pairCancel', {}).catch(() => {})
      pairRef.current = null
      setPair(null)
    }
    const startPair = () => {
      setBusy(true)
      onError('')
      callChannel('qq', 'pairStart', { botId })
        .then((r) => {
          setBusy(false)
          const res = r || {}
          const matrix = res.qr && Number(res.qr.size) > 0 ? res.qr : null
          if (!matrix) return closePair()
          const ttl = Number(res.expiresInMs)
          pairRef.current = { status: 'pending', matrix: matrix, expiresAt: Date.now() + (Number.isFinite(ttl) && ttl > 0 ? ttl : 300000) }
          setPair(pairRef.current)
        })
        .catch((e) => {
          setBusy(false)
          onError(errText(e))
        })
    }
    const saveCreds = () => {
      const f = form || {}
      if (!String(f.appIdInput || '').trim() || !String(f.appSecretInput || '').trim()) return onError(tk('qq.form.required'))
      // Credentials filled = the bot is on (no per-bot switch in v4).
      return run(callChannel('qq', 'botsUpdate', { botId: botId, patch: { enabled: true, appId: String(f.appIdInput).trim(), appSecret: String(f.appSecretInput).trim() } }), () => {
        void reloadRecord()
        onChanged()
      })
    }
    const saveAdvanced = () => {
      const f = form || {}
      return run(
        callChannel('qq', 'botsUpdate', {
          botId: botId,
          patch: {
            dmPolicy: f.dmPolicy === 'open' ? 'open' : 'allowlist',
            allowedUserIds: String(f.allowedText || '')
              .split(/[\n,;]+/)
              .map((s) => s.trim())
              .filter(Boolean),
            groupPolicy: ['mention', 'all', 'off'].includes(f.groupPolicy) ? f.groupPolicy : 'mention',
            chunkChars: numOr(f.chunkChars, 1500),
            chunkDelayMs: Math.max(0, Math.trunc(Number(f.chunkDelayMs) || 0)),
            maxFileMB: numOr(f.maxFileMB, 20),
          },
        }),
        () => {
          void reloadRecord()
          onChanged()
        },
      )
    }

    const state = String((record && record.state) || (statusForState && Array.isArray(statusForState.bots) && statusForState.bots[0] && statusForState.bots[0].state) || 'idle')
    const stateColor = (s) => (s === 'online' ? '#52c41a' : s === 'error' ? '#ff4d4f' : s === 'connecting' || s === 'retrying' ? '#faad14' : '#8c8c8c')
    const hasCreds = Boolean(record && record.hasSecret)

    const fieldLocal = (label, control, hint) =>
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 10 } },
        h(Text, { strong: true, style: { fontSize: 13 } }, label),
        control,
        hint ? h(Text, { type: 'secondary', style: { fontSize: 12 } }, hint) : null,
      )

    return h(
      'div',
      null,
      stateBadge(stateColor(state), 'qq.state.' + state),
      notice ? h('div', { style: { color: '#52c41a', fontSize: 12, marginTop: 6 } }, notice) : null,
      state === 'online' ? h(PostPairLine, { label: label || 'QQ' }) : null,
      // Primary action: scan to create and bind the bot (no credentials typed by
      // hand). 手动填写 / 高级 stay collapsed until the user asks for them.
      !hasCreds
        ? h(
            'div',
            { style: { border: '1px solid var(--ft-border, #e5e7eb)', borderRadius: 8, padding: 12, margin: '10px 0', display: 'flex', flexDirection: 'column', gap: 8 } },
            h(Btn, { type: 'primary', disabled: busy || (pair && pair.status === 'pending'), onClick: startPair }, tk('qq.pair.connect')),
            pair && pair.status === 'pending'
              ? h(
                  'div',
                  { style: { display: 'flex', gap: 14, alignItems: 'center', flexWrap: 'wrap' } },
                  QrView({ qr: pair.matrix, label: tk('qq.pair.hint') }),
                  h('div', null, h('div', { style: { fontSize: 13 } }, tk('qq.pair.hint')), h('div', { style: { fontSize: 12, color: '#8c8c8c' } }, tk('qq.pair.waiting'))),
                )
              : null,
            pair && pair.status === 'expired' ? h('div', { style: { color: '#faad14', fontSize: 12 } }, tk('qq.pair.expired')) : null,
            pair && pair.status === 'error' ? h('div', { style: { color: '#ff4d4f', fontSize: 12 } }, `${tk('qq.pair.failed')}：${pair.error || ''}`) : null,
          )
        : null,
      form === null
        ? null
        : h(
            'div',
            null,
            folds('qq.layers', [
              fold('qq.manual', tk(hasCreds ? 'ch.credentials' : 'qq.pair.manual'), [
                !hasCreds ? h('div', { style: { color: '#8c8c8c', fontSize: 12, lineHeight: 1.7, marginBottom: 8 } }, tk('qq.pair.manualNote')) : null,
                h('div', { style: { color: '#8c8c8c', fontSize: 12, lineHeight: 1.7, marginBottom: 8 } }, tk('qq.form.step')),
                h(Btn, { size: 'small', disabled: busy, onClick: () => void callChannel('qq', 'openPlatform', {}).catch(() => {}) }, tk('qq.form.openPlatform')),
                h('div', { style: { height: 10 } }),
                fieldLocal('App ID', h(Input, { value: form.appIdInput, disabled: busy, spellCheck: false, onChange: (e) => setForm({ ...form, appIdInput: e.target.value }) })),
                fieldLocal('App Secret', h(Password, { value: form.appSecretInput, disabled: busy, spellCheck: false, autoComplete: 'off', onChange: (e) => setForm({ ...form, appSecretInput: e.target.value }) }), hasCreds ? tk('qq.form.secretKept') : null),
                h(Btn, { type: 'primary', disabled: busy, onClick: saveCreds }, tk('ch.save')),
              ]),
              fold('qq.advanced', tk('ch.advanced'), [
                fieldLocal(tk('ch.dmPolicy'), h(Radio.Group, { value: form.dmPolicy, disabled: busy, onChange: (e) => setForm({ ...form, dmPolicy: e.target.value }) }, h(Radio.Button, { value: 'allowlist' }, tk('ch.dmPolicy.allowlist')), h(Radio.Button, { value: 'open' }, tk('ch.dmPolicy.open')))),
                fieldLocal(tk('qq.allow.title'), h(TextArea, { value: form.allowedText, rows: 3, disabled: busy, spellCheck: false, onChange: (e) => setForm({ ...form, allowedText: e.target.value }) }), tk('qq.allow.hint')),
                fieldLocal(tk('ch.groupPolicy'), h(Radio.Group, { value: form.groupPolicy, disabled: busy, onChange: (e) => setForm({ ...form, groupPolicy: e.target.value }) }, h(Radio.Button, { value: 'mention' }, tk('ch.groupPolicy.mention')), h(Radio.Button, { value: 'all' }, tk('ch.groupPolicy.all')), h(Radio.Button, { value: 'off' }, tk('ch.groupPolicy.off')))),
                h(
                  'div',
                  { style: { display: 'flex', gap: 16, flexWrap: 'wrap' } },
                  fieldLocal(tk('ch.chunkChars'), h(InputNumber, { value: form.chunkChars, min: 200, max: 2000, disabled: busy, onChange: (v) => setForm({ ...form, chunkChars: v }) })),
                  fieldLocal(tk('ch.chunkDelayMs'), h(InputNumber, { value: form.chunkDelayMs, min: 0, max: 60000, disabled: busy, onChange: (v) => setForm({ ...form, chunkDelayMs: v }) })),
                  fieldLocal(tk('ch.maxFileMB'), h(InputNumber, { value: form.maxFileMB, min: 1, max: 100, disabled: busy, onChange: (v) => setForm({ ...form, maxFileMB: v }) })),
                ),
                h(Btn, { type: 'primary', disabled: busy, onClick: saveAdvanced }, tk('ch.save')),
              ]),
            ]),
            h('div', { style: { marginTop: 10, fontSize: 12, color: '#8c8c8c' } }, tk('ch.personaNote')),
          ),
    )
  }

  // ── channel: feishu ───────────────────────────────────────────────────────
  copy(
    {
      'fs.brand': '服务',
      'fs.brand.feishu': '飞书',
      'fs.brand.lark': 'Lark',
      'fs.brand.hint': '这个应用属于哪一套服务：飞书是面向中国区的版本，Lark 是国际版；两者账号与应用互不相通。',
      'fs.pair.start': '扫码创建应用',
      'fs.pair.hint': '用手机扫一扫，在手机上确认后会自动创建选定服务上的应用。',
      'fs.pair.waiting': '等待扫码…',
      'fs.pair.slowDown': '已扫码，正在确认…',
      'fs.pair.done': '应用已创建并连接。',
      'fs.pair.finish': '完成',
      'fs.pair.denied': '你在手机上取消了授权。',
      'fs.pair.expired': '二维码已过期。',
      'fs.pair.failed': '创建失败：',
      'fs.pair.retry': '重新生成二维码',
      'fs.pair.mismatch': '注意：手机上确认的应用属于另一套服务（{服务}）；凭证已按该服务保存，机器人会连到那边。',
      'fs.fallbackHint': '收不到消息时：到「事件与回调」选长连接接收事件，并在「版本管理」发布一个版本。',
      'fs.form.manual': '手动填写',
      'fs.form.manualHint': '已有自建应用时，把开放平台里的 App ID 与 App Secret 填在下面。',
      'fs.form.appSecretHint': '只保存在本机。编辑时留空或保留圆点表示不改动。',
      'fs.form.test': '测试连接',
      'fs.form.testOk': '连接成功',
      'fs.form.console': '打开开放平台',
      'fs.form.doc': '事件订阅说明',
      'fs.form.required': '请填写 App ID 和 App Secret',
      'fs.diag': '检查应用',
      'fs.state.online': '在线',
      'fs.state.connecting': '连接中',
      'fs.state.reconnecting': '重连中',
      'fs.state.error': '异常',
      'fs.state.off': '未连接',
      'fs.state.disabled': '已停用',
    },
    {
      'fs.brand': 'Service',
      'fs.brand.feishu': 'Feishu',
      'fs.brand.lark': 'Lark',
      'fs.brand.hint': 'Which service this app belongs to. Feishu is the China version, Lark the international one; accounts and apps do not carry over between them.',
      'fs.pair.start': 'Create app by scanning',
      'fs.pair.hint': 'Scan with your phone and confirm; the app is created on the selected service.',
      'fs.pair.waiting': 'Waiting for the scan…',
      'fs.pair.slowDown': 'Scanned — confirming…',
      'fs.pair.done': 'App created and connected.',
      'fs.pair.finish': 'Done',
      'fs.pair.denied': 'Authorization was declined on the phone.',
      'fs.pair.expired': 'The code expired.',
      'fs.pair.failed': 'Creation failed: ',
      'fs.pair.retry': 'Generate a new code',
      'fs.pair.mismatch': 'Note: the app was created on the other service ({服务}); the credentials are saved for that service and the bot will connect there.',
      'fs.fallbackHint': 'If messages do not arrive: pick the long-connection mode under Events & Callbacks and publish a version.',
      'fs.form.manual': 'Enter credentials manually',
      'fs.form.manualHint': 'Already have a custom app? Paste its App ID and App Secret below.',
      'fs.form.appSecretHint': 'Stored on this machine only. While editing, leave the dots to keep the stored value.',
      'fs.form.test': 'Test connection',
      'fs.form.testOk': 'Connected',
      'fs.form.console': 'Open developer console',
      'fs.form.doc': 'Event subscription docs',
      'fs.form.required': 'App ID and App Secret are required',
      'fs.diag': 'Check app',
      'fs.state.online': 'Online',
      'fs.state.connecting': 'Connecting',
      'fs.state.reconnecting': 'Reconnecting',
      'fs.state.error': 'Error',
      'fs.state.off': 'Not connected',
      'fs.state.disabled': 'Disabled',
    },
  )

  const FeishuPair = ({ brand, botId, busy, setBusy, onDone, onComplete, onError, onChanged }) => {
    const [start, setStart] = React.useState(null)
    const [snap, setSnap] = React.useState(null)
    const [error, setError] = React.useState('')
    const timerRef = React.useRef(null)
    const genRef = React.useRef(0)
    const aliveRef = React.useRef(true)

    // React 18 StrictMode mounts, cleans up and mounts AGAIN: the flag must be
    // re-armed here or every pairStart answer after the remount is dropped.
    React.useEffect(() => {
      aliveRef.current = true
      return () => {
        aliveRef.current = false
        genRef.current += 1
        if (timerRef.current) clearTimeout(timerRef.current)
      }
    }, [])

    const terminal = { completed: 1, denied: 1, expired: 1, error: 1, cancelled: 1 }
    const status = (snap && snap.status) || 'polling'
    const done = Boolean(terminal[status])

    const begin = () => {
      const gen = ++genRef.current
      if (timerRef.current) clearTimeout(timerRef.current)
      setError('')
      setSnap(null)
      setStart(null)
      setBusy(true)
      callChannel('feishu', 'pairStart', { brand, botId })
        .then((res) => {
          setBusy(false)
          if (!aliveRef.current || genRef.current !== gen) return
          setStart(res || {})
          setSnap({ status: (res && res.status) || 'polling' })
          const tick = () => {
            callChannel('feishu', 'pairPoll', {})
              .then((cur) => {
                if (!aliveRef.current || genRef.current !== gen || !cur) return
                setSnap(cur)
                if (terminal[cur.status]) {
                  if (cur.status === 'completed') {
                    if (onChanged) onChanged()
                    // The channel itself is ready the moment the scan completes:
                    // the create flow must not wait for the local 完成 click.
                    if (typeof onComplete === 'function') onComplete(cur)
                  }
                  return
                }
                timerRef.current = setTimeout(tick, Math.max(200, Number(res && res.intervalMs) || 1500))
              })
              .catch(() => {
                if (aliveRef.current && genRef.current === gen) timerRef.current = setTimeout(tick, 1500)
              })
          }
          tick()
        })
        .catch((e) => {
          setBusy(false)
          setError(errText(e))
        })
    }

    const stop = () => {
      genRef.current += 1
      if (timerRef.current) clearTimeout(timerRef.current)
      void callChannel('feishu', 'pairCancel', {}).catch(() => {})
      setStart(null)
      setSnap(null)
    }

    const brandName = (b) => tk(b === 'lark' ? 'fs.brand.lark' : 'fs.brand.feishu')

    if (!start) {
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 8, margin: '8px 0' } },
        h(Btn, { type: 'primary', disabled: busy, onClick: begin }, tk('fs.pair.start')),
        h(Text, { type: 'secondary', style: { fontSize: 12 } }, tk('fs.pair.hint')),
        error ? h(Alert, { type: 'error', showIcon: false, message: error }) : null,
      )
    }
    if (done) {
      const reason =
        status === 'denied' ? tk('fs.pair.denied') : status === 'expired' ? tk('fs.pair.expired') : `${tk('fs.pair.failed')}${(snap && snap.message) || error || ''}`
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 8, margin: '8px 0' } },
        status === 'completed'
          ? h(Alert, { type: 'success', showIcon: false, message: tk('fs.pair.done') })
          : h(Alert, { type: 'error', showIcon: false, message: reason }),
        snap && snap.mismatch ? h(Alert, { type: 'warning', showIcon: false, message: String(tk('fs.pair.mismatch')).replace('{服务}', brandName(snap.brand)) }) : null,
        h(
          'div',
          { style: { display: 'flex', gap: 10 } },
          status === 'completed' ? h(Btn, { type: 'primary', disabled: busy, onClick: () => onDone(snap) }, tk('fs.pair.finish')) : h(Btn, { type: 'primary', disabled: busy, onClick: begin }, tk('fs.pair.retry')),
        ),
      )
    }
    return h(
      'div',
      { style: { display: 'flex', gap: 16, alignItems: 'flex-start', margin: '8px 0', flexWrap: 'wrap' } },
      QrView({ qr: start.qr, label: tk('fs.pair.start') }),
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 360 } }, h(Text, { strong: true }, status === 'slow_down' ? tk('fs.pair.slowDown') : tk('fs.pair.waiting')), h(Btn, { disabled: busy, onClick: stop }, tk('ch.cancel'))),
    )
  }

  const FeishuPanel = ({ botId, busy, setBusy, onError, onChanged, onReady, onBotId, label, status, draftBrand, refreshStatus, excludeBotIds, draft }) => {
    // A draft must not read the shared channel status (another agent's app).
    const statusForState = draft === true ? null : status
    const [record, reloadRecord] = useBotRecord('feishu', botId, excludeBotIds)
    const [form, setForm] = React.useState(null)
    const [testResult, setTestResult] = React.useState(null)
    const brandOf = (b) => (b === 'lark' || b === 'feishu' ? b : '')

    const formFrom = (bot) => ({
      brand: brandOf(bot.brand) || brandOf(draftBrand) || 'feishu',
      appId: bot.appId || '',
      appSecret: bot.appSecret || '',
      allowedUserIds: (bot.allowedUserIds || []).join('\n'),
      dmPolicy: bot.dmPolicy || 'allowlist',
      groupPolicy: bot.groupPolicy || 'mention',
    })
    React.useEffect(() => {
      if (record && form === null) setForm(formFrom(record))
    }, [record, form])

    const run = (promise, done) => {
      setBusy(true)
      onError('')
      return promise
        .then((r) => {
          setBusy(false)
          if (typeof done === 'function') done(r)
          return refreshStatus()
        })
        .catch((e) => {
          setBusy(false)
          onError(errText(e))
        })
    }
    const saveCreds = () => {
      const f = form || {}
      if (!String(f.appId || '').trim() || !String(f.appSecret || '').trim()) return onError(tk('fs.form.required'))
      // Credentials filled = the bot is on (no per-bot switch in v4).
      return run(
        callChannel('feishu', 'botsUpdate', { botId: botId, patch: { enabled: true, brand: f.brand === 'lark' ? 'lark' : 'feishu', appId: String(f.appId).trim(), appSecret: String(f.appSecret).trim() } }),
        () => {
          setTestResult(null)
          void reloadRecord()
          onChanged()
        },
      )
    }
    const saveAdvanced = () => {
      const f = form || {}
      return run(
        callChannel('feishu', 'botsUpdate', {
          botId: botId,
          patch: {
            allowedUserIds: String(f.allowedUserIds || '')
              .split(/[\n,;]+/)
              .map((s) => s.trim())
              .filter(Boolean),
            dmPolicy: f.dmPolicy,
            groupPolicy: f.groupPolicy,
          },
        }),
        () => {
          void reloadRecord()
          onChanged()
        },
      )
    }
    const testConn = (payload) => {
      if (payload && (payload.what === 'console' || payload.what === 'subscribe')) return void run(callChannel('feishu', 'openConsole', { what: payload.what, brand: payload.brand }))
      setBusy(true)
      setTestResult(null)
      callChannel('feishu', 'testConnection', payload)
        .then((r) => {
          setBusy(false)
          setTestResult({ ok: true, appName: (r && r.appName) || '', hint: (r && r.hint) || '' })
          if (typeof onReady === 'function') onReady()
        })
        .catch((e) => {
          setBusy(false)
          setTestResult({ ok: false, message: errText(e) })
        })
    }

    const state = String((record && record.state) || 'off')
    // `botsList` only carries public bot fields (no connection state): the
    // post-pair line must read the CHANNEL status, same as the other panels.
    const online = state === 'online' || snapshotReady(statusForState, botId)
    const stateColor = (s) => (s === 'online' ? '#52c41a' : s === 'error' ? '#ff4d4f' : s === 'connecting' || s === 'reconnecting' ? '#faad14' : '#8c8c8c')
    const hasCreds = Boolean(record && record.appSecret)
    const brandTag = (b) => h(Tag, { color: b === 'lark' ? 'blue' : 'geekblue' }, tk(b === 'lark' ? 'fs.brand.lark' : 'fs.brand.feishu'))

    const localField = (label, control, hint) =>
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 10 } },
        h(Text, { strong: true, style: { fontSize: 13 } }, label),
        control,
        hint ? h(Text, { type: 'secondary', style: { fontSize: 12 } }, hint) : null,
      )

    const manualLayer = () => {
      const f = form
      if (!f) return null
      return fold('fs.manual', tk('fs.form.manual'), [
        h('div', { style: { border: '1px solid var(--ft-border, #e5e7eb)', borderRadius: 8, padding: 12, margin: '8px 0', fontSize: 13, lineHeight: 1.8 } }, [
          h('div', { key: 'b', style: { color: '#8c8c8c' } }, tk('fs.form.manualHint')),
          h(
            'div',
            { key: 'a', style: { display: 'flex', gap: 8, marginTop: 6 } },
            h(Btn, { size: 'small', disabled: busy, onClick: () => testConn({ what: 'console', brand: f.brand }) }, tk('fs.form.console')),
            h(Btn, { size: 'small', disabled: busy, onClick: () => testConn({ what: 'subscribe', brand: f.brand }) }, tk('fs.form.doc')),
          ),
        ]),
        localField('App ID', h(Input, { value: f.appId, disabled: busy, spellCheck: false, onChange: (e) => setForm({ ...f, appId: e.target.value }) })),
        localField('App Secret', h(Password, { value: f.appSecret, disabled: busy, spellCheck: false, autoComplete: 'off', onChange: (e) => setForm({ ...f, appSecret: e.target.value }) }), tk('fs.form.appSecretHint')),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10, flexWrap: 'wrap' } },
          h(Btn, { disabled: busy, onClick: () => testConn({ appId: f.appId, appSecret: f.appSecret, botId: botId }) }, tk('fs.form.test')),
          h(Btn, { type: 'primary', disabled: busy, onClick: saveCreds }, tk('ch.save')),
          testResult
            ? h(Text, { type: testResult.ok ? 'success' : 'danger', style: { fontSize: 12 } }, testResult.ok ? `${tk('fs.form.testOk')}：${testResult.appName || '—'}${testResult.hint ? ` · ${testResult.hint}` : ''}` : testResult.message)
            : null,
        ),
      ])
    }

    const advancedLayer = () => {
      const f = form
      if (!f) return null
      return fold('fs.advanced', tk('ch.advanced'), [
        localField(tk('ch.allowlist'), h(TextArea, { value: f.allowedUserIds, rows: 3, disabled: busy, spellCheck: false, placeholder: 'ou_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', onChange: (e) => setForm({ ...f, allowedUserIds: e.target.value }) }), tk('ch.allowlistHint')),
        h(
          'div',
          { style: { display: 'flex', gap: 24, flexWrap: 'wrap' } },
          localField(tk('ch.dmPolicy'), h(Radio.Group, { value: f.dmPolicy, disabled: busy, onChange: (e) => setForm({ ...f, dmPolicy: e.target.value }) }, h(Radio.Button, { value: 'allowlist' }, tk('ch.dmPolicy.allowlist')), h(Radio.Button, { value: 'open' }, tk('ch.dmPolicy.open')))),
          localField(tk('ch.groupPolicy'), h(Radio.Group, { value: f.groupPolicy, disabled: busy, onChange: (e) => setForm({ ...f, groupPolicy: e.target.value }) }, h(Radio.Button, { value: 'mention' }, tk('ch.groupPolicy.mention')), h(Radio.Button, { value: 'all' }, tk('ch.groupPolicy.all')), h(Radio.Button, { value: 'off' }, tk('ch.groupPolicy.off')))),
        ),
        h('div', { style: { color: '#8c8c8c', fontSize: 12, lineHeight: 1.7, marginBottom: 8 } }, tk('fs.fallbackHint')),
        h(
          'div',
          { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' } },
          h(Btn, { type: 'primary', disabled: busy, onClick: saveAdvanced }, tk('ch.save')),
          h(Btn, { disabled: busy, onClick: () => run(callChannel('feishu', 'diagnose', { botId: botId })) }, tk('fs.diag')),
        ),
      ])
    }

    const brandRadio = (value, onChange) =>
      h(
        Radio.Group,
        { value: value, disabled: busy, onChange: (e) => onChange(e.target.value) },
        h(Radio.Button, { value: 'feishu' }, tk('fs.brand.feishu')),
        h(Radio.Button, { value: 'lark' }, tk('fs.brand.lark')),
      )

    return h(
      'div',
      null,
      stateBadge(stateColor(state), 'fs.state.' + state),
      online
        ? h(PostPairLine, { label: (record && record.brand) === 'lark' ? tk('fs.brand.lark') : (record && record.brand) === 'feishu' ? tk('fs.brand.feishu') : label || 'Feishu / Lark' })
        : null,
      record && record.appId ? h('div', { style: { margin: '6px 0' } }, brandTag(record.brand), h(Tag, null, record.appId)) : null,
      localField(tk('fs.brand'), brandRadio(form ? form.brand : 'feishu', (v) => setForm({ ...(form || {}), brand: v })), tk('fs.brand.hint')),
      // Primary action: scan-to-create. The manual credentials and everything
      // else stay collapsed until the user asks for them.
      !hasCreds
        ? h(FeishuPair, {
            brand: form ? form.brand : brandOf(draftBrand) || 'feishu',
            botId: botId,
            busy: busy,
            setBusy: setBusy,
            onError: onError,
            onComplete: (pairSnap) => {
              // Create flow: the scan created the channel's own app record — the
              // page must adopt THAT id, never allocate a second one. Fires the
              // moment the platform hands the credentials over.
              if (pairSnap && pairSnap.botId && typeof onBotId === 'function') onBotId(String(pairSnap.botId))
              if (typeof onReady === 'function') onReady()
            },
            onDone: (pairSnap) => {
              if (pairSnap && pairSnap.botId && typeof onBotId === 'function') onBotId(String(pairSnap.botId))
              if (typeof onReady === 'function') onReady()
              setForm(null)
              void reloadRecord()
              onChanged()
            },
            onChanged: onChanged,
          })
        : null,
      form === null
        ? null
        : h(
            'div',
            null,
            folds('fs.layers', [hasCreds ? manualLayer() : null, advancedLayer()]),
            h('div', { style: { marginTop: 10, fontSize: 12, color: '#8c8c8c' } }, tk('ch.personaNote')),
          ),
    )
  }

  // ── channel: signal ───────────────────────────────────────────────────────
  copy(
    {
      'sg.note': '仅支持单聊，群聊不处理。文件保存在本机，每条对话都会出现在任务列表里。手机端可以随时在「设置 → 已连接的设备」里移除这台电脑。',
      'sg.runtime.size': '需要下载约 {n}，首次安装要几分钟。',
      'sg.runtime.ready': '运行环境已就绪',
      'sg.runtime.missing': '运行环境缺失（Java 与 signal-cli）',
      'sg.runtime.download': '下载运行环境',
      'sg.runtime.delete': '删除运行环境',
      'sg.runtime.deleteConfirm': '删除后渠道无法收发消息，确定删除？',
      'sg.pair.hint': '这个智能体还没有自己的手机号。点下面的按钮生成二维码，然后用手机 Signal 扫。',
      'sg.pair.phone': '手机步骤：Signal → 设置 → 已连接的设备 → 关联新设备。',
      'sg.pair.waiting': '等待手机扫码确认…',
      'sg.pair.expired': '二维码已过期，点「生成二维码」再试一次。',
      'sg.pair.start': '生成二维码',
      'sg.pair.cancel': '取消',
      'sg.chunkChars': '文本分片长度',
      'sg.chunkCharsHint': '长回复会自动拆成多条发送；这里限制每条最多多少字。',
      'sg.dmPolicyHint': '选「仅下列联系人」时，只有名单里的号码会得到回复；名单为空则谁都不回。',
      'sg.allowed': '允许的联系人',
      'sg.allowedHint': '一行填一个对方的号码（要带国家码，例如 +861****0000）或对方的 UUID；这台电脑自己的号码不用填。',
      'sg.state.disabled': '已关闭',
      'sg.state.need-runtime': '未安装运行环境',
      'sg.state.unsupported': '当前系统不支持',
      'sg.state.downloading': '正在下载运行环境',
      'sg.state.logged-out': '未关联设备',
      'sg.state.waiting-link': '等待手机扫码',
      'sg.state.connected': '已连接',
      'sg.state.starting': '正在启动',
      'sg.state.error': '异常',
      'sg.removeConfirm': '删除这个手机号？它的登录凭证会被清除，之后要重新扫码关联。',
      'sg.qrFor': '正在关联 {name}',
    },
    {
      'sg.note': 'Direct messages only; group chats are ignored. Files stay on this machine, and every conversation shows up in the task list. You can remove this computer from your phone under Settings → Linked devices at any time.',
      'sg.runtime.size': 'About {n} to download; the first install takes a few minutes.',
      'sg.runtime.ready': 'Runtime ready',
      'sg.runtime.missing': 'Runtime missing (Java and signal-cli)',
      'sg.runtime.download': 'Download runtime',
      'sg.runtime.delete': 'Delete runtime',
      'sg.runtime.deleteConfirm': 'The channel cannot send or receive until it is downloaded again. Delete?',
      'sg.pair.hint': 'This agent has no phone number yet. Click the button to get a QR code, then scan it with Signal on your phone.',
      'sg.pair.phone': 'On your phone: Signal → Settings → Linked devices → Link new device.',
      'sg.pair.waiting': 'Waiting for the phone to confirm…',
      'sg.pair.expired': 'The QR code expired. Click “Create QR code” and try again.',
      'sg.pair.start': 'Create QR code',
      'sg.pair.cancel': 'Cancel',
      'sg.chunkChars': 'Text chunk size',
      'sg.chunkCharsHint': 'Long replies are split into several messages; this is the maximum number of characters per message.',
      'sg.dmPolicyHint': 'With “Only the contacts below”, only the numbers on the list get a reply; an empty list answers nobody.',
      'sg.allowed': 'Allowed contacts',
      'sg.allowedHint': 'One per line: the number of the person who may message this account (with its country code, e.g. +861****0000), or their UUID.',
      'sg.state.disabled': 'Disabled',
      'sg.state.need-runtime': 'Runtime not installed',
      'sg.state.unsupported': 'Unsupported on this system',
      'sg.state.downloading': 'Downloading the runtime',
      'sg.state.logged-out': 'No device linked',
      'sg.state.waiting-link': 'Waiting for the phone',
      'sg.state.connected': 'Connected',
      'sg.state.starting': 'Starting',
      'sg.state.error': 'Error',
      'sg.removeConfirm': 'Delete this number? Its sign-in is cleared and you will link again.',
      'sg.qrFor': 'Linking {name}',
    },
  )

  /**
   * Signal = ONE bot per agent, the same shape as WeChat: this panel renders
   * exactly THIS agent's own record (state dot + text, enable switch, 重连,
   * 删除 = 断开渠道, folded 高级) or, while nothing is linked yet, ONE entry that
   * links a brand-new phone. The channel's other records are never listed and
   * never reused.
   */
  const SignalPanel = ({ botId, status, busy, setBusy, onError, onChanged, onReady, onBotId, label, refreshStatus, excludeBotIds, draft, onClearChannel }) => {
    // A draft panel must not read the shared channel status (another agent's
    // linked phone): only THIS flow's own record may drive the badge.
    const statusForState = draft === true ? null : status
    const [record, reloadRecord] = useBotRecord('signal', botId, excludeBotIds)
    const [pair, setPair] = React.useState(null)
    const [now, setNow] = React.useState(() => Date.now())
    const [allowlist, setAllowlist] = React.useState(null)
    const [acct, setAcct] = React.useState(null)
    const pairRef = React.useRef(null)

    React.useEffect(() => {
      let alive = true
      const clock = setInterval(() => {
        if (alive) setNow(Date.now())
      }, 1000)
      return () => {
        alive = false
        clearInterval(clock)
      }
    }, [])

    // THIS agent's own record, BY ID (never the channel's first record).
    const own = botId ? botOf(status, botId) || record || null : null
    const state = String((own && own.state) || 'logged-out')
    const paired = Boolean(own && (own.hasAccount === true || own.hasToken === true || own.connected === true))
    const connected = paired && draft !== true && Boolean(own && own.connected === true)
    // The runtime belongs to the MACHINE, not to another agent's account, so it
    // is read from the raw snapshot even in the create flow.
    const rt = (status && status.runtime) || {}
    const rtState = String((status && status.state) || '')
    const size = fmtBytes(rt.downloadBytes)
    const progress = rt.progress && rt.progress.percent != null ? Number(rt.progress.percent) : null

    // The per-account dmPolicy / allowlist, seeded once per record.
    React.useEffect(() => {
      let alive = true
      setAllowlist(null)
      setAcct(null)
      if (!botId) return () => { alive = false }
      void Promise.all([
        callChannel('signal', 'allowlistText', { botId: botId }).catch(() => null),
        callChannel('signal', 'globalGet', { botId: botId }).catch(() => null),
      ]).then(([text, cfg]) => {
        if (!alive) return
        if (text && typeof text.text === 'string') setAllowlist((prev) => (prev !== null ? prev : text.text))
        else {
          const raw = (cfg && cfg.allowedUserIds) || (status && status.config && status.config.allowedUserIds)
          const fallback = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.join('\n') : ''
          setAllowlist((prev) => (prev !== null ? prev : fallback))
        }
        const policy = (text && text.dmPolicy) || (cfg && cfg.dmPolicy)
        if (policy) setAcct({ dmPolicy: policy === 'open' ? 'open' : 'allowlist' })
      })
      return () => { alive = false }
    }, [botId])

    // The link belongs to ONE record:
    //   * that record connects → the code goes away;
    //   * the same phone number is already on file under an OLDER agent's record
    //     → the channel ADOPTS it and reports the resolved id in
    //     `status.pairing`; the create flow hands THAT id over so the account
    //     transfers (the old agent loses it and reads offline).
    React.useEffect(() => {
      const resolved = status && status.pairing
      if (draft === true && resolved && resolved.status === 'confirmed' && resolved.botId) {
        pairRef.current = null
        setPair(null)
        if (typeof onBotId === 'function') onBotId(String(resolved.botId))
        if (typeof onReady === 'function') onReady()
        return
      }
      const cur = pairRef.current
      if (!cur || !cur.botId) return
      const row = botOf(status, cur.botId)
      if (!row) return
      if (row.connected === true || String(row.state) === 'connected') {
        pairRef.current = null
        setPair(null)
        if (typeof onBotId === 'function') onBotId(String(cur.botId))
        if (typeof onReady === 'function') onReady()
      }
    }, [status, draft, onReady, onBotId])

    const run = (promise, done) => {
      setBusy(true)
      onError('')
      return promise
        .then((r) => {
          setBusy(false)
          if (typeof done === 'function') done(r)
          return refreshStatus()
        })
        .catch((e) => {
          setBusy(false)
          onError(errText(e))
        })
    }
    const done = () => {
      void reloadRecord()
      onChanged()
    }

    const idOf = (res) => String((res && res.bot && res.bot.id) || (res && res.botId) || (res && res.id) || '')
    const startPair = (id, res) => {
      const matrix = res && res.qr && Number(res.qr.size) > 0 ? res.qr : null
      const ttl = Number(res && res.expiresInMs)
      const rec = { botId: String(id || ''), qr: matrix, expiresAt: Date.now() + (Number.isFinite(ttl) && ttl > 0 ? ttl : 300000) }
      pairRef.current = rec
      setPair(rec)
      if (rec.botId && typeof onBotId === 'function') onBotId(rec.botId)
    }

    // 「生成二维码」 = link a NEW phone, always:
    //   * the record already exists (edit view) → start the link for IT;
    //   * no record yet (create flow) → the channel allocates the draft record
    //     and starts its link; the page adopts that exact id afterwards.
    const connect = () => {
      if (botId) return startLink(botId)
      setBusy(true)
      onError('')
      return callChannel('signal', 'botsAdd', { bot: { label: String(label || 'Signal'), enabled: false }, enabled: false })
        .then((res) => {
          const id = idOf(res)
          if (!id) throw new Error('channel did not return a bot id')
          if (res && res.qr) return startPair(id, res)
          return callChannel('signal', 'pairStart', { botId: id }).then((r) => startPair(id, r))
        })
        .then(() => refreshStatus())
        .catch((e) => onError(errText(e)))
        .finally(() => setBusy(false))
    }
    const startLink = (id) => run(callChannel('signal', 'pairStart', { botId: id }), (r) => startPair(id, r))

    // 取消 stops the link AND, in the create flow, drops the record the flow
    // allocated (its credential directory too) — no unowned account survives a
    // cancelled create. In the edit view the record is the agent's OWN (bound),
    // so only the link is stopped.
    const cancelPair = () => {
      const cur = pairRef.current
      pairRef.current = null
      setPair(null)
      if (!cur || !cur.botId || draft !== true) return
      setBusy(true)
      onError('')
      callChannel('signal', 'pairCancel', { botId: cur.botId })
        .catch(() => null)
        .then(() => callChannel('signal', 'botsRemove', { botId: cur.botId }))
        .then(() => refreshStatus())
        .then(done)
        .catch((e) => onError(errText(e)))
        .finally(() => setBusy(false))
    }
    const reconnect = () => {
      // Nothing linked yet, or a link already refused: only a fresh QR helps.
      // Anything else restarts THIS record's connection.
      if (!paired || state === 'waiting-link') return startLink(botId)
      return run(callChannel('signal', 'botsReconnect', { botId: botId }), done)
    }
    const toggle = (enabled) => run(callChannel('signal', 'botsSetEnabled', { botId: botId, enabled: enabled === true }), done)
    const removeOwn = () => {
      if (draft !== true && typeof onClearChannel === 'function') return onClearChannel()
      return run(callChannel('signal', 'botsRemove', { botId: botId }), done)
    }
    const saveAccount = (patch) => run(callChannel('signal', 'globalSet', { botId: botId, patch: patch }), done)

    const expired = Boolean(pair && pair.expiresAt && now > pair.expiresAt)
    const pairName = accountNameOf(botOf(status, pair && pair.botId) || own || {})
    const focusCfg = (status && status.config) || {}
    const dmPolicy = (acct && acct.dmPolicy) || (own && own.dmPolicy === 'open' ? 'open' : 'allowlist')
    const allowText = allowlist === null ? '' : allowlist
    const stateColor = (s) =>
      s === 'connected' ? '#52c41a' : s === 'error' ? '#ff4d4f' : s === 'waiting-link' || s === 'starting' || s === 'downloading' || s === 'need-runtime' ? '#faad14' : '#8c8c8c'
    const runtimeDelete =
      (rt.hasJre || rt.hasApp) && !paired
        ? h(
            Popconfirm,
            { title: tk('sg.runtime.deleteConfirm'), onConfirm: () => void run(callChannel('signal', 'runtimeDelete', {})), okText: tk('common.ok'), cancelText: tk('common.cancel') },
            h(Btn, { disabled: busy }, tk('sg.runtime.delete')),
          )
        : null

    return h(
      'div',
      null,
      // ONE status line for this agent's own record + the runtime facts.
      own
        ? h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 8 } },
            stateBadge(stateColor(state), 'sg.state.' + state),
            accountNameOf(own) ? h(Tag, { color: connected ? 'green' : undefined }, accountNameOf(own)) : null,
            h('span', { style: { flex: 1 } }),
            paired ? h(Switch, { checked: own.enabled !== false, disabled: busy, 'aria-label': tk('ch.enable'), onChange: (v) => toggle(v === true) }) : null,
            paired ? h(Btn, { size: 'small', disabled: busy, onClick: reconnect }, tk('ch.reconnect')) : null,
            paired
              ? h(
                  Popconfirm,
                  { title: draft === true ? tk('sg.removeConfirm') : tk('ch.clearConfirm'), onConfirm: removeOwn, okText: tk('common.ok'), cancelText: tk('common.cancel') },
                  h(
                    Btn,
                    {
                      size: 'small',
                      danger: true,
                      disabled: busy,
                      'aria-label': draft === true ? tk('list.delete') : tk('ch.clear'),
                      title: draft === true ? tk('list.delete') : tk('ch.clear'),
                    },
                    h(TrashIcon, null),
                  ),
                )
              : null,
          )
        : null,
      h('div', { style: { fontSize: 12, color: '#8c8c8c', marginTop: 6 } }, rt.ready ? tk('sg.runtime.ready') : `${tk('sg.runtime.missing')}${size ? ` — ${String(tk('sg.runtime.size')).replace('{n}', size)}` : ''}`),
      progress != null ? h(Progress, { percent: Math.max(0, Math.min(100, Math.round(progress))), size: 'small', status: 'active' }) : null,
      connected ? h(PostPairLine, { label: label || 'Signal' }) : null,
      // Primary action — the ONLY entry while this agent owns no linked phone
      // yet: link a brand-new one. No account list, no 「可选用」, no 添加账号.
      !paired
        ? h(
            'div',
            { style: { border: '1px solid var(--ft-border, #e5e7eb)', borderRadius: 8, padding: 12, margin: '10px 0', display: 'flex', flexDirection: 'column', gap: 8 } },
            h('div', { style: { color: '#8c8c8c', fontSize: 12, lineHeight: 1.7 } }, tk('sg.pair.hint')),
            h(
              'div',
              { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' } },
              h(Btn, { type: 'primary', disabled: busy || Boolean(pair), onClick: connect }, tk('sg.pair.start')),
              rtState === 'need-runtime' || rtState === 'unsupported'
                ? h(Btn, { type: 'primary', disabled: busy || !rt.supported, onClick: () => void run(callChannel('signal', 'runtimeInstall', {})) }, tk('sg.runtime.download'))
                : null,
              pair ? h(Btn, { disabled: busy, onClick: cancelPair }, tk('sg.pair.cancel')) : null,
            ),
            pair && pair.qr
              ? h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, marginTop: 4 } },
                  QrView({ qr: pair.qr, label: tk('sg.pair.start') }),
                  h('div', { style: { fontSize: 12, color: expired ? '#ff4d4f' : '#8c8c8c' } }, expired ? tk('sg.pair.expired') : tk('sg.pair.waiting')),
                  h('div', { style: { fontSize: 12, color: '#8c8c8c', textAlign: 'center' } }, tk('sg.pair.phone')),
                  pairName ? h('div', { style: { fontSize: 12, color: '#8c8c8c' } }, String(tk('sg.qrFor')).replace('{name}', pairName)) : null,
                )
              : null,
          )
        : null,
      // 高级: who may talk to this account, plus chunking and the runtime wipe.
      botId
        ? folds('sg.layers', [
            fold('sg.advanced', tk('ch.advanced'), [
              field(
                tk('ch.dmPolicy'),
                h(
                  Select,
                  { value: dmPolicy, style: { width: 300 }, disabled: busy, onChange: (v) => void saveAccount({ dmPolicy: v }) },
                  h(Select.Option, { value: 'allowlist' }, tk('ch.dmPolicy.allowlist')),
                  h(Select.Option, { value: 'open' }, tk('ch.dmPolicy.open')),
                ),
                tk('sg.dmPolicyHint'),
              ),
              field(
                tk('sg.allowed'),
                h(TextArea, {
                  value: allowText,
                  rows: 3,
                  disabled: busy || allowlist === null,
                  spellCheck: false,
                  onChange: (e) => setAllowlist(e.target.value),
                  onBlur: (e) => void saveAccount({ allowedUserIds: e.target.value }),
                }),
                dmPolicy === 'allowlist' && allowlist !== null && !String(allowText).trim() ? tk('ch.allowlistEmpty') : tk('sg.allowedHint'),
              ),
              field(tk('sg.chunkChars'), h(InputNumber, { value: Number(focusCfg.chunkChars) || 1800, min: 200, max: 2000, disabled: busy, onBlur: (e) => void run(callChannel('signal', 'globalSet', { patch: { chunkChars: numOr(e.target.value, 1800) } })) }), tk('sg.chunkCharsHint')),
              field(tk('ch.maxFileMB'), h(InputNumber, { value: Number(focusCfg.maxFileMB) || 25, min: 1, max: 100, disabled: busy, onBlur: (e) => void run(callChannel('signal', 'globalSet', { patch: { maxFileMB: numOr(e.target.value, 25) } })) })),
              runtimeDelete ? h('div', { style: { marginTop: 4 } }, runtimeDelete) : null,
            ]),
          ])
        : null,
      h('div', { style: { color: '#8c8c8c', fontSize: 12, lineHeight: 1.7, marginTop: 8 } }, tk('sg.note')),
    )
  }

  // Channel id -> panel. The channel registry is discovered by the backend from
  // channels/<id>/index.js; this map mirrors it.
  const CHANNEL_PANELS = {
    telegram: TelegramPanel,
    wechat: WechatPanel,
    qq: QqPanel,
    feishu: FeishuPanel,
    signal: SignalPanel,
  }

  // ── agent list row ────────────────────────────────────────────────────────

  // antd ships no icon package to plugin UI — the row actions are inline SVG.
  const iconSvg = (children, size) =>
    h(
      'svg',
      {
        viewBox: '0 0 24 24',
        width: size || 14,
        height: size || 14,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
        style: { display: 'block' },
      },
      children,
    )

  // Broken chain: two open links with a bolt in the gap — the icon-only
  // 「移除渠道」 action (it clears the channel, so it must not read like a
  // harmless unlink).
  const ChainBreakIcon = () =>
    iconSvg([
      h('path', { key: 'l', d: 'M9.5 8H6a4 4 0 0 0 0 8h3.5' }),
      h('path', { key: 'r', d: 'M14.5 8H18a4 4 0 0 1 0 8h-3.5' }),
      h('path', { key: 'b', d: 'M12.6 6.4 10.9 10.6l1.9.1-1.6 4.2' }),
    ])

  const PencilIcon = () =>
    iconSvg([
      h('path', { key: 'line', d: 'M12 20h9' }),
      h('path', { key: 'tip', d: 'M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z' }),
    ])

  const TrashIcon = () =>
    iconSvg([
      h('path', { key: 'lid', d: 'M4 7h16' }),
      h('path', { key: 'handle', d: 'M9 7V4h6v3' }),
      h('path', { key: 'body', d: 'M6 7l1 13h10l1-13' }),
      h('path', { key: 'slots', d: 'M10 11v6M14 11v6' }),
    ])

  const AgentRow = ({ agent, binding, channels, busy, onSelect, onDelete }) => {
    const entry = binding ? (channels || []).find((c) => c && c.channel === binding.channel) : null
    // The agent's OWN account decides the dot. `entry.connected` is the channel's
    // rollup (how many of its accounts are up) — with N accounts it would light up
    // an agent whose own account went offline just because a sibling account runs
    // (or was taken over by another agent).
    const own = binding ? botOf(entry, binding.botId) : null
    const dotColor = !binding
      ? '#d9d9d9'
      : entry && entry.error
        ? '#ff4d4f'
        : own && own.connected === true
          ? '#52c41a'
          : '#d9d9d9'
    const halt = (e) => {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
    }
    // v6: one full-width row per agent — nothing to the right of the list.
    return h(
      'div',
      {
        style: {
          border: '1px solid var(--ft-border, #e5e7eb)',
          borderRadius: 8,
          padding: '10px 12px',
          marginBottom: 8,
          cursor: 'pointer',
          width: '100%',
          boxSizing: 'border-box',
          display: 'flex',
          alignItems: 'center',
          gap: 8,
        },
        onClick: onSelect,
      },
      h('span', { style: { color: dotColor, fontSize: 10 } }, '●'),
      h(Text, { strong: true, style: { fontSize: 14, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, agent.name || tk('list.unnamed')),
      binding ? h(Tag, { color: 'blue' }, channelLabel(channels, binding.channel)) : h(Text, { type: 'secondary', style: { fontSize: 12 } }, tk('list.none')),
      h('span', { style: { flex: 1 } }),
      h(
        Btn,
        {
          size: 'small',
          type: 'text',
          disabled: busy,
          title: tk('list.edit'),
          'aria-label': tk('list.edit'),
          onClick: (e) => {
            halt(e)
            if (typeof onSelect === 'function') onSelect()
          },
        },
        h(PencilIcon, null),
      ),
      // The Popconfirm's overlay is a React child of this row, so the 确定 click
      // bubbles (portal or not) to the row's onClick and would open the editor
      // for the agent being deleted — the 「跳转到 agent 配置页再删除」 flash.
      // Intercepting on a wrapper between the popover and the row kills that
      // bubble before it reaches onSelect, so deleting IS the only thing a
      // confirm does. (`halt` on the trigger stops the opening click the same way.)
      h(
        'span',
        { onClick: halt },
        h(
          Popconfirm,
          { title: tk('list.deleteConfirm'), onConfirm: () => onDelete(agent.id), okText: tk('common.ok'), cancelText: tk('common.cancel') },
          h(
            Btn,
            {
              size: 'small',
              type: 'text',
              danger: true,
              disabled: busy,
              title: tk('list.delete'),
              'aria-label': tk('list.delete'),
              onClick: halt,
            },
            h(TrashIcon, null),
          ),
        ),
      ),
    )
  }

  // ── basic section (edit view only) ────────────────────────────────────────

  // Editing only — creation is the 「创建智能体」 modal (agentCreateWithChannel).
  const AgentForm = ({ agent, busy, setBusy, onError, onSaved }) => {
    const seed = () => ({
      name: agent.name || '',
      persona: agent.persona || '',
      reuseFatiaoSkills: agent.reuseFatiaoSkills === true,
      replyProgress: agent.replyProgress || 'verbose',
    })
    const sigOf = (a) => `${a.id}|${a.name || ''}|${a.persona || ''}|${a.reuseFatiaoSkills === true}|${a.replyProgress || 'verbose'}`
    const [form, setForm] = React.useState(seed)
    const [notice, setNotice] = React.useState('')
    // The record can move under us: the user answers the onboarding questions in
    // the channel and the pack rewrites the agent. Follow the stored values on the
    // next render — but never clobber what the user is typing (dirty), and reset
    // when another agent is selected. Done in render (no effect) so it behaves
    // identically in the real app and in the stub harness.
    const [dirty, setDirty] = React.useState(false)
    const [seen, setSeen] = React.useState(() => sigOf(agent))
    const [boundId, setBoundId] = React.useState(agent.id)
    const live = sigOf(agent)
    if (agent.id !== boundId) {
      setBoundId(agent.id)
      setDirty(false)
      setSeen(live)
      setForm(seed())
    } else if (!dirty && live !== seen) {
      setSeen(live)
      setForm(seed())
    }
    const set = (patch) => {
      setDirty(true)
      setForm((prev) => ({ ...prev, ...patch }))
    }

    const save = async () => {
      setBusy(true)
      setErrorClean(onError)
      setNotice('')
      try {
        const res = await call('agentsUpdate', {
          agentId: agent.id,
          patch: { name: form.name.trim(), persona: form.persona, reuseFatiaoSkills: form.reuseFatiaoSkills === true, replyProgress: form.replyProgress },
        })
        setDirty(false)
        setSeen(sigOf((res && res.agent) || agent))
        if (onSaved) onSaved(res && res.agent)
        setNotice(tk('basic.saved'))
      } catch (e) {
        onError(errText(e))
      } finally {
        setBusy(false)
      }
    }

    return h(
      'div',
      null,
      h('div', { style: { height: 2 } }),
      field(tk('basic.name'), h(Input, { value: form.name, onChange: (e) => set({ name: e.target.value }) })),
      field(tk('basic.persona'), h(TextArea, { rows: 5, value: form.persona, placeholder: tk('basic.personaPlaceholder'), onChange: (e) => set({ persona: e.target.value }) })),
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 } },
        h(Switch, { checked: form.reuseFatiaoSkills === true, onChange: (v) => set({ reuseFatiaoSkills: v === true }) }),
        h(Text, null, tk('basic.reuse')),
      ),
      h('div', { style: { marginBottom: 12 } }, h(Text, { type: 'secondary', style: { fontSize: 12 } }, tk('basic.reuseHint'))),
      field(
        tk('basic.progress'),
        h(
          Select,
          { value: form.replyProgress, style: { width: 220 }, onChange: (v) => set({ replyProgress: v }) },
          h(Select.Option, { value: 'off' }, tk('basic.progress.off')),
          h(Select.Option, { value: 'chat' }, tk('basic.progress.chat')),
          h(Select.Option, { value: 'verbose' }, tk('basic.progress.verbose')),
        ),
      ),
      h('div', { style: { marginBottom: 12 } }, h(Text, { type: 'secondary', style: { fontSize: 12 } }, tk('basic.progressHint'))),
      h(
        Space,
        null,
        h(Btn, { type: 'primary', disabled: busy, onClick: save }, tk('basic.save')),
        notice ? h(Text, { type: 'success' }, notice) : null,
      ),
    )
  }

  // ── memory section (edit view only) ───────────────────────────────────────
  // One agent's OWN long-term store. The entries are written by chatting with the
  // agent (its two agent-seat tools) and read back by the agent itself, so this
  // block stays ONE line: how many it holds, plus a single 清空记忆 behind a
  // Popconfirm. PORT A `agentMemory` ({agentId, op: 'list' | 'clear'}) is read on
  // mount and whenever the selected agent changes; a create-flow panel has no
  // agent, so it never renders here.

  const MemorySection = ({ agent, busy, setBusy, onError }) => {
    const agentId = agent ? String(agent.id) : ''
    const [count, setCount] = React.useState(0)
    const [loaded, setLoaded] = React.useState(false)
    // `count` comes straight from the service; a missing/NaN field reads as 0.
    const countOf = (res) => {
      const n = Math.floor(Number(res && res.count))
      return Number.isFinite(n) && n > 0 ? n : 0
    }
    // Reset BEFORE the read so the previous agent's count never lingers under the
    // new one (`loaded` keeps a 0 from flashing while the first read is in flight).
    React.useEffect(() => {
      let alive = true
      setCount(0)
      setLoaded(false)
      if (!agentId) return () => { alive = false }
      call('agentMemory', { agentId: agentId, op: 'list' })
        .then((res) => {
          if (!alive) return
          setCount(countOf(res))
          setLoaded(true)
        })
        .catch((e) => {
          if (!alive) return
          setLoaded(true)
          onError(errText(e))
        })
      return () => {
        alive = false
      }
    }, [agentId])
    if (!agentId) return null
    const clear = () => {
      setBusy(true)
      onError('')
      call('agentMemory', { agentId: agentId, op: 'clear' })
        .then((res) => setCount(countOf(res)))
        .catch((e) => onError(errText(e)))
        .finally(() => setBusy(false))
    }
    return h(
      'div',
      { style: { marginTop: 28, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
      h(Text, { strong: true }, tk('mem.title')),
      h(Text, { type: 'secondary', style: { fontSize: 12 } }, '·'),
      loaded ? h(Text, { type: 'secondary', style: { fontSize: 12 } }, String(tk('mem.count')).replace('{n}', String(count))) : null,
      h('span', { style: { flex: 1 } }),
      // The entries belong to the agent, not to this panel: the only action here is
      // wiping the whole store, and only behind the Popconfirm.
      loaded && count > 0
        ? h(
            Popconfirm,
            { title: tk('mem.clearConfirm'), onConfirm: clear, okText: tk('common.ok'), cancelText: tk('common.cancel') },
            h(Btn, { size: 'small', danger: true, disabled: busy, title: tk('mem.clear'), 'aria-label': tk('mem.clear') }, tk('mem.clear')),
          )
        : null,
    )
  }

  // ── scheduled tasks section (edit view only) ──────────────────────────────
  // One agent's OWN cron store. Jobs are created by CHATTING with the agent (the
  // agent-cron tool), so this block never offers a create form: it reads PORT A
  // `agentCron` ({agentId, op: 'list' | 'toggle' | 'remove' | 'run'}) and renders
  // NOTHING when the agent has no jobs — count-gated exactly like the memory
  // clear button. The service hides the delivery target (peerKey/chatId), so only
  // the human schedule text and the run stamps ever reach the page.

  const CronSection = ({ agent, busy, setBusy, onError }) => {
    const agentId = agent ? String(agent.id) : ''
    const [snap, setSnap] = React.useState(null)
    const [loaded, setLoaded] = React.useState(false)
    // The service returns {count, max, jobs:[…]}; a missing/NaN count falls back
    // to the list length so the block can never show a stale number.
    const readList = (res) => {
      const jobs = (Array.isArray(res && res.jobs) ? res.jobs : []).filter((j) => j && j.id)
      const n = Math.floor(Number(res && res.count))
      return { count: Number.isFinite(n) && n >= 0 ? n : jobs.length, jobs: jobs }
    }
    const load = () => {
      if (!agentId) return Promise.resolve(null)
      return call('agentCron', { agentId: agentId, op: 'list' })
        .then((res) => {
          setSnap(readList(res))
          setLoaded(true)
          return res
        })
        .catch((e) => {
          setLoaded(true)
          onError(errText(e))
          return null
        })
    }
    // Reset BEFORE the read so the previous agent's rows never linger under the
    // new one (`loaded` keeps an empty block from flashing mid-flight).
    React.useEffect(() => {
      let alive = true
      setSnap(null)
      setLoaded(false)
      if (!agentId) return () => { alive = false }
      call('agentCron', { agentId: agentId, op: 'list' })
        .then((res) => {
          if (!alive) return
          setSnap(readList(res))
          setLoaded(true)
        })
        .catch((e) => {
          if (!alive) return
          setLoaded(true)
          onError(errText(e))
        })
      return () => { alive = false }
    }, [agentId])
    if (!agentId) return null
    const jobs = (snap && snap.jobs) || []
    const count = snap ? snap.count : 0
    if (!loaded || count <= 0 || jobs.length === 0) return null

    const act = (op, job) => {
      setBusy(true)
      onError('')
      return call('agentCron', { agentId: agentId, op: op, jobId: String((job && job.id) || '') })
        .then(() => load())
        .catch((e) => onError(errText(e)))
        .finally(() => setBusy(false))
    }
    // No name ⇒ the prompt's FIRST line, so a long prompt never blows the row up.
    const titleOf = (job) => {
      const name = String((job && job.name) || '').trim()
      if (name) return name
      const first = String((job && job.prompt) || '').split('\n')[0].trim()
      return first || tk('cron.untitled')
    }
    // A known status is localized; an unknown code is shown verbatim (like the
    // channel reason codes) so a new backend status is still visible.
    const statusText = (code) => {
      const c = String(code || '')
      if (!c) return ''
      const table = uiLang() === 'zh' ? COPY.zh : COPY.en
      return Object.prototype.hasOwnProperty.call(table, 'cron.status.' + c) ? table['cron.status.' + c] : c
    }
    // nextRunAt / lastRunAt arrive as a local stamp or a ms epoch; 0/empty = none.
    const stamp = (v) => {
      if (v === null || v === undefined || v === '') return ''
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
        try {
          return new Date(v).toLocaleString()
        } catch {
          return String(v)
        }
      }
      const s = String(v)
      return s === '0' ? '' : s
    }
    const metaLine = (job) => {
      const next = stamp(job.nextRunAt)
      const at = stamp(job.lastRunAt)
      const status = statusText(job.lastStatus)
      const nextPart = `${tk('cron.next')} ${next || tk('cron.never')}`
      const lastPart = `${tk('cron.last')} ${at ? at + ' ' : ''}${status || tk('cron.never')}`
      return `${nextPart} · ${lastPart}`
    }
    const row = (job) => {
      const enabled = job.enabled === true
      return h(
        'div',
        { key: String(job.id), style: { padding: '8px 0', borderTop: '1px solid var(--ft-border, #e5e7eb)' } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' } },
          h(Text, { strong: true, style: { fontSize: 13 } }, titleOf(job)),
          h(Text, { type: 'secondary', style: { fontSize: 12 } }, String((uiLang() === 'en' ? job.scheduleTextEn : job.scheduleText) || job.scheduleText || '')),
        ),
        h('div', { style: { fontSize: 12, color: '#8c8c8c', marginTop: 2 } }, metaLine(job)),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 6, flexWrap: 'wrap' } },
          h(Btn, { size: 'small', disabled: busy, onClick: () => void act('toggle', job) }, tk(enabled ? 'cron.disable' : 'cron.enable')),
          h(Btn, { size: 'small', disabled: busy, onClick: () => void act('run', job) }, tk('cron.run')),
          // Removing a job is destructive and irreversible from this page: the
          // same Popconfirm second-confirm pattern the memory clear uses — no
          // browser confirm dialog, no dialog helper.
          h(
            Popconfirm,
            { title: tk('cron.deleteConfirm'), onConfirm: () => void act('remove', job), okText: tk('common.ok'), cancelText: tk('common.cancel') },
            h(Btn, { size: 'small', danger: true, disabled: busy }, tk('cron.delete')),
          ),
        ),
      )
    }
    const header = `${tk('cron.title')} · ${String(tk('cron.count')).replace('{n}', String(count))}`
    return h('div', { style: { marginTop: 12 } }, folds('cron.layers', [fold('cron.jobs', h(Text, { strong: true, style: { fontSize: 13 } }, header), jobs.map(row))]))
  }

  const setErrorClean = (onError) => {
    if (typeof onError === 'function') onError('')
  }

  // ── channel section ───────────────────────────────────────────────────────
  // ONE implementation for both seats: the edit page (agent given, a binding may
  // exist) and the create modal (agent null, `channel` picked, `draft` true —
  // the panel talks to the channel with no agent and no binding at all; the
  // channel writes its own bot/account record).

  const ChannelSection = ({ agent, draft, draftBrand, channel: forcedChannel, draftBotId, onBotId, onChannelReady, channels, bindings, agents, events, busy, setBusy, onError, onChanged }) => {
    const agentId = agent ? String(agent.id) : ''
    const binding = agent ? (bindings || []).find((b) => b && b.agentId === agentId) || null : null
    const current = binding ? String(binding.channel) : String(forcedChannel || '')
    // Records other agents already own: the create-flow draft panel must never
    // show — nor adopt — them (it used to fall back to the channel's first
    // record, which could be another agent's account).
    const excludeBotIds = (bindings || [])
      .filter((b) => b && String(b.channel) === current && b.agentId !== agentId)
      .map((b) => String(b.botId || ''))
      .filter(Boolean)
    const botId = binding ? String(binding.botId || '') : String(draftBotId || '')
    const [snap, refreshSnap, snapError] = useChannelStatus(current, 3000)
    const [notice, setNotice] = React.useState('')
    const [readySignal, setReadySignal] = React.useState(false)

    // Switching agent/channel invalidates a one-shot "ready" from the previous
    // panel (a pair that completed for another channel must not fire again).
    React.useEffect(() => {
      setReadySignal(false)
    }, [agentId, current])

    const bind = (channel) => {
      const previous = current && current !== channel ? channelLabel(channels, current) : ''
      setBusy(true)
      onError('')
      call('channelSet', { agentId: agentId, channel: channel })
        .then(() => {
          setNotice(previous ? String(tk('ch.switched')).replace('{name}', previous) : '')
          return onChanged()
        })
        .catch((e) => onError(errText(e)))
        .finally(() => setBusy(false))
    }
    const clear = () => {
      setBusy(true)
      onError('')
      call('channelClear', { agentId: agentId })
        .then(() => {
          setNotice('')
          return onChanged()
        })
        .catch((e) => onError(errText(e)))
        .finally(() => setBusy(false))
    }

    const Panel = CHANNEL_PANELS[current] || null
    const entry = (channels || []).find((c) => c && c.channel === current) || null
    const label = channelLabel(channels, current)
    const stateKey = !current
      ? ''
      : snapError || (entry && entry.error)
        ? 'state.error'
        : (botId ? snapshotReady(snap, botId) : Number(entry && entry.connected) > 0)
          ? 'state.connected'
          : entry && entry.enabled === false
            ? 'state.disabled'
            : ''
    const stateColor = stateKey === 'state.connected' ? '#52c41a' : stateKey === 'state.error' ? '#ff4d4f' : '#8c8c8c'
    // MAINTENANCE events are traces, not failures — the account self-repair and an
    // account moving between agents land in the ring as `kind: 'repair'` (or by
    // reason, for entries written before the kind existed). They must never render
    // under 最近错误: the user read a successful cleanup as an error. A real drop
    // still does — that is the line the user acts on.
    const MAINTENANCE = { repair: true, 'account-merged': true, 'account-draft-retired': true, 'bot-taken': true }
    const lastEvent = (events || [])
      .filter((e) => e && e.channel === current && !MAINTENANCE[String(e.kind || '')] && !MAINTENANCE[String(e.reason || '')])
      .slice(-1)[0]
    const reasonCode = lastEvent ? String(lastEvent.reason || '') : ''
    const detail = lastEvent ? String(lastEvent.detail || '') : ''
    // A not-allowed drop is NOT an error: it must never render under 最近错误 —
    // the denied hint line below is where it shows (with the 允许 TA action).
    const notAllowed = reasonCode === 'not-allowed'
    // The short code ALWAYS renders through the copy table (contract); the raw
    // detail is appended after it, never instead of it. An UNKNOWN code is only
    // shown verbatim when there is no detail — otherwise a machine token would
    // sit next to human text (no bare code visible anywhere).
    const reasonCopy = reasonCode && !notAllowed ? reasonText(reasonCode) : ''
    const known = reasonCopy !== reasonCode
    const codePart = known || !detail ? reasonCopy : ''
    const parts = [codePart, detail].filter(Boolean)
    const rawError = !notAllowed && lastEvent && parts.length > 0 ? `${tk('ch.lastError')}: ${parts.join(' · ')}` : ''
    // Senders this channel rejected sit on its bot record; 允许 TA appends the id
    // to the allowlist through the channel (same call the QQ adapter exposes).
    const denied = deniedIds(botOf(snap, botId))
    const showDenied = denied.length > 0 || notAllowed
    const allowSender = () => {
      setBusy(true)
      onError('')
      const args = denied.length > 0 ? { botId: botId, peer: denied[0] } : { botId: botId }
      callChannel(current, 'botsAllowPeer', args)
        .then(() => refreshSnap())
        .then(() => onChanged())
        .catch((e) => onError(errText(e)))
        .finally(() => setBusy(false))
    }

    // Ready = the channel reports THIS account/bot connected (a panel may also
    // report it explicitly, e.g. a scan that just completed). With N accounts an
    // empty bot id proves nothing — it would read whatever account another agent
    // bound — so only the draft's own record or the panel signal counts.
    const botReady = botId ? snapshotReady(snap, botId) : false
    const ready = Boolean(current && (binding || draft) && (readySignal || botReady))
    React.useEffect(() => {
      if (ready && typeof onChannelReady === 'function') onChannelReady()
    }, [ready])

    const bound = Boolean(current && (binding || draft))
    // N accounts: `entry.connected` is the CHANNEL's rollup (how many of its bot
    // rows are up) — it must never speak for this agent's own account, or a bound
    // agent whose account is signed out would show 已连接 while a sibling
    // account runs. An explicit bot id reads that account's row; the rollup is
    // only for the legacy no-id case (v13 / v14).
    const accountOnline = botId ? snapshotReady(snap, botId) : Number(entry && entry.connected) > 0
    const online = bound && !(draft === true && !draftBotId) && accountOnline && !snapError && !(entry && entry.error)
    const configured = Boolean(current && snapshotConfigured(snap, botId))
    // v5: an online bound channel shows only its status line + 解绑; the create
    // flow always shows the panel (the user is right in the middle of pairing).
    const showPanel = bound && (draft === true || !online)

    return h(
      'div',
      { style: { marginTop: 28 } },
      !bound
        ? h(
            'div',
            null,
            h('div', { style: { margin: '0 0 10px' } }, h(Text, { type: 'secondary', style: { fontSize: 12 } }, tk('ch.hint'))),
            field(
              tk('ch.pick'),
              h(
                Radio.Group,
                { value: current, disabled: busy, onChange: (e) => bind(e.target.value) },
                (channels || []).map((c) =>
                  h(
                    Radio.Button,
                    { key: c.channel, value: c.channel, disabled: busy },
                    channelLabel(channels, c.channel),
                  ),
                ),
              ),
            ),
          )
        : h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
            h(Text, { strong: true }, label),
            h('span', { style: { color: stateColor, fontSize: 12 } }, '● ' + tk(online ? 'state.connected' : 'state.offline')),
            h('span', { style: { flex: 1 } }),
            // 移除渠道 ONLY for a bound AND configured channel: a bare
            // empty-credential shell is mid-pairing, not a channel to remove.
            !draft && configured
              ? h(
                  Popconfirm,
                  { title: tk('ch.clearConfirm'), onConfirm: clear, okText: tk('common.ok'), cancelText: tk('common.cancel') },
                  h(
                    Btn,
                    {
                      size: 'small',
                      danger: true,
                      disabled: busy,
                      'aria-label': tk('ch.clear'),
                      title: tk('ch.clear'),
                    },
                    h(ChainBreakIcon, null),
                  ),
                )
              : null,
          ),
      // A connected channel shows the reduced row (no panel), so the post-pair
      // line has to live here too — the user must always know to go say hi.
      online ? h(PostPairLine, { label: label }) : null,
      notice ? h('div', { style: { color: '#52c41a', fontSize: 12, marginTop: 8 } }, notice) : null,
      showDenied
        ? h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 10, marginTop: 8, flexWrap: 'wrap' } },
            h('span', { style: { color: '#faad14', fontSize: 12 } }, `${tk('ch.denied')}${denied.length > 0 ? labelSep() + denied.map((id) => maskPeer(id)).join(listSep()) : ''}`),
            h(Btn, { size: 'small', disabled: busy, onClick: allowSender }, tk('ch.allow')),
          )
        : null,
      rawError || snapError
        ? h('div', { style: { color: '#ff4d4f', fontSize: 12, marginTop: 8 } }, rawError || `${tk('ch.lastError')}: ${snapError}`)
        : null,
      showPanel && Panel && (draft || botId)
        ? h(Panel, {
            agent: agent || null,
            botId: botId,
            label: label,
            status: snap,
            busy: busy,
            setBusy: setBusy,
            onError: onError,
            onChanged: onChanged,
            onReady: () => setReadySignal(true),
            onBotId: draft ? onBotId : undefined,
            onClearChannel: draft ? undefined : clear,
            draftBrand: draft ? draftBrand : undefined,
            excludeBotIds: excludeBotIds,
            draft: draft === true,
            refreshStatus: refreshSnap,
          })
        : null,
    )
  }


  // ── create: the 「创建智能体」 modal (v7) ─────────────────────────────────
  // The channel comes FIRST and the agent LAST: pick a channel (feishu/Lark are
  // two entries; a single-account channel another agent owns is greyed out and
  // not clickable), pair it INSIDE this modal with NO agent yet, and only when
  // the channel reports ready does agentCreateWithChannel run. Dismissing before
  // that creates nothing and binds nothing; a failed create rolls back.

  const CHANNEL_ORDER = ['wechat', 'telegram', 'qq', 'feishu', 'signal']

  const CreateModal = ({ open, channels, bindings, agents, events, busy, setBusy, onError, onClose, onCreated }) => {
    const [pick, setPick] = React.useState(null) // { channel, brand }
    const [draftBotId, setDraftBotId] = React.useState('')
    const [readySignal, setReadySignal] = React.useState(false)
    const [phase, setPhase] = React.useState('pick') // pick | pairing | creating | ready | failed
    const [created, setCreated] = React.useState(null)
    const aliveRef = React.useRef(true)
    const creatingRef = React.useRef(false)
    const pickRef = React.useRef(null)
    const phaseRef = React.useRef('pick')
    const draftRef = React.useRef('')
    // Set when the modal is dismissed while the create call is still in flight:
    // that call may still succeed (then the new agent owns the account and it must
    // stay) or fail (then the account the modal paired belongs to nobody and must
    // go). The backend rollback cannot cover it — the draft record was created
    // BEFORE agentCreateWithChannel, so it is not "added by the call".
    const pendingDropRef = React.useRef(null)
    pickRef.current = pick
    phaseRef.current = phase
    draftRef.current = draftBotId
    const [snap] = useChannelStatus(pick ? pick.channel : '', 3000)
    // A channel that ALREADY reports ready the moment it is picked (an account
    // paired in an earlier session) must never create the agent silently — the
    // user gets the panel plus an explicit 创建智能体 button. Only readiness that
    // ARRIVES while this modal is pairing (a fresh scan or token) auto-creates.

    React.useEffect(() => {
      aliveRef.current = true
      return () => {
        aliveRef.current = false
      }
    }, [])
    // A dismissed modal forgets everything: the agent only comes into existence
    // when the channel is ready, so a dismissal can never leak a half-created
    // agent — there is nothing to roll back there. What MUST be rolled back is
    // the channel-side draft: wechat / signal allocate a record the moment they
    // pair, and a cancelled create would otherwise leave an unowned account
    // (with its credential) behind. Everything else just stops its scan.
    React.useEffect(() => {
      if (open) return
      const picked = pickRef.current
      const phase = phaseRef.current
      const draftId = String(draftRef.current || '')
      const cancelled = phase === 'pairing' || phase === 'failed'
      const mine = picked && draftId && (picked.channel === 'wechat' || picked.channel === 'signal')
      if (mine && phase === 'creating') {
        // In flight: decide the draft's fate when the call settles (below).
        pendingDropRef.current = { channel: picked.channel, botId: draftId }
      } else if (mine && cancelled) {
        void dropDraftAccount(picked.channel, draftId)
      } else if (picked && phase === 'pairing' && (picked.channel === 'qq' || picked.channel === 'feishu')) {
        void callChannel(picked.channel, 'pairCancel', {}).catch(() => {})
      }
      setPick(null)
      setDraftBotId('')
      setReadySignal(false)
      setPhase('pick')
      setCreated(null)
      creatingRef.current = false
    }, [open])

    const choose = (channel, brand) => {
      onError('')
      pendingDropRef.current = null
      setPick({ channel: channel, brand: brand || '' })
      setDraftBotId('')
      setReadySignal(false)
      setCreated(null)
      setPhase('pairing')
    }

    const channel = pick ? pick.channel : ''
    // Ready = the picked channel reports THIS draft account connected (or the
    // panel said so). An empty bot id proves nothing on a channel that already
    // holds another agent's account, so it never falls back to the channel state.
    const botReady = draftBotId ? snapshotReady(snap, draftBotId) : false
    // A channel that is already connected is reused as-is: the agent is created
    // on the spot (v11 — the stale-config case is handled where it belongs, by
    // 移除渠道 clearing the channel's configuration, not by a second button here).
    const ready = Boolean(pick && phase === 'pairing' && (readySignal || botReady))

    const runCreate = () => {
      const picked = pickRef.current
      if (!picked || creatingRef.current) return
      creatingRef.current = true
      setPhase('creating')
      setBusy(true)
      onError('')
      const args = { channel: picked.channel, locale: uiLang() }
      if (picked.brand) args.brand = picked.brand
      if (draftBotId) args.botId = draftBotId
      call('agentCreateWithChannel', args)
        .then(async (res) => {
          // An agent now owns the account: whatever happened to the modal, the
          // draft must stay (dropping it would strand a freshly created agent).
          pendingDropRef.current = null
          if (!aliveRef.current) return
          setCreated({ id: (res && res.agentId) || '', name: (res && res.name) || '' })
          setPhase('ready')
          // The record is pending until the user answers the guided questions
          // inside the channel (the run appendix asks them one turn at a time).
          if (res && res.agentId) void call('agentOnboardStart', { agentId: res.agentId, locale: uiLang() }).catch(() => {})
          await onCreated()
        })
        .catch((e) => {
          // No agent was created: if the modal was already dismissed, the account
          // it paired has no owner left — clear it here, before the liveness gate.
          const pend = pendingDropRef.current
          pendingDropRef.current = null
          if (pend) void dropDraftAccount(pend.channel, pend.botId)
          if (!aliveRef.current) return
          onError(errText(e))
          creatingRef.current = false // 重试 must be able to run it again
          setPhase('failed')
        })
        .finally(() => {
          if (aliveRef.current) setBusy(false)
        })
    }

    React.useEffect(() => {
      if (!open || !ready || phase !== 'pairing') return
      runCreate()
    }, [open, ready, phase, pick, draftBotId])

    // Every channel is multi-account now: no channel is ever "owned", so the
    // picker is a plain chooser — an agent gets its OWN account record.
    const known = (channels || []).filter((c) => c && c.channel)
    const ids = CHANNEL_ORDER.filter((id) => known.length === 0 || known.some((c) => c.channel === id))
    const pickBtn = (key, channelId, brand, text) =>
      h(
        Btn,
        {
          key: key,
          disabled: busy,
          onClick: () => {
            if (!busy) choose(channelId, brand)
          },
        },
        text,
      )
    const buttons = []
    for (const id of ids) {
      if (id === 'feishu') {
        // Feishu ships two services: pick the one the app will be created on.
        buttons.push(pickBtn('feishu', 'feishu', 'feishu', tk('fs.brand.feishu')))
        buttons.push(pickBtn('lark', 'feishu', 'lark', tk('fs.brand.lark')))
      } else {
        buttons.push(pickBtn(id, id, '', channelLabel(channels, id)))
      }
    }

    const pairLabel = channel === 'feishu' ? (pick && pick.brand === 'lark' ? tk('fs.brand.lark') : tk('fs.brand.feishu')) : channelLabel(channels, channel)
    const createdName = created ? created.name || ((agents || []).find((a) => a && a.id === created.id) || {}).name || '' : ''
    // The body is mounted ONLY while the modal is open: a dismissed panel would
    // otherwise keep polling the channel forever behind the hidden modal.
    const modalBody = h(
      'div',
      null,
      pick
        ? h(
            'div',
            null,
            h(Text, { strong: true, style: { display: 'block', marginBottom: 8 } }, pairLabel),
            phase === 'ready'
              ? h(
                  'div',
                  null,
                  h(Alert, { type: 'success', showIcon: false, message: String(tk('create.success')).replace('{name}', createdName) }),
                  h(PostPairLine, { label: pairLabel }),
                )
              : h(
                  'div',
                  null,
                  h('div', { style: { margin: '0 0 4px', fontSize: 12, color: '#8c8c8c' } }, tk('create.wait')),
                  // The panel runs with NO agent: the channel writes its own
                  // bot/account record, nothing is bound yet. Once it is ready
                  // this whole subtree (QR included) is replaced by the success
                  // line, so a stale code can never survive here.
                  h(ChannelSection, {
                    draft: true,
                    channel: channel,
                    draftBrand: pick.brand,
                    draftBotId: draftBotId,
                    onBotId: (id) => setDraftBotId(String(id || '')),
                    onChannelReady: () => setReadySignal(true),
                    channels: channels,
                    bindings: bindings,
                    agents: agents,
                    events: events,
                    busy: busy,
                    setBusy: setBusy,
                    onError: onError,
                    onChanged: onCreated,
                  }),
                  phase === 'creating' ? h('div', { style: { marginTop: 10, fontSize: 12, color: '#8c8c8c' } }, tk('create.creating')) : null,
                  phase === 'failed'
                    ? h(
                        'div',
                        { style: { marginTop: 10 } },
                        h(Alert, { type: 'error', showIcon: false, message: tk('create.failed') }),
                        h(Btn, { style: { marginTop: 8 }, disabled: busy, onClick: () => setPhase('pairing') }, tk('create.retry')),
                      )
                    : null,
                ),
          )
        : h(
            'div',
            null,
            h('div', { style: { marginBottom: 12 } }, h(Text, { type: 'secondary', style: { fontSize: 12 } }, tk('create.pickHint'))),
            h(Text, { strong: true, style: { display: 'block', marginBottom: 8 } }, tk('create.pick')),
            h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } }, buttons),
          ),
      h('div', { style: { marginTop: 16, display: 'flex', justifyContent: 'flex-end' } }, h(Btn, { disabled: busy, onClick: onClose }, tk(phase === 'ready' ? 'create.done' : 'common.cancel'))),
    )

    // forceRender: rc-dialog's Panel memoizes its children while the modal is
    // closing (shouldUpdate = visible || forceRender), so WITHOUT it a gated
    // child would stay mounted — and its polling would keep running — until
    // the next open. With it the null children reconcile as soon as open goes
    // false, while the close animation still plays.
    return h(
      Modal,
      { open: open === true, title: tk('list.add'), footer: null, width: 560, onCancel: onClose, destroyOnClose: false, forceRender: true },
      open === true ? modalBody : null,
    )
  }

  // ── full page (shell.main.plugin): LIST view / EDIT view ──────────────────

  const AgentBotPage = () => {
    const [agents, setAgents] = React.useState(null)
    const [maxAgents, setMaxAgents] = React.useState(20)
    const [bindings, setBindings] = React.useState([])
    const [channels, setChannels] = React.useState([])
    const [events, setEvents] = React.useState([])
    // v6: the page is two views. LIST is the default; the selectedId only means
    // anything in EDIT. No auto-selection — a fresh page shows the list.
    const [view, setView] = React.useState('list')
    const [selectedId, setSelectedId] = React.useState(null)
    const [creating, setCreating] = React.useState(false)
    const [error, setError] = React.useState('')
    const [busy, setBusy] = React.useState(false)

    const loadList = React.useCallback(async (quiet) => {
      try {
        const list = await call('agentsList', {})
        setAgents(Array.isArray(list && list.agents) ? list.agents : [])
        setMaxAgents(Number(list && list.max) || 20)
        const bl = await call('bindingsList', {})
        setBindings(Array.isArray(bl && bl.bindings) ? bl.bindings : [])
        if (!quiet) setError('')
      } catch (e) {
        if (!quiet) {
          setError(errText(e))
          setAgents([])
        }
      }
    }, [])

    const loadStatus = React.useCallback(async () => {
      try {
        const st = await call('status', {})
        setChannels(Array.isArray(st && st.channels) ? st.channels : [])
        setEvents(Array.isArray(st && st.events) ? st.events : [])
      } catch {
        /* keep the last snapshot; the channel section shows its own error */
      }
    }, [])

    const refresh = React.useCallback(async () => {
      await loadList(false)
      await loadStatus()
    }, [loadList, loadStatus])

    React.useEffect(() => {
      void refresh()
    }, [refresh])

    // A newly created agent (here or, with the poll, anywhere else) shows up on
    // its own — refresh the list while the page is visible.
    React.useEffect(() => {
      const timer = setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden) return
        void loadList(true)
      }, 3000)
      return () => clearInterval(timer)
    }, [loadList])

    React.useEffect(() => {
      const timer = setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden) return
        void loadStatus()
      }, 5000)
      return () => clearInterval(timer)
    }, [loadStatus])

    React.useEffect(() => {
      if (view !== 'edit' || !Array.isArray(agents)) return
      if (selectedId === null || !agents.some((a) => a && a.id === selectedId)) {
        setView('list')
        setSelectedId(null)
      }
    }, [agents, selectedId, view])

    const run = (fn) => {
      setBusy(true)
      setError('')
      fn()
        .catch((e) => setError(errText(e)))
        .finally(() => setBusy(false))
    }

    const openEdit = (id) => {
      setSelectedId(id)
      setView('edit')
    }
    const backToList = () => {
      setSelectedId(null)
      setView('list')
    }
    const openCreate = () => {
      setError('')
      setCreating(true)
    }
    const closeCreate = () => {
      setCreating(false)
    }

    const selected = (agents || []).find((a) => a.id === selectedId) || null
    const bindingOf = (agentId) => (bindings || []).find((b) => b && b.agentId === agentId) || null
    const atMax = Array.isArray(agents) && agents.length >= maxAgents
    const onDelete = (id) =>
      run(() =>
        call('agentsRemove', { agentId: id })
          .then(() => refresh())
          .then(() => {
            if (selectedId === id) backToList()
          }),
      )

    // LIST view: every agent is a full-width row of its own.
    const list = h(
      'div',
      { style: { marginTop: 16 } },
      Array.isArray(agents) && agents.length > 0 ? h(Text, { strong: true, style: { display: 'block', marginBottom: 8 } }, tk('list.heading')) : null,
      (agents || []).map((a) =>
        h(AgentRow, {
          key: a.id,
          agent: a,
          binding: bindingOf(a.id),
          channels: channels,
          busy: busy,
          onSelect: () => openEdit(a.id),
          onDelete: onDelete,
        }),
      ),
    )

    // EDIT view: ← 返回 + the single-page editor + the channel block.
    const edit = selected
      ? h(
          'div',
          { style: { marginTop: 16 } },
          h(Btn, { type: 'text', size: 'small', style: { marginBottom: 4, paddingLeft: 0 }, onClick: backToList }, tk('list.back')),
          h(Title, { level: 3, style: { marginTop: 0, marginBottom: 12 } }, selected.name || tk('list.unnamed')),
          h(AgentForm, {
            key: selected.id,
            agent: selected,
            busy: busy,
            setBusy: setBusy,
            onError: setError,
            onSaved: () => void refresh(),
          }),
          h(MemorySection, {
            agent: selected,
            busy: busy,
            setBusy: setBusy,
            onError: setError,
          }),
          h(CronSection, {
            agent: selected,
            busy: busy,
            setBusy: setBusy,
            onError: setError,
          }),
          h(ChannelSection, {
            agent: selected,
            channels: channels,
            bindings: bindings,
            agents: agents || [],
            events: events,
            busy: busy,
            setBusy: setBusy,
            onError: setError,
            onChanged: refresh,
          }),
        )
      : null

    return h(
      'div',
      { style: { padding: 24, height: '100%', boxSizing: 'border-box', overflowY: 'auto' } },
      h(
        'div',
        { style: { display: 'flex', alignItems: 'flex-start', gap: 12 } },
        h(
          'div',
          { style: { flex: 1, minWidth: 0 } },
          h(Title, { level: 3, style: { marginTop: 0, marginBottom: 4 } }, tk('page.title')),
          h(Text, { type: 'secondary' }, tk('page.subtitle')),
        ),
        h(Btn, { type: 'primary', disabled: busy || atMax, onClick: openCreate }, tk('list.add')),
      ),
      atMax ? h('div', { style: { fontSize: 12, color: '#8c8c8c', marginTop: 6 } }, tk('list.full')) : null,
      error ? h(Alert, { type: 'error', message: error, style: { marginTop: 12 }, showIcon: true }) : null,
      view === 'edit' && edit ? edit : list,
      h(CreateModal, {
        open: creating,
        channels: channels,
        bindings: bindings,
        agents: agents || [],
        events: events,
        busy: busy,
        setBusy: setBusy,
        onError: setError,
        onClose: closeCreate,
        onCreated: refresh,
      }),
    )
  }

  // ── config card (plugin.config) ───────────────────────────────────────────

  const AgentBotConfig = () => {
    const open = () => {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('fatiao:open-plugin-page', { detail: { pluginId: 'agents' } }))
      }
    }
    return h(
      'div',
      null,
      h(
        Card,
        { size: 'small', title: tk('config.title') },
        h('div', { style: { marginBottom: 8 } }, h(Text, { type: 'secondary' }, tk('config.body'))),
        h('div', { style: { height: 12 } }),
        h(Btn, { onClick: open }, tk('config.open')),
      ),
    )
  }

  // ── seat: shell.nav.item ─────────────────────────────────────────────────
  // Owner props come from LeftSidebar: { mainView, onMainViewChange, collapsed }.

  // Stroke-drawn robot: antenna + rounded head + two filled eyes + mouth + ear
  // stubs. Inherits the nav colour via currentColor, so it reads the same in the
  // collapsed (icon only) and expanded (icon + label) states.
  const RobotIcon = () =>
    h(
      'svg',
      {
        viewBox: '0 0 24 24',
        width: 16,
        height: 16,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
        style: { display: 'block' },
      },
      h('line', { key: 'ear-l', x1: 1.5, y1: 12, x2: 3.5, y2: 12 }),
      h('line', { key: 'ear-r', x1: 20.5, y1: 12, x2: 22.5, y2: 12 }),
      h('line', { key: 'antenna', x1: 12, y1: 3.4, x2: 12, y2: 5.5 }),
      h('circle', { key: 'antenna-tip', cx: 12, cy: 2.3, r: 1.1, fill: 'currentColor', stroke: 'none' }),
      h('rect', { key: 'head', x: 3.5, y: 5.5, width: 17, height: 12, rx: 3.5 }),
      h('circle', { key: 'eye-l', cx: 9, cy: 11, r: 1.4, fill: 'currentColor', stroke: 'none' }),
      h('circle', { key: 'eye-r', cx: 15, cy: 11, r: 1.4, fill: 'currentColor', stroke: 'none' }),
      h('line', { key: 'mouth', x1: 9.5, y1: 14.8, x2: 14.5, y2: 14.8 }),
    )

  const AgentBotNavItem = (props) => {
    const switcherRef = React.useRef(null)
    const { mainView, onMainViewChange, collapsed } = props || {}
    React.useEffect(() => {
      if (typeof onMainViewChange === 'function') switcherRef.current = onMainViewChange
    }, [onMainViewChange])
    const open = () => {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('fatiao:open-plugin-page', { detail: { pluginId: 'agents' } }))
      }
      if (typeof switcherRef.current === 'function') switcherRef.current('plugin')
    }
    const active = mainView === 'plugin' && (!props || props.pluginPageId === undefined || props.pluginPageId === 'agents')
    return h(
      'div',
      {
        className: 'ft-nav-item' + (active ? ' active' : ''),
        role: 'button',
        tabIndex: 0,
        title: navTitle(),
        onClick: open,
        onKeyDown: (e) => {
          if (e.key === 'Enter' || e.key === ' ') open()
        },
      },
      h('span', { className: 'ft-nav-icon', style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center' } }, h(RobotIcon, null)),
      collapsed ? null : h('span', { className: 'ft-nav-label' }, navTitle()),
    )
  }

  // ── registration ──────────────────────────────────────────────────────────

  const disposers = []
  const register = (opts, component) => {
    try {
      const d = slots.register(opts, component)
      if (typeof d === 'function') disposers.push(d)
    } catch (err) {
      if (typeof console !== 'undefined' && console.error) console.error('[agents] register', err)
    }
  }

  register({ name: 'plugin.config', id: 'agents', order: 10, registrant: 'agents', priority: 50 }, AgentBotConfig)
  register({ name: 'shell.main.plugin', id: 'agents', order: 10, registrant: 'agents', priority: 50 }, AgentBotPage)
  if (chromeGate('shell.nav.item')) {
    register({ name: 'shell.nav.item', id: 'agents', order: 10, registrant: 'agents', priority: 50 }, AgentBotNavItem)
  }

  return () => {
    for (const d of disposers.splice(0)) {
      try {
        d()
      } catch (err) {
        if (typeof console !== 'undefined' && console.error) console.error('[agents] dispose', err)
      }
    }
  }
}
