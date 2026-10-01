// phone/ui/client.js — the phone-number pack's renderer half.
//
// No import / require / JSX: the host evaluates this string with React + antd as
// closure symbols and `ctx = { slots, t, chrome, config, assets, fatiao, settings,
// host, net }`. The backend is reached over the single PORT A channel
// (`ctx.host.call(method, args)`) — the pack's backend.js registers the services
// phoneStatus / phoneTest / phoneSaveCredentials /
// phoneNumbers / phoneSyncNumbers / phoneRecords / phoneRecording / phoneMarkRead.
//
// Seats (two):
//   plugin.config      id === 'agent-phone'  → a one-line pointer card: status + a button
//                                       that opens this pack's own page.
//   shell.main.plugin  id === 'agent-phone'  → the full page (connect / numbers / records).
//
// Copy policy: every string follows the app locale through the host's i18n overlay
// (this pack ships locales.json + the "i18n" brick, so the host registers the
// `plugin.agent-phone.*` keys). The English table below is only a fallback for the moment
// before the overlay loads, so a raw key is never rendered. antd icons are NOT
// injected — the one glyph is an inline SVG.
return (ctx) => {
  const h = React.createElement
  const { slots, host } = ctx

  // antd members are read defensively: the author-time dry-run proxies antd to
  // `null`-answering functions, so `antd.Input.Password` must not be assumed.
  const Text = (antd.Typography && antd.Typography.Text) || 'span'
  const Title = (antd.Typography && antd.Typography.Title) || 'h5'
  const Paragraph = (antd.Typography && antd.Typography.Paragraph) || 'p'
  const Space = antd.Space || 'div'
  const Button = antd.Button || 'button'
  const Input = antd.Input || 'input'
  // `Input.Password` is the masked box for the Auth Token. The author-time dry-run proxies
  // antd to null-answering members, so fall back to the plain input there and to a real
  // password field at runtime.
  const Secret = (antd.Input && antd.Input.Password) || Input
  const Select = antd.Select || 'select'
  const Switch = antd.Switch || 'input'
  const InputNumber = antd.InputNumber || Input
  const Tag = antd.Tag || 'span'
  const Alert = antd.Alert || 'div'
  const Card = antd.Card || 'div'
  const Tooltip = antd.Tooltip || 'span'

  // ── i18n ──────────────────────────────────────────────────────────────────
  //
  // Locale-aware text lives in the pack's locales.json under BARE keys; the host
  // registers them as `plugin.agent-phone.<key>` and resolves them for the app locale. The
  // inline English map is a fallback for the window before the overlay loads (or if a
  // key is missing), so the UI never renders a raw key. Placeholders are substituted
  // here (ctx.t replaces only the first occurrence of a repeated one).

  const FALLBACK_EN = {
    "nav.title": "Phone Number",
    "nav.subtitle": "Send SMS and place calls from your own Twilio numbers.",
    "card.connected": "Connected",
    "card.notConnected": "No Twilio credentials yet",
    "card.mock": "mock mode",
    "card.open": "Open",
    "reason.short.30034": "US A2P 10DLC not registered",
    "reason.short.other": "Delivery failed ({code})",
    "records.details": "Details",
    "records.collapse": "Hide",
    "notice.trialShort": "Trial account: verified numbers only, SMS carries a trial prefix",
    "numbers.noSms": "No SMS",
    "numbers.noCall": "No calls",
    "numbers.more": "More",
    "creds.hint": "Copy the two values from the Twilio Console home page into the two boxes below. Connect saves them and verifies the account immediately.",
    "creds.sidLabel": "Account SID",
    "creds.sidPlaceholder": "AC + 32 hex, e.g. ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    "creds.tokenLabel": "Auth Token",
    "creds.tokenPlaceholder": "32 hex (click \"show\" in the console first)",
    "creds.tokenStoredPlaceholder": "Saved — leave empty to keep it",
    "creds.connect": "Connect",
    "creds.needPaste": "Fill in the Account SID and the Auth Token first.",
    "creds.connectOk": "Connected. Credentials saved.",
    "creds.accountLine": "Account: {name}",
    "creds.balance": "Balance",
    "creds.retest": "Test again",
    "creds.refresh": "Refresh",
    "numbers.unit": "numbers",
    "numbers.title": "Number pool",
    "numbers.sync": "Fetch numbers from Twilio",
    "numbers.empty": "The pool is empty: fetch the numbers on your Twilio account first, then add the ones you want.",
    "numbers.defaultTag": "Default",
    "numbers.enabledTag": "On",
    "numbers.disabledTag": "Off",
    "numbers.smsCap": "SMS",
    "numbers.callCap": "Voice",
    "numbers.setDefault": "Set default",
    "numbers.enable": "Enable",
    "numbers.disable": "Disable",
    "numbers.remove": "Remove",
    "numbers.bridgeLabel": "My phone",
    "numbers.bridgePlaceholder": "Number dialed first for click-to-connect, e.g. +8613xxxxxxxxx",
    "numbers.save": "Save",
    "numbers.cancel": "Cancel",
    "numbers.candidatesTitle": "Numbers on the Twilio account that are not in the pool",
    "numbers.addToPool": "Add to pool",
    "numbers.noCandidates": "Every number on the Twilio account is already in the pool.",
    "records.title": "Records",
    "records.tabSms": "SMS",
    "records.tabCall": "Calls",
    "records.allNumbers": "All numbers",
    "records.numberFilter": "Number",
    "records.refresh": "Refresh",
    "records.empty": "No records yet.",
    "records.unread": "Unread",
    "records.received": "In",
    "records.sent": "Out",
    "records.duration": "Duration",
    "records.price": "Price",
    "records.play": "Play",
    "records.playing": "Opened in your system player.",
    "card.settings": "Settings",
    "card.saved": "Saved.",
    "card.advancedHint": "Advanced knobs such as \u201cmax segments per SMS\u201d still live in config.json.",
    "voice.zh-female": "Chinese female",
    "voice.zh-male": "Chinese male",
    "voice.en-female": "English female",
    "voice.en-male": "English male",
    "err.optionUnknown": "Unknown option: {key}",
    "err.optionBadValue": "That value is not allowed: {key} = {value}",
    "diag.never": "not yet",
    "diag.lastCheck": "Last check: {last} · checks run only when asked",
    "diag.errorLine": "Last error: {error}",
    "diag.hint": "Nothing is checked in the background: press Refresh above, or have Fatiao check on a schedule. Voice and call recording live in Plugins → Phone Number.",
    "notice.loading": "Loading…",
    "notice.failed": "Failed"
  }

  // `ctx.settings.locale` is the documented field; `ctx.locale` is what the task
  // contract hands us. Accept either, and only 'zh*' counts as Chinese.
  const isZh = () => /^zh/i.test(String((ctx.settings && ctx.settings.locale) || ctx.locale || ''))
  // The backend has no translator and the host passes it no locale, so every service
  // call carries the locale the UI is showing; the backend remembers and persists it.
  const localeTag = () => (isZh() ? 'zh' : 'en')

  const tx = (key, vars) => {
    const full = 'plugin.agent-phone.' + key
    let text = ''
    try {
      text = ctx.t ? ctx.t(full) : ''
    } catch (err) {
      text = ''
    }
    if (!text || text === full) text = FALLBACK_EN[key] != null ? FALLBACK_EN[key] : key
    if (vars) {
      for (const k in vars) {
        if (Object.prototype.hasOwnProperty.call(vars, k)) text = text.split('{' + k + '}').join(String(vars[k]))
      }
    }
    return text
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
      // Every service call reports the locale the UI is showing (the backend half has
      // no translator): phoneStatus is polled by both seats, so it must carry it too.
      const payload = Object.assign({}, args || {}, { locale: localeTag() })
      const res = unwrap(await host.call(method, payload))
      if (res && typeof res === 'object' && res.ok === false) {
        return { error: String(res.message || tx('notice.failed')) }
      }
      return res
    } catch (err) {
      const msg = err && err.message ? String(err.message) : String(err)
      return { error: msg || tx('notice.failed') }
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
    const [note, setNote] = React.useState(null)

    const load = React.useCallback(async () => {
      const res = await call('phoneStatus')
      if (!isErr(res)) setStatus(res || null)
      return res
    }, [])

    React.useEffect(() => {
      let alive = true
      load()
      const timer = setInterval(() => {
        if (alive) load()
      }, 10000)
      return () => {
        alive = false
        clearInterval(timer)
      }
    }, [load])

    // This card occupies the `plugin.config` seat, which is exactly what suppresses the host's
    // generic options form — so the card has to render the controls itself. One option per
    // change, merged host-side, so nothing else in the config is ever rewritten.
    const saveOption = async (key, value) => {
      const res = await call('phoneSaveOptions', { patch: { [key]: value } })
      if (isErr(res)) {
        setNote({ type: 'error', text: res.error })
        return
      }
      setNote({ type: 'success', text: tx('card.saved') })
      await load()
    }

    const open = () => {
      try {
        window.dispatchEvent(new CustomEvent('fatiao:open-plugin-page', { detail: { pluginId: 'agent-phone' } }))
      } catch (err) {
        /* the page is also reachable from the left nav — never throw here */
      }
    }

    const knobs = status && Array.isArray(status.options) ? status.options : []
    const configured = !!(status && status.configured)
    const count = status && typeof status.numberCount === 'number' ? status.numberCount : 0
    const line = !status
      ? tx('notice.loading')
      : configured
        ? tx('card.connected') + ' · ' + count + ' ' + tx('numbers.unit')
        : tx('card.notConnected')

    return h(
      Card,
      { size: 'small' },
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
        h('span', { style: { display: 'inline-flex', alignItems: 'center', color: 'var(--ft-accent)' } }, h(PhoneIcon, null)),
        h(Text, { strong: true }, tx('nav.title')),
        h(Tag, { color: configured ? 'green' : 'default' }, line),
        status && status.mock ? h(Tag, { color: 'gold' }, tx('card.mock')) : null,
        h(Button, { size: 'small', type: 'primary', onClick: open }, tx('card.open')),
      ),
      note
        ? h(
            Paragraph,
            { type: note.type === 'error' ? 'danger' : 'secondary', style: { margin: '8px 0 0' } },
            String(note.text),
          )
        : null,
      knobs.length
        ? h(
            'div',
            { style: { marginTop: 10, display: 'flex', flexDirection: 'column', gap: 8 } },
            h(Text, { strong: true, style: { fontSize: 12 } }, tx('card.settings')),
            ...knobs.map((o) => {
              const zhUi = localeTag() === 'zh'
              const label = zhUi ? o.label || o.key : o.labelEn || o.label || o.key
              const desc = zhUi ? o.description : o.descriptionEn
              let control = null
              if (o.type === 'select') {
                control = h(Select, {
                  size: 'small',
                  value: o.value,
                  style: { minWidth: 170 },
                  options: (o.choices || []).map((c) => ({ value: c, label: tx('voice.' + c) })),
                  onChange: (v) => saveOption(o.key, v),
                })
              } else if (o.type === 'boolean') {
                control = h(Switch, { checked: !!o.value, onChange: (v) => saveOption(o.key, v) })
              } else {
                control = h(InputNumber, {
                  size: 'small',
                  value: o.value,
                  min: o.min,
                  max: o.max,
                  style: { width: 110 },
                  onChange: (v) => saveOption(o.key, v),
                })
              }
              return h(
                'div',
                { key: o.key, style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
                h('span', { style: { minWidth: 130, fontSize: 12 } }, label),
                control,
                desc ? h('span', { style: { fontSize: 11, opacity: 0.75, flex: '1 1 240px' } }, desc) : null,
              )
            }),
            h(Paragraph, { type: 'secondary', style: { marginBottom: 0, fontSize: 12 } }, tx('card.advancedHint')),
          )
        : null,
    )
  }

  // ── seat: shell.main.plugin — the full page ───────────────────────────────

  function PhonePage() {
    const [status, setStatus] = React.useState(null)
    const [test, setTest] = React.useState(null)
    const [sid, setSid] = React.useState('')
    const [token, setToken] = React.useState('')
    const [busy, setBusy] = React.useState('')
    const [note, setNote] = React.useState(null)
    const [candidates, setCandidates] = React.useState(null)
    const [tab, setTab] = React.useState('sms')
    const [filterId, setFilterId] = React.useState('')
    const [records, setRecords] = React.useState(null)
    const [editId, setEditId] = React.useState('')
    const [bridgeDraft, setBridgeDraft] = React.useState('')
    const [moreId, setMoreId] = React.useState('')
    const [openReasonId, setOpenReasonId] = React.useState('')

    const refreshStatus = React.useCallback(async () => {
      const res = await call('phoneStatus')
      if (!isErr(res)) setStatus(res || null)
      return res
    }, [])

    // Pre-fill the SID box from the stored config (the token box stays empty on purpose:
    // the host never hands the renderer the saved secret, and an empty token means
    // "keep the stored one").
    React.useEffect(() => {
      if (status && status.accountSid && !sid) setSid(String(status.accountSid))
    }, [status, sid])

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

    // Account name / balance / trial note come from phoneTest. Re-run it when the app locale
    // changes: the host's locale starts at its own default and the resolved value can land a
    // moment after the first render, so a note fetched once on mount could otherwise stay in
    // the previous language while the rest of the page (re-rendered from ctx.t) moves on.
    React.useEffect(() => {
      let alive = true
      call('phoneTest').then((res) => {
        if (alive && !isErr(res)) setTest(res || null)
      })
      return () => {
        alive = false
      }
    }, [localeTag()])

    // ── connect (two boxes: the SID is pre-filled, an empty token keeps the saved one) ──

    const connect = async () => {
      const sidText = String(sid || '').trim()
      const tokenText = String(token || '').trim()
      if (!sidText || (!tokenText && !(status && status.hasToken))) {
        setNote({ type: 'warning', text: tx('creds.needPaste') })
        return
      }
      setBusy('connect')
      setNote(null)
      const saved = await call('phoneSaveCredentials', {
        'account-sid': sidText,
        ...(tokenText ? { 'auth-token': tokenText } : {}),
      })
      setBusy('')
      if (isErr(saved)) {
        // Show the backend's message verbatim — never invent a failure reason.
        setNote({ type: 'error', text: saved.error })
        await refreshStatus()
        return
      }
      setTest(saved || null)
      setToken('')
      setNote({ type: 'success', text: tx('creds.connectOk') })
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
      if (!rows.length) setNote({ type: 'info', text: tx('numbers.noCandidates') })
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

    // Buying a number happens on the provider's site; the backend resolves the URL from the
    // adapter (the UI only names the page), and the browser does the rest.
    const provider = (status && status.links && status.links.provider) || 'Twilio'
    const openProviderPage = async (what) => {
      const res = await call('phoneOpenExternal', { what })
      if (isErr(res)) {
        setNote({ type: 'error', text: res.error })
        return
      }
      setNote({ type: 'success', text: tx('notice.linkOpened', { provider }) })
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
      setNote({ type: 'info', text: tx('records.playing') })
    }

    // ── render ──────────────────────────────────────────────────────────────

    const numbers = status && Array.isArray(status.numbers) ? status.numbers : []
    const fetchInfo = (status && status.fetch) || {}
    const cfg = (status && status.config) || {}
    const unread = (status && status.records && status.records.unreadInbound) || 0
    const children = []

    children.push(h(Title, { key: 'title', level: 5, style: { marginTop: 0, marginBottom: 4 } }, tx('nav.title')))
    children.push(h(Paragraph, { key: 'sub', type: 'secondary', style: { marginBottom: 12 } }, tx('nav.subtitle')))

    if (note && note.text) {
      children.push(h(Alert, { key: 'note', type: note.type || 'info', showIcon: true, message: note.text, style: { marginBottom: 12 } }))
    }

    // 1) connection status
    if (!status) {
      children.push(h(Paragraph, { key: 'loading', type: 'secondary' }, tx('notice.loading')))
    } else if (!status.configured) {
      children.push(
        h(
          Card,
          { key: 'connect', size: 'small', style: { marginBottom: 12 } },
          h(Paragraph, { style: { marginTop: 0 } }, tx('creds.hint')),
          h(Text, { type: 'secondary' }, tx('creds.sidLabel')),
          h(Input, {
            value: sid,
            disabled: busy === 'connect',
            placeholder: tx('creds.sidPlaceholder'),
            onChange: (e) => setSid(e && e.target ? e.target.value : ''),
            style: { marginTop: 4, marginBottom: 10, fontFamily: 'monospace' },
          }),
          h(Text, { type: 'secondary' }, tx('creds.tokenLabel')),
          h(Secret, {
            value: token,
            disabled: busy === 'connect',
            placeholder: status && status.hasToken ? tx('creds.tokenStoredPlaceholder') : tx('creds.tokenPlaceholder'),
            onChange: (e) => setToken(e && e.target ? e.target.value : ''),
            style: { marginTop: 4, marginBottom: 10, fontFamily: 'monospace' },
          }),
          h(
            Space,
            { size: 8, wrap: true },
            h(Button, { type: 'primary', loading: busy === 'connect', disabled: !!busy, onClick: connect }, tx('creds.connect')),
            h(Button, { disabled: !!busy, onClick: refreshStatus }, tx('creds.refresh')),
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
            h(
              Text,
              { strong: true },
              tx('creds.accountLine', { name: (test && test.accountName ? test.accountName : status.account) || '—' }),
            ),
            test && test.accountType ? h(Text, { type: 'secondary' }, test.accountType) : null,
            test && test.balance ? h(Text, { type: 'secondary' }, tx('creds.balance') + ' ' + test.balance) : null,
            h(Button, { size: 'small', loading: busy === 'test', disabled: !!busy, onClick: retest }, tx('creds.retest')),
          ),
          // One line here; the upstream's own wording (kept as-is) lives in the tooltip.
          test && test.note
            ? h(
                Tooltip,
                { title: String(test.note) },
                h('div', { style: { marginTop: 6, fontSize: 12, opacity: 0.8 } }, tx('notice.trialShort')),
              )
            : null,
        ),
      )
    }

    // 2) number pool
    {
      const rows = []
      rows.push(
        h(
          Space,
          { key: 'pool-head', size: 8, wrap: true, style: { marginBottom: 8 } },
          h(Text, { strong: true }, tx('numbers.title')),
          h(Text, { type: 'secondary' }, numbers.length + ' ' + tx('numbers.unit')),
          h(Button, { size: 'small', loading: busy === 'sync', disabled: !!busy, onClick: sync }, tx('numbers.sync')),
          h(Button, { size: 'small', disabled: !!busy, onClick: () => openProviderPage('buyNumber') }, tx('numbers.buyNumber', { provider })),
        ),
      )

      if (candidates && candidates.length) {
        const candRows = []
        candRows.push(h(Text, { key: 'cand-title', strong: true }, tx('numbers.candidatesTitle')))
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
                cand.canSms ? h(Tag, { color: 'cyan' }, tx('numbers.smsCap')) : null,
                cand.canCall ? h(Tag, { color: 'purple' }, tx('numbers.callCap')) : null,
                h(
                  Button,
                  { size: 'small', type: 'primary', disabled: !cand.phone || !!busy, onClick: () => addCandidate(cand) },
                  tx('numbers.addToPool'),
                ),
              ),
            ),
          )
        }
        rows.push(h(Card, { key: 'candidates', size: 'small', style: { marginBottom: 8 } }, candRows))
      }

      if (!numbers.length) {
        rows.push(h(Paragraph, { key: 'empty', type: 'secondary' }, tx('numbers.empty')))
        rows.push(h(Paragraph, { key: 'buy-hint', type: 'secondary' }, tx('numbers.buyHint', { provider })))
      } else {
        for (let i = 0; i < numbers.length; i++) {
          const row = numbers[i] || {}
          const editOpen = editId === row.id
          const moreOpen = moreId === row.id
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
                row.isDefault ? h(Tag, { color: 'blue' }, tx('numbers.defaultTag')) : null,
                h(Tag, { color: row.enabled ? 'green' : 'default' }, row.enabled ? tx('numbers.enabledTag') : tx('numbers.disabledTag')),
                // Capabilities only speak up when something is MISSING: a healthy number shows no chips.
                row.canSms ? null : h(Tag, { color: 'orange' }, tx('numbers.noSms')),
                row.canCall ? null : h(Tag, { color: 'orange' }, tx('numbers.noCall')),
                row.bridgeTo ? h(Text, { type: 'secondary' }, tx('numbers.bridgeLabel') + ' ' + row.bridgeTo) : null,
              ),
              h(
                Space,
                { size: 8, wrap: true },
                h(
                  Button,
                  { size: 'small', disabled: !!busy || !!row.isDefault, onClick: () => numberOp('set-default', row) },
                  tx('numbers.setDefault'),
                ),
                h(
                  Button,
                  { size: 'small', disabled: !!busy, onClick: () => setMoreId(moreOpen ? '' : row.id) },
                  tx('numbers.more') + (moreOpen ? ' \u25b2' : ' \u25bd'),
                ),
              ),
              moreOpen
                ? h(
                    Space,
                    { size: 8, wrap: true, style: { marginTop: 8 } },
                    h(
                      Button,
                      { size: 'small', disabled: !!busy, onClick: () => numberOp('update', row, { enabled: !row.enabled }) },
                      row.enabled ? tx('numbers.disable') : tx('numbers.enable'),
                    ),
                    h(Button, { size: 'small', disabled: !!busy, onClick: () => startEdit(row) }, tx('numbers.bridgeLabel')),
                    h(Button, { size: 'small', danger: true, disabled: !!busy, onClick: () => numberOp('remove', row) }, tx('numbers.remove')),
                  )
                : null,
              editOpen
                ? h(
                    Space,
                    { size: 8, wrap: true, style: { marginTop: 8 } },
                    h(Input, {
                      value: bridgeDraft,
                      style: { width: 220 },
                      placeholder: tx('numbers.bridgePlaceholder'),
                      onChange: (e) => setBridgeDraft(e && e.target ? e.target.value : ''),
                    }),
                    h(Button, { size: 'small', type: 'primary', disabled: !!busy, onClick: () => saveBridge(row) }, tx('numbers.save')),
                    h(Button, { size: 'small', disabled: !!busy, onClick: () => setEditId('') }, tx('numbers.cancel')),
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
      const numberOptions = [{ value: '', label: tx('records.allNumbers') }]
      for (let i = 0; i < numbers.length; i++) {
        const n = numbers[i] || {}
        numberOptions.push({ value: n.id, label: (n.phone || '') + (n.label ? ' · ' + n.label : '') })
      }
      const recRows = []
      recRows.push(
        h(
          Space,
          { key: 'rec-head', size: 8, wrap: true, style: { marginBottom: 8 } },
          h(Text, { strong: true }, tx('records.title')),
          h(Button, { size: 'small', type: tab === 'sms' ? 'primary' : 'default', onClick: () => setTab('sms') }, tx('records.tabSms')),
          h(
            Button,
            { size: 'small', type: tab === 'call' ? 'primary' : 'default', onClick: () => setTab('call') },
            tx('records.tabCall'),
          ),
          h(Text, { type: 'secondary' }, tx('records.numberFilter')),
          h(Select, {
            value: filterId,
            options: numberOptions,
            style: { minWidth: 160 },
            onChange: (v) => setFilterId(v == null ? '' : String(v)),
          }),
          h(Button, { size: 'small', disabled: !!busy, onClick: loadRecords }, tx('records.refresh')),
        ),
      )
      if (tab === 'sms' && unread) {
        recRows.push(h(Tag, { key: 'unread-count', color: 'red', style: { marginBottom: 6 } }, tx('records.unread') + ' ' + unread))
      }

      const recState = records
      if (!recState) {
        recRows.push(h(Paragraph, { key: 'rec-loading', type: 'secondary' }, tx('notice.loading')))
      } else if (recState.error) {
        recRows.push(h(Alert, { key: 'rec-error', type: 'error', showIcon: true, message: String(recState.error) }))
      } else if (!(recState.rows || []).length) {
        recRows.push(h(Paragraph, { key: 'rec-empty', type: 'secondary' }, tx('records.empty')))
      } else {
        const list = recState.rows
        for (let i = 0; i < list.length; i++) {
          const rec = list[i] || {}
          const line = []
          line.push(h(Text, { key: 'when', type: 'secondary', style: { fontSize: 12 } }, fmtTime(rec.when || rec.createdAt)))
          line.push(h(Tag, { key: 'dir', color: rec.direction === 'in' ? 'green' : 'blue' }, rec.direction === 'in' ? tx('records.received') : tx('records.sent')))
          if (tab === 'sms' && rec.direction === 'in' && !rec.read) line.push(h(Tag, { key: 'unread', color: 'red' }, tx('records.unread')))
          if (rec.ourNumber) line.push(h(Text, { key: 'our' }, rec.ourNumber))
          if (rec.peer) line.push(h(Text, { key: 'peer', type: 'secondary' }, '→ ' + rec.peer))
          if (rec.status) line.push(h(Tag, { key: 'status', color: 'default' }, String(rec.status)))
          if (tab === 'call' && typeof rec.durationSeconds === 'number') {
            line.push(h(Text, { key: 'dur', type: 'secondary' }, tx('records.duration') + ' ' + rec.durationSeconds + 's'))
          }
          if (rec.price != null && rec.price !== '') {
            line.push(h(Text, { key: 'price', type: 'secondary' }, tx('records.price') + ' ' + rec.price))
          }

          const rowChildren = [h(Space, { key: 'line', size: 8, wrap: true }, line)]
          if (rec.errorMessage) {
            const reasonOpen = openReasonId === rec.id
            rowChildren.push(
              h(
                'div',
                { key: 'err', style: { display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap', marginTop: 2 } },
                h('span', { style: { color: '#ff4d4f', fontSize: 12 } }, String(rec.errorShort || rec.errorMessage)),
                h(
                  'a',
                  {
                    role: 'button',
                    style: { fontSize: 12, cursor: 'pointer' },
                    onClick: () => setOpenReasonId(reasonOpen ? '' : rec.id),
                  },
                  reasonOpen ? tx('records.collapse') : tx('records.details'),
                ),
              ),
            )
            if (reasonOpen) {
              rowChildren.push(
                h(
                  'div',
                  { key: 'err-full', style: { color: '#ff4d4f', fontSize: 12, opacity: 0.85, marginTop: 2, whiteSpace: 'pre-wrap', wordBreak: 'break-word' } },
                  String(rec.errorMessage),
                ),
              )
            }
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
                tx('records.play'),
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

    // 4) diagnostics — when the last check ran, and how to have one run for you
    {
      const lastText = fetchInfo.at ? fmtTime(fetchInfo.at) || '—' : tx('diag.never')
      let diag = tx('diag.lastCheck', { last: lastText })
      if (fetchInfo.error) diag += ' · ' + tx('diag.errorLine', { error: String(fetchInfo.error) })
      children.push(h(Paragraph, { key: 'diag', type: 'secondary', style: { marginBottom: 4 } }, diag))
      children.push(h(Paragraph, { key: 'diag-hint', type: 'secondary', style: { marginBottom: 0 } }, tx('diag.hint')))
    }

    return h('div', { style: { padding: '4px 2px' } }, children)
  }

  // ── registration ──────────────────────────────────────────────────────────

  const disposers = [
    slots.register({ name: 'plugin.config', id: 'agent-phone', order: 30, registrant: 'agent-phone' }, PhoneConfigCard),
    slots.register({ name: 'shell.main.plugin', id: 'agent-phone', order: 30, registrant: 'agent-phone' }, PhonePage),
  ]

  return () => {
    for (const d of disposers) {
      if (typeof d === 'function') d()
    }
  }
}
