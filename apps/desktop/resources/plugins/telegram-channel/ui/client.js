// telegram/ui/client.js — the Telegram channel page (bot list + inline form).
// Pure plugin UI, wrapped by the host with `new Function('React','antd', source)`:
// React and antd arrive as closure symbols, everything else comes through ctx:
//   { slots, t, chrome, config, assets, fatiao, settings, host: { call }, net }
// antd's icon package is NOT injected — every glyph below is inline SVG or text.
//
// Registers three seats, all with id === 'telegram-channel':
//   plugin.config      — a card that opens the page (settings keeps only pins)
//   shell.main.plugin  — the full page: global switch + bot list + inline form
//   shell.nav.item     — sidebar entry (gated by the manifest pin)
//
// The bot list lives in data/bots.json (options.json cannot hold an array), so
// every bot operation goes through PORT A services on the pack backend:
//   status | botsList | botsAdd | botsUpdate | botsRemove | botsSetEnabled |
//   botsReconnect | botsVerify | globalGet | globalSet | openBotFather
// Secrets never travel to the renderer: the backend answers masks ('••••') and a
// save that echoes the mask keeps the stored token (bots.mergeSecret).
//
// Copy policy (mirrors weixin/tavern): Chinese for zh locales, English otherwise.

return (ctx) => {
  const h = React.createElement
  const { slots, t, chrome } = ctx
  const host = ctx.host || null

  const Text = antd.Typography ? antd.Typography.Text : 'span'
  const Btn = antd.Button
  const Input = antd.Input || 'input'
  const TextArea = antd.Input && antd.Input.TextArea ? antd.Input.TextArea : 'textarea'
  const InputNumber = antd.InputNumber || 'input'
  const Password = antd.Input && antd.Input.Password ? antd.Input.Password : 'input'
  const Switch = antd.Switch || 'input'
  const Select = antd.Select || 'select'
  const Popconfirm = antd.Popconfirm
  const Tag = antd.Tag || 'span'
  const Space = antd.Space || 'div'

  const DEFAULT_BASE = 'https://api.telegram.org'
  const chromeGate = (seat) => (chrome && typeof chrome.get === 'function' ? chrome.get('telegram-channel', seat) : true)

  const STRINGS = {
    zh: {
      'panel.title': 'Telegram 渠道',
      'nav.title': 'Telegram 渠道',
      'panel.subtitle': '在 Telegram 里和电脑上的发条对话。',
      'panel.note':
        '消息在本机处理，文件也保存在本机；每次对话都会出现在发条任务列表里。一个渠道可以同时挂最多 5 个机器人，各自独立人设、白名单与连接。',
      'global.heading': '总开关',
      'global.enabled': '开启 Telegram 渠道',
      'global.enabledHint': '关掉后所有机器人都停止收发（令牌与设置保留）。',
      'global.baseUrl': '服务地址',
      'global.baseUrlHint': '只有在用自建 Bot API 镜像时才需要改，留空用官方地址。失焦即保存。',
      'global.replyProgress': '过程消息',
      'global.replyProgress.off': '只发最终回复',
      'global.replyProgress.chat': '只发进度',
      'global.replyProgress.verbose': '详细（每步）',
      'global.replyProgressHint': '工具在跑时要不要在 Telegram 里冒一行进度；「详细」连中间叙述和每个工具都会发。',
      'bots.heading': '机器人',
      'bots.empty': '还没有机器人。点「新增机器人」，把 @BotFather 给的令牌粘进来就能用。',
      'bots.add': '新增机器人',
      'bots.full': '最多 5 个机器人，先删掉一个再添加。',
      'bots.edit': '编辑',
      'bots.reconnect': '重连',
      'bots.verify': '验证',
      'bots.delete': '删除',
      'bots.deleteConfirm': '删除这个机器人？它的令牌和会话映射会被清除，已产生的发条会话仍然保留。',
      'bots.never': '从未',
      'bots.lastInbound': '最近收到',
      'bots.queue': '待发送',
      'bots.peers': '会话',
      'state.channel-off': '渠道已关闭',
      'state.no-token': '未填写令牌',
      'state.disabled': '已停用',
      'state.connected': '已连接',
      'state.connecting': '连接中',
      'state.error': '连接异常',
      'form.addTitle': '新增机器人',
      'form.editTitle': '编辑机器人',
      'form.step1': '1. 在 Telegram 里打开 @BotFather',
      'form.step1Hint':
        'Telegram 不支持扫码配对：给 @BotFather 发送 /newbot，按提示起名，它会把机器人令牌回给你。把令牌粘到下面即可，长期有效，直到你在 @BotFather 里撤销。',
      'form.open': '打开 @BotFather',
      'form.label': '名字（只在发条里显示）',
      'form.labelPlaceholder': '例如：工作助理',
      'form.token': '机器人令牌',
      'form.tokenKept': '已保存的令牌；不改就保持原样。',
      'form.tokenPlaceholder': '123456789:AA…（从 @BotFather 复制）',
      'form.persona': '人设（追加到系统提示词末尾，仅这个机器人）',
      'form.personaPlaceholder': '例如：你是「小发」，说话简短、直接给结论，不寒暄。',
      'form.dmPolicy': '私聊策略',
      'form.dmPolicy.allowlist': '仅白名单',
      'form.dmPolicy.open': '所有能找到机器人的人',
      'form.allowed': '白名单',
      'form.allowedHint': '每行一个：用户数字 id 或 @username。留空 = 谁都不允许（安全默认）。私聊用户可用 /status 里的信息核对。',
      'form.groupPolicy': '群聊策略',
      'form.groupPolicy.mention': '只有 @ 机器人或回复它才回',
      'form.groupPolicy.all': '群里每条消息都回',
      'form.groupPolicy.off': '群里完全不理',
      'form.chunkChars': '文本分片长度',
      'form.chunkDelayMs': '分片间隔(毫秒)',
      'form.maxFileMB': '单文件上限(MB)',
      'form.save': '保存',
      'form.cancel': '取消',
      'form.enabled': '启用这个机器人',
      'verify.ok': '验证通过',
      'hint.body': '添加机器人、查看状态和全部设置都在左侧栏的「Telegram 渠道」页面里。',
      'hint.open': '打开 Telegram 渠道',
      'error.save': '无法保存：设置接口不可用',
    },
    en: {
      'panel.title': 'Telegram Channel',
      'nav.title': 'Telegram Channel',
      'panel.subtitle': 'Chat with Fatiao on your computer from Telegram.',
      'panel.note':
        'Messages are handled on this machine and files stay here too; every conversation shows up in the Fatiao task list. One channel can run up to 5 bots, each with its own persona, allowlist and connection.',
      'global.heading': 'Channel',
      'global.enabled': 'Enable Telegram channel',
      'global.enabledHint': 'Turning this off stops every bot (tokens and settings are kept).',
      'global.baseUrl': 'Service base URL',
      'global.baseUrlHint': 'Only needed for a self-hosted Bot API mirror; leave empty for the official one. Saves on blur.',
      'global.replyProgress': 'Progress messages',
      'global.replyProgress.off': 'Final reply only',
      'global.replyProgress.chat': 'Progress only',
      'global.replyProgress.verbose': 'Verbose (every step)',
      'global.replyProgressHint': 'Whether tool progress shows up in Telegram; “verbose” also sends narration and every tool.',
      'bots.heading': 'Bots',
      'bots.empty': 'No bots yet. Click “Add bot” and paste the token @BotFather gave you.',
      'bots.add': 'Add bot',
      'bots.full': 'Up to 5 bots — remove one before adding another.',
      'bots.edit': 'Edit',
      'bots.reconnect': 'Reconnect',
      'bots.verify': 'Verify',
      'bots.delete': 'Delete',
      'bots.deleteConfirm': 'Delete this bot? Its token and session mapping are cleared; the Fatiao sessions it created stay.',
      'bots.never': 'never',
      'bots.lastInbound': 'Last inbound',
      'bots.queue': 'Queued',
      'bots.peers': 'Chats',
      'state.channel-off': 'Channel off',
      'state.no-token': 'No token',
      'state.disabled': 'Disabled',
      'state.connected': 'Connected',
      'state.connecting': 'Connecting',
      'state.error': 'Connection error',
      'form.addTitle': 'Add bot',
      'form.editTitle': 'Edit bot',
      'form.step1': '1. Open @BotFather in Telegram',
      'form.step1Hint':
        'Telegram has no QR pairing for bots: send /newbot to @BotFather, pick a name, and it replies with the bot token. Paste it below — it stays valid until you revoke it in @BotFather.',
      'form.open': 'Open @BotFather',
      'form.label': 'Name (only shown in Fatiao)',
      'form.labelPlaceholder': 'e.g. Work assistant',
      'form.token': 'Bot token',
      'form.tokenKept': 'Saved token — leave it to keep the current one.',
      'form.tokenPlaceholder': '123456789:AA… (copy it from @BotFather)',
      'form.persona': 'Persona (appended to the system prompt, this bot only)',
      'form.personaPlaceholder': 'e.g. You are "Xiao Fa": short answers, conclusions first, no small talk.',
      'form.dmPolicy': 'Direct message policy',
      'form.dmPolicy.allowlist': 'Allowlist only',
      'form.dmPolicy.open': 'Anyone who can find the bot',
      'form.allowed': 'Allowlist',
      'form.allowedHint': 'One per line: numeric user id or @username. Empty = nobody is allowed (safe default).',
      'form.groupPolicy': 'Group policy',
      'form.groupPolicy.mention': 'Only mentions and replies',
      'form.groupPolicy.all': 'Every message',
      'form.groupPolicy.off': 'Ignore groups',
      'form.chunkChars': 'Text chunk size',
      'form.chunkDelayMs': 'Chunk delay (ms)',
      'form.maxFileMB': 'Max file size (MB)',
      'form.save': 'Save',
      'form.cancel': 'Cancel',
      'form.enabled': 'Enable this bot',
      'verify.ok': 'Verified',
      'hint.body': 'Add bots, check status and every setting on the “Telegram Channel” page in the left sidebar.',
      'hint.open': 'Open Telegram Channel',
      'error.save': 'Cannot save: the settings API is unavailable',
    },
  }

  const uiLang = () => (/^zh/i.test(String((ctx.settings && ctx.settings.locale) || '')) ? 'zh' : 'en')

  // Host strings win unless they are this pack's zh copy served to a non-zh
  // reader; never renders a raw `plugin.telegram-channel.*` key.
  const tk = (suffix) => {
    const lang = uiLang()
    const key = 'plugin.telegram-channel.' + suffix
    let v
    try {
      v = typeof t === 'function' ? t(key) : undefined
    } catch {
      v = undefined
    }
    if (typeof v === 'string' && v !== '' && v !== key) {
      if (lang === 'zh' || v !== STRINGS.zh[suffix]) return v
    }
    const table = STRINGS[lang] || STRINGS.en
    return table[suffix] !== undefined ? table[suffix] : STRINGS.en[suffix] !== undefined ? STRINGS.en[suffix] : suffix
  }

  const call = (method, args) => {
    if (!host || typeof host.call !== 'function') return Promise.reject(new Error('ctx.host.call is unavailable'))
    try {
      return Promise.resolve(host.call(method, args))
    } catch (e) {
      return Promise.reject(e)
    }
  }

  const errMsg = (e) => (!e ? '' : typeof e === 'string' ? e : String(e.message || e.error || e))

  const timeText = (ts) => {
    const n = Number(ts) || 0
    if (!n) return tk('bots.never')
    try {
      return new Date(n).toLocaleString()
    } catch {
      return String(n)
    }
  }

  /** The backend already masks (bots.js): never send a token to the renderer. */
  const tokenOf = (bot) => (bot && bot.secret && typeof bot.secret.token === 'string' ? bot.secret.token : '')

  const emptyForm = () => ({
    botId: '',
    label: '',
    token: '',
    tokenStored: false,
    persona: '',
    allowedUserIds: '',
    dmPolicy: 'allowlist',
    groupPolicy: 'mention',
    chunkChars: 3500,
    chunkDelayMs: 1200,
    maxFileMB: 25,
    enabled: true,
  })

  const formFromBot = (bot) => ({
    botId: bot.id,
    label: bot.label || '',
    token: tokenOf(bot),
    tokenStored: bot.hasToken === true,
    persona: bot.persona || '',
    allowedUserIds: (bot.allowedUserIds || []).join('\n'),
    dmPolicy: bot.dmPolicy === 'open' ? 'open' : 'allowlist',
    groupPolicy: ['mention', 'all', 'off'].includes(bot.groupPolicy) ? bot.groupPolicy : 'mention',
    chunkChars: bot.chunkChars,
    chunkDelayMs: bot.chunkDelayMs,
    maxFileMB: bot.maxFileMB,
    enabled: bot.enabled === true,
  })

  // ── the full page (shell.main.plugin) ─────────────────────────────────────

  const TelegramPage = () => {
    const [status, setStatus] = React.useState(null)
    const [list, setList] = React.useState(null)
    const [error, setError] = React.useState('')
    const [notice, setNotice] = React.useState('')
    const [busy, setBusy] = React.useState(false)
    const [formOpen, setFormOpen] = React.useState(false)
    const [form, setForm] = React.useState(emptyForm)

    const refresh = React.useCallback(
      () =>
        Promise.all([call('status'), call('botsList')])
          .then(([s, l]) => {
            setStatus(s || null)
            setList(l || null)
            setError('')
            return s
          })
          .catch((e) => {
            setStatus(null)
            setError(errMsg(e))
            return null
          }),
      [],
    )

    React.useEffect(() => {
      let alive = true
      void refresh()
      const timer = setInterval(() => {
        if (alive) void refresh()
      }, 3000)
      return () => {
        alive = false
        clearInterval(timer)
      }
    }, [refresh])

    const bots = (list && Array.isArray(list.bots) ? list.bots : []) || []
    const maxBots = Number(list && list.max) || 5
    const globals = {
      enabled: Boolean(status && status.enabled),
      baseUrl: (status && status.baseUrl) || DEFAULT_BASE,
      replyProgress: (status && status.replyProgress) || 'verbose',
    }
    const stateOf = (bot) => {
      const row = (status && Array.isArray(status.bots) ? status.bots : []).find((r) => r && r.id === bot.id)
      return row || null
    }
    const stateText = (row) => tk('state.' + ((row && row.state) || 'connecting'))

    const run = (promise, onDone) => {
      setBusy(true)
      setError('')
      return promise
        .then((r) => {
          setBusy(false)
          if (typeof onDone === 'function') onDone(r)
          return refresh()
        })
        .catch((e) => {
          setBusy(false)
          setError(errMsg(e))
        })
    }

    const openAdd = () => {
      setForm(emptyForm())
      setNotice('')
      setFormOpen(true)
    }
    const openEdit = (bot) => {
      setForm(formFromBot(bot))
      setNotice('')
      setFormOpen(true)
    }
    const closeForm = () => {
      setFormOpen(false)
      setForm(emptyForm())
    }

    const saveForm = () => {
      const payload = {
        label: form.label,
        persona: form.persona,
        allowedUserIds: form.allowedUserIds,
        dmPolicy: form.dmPolicy,
        groupPolicy: form.groupPolicy,
        chunkChars: form.chunkChars,
        chunkDelayMs: form.chunkDelayMs,
        maxFileMB: form.maxFileMB,
        enabled: form.enabled,
      }
      const p = form.botId
        ? call('botsUpdate', { botId: form.botId, patch: { ...payload, secret: { token: form.token || '' } } })
        : call('botsAdd', { bot: { ...payload, secret: { token: form.token || '' } } })
      return run(p, () => {
        closeForm()
        setNotice('')
      })
    }

    const setGlobal = (patch) => run(call('globalSet', { patch }))

    const botRow = (bot) => {
      const row = stateOf(bot)
      const online = row && row.state === 'connected'
      const color = online ? '#52c41a' : row && row.state === 'error' ? '#ff4d4f' : '#8c8c8c'
      return h(
        'div',
        {
          key: bot.id,
          style: {
            border: '1px solid var(--ft-border, #e5e7eb)',
            borderRadius: 8,
            padding: 12,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          },
        },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
          h('span', { style: { color, fontSize: 12 } }, '●'),
          h(Text, { strong: true }, bot.label || bot.id),
          bot.botUsername ? h(Tag, null, '@' + bot.botUsername) : null,
          h(Text, { type: 'secondary', style: { fontSize: 12 } }, stateText(row)),
          h('span', { style: { flex: 1 } }),
          h(Switch, {
            size: 'small',
            checked: bot.enabled === true,
            disabled: busy,
            onChange: (v) => void run(call('botsSetEnabled', { botId: bot.id, enabled: v === true })),
          }),
          h(Btn, { size: 'small', disabled: busy, onClick: () => openEdit(bot) }, tk('bots.edit')),
          h(Btn, { size: 'small', disabled: busy || !bot.hasToken, onClick: () => run(call('botsReconnect', { botId: bot.id })) }, tk('bots.reconnect')),
          h(
            Btn,
            {
              size: 'small',
              disabled: busy || !bot.hasToken,
              onClick: () =>
                run(call('botsVerify', { botId: bot.id }), (r) =>
                  setNotice(`${tk('verify.ok')}：@${(r && r.username) || '?'}`),
                ),
            },
            tk('bots.verify'),
          ),
          h(
            Popconfirm,
            {
              title: tk('bots.deleteConfirm'),
              onConfirm: () => run(call('botsRemove', { botId: bot.id })),
              okText: 'OK',
              cancelText: 'Cancel',
            },
            h(Btn, { size: 'small', danger: true, disabled: busy }, tk('bots.delete')),
          ),
        ),
        h(
          'div',
          { style: { fontSize: 12, color: '#8c8c8c', display: 'flex', gap: 16, flexWrap: 'wrap' } },
          h('span', null, `${tk('bots.lastInbound')}: ${timeText(row && row.lastInboundAt)}`),
          h('span', null, `${tk('bots.queue')}: ${(row && row.queue) || 0}`),
          h('span', null, `${tk('bots.peers')}: ${(row && row.peerCount) || 0}`),
          bot.tokenHint ? h('span', null, `${tk('form.token')}: ${bot.tokenHint}`) : null,
        ),
        row && row.lastError ? h('div', { style: { fontSize: 12, color: '#ff4d4f' } }, row.lastError) : null,
      )
    }

    const fieldRow = (label, control, hint) =>
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
        h(Text, { strong: true, style: { fontSize: 13 } }, label),
        control,
        hint ? h(Text, { type: 'secondary', style: { fontSize: 12 } }, hint) : null,
      )

    const formView = () =>
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 10 } },
          h(Text, { strong: true, style: { fontSize: 14 } }, form.botId ? tk('form.editTitle') : tk('form.addTitle')),
          h('span', { style: { flex: 1 } }),
          h(Btn, { size: 'small', disabled: busy, onClick: () => void call('openBotFather').catch(() => {}) }, tk('form.open')),
        ),
        h(
          'div',
          {
            style: {
              border: '1px solid var(--ft-border, #e5e7eb)',
              borderRadius: 8,
              padding: 12,
              fontSize: 12,
              lineHeight: 1.7,
              color: '#595959',
            },
          },
          h('div', null, tk('form.step1')),
          h('div', null, tk('form.step1Hint')),
        ),
        fieldRow(
          tk('form.label'),
          h(Input, {
            value: form.label,
            disabled: busy,
            placeholder: tk('form.labelPlaceholder'),
            onChange: (e) => setForm((f) => ({ ...f, label: e.target.value })),
          }),
        ),
        fieldRow(
          tk('form.token'),
          h(Password, {
            value: form.token,
            disabled: busy,
            placeholder: tk('form.tokenPlaceholder'),
            autoComplete: 'off',
            onChange: (e) => setForm((f) => ({ ...f, token: e.target.value, tokenStored: false })),
          }),
          form.tokenStored ? tk('form.tokenKept') : null,
        ),
        fieldRow(
          tk('form.persona'),
          h(TextArea, {
            value: form.persona,
            rows: 5,
            disabled: busy,
            spellCheck: false,
            placeholder: tk('form.personaPlaceholder'),
            onChange: (e) => setForm((f) => ({ ...f, persona: e.target.value })),
          }),
        ),
        fieldRow(
          tk('form.dmPolicy'),
          h(
            Select,
            {
              value: form.dmPolicy,
              style: { width: 260 },
              disabled: busy,
              onChange: (v) => setForm((f) => ({ ...f, dmPolicy: v })),
            },
            h(Select.Option, { value: 'allowlist' }, tk('form.dmPolicy.allowlist')),
            h(Select.Option, { value: 'open' }, tk('form.dmPolicy.open')),
          ),
        ),
        fieldRow(
          tk('form.allowed'),
          h(TextArea, {
            value: form.allowedUserIds,
            rows: 4,
            disabled: busy,
            spellCheck: false,
            placeholder: '123456789\n@someone',
            onChange: (e) => setForm((f) => ({ ...f, allowedUserIds: e.target.value })),
          }),
          tk('form.allowedHint'),
        ),
        fieldRow(
          tk('form.groupPolicy'),
          h(
            Select,
            {
              value: form.groupPolicy,
              style: { width: 260 },
              disabled: busy,
              onChange: (v) => setForm((f) => ({ ...f, groupPolicy: v })),
            },
            h(Select.Option, { value: 'mention' }, tk('form.groupPolicy.mention')),
            h(Select.Option, { value: 'all' }, tk('form.groupPolicy.all')),
            h(Select.Option, { value: 'off' }, tk('form.groupPolicy.off')),
          ),
        ),
        h(
          'div',
          { style: { display: 'flex', gap: 16, flexWrap: 'wrap' } },
          fieldRow(
            tk('form.chunkChars'),
            h(InputNumber, {
              value: form.chunkChars,
              min: 200,
              max: 4000,
              disabled: busy,
              onChange: (v) => setForm((f) => ({ ...f, chunkChars: Number(v) || 3500 })),
            }),
          ),
          fieldRow(
            tk('form.chunkDelayMs'),
            h(InputNumber, {
              value: form.chunkDelayMs,
              min: 0,
              max: 60000,
              disabled: busy,
              onChange: (v) => setForm((f) => ({ ...f, chunkDelayMs: Number(v) || 0 })),
            }),
          ),
          fieldRow(
            tk('form.maxFileMB'),
            h(InputNumber, {
              value: form.maxFileMB,
              min: 1,
              max: 500,
              disabled: busy,
              onChange: (v) => setForm((f) => ({ ...f, maxFileMB: Number(v) || 25 })),
            }),
          ),
        ),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 8 } },
          h(Switch, {
            size: 'small',
            checked: form.enabled === true,
            disabled: busy,
            onChange: (v) => setForm((f) => ({ ...f, enabled: v === true })),
          }),
          h(Text, { style: { fontSize: 13 } }, tk('form.enabled')),
        ),
        h(
          'div',
          { style: { display: 'flex', gap: 10 } },
          h(Btn, { type: 'primary', disabled: busy, onClick: saveForm }, tk('form.save')),
          h(Btn, { disabled: busy, onClick: closeForm }, tk('form.cancel')),
        ),
      )

    const listView = () =>
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 10 } },
          h(Text, { strong: true, style: { fontSize: 14 } }, tk('bots.heading')),
          h('span', { style: { flex: 1 } }),
          h(
            Btn,
            {
              type: 'primary',
              disabled: busy || bots.length >= maxBots,
              onClick: openAdd,
            },
            tk('bots.add'),
          ),
        ),
        bots.length === 0 ? h(Text, { type: 'secondary', style: { fontSize: 13 } }, tk('bots.empty')) : null,
        bots.length >= maxBots ? h(Text, { type: 'secondary', style: { fontSize: 12 } }, tk('bots.full')) : null,
        ...bots.map(botRow),
      )

    return h(
      'div',
      {
        className: 'ft-skills-panel',
        // The host page (.ft-main) is height:100% + overflow:hidden, so the page
        // itself must scroll or everything below the fold is unreachable.
        style: {
          padding: 24,
          display: 'flex',
          flexDirection: 'column',
          gap: 14,
          maxWidth: 860,
          height: '100%',
          boxSizing: 'border-box',
          overflowY: 'auto',
        },
      },
      h(
        'div',
        null,
        h(Text, { strong: true, style: { fontSize: 16 } }, tk('panel.title')),
        h('div', { style: { marginTop: 6, color: '#8c8c8c' } }, tk('panel.subtitle')),
      ),

      h(
        'div',
        {
          style: {
            border: '1px solid var(--ft-border, #e5e7eb)',
            borderRadius: 8,
            padding: 16,
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          },
        },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 10 } },
          h(Text, { strong: true, style: { fontSize: 14 } }, tk('global.heading')),
          h('span', { style: { flex: 1 } }),
          h(Text, { style: { fontSize: 13 } }, tk('global.enabled')),
          h(Switch, {
            checked: globals.enabled,
            disabled: busy,
            onChange: (v) => void setGlobal({ enabled: v === true }),
          }),
        ),
        h(Text, { type: 'secondary', style: { fontSize: 12 } }, tk('global.enabledHint')),
        fieldRow(
          tk('global.baseUrl'),
          h(Input, {
            defaultValue: globals.baseUrl,
            disabled: busy,
            style: { maxWidth: 360 },
            onBlur: (e) => void setGlobal({ baseUrl: e.target.value.trim() || DEFAULT_BASE }),
          }),
          tk('global.baseUrlHint'),
        ),
        fieldRow(
          tk('global.replyProgress'),
          h(
            Select,
            {
              value: globals.replyProgress,
              style: { width: 220 },
              disabled: busy,
              onChange: (v) => void setGlobal({ replyProgress: v }),
            },
            h(Select.Option, { value: 'off' }, tk('global.replyProgress.off')),
            h(Select.Option, { value: 'chat' }, tk('global.replyProgress.chat')),
            h(Select.Option, { value: 'verbose' }, tk('global.replyProgress.verbose')),
          ),
          tk('global.replyProgressHint'),
        ),
      ),

      formOpen ? formView() : listView(),
      notice ? h('div', { style: { color: '#52c41a', fontSize: 13 } }, notice) : null,
      error ? h('div', { style: { color: '#ff4d4f', fontSize: 13 } }, error) : null,
      h('div', { style: { color: '#8c8c8c', fontSize: 12, lineHeight: 1.8 } }, tk('panel.note')),
    )
  }

  // ── seat: plugin.config (the settings page keeps only pin switches) ───────

  const TelegramConfigHint = () => {
    const open = () => {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('fatiao:open-plugin-page', { detail: { pluginId: 'telegram-channel' } }))
      }
    }
    return h(
      'div',
      { className: 'ft-skills-panel', style: { padding: 24, display: 'flex', flexDirection: 'column', gap: 12 } },
      h(Text, { strong: true, style: { fontSize: 16 } }, tk('panel.title')),
      h(Text, { type: 'secondary', style: { fontSize: 13 } }, tk('hint.body')),
      h(Btn, { onClick: open }, tk('hint.open')),
    )
  }

  // ── seat: shell.nav.item ─────────────────────────────────────────────────
  // Owner props come from LeftSidebar: { mainView, onMainViewChange, collapsed }.

  const TelegramNavItem = (props) => {
    const switcherRef = React.useRef(null)
    const { mainView, onMainViewChange, collapsed } = props || {}
    React.useEffect(() => {
      if (typeof onMainViewChange === 'function') switcherRef.current = onMainViewChange
    }, [onMainViewChange])
    const open = () => {
      // Select THIS pack's page first: the host picks by pluginId; switching
      // the view alone lands on the first registered page (wrong pack when
      // several packs ship a page).
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('fatiao:open-plugin-page', { detail: { pluginId: 'telegram-channel' } }))
      }
      if (typeof switcherRef.current === 'function') switcherRef.current('plugin')
    }
    // Only highlight when THIS pack's page is on screen: several packs register a
    // page, and `mainView === 'plugin'` alone would light up all of them.
    const active = mainView === 'plugin' && (!props || props.pluginPageId === undefined || props.pluginPageId === 'telegram-channel')
    return h(
      'div',
      {
        className: 'ft-nav-item' + (active ? ' active' : ''),
        role: 'button',
        tabIndex: 0,
        title: tk('nav.title'),
        onClick: open,
        onKeyDown: (e) => {
          if (e.key === 'Enter' || e.key === ' ') open()
        },
      },
      h(
        'span',
        { className: 'ft-nav-icon', style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center' } },
        h(
          'svg',
          { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'currentColor', 'aria-hidden': 'true' },
          // Paper plane (Telegram-style), the same glyph the send button uses.
          h('path', {
            d: 'M21.6 3.3 2.9 10.5c-.9.35-.88 1.62.03 1.94l4.44 1.56 1.7 5.22c.27.83 1.37.99 1.87.27l2.3-3.32 4.5 3.3c.7.51 1.7.13 1.87-.72l3-13.4c.19-.9-.7-1.63-1.55-1.3ZM9.2 13.1l8.1-5.6-6.4 6.9-.2 3.0-1.5-4.3Z',
          }),
        ),
      ),
      collapsed ? null : h('span', { className: 'ft-nav-label' }, tk('nav.title')),
    )
  }

  // ── registration ──────────────────────────────────────────────────────────

  const disposers = []
  const register = (opts, component) => {
    try {
      const d = slots.register(opts, component)
      if (typeof d === 'function') disposers.push(d)
    } catch (err) {
      if (typeof console !== 'undefined' && console.error) console.error('[telegram] register', err)
    }
  }

  register({ name: 'plugin.config', id: 'telegram-channel', order: 10, registrant: 'telegram-channel', priority: 50 }, TelegramConfigHint)
  register({ name: 'shell.main.plugin', id: 'telegram-channel', order: 10, registrant: 'telegram-channel', priority: 50 }, TelegramPage)
  if (chromeGate('shell.nav.item')) {
    register({ name: 'shell.nav.item', id: 'telegram-channel', order: 10, registrant: 'telegram-channel', priority: 50 }, TelegramNavItem)
  }

  return () => {
    for (const d of disposers.splice(0)) {
      try {
        d()
      } catch (err) {
        if (typeof console !== 'undefined' && console.error) console.error('[telegram] dispose', err)
      }
    }
  }
}
