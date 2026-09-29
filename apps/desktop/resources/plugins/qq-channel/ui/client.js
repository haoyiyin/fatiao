// qq/ui/client.js — QQ channel pages (multi-bot).
//
// Wrapped by the host with `new Function('React','antd', source)`, so React and
// antd arrive as closure symbols and everything else comes through ctx:
//   { slots, t, chrome, config, assets, fatiao, settings, host: { call }, net }
// antd's icon package is NOT injected — every glyph here is inline SVG or text.
//
// Three seats:
//   plugin.config     (id === 'qq-channel')   → a short hint card + "open the page"
//   shell.main.plugin (id === 'qq-channel')   → the real page: bot list + inline form
//   shell.nav.item                    → sidebar entry (pinned in plugin.json)
//
// Every per-bot value (credentials, persona, policies) lives in data/bots.json
// and is read/written through PORT A `bots.*` — never through config.json, which
// only accepts the flat keys declared in options.json.
//
// No Modal anywhere: create/edit is an inline view swapped in place of the list
// (the app's own history: a Modal on Windows flashed the whole window).
//
// Copy policy: Chinese for zh locales, English otherwise.

return (ctx) => {
  const h = React.createElement
  const { slots, t, chrome } = ctx
  const host = ctx.host || null

  const Text = antd.Typography ? antd.Typography.Text : 'span'
  const Btn = antd.Button
  const TextArea = antd.Input ? antd.Input.TextArea : 'textarea'
  const Password = antd.Input && antd.Input.Password ? antd.Input.Password : antd.Input
  const Popconfirm = antd.Popconfirm

  /** Draw the QR from the compact matrix the backend ships (`{size, rows:'0101…'}`).
   *  Run-length rects keep the DOM small; white background for scanners. */
  const QrView = ({ qr, px = 220, label }) => {
    const size = qr && Number(qr.size) || 0
    const rows = qr && Array.isArray(qr.rows) ? qr.rows : null
    if (!size || !rows || rows.length < size) return null
    const rects = []
    for (let y = 0; y < size; y++) {
      const row = String(rows[y] || '')
      let x = 0
      while (x < size) {
        if (row[x] !== '1') { x += 1; continue }
        let run = 1
        while (x + run < size && row[x + run] === '1') run += 1
        rects.push(h('rect', { key: y + ':' + x, x, y, width: run, height: 1 }))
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
  const Switch = antd.Switch
  const Radio = antd.Radio
  const Empty = antd.Empty || 'div'

  const PLATFORM_URL = 'https://q.qq.com/qqbot/openclaw/'
  const chromeGate = (seat) => (chrome && typeof chrome.get === 'function' ? chrome.get('qq-channel', seat) : true)

  const STRINGS = {
    zh: {
      'panel.title': 'QQ 渠道',
      'nav.title': 'QQ 渠道',
      'panel.subtitle': '用手机 QQ 单聊或群里 @ 机器人，和电脑上的发条对话。',
      'panel.note': '官方 QQ 机器人接口（不是个人号，无封号风险）：用手机 QQ 扫码即可创建并绑定机器人，也可以手动填写 AppID / AppSecret。主动消息（机器人先开口）受平台频控，被动回复不受影响。',
      'global.title': '渠道设置',
      'global.enabled': '开启 QQ 渠道',
      'global.enabledHint': '关掉后所有机器人停止收发（凭证与各自的设置都保留）。',
      'global.progress': '过程消息',
      'global.progress.off': '只发最终回复',
      'global.progress.chat': '只发进度',
      'global.progress.verbose': '详细（每步）',
      'global.progressHint': '工具在跑时要不要在 QQ 里冒一行进度；「详细」连中间叙述和每个工具都会发。',
      'list.heading': '机器人',
      'list.empty': '还没有机器人。点「新增机器人」，用手机 QQ 扫一下二维码就能创建并绑定，不需要手抄 AppID / AppSecret。',
      'list.add': '新增机器人',
      'list.count': '最多 5 个',
      'state.online': '在线',
      'state.connecting': '连接中',
      'state.retrying': '重连中',
      'state.idle': '未启动',
      'state.stopped': '已停止',
      'state.error': '出错',
      'state.disabled': '已关闭',
      'state.incomplete': '待填写凭证',
      'row.lastInbound': '最近消息',
      'row.never': '从未',
      'row.pending': '待发送',
      'row.edit': '编辑',
      'row.reconnect': '重连',
      'row.delete': '删除',
      'row.deleteConfirm': '删除这个机器人？它的会话记录会保留在任务列表里。',
      'row.allow': '允许 TA',
      'row.denied': '拦下了未授权发送者',
      'row.noBotsYet': '（还没有消息）',
      'form.titleCreate': '新增机器人',
      'form.titleEdit': '编辑机器人',
      'pair.connect': '扫码绑定',
      'pair.alt': '扫码绑定二维码',
      'pair.hint': '用手机 QQ 扫码完成绑定',
      'pair.waiting': '等待扫码…',
      'pair.idleHint': '扫码后会自动创建并连接机器人；不想扫码也可以手动填写。',
      'pair.allowlist': '扫码用的 QQ 账号会自动加入白名单。',
      'pair.expired': '二维码已过期，点「扫码绑定」重新获取。',
      'pair.bound': '已绑定：机器人已创建并连接。',
      'pair.failed': '绑定失败',
      'pair.manual': '手动填写',
      'pair.manualBack': '改用手机扫码',
      'pair.manualNote': '高级用法：在 QQ 开放平台自行创建机器人，然后填入 AppID / AppSecret。',
      'form.step1': '打开 QQ 开放平台的机器人创建页（手机 QQ 扫码登录）→ 点「创建机器人」→ 复制 AppID 和 AppSecret。AppSecret 只在创建时显示一次，丢了要在平台上重置。',
      'form.openPlatform': '打开 QQ 开放平台',
      'form.label': '名字（只用于这里显示）',
      'form.labelPlaceholder': '例如：工作助理',
      'form.appId': 'AppID',
      'form.appSecret': 'AppSecret',
      'form.secretKept': '已保存（留空则不改；填新值会覆盖）',
      'form.enabled': '启用',
      'form.persona': '人设',
      'form.personaHint': '填了会追加到这个机器人会话的系统提示词末尾（发条原有提示词、其他扩展的说明都保留）；留空则不加。',
      'form.personaPlaceholder': '例如：你是「小发」，说话简短、直接给结论，不寒暄。',
      'form.dmPolicy': '身份白名单',
      'form.dmPolicyAllowlist': '仅白名单（私聊与群聊都只响应这些人）',
      'form.dmPolicyOpen': '不限制（私聊和群里任何人都能用）',
      'form.allowedUserIds': '白名单用户',
      'form.allowedUserIdsHint': '每行一个 user_openid（私聊）或 member_openid（群成员）——对方先给机器人发一条消息，被拦截时会显示在这里，可点「允许 TA」一键加入。留空 = 谁都不允许。',
      'form.groupPolicy': '群聊策略',
      'form.groupPolicyMention': '仅 @ 机器人',
      'form.groupPolicyAll': '群里所有消息（需在平台开启「接收所有消息」）',
      'form.groupPolicyOff': '不处理群消息',
      'form.chunkChars': '文本分片长度',
      'form.chunkDelayMs': '分片间隔(毫秒)',
      'form.maxFileMB': '单文件上限(MB)',
      'form.advanced': '高级',
      'form.save': '保存',
      'form.cancel': '取消',
      'form.saving': '保存中…',
      'hint.body': '机器人和所有设置都在左侧栏的「QQ 渠道」页面里。',
      'hint.open': '打开 QQ 渠道',
      'error.save': '无法保存：与应用的连接不可用',
      'error.tooMany': '最多只能添加 5 个机器人',
    },
    en: {
      'panel.title': 'QQ Channel',
      'nav.title': 'QQ Channel',
      'panel.subtitle': 'Chat with Fatiao on your computer from QQ direct messages or a group @-mention.',
      'panel.note': 'Official QQ bot API (a bot, not a personal account — nothing here risks a ban). Scan with phone QQ to create and connect a bot, or paste the AppID / AppSecret by hand. Active messages (the bot speaking first) are rate-limited by the platform; replies are not.',
      'global.title': 'Channel',
      'global.enabled': 'Enable the QQ channel',
      'global.enabledHint': 'Turning this off stops every bot (credentials and their settings are kept).',
      'global.progress': 'Progress messages',
      'global.progress.off': 'Final reply only',
      'global.progress.chat': 'Progress only',
      'global.progress.verbose': 'Verbose (every step)',
      'global.progressHint': 'Whether tool progress shows up in QQ; “verbose” also sends narration and every tool.',
      'list.heading': 'Bots',
      'list.empty': 'No bots yet. Click "Add bot" and scan the QR with phone QQ — the bot is created and connected for you, no AppID / AppSecret to copy.',
      'list.add': 'Add bot',
      'list.count': 'Up to 5',
      'state.online': 'Online',
      'state.connecting': 'Connecting',
      'state.retrying': 'Reconnecting',
      'state.idle': 'Not started',
      'state.stopped': 'Stopped',
      'state.error': 'Error',
      'state.disabled': 'Disabled',
      'state.incomplete': 'Credentials missing',
      'row.lastInbound': 'Last message',
      'row.never': 'never',
      'row.pending': 'Queued',
      'row.edit': 'Edit',
      'row.reconnect': 'Reconnect',
      'row.delete': 'Delete',
      'row.deleteConfirm': 'Delete this bot? Its conversations stay in the task list.',
      'row.allow': 'Allow this sender',
      'row.denied': 'Blocked an unauthorized sender',
      'row.noBotsYet': '(no messages yet)',
      'form.titleCreate': 'Add bot',
      'form.titleEdit': 'Edit bot',
      'pair.connect': 'Scan to bind',
      'pair.alt': 'Scan-to-bind QR code',
      'pair.hint': 'Scan with phone QQ to finish binding',
      'pair.waiting': 'Waiting for scan…',
      'pair.idleHint': 'Scanning creates and connects the bot for you; manual entry is still available.',
      'pair.allowlist': 'The QQ account used to scan is added to the allowlist automatically.',
      'pair.expired': 'QR expired — click "Scan to bind" to get a new one.',
      'pair.bound': 'Bound: the bot was created and connected.',
      'pair.failed': 'Binding failed',
      'pair.manual': 'Enter manually',
      'pair.manualBack': 'Use phone QQ instead',
      'pair.manualNote': 'Advanced: create a bot on the QQ open platform yourself, then paste its AppID / AppSecret.',
      'form.step1': 'Open the QQ bot creation page (sign in by scanning with phone QQ) → click "Create bot" → copy the AppID and AppSecret. The secret is shown once; reset it on the platform if you lose it.',
      'form.openPlatform': 'Open QQ open platform',
      'form.label': 'Name (display only)',
      'form.labelPlaceholder': 'e.g. Work assistant',
      'form.appId': 'AppID',
      'form.appSecret': 'AppSecret',
      'form.secretKept': 'Saved (leave empty to keep it; paste a new value to replace)',
      'form.enabled': 'Enabled',
      'form.persona': 'Persona',
      'form.personaHint': 'Appended to the system prompt of this bot’s sessions (the product prompt and every extension note stay). Empty adds nothing.',
      'form.personaPlaceholder': 'e.g. You are "Xiao Fa": short answers, conclusions first.',
      'form.dmPolicy': 'Identity allowlist',
      'form.dmPolicyAllowlist': 'Allowlist only (DMs and groups respond to these users)',
      'form.dmPolicyOpen': 'Unrestricted (anyone in DMs or groups)',
      'form.allowedUserIds': 'Allowed users',
      'form.allowedUserIdsHint': 'One user_openid (direct message) or member_openid (group member) per line. When a sender is blocked the id shows up here and can be added with one click. Empty = nobody is allowed.',
      'form.groupPolicy': 'Group policy',
      'form.groupPolicyMention': '@-mentions only',
      'form.groupPolicyAll': 'All group messages (enable “receive all messages” on the platform)',
      'form.groupPolicyOff': 'Ignore group messages',
      'form.chunkChars': 'Text chunk size',
      'form.chunkDelayMs': 'Chunk delay (ms)',
      'form.maxFileMB': 'Max file size (MB)',
      'form.advanced': 'Advanced',
      'form.save': 'Save',
      'form.cancel': 'Cancel',
      'form.saving': 'Saving…',
      'hint.body': 'Bots and every setting live on the “QQ Channel” page in the left sidebar.',
      'hint.open': 'Open QQ Channel',
      'error.save': 'Cannot save: the app connection is unavailable',
      'error.tooMany': 'At most 5 bots',
    },
  }

  const uiLang = () => (/^zh/i.test(String((ctx.settings && ctx.settings.locale) || '')) ? 'zh' : 'en')

  // Host strings win unless they are this pack's zh copy served to a non-zh
  // reader; a raw `plugin.qq-channel.*` key is never rendered.
  const tk = (suffix) => {
    const lang = uiLang()
    const key = 'plugin.qq-channel.' + suffix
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

  const errMsg = (e) => {
    if (!e) return ''
    if (typeof e === 'string') return e
    return String(e.message || e.error || e)
  }

  const fmtTime = (ts) => {
    const n = Number(ts)
    if (!Number.isFinite(n) || n <= 0) return ''
    try {
      return new Date(n).toLocaleString()
    } catch {
      return String(n)
    }
  }

  const stateColor = (state) =>
    state === 'online' ? '#52c41a' : state === 'error' ? '#ff4d4f' : state === 'connecting' || state === 'retrying' ? '#faad14' : '#8c8c8c'

  // Values a form field must send: '' is meaningful for secrets (clear it) but
  // numbers must never be shipped as NaN.
  const num = (v, dflt) => {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : dflt
  }

  // ── global channel settings (config.json) ──
  // The host hides the generic options.json form whenever a pack registers a
  // `plugin.config` seat, so these three declared keys are only reachable here.
  // `plugins:setConfig` REPLACES the file: every declared key must ride along
  // on every save (baseUrl is not rendered but must never be wiped).
  const CONFIG_KEYS = ['enabled', 'baseUrl', 'replyProgress']
  const PROGRESS_CHOICES = ['off', 'chat', 'verbose']
  const seedGlobals = () => {
    const cfg = ctx.config && typeof ctx.config === 'object' ? ctx.config : {}
    return {
      enabled: cfg.enabled !== false,
      baseUrl: String(cfg.baseUrl || 'https://api.bot.qq.com'),
      replyProgress: PROGRESS_CHOICES.includes(cfg.replyProgress) ? cfg.replyProgress : 'verbose',
    }
  }

  // ── the page (shell.main.plugin) ──────────────────────────────────────────

  const QqPage = () => {
    const [status, setStatus] = React.useState(null)
    const [error, setError] = React.useState('')
    const [busy, setBusy] = React.useState(false)
    const [form, setForm] = React.useState(null)
    const [globals, setGlobals] = React.useState(seedGlobals)
    const [pair, setPair] = React.useState(null) // { status, qr: {size, rows}, expiresAt, error }
    const [showManual, setShowManual] = React.useState(false)
    const [notice, setNotice] = React.useState('')
    const formRef = React.useRef(null)
    const globalsRef = React.useRef(null)
    const pairRef = React.useRef(null)
    const pairPollRef = React.useRef(null)

    const saveGlobals = (next) => {
      const config = {}
      for (const key of CONFIG_KEYS) config[key] = next[key]
      try {
        if (typeof window === 'undefined' || !window.api || typeof window.api.pluginsSetConfig !== 'function') {
          if (typeof console !== 'undefined' && console.warn) console.warn('[qq] pluginsSetConfig unavailable')
          return
        }
        void window.api
          .pluginsSetConfig({ pluginId: 'qq-channel', config })
          .then(() => call('sync'))
          .then(() => refresh())
          .catch((e) => setError(errMsg(e)))
      } catch (e) {
        setError(errMsg(e))
      }
    }

    // The truth lives in the ref so a second click can never resend a stale
    // snapshot (the render closure sees the previous state on the first pass).
    const patchGlobals = (patch) => {
      const next = { ...(globalsRef.current || seedGlobals()), ...patch }
      globalsRef.current = next
      setGlobals(next)
      saveGlobals(next)
    }

    const refresh = React.useCallback(
      () =>
        call('status')
          .then((s) => {
            setStatus(s || null)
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
      const poll = setInterval(() => {
        if (!alive) return
        void refresh()
        // The scan-to-bind state lives in the backend; poll it while the form
        // is open. The ref keeps the interval from pinning the first render.
        if (pairPollRef.current) pairPollRef.current()
      }, 2000)
      return () => {
        alive = false
        clearInterval(poll)
      }
    }, [refresh])

    React.useEffect(() => {
      pairPollRef.current = pollPair
    })

    // Leaving the page (main-view switch, plugin reload) loses the QR, so the
    // backend task must stop too — otherwise a 2s poll loop keeps running for
    // a QR nobody can see. A completed/expired scan is already terminal and is
    // never cancelled (the bot exists; the list shows it).
    React.useEffect(
      () => () => {
        const cur = pairRef.current
        if (cur && cur.status === 'pending') call('pairCancel').catch(() => {})
      },
      [],
    )

    // ── scan-to-bind (the primary way to add a bot) ──

    const setPairNow = (next) => {
      pairRef.current = next
      setPair(next)
    }

    const startPair = () => {
      setBusy(true)
      setError('')
      call('pairStart')
        .then((r) => {
          setBusy(false)
          const res = r || {}
          const qr = res.qr && Number(res.qr.size) > 0 ? res.qr : null
          // A superseded start (double click) answers with the idle snapshot —
          // never enter the waiting state without a real QR.
          if (!qr) return
          const ttl = Number(res.expiresInMs)
          setPairNow({
            status: 'pending',
            qr,
            expiresAt: Date.now() + (Number.isFinite(ttl) && ttl > 0 ? ttl : 300000),
          })
        })
        .catch((e) => {
          setBusy(false)
          setPairNow({ status: 'error', qr: null, error: errMsg(e) })
        })
    }

    /** Called every 2s by the page poll; only does work while a QR is pending. */
    const pollPair = () => {
      const cur = pairRef.current
      if (!cur || cur.status !== 'pending') return
      call('pairPoll')
        .then((r) => {
          const res = r || {}
          const status = String(res.status || 'pending')
          if (status === 'completed') {
            // The backend already created and connected the bot; drop the form
            // and let the list show it (pairCancel would be a no-op here).
            pairRef.current = null
            setPair(null)
            setShowManual(false)
            setNotice(tk('pair.bound'))
            formRef.current = null
            setForm(null)
            void refresh()
            return
          }
          if (status === 'expired' || status === 'error') {
            setPairNow({ ...(pairRef.current || cur), status, error: String(res.error || '') })
          }
        })
        .catch(() => {})
    }

    /** Forgets the local QR. The backend cancels the task only while pending. */
    const closePair = () => {
      const cur = pairRef.current
      if (cur && cur.status === 'pending') call('pairCancel').catch(() => {})
      pairRef.current = null
      setPair(null)
    }

    const toggleManual = () => {
      const next = !showManual
      setShowManual(next)
      // The two paths are alternatives — an open manual form must not race a
      // pending scan into creating two bots.
      if (next) closePair()
    }

    const backendError = status && status.error ? String(status.error) : ''
    const bots = Array.isArray(status?.bots) ? status.bots : []

    const openForm = (bot) => {
      const base = bot || {
        id: '',
        label: '',
        enabled: true,
        appId: '',
        appSecret: '',
        persona: '',
        dmPolicy: 'allowlist',
        allowedUserIds: [],
        groupPolicy: 'mention',
        chunkChars: 1500,
        chunkDelayMs: 1200,
        maxFileMB: 20,
      }
      const next = {
        ...base,
        allowedText: Array.isArray(base.allowedUserIds) ? base.allowedUserIds.join('\n') : String(base.allowedUserIds || ''),
        appIdInput: '',
        appSecretInput: '',
      }
      pairRef.current = null
      setPair(null)
      setShowManual(false)
      setNotice('')
      formRef.current = next
      setForm(next)
      setError('')
    }

    const patchForm = (p) => {
      const next = { ...(formRef.current || {}), ...p }
      formRef.current = next
      setForm(next)
    }

    const closeForm = () => {
      closePair()
      setShowManual(false)
      formRef.current = null
      setForm(null)
    }

    const save = () => {
      const f = formRef.current || {}
      const isEdit = Boolean(f.id)
      const payload = {
        label: String(f.label || ''),
        enabled: f.enabled !== false,
        persona: String(f.persona || ''),
        dmPolicy: f.dmPolicy === 'open' ? 'open' : 'allowlist',
        allowedUserIds: String(f.allowedText || '')
          .split(/[\n,;]+/)
          .map((s) => s.trim())
          .filter(Boolean),
        groupPolicy: ['mention', 'all', 'off'].includes(f.groupPolicy) ? f.groupPolicy : 'mention',
        chunkChars: num(f.chunkChars, 1500),
        chunkDelayMs: Number.isFinite(Number(f.chunkDelayMs)) ? Math.max(0, Math.trunc(Number(f.chunkDelayMs))) : 1200,
        maxFileMB: num(f.maxFileMB, 20),
        botAgent: String(f.botAgent || ''),
      }
      // Secrets: empty means "leave the stored value alone" (the list already
      // shows a mask); only a typed value is sent.
      if (String(f.appIdInput || '').trim()) payload.appId = String(f.appIdInput).trim()
      else if (!isEdit) payload.appId = ''
      if (String(f.appSecretInput || '').trim()) payload.appSecret = String(f.appSecretInput).trim()
      else if (!isEdit) payload.appSecret = ''

      setBusy(true)
      setError('')
      const req = isEdit ? call('botsUpdate', { id: f.id, patch: payload }) : call('botsAdd', payload)
      req
        .then(() => {
          setBusy(false)
          closeForm()
          return refresh()
        })
        .catch((e) => {
          setBusy(false)
          setError(errMsg(e))
        })
    }

    const toggle = (bot, enabled) => {
      setBusy(true)
      call('botsSetEnabled', { id: bot.id, enabled })
        .then(() => {
          setBusy(false)
          return refresh()
        })
        .catch((e) => {
          setBusy(false)
          setError(errMsg(e))
        })
    }

    const reconnect = (bot) => {
      setBusy(true)
      call('botsReconnect', { id: bot.id })
        .then(() => {
          setBusy(false)
          return refresh()
        })
        .catch((e) => {
          setBusy(false)
          setError(errMsg(e))
        })
    }

    const remove = (bot) => {
      setBusy(true)
      call('botsRemove', { id: bot.id })
        .then(() => {
          setBusy(false)
          return refresh()
        })
        .catch((e) => {
          setBusy(false)
          setError(errMsg(e))
        })
    }

    const allowSender = (bot) => {
      setBusy(true)
      call('botsAllowPeer', { id: bot.id })
        .then(() => {
          setBusy(false)
          return refresh()
        })
        .catch((e) => {
          setBusy(false)
          setError(errMsg(e))
        })
    }

    const openPlatform = () => {
      call('openPlatform').catch((e) => setError(errMsg(e)))
    }

    const shellStyle = {
      padding: 24,
      display: 'flex',
      flexDirection: 'column',
      gap: 14,
      maxWidth: 760,
      height: '100%',
      boxSizing: 'border-box',
      overflowY: 'auto',
    }

    // ── form view (inline, no Modal) ──
    if (form) {
      const f = form
      const isEdit = Boolean(f.id)
      const pairStatus = pair ? String(pair.status) : 'idle'
      const pairPending = pairStatus === 'pending'
      const field = (label, node, hint) =>
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
          h(Text, { strong: true, style: { fontSize: 13 } }, label),
          node,
          hint ? h(Text, { type: 'secondary', style: { fontSize: 12 } }, hint) : null,
        )

      // Scan-to-bind: the primary path. Scanning creates AND connects the bot,
      // so the whole manual form stays behind the 手动填写 toggle (create only).
      const scanSection = h(
        'div',
        {
          style: {
            border: '1px solid var(--ft-border, #e5e7eb)',
            borderRadius: 8,
            padding: 14,
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          },
        },
        h(
          Btn,
          { type: 'primary', size: 'large', disabled: busy || pairPending, onClick: startPair, style: { alignSelf: 'flex-start' } },
          tk('pair.connect'),
        ),
        pairPending
          ? h(
              'div',
              { style: { display: 'flex', gap: 16, alignItems: 'center', flexWrap: 'wrap' } },
              QrView({ qr: pair.qr, label: tk('pair.alt') }),
              h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 4, maxWidth: 320 } },
                h(Text, { strong: true, style: { fontSize: 13 } }, tk('pair.hint')),
                h(Text, { type: 'secondary', style: { fontSize: 12 } }, tk('pair.waiting')),
                h(Text, { type: 'secondary', style: { fontSize: 12 } }, tk('pair.allowlist')),
              ),
            )
          : null,
        pairStatus === 'expired' ? h('div', { style: { color: '#faad14', fontSize: 12 } }, tk('pair.expired')) : null,
        pairStatus === 'error'
          ? h('div', { style: { color: '#ff4d4f', fontSize: 12 } }, `${tk('pair.failed')}：${pair.error || ''}`)
          : null,
        pairStatus === 'idle' ? h(Text, { type: 'secondary', style: { fontSize: 12 } }, tk('pair.idleHint')) : null,
      )

      const manualSection = h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 14 } },
        isEdit ? null : h('div', { style: { color: '#8c8c8c', fontSize: 12, lineHeight: 1.7 } }, tk('pair.manualNote')),
        h('div', { style: { color: '#8c8c8c', fontSize: 12, lineHeight: 1.7 } }, tk('form.step1')),
        h(Btn, { onClick: openPlatform, style: { alignSelf: 'flex-start' } }, tk('form.openPlatform')),

        field(tk('form.label'), h(antd.Input, {
          value: f.label,
          placeholder: tk('form.labelPlaceholder'),
          onChange: (e) => patchForm({ label: e.target.value }),
        })),

        field(tk('form.appId'), h(antd.Input, {
          value: f.appIdInput,
          placeholder: f.id ? f.appIdHint || '••••' : '',
          spellCheck: false,
          onChange: (e) => patchForm({ appIdInput: e.target.value }),
        })),

        field(
          tk('form.appSecret'),
          h(Password, {
            value: f.appSecretInput,
            placeholder: f.id ? '••••' : '',
            spellCheck: false,
            onChange: (e) => patchForm({ appSecretInput: e.target.value }),
          }),
          f.id ? tk('form.secretKept') : '',
        ),

        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 10 } },
          h(Switch, { checked: f.enabled !== false, onChange: (v) => patchForm({ enabled: Boolean(v) }) }),
          h(Text, { style: { fontSize: 13 } }, tk('form.enabled')),
        ),

        field(
          tk('form.persona'),
          h(TextArea, {
            value: f.persona,
            rows: 5,
            spellCheck: false,
            placeholder: tk('form.personaPlaceholder'),
            onChange: (e) => patchForm({ persona: e.target.value }),
          }),
          tk('form.personaHint'),
        ),

        field(
          tk('form.dmPolicy'),
          h(
            Radio.Group,
            { value: f.dmPolicy, onChange: (e) => patchForm({ dmPolicy: e.target.value }) },
            h(Radio.Button, { value: 'allowlist' }, tk('form.dmPolicyAllowlist')),
            h(Radio.Button, { value: 'open' }, tk('form.dmPolicyOpen')),
          ),
        ),

        field(
          tk('form.allowedUserIds'),
          h(TextArea, {
            value: f.allowedText,
            rows: 3,
            spellCheck: false,
            onChange: (e) => patchForm({ allowedText: e.target.value }),
          }),
          tk('form.allowedUserIdsHint'),
        ),

        field(
          tk('form.groupPolicy'),
          h(
            Radio.Group,
            { value: f.groupPolicy, onChange: (e) => patchForm({ groupPolicy: e.target.value }) },
            h(Radio.Button, { value: 'mention' }, tk('form.groupPolicyMention')),
            h(Radio.Button, { value: 'all' }, tk('form.groupPolicyAll')),
            h(Radio.Button, { value: 'off' }, tk('form.groupPolicyOff')),
          ),
        ),

        h(Text, { strong: true, style: { fontSize: 13, marginTop: 4 } }, tk('form.advanced')),
        h(
          'div',
          { style: { display: 'flex', gap: 12, flexWrap: 'wrap' } },
          field(tk('form.chunkChars'), h(antd.Input, {
            value: String(f.chunkChars),
            style: { width: 120 },
            onChange: (e) => patchForm({ chunkChars: e.target.value }),
          })),
          field(tk('form.chunkDelayMs'), h(antd.Input, {
            value: String(f.chunkDelayMs),
            style: { width: 120 },
            onChange: (e) => patchForm({ chunkDelayMs: e.target.value }),
          })),
          field(tk('form.maxFileMB'), h(antd.Input, {
            value: String(f.maxFileMB),
            style: { width: 120 },
            onChange: (e) => patchForm({ maxFileMB: e.target.value }),
          })),
        ),
      )

      return h(
        'div',
        { className: 'ft-skills-panel', style: shellStyle },
        h(Text, { strong: true, style: { fontSize: 16 } }, isEdit ? tk('form.titleEdit') : tk('form.titleCreate')),
        isEdit ? null : scanSection,
        isEdit
          ? null
          : h(
              Btn,
              { size: 'small', disabled: busy, style: { alignSelf: 'flex-start' }, onClick: toggleManual },
              showManual ? tk('pair.manualBack') : tk('pair.manual'),
            ),
        isEdit || showManual ? manualSection : null,

        error || backendError ? h('div', { style: { color: '#ff4d4f', fontSize: 13 } }, error || backendError) : null,
        h(
          'div',
          { style: { display: 'flex', gap: 10, marginTop: 4 } },
          isEdit || showManual
            ? h(Btn, { type: 'primary', disabled: busy, onClick: save }, busy ? tk('form.saving') : tk('form.save'))
            : null,
          h(Btn, { disabled: busy, onClick: closeForm }, tk('form.cancel')),
        ),
      )
    }

    // ── list view ──
    const rows = bots.map((bot) =>
      h(
        'div',
        {
          key: bot.id,
          style: {
            border: '1px solid var(--ft-border, #e5e7eb)',
            borderRadius: 8,
            padding: 14,
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          },
        },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
          h(Switch, { checked: bot.enabled !== false, disabled: busy, onChange: (v) => toggle(bot, v) }),
          h(Text, { strong: true, style: { fontSize: 14 } }, bot.label || bot.id),
          h('span', { style: { color: stateColor(bot.state), fontSize: 12 } }, `● ${tk('state.' + bot.state)}`),
          bot.appIdHint ? h(Text, { type: 'secondary', style: { fontSize: 12 } }, bot.appIdHint) : null,
          h('span', { style: { flex: 1 } }),
          h(Btn, { size: 'small', disabled: busy, onClick: () => openForm(bot) }, tk('row.edit')),
          h(Btn, { size: 'small', disabled: busy, onClick: () => reconnect(bot) }, tk('row.reconnect')),
          h(
            Popconfirm,
            { title: tk('row.deleteConfirm'), onConfirm: () => remove(bot), okText: 'OK', cancelText: 'Cancel' },
            h(Btn, { size: 'small', danger: true, disabled: busy }, tk('row.delete')),
          ),
        ),
        h(
          'div',
          { style: { fontSize: 12, color: '#8c8c8c', display: 'flex', gap: 16, flexWrap: 'wrap' } },
          h('span', null, `${tk('row.lastInbound')}: ${fmtTime(bot.lastInboundAt) || tk('row.never')}`),
          bot.pending > 0 ? h('span', null, `${tk('row.pending')}: ${bot.pending}`) : null,
        ),
        bot.lastError ? h('div', { style: { color: '#ff4d4f', fontSize: 12 } }, bot.lastError) : null,
        bot.denied
          ? h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 10 } },
              h('span', { style: { color: '#faad14', fontSize: 12 } }, `${tk('row.denied')} (${bot.deniedPreview || bot.denied.id})`),
              h(Btn, { size: 'small', disabled: busy, onClick: () => allowSender(bot) }, tk('row.allow')),
            )
          : null,
      ),
    )

    return h(
      'div',
      { className: 'ft-skills-panel', style: shellStyle },
      h(
        'div',
        null,
        h(Text, { strong: true, style: { fontSize: 16 } }, `${tk('panel.title')} · ${tk('list.heading')} (${bots.length})`),
        h('div', { style: { marginTop: 6, color: '#8c8c8c' } }, tk('panel.subtitle')),
      ),
      h(
        'div',
        {
          style: {
            border: '1px solid var(--ft-border, #e5e7eb)',
            borderRadius: 8,
            padding: 14,
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          },
        },
        h(Text, { strong: true, style: { fontSize: 13 } }, tk('global.title')),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
          h(Switch, {
            checked: globals.enabled !== false,
            onChange: (v) => patchGlobals({ enabled: v === true }),
          }),
          h(Text, { style: { fontSize: 13 } }, tk('global.enabled')),
          h('span', { style: { flex: 1 } }),
          h(Text, { type: 'secondary', style: { fontSize: 12 } }, tk('global.progress')),
          h(antd.Select, {
            size: 'small',
            style: { width: 200 },
            value: globals.replyProgress,
            options: PROGRESS_CHOICES.map((c) => ({ value: c, label: tk(`global.progress.${c}`) })),
            onChange: (v) => patchGlobals({ replyProgress: String(v) }),
          }),
        ),
        h(Text, { type: 'secondary', style: { fontSize: 12 } }, tk('global.enabledHint')),
        h(Text, { type: 'secondary', style: { fontSize: 12 } }, tk('global.progressHint')),
      ),
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 10 } },
        h(Btn, { type: 'primary', disabled: busy || bots.length >= 5, onClick: () => openForm(null) }, tk('list.add')),
        h(Text, { type: 'secondary', style: { fontSize: 12 } }, tk('list.count')),
      ),
      bots.length === 0 ? h('div', { style: { color: '#8c8c8c', fontSize: 13, lineHeight: 1.8 } }, tk('list.empty')) : null,
      notice ? h('div', { style: { color: '#52c41a', fontSize: 13 } }, notice) : null,
      ...rows,
      error || backendError ? h('div', { style: { color: '#ff4d4f', fontSize: 13 } }, error || backendError) : null,
      h('div', { style: { color: '#8c8c8c', fontSize: 12, lineHeight: 1.8 } }, tk('panel.note')),
    )
  }

  // ── seat: plugin.config ──────────────────────────────────────────────────
  const QqConfigHint = () => {
    const open = () => {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('fatiao:open-plugin-page', { detail: { pluginId: 'qq-channel' } }))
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
  const QqNavItem = (props) => {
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
        window.dispatchEvent(new CustomEvent('fatiao:open-plugin-page', { detail: { pluginId: 'qq-channel' } }))
      }
      if (typeof switcherRef.current === 'function') switcherRef.current('plugin')
    }
    // Only highlight when THIS pack's page is on screen: several packs register a
    // page, and `mainView === 'plugin'` alone would light up all of them.
    const active = mainView === 'plugin' && (!props || props.pluginPageId === undefined || props.pluginPageId === 'qq-channel')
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
          // Penguin-ish mark: a rounded body + two eyes + belly.
          h('path', {
            d: 'M12 2.6c-3 0-5.2 2.3-5.2 5.3 0 1.3-.3 2.1-1 3-1 1.2-1.6 2.6-1.6 4.2 0 2.2 1.5 3.6 3.3 4.4 2.4 1 6.5 1 9 0 1.8-.8 3.3-2.2 3.3-4.4 0-1.6-.6-3-1.6-4.2-.7-.9-1-1.7-1-3 0-3-2.2-5.3-5.2-5.3Zm-2 5.2a1 1 0 1 1 0 2 1 1 0 0 1 0-2Zm4 0a1 1 0 1 1 0 2 1 1 0 0 1 0-2Z',
          }),
        ),
      ),
      collapsed ? null : h('span', { className: 'ft-nav-label' }, tk('nav.title')),
    )
  }

  // ── registration ─────────────────────────────────────────────────────────
  const disposers = []
  const register = (opts, component) => {
    try {
      const d = slots.register(opts, component)
      if (typeof d === 'function') disposers.push(d)
    } catch (err) {
      if (typeof console !== 'undefined' && console.error) console.error('[qq] register', err)
    }
  }

  register({ name: 'plugin.config', id: 'qq-channel', order: 10, registrant: 'qq-channel', priority: 50 }, QqConfigHint)
  register({ name: 'shell.main.plugin', id: 'qq-channel', order: 10, registrant: 'qq-channel', priority: 50 }, QqPage)
  if (chromeGate('shell.nav.item')) {
    register({ name: 'shell.nav.item', id: 'qq-channel', order: 10, registrant: 'qq-channel', priority: 50 }, QqNavItem)
  }

  return () => {
    for (const d of disposers.splice(0)) {
      try {
        d()
      } catch (err) {
        if (typeof console !== 'undefined' && console.error) console.error('[qq] dispose', err)
      }
    }
  }
}
