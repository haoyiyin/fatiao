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
  const Popconfirm = antd.Popconfirm || 'span'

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
    "card.buy": "Buy",
    "creds.show": "Credentials",
    "page.back": "Back",
    "page.needCreds": "Not connected yet: go back and fill in the credentials first.",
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
    "creds.clear": "Clear config",
    "creds.clearConfirm": "Clear all config? Credentials, settings, the number pool, and every SMS/call record and recording are wiped — this cannot be undone.",
    "creds.clearOk": "Config and local data cleared.",
    "common.ok": "OK",
    "common.cancel": "Cancel",
    "creds.accountLine": "Account: {name}",
    "creds.balance": "Balance",
    "creds.retest": "Fetch",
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
    "records.cost": "Cost {amount} USD",
    "records.historyBackfill": "Backfilled back to {date} · target {days} days",
    "records.historyComplete": "History ({days} days)",
    "diag.never": "not yet",
    "diag.lastCheck": "Last check: {last}",
    "diag.errorLine": "Last error: {error}",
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

  const fmtDay = (value) => {
    const ms = typeof value === 'number' ? value : Date.parse(value)
    if (!ms || Number.isNaN(ms)) return ''
    try {
      return new Date(ms).toLocaleDateString()
    } catch (err) {
      return ''
    }
  }

  // Twilio hands the price over as a negative string ("-0.00750"); a cost line reads better
  // positive, without the trailing zeros, and with the currency spelled out instead of "USD" alone.
  const fmtPrice = (value) => {
    if (value == null || value === '') return ''
    const raw = typeof value === 'number' ? value : Number.parseFloat(String(value).replace(/[^0-9.+-]/g, ''))
    if (!Number.isFinite(raw)) return ''
    return String(Number(Math.abs(raw).toFixed(5)))
  }

  const PhoneIcon = () =>
    h(
      'svg',
      { viewBox: '0 0 24 24', width: 15, height: 15, fill: 'currentColor', 'aria-hidden': 'true' },
      h('path', {
        d: 'M6.6 10.8c1.2 2.4 3.2 4.4 5.6 5.6l1.9-1.9c.3-.3.7-.4 1-.2 1.1.4 2.3.6 3.5.6.6 0 1 .4 1 1V19c0 .6-.4 1-1 1C10.5 20 4 13.5 4 5.4c0-.6.4-1 1-1h3.1c.6 0 1 .4 1 1 0 1.2.2 2.4.6 3.5.1.4 0 .8-.2 1l-1.9 1.9Z',
      }),
    )

  // ── icons ─────────────────────────────────────────────────────────────────
  // The host hands the client half React + antd only (no icon library), so the glyphs are inline
  // SVGs — the approach the other packs take. Every icon-only button carries a `title` taken from
  // the same locale key its text used to be, so nothing lost its name.

  const mkIcon = (path, opts) => () =>
    h('svg', {
      viewBox: '0 0 24 24',
      width: 14,
      height: 14,
      fill: 'currentColor',
      'aria-hidden': 'true',
      style: { display: 'block' },
      ...(opts || {}),
    }, path)

  const BackIcon = mkIcon([h('path', { key: 'p', d: 'M15.4 4.6 8 12l7.4 7.4 1.4-1.4L10.8 12l6-6-1.4-1.4z' })])
  const OpenIcon = mkIcon([
    h('path', { key: 'a', d: 'M14 3h7v7h-2V6.4l-8.3 8.3-1.4-1.4L17.6 5H14V3z' }),
    h('path', { key: 'b', d: 'M5 5h6v2H7v10h10v-4h2v6H5V5z' }),
  ])
  const PlusIcon = mkIcon([h('path', { key: 'p', d: 'M11 5h2v6h6v2h-6v6h-2v-6H5v-2h6V5z' })])
  const RefreshIcon = mkIcon([h('path', { key: 'p', d: 'M12 4V1L8 5l4 4V6a6 6 0 1 1-6 6H4a8 8 0 1 0 8-8z' })])
  const MoreIcon = mkIcon([h('path', { key: 'p', d: 'M6 10.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm6 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm6 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z' })])
  const StarIcon = mkIcon([h('path', { key: 'p', d: 'M12 3l2.6 5.6 6.1.7-4.5 4.1 1.2 6-5.4-3-5.4 3 1.2-6L3.3 9.3l6.1-.7L12 3z' })])
  const PowerIcon = mkIcon([h('path', { key: 'p', d: 'M11 3h2v9h-2V3zm-3.5 2.6 1.4 1.4a5 5 0 1 0 6.2 0l1.4-1.4a7 7 0 1 1-9 0z' })])
  const MobileIcon = mkIcon([h('path', { key: 'p', d: 'M7 2h10a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1zm1 3v13h8V5H8zm3 14h2v1h-2v-1z' })])
  const TrashIcon = mkIcon([h('path', { key: 'p', d: 'M9 3h6l1 2h4v2H4V5h4l1-2zM6 8h12l-1 12a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1L6 8zm3 2v9h2v-9H9zm4 0v9h2v-9h-2z' })])
  const DownloadIcon = mkIcon([h('path', { key: 'p', d: 'M11 3h2v9h3l-4 5-4-5h3V3zM5 19h14v2H5v-2z' })])
  const PlayIcon = mkIcon([h('path', { key: 'p', d: 'M8 5l11 7-11 7V5z' })])
  const DownIcon = mkIcon([h('path', { key: 'p', d: 'M12 15.4 5.6 9 7 7.6l5 5 5-5L18.4 9 12 15.4z' })])
  const UpIcon = mkIcon([h('path', { key: 'p', d: 'M12 8.6 5.6 15 7 16.4l5-5 5 5 1.4-1.4L12 8.6z' })])
  const CheckIcon = mkIcon([h('path', { key: 'p', d: 'M9.6 16.2 5.4 12 4 13.4l5.6 5.6L20 8.2 18.6 6.8 9.6 16.2z' })])
  const CloseIcon = mkIcon([h('path', { key: 'p', d: 'M18.4 7 17 5.6l-5 5-5-5L5.6 7l5 5-5 5L7 18.4l5-5 5 5 1.4-1.4-5-5 5-5z' })])
  const KeyIcon = mkIcon([h('path', { key: 'p', d: 'M15 3a6 6 0 0 1 2.8 11.3L18.5 17H21v2h-2v2h-2.8l-.7-2.3-1.5-.5V16h2.2A6 6 0 0 1 15 3zm0 2a4 4 0 1 0 0 8 4 4 0 0 0 0-8z' })])
  // 清除配置: an eraser — emptying the boxes is a different act from removing a number,
  // so it does not borrow the trash glyph.
  const ClearIcon = mkIcon([
    h('path', { key: 'a', d: 'M14.7 3.3a1 1 0 0 1 1.4 0l4.6 4.6a1 1 0 0 1 0 1.4l-7 7H21v2H8.5l-3.9-3.9a1 1 0 0 1 0-1.4l10.1-10.1zM8.9 15.3l3.5 3.5 3.4-3.4-3.5-3.6-3.4 3.5z' }),
  ])

  /** Icon-only button: the label survives as hover text and as the accessibility name. */
  const iconBtn = (label, Icon, props) =>
    h(Button, { size: 'small', title: label, 'aria-label': label, ...(props || {}) }, h(Icon, null))

  // ── seat: plugin.config — the pointer card ────────────────────────────────

  function PhoneConfigCard() {
    const [status, setStatus] = React.useState(null)
    const [note, setNote] = React.useState(null)
    // Credentials and the account read-out live on this card: it IS the plugin's config surface,
    // and the page behind 「打开」 is the day-to-day work surface (numbers, records).
    const [sid, setSid] = React.useState('')
    const [token, setToken] = React.useState('')
    const [busy, setBusy] = React.useState('')
    const [test, setTest] = React.useState(null)
    const [credsOpen, setCredsOpen] = React.useState(false)
    // The voice picker is a language → voice cascade; this remembers the language the user is
    // browsing (empty = the language of the voice currently in force).
    const [voiceLang, setVoiceLang] = React.useState('')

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

    const providerName = (status && status.links && status.links.provider) || 'Twilio'

    // The SID is not a secret: pre-fill it so refreshing a token never means pasting both again.
    React.useEffect(() => {
      if (status && status.accountSid && !sid) setSid(String(status.accountSid))
    }, [status, sid])

    // Account name / balance / trial note come from phoneTest. Re-run when the app locale changes:
    // the host's locale can land right after the first render, and a note fetched once would
    // otherwise stay in the previous language while the rest of the card moves on.
    React.useEffect(() => {
      if (!(status && status.configured)) return undefined
      let alive = true
      call('phoneTest').then((res) => {
        if (alive && !isErr(res)) setTest(res || null)
      })
      return () => {
        alive = false
      }
    }, [status && status.configured, localeTag()])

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
        // The backend's message is shown verbatim — never invent a failure reason.
        setNote({ type: 'error', text: saved.error })
        await load()
        return
      }
      setTest(saved || null)
      setToken('')
      setCredsOpen(false)
      setNote({ type: 'success', text: tx('creds.connectOk') })
      await load()
    }

    const readAccount = async () => {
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

    // 清除配置: empty the two credential boxes and put every knob back to its default.
    // One backend call (a single config write), then reload — the card, and the page
    // behind 「打开」, both see the cleared state on their next read.
    const clearConfig = async () => {
      setBusy('clear')
      setNote(null)
      const res = await call('phoneClearConfig')
      setBusy('')
      if (isErr(res)) {
        setNote({ type: 'error', text: res.error })
        await load()
        return
      }
      setSid('')
      setToken('')
      setCredsOpen(false)
      setTest(null)
      setNote({ type: 'success', text: tx('creds.clearOk') })
      await load()
    }

    // Buying a number is the provider's own job: the pack hands over their console page, with the
    // URL resolved from the adapter (the UI only names the page).
    const openProviderPage = async (what) => {
      const res = await call('phoneOpenExternal', { what })
      if (isErr(res)) {
        setNote({ type: 'error', text: res.error })
        return
      }
      setNote({ type: 'success', text: tx('notice.linkOpened', { provider: providerName }) })
    }

    const credsForm = h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6 } },
      h(Paragraph, { type: 'secondary', style: { margin: 0, fontSize: 12 } }, tx('creds.hint')),
      h(Text, { type: 'secondary', style: { fontSize: 12 } }, tx('creds.sidLabel')),
      h(Input, {
        value: sid,
        disabled: busy === 'connect',
        placeholder: tx('creds.sidPlaceholder'),
        onChange: (e) => setSid(e && e.target ? e.target.value : ''),
        style: { fontFamily: 'monospace' },
      }),
      h(Text, { type: 'secondary', style: { fontSize: 12 } }, tx('creds.tokenLabel')),
      h(Secret, {
        value: token,
        disabled: busy === 'connect',
        placeholder: status && status.hasToken ? tx('creds.tokenStoredPlaceholder') : tx('creds.tokenPlaceholder'),
        onChange: (e) => setToken(e && e.target ? e.target.value : ''),
        style: { fontFamily: 'monospace' },
      }),
      h(
        'div',
        null,
        h(Button, { type: 'primary', size: 'small', loading: busy === 'connect', disabled: !!busy, onClick: connect }, tx('creds.connect')),
      ),
    )

    const knobs = status && Array.isArray(status.options) ? status.options : []
    const configured = !!(status && status.configured)
    const count = status && typeof status.numberCount === 'number' ? status.numberCount : 0
    const line = !status
      ? tx('notice.loading')
      : configured
        ? tx('card.connected') + ' · ' + count + ' ' + tx('numbers.unit')
        : tx('card.notConnected')

    return h(
      'div',
      { style: { height: '100%', overflowY: 'auto', boxSizing: 'border-box', paddingRight: 6 } },
      h(
        Card,
        { size: 'small' },
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
        h('span', { style: { display: 'inline-flex', alignItems: 'center', color: 'var(--ft-accent)' } }, h(PhoneIcon, null)),
        h(Text, { strong: true }, tx('nav.title')),
        h(Tag, { color: configured ? 'green' : 'default' }, line),
        status && status.mock ? h(Tag, { color: 'gold' }, tx('card.mock')) : null,
        configured
          ? iconBtn(tx('card.open'), OpenIcon, { type: 'primary', onClick: open })
          : h(Button, { size: 'small', type: 'primary', onClick: () => openProviderPage('buyNumber') }, tx('card.buy')),
        configured
          ? iconBtn(tx('numbers.buyNumber', { provider: providerName }), PlusIcon, { onClick: () => openProviderPage('buyNumber') })
          : null,
        configured
          ? h(
              Popconfirm,
              {
                title: tx('creds.clearConfirm'),
                onConfirm: () => void clearConfig(),
                okText: tx('common.ok'),
                cancelText: tx('common.cancel'),
              },
              iconBtn(tx('creds.clear'), ClearIcon, { danger: true, loading: busy === 'clear', disabled: !!busy }),
            )
          : null,
      ),
      // Account read-out and the two credential boxes — moved here from the page.
      configured
        ? h(
            'div',
            { style: { marginTop: 10, display: 'flex', flexDirection: 'column', gap: 6 } },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
              h(
                Text,
                { strong: true },
                tx('creds.accountLine', { name: (test && test.accountName ? test.accountName : status.account) || '—' }),
              ),
              test && test.accountType ? h(Text, { type: 'secondary' }, test.accountType) : null,
              test && test.balance ? h(Text, { type: 'secondary' }, tx('creds.balance') + ' ' + test.balance) : null,
              iconBtn(tx('creds.retest'), RefreshIcon, { loading: busy === 'test', disabled: !!busy, onClick: readAccount }),
            ),
            test && test.note
              ? h(
                  Tooltip,
                  { title: String(test.note) },
                  h('div', { style: { fontSize: 12, opacity: 0.8 } }, tx('notice.trialShort')),
                )
              : null,
            credsOpen
              ? h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                  iconBtn(tx('records.collapse'), UpIcon, { onClick: () => setCredsOpen(false) }),
                  credsForm,
                )
              : iconBtn(tx('creds.show'), KeyIcon, { onClick: () => setCredsOpen(true) }),
          )
        : credsForm,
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
              if (o.key === 'voice' && o.catalog && Array.isArray(o.catalog.languages)) {
                const langs = o.catalog.languages
                const current = o.catalog.current || { id: o.value, language: '' }
                const lang = voiceLang || current.language || (langs[0] && langs[0].code) || ''
                const group = langs.find((l) => l.code === lang) || langs[0] || { voices: [] }
                const voiceId = (group.voices || []).some((v) => v.id === current.id) ? current.id : undefined
                const subLabel = { fontSize: 11, opacity: 0.75 }
                control = h(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                  h(Text, { type: 'secondary', style: subLabel }, tx('voice.pickLanguage')),
                  h(Select, {
                    size: 'small',
                    value: lang,
                    style: { minWidth: 150 },
                    options: langs.map((l) => ({ value: l.code, label: l.label })),
                    onChange: (v) => setVoiceLang(v == null ? '' : String(v)),
                  }),
                  h(Text, { type: 'secondary', style: subLabel }, tx('voice.pickVoice')),
                  h(Select, {
                    size: 'small',
                    value: voiceId,
                    style: { minWidth: 220 },
                    placeholder: tx('voice.pickVoice'),
                    options: (group.voices || []).map((v) => ({ value: v.id, label: v.label })),
                    onChange: (v) => saveOption('voice', v == null ? '' : String(v)),
                  }),
                )
              } else if (o.type === 'select') {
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
      ),
    )
  }

  // ── seat: shell.main.plugin — the full page ───────────────────────────────

  function PhonePage() {
    const [status, setStatus] = React.useState(null)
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

    // ── number row actions ──────────────────────────────────────────────────
    // One entry point for every pool mutation; the host service takes a flat action + number-id.
    const numberOp = async (action, row, extra) => {
      setBusy('number')
      setNote(null)
      const args = { action: action, 'number-id': row && row.id ? row.id : '' }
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
      setEditId(row && row.id ? row.id : '')
      setBridgeDraft((row && row.bridgeTo) || '')
    }

    const saveBridge = (row) => numberOp('update', row, { 'bridge-to': String(bridgeDraft || '').trim() })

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

    // 「返回」 lands on the plugin's card in the Plugins panel — the same surface 「打开」 left from.
    const goBack = () => {
      try {
        window.dispatchEvent(new CustomEvent('fatiao:open-plugin-config', { detail: { pluginId: 'agent-phone' } }))
      } catch (err) {
        /* never throw from a nav button */
      }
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

    // ── records ─────────────────────────────────────────────────────────────

    const loadRecords = React.useCallback(async () => {
      const res = await call('phoneRecords', { kind: tab, limit: 50, 'number-id': filterId || undefined })
      if (isErr(res)) {
        setRecords({ error: res.error })
        return
      }
      const rows = res && Array.isArray(res.records) ? res.records : []
      // The check result rides along: without it a failed upstream check looks exactly like
      // "no records" and the refresh button appears dead.
      const check = {
        checkedAt: (res && res.checkedAt) || '',
        fetchError: (res && res.fetchError) || '',
        history: (res && res.history) || null,
      }
      if (tab === 'sms') {
        const unreadIds = rows.filter((r) => r && r.direction === 'in' && !r.read).map((r) => r.id)
        if (unreadIds.length) {
          const marked = await call('phoneMarkRead', { ids: unreadIds })
          if (!isErr(marked)) {
            setRecords(Object.assign({ rows: rows.map((r) => (unreadIds.indexOf(r.id) >= 0 ? Object.assign({}, r, { read: true }) : r)) }, check))
            refreshStatus()
            return
          }
        }
      }
      setRecords(Object.assign({ rows: rows }, check))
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
    const providerName = (status && status.links && status.links.provider) || 'Twilio'
    const children = []

    children.push(
      h(
        Space,
        { key: 'head', size: 8, wrap: true, style: { marginBottom: 4 } },
        iconBtn(tx('page.back'), BackIcon, { onClick: goBack }),
        h(Title, { level: 5, style: { margin: 0 } }, tx('nav.title')),
      ),
    )
    children.push(h(Paragraph, { key: 'sub', type: 'secondary', style: { marginBottom: 12 } }, tx('nav.subtitle')))

    if (note && note.text) {
      children.push(h(Alert, { key: 'note', type: note.type || 'info', showIcon: true, message: note.text, style: { marginBottom: 12 } }))
    }

    // 1) connection state — the credentials live on the plugin card (the previous page), so
    // without them this page only points back there.
    if (!status) {
      children.push(h(Paragraph, { key: 'loading', type: 'secondary' }, tx('notice.loading')))
    } else if (!status.configured) {
      children.push(h(Paragraph, { key: 'need-creds', type: 'secondary', style: { marginTop: 0 } }, tx('page.needCreds')))
    }

    // 2) number pool
    if (status && status.configured) {
      const rows = []
      rows.push(
        h(
          Space,
          { key: 'pool-head', size: 8, wrap: true, style: { marginBottom: 8 } },
          h(Text, { strong: true }, tx('numbers.title')),
          h(Text, { type: 'secondary' }, numbers.length + ' ' + tx('numbers.unit')),
          iconBtn(tx('numbers.sync'), DownloadIcon, { loading: busy === 'sync', disabled: !!busy, onClick: sync }),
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
                iconBtn(tx('numbers.addToPool'), PlusIcon, { type: 'primary', disabled: !cand.phone || !!busy, onClick: () => addCandidate(cand) }),
              ),
            ),
          )
        }
        rows.push(h(Card, { key: 'candidates', size: 'small', style: { marginBottom: 8 } }, candRows))
      }

      if (!numbers.length) {
        rows.push(h(Paragraph, { key: 'empty', type: 'secondary' }, tx('numbers.empty')))
        rows.push(h(Paragraph, { key: 'buy-hint', type: 'secondary' }, tx('numbers.buyHint', { provider: providerName })))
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
                iconBtn(tx('numbers.setDefault'), StarIcon, { disabled: !!busy || !!row.isDefault, onClick: () => numberOp('set-default', row) }),
                iconBtn(tx('numbers.more'), moreOpen ? UpIcon : DownIcon, { disabled: !!busy, onClick: () => setMoreId(moreOpen ? '' : row.id) }),
              ),
              moreOpen
                ? h(
                    Space,
                    { size: 8, wrap: true, style: { marginTop: 8 } },
                    iconBtn(row.enabled ? tx('numbers.disable') : tx('numbers.enable'), PowerIcon, { disabled: !!busy, onClick: () => numberOp('update', row, { enabled: !row.enabled }) }),
                    iconBtn(tx('numbers.bridgeLabel'), MobileIcon, { disabled: !!busy, onClick: () => startEdit(row) }),
                    iconBtn(tx('numbers.remove'), TrashIcon, { danger: true, disabled: !!busy, onClick: () => numberOp('remove', row) }),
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
                    iconBtn(tx('numbers.save'), CheckIcon, { type: 'primary', disabled: !!busy, onClick: () => saveBridge(row) }),
                    iconBtn(tx('numbers.cancel'), CloseIcon, { disabled: !!busy, onClick: () => setEditId('') }),
                  )
                : null,
            ),
          )
        }
      }
      children.push(h(Card, { key: 'pool', size: 'small', style: { marginBottom: 12 } }, rows))
    }

    // 3) records
    if (status && status.configured) {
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
          iconBtn(tx('records.refresh'), RefreshIcon, { disabled: !!busy, onClick: loadRecords }),
        ),
      )
      if (tab === 'sms' && unread) {
        recRows.push(h(Tag, { key: 'unread-count', color: 'red', style: { marginBottom: 6 } }, tx('records.unread') + ' ' + unread))
      }

      const recState = records
      if (recState && recState.fetchError) {
        recRows.push(
          h(Alert, {
            key: 'rec-fetch-error',
            type: 'warning',
            showIcon: true,
            style: { marginBottom: 8 },
            message: tx('records.fetchFailed', { error: String(recState.fetchError) }),
          }),
        )
      }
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
          // Two lines per record: (1) when + cost + in/out, (2) our number → peer + upstream
          // status. Each line is its own Space so they stack instead of wrapping into one.
          const l1 = [
            h(Text, { key: 'when', type: 'secondary', style: { fontSize: 12 } }, fmtTime(rec.when || rec.createdAt)),
          ]
          const cost = fmtPrice(rec.price)
          if (cost) l1.push(h(Text, { key: 'cost', type: 'secondary', style: { fontSize: 12 } }, tx('records.cost', { amount: cost })))
          l1.push(h(Tag, { key: 'dir', color: rec.direction === 'in' ? 'green' : 'blue' }, rec.direction === 'in' ? tx('records.received') : tx('records.sent')))
          if (tab === 'sms' && rec.direction === 'in' && !rec.read) {
            l1.push(h(Tag, { key: 'unread', color: 'red' }, tx('records.unread')))
          }

          const l2 = []
          if (rec.ourNumber || rec.peer) {
            l2.push(h(Text, { key: 'route', style: { fontSize: 13 } }, [rec.ourNumber, rec.peer].filter(Boolean).join(' → ')))
          }
          if (rec.status) l2.push(h(Text, { key: 'status', type: 'secondary', style: { fontSize: 12 } }, String(rec.status)))
          if (tab === 'call' && typeof rec.durationSeconds === 'number') {
            l2.push(h(Text, { key: 'dur', type: 'secondary', style: { fontSize: 12 } }, tx('records.duration') + ' ' + rec.durationSeconds + 's'))
          }

          // antd's Space is `inline-flex`, so sibling Spaces sit side by side on one visual line.
          // `display: flex` makes each line block-level while keeping the gap between its items.
          const LINE = { display: 'flex' }
          const rowChildren = [h(Space, { key: 'l1', size: 8, wrap: true, style: LINE }, l1)]
          if (l2.length) rowChildren.push(h(Space, { key: 'l2', size: 8, wrap: true, style: { ...LINE, marginTop: 2 } }, l2))
          if (rec.errorMessage) {
            const reasonOpen = openReasonId === rec.id
            rowChildren.push(
              h(
                'div',
                { key: 'err', style: { display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap', marginTop: 2 } },
                h('span', { style: { color: '#ff4d4f', fontSize: 12 } }, String(rec.errorShort || rec.errorMessage)),
                h(
                  Button,
                  {
                    size: 'small',
                    type: 'text',
                    title: reasonOpen ? tx('records.collapse') : tx('records.details'),
                    'aria-label': reasonOpen ? tx('records.collapse') : tx('records.details'),
                    onClick: () => setOpenReasonId(reasonOpen ? '' : rec.id),
                  },
                  h(reasonOpen ? UpIcon : DownIcon, null),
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
                {
                  key: 'play',
                  size: 'small',
                  style: { marginTop: 4 },
                  title: tx('records.play'),
                  'aria-label': tx('records.play'),
                  loading: busy === 'rec:' + rec.id,
                  onClick: () => playRecording(rec),
                },
                h(PlayIcon, null),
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
      // How far back the local book goes: the refresh walks history one page at a time, so say
      // where it has got to instead of leaving "why are only some records here?" a mystery.
      if (recState && recState.history) {
        const hist = recState.history
        const days = String(Number(hist.targetDays) || 0)
        const back = fmtDay(hist.fromAt)
        if (hist.done || back) {
          recRows.push(
            h(
              Paragraph,
              { key: 'rec-history', type: 'secondary', style: { marginTop: 8, marginBottom: 0 } },
              hist.done
                ? tx('records.historyComplete', { days: days })
                : tx('records.historyBackfill', { date: back || '—', days: days }),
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
    }

    return h(
      'div',
      // `padding: 24` = the same outer spacing the plugin card and the other packs' pages use
      // (agent-bot, automation); the page used to hug the window edge with 4px/2px.
      { style: { padding: 24, height: '100%', overflowY: 'auto', boxSizing: 'border-box', overflowX: 'hidden' } },
      children,
    )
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
