// phone/ui/client.js — the virtual-number pack's renderer half.
//
// No import / require / JSX: the host evaluates this string with React + antd as
// closure symbols and `ctx = { slots, t, chrome, config, assets, fatiao, settings,
// host, net }`. The backend is reached over the single PORT A channel
// (`ctx.host.call(method, args)`) — the pack's backend.js registers the services
// phoneStatus / phoneTest / phoneParseCredentials / phoneSaveCredentials /
// phoneNumbers / phoneSyncNumbers / phoneRecords / phoneRecording / phoneMarkRead.
//
// Seats (two):
//   plugin.config      id === 'phone'  → a one-line pointer card: status + a button
//                                       that opens this pack's own page.
//   shell.main.plugin  id === 'phone'  → the full page (connect / numbers / records).
//
// Copy policy: Chinese for zh locales, short English for everything else. There is
// no i18n brick / locales.json in this pack, so the strings below are inline (never
// a raw `plugin.phone.*` key). antd icons are NOT injected — the one glyph is an
// inline SVG.
return (ctx) => {
  const h = React.createElement
  const { slots, host } = ctx

  // antd members are read defensively: the author-time dry-run proxies antd to
  // `null`-answering functions, so `antd.Input.TextArea` must not be assumed.
  const Text = (antd.Typography && antd.Typography.Text) || 'span'
  const Title = (antd.Typography && antd.Typography.Title) || 'h5'
  const Paragraph = (antd.Typography && antd.Typography.Paragraph) || 'p'
  const Space = antd.Space || 'div'
  const Button = antd.Button || 'button'
  const Input = antd.Input || 'input'
  const TextArea = (antd.Input && antd.Input.TextArea) || 'textarea'
  const Select = antd.Select || 'select'
  const Tag = antd.Tag || 'span'
  const Alert = antd.Alert || 'div'
  const Card = antd.Card || 'div'

  // ── i18n (inline) ─────────────────────────────────────────────────────────

  const STR = {
    zh: {
      title: '虚拟号',
      subtitle: '用你自己的 Twilio 号码收发短信、打电话。',
      connected: '已连接',
      notConnected: '还没填 Twilio 凭证',
      numbersUnit: '个号码',
      mockMode: 'mock 模式',
      openPage: '打开虚拟号',
      pasteHint:
        '把 Twilio 的 Account SID 和 Auth Token 一起粘进下面的框（整段复制、分两行、或用 : 分隔都能认出来），点「连接」会自动识别、保存并测试。',
      pastePlaceholder: 'ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\n你的 Auth Token',
      connect: '连接',
      needPaste: '先在下面粘贴 Account SID 和 Auth Token。',
      connectOk: '已连接，凭证已保存。',
      account: '账号',
      balance: '余额',
      retest: '重新测试',
      numbersTitle: '号码池',
      sync: '从 Twilio 拉取号码',
      emptyPool: '号码池是空的：先点「从 Twilio 拉取号码」看看账号里有哪些号，再把想要的加进来。',
      defaultTag: '默认',
      enabledTag: '启用',
      disabledTag: '停用',
      smsCap: '短信',
      callCap: '语音',
      setDefault: '设为默认',
      enable: '启用',
      disable: '停用',
      remove: '移除',
      editBridge: '我的手机',
      bridgePlaceholder: '回铃转接先拨的号码，例如 +8613xxxxxxxxx',
      save: '保存',
      cancel: '取消',
      candidatesTitle: 'Twilio 账号里还没加进号码池的号码',
      addToPool: '加进号码池',
      noCandidates: 'Twilio 账号里的号码都已经在号码池里了。',
      recordsTitle: '记录',
      tabSms: '短信',
      tabCall: '通话',
      allNumbers: '全部号码',
      numberFilter: '号码',
      refresh: '刷新',
      noRecords: '还没有记录。',
      unread: '未读',
      received: '收',
      sent: '发',
      duration: '时长',
      price: '费用',
      play: '播放',
      playing: '已交给系统播放器打开。',
      loading: '加载中…',
      diag: '检查间隔',
      diagOff: '只发不收',
      diagLast: '上次检查',
      diagNever: '还没检查过',
      diagError: '最近错误',
      settingsHint: '改检查间隔、播报音色、通话录音等开关在「设置 → 插件 → 虚拟号」里。',
    },
    en: {
      title: 'Virtual Number',
      subtitle: 'Send SMS and place calls from your own Twilio numbers.',
      connected: 'Connected',
      notConnected: 'No Twilio credentials yet',
      numbersUnit: 'numbers',
      mockMode: 'mock mode',
      openPage: 'Open',
      pasteHint:
        'Paste the Twilio Account SID and Auth Token together below (whole block, two lines, or separated by :). Connect recognises, saves and tests them.',
      pastePlaceholder: 'ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\nAuth Token',
      connect: 'Connect',
      needPaste: 'Paste the Account SID and Auth Token below first.',
      connectOk: 'Connected. Credentials saved.',
      account: 'Account',
      balance: 'Balance',
      retest: 'Test again',
      numbersTitle: 'Number pool',
      sync: 'Fetch numbers from Twilio',
      emptyPool: 'The pool is empty: fetch the numbers on your Twilio account first, then add the ones you want.',
      defaultTag: 'Default',
      enabledTag: 'On',
      disabledTag: 'Off',
      smsCap: 'SMS',
      callCap: 'Voice',
      setDefault: 'Set default',
      enable: 'Enable',
      disable: 'Disable',
      remove: 'Remove',
      editBridge: 'My phone',
      bridgePlaceholder: 'Number dialed first for click-to-connect, e.g. +8613xxxxxxxxx',
      save: 'Save',
      cancel: 'Cancel',
      candidatesTitle: 'Numbers on the Twilio account that are not in the pool',
      addToPool: 'Add to pool',
      noCandidates: 'Every number on the Twilio account is already in the pool.',
      recordsTitle: 'Records',
      tabSms: 'SMS',
      tabCall: 'Calls',
      allNumbers: 'All numbers',
      numberFilter: 'Number',
      refresh: 'Refresh',
      noRecords: 'No records yet.',
      unread: 'Unread',
      received: 'In',
      sent: 'Out',
      duration: 'Duration',
      price: 'Price',
      play: 'Play',
      playing: 'Opened in your system player.',
      loading: 'Loading…',
      diag: 'Check interval',
      diagOff: 'send only',
      diagLast: 'Last check',
      diagNever: 'never',
      diagError: 'Last error',
      settingsHint: 'Interval, announcement voice and call recording live in Settings → Plugins → Virtual Number.',
    },
  }

  // `ctx.locale` is what the task contract hands us; the documented field is
  // `ctx.settings.locale`. Accept either, and only 'zh*' counts as Chinese.
  const isZh = () => /^zh/i.test(String((ctx.settings && ctx.settings.locale) || ctx.locale || ''))
  const tx = (key, vars) => {
    const table = isZh() ? STR.zh : STR.en
    let s = table[key] != null ? table[key] : STR.zh[key] != null ? STR.zh[key] : key
    if (vars) {
      for (const k in vars) {
        if (Object.prototype.hasOwnProperty.call(vars, k)) s = s.split('{' + k + '}').join(String(vars[k]))
      }
    }
    return s
  }

  // ── PORT A plumbing ───────────────────────────────────────────────────────

  // plugins:call resolves the raw value; the author-time dry-run stub resolves a
  // {ok, value} envelope, and a backend `fail()` is {ok:false, message}. Normalise
  // all three to either the value or `{error: message}`.
  const unwrap = (res) => {
    if (res && typeof res === 'object' && res.ok === true && 'value' in res) return res.value
    return res
  }

  const call = async (method, args) => {
    try {
      const res = unwrap(await host.call(method, args))
      if (res && typeof res === 'object' && res.ok === false) {
        return { error: String(res.message || (isZh() ? '操作失败' : 'Failed')) }
      }
      return res
    } catch (err) {
      const msg = err && err.message ? String(err.message) : String(err)
      return { error: msg || (isZh() ? '操作失败' : 'Failed') }
    }
  }

  const isErr = (res) => !!(res && typeof res === 'object' && !Array.isArray(res) && res.error)

  const fmtTime = (value) => {
    const ms = typeof value === 'number' ? value : Date.parse(value)
    if (!ms || Number.isNaN(ms)) return ''
    try {
      return new Date(ms).toLocaleString()
    } catch (err) {
      return ''
    }
  }

  const PhoneIcon = () =>
    h(
      'svg',
      { viewBox: '0 0 24 24', width: 15, height: 15, fill: 'currentColor', 'aria-hidden': 'true' },
      h('path', {
        d: 'M6.6 10.8c1.2 2.4 3.2 4.4 5.6 5.6l1.9-1.9c.3-.3.7-.4 1-.2 1.1.4 2.3.6 3.5.6.6 0 1 .4 1 1V19c0 .6-.4 1-1 1C10.5 20 4 13.5 4 5.4c0-.6.4-1 1-1h3.1c.6 0 1 .4 1 1 0 1.2.2 2.4.6 3.5.1.4 0 .8-.2 1l-1.9 1.9Z',
      }),
    )

  // ── seat: plugin.config — the pointer card ────────────────────────────────

  function PhoneConfigCard() {
    const [status, setStatus] = React.useState(null)

    React.useEffect(() => {
      let alive = true
      const load = async () => {
        const res = await call('phoneStatus')
        if (alive && !isErr(res)) setStatus(res || null)
      }
      load()
      const timer = setInterval(() => {
        if (alive) load()
      }, 10000)
      return () => {
        alive = false
        clearInterval(timer)
      }
    }, [])

    const open = () => {
      try {
        window.dispatchEvent(new CustomEvent('fatiao:open-plugin-page', { detail: { pluginId: 'phone' } }))
      } catch (err) {
        /* the page is also reachable from the left nav — never throw here */
      }
    }

    const configured = !!(status && status.configured)
    const count = status && typeof status.numberCount === 'number' ? status.numberCount : 0
    const line = !status
      ? tx('loading')
      : configured
        ? tx('connected') + ' · ' + count + ' ' + tx('numbersUnit')
        : tx('notConnected')

    return h(
      Card,
      { size: 'small' },
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
        h('span', { style: { display: 'inline-flex', alignItems: 'center', color: 'var(--ft-accent)' } }, h(PhoneIcon, null)),
        h(Text, { strong: true }, tx('title')),
        h(Tag, { color: configured ? 'green' : 'default' }, line),
        status && status.mock ? h(Tag, { color: 'gold' }, tx('mockMode')) : null,
        h(Button, { size: 'small', type: 'primary', onClick: open }, tx('openPage')),
      ),
    )
  }

  // ── seat: shell.main.plugin — the full page ───────────────────────────────

  function PhonePage() {
    const [status, setStatus] = React.useState(null)
    const [test, setTest] = React.useState(null)
    const [paste, setPaste] = React.useState('')
    const [busy, setBusy] = React.useState('')
    const [note, setNote] = React.useState(null)
    const [candidates, setCandidates] = React.useState(null)
    const [tab, setTab] = React.useState('sms')
    const [filterId, setFilterId] = React.useState('')
    const [records, setRecords] = React.useState(null)
    const [editId, setEditId] = React.useState('')
    const [bridgeDraft, setBridgeDraft] = React.useState('')

    const refreshStatus = React.useCallback(async () => {
      const res = await call('phoneStatus')
      if (!isErr(res)) setStatus(res || null)
      return res
    }, [])

    // The status poll: every 10s, cleared on unmount.
    React.useEffect(() => {
      let alive = true
      const tick = async () => {
        const res = await call('phoneStatus')
        if (alive && !isErr(res)) setStatus(res || null)
      }
      tick()
      const timer = setInterval(() => {
        if (alive) tick()
      }, 10000)
      return () => {
        alive = false
        clearInterval(timer)
      }
    }, [])

    // Account name / balance / trial note come from phoneTest, once on mount.
    React.useEffect(() => {
      let alive = true
      call('phoneTest').then((res) => {
        if (alive && !isErr(res)) setTest(res || null)
      })
      return () => {
        alive = false
      }
    }, [])

    // ── connect (paste once, recognise, save, test) ─────────────────────────

    const connect = async () => {
      const text = String(paste || '').trim()
      if (!text) {
        setNote({ type: 'warning', text: tx('needPaste') })
        return
      }
      setBusy('connect')
      setNote(null)
      const parsed = await call('phoneParseCredentials', { text })
      if (isErr(parsed)) {
        // Show the backend's message verbatim — never invent a failure reason.
        setBusy('')
        setNote({ type: 'error', text: parsed.error })
        return
      }
      const sid = parsed && parsed.accountSid
      const token = parsed && parsed.authToken
      if (!sid || !token) {
        setBusy('')
        setNote({ type: 'error', text: parsed && parsed.message ? String(parsed.message) : tx('needPaste') })
        return
      }
      const saved = await call('phoneSaveCredentials', { 'account-sid': sid, 'auth-token': token })
      setBusy('')
      if (isErr(saved)) {
        setNote({ type: 'error', text: saved.error })
        await refreshStatus()
        return
      }
      setTest(saved || null)
      setPaste('')
      setNote({ type: 'success', text: tx('connectOk') })
      await refreshStatus()
    }

    const retest = async () => {
      setBusy('test')
      setNote(null)
      const res = await call('phoneTest')
      setBusy('')
      if (isErr(res)) {
        setNote({ type: 'error', text: res.error })
        return
      }
      setTest(res || null)
    }

    // ── number pool ─────────────────────────────────────────────────────────

    const sync = async () => {
      setBusy('sync')
      setNote(null)
      const res = await call('phoneSyncNumbers')
      setBusy('')
      if (isErr(res)) {
        setNote({ type: 'error', text: res.error })
        return
      }
      const rows = res && Array.isArray(res.candidates) ? res.candidates : []
      setCandidates(rows)
      if (!rows.length) setNote({ type: 'info', text: tx('noCandidates') })
      await refreshStatus()
    }

    const addCandidate = async (cand) => {
      const phone = cand && cand.phone
      if (!phone) return
      setBusy('number')
      setNote(null)
      const res = await call('phoneNumbers', { action: 'add', number: phone, label: cand.label })
      setBusy('')
      if (isErr(res)) {
        setNote({ type: 'error', text: res.error })
        return
      }
      setCandidates((cur) => (Array.isArray(cur) ? cur.filter((x) => x && x.phone !== phone) : cur))
      await refreshStatus()
    }

    const numberOp = async (action, row, extra) => {
      setBusy('number')
      setNote(null)
      const args = { action: action, 'number-id': row.id }
      if (extra) {
        for (const k in extra) {
          if (Object.prototype.hasOwnProperty.call(extra, k)) args[k] = extra[k]
        }
      }
      const res = await call('phoneNumbers', args)
      setBusy('')
      if (isErr(res)) {
        setNote({ type: 'error', text: res.error })
        return
      }
      setEditId('')
      await refreshStatus()
    }

    const startEdit = (row) => {
      setEditId(row.id)
      setBridgeDraft(row.bridgeTo || '')
    }

    const saveBridge = (row) => numberOp('update', row, { 'bridge-to': String(bridgeDraft || '').trim() })

    // ── records ─────────────────────────────────────────────────────────────

    const loadRecords = React.useCallback(async () => {
      const res = await call('phoneRecords', { kind: tab, limit: 50, 'number-id': filterId || undefined })
      if (isErr(res)) {
        setRecords({ error: res.error })
        return
      }
      const rows = res && Array.isArray(res.records) ? res.records : []
      if (tab === 'sms') {
        const unreadIds = rows.filter((r) => r && r.direction === 'in' && !r.read).map((r) => r.id)
        if (unreadIds.length) {
          const marked = await call('phoneMarkRead', { ids: unreadIds })
          if (!isErr(marked)) {
            setRecords({ rows: rows.map((r) => (unreadIds.indexOf(r.id) >= 0 ? Object.assign({}, r, { read: true }) : r)) })
            refreshStatus()
            return
          }
        }
      }
      setRecords({ rows: rows })
    }, [tab, filterId, refreshStatus])

    // Opening the records area (and every tab / number change) reloads it; the sms
    // pass marks the unread inbound rows read on the way through.
    React.useEffect(() => {
      loadRecords()
    }, [loadRecords])

    const playRecording = async (rec) => {
      setBusy('rec:' + rec.id)
      setNote(null)
      const res = await call('phoneRecording', { sid: rec.recordingSid, action: 'open' })
      setBusy('')
      if (isErr(res)) {
        setNote({ type: 'error', text: res.error })
        return
      }
      setNote({ type: 'info', text: tx('playing') })
    }

    // ── render ──────────────────────────────────────────────────────────────

    const numbers = status && Array.isArray(status.numbers) ? status.numbers : []
    const polling = (status && status.polling) || {}
    const cfg = (status && status.config) || {}
    const unread = (status && status.records && status.records.unreadInbound) || 0
    const children = []

    children.push(h(Title, { key: 'title', level: 5, style: { marginTop: 0, marginBottom: 4 } }, tx('title')))
    children.push(h(Paragraph, { key: 'sub', type: 'secondary', style: { marginBottom: 12 } }, tx('subtitle')))

    if (note && note.text) {
      children.push(h(Alert, { key: 'note', type: note.type || 'info', showIcon: true, message: note.text, style: { marginBottom: 12 } }))
    }

    // 1) connection status
    if (!status) {
      children.push(h(Paragraph, { key: 'loading', type: 'secondary' }, tx('loading')))
    } else if (!status.configured) {
      children.push(
        h(
          Card,
          { key: 'connect', size: 'small', style: { marginBottom: 12 } },
          h(Paragraph, { style: { marginTop: 0 } }, tx('pasteHint')),
          h(TextArea, {
            value: paste,
            rows: 4,
            disabled: busy === 'connect',
            placeholder: tx('pastePlaceholder'),
            onChange: (e) => setPaste(e && e.target ? e.target.value : ''),
            style: { marginBottom: 8 },
          }),
          h(
            Space,
            { size: 8, wrap: true },
            h(Button, { type: 'primary', loading: busy === 'connect', disabled: !!busy, onClick: connect }, tx('connect')),
            h(Button, { disabled: !!busy, onClick: refreshStatus }, tx('refresh')),
          ),
        ),
      )
    } else {
      children.push(
        h(
          Card,
          { key: 'connected', size: 'small', style: { marginBottom: 12 } },
          h(
            Space,
            { size: 8, wrap: true },
            h(Text, { strong: true }, tx('account') + '：' + (test && test.accountName ? test.accountName : status.account || '—')),
            test && test.accountType ? h(Text, { type: 'secondary' }, test.accountType) : null,
            test && test.balance ? h(Text, { type: 'secondary' }, tx('balance') + ' ' + test.balance) : null,
            h(Button, { size: 'small', loading: busy === 'test', disabled: !!busy, onClick: retest }, tx('retest')),
          ),
        ),
      )
      // The trial-account note is upstream text: show it as-is.
      if (test && test.note) {
        children.push(h(Alert, { key: 'trial', type: 'warning', showIcon: true, message: String(test.note), style: { marginBottom: 12 } }))
      }
    }

    // 2) number pool
    {
      const rows = []
      rows.push(
        h(
          Space,
          { key: 'pool-head', size: 8, wrap: true, style: { marginBottom: 8 } },
          h(Text, { strong: true }, tx('numbersTitle')),
          h(Text, { type: 'secondary' }, numbers.length + ' ' + tx('numbersUnit')),
          h(Button, { size: 'small', loading: busy === 'sync', disabled: !!busy, onClick: sync }, tx('sync')),
          h(Button, { size: 'small', disabled: !!busy, onClick: refreshStatus }, tx('refresh')),
        ),
      )

      if (candidates && candidates.length) {
        const candRows = []
        candRows.push(h(Text, { key: 'cand-title', strong: true }, tx('candidatesTitle')))
        for (let i = 0; i < candidates.length; i++) {
          const cand = candidates[i] || {}
          candRows.push(
            h(
              'div',
              { key: 'cand-' + (cand.phone || i), style: { padding: '6px 0' } },
              h(
                Space,
                { size: 8, wrap: true },
                h(Text, null, cand.phone || ''),
                cand.label ? h(Text, { type: 'secondary' }, cand.label) : null,
                cand.canSms ? h(Tag, { color: 'cyan' }, tx('smsCap')) : null,
                cand.canCall ? h(Tag, { color: 'purple' }, tx('callCap')) : null,
                h(
                  Button,
                  { size: 'small', type: 'primary', disabled: !cand.phone || !!busy, onClick: () => addCandidate(cand) },
                  tx('addToPool'),
                ),
              ),
            ),
          )
        }
        rows.push(h(Card, { key: 'candidates', size: 'small', style: { marginBottom: 8 } }, candRows))
      }

      if (!numbers.length) {
        rows.push(h(Paragraph, { key: 'empty', type: 'secondary' }, tx('emptyPool')))
      } else {
        for (let i = 0; i < numbers.length; i++) {
          const row = numbers[i] || {}
          const editOpen = editId === row.id
          rows.push(
            h(
              'div',
              {
                key: 'num-' + (row.id || i),
                style: { padding: '8px 0', borderTop: '1px solid var(--ft-border, rgba(128,128,128,0.2))' },
              },
              h(
                Space,
                { size: 8, wrap: true, style: { marginBottom: 4 } },
                h(Text, { strong: true }, row.phone || ''),
                row.label ? h(Text, { type: 'secondary' }, row.label) : null,
                row.isDefault ? h(Tag, { color: 'blue' }, tx('defaultTag')) : null,
                h(Tag, { color: row.enabled ? 'green' : 'default' }, row.enabled ? tx('enabledTag') : tx('disabledTag')),
                h(Tag, { color: row.canSms ? 'cyan' : 'default' }, tx('smsCap')),
                h(Tag, { color: row.canCall ? 'purple' : 'default' }, tx('callCap')),
                row.bridgeTo ? h(Text, { type: 'secondary' }, tx('editBridge') + ' ' + row.bridgeTo) : null,
              ),
              h(
                Space,
                { size: 8, wrap: true },
                h(
                  Button,
                  { size: 'small', disabled: !!busy || !!row.isDefault, onClick: () => numberOp('set-default', row) },
                  tx('setDefault'),
                ),
                h(
                  Button,
                  { size: 'small', disabled: !!busy, onClick: () => numberOp('update', row, { enabled: !row.enabled }) },
                  row.enabled ? tx('disable') : tx('enable'),
                ),
                h(Button, { size: 'small', disabled: !!busy, onClick: () => startEdit(row) }, tx('editBridge')),
                h(Button, { size: 'small', danger: true, disabled: !!busy, onClick: () => numberOp('remove', row) }, tx('remove')),
              ),
              editOpen
                ? h(
                    Space,
                    { size: 8, wrap: true, style: { marginTop: 8 } },
                    h(Input, {
                      value: bridgeDraft,
                      style: { width: 220 },
                      placeholder: tx('bridgePlaceholder'),
                      onChange: (e) => setBridgeDraft(e && e.target ? e.target.value : ''),
                    }),
                    h(Button, { size: 'small', type: 'primary', disabled: !!busy, onClick: () => saveBridge(row) }, tx('save')),
                    h(Button, { size: 'small', disabled: !!busy, onClick: () => setEditId('') }, tx('cancel')),
                  )
                : null,
            ),
          )
        }
      }
      children.push(h(Card, { key: 'pool', size: 'small', style: { marginBottom: 12 } }, rows))
    }

    // 3) records
    {
      const numberOptions = [{ value: '', label: tx('allNumbers') }]
      for (let i = 0; i < numbers.length; i++) {
        const n = numbers[i] || {}
        numberOptions.push({ value: n.id, label: (n.phone || '') + (n.label ? ' · ' + n.label : '') })
      }
      const recRows = []
      recRows.push(
        h(
          Space,
          { key: 'rec-head', size: 8, wrap: true, style: { marginBottom: 8 } },
          h(Text, { strong: true }, tx('recordsTitle')),
          h(Button, { size: 'small', type: tab === 'sms' ? 'primary' : 'default', onClick: () => setTab('sms') }, tx('tabSms')),
          h(
            Button,
            { size: 'small', type: tab === 'call' ? 'primary' : 'default', onClick: () => setTab('call') },
            tx('tabCall'),
          ),
          h(Text, { type: 'secondary' }, tx('numberFilter')),
          h(Select, {
            value: filterId,
            options: numberOptions,
            style: { minWidth: 160 },
            onChange: (v) => setFilterId(v == null ? '' : String(v)),
          }),
          h(Button, { size: 'small', disabled: !!busy, onClick: loadRecords }, tx('refresh')),
        ),
      )
      if (tab === 'sms' && unread) {
        recRows.push(h(Tag, { key: 'unread-count', color: 'red', style: { marginBottom: 6 } }, tx('unread') + ' ' + unread))
      }

      const recState = records
      if (!recState) {
        recRows.push(h(Paragraph, { key: 'rec-loading', type: 'secondary' }, tx('loading')))
      } else if (recState.error) {
        recRows.push(h(Alert, { key: 'rec-error', type: 'error', showIcon: true, message: String(recState.error) }))
      } else if (!(recState.rows || []).length) {
        recRows.push(h(Paragraph, { key: 'rec-empty', type: 'secondary' }, tx('noRecords')))
      } else {
        const list = recState.rows
        for (let i = 0; i < list.length; i++) {
          const rec = list[i] || {}
          const line = []
          line.push(h(Text, { key: 'when', type: 'secondary', style: { fontSize: 12 } }, fmtTime(rec.when || rec.createdAt)))
          line.push(h(Tag, { key: 'dir', color: rec.direction === 'in' ? 'green' : 'blue' }, rec.direction === 'in' ? tx('received') : tx('sent')))
          if (tab === 'sms' && rec.direction === 'in' && !rec.read) line.push(h(Tag, { key: 'unread', color: 'red' }, tx('unread')))
          if (rec.ourNumber) line.push(h(Text, { key: 'our' }, rec.ourNumber))
          if (rec.peer) line.push(h(Text, { key: 'peer', type: 'secondary' }, '→ ' + rec.peer))
          if (rec.status) line.push(h(Tag, { key: 'status', color: 'default' }, String(rec.status)))
          if (tab === 'call' && typeof rec.durationSeconds === 'number') {
            line.push(h(Text, { key: 'dur', type: 'secondary' }, tx('duration') + ' ' + rec.durationSeconds + 's'))
          }
          if (rec.price != null && rec.price !== '') {
            line.push(h(Text, { key: 'price', type: 'secondary' }, tx('price') + ' ' + rec.price))
          }

          const rowChildren = [h(Space, { key: 'line', size: 8, wrap: true }, line)]
          if (rec.errorMessage) {
            rowChildren.push(
              h('div', { key: 'err', style: { color: '#ff4d4f', fontSize: 12, marginTop: 2 } }, String(rec.errorMessage)),
            )
          }
          if (tab === 'sms' && rec.text) {
            rowChildren.push(
              h(
                'div',
                { key: 'text', style: { fontSize: 13, marginTop: 2, whiteSpace: 'pre-wrap', wordBreak: 'break-word' } },
                String(rec.text),
              ),
            )
          }
          if (tab === 'call' && rec.recordingSid && rec.recordingExists) {
            rowChildren.push(
              h(
                Button,
                { key: 'play', size: 'small', style: { marginTop: 4 }, loading: busy === 'rec:' + rec.id, onClick: () => playRecording(rec) },
                tx('play'),
              ),
            )
          }
          recRows.push(
            h(
              'div',
              { key: 'rec-' + (rec.id || i), style: { padding: '8px 0', borderTop: '1px solid var(--ft-border, rgba(128,128,128,0.2))' } },
              rowChildren,
            ),
          )
        }
      }
      children.push(h(Card, { key: 'records', size: 'small', style: { marginBottom: 12 } }, recRows))
    }

    // 4) diagnostics — one line plus where the knobs live
    {
      const pollSeconds = typeof cfg.pollSeconds === 'number' ? cfg.pollSeconds : null
      const intervalText = pollSeconds === null ? '—' : pollSeconds > 0 ? pollSeconds + 's' : tx('diagOff')
      const lastText = polling.lastAt ? fmtTime(polling.lastAt) || '—' : tx('diagNever')
      let diag = tx('diag') + '：' + intervalText + ' · ' + tx('diagLast') + '：' + lastText
      if (polling.lastError) diag += ' · ' + tx('diagError') + '：' + String(polling.lastError)
      children.push(h(Paragraph, { key: 'diag', type: 'secondary', style: { marginBottom: 4 } }, diag))
      children.push(h(Paragraph, { key: 'diag-hint', type: 'secondary', style: { marginBottom: 0 } }, tx('settingsHint')))
    }

    return h('div', { style: { padding: '4px 2px' } }, children)
  }

  // ── registration ──────────────────────────────────────────────────────────

  const disposers = [
    slots.register({ name: 'plugin.config', id: 'phone', order: 30, registrant: 'phone' }, PhoneConfigCard),
    slots.register({ name: 'shell.main.plugin', id: 'phone', order: 30, registrant: 'phone' }, PhonePage),
  ]

  return () => {
    for (const d of disposers) {
      if (typeof d === 'function') d()
    }
  }
}
