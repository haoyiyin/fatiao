// tavern/ui/client.js — the Tavern client half: one full config page plus a
// left-sidebar nav item and a composer dock row.
//
// No import/require — this runs as a dynamic plugin UI half (the host wraps the
// source with `new Function('React','antd', source)` and calls the returned
// factory with a ctx). React + antd arrive as the two closure symbols;
// everything else comes through ctx: { slots, t, chrome, config, assets,
// fatiao, settings, host: { call }, net }. antd's icon package is NOT injected,
// so every glyph below is a hand-rolled inline SVG.
//
// Three seats:
//   plugin.config            id === 'tavern'      → the whole page
//                            (cards / worlds / groups / presets / bindings / preview)
//   shell.nav.item           id === 'tavern'      → sidebar entry, jumps to the page
//   conversation.input.dock  id === 'tavern-dock' → one row above the composer
//                            showing who this session is roleplaying as
//
// PORT A: every read/write goes through ctx.host.call(method, args) →
// window.api.pluginsCall → this pack backend's registerService(name, fn).
// Only registered services are touched: listCards / getCard / saveCard /
// deleteCard / importCardData / importWorld / exportCard / listWorlds /
// getWorld / saveWorld / deleteWorld / listPresets / getPreset / savePreset /
// deletePreset / listGroups / getGroup / saveGroup / deleteGroup / listPersonas
// / savePersona / getBindings / bind / unbind / preview. host.call resolves the
// raw service value and THROWS on an { ok:false } envelope, so callers here
// only need .then/.catch.
//
// All user copy goes through ctx.t('plugin.tavern.<key>'); keys live in this
// pack's locales.json and the host prefixes them to plugin.tavern.*. tk() adds
// an inline English fallback for the keys a later i18n pass will add — the
// complete list is in the NEW-LOCALE-KEYS comment below so it cannot rot
// silently.
//
// NEW-LOCALE-KEYS — the plugin.tavern.* keys this module asks for that are
// NOT in locales.json yet. tk() carries an inline English fallback for each,
// so the UI reads correctly today; the locale pass adds them, and this list
// must then be emptied (a selfcheck asserts the two stay in step).
// bind.clearAll, bind.none, bind.personaGlobal, bind.personaSave,
// bind.session, cards.altGreetings, cards.avatarPick, cards.creatorNotes,
// cards.postHistory, cards.systemPrompt, cards.tags, common.refresh,
// groups.allowSelf, groups.allowSelfHint, groups.moveDown, groups.moveUp,
// groups.newName, groups.orderHint, groups.replyMode.list,
// groups.replyMode.manual, groups.replyMode.natural,
// groups.replyMode.pooled, groups.replyOrder, persona.name, pos.after_an,
// pos.after_char, pos.after_em, pos.at_depth, pos.before_an,
// pos.before_char, pos.before_em, pos.outlet, preset.delete,
// preset.deleteConfirm, preset.main, preset.mainHint, preset.maxTokens,
// preset.name, preset.new, preset.newName, preset.params, preset.phi,
// preset.phiHint, preset.stop, preset.stopHint, preset.temperature,
// preset.topP, preview.chars, preview.emptySession, preview.matched,
// preview.matchedNone, preview.messages, preview.system, role.assistant,
// role.system, role.user, worlds.comment, worlds.constant, worlds.content,
// worlds.depth, worlds.disable, worlds.entryDelete, worlds.entryEmpty,
// worlds.entryNew, worlds.key, worlds.keyHint, worlds.keysecondary,
// worlds.newName, worlds.order, worlds.position, worlds.probability,
// worlds.role, worlds.selective, worlds.useProbability, worlds.useRegex

return (ctx) => {
  const h = React.createElement
  const { slots, t, chrome } = ctx
  const host = ctx.host || null

  // ── text + value helpers ──────────────────────────────────────────────────

  // Locale lookup with an inline fallback; never renders 'plugin.tavern.x'.
  const tk = (suffix, fallback) => {
    const key = 'plugin.tavern.' + suffix
    const v = typeof t === 'function' ? t(key) : undefined
    if (typeof v === 'string' && v !== '' && v !== key) return v
    return fallback == null ? suffix : fallback
  }

  const str = (v) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v))
  const num = (v, d) => {
    if (typeof v === 'number' && Number.isFinite(v)) return v
    if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v)
      if (Number.isFinite(n)) return n
    }
    return d
  }
  const arr = (v) => (Array.isArray(v) ? v : [])
  const snippet = (v) => str(v).replace(/\s+/g, ' ').trim().slice(0, 40)
  const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
  const idOf = (v) => (typeof v === 'string' ? v : isObj(v) ? str(v.id) : '')
  const nameOf = (v) => (typeof v === 'string' ? v : isObj(v) ? str(v.name) : '')

  // The pack returns lists directly (host.call already unwrapped the envelope),
  // but a shape drift must degrade to an empty list, never a crash.
  const asList = (value, ...keys) => {
    if (Array.isArray(value)) return value
    if (isObj(value)) {
      for (const k of keys) if (Array.isArray(value[k])) return value[k]
    }
    return []
  }

  const errMsg = (e) => {
    if (!e) return ''
    if (typeof e === 'string') return e
    return str(e.message || e.error || e)
  }
  // 'err.load' + reason, e.g. 加载失败: service not registered
  const errText = (which, e) => {
    const head = tk('err.' + which, which)
    const tail = errMsg(e)
    return tail ? head + ': ' + tail : head
  }

  // ── PORT A ────────────────────────────────────────────────────────────────

  const call = (method, args) => {
    if (!host || typeof host.call !== 'function') {
      return Promise.reject(new Error('ctx.host.call is unavailable'))
    }
    try {
      return Promise.resolve(host.call(method, args))
    } catch (e) {
      return Promise.reject(e)
    }
  }

  // ── page navigation ───────────────────────────────────────────────────────
  // Module-scope hand-offs between the three seats (the half is a singleton in
  // the renderer world): the dock records the live session id so the config
  // page's 绑定 tab knows which session to bind, and the click handler records
  // which tab the jump should land on.
  let preferredTab = 'cards'
  let lastSessionId = null
  // The sidebar's main-view switcher, captured from the shell.nav.item owner
  // props (the only place the host hands it out). openTavern() prefers it and
  // falls back to the fatiao:open-plugin-page event for callers that render
  // outside the sidebar (the 设置 ▸ 插件 pointer card).
  let mainViewSwitcher = null
  const sessionSubs = new Set()
  const publishSession = (id) => {
    const next = id ? str(id) : null
    if (next === lastSessionId) return
    lastSessionId = next
    for (const fn of Array.from(sessionSubs)) {
      try {
        fn()
      } catch (err) {
        if (typeof console !== 'undefined' && console.error) console.error('[tavern] session sub', err)
      }
    }
  }
  const subscribeSession = (fn) => {
    sessionSubs.add(fn)
    return () => {
      sessionSubs.delete(fn)
    }
  }

  const currentSessionId = (override) => {
    if (override) return str(override)
    if (lastSessionId) return lastSessionId
    if (typeof window !== 'undefined' && window && typeof window.__fatiaoSessionId === 'string') {
      return window.__fatiaoSessionId
    }
    return ''
  }

  // The nav item / dock row ask AppShell to open Plugins ▸ Tavern. `view` rides
  // along as extra detail for a host that learns to honour it; the config page
  // also reads preferredTab below so the jump lands on the right tab today.
  const TAVERN_TABS = ['cards', 'worlds', 'groups', 'presets', 'bindings', 'preview']
  // Detail page = the plugin's own main view (shell.main.plugin), exactly like
  // the automation pack: 设置 ▸ 插件 shows a pointer card instead.
  const openTavern = (view) => {
    preferredTab = TAVERN_TABS.indexOf(view) >= 0 ? view : 'cards'
    if (typeof mainViewSwitcher === 'function') {
      try {
        mainViewSwitcher('plugin')
        return
      } catch (err) {
        if (typeof console !== 'undefined' && console.error) console.error('[tavern] mainView switch', err)
      }
    }
    if (typeof window !== 'undefined' && window && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent('fatiao:open-plugin-page', { detail: { pluginId: 'tavern' } }))
    }
  }

  // ── icons (inline SVG — antd icons are not injected) ──────────────────────

  const svg = (d, size) =>
    h(
      'svg',
      {
        viewBox: '0 0 1024 1024',
        width: size || 14,
        height: size || 14,
        fill: 'currentColor',
        'aria-hidden': true,
        focusable: false,
      },
      h('path', { d }),
    )

  const ICON = {
    cards:
      'M896 128H128a64 64 0 0 0-64 64v640a64 64 0 0 0 64 64h768a64 64 0 0 0 64-64V192a64 64 0 0 0-64-64zm0 128v128H448V256zM320 704a96 96 0 1 1 0-192 96 96 0 0 1 0 192zm448 0H544v-64h224zm0-160H544v-64h224z',
    plus:
      'M482 152h60q8 0 8 8v336h336q8 0 8 8v60q0 8-8 8H550v336q0 8-8 8h-60q-8 0-8-8V552H148q-8 0-8-8v-60q0-8 8-8h336V160q0-8 8-8z',
    upload:
      'M518 312c-3-3-7-4-10-4s-7 1-10 4L360 450c-5 5-5 13 0 18s13 5 18 0l105-105v312c0 7 6 13 13 13s13-6 13-13V363l105 105c5 5 13 5 18 0s5-13 0-18L518 312z M832 640c-7 0-13 6-13 13v128H205V653c0-7-6-13-13-13s-13 6-13 13v141c0 7 6 13 13 13h627c7 0 13-6 13-13V653c0-7-6-13-13-13z',
    download:
      'M518 712c-3 3-7 4-10 4s-7-1-10-4L360 574c-5-5-5-13 0-18s13-5 18 0l105 105V349c0-7 6-13 13-13s13 6 13 13v312l105-105c5-5 13-5 18 0s5 13 0 18L518 712z M832 640c-7 0-13 6-13 13v128H205V653c0-7-6-13-13-13s-13 6-13 13v141c0 7 6 13 13 13h627c7 0 13-6 13-13V653c0-7-6-13-13-13z',
    trash:
      'M360 184h304v-24c0-22-18-40-40-40H400c-22 0-40 18-40 40v24z M192 184h640v64H192z M256 248h512l-24 576H280z M432 336h64v400h-64z M528 336h64v400h-64z',
    save: 'M832 128H256l-96 96v672h704V128zM320 192h384v192H320zm320 640H384V576h256z',
    refresh: 'M512 128a384 384 0 1 0 384 384h-72a312 312 0 1 1-312-312z M512 320l192 192-192 192z',
    worlds:
      'M832 64H192c-17.7 0-32 14.3-32 32v832c0 17.7 14.3 32 32 32h640c17.7 0 32-14.3 32-32V96c0-17.7-14.3-32-32-32zm-260 72h96v209.9L621.5 312 572 347.4V136zm220 752H232V136h280v296.9c0 3.3 1 6.6 3 9.3a15.9 15.9 0 0 0 22.3 3.7l83.8-59.9 81.4 59.4c2.7 2 6 3.1 9.4 3.1 8.8 0 16-7.2 16-16V136h64v752z',
    groups:
      'M704 512a128 128 0 1 0 0-256 128 128 0 0 0 0 256zm-384 0a128 128 0 1 0 0-256 128 128 0 0 0 0 256zm384 64c-85 0-256 43-256 128v96h512v-96c0-85-171-128-256-128zm-384 0c-85 0-256 43-256 128v96h288v-96c0-46 18-87 48-119-24-6-54-9-80-9z',
    preset: 'M192 192h640v64H192zm0 288h640v64H192zm0 288h416v64H192z M736 384l128 160-128 160z',
    bind:
      'M574 450a152 152 0 0 1 0 215l-72 72a152 152 0 1 1-215-215l40-40 46 46-40 40a88 88 0 1 0 125 125l72-72a88 88 0 0 0 0-125zM665 574l40-40a88 88 0 1 0-125-125l-72 72a88 88 0 0 0 0 125l-46 45a152 152 0 0 1 0-215l72-72a152 152 0 1 1 215 215z',
    preview:
      'M512 192C288 192 96 384 32 512c64 128 256 320 480 320s416-192 480-320c-64-128-256-320-480-320zm0 528a208 208 0 1 1 0-416 208 208 0 0 1 0 416zm0-336a128 128 0 1 0 0 256 128 128 0 0 0 0-256z',
    up: 'M512 336 256 592l40 40 216-216 216 216 40-40z',
    down: 'M512 688 256 432l40-40 216 216 216-216 40 40z',
    image:
      'M896 128H128a64 64 0 0 0-64 64v640a64 64 0 0 0 64 64h768a64 64 0 0 0 64-64V192a64 64 0 0 0-64-64zm-32 96v168L672 200zM160 768l192-256 160 192 128-128 224 224v32H160z',
    persona:
      'M512 512a160 160 0 1 0 0-320 160 160 0 0 0 0 320zm0 64c-141 0-384 71-384 212v108h768V788c0-141-243-212-384-212z',
  }
  const icon = (name, size) => svg(ICON[name] || ICON.cards, size)

  // ── antd reach-in helpers ─────────────────────────────────────────────────

  const Btn = antd.Button
  const Text = antd.Typography && antd.Typography.Text ? antd.Typography.Text : 'span'

  // Every icon/action button carries title + aria-label (a11y + tooltip).
  const IconBtn = (props) =>
    h(
      Btn,
      {
        type: props.type || 'text',
        size: props.size || 'small',
        danger: props.danger === true,
        loading: props.loading === true,
        disabled: props.disabled === true,
        onClick: props.onClick,
        title: props.label || '',
        'aria-label': props.label || '',
        style: props.style,
        icon: props.name ? icon(props.name, props.iconSize) : undefined,
      },
      props.children,
    )

  // Modal / message access without a hard dependency on antd v5's App context.
  // antd.App.useApp() IS a hook, so it must run at the top level here, never
  // inside the memo callback (Rules of Hooks). The returned object is memoized
  // through a ref so it stays referentially stable across renders — list
  // components depend on it inside useCallback/useEffect deps, and a fresh
  // object per render would re-create their loaders and loop forever.
  const useUi = () => {
    const app = antd.App && typeof antd.App.useApp === 'function' ? antd.App.useApp() : null
    const message = (app && app.message) || antd.message || null
    const modal = (app && app.modal) || antd.Modal || null
    const ref = React.useRef(null)
    if (!ref.current || ref.current.message !== message || ref.current.modal !== modal) {
      ref.current = {
        message: message,
        modal: modal,
        ok: (text) => message && message.success && message.success(text),
        err: (text) => message && message.error && message.error(text),
        warn: (text) => message && message.warning && message.warning(text),
        info: (text) => message && message.info && message.info(text),
        // Confirm through antd when present; a stub host (author-time dry-run)
        // runs the action straight away rather than dead-ending without a dialog.
        confirm: (opts, onOk) => {
          if (modal && typeof modal.confirm === 'function') {
            modal.confirm(Object.assign({ centered: true }, opts, { onOk: onOk }))
          } else {
            onOk()
          }
        },
      }
    }
    return ref.current
  }

  // One labelled field: label row (with optional extra), control, optional hint.
  const Field = (props) =>
    h(
      'div',
      { style: Object.assign({ marginBottom: 10 }, props.style) },
      props.label
        ? h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 } },
            h(Text, { type: 'secondary', style: { fontSize: 12 } }, props.label),
            props.extra || null,
          )
        : null,
      props.children,
      props.hint
        ? h(Text, { type: 'secondary', style: { fontSize: 11, display: 'block', marginTop: 3 } }, props.hint)
        : null,
    )

  // Plain text empty state — never antd's default illustration (`image={null}`
  // still falls through to it: antd does `image ?? contextImage ?? defaultEmptyImg`).
  const Empty = (props) =>
    antd.Empty && props.image
      ? h(antd.Empty, {
          description: props.text,
          image: props.image,
          style: Object.assign(props.tight ? { marginTop: 12 } : { marginTop: 32 }, props.style),
        })
      : h(
          'div',
          {
            style: Object.assign(
              {
                opacity: 0.55,
                textAlign: 'center',
                fontSize: 12,
                padding: props.tight ? '6px 8px' : '24px 8px',
              },
              props.style,
            ),
          },
          props.text,
        )

  const Spin = () => (antd.Spin ? h(antd.Spin, { size: 'small' }) : h('span', null, '...'))

  const Alert = (props) =>
    antd.Alert
      ? h(antd.Alert, { type: props.type || 'error', showIcon: true, message: props.text, style: props.style })
      : h('div', { style: { color: '#c0392b' } }, props.text)

  const Chip = (props) =>
    antd.Tag
      ? h(antd.Tag, { color: props.color, style: { marginRight: 0 } }, props.children)
      : h('span', null, props.children)

  const Two = (props) =>
    antd.Space
      ? h(antd.Space, { size: 6, wrap: true }, props.children)
      : h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } }, props.children)

  const Col = (props) =>
    h('div', { style: Object.assign({ display: 'flex', flexDirection: 'column', minWidth: 0 }, props.style) }, props.children)

  const Row = (props) =>
    h(
      'div',
      {
        style: Object.assign(
          { display: 'flex', alignItems: props.align || 'center', gap: 6, minWidth: 0, flexWrap: 'wrap' },
          props.style,
        ),
      },
      props.children,
    )

  // small numeric input used by the world-book / preset / group editors
  const NumIn = (props) =>
    h(antd.InputNumber, {
      size: 'small',
      value: props.value,
      min: props.min,
      max: props.max,
      step: props.step,
      disabled: props.disabled,
      style: Object.assign({ width: 90 }, props.style),
      onChange: props.onChange,
      'aria-label': props.label,
      title: props.label,
    })

  const Check = (props) =>
    h(
      antd.Checkbox,
      {
        checked: props.checked === true,
        disabled: props.disabled === true,
        onChange: (e) => props.onChange(!!(e && e.target ? e.target.checked : e)),
      },
      props.children,
    )

  const SelectIn = (props) =>
    h(antd.Select, {
      size: props.size || 'small',
      value: props.value,
      options: props.options,
      mode: props.mode,
      allowClear: props.allowClear,
      showSearch: props.showSearch,
      style: Object.assign({ minWidth: 120 }, props.style),
      placeholder: props.placeholder,
      onChange: props.onChange,
      'aria-label': props.placeholder || props.label,
      title: props.placeholder || props.label,
    })

  // ── card / world / group value normalizers ────────────────────────────────

  // Cards arrive as an envelope, a bare CardData, or a wrapper around either.
  const cardData = (raw) => {
    let o = raw
    if (isObj(o) && isObj(o.card)) o = o.card
    if (isObj(o) && isObj(o.data)) o = o.data
    return isObj(o) ? o : {}
  }
  const isEnvelope = (o) => isObj(o) && isObj(o.data)

  // Avatar data URL. getCard answers {id, card, name, hasAvatar, avatarBase64}
  // — the bytes are base64 PNG with no data: prefix (library.js getCard). The
  // list rows carry only hasAvatar, so a list avatar needs a getCard per row;
  // the list uses an initial badge instead and only the editor shows the image.
  const cardSrc = (raw) => {
    const o = isObj(raw) ? raw : {}
    const inner = isObj(o.card) ? o.card : {}
    for (const c of [o.avatarBase64, inner.avatarBase64]) {
      const s = typeof c === 'string' ? c.trim() : ''
      if (s) return 'data:image/png;base64,' + s.replace(/\s+/g, '')
    }
    return ''
  }

  // A world book's entries: an array from normalizeBook, tolerated as the
  // SillyTavern uid-keyed object for a book written by another tool.
  const worldEntries = (book) => {
    const raw = isObj(book) ? book.entries : null
    if (Array.isArray(raw)) return raw
    if (isObj(raw)) return Object.keys(raw).map((k) => raw[k])
    return []
  }

  const cardRows = (v) => asList(v, 'cards', 'items', 'list')
  const worldRows = (v) => asList(v, 'worlds', 'items', 'list', 'books')
  const groupRows = (v) => asList(v, 'groups', 'items', 'list')
  const presetRows = (v) => asList(v, 'presets', 'items', 'list')
  const personaRows = (v) => asList(v, 'personas', 'items', 'list')

  const POSITIONS = ['before_char', 'after_char', 'before_an', 'after_an', 'at_depth', 'before_em', 'after_em', 'outlet']
  const ROLES = ['system', 'user', 'assistant']
  const REPLY_MODES = ['natural', 'list', 'pooled', 'manual']

  const posOptions = () =>
    POSITIONS.map((p, i) => ({ value: i, label: tk('pos.' + p, p) }))
  const roleOptions = () => ROLES.map((r, i) => ({ value: i, label: tk('role.' + r, r) }))
  const modeOptions = () =>
    REPLY_MODES.map((m) => ({ value: m, label: tk('groups.replyMode.' + m, m) }))

  const EMPTY_ENTRY = {
    uid: 0,
    key: [],
    keysecondary: [],
    comment: '',
    content: '',
    constant: false,
    disable: false,
    selective: false,
    selectiveLogic: 0,
    order: 100,
    position: 0,
    depth: 4,
    role: 0,
    excludeRecursion: false,
    preventRecursion: false,
    delayUntilRecursion: 0,
    probability: 100,
    useProbability: false,
    group: [],
    groupOverride: false,
    groupWeight: 100,
    useGroupScoring: null,
    scanDepth: null,
    caseSensitive: null,
    matchWholeWords: null,
    triggers: [],
    characterFilter: { names: [], tags: [], isExclude: false },
    useRegex: false,
    outletName: '',
  }

  const parseList = (v) =>
    str(v)
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== '')
  const listText = (v) => (Array.isArray(v) ? v.map(str).join(', ') : str(v))

  // A binding is one entry of the map getBindings() returns (it takes no args
  // and answers the whole { sessionId: Binding } record — library.js
  // readBindings). Binding = { cardId?, groupId?, personaName?,
  // personaDescription?, presetId?, worldIds?, overrides? }.
  const bindingFor = (map, sessionId) => {
    if (!isObj(map) || !sessionId) return {}
    return bindingPayload(map[sessionId])
  }
  const bindingPayload = (b) => {
    const o = isObj(b) ? b : {}
    const worlds = Array.isArray(o.worldIds) ? o.worldIds.map(str).filter((x) => x !== '') : []
    return {
      cardId: str(o.cardId) || undefined,
      groupId: str(o.groupId) || undefined,
      presetId: str(o.presetId) || undefined,
      personaName: str(o.personaName),
      personaDescription: str(o.personaDescription),
      worldIds: worlds,
      overrides: isObj(o.overrides) ? o.overrides : {},
    }
  }
  // Everything bind() needs to keep the rest of a binding intact while changing
  // one field (bind() only writes the keys it is handed).
  const bindArgs = (b, extra) => {
    const o = bindingPayload(b)
    const out = {
      cardId: o.cardId,
      groupId: o.groupId,
      personaName: o.personaName,
      personaDescription: o.personaDescription,
      presetId: o.presetId,
      worldIds: o.worldIds,
    }
    return Object.assign(out, extra || {})
  }

  // ── hidden file input → base64 → importCardData ───────────────────────────

  // Reads one picked file into base64 and hands it to the pack backend. The
  // backend has a method per kind (importCardData / importWorld), each taking
  // { base64, filename }. The <input> stays local to the component that owns
  // the button, so the card and world importers never fight over one node.
  const useFileImport = (kind, onImported, ui) => {
    const inputRef = React.useRef(null)
    const [busy, setBusy] = React.useState(false)

    const open = React.useCallback(() => {
      const node = inputRef.current
      if (node && typeof node.click === 'function') node.click()
    }, [])

    const onFile = React.useCallback(
      (e) => {
        const ev = e && e.target ? e.target : {}
        const file = ev.files && ev.files[0] ? ev.files[0] : null
        if (!file) return
        const name = str(file.name)
        const finish = () => {
          if (ev.target) ev.target.value = ''
        }
        if (typeof FileReader === 'undefined') {
          ui.err(errText('import', new Error('FileReader unavailable')))
          finish()
          return
        }
        const readOne = (base64) => {
          setBusy(true)
          call(kind === 'world' ? 'importWorld' : 'importCardData', { base64: base64, filename: name })
            .then((res) => {
              const o = isObj(res) ? res : {}
              if (o.warning) ui.warn(str(o.warning))
              if (onImported) onImported(res, name)
            })
            .catch((err) => ui.err(errText('import', err)))
            .then(() => {
              setBusy(false)
              finish()
            })
        }
        const reader = new FileReader()
        reader.onload = () => readOne(str(reader.result).replace(/^data:[^,]*,/, ''))
        reader.onerror = () => {
          ui.err(errText('import', reader.error))
          finish()
        }
        try {
          reader.readAsDataURL(file)
        } catch (err) {
          ui.err(errText('import', err))
          finish()
        }
      },
      [kind, onImported, ui],
    )

    return {
      open,
      busy,
      input: h('input', {
        type: 'file',
        ref: inputRef,
        style: { display: 'none' },
        accept: kind === 'world' ? '.json' : '.png,.json,.charx,.zip',
        'aria-hidden': true,
        tabIndex: -1,
        onChange: onFile,
      }),
    }
  }

  // ── left column: card list ────────────────────────────────────────────────

  const CardList = (props) => {
    const { cards, selectedId, search, onSearch, onSelect, onNew, onDelete, onImported } = props
    const ui = useUi()
    const importer = useFileImport('card', onImported, ui)
    const q = str(search).trim().toLowerCase()
    const rows = cards.filter((c) => {
      if (!q) return true
      const o = cardData(c)
      const hay = (nameOf(c) || str(o.name) || '') + ' ' + arr(o.tags).join(' ')
      return hay.toLowerCase().indexOf(q) >= 0
    })

    const items = rows.map((c) => {
      const id = idOf(c) || nameOf(c)
      const o = cardData(c)
      const name = nameOf(c) || str(o.name) || id
      const src = cardSrc(c)
      const active = id === selectedId
      return h(
        'div',
        {
          key: id || name,
          className: 'ft-tavern-card-row' + (active ? ' active' : ''),
          role: 'button',
          tabIndex: 0,
          title: name,
          'aria-label': name,
          onClick: () => onSelect(id),
          onKeyDown: (e) => {
            if (e && (e.key === 'Enter' || e.key === ' ')) {
              if (e.preventDefault) e.preventDefault()
              onSelect(id)
            }
          },
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '6px 8px',
            cursor: 'pointer',
            background: active ? 'var(--ft-accent-soft, rgba(31,111,229,.12))' : 'transparent',
            borderBottom: '1px solid var(--ft-border, rgba(128,128,128,.14))',
          },
        },
        src
          ? h('img', {
              src: src,
              alt: '',
              width: 28,
              height: 28,
              style: { borderRadius: '50%', objectFit: 'cover', flex: '0 0 auto' },
            })
          : h(
              'span',
              {
                style: {
                  width: 28,
                  height: 28,
                  borderRadius: '50%',
                  flex: '0 0 auto',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  background: 'var(--ft-bg-muted, rgba(128,128,128,.18))',
                },
              },
              icon('persona', 14),
            ),
        h(Col, { style: { flex: 1 } },
          h(
            'div',
            { style: { fontSize: 13, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } },
            name,
          ),
          arr(o.tags).length
            ? h(
                'div',
                {
                  style: {
                    fontSize: 11,
                    opacity: 0.6,
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  },
                },
                arr(o.tags).slice(0, 3).join(' · '),
              )
            : null,
        ),
        h(IconBtn, {
          name: 'trash',
          danger: true,
          label: tk('common.delete', 'Delete'),
          onClick: (e) => {
            if (e && e.stopPropagation) e.stopPropagation()
            onDelete(c)
          },
        }),
      )
    })

    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 } },
      h(
        Row,
        { style: { padding: '8px 8px 4px' } },
        h(Text, { strong: true, style: { fontSize: 13, flex: 1, minWidth: 0 } }, tk('cards', 'Character cards')),
        h(IconBtn, { name: 'plus', label: tk('cards.new', 'New card'), onClick: onNew }),
        h(IconBtn, {
          name: 'upload',
          label: tk('cards.import', 'Import'),
          loading: importer.busy,
          onClick: importer.open,
        }),
      ),
      h(
        'div',
        { style: { padding: '0 8px 6px' } },
        h(antd.Input, {
          size: 'small',
          allowClear: true,
          value: search,
          placeholder: tk('cards.search', 'Search cards'),
          onChange: (e) => onSearch(e && e.target ? e.target.value : ''),
          'aria-label': tk('cards.search', 'Search cards'),
        }),
      ),
      h(
        'div',
        { style: { flex: 1, overflow: 'auto', minHeight: 0 } },
        rows.length === 0
          ? h(Empty, { text: tk('cards.empty', 'No character cards yet - import one to start'), tight: true })
          : items,
      ),
      importer.input,
    )
  }

  // ── middle column: card editor ────────────────────────────────────────────

  const CardEditor = (props) => {
    const { raw, cardId, onSaved, onDelete, onExport } = props
    const ui = useUi()
    const avatarRef = React.useRef(null)
    const [draft, setDraft] = React.useState({})
    const [tags, setTags] = React.useState([])
    const [alts, setAlts] = React.useState([])
    const [saving, setSaving] = React.useState(false)
    const [dirty, setDirty] = React.useState(false)
    const [avatarBust, setAvatarBust] = React.useState(0)

    // Seed (and re-seed when a different card loads) from the loaded card.
    const seed = React.useCallback(() => {
      const d = cardData(raw)
      setDraft({
        name: str(d.name),
        description: str(d.description),
        personality: str(d.personality),
        scenario: str(d.scenario),
        first_mes: str(d.first_mes),
        mes_example: str(d.mes_example),
        system_prompt: str(d.system_prompt),
        post_history_instructions: str(d.post_history_instructions),
        creator_notes: str(d.creator_notes),
      })
      setTags(arr(d.tags).map(str))
      setAlts(arr(d.alternate_greetings).map(str))
      setDirty(false)
    }, [raw])

    React.useEffect(() => {
      seed()
      setAvatarBust(0)
    }, [cardId, raw, seed])

    const setField = (key) => (e) => {
      const v = e && e.target ? e.target.value : e
      setDraft((prev) => Object.assign({}, prev, { [key]: v }))
      setDirty(true)
    }

    const save = () => {
      const name = str(draft.name).trim()
      if (!name) {
        ui.warn(tk('err.nameRequired', 'Name is required'))
        return
      }
      setSaving(true)
      const data = cardData(raw)
      const merged = Object.assign({}, data, {
        name: name,
        description: str(draft.description),
        personality: str(draft.personality),
        scenario: str(draft.scenario),
        first_mes: str(draft.first_mes),
        mes_example: str(draft.mes_example),
        system_prompt: str(draft.system_prompt),
        post_history_instructions: str(draft.post_history_instructions),
        creator_notes: str(draft.creator_notes),
        tags: arr(tags).map(str).filter((x) => x.trim() !== ''),
        alternate_greetings: arr(alts).map(str).filter((x) => x.trim() !== ''),
      })
      // Preserve the envelope the backend handed us (spec + any field this form
      // does not edit); a bare CardData is promoted to a V2 envelope.
      const out = isEnvelope(raw)
        ? Object.assign({}, raw, { data: merged })
        : { spec: 'chara_card_v2', spec_version: '2.0', data: merged }
      const args = { card: out, name: name }
      if (cardId) args.id = cardId
      call('saveCard', args)
        .then((res) => {
          ui.ok(tk('common.save', 'Save'))
          setDirty(false)
          const newId = idOf(res) || (isObj(res) && isObj(res.card) ? idOf(res.card) : '')
          if (onSaved) onSaved(newId || cardId)
        })
        .catch((err) => ui.err(errText('save', err)))
        .then(() => setSaving(false))
    }

    const pickAvatar = (e) => {
      const ev = e && e.target ? e.target : {}
      const file = ev.files && ev.files[0] ? ev.files[0] : null
      const done = () => {
        if (ev.target) ev.target.value = ''
      }
      if (!file || !cardId) {
        done()
        return
      }
      if (typeof FileReader === 'undefined') {
        done()
        return
      }
      const reader = new FileReader()
      reader.onload = () => {
        const base64 = str(reader.result).replace(/^data:[^,]*,/, '')
        call('saveCard', {
          id: cardId,
          card: isEnvelope(raw) ? raw : { spec: 'chara_card_v2', spec_version: '2.0', data: cardData(raw) },
          avatarPngBase64: base64,
        })
          .then(() => {
            ui.ok(tk('cards.avatar', 'Avatar'))
            setAvatarBust((n) => n + 1)
            if (onSaved) onSaved(cardId)
          })
          .catch((err) => ui.err(errText('save', err)))
          .then(done)
      }
      reader.onerror = () => {
        ui.err(errText('save', reader.error))
        done()
      }
      try {
        reader.readAsDataURL(file)
      } catch (err) {
        ui.err(errText('save', err))
        done()
      }
    }

    const srcBase = cardSrc(raw)
    const src = srcBase ? srcBase + (srcBase.indexOf('?') >= 0 ? '&' : '?') + 'v=' + avatarBust : ''
    const name = str(draft.name) || nameOf(raw) || cardId || ''
    const area = (key, label, rows) =>
      h(Field, { key: key, label: label },
        h(antd.Input.TextArea, {
          value: str(draft[key]),
          autoSize: { minRows: rows, maxRows: 20 },
          onChange: setField(key),
          'aria-label': label,
        }))

    const exportNode =
      antd.Dropdown && !antd.Dropdown.__isStub
        ? h(
            antd.Dropdown,
            {
              trigger: ['click'],
              disabled: !cardId,
              menu: {
                items: [
                  { key: 'json', label: tk('cards.exportJson', 'Export JSON') },
                  { key: 'png', label: tk('cards.exportPng', 'Export PNG') },
                  { key: 'charx', label: tk('cards.exportCharx', 'Export charx') },
                ],
                onClick: (info) => onExport(cardId, info && info.key),
              },
            },
            h(IconBtn, { name: 'download', label: tk('cards.export', 'Export'), disabled: !cardId }),
          )
        : h(IconBtn, {
            name: 'download',
            label: tk('cards.export', 'Export'),
            disabled: !cardId,
            onClick: () => onExport(cardId, 'json'),
          })

    return h(
      Col,
      { style: { height: '100%' } },
      h(
        Row,
        { style: { paddingBottom: 8 } },
        h(
          Text,
          { strong: true, style: { fontSize: 13, flex: 1, minWidth: 0 } },
          cardId ? tk('cards.editTitle', 'Edit character card') : tk('cards.createTitle', 'New character card'),
        ),
        h(
          Btn,
          {
            size: 'small',
            type: 'primary',
            loading: saving,
            disabled: !dirty,
            icon: icon('save'),
            onClick: save,
            title: tk('common.save', 'Save'),
            'aria-label': tk('common.save', 'Save'),
          },
          tk('common.save', 'Save'),
        ),
        exportNode,
        h(IconBtn, {
          name: 'trash',
          danger: true,
          disabled: !cardId,
          label: tk('cards.delete', 'Delete'),
          onClick: () =>
            onDelete({
              id: cardId,
              name: name,
              confirmText: tk('cards.deleteConfirm', 'Delete this character card?'),
            }),
        }),
      ),
      h(
        'div',
        { style: { flex: 1, overflow: 'auto', minHeight: 0, paddingRight: 4 } },
        h(
          Row,
          { align: 'flex-start', style: { marginBottom: 10, gap: 12, flexWrap: 'nowrap' } },
          src
            ? h('img', {
                src: src,
                alt: '',
                width: 72,
                height: 72,
                style: { borderRadius: 8, objectFit: 'cover', flex: '0 0 auto' },
              })
            : h(
                'div',
                {
                  style: {
                    width: 72,
                    height: 72,
                    borderRadius: 8,
                    flex: '0 0 auto',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    background: 'var(--ft-bg-muted, rgba(128,128,128,.18))',
                  },
                },
                icon('image', 24),
              ),
          h(Col, { style: { flex: 1 } },
            h(
              Field,
              { label: tk('cards.avatar', 'Avatar') },
              h(
                Two,
                null,
                h(
                  Btn,
                  {
                    size: 'small',
                    icon: icon('upload'),
                    disabled: !cardId,
                    onClick: () => {
                      const node = avatarRef.current
                      if (node && typeof node.click === 'function') node.click()
                    },
                    title: tk('cards.avatarPick', 'Upload avatar'),
                    'aria-label': tk('cards.avatarPick', 'Upload avatar'),
                  },
                  tk('cards.avatarPick', 'Upload avatar'),
                ),
              ),
            ),
            h(
              Field,
              { label: tk('cards.name', 'Name') },
              h(antd.Input, {
                value: str(draft.name),
                placeholder: tk('cards.namePlaceholder', 'Character name'),
                onChange: setField('name'),
                'aria-label': tk('cards.name', 'Name'),
              }),
            ),
            h(
              Field,
              { label: tk('cards.tags', 'Tags') },
              h(antd.Select, {
                mode: 'tags',
                size: 'small',
                style: { width: '100%' },
                value: tags,
                placeholder: tk('cards.tags', 'Tags'),
                onChange: (v) => {
                  setTags(arr(v).map(str))
                  setDirty(true)
                },
                'aria-label': tk('cards.tags', 'Tags'),
              }),
            ),
          ),
        ),
        area('description', tk('cards.description', 'Description'), 3),
        area('personality', tk('cards.personality', 'Personality'), 2),
        area('scenario', tk('cards.scenario', 'Scenario'), 2),
        area('first_mes', tk('cards.greeting', 'Greeting'), 4),
        h(
          Field,
          { label: tk('cards.altGreetings', 'Alternate greetings') },
          h(antd.Select, {
            mode: 'tags',
            size: 'small',
            style: { width: '100%' },
            value: alts,
            placeholder: tk('cards.altGreetings', 'Alternate greetings'),
            onChange: (v) => {
              setAlts(arr(v).map(str))
              setDirty(true)
            },
            'aria-label': tk('cards.altGreetings', 'Alternate greetings'),
          }),
        ),
        area('mes_example', tk('cards.detail', 'Example dialogue'), 4),
        area('system_prompt', tk('cards.systemPrompt', 'System prompt'), 3),
        area('post_history_instructions', tk('cards.postHistory', 'Post-history instructions'), 3),
        area('creator_notes', tk('cards.creatorNotes', 'Creator notes'), 2),
        h('input', {
          type: 'file',
          ref: avatarRef,
          accept: 'image/png',
          style: { display: 'none' },
          'aria-hidden': true,
          tabIndex: -1,
          onChange: pickAvatar,
        }),
      ),
    )
  }

  // ── worlds tab ────────────────────────────────────────────────────────────

  const WorldsTab = (props) => {
    const { sessionId, bindings, onBindings, onChanged } = props
    const ui = useUi()
    const loadRef = React.useRef(null)
    const importer = useFileImport('world', () => (loadRef.current ? loadRef.current() : undefined), ui)
    const [worlds, setWorlds] = React.useState([])
    const [selectedId, setSelectedId] = React.useState(null)
    const [book, setBook] = React.useState(null)
    const [entryIndex, setEntryIndex] = React.useState(0)
    const [loading, setLoading] = React.useState(true)
    const [saving, setSaving] = React.useState(false)
    const [dirty, setDirty] = React.useState(false)

    const load = React.useCallback(() => {
      setLoading(true)
      return call('listWorlds', {})
        .then((res) => {
          const list = worldRows(res)
          setWorlds(list)
          setSelectedId((cur) => (cur && list.some((w) => idOf(w) === cur) ? cur : idOf(list[0]) || null))
        })
        .catch((err) => ui.err(errText('load', err)))
        .then(() => setLoading(false))
      // `load` is recreated per render only when ui changes; the hook body is
      // stable enough for the effect below (useUi returns a fresh object).
    }, [ui])

    loadRef.current = load

    React.useEffect(() => {
      load()
    }, [load])

    React.useEffect(() => {
      if (!selectedId) {
        setBook(null)
        return undefined
      }
      let alive = true
      call('getWorld', { id: selectedId })
        .then((res) => {
          if (!alive) return
          const b = isObj(res) && isObj(res.book) ? res.book : isObj(res) && isObj(res.world) ? res.world : res
          setBook(isObj(b) ? b : null)
          setEntryIndex(0)
          setDirty(false)
        })
        .catch((err) => {
          if (alive) ui.err(errText('load', err))
        })
      return () => {
        alive = false
      }
    }, [selectedId, ui])

    const attachedIds = arr(bindings && bindings.worldIds).map(str)
    const worldId = selectedId
    // entries come back as an array (normalizeBook), but a book written by an
    // older tool could carry the SillyTavern uid-keyed object; normalize so the
    // editor always walks an array.
    const entries = worldEntries(book)
    const entry = entries.length ? entries[Math.min(entryIndex, entries.length - 1)] : null
    const isAttached = !!worldId && attachedIds.indexOf(worldId) >= 0

    const patchBook = (patch) => {
      if (!book) return
      setBook(Object.assign({}, book, patch))
      setDirty(true)
    }
    const patchEntry = (patch) => {
      if (!book || !entry) return
      const next = entries.map((e, i) => (i === entryIndex ? Object.assign({}, e, patch) : e))
      patchBook({ entries: next })
    }
    const addWorld = () => {
      // saveWorld slugs the id from the name, so a fresh book needs a distinct
      // starter name or it would overwrite an existing one.
      const seed = tk('worlds.newName', 'New world book') + ' ' + String(Date.now()).slice(-4)
      call('saveWorld', {
        book: { name: seed, description: '', entries: [] },
      })
        .then((res) => {
          const id = idOf(res) || (isObj(res) && isObj(res.world) ? idOf(res.world) : '')
          if (onChanged) onChanged()
          return load().then(() => {
            if (id) setSelectedId(id)
          })
        })
        .catch((err) => ui.err(errText('save', err)))
    }
    const deleteWorld = () => {
      if (!worldId) return
      ui.confirm(
        {
          title: tk('worlds.deleteConfirm', 'Delete this world book?'),
          content: str(book && book.name) || worldId,
          okText: tk('common.delete', 'Delete'),
          cancelText: tk('common.cancel', 'Cancel'),
          okButtonProps: { danger: true },
        },
        () => {
          call('deleteWorld', { id: worldId })
            .then(() => {
              if (onChanged) onChanged()
              return load()
            })
            .catch((err) => ui.err(errText('delete', err)))
        },
      )
    }
    const toggleAttach = () => {
      if (!worldId || !sessionId) {
        if (!sessionId) ui.warn(tk('err.noSession', 'No session to bind to'))
        return
      }
      const next = isAttached ? attachedIds.filter((x) => x !== worldId) : attachedIds.concat([worldId])
      const payload = bindingPayload(bindings)
      payload.worldIds = next
      call('bind', Object.assign({ sessionId: sessionId }, payload))
        .then((res) => onBindings && onBindings(res))
        .catch((err) => ui.err(errText('bind', err)))
    }
    const saveBook = () => {
      if (!book) return
      const name = str(book.name).trim()
      if (!name) {
        ui.warn(tk('err.nameRequired', 'Name is required'))
        return
      }
      setSaving(true)
      // saveWorld reads args.book (or args.world) and args.id (library.js).
      const args = { book: Object.assign({}, book, { name: name }), name: name }
      if (worldId) args.id = worldId
      call('saveWorld', args)
        .then((res) => {
          ui.ok(tk('common.save', 'Save'))
          setDirty(false)
          const id = idOf(res) || (isObj(res) && isObj(res.world) ? idOf(res.world) : '')
          if (onChanged) onChanged()
          return load().then(() => {
            if (id) setSelectedId(id)
          })
        })
        .catch((err) => ui.err(errText('save', err)))
        .then(() => setSaving(false))
    }
    const addEntry = () => {
      if (!book) return
      patchBook({ entries: entries.concat([Object.assign({}, EMPTY_ENTRY, { uid: entries.length })]) })
      setEntryIndex(entries.length)
    }
    const removeEntry = () => {
      if (!book || !entry) return
      patchBook({ entries: entries.filter((e, i) => i !== entryIndex) })
      setEntryIndex(0)
    }

    const listCol = h(
      Col,
      { style: { width: 168, flex: '0 0 auto', height: '100%' } },
      h(
        Row,
        { style: { paddingBottom: 6 } },
        h(Text, { strong: true, style: { fontSize: 12, flex: 1 } }, tk('worlds', 'World books')),
        h(IconBtn, { name: 'plus', label: tk('worlds.new', 'New world book'), onClick: addWorld }),
        h(IconBtn, {
          name: 'upload',
          label: tk('worlds.import', 'Import world book'),
          loading: importer.busy,
          onClick: importer.open,
        }),
      ),
      h(
        'div',
        { style: { overflow: 'auto', minHeight: 0, flex: 1 } },
        loading && worlds.length === 0
          ? h(Spin, null)
          : worlds.length === 0
            ? h(Empty, { text: tk('worlds.empty', 'No world books yet'), tight: true })
            : worlds.map((w) => {
                const id = idOf(w)
                const label = nameOf(w) || id
                const count = num(w.entryCount, -1)
                const active = id === selectedId
                return h(
                  Row,
                  {
                    key: id || label,
                    style: {
                      padding: '5px 6px',
                      cursor: 'pointer',
                      fontSize: 12,
                      flexWrap: 'nowrap',
                      background: active ? 'var(--ft-accent-soft, rgba(31,111,229,.12))' : 'transparent',
                    },
                    role: 'button',
                    tabIndex: 0,
                    title: label,
                    'aria-label': label,
                    onClick: () => setSelectedId(id),
                    onKeyDown: (e) => {
                      if (e && (e.key === 'Enter' || e.key === ' ')) {
                        if (e.preventDefault) e.preventDefault()
                        setSelectedId(id)
                      }
                    },
                  },
                  h(
                    'span',
                    {
                      style: {
                        flex: 1,
                        minWidth: 0,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      },
                    },
                    label,
                  ),
                  count >= 0
                    ? h(Text, { type: 'secondary', style: { fontSize: 11 } }, String(count))
                    : null,
                  attachedIds.indexOf(id) >= 0 ? h(Chip, { color: 'blue' }, tk('worlds.attached', 'Attached')) : null,
                )
              }),
      ),
      importer.input,
    )

    let detail = null
    if (!book) {
      detail = h(Col, { style: { flex: 1, alignItems: 'center', justifyContent: 'center' } },
        h(Empty, { text: tk('worlds.empty', 'No world books yet') }))
    } else {
      const entryFields = entry
        ? [
            h(Field, { key: 'comment', label: tk('worlds.comment', 'Title') },
              h(antd.Input, {
                size: 'small',
                value: str(entry.comment),
                onChange: (e) => patchEntry({ comment: e && e.target ? e.target.value : '' }),
                'aria-label': tk('worlds.comment', 'Title'),
              })),
            h(Field, {
              key: 'key',
              label: tk('worlds.key', 'Keywords'),
              hint: tk('worlds.keyHint', 'Comma separated; empty means this entry never triggers'),
            },
              h(antd.Input, {
                size: 'small',
                value: listText(entry.key),
                onChange: (e) => patchEntry({ key: parseList(e && e.target ? e.target.value : '') }),
                'aria-label': tk('worlds.key', 'Keywords'),
              })),
            h(Field, { key: 'keysec', label: tk('worlds.keysecondary', 'Secondary keywords') },
              h(antd.Input, {
                size: 'small',
                value: listText(entry.keysecondary),
                onChange: (e) => patchEntry({ keysecondary: parseList(e && e.target ? e.target.value : '') }),
                'aria-label': tk('worlds.keysecondary', 'Secondary keywords'),
              })),
            h(Field, { key: 'content', label: tk('worlds.content', 'Content') },
              h(antd.Input.TextArea, {
                value: str(entry.content),
                autoSize: { minRows: 4, maxRows: 12 },
                onChange: (e) => patchEntry({ content: e && e.target ? e.target.value : '' }),
                'aria-label': tk('worlds.content', 'Content'),
              })),
            h(Row, { key: 'flags', style: { gap: 12 } },
              h(Check, {
                checked: entry.constant === true,
                onChange: (v) => patchEntry({ constant: v }),
              }, tk('worlds.constant', 'Always on')),
              h(Check, {
                checked: entry.disable === true,
                onChange: (v) => patchEntry({ disable: v }),
              }, tk('worlds.disable', 'Disabled')),
              h(Check, {
                checked: entry.selective === true,
                onChange: (v) => patchEntry({ selective: v }),
              }, tk('worlds.selective', 'Secondary keys required')),
              h(Check, {
                checked: entry.useRegex === true,
                onChange: (v) => patchEntry({ useRegex: v }),
              }, tk('worlds.useRegex', 'Regex keys'))),
            h(Field, {
              key: 'pos',
              label: tk('worlds.position', 'Position'),
              style: { marginBottom: 4 },
            },
              h(Row, { style: { gap: 10, flexWrap: 'nowrap' } },
                h(SelectIn, {
                  value: num(entry.position, 0),
                  options: posOptions(),
                  style: { minWidth: 150 },
                  onChange: (v) => patchEntry({ position: num(v, 0) }),
                }),
                h(Field, { label: tk('worlds.role', 'Role') },
                  h(SelectIn, {
                    value: num(entry.role, 0),
                    options: roleOptions(),
                    style: { minWidth: 120 },
                    onChange: (v) => patchEntry({ role: num(v, 0) }),
                  })))),
            h(Row, { key: 'nums', style: { gap: 10 } },
              h(Field, { label: tk('worlds.order', 'Order') },
                h(NumIn, {
                  value: num(entry.order, 100),
                  label: tk('worlds.order', 'Order'),
                  onChange: (v) => patchEntry({ order: num(v, 100) }),
                })),
              h(Field, { label: tk('worlds.depth', 'Depth') },
                h(NumIn, {
                  value: num(entry.depth, 4),
                  min: 0,
                  label: tk('worlds.depth', 'Depth'),
                  onChange: (v) => patchEntry({ depth: Math.max(0, num(v, 4)) }),
                })),
              h(Field, { label: tk('worlds.probability', 'Probability %') },
                h(NumIn, {
                  value: num(entry.probability, 100),
                  min: 0,
                  max: 100,
                  label: tk('worlds.probability', 'Probability %'),
                  onChange: (v) => patchEntry({ probability: Math.min(100, Math.max(0, num(v, 100))) }),
                })),
              h(Check, {
                checked: entry.useProbability === true,
                onChange: (v) => patchEntry({ useProbability: v }),
              }, tk('worlds.useProbability', 'Use probability'))),
          ]
        : []

      detail = h(
        Col,
        { style: { flex: 1, height: '100%' } },
        h(
          Row,
          { style: { paddingBottom: 6 } },
          h(antd.Input, {
            size: 'small',
            style: { width: 190 },
            value: str(book.name),
            placeholder: tk('worlds.namePlaceholder', 'World book name'),
            onChange: (e) => patchBook({ name: e && e.target ? e.target.value : '' }),
            'aria-label': tk('worlds.namePlaceholder', 'World book name'),
          }),
          h(
            Btn,
            {
              size: 'small',
              type: 'primary',
              loading: saving,
              disabled: !dirty,
              onClick: saveBook,
              title: tk('common.save', 'Save'),
              'aria-label': tk('common.save', 'Save'),
            },
            tk('common.save', 'Save'),
          ),
          h(
            Btn,
            {
              size: 'small',
              disabled: !sessionId,
              onClick: toggleAttach,
              title: isAttached ? tk('worlds.detach', 'Detach from session') : tk('worlds.attach', 'Attach to session'),
              'aria-label': isAttached ? tk('worlds.detach', 'Detach') : tk('worlds.attach', 'Attach'),
            },
            isAttached ? tk('worlds.detach', 'Detach') : tk('worlds.attach', 'Attach'),
          ),
          h(IconBtn, { name: 'trash', danger: true, label: tk('worlds.delete', 'Delete world book'), onClick: deleteWorld }),
          h(Text, { type: 'secondary', style: { fontSize: 11 } }, tk('worlds.entries', 'Entries') + ': ' + entries.length),
          h(IconBtn, { name: 'plus', label: tk('worlds.entryNew', 'New entry'), onClick: addEntry }),
          h(IconBtn, {
            name: 'trash',
            danger: true,
            disabled: !entry,
            label: tk('worlds.entryDelete', 'Delete entry'),
            onClick: removeEntry,
          }),
        ),
        h(
          Row,
          { align: 'flex-start', style: { flex: 1, minHeight: 0, gap: 10, flexWrap: 'nowrap' } },
          entries.length === 0
            ? h(Empty, { text: tk('worlds.entryEmpty', 'No entries yet'), tight: true })
            : h(
                'div',
                { style: { width: 180, flex: '0 0 auto', overflow: 'auto', minHeight: 0, maxHeight: '100%' } },
                entries.map((e, i) => {
                  const label = str(e.comment) || str(arr(e.key).join(', ')) || '#' + i
                  const active = i === entryIndex
                  return h(
                    'div',
                    {
                      key: str(e.uid) + ':' + i,
                      role: 'button',
                      tabIndex: 0,
                      title: label,
                      'aria-label': label,
                      onClick: () => setEntryIndex(i),
                      style: {
                        padding: '4px 6px',
                        fontSize: 12,
                        cursor: 'pointer',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        opacity: e.disable === true ? 0.5 : 1,
                        background: active ? 'var(--ft-accent-soft, rgba(31,111,229,.12))' : 'transparent',
                      },
                    },
                    label,
                  )
                }),
              ),
          h('div', { style: { flex: 1, minWidth: 0, overflow: 'auto', minHeight: 0 } }, entryFields),
        ),
      )
    }

    return h(
      Row,
      { align: 'flex-start', style: { height: '100%', gap: 12, flexWrap: 'nowrap' } },
      listCol,
      detail,
    )
  }

  // ── groups tab ────────────────────────────────────────────────────────────

  const GroupsTab = (props) => {
    const { cards, onChanged } = props
    const ui = useUi()
    const [groups, setGroups] = React.useState([])
    const [selectedId, setSelectedId] = React.useState(null)
    const [draft, setDraft] = React.useState(null)
    const [loading, setLoading] = React.useState(true)
    const [saving, setSaving] = React.useState(false)
    const [dirty, setDirty] = React.useState(false)

    const cardName = (id) => {
      const hit = cards.find((c) => idOf(c) === id)
      if (hit) return nameOf(hit) || str(cardData(hit).name) || id
      return id
    }

    const load = React.useCallback(() => {
      setLoading(true)
      return call('listGroups', {})
        .then((res) => {
          const list = groupRows(res)
          setGroups(list)
          setSelectedId((cur) => (cur && list.some((g) => idOf(g) === cur) ? cur : idOf(list[0]) || null))
        })
        .catch((err) => ui.err(errText('load', err)))
        .then(() => setLoading(false))
    }, [ui])

    React.useEffect(() => {
      load()
    }, [load])

    React.useEffect(() => {
      if (!selectedId) {
        setDraft(null)
        return undefined
      }
      let alive = true
      call('getGroup', { id: selectedId })
        .then((res) => {
          if (!alive) return
          const g = isObj(res) && isObj(res.group) ? res.group : res
          setDraft(
            isObj(g)
              ? Object.assign({}, g, {
                  members: arr(g.members).map(str),
                  orderMode: str(g.orderMode) || 'natural',
                  allowSelfResponses: g.allowSelfResponses === true,
                })
              : null,
          )
          setDirty(false)
        })
        .catch((err) => {
          if (alive) ui.err(errText('load', err))
        })
      return () => {
        alive = false
      }
    }, [selectedId, ui])

    const patch = (p) => {
      if (!draft) return
      setDraft(Object.assign({}, draft, p))
      setDirty(true)
    }
    const memberIds = draft ? arr(draft.members).map(str) : []

    const moveMember = (from, to) => {
      if (!draft || from === to || to < 0 || to >= memberIds.length) return
      const next = memberIds.slice()
      const picked = next.splice(from, 1)[0]
      next.splice(to, 0, picked)
      patch({ members: next })
    }
    const toggleMember = (id) => {
      const next = memberIds.indexOf(id) >= 0 ? memberIds.filter((x) => x !== id) : memberIds.concat([id])
      patch({ members: next })
    }
    const addGroup = () => {
      // The backend slugs the id from the name, so a fresh group needs a
      // distinct starter name or it would overwrite an existing one.
      const seed = tk('groups.newName', 'New group') + ' ' + String(Date.now()).slice(-4)
      call('saveGroup', { group: { name: seed, members: [] } })
        .then((res) => {
          const id = idOf(res) || (isObj(res) && isObj(res.group) ? idOf(res.group) : '')
          if (onChanged) onChanged()
          return load().then(() => {
            if (id) setSelectedId(id)
          })
        })
        .catch((err) => ui.err(errText('save', err)))
    }
    const deleteGroup = () => {
      if (!selectedId) return
      ui.confirm(
        {
          title: tk('groups.deleteConfirm', 'Delete this group?'),
          content: str(draft && draft.name) || selectedId,
          okText: tk('common.delete', 'Delete'),
          cancelText: tk('common.cancel', 'Cancel'),
          okButtonProps: { danger: true },
        },
        () => {
          call('deleteGroup', { id: selectedId })
            .then(() => {
              if (onChanged) onChanged()
              return load()
            })
            .catch((err) => ui.err(errText('delete', err)))
        },
      )
    }
    const saveGroup = () => {
      if (!draft) return
      const name = str(draft.name).trim()
      if (!name) {
        ui.warn(tk('err.nameRequired', 'Name is required'))
        return
      }
      setSaving(true)
      const args = { group: Object.assign({}, draft, { name: name }), name: name }
      if (selectedId) args.id = selectedId
      call('saveGroup', args)
        .then((res) => {
          ui.ok(tk('common.save', 'Save'))
          setDirty(false)
          const id = idOf(res) || (isObj(res) && isObj(res.group) ? idOf(res.group) : '')
          if (onChanged) onChanged()
          return load().then(() => {
            if (id) setSelectedId(id)
          })
        })
        .catch((err) => ui.err(errText('save', err)))
        .then(() => setSaving(false))
    }

    const listCol = h(
      Col,
      { style: { width: 168, flex: '0 0 auto', height: '100%' } },
      h(
        Row,
        { style: { paddingBottom: 6 } },
        h(Text, { strong: true, style: { fontSize: 12, flex: 1 } }, tk('groups', 'Groups')),
        h(IconBtn, { name: 'plus', label: tk('groups.new', 'New group'), onClick: addGroup }),
      ),
      h(
        'div',
        { style: { overflow: 'auto', minHeight: 0, flex: 1 } },
        loading && groups.length === 0
          ? h(Spin, null)
          : groups.length === 0
            ? h(Empty, { text: tk('groups.empty', 'No groups yet'), tight: true })
            : groups.map((g) => {
                const id = idOf(g)
                const label = nameOf(g) || id
                const active = id === selectedId
                return h(
                  'div',
                  {
                    key: id || label,
                    role: 'button',
                    tabIndex: 0,
                    title: label,
                    'aria-label': label,
                    onClick: () => setSelectedId(id),
                    style: {
                      padding: '5px 6px',
                      cursor: 'pointer',
                      fontSize: 12,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      background: active ? 'var(--ft-accent-soft, rgba(31,111,229,.12))' : 'transparent',
                    },
                  },
                  label,
                )
              }),
      ),
    )

    const detail = !draft
      ? h(Col, { style: { flex: 1, alignItems: 'center', justifyContent: 'center' } },
          h(Empty, { text: tk('groups.empty', 'No groups yet') }))
      : h(
          Col,
          { style: { flex: 1, height: '100%' } },
          h(
            Row,
            { style: { paddingBottom: 6 } },
            h(antd.Input, {
              size: 'small',
              style: { width: 190 },
              value: str(draft.name),
              placeholder: tk('groups.namePlaceholder', 'Group name'),
              onChange: (e) => patch({ name: e && e.target ? e.target.value : '' }),
              'aria-label': tk('groups.namePlaceholder', 'Group name'),
            }),
            h(
              Btn,
              {
                size: 'small',
                type: 'primary',
                loading: saving,
                disabled: !dirty,
                onClick: saveGroup,
                title: tk('common.save', 'Save'),
                'aria-label': tk('common.save', 'Save'),
              },
              tk('common.save', 'Save'),
            ),
            h(IconBtn, { name: 'trash', danger: true, label: tk('groups.delete', 'Delete group'), onClick: deleteGroup }),
            h(Text, { type: 'secondary', style: { fontSize: 11 } },
              tk('groups.members', 'Members') + ': ' + memberIds.length),
          ),
          h(
            Row,
            { align: 'flex-start', style: { flex: 1, minHeight: 0, gap: 12, flexWrap: 'nowrap' } },
            h(
              Col,
              { style: { width: 210, flex: '0 0 auto', height: '100%' } },
              h(Field, { label: tk('groups.members', 'Members'), hint: tk('groups.membersHint', 'Pick the cards that appear together, in speaking order') },
                h(antd.Select, {
                  mode: 'multiple',
                  size: 'small',
                  style: { width: '100%' },
                  value: memberIds,
                  placeholder: tk('groups.members', 'Members'),
                  options: cards.map((c) => ({
                    value: idOf(c) || nameOf(c),
                    label: nameOf(c) || str(cardData(c).name) || idOf(c),
                  })),
                  onChange: (v) => patch({ members: arr(v).map(str) }),
                  'aria-label': tk('groups.members', 'Members'),
                })),
              h(
                'div',
                { style: { overflow: 'auto', minHeight: 0, maxHeight: 200 } },
                memberIds.map((id, i) =>
                  h(
                    Row,
                    {
                      key: id + ':' + i,
                      style: {
                        fontSize: 12,
                        padding: '3px 4px',
                        background: 'var(--ft-bg-muted, rgba(128,128,128,.08))',
                        flexWrap: 'nowrap',
                      },
                    },
                    h('span', { style: { width: 18, opacity: 0.6 } }, String(i + 1)),
                    h(
                      'span',
                      {
                        style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                      },
                      cardName(id),
                    ),
                    h(IconBtn, {
                      name: 'up',
                      iconSize: 12,
                      disabled: i === 0,
                      label: tk('groups.moveUp', 'Move up'),
                      onClick: () => moveMember(i, i - 1),
                    }),
                    h(IconBtn, {
                      name: 'down',
                      iconSize: 12,
                      disabled: i === memberIds.length - 1,
                      label: tk('groups.moveDown', 'Move down'),
                      onClick: () => moveMember(i, i + 1),
                    }),
                    h(IconBtn, {
                      name: 'trash',
                      iconSize: 12,
                      danger: true,
                      label: tk('common.delete', 'Delete'),
                      onClick: () => toggleMember(id),
                    }),
                  ),
                ),
              ),
              h(Text, { type: 'secondary', style: { fontSize: 11, marginTop: 4, display: 'block' } },
                tk('groups.orderHint', 'Members speak in this order (list mode)')),
            ),
            h(Col, { style: { flex: 1 } },
              // The group record is { id, name, members, allowSelfResponses,
              // orderMode } (library.js normalizeGroup) plus whatever a future
              // field the backend adds — unknown fields are spread back on save.
              h(Col, { style: { maxWidth: 360 } },
                h(Field, { label: tk('groups.replyOrder', 'Reply order'), hint: tk('groups.orderHint', 'In list mode the members speak in the order above') },
                  h(SelectIn, {
                    value: str(draft.orderMode) || 'natural',
                    options: modeOptions('reply'),
                    style: { width: '100%' },
                    onChange: (v) => patch({ orderMode: str(v) }),
                  })),
                h(Field, { label: tk('groups.allowSelf', 'Allow self responses') },
                  h(Check, {
                    checked: draft.allowSelfResponses === true,
                    onChange: (v) => patch({ allowSelfResponses: v }),
                  }, tk('groups.allowSelfHint', 'A member may answer their own name')))),
            ),
          ),
        )

    return h(Row, { align: 'flex-start', style: { height: '100%', gap: 12, flexWrap: 'nowrap' } }, listCol, detail)
  }

  // ── presets tab ───────────────────────────────────────────────────────────

  const PresetsTab = (props) => {
    const { onChanged } = props
    const ui = useUi()
    const [presets, setPresets] = React.useState([])
    const [selectedId, setSelectedId] = React.useState(null)
    const [draft, setDraft] = React.useState(null)
    const [loading, setLoading] = React.useState(true)
    const [saving, setSaving] = React.useState(false)
    const [dirty, setDirty] = React.useState(false)

    const load = React.useCallback(() => {
      setLoading(true)
      return call('listPresets', {})
        .then((res) => {
          const list = presetRows(res)
          setPresets(list)
          setSelectedId((cur) => (cur && list.some((p) => idOf(p) === cur) ? cur : idOf(list[0]) || null))
        })
        .catch((err) => ui.err(errText('load', err)))
        .then(() => setLoading(false))
    }, [ui])

    React.useEffect(() => {
      load()
    }, [load])

    React.useEffect(() => {
      if (!selectedId) {
        setDraft(null)
        return undefined
      }
      let alive = true
      call('getPreset', { id: selectedId })
        .then((res) => {
          if (!alive) return
          const p = isObj(res) && isObj(res.preset) ? res.preset : res
          setDraft(
            isObj(p)
              ? Object.assign({}, p, {
                  params: Object.assign(
                    { temperature: 1, maxTokens: 0, topP: 1, stop: [] },
                    isObj(p.params) ? p.params : {},
                  ),
                  blocks: Object.assign({}, isObj(p.blocks) ? p.blocks : {}),
                })
              : null,
          )
          setDirty(false)
        })
        .catch((err) => {
          if (alive) ui.err(errText('load', err))
        })
      return () => {
        alive = false
      }
    }, [selectedId, ui])

    const patch = (p) => {
      if (!draft) return
      setDraft(Object.assign({}, draft, p))
      setDirty(true)
    }
    const patchParam = (key) => (v) => {
      patch({ params: Object.assign({}, draft.params, { [key]: v }) })
    }
    const blockContent = (id) => {
      const b = draft && draft.blocks ? draft.blocks[id] : null
      return isObj(b) ? str(b.content) : ''
    }
    const setBlockContent = (id, content) => {
      const prev = draft.blocks[id]
      patch({
        blocks: Object.assign({}, draft.blocks, {
          [id]: Object.assign({ id: id, role: 'system', enabled: true, position: 'relative' }, isObj(prev) ? prev : {}, { content: content }),
        }),
      })
    }
    const addPreset = () => {
      // A distinct starter name: the backend derives the id from the name slug,
      // so reusing the seeded preset's name would overwrite it.
      const seed = tk('preset.newName', 'New preset') + ' ' + String(Date.now()).slice(-4)
      call('savePreset', { preset: { name: seed } })
        .then((res) => {
          const id = idOf(res) || (isObj(res) && isObj(res.preset) ? idOf(res.preset) : '')
          if (onChanged) onChanged()
          return load().then(() => {
            if (id) setSelectedId(id)
          })
        })
        .catch((err) => ui.err(errText('save', err)))
    }
    const deletePreset = () => {
      if (!selectedId) return
      ui.confirm(
        {
          title: tk('preset.deleteConfirm', 'Delete this preset?'),
          content: str(draft && draft.name) || selectedId,
          okText: tk('common.delete', 'Delete'),
          cancelText: tk('common.cancel', 'Cancel'),
          okButtonProps: { danger: true },
        },
        () => {
          call('deletePreset', { id: selectedId })
            .then(() => {
              if (onChanged) onChanged()
              return load()
            })
            .catch((err) => ui.err(errText('delete', err)))
        },
      )
    }
    const savePreset = () => {
      if (!draft) return
      const name = str(draft.name).trim()
      if (!name) {
        ui.warn(tk('err.nameRequired', 'Name is required'))
        return
      }
      setSaving(true)
      const args = { preset: Object.assign({}, draft, { name: name }), name: name }
      if (selectedId) args.id = selectedId
      call('savePreset', args)
        .then((res) => {
          ui.ok(tk('common.save', 'Save'))
          setDirty(false)
          const id = idOf(res) || (isObj(res) && isObj(res.preset) ? idOf(res.preset) : '')
          if (onChanged) onChanged()
          return load().then(() => {
            if (id) setSelectedId(id)
          })
        })
        .catch((err) => ui.err(errText('save', err)))
        .then(() => setSaving(false))
    }

    const stopList = draft ? arr(draft.params && draft.params.stop).map(str) : []

    const listCol = h(
      Col,
      { style: { width: 168, flex: '0 0 auto', height: '100%' } },
      h(
        Row,
        { style: { paddingBottom: 6 } },
        h(Text, { strong: true, style: { fontSize: 12, flex: 1 } }, tk('preset', 'Preset')),
        h(IconBtn, { name: 'plus', label: tk('preset.new', 'New preset'), onClick: addPreset }),
      ),
      h(
        'div',
        { style: { overflow: 'auto', minHeight: 0, flex: 1 } },
        loading && presets.length === 0
          ? h(Spin, null)
          : presets.length === 0
            ? h(Empty, { text: tk('preset.default', 'Default preset'), tight: true })
            : presets.map((p) => {
                const id = idOf(p)
                const label = nameOf(p) || id
                const active = id === selectedId
                return h(
                  'div',
                  {
                    key: id || label,
                    role: 'button',
                    tabIndex: 0,
                    title: label,
                    'aria-label': label,
                    onClick: () => setSelectedId(id),
                    style: {
                      padding: '5px 6px',
                      cursor: 'pointer',
                      fontSize: 12,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      background: active ? 'var(--ft-accent-soft, rgba(31,111,229,.12))' : 'transparent',
                    },
                  },
                  label,
                )
              }),
      ),
    )

    const detail = !draft
      ? h(Col, { style: { flex: 1, alignItems: 'center', justifyContent: 'center' } },
          h(Empty, { text: tk('preset.default', 'Default preset') }))
      : h(
          Col,
          { style: { flex: 1, height: '100%' } },
          h(
            Row,
            { style: { paddingBottom: 6 } },
            h(antd.Input, {
              size: 'small',
              style: { width: 180 },
              value: str(draft.name),
              placeholder: tk('preset.name', 'Preset name'),
              onChange: (e) => patch({ name: e && e.target ? e.target.value : '' }),
              'aria-label': tk('preset.name', 'Preset name'),
            }),
            h(
              Btn,
              {
                size: 'small',
                type: 'primary',
                loading: saving,
                disabled: !dirty,
                onClick: savePreset,
                title: tk('common.save', 'Save'),
                'aria-label': tk('common.save', 'Save'),
              },
              tk('common.save', 'Save'),
            ),
            h(IconBtn, { name: 'trash', danger: true, label: tk('preset.delete', 'Delete preset'), onClick: deletePreset }),
          ),
          h(
            'div',
            { style: { flex: 1, overflow: 'auto', minHeight: 0, paddingRight: 4 } },
            h(Field, {
              label: tk('preset.main', 'Main prompt'),
              hint: tk('preset.mainHint', 'The seed instruction; a card system prompt overrides it'),
            },
              h(antd.Input.TextArea, {
                value: blockContent('main'),
                autoSize: { minRows: 3, maxRows: 10 },
                onChange: (e) => setBlockContent('main', e && e.target ? e.target.value : ''),
                'aria-label': tk('preset', 'Main prompt'),
              })),
            h(Field, {
              label: tk('preset.phi', 'Post-history instructions'),
              hint: tk('preset.phiHint', 'Injected after the chat history: the strongest steer'),
            },
              h(antd.Input.TextArea, {
                value: blockContent('postHistoryInstructions'),
                autoSize: { minRows: 3, maxRows: 10 },
                onChange: (e) => setBlockContent('postHistoryInstructions', e && e.target ? e.target.value : ''),
                'aria-label': tk('preset.phi', 'Post-history instructions'),
              })),
            h(Row, { align: 'flex-start', style: { gap: 12 } },
              h(Field, { label: tk('preset.temperature', 'Temperature') },
                h(NumIn, {
                  value: num(draft.params.temperature, 1),
                  min: 0,
                  max: 2,
                  step: 0.05,
                  style: { width: 110 },
                  label: tk('preset.temperature', 'Temperature'),
                  onChange: (v) => patchParam('temperature')(num(v, 1)),
                })),
              h(Field, { label: tk('preset.maxTokens', 'Max tokens') },
                h(NumIn, {
                  value: num(draft.params.maxTokens, 0),
                  min: 0,
                  style: { width: 130 },
                  label: tk('preset.maxTokens', 'Max tokens'),
                  onChange: (v) => patchParam('maxTokens')(Math.max(0, num(v, 0))),
                })),
              h(Field, { label: tk('preset.topP', 'Top P') },
                h(NumIn, {
                  value: num(draft.params.topP, 1),
                  min: 0,
                  max: 1,
                  step: 0.05,
                  style: { width: 110 },
                  label: tk('preset.topP', 'Top P'),
                  onChange: (v) => patchParam('topP')(Math.min(1, Math.max(0, num(v, 1)))),
                }))),
            h(Field, { label: tk('preset.stop', 'Stop sequences'), hint: tk('preset.stopHint', 'Generation stops when any of these appear') },
              h(antd.Select, {
                mode: 'tags',
                size: 'small',
                style: { width: '100%' },
                value: stopList,
                placeholder: tk('preset.stop', 'Stop sequences'),
                onChange: (v) => patchParam('stop')(arr(v).map(str)),
                'aria-label': tk('preset.stop', 'Stop sequences'),
              })),
            h(Field, {
              label: tk('preset.keepHost', 'Keep the host system prompt'),
              hint: tk(
                'preset.keepHostHint',
                'Off (default): the character card owns the prompt, like SillyTavern. On: the host prompt (Fatiao policy + memory notes + other plugins) is appended as a "Host context:" section.',
              ),
            },
              h(antd.Switch, {
                size: 'small',
                checked: !!(draft.params && draft.params.keepHostPrompt === true),
                onChange: (v) => patchParam('keepHostPrompt')(v === true),
                'aria-label': tk('preset.keepHost', 'Keep the host system prompt'),
              })),
            h(Field, { label: tk('preset.params', 'Prompt blocks') },
              h(
                'div',
                { style: { fontSize: 12, opacity: 0.75, lineHeight: 1.7 } },
                arr(draft.order).length
                  ? arr(draft.order).map((id) =>
                      h('div', { key: str(id) },
                        h('span', { style: { opacity: 0.6, marginRight: 6 } }, str(id)),
                        h('span', null, str(draft.blocks && draft.blocks[id] && draft.blocks[id].name) || str(id))),
                    )
                  : Object.keys(isObj(draft.blocks) ? draft.blocks : {}).map((id) => h('div', { key: id }, id)),
              )),
          ),
        )

    return h(Row, { align: 'flex-start', style: { height: '100%', gap: 12, flexWrap: 'nowrap' } }, listCol, detail)
  }

  // ── bindings tab ──────────────────────────────────────────────────────────

  const BindingsTab = (props) => {
    const { sessionId, bindings, onBindings, cards, worlds, groups, presets, personas, onChanged } = props
    const ui = useUi()
    const [busy, setBusy] = React.useState('')
    const [personaName, setPersonaName] = React.useState('')
    const [personaText, setPersonaText] = React.useState('')
    const [synced, setSynced] = React.useState(null)

    // Seed the persona editors from the binding once per session (and whenever
    // a bind lands somewhere else). The binding is the per-session override;
    // personas.json holds the single global fallback.
    const b = bindingPayload(bindings)
    const globalPersona = personas.length ? personas[0] : null
    React.useEffect(() => {
      if (synced === sessionId) return
      setSynced(sessionId)
      const override = isObj(bindings) && sessionId ? bindingPayload(bindings[sessionId]) : {}
      setPersonaName(typeof override.personaName === 'string' ? override.personaName : '')
      setPersonaText(
        typeof override.personaDescription === 'string'
          ? override.personaDescription
          : (globalPersona ? str(globalPersona.description) : ''),
      )
    }, [sessionId, synced, bindings, globalPersona, b.personaName, b.personaDescription])

    if (!sessionId) {
      return h(Col, { style: { height: '100%', alignItems: 'center', justifyContent: 'center' } },
        h(Empty, { text: tk('err.noSession', 'No session to bind to') }))
    }

    // bind()/unbind() answer the updated binding for this session; hand it back
    // so the page (and the dock) reflect it without a re-read.
    const doCall = (label, method, args) => {
      setBusy(label)
      return call(method, args)
        .then((res) => {
          if (onBindings) onBindings(res)
          if (onChanged) onChanged()
        })
        .catch((err) => ui.err(errText('bind', err)))
        .then(() => setBusy(''))
    }
    // Keep every other field of the binding while changing one (bind() only
    // writes the keys it is handed).
    const bindOne = (extra, label) =>
      doCall(label, 'bind', Object.assign({ sessionId: sessionId }, bindArgs(b, extra)))
    // unbind() clears EVERYTHING when it gets no cardId/groupId/presetId, so
    // only ever hand it the exact id to drop.
    const unbindOne = (extra, label) =>
      doCall(label, 'unbind', Object.assign({ sessionId: sessionId }, extra))

    const optionsOf = (list) => list.map((x) => ({ value: idOf(x), label: nameOf(x) || idOf(x) })).filter((o) => o.value)
    const cardOptions = () =>
      cards.map((c) => ({ value: idOf(c), label: nameOf(c) || str(cardData(c).name) || idOf(c) })).filter((o) => o.value)
    const groupOptions = () => optionsOf(groups)
    const presetOptions = () => optionsOf(presets)
    const worldOptions = () => optionsOf(worlds)

    const summary = b.groupId
      ? tk('dock.group', 'Group') + ': ' + (nameOf(groups.find((g) => idOf(g) === b.groupId)) || b.groupId)
      : b.cardId
        ? tk('bind.tabCard', 'Card') + ': ' + (nameOf(cards.find((c) => idOf(c) === b.cardId)) || b.cardId)
        : tk('bind.none', 'Not bound')

    const savePersonaGlobally = () => {
      setBusy('save-persona')
      call('savePersona', { persona: { name: personaName, description: personaText } })
        .then(() => {
          ui.ok(tk('common.save', 'Save'))
          if (onChanged) onChanged()
        })
        .catch((err) => ui.err(errText('save', err)))
        .then(() => setBusy(''))
    }

    return h(
      Col,
      { style: { height: '100%', overflow: 'auto', minHeight: 0, maxWidth: 560 } },
      h(Text, { strong: true, style: { fontSize: 13 } }, tk('bind', 'Bind this session')),
      h(Text, { type: 'secondary', style: { fontSize: 11, display: 'block', marginBottom: 10 } },
        tk('bind.session', 'Session') + ': ' + sessionId + ' · ' + summary),
      h(Field, { label: tk('bind.tabCard', 'Card') },
        h(SelectIn, {
          value: b.cardId,
          options: cardOptions(),
          allowClear: true,
          showSearch: true,
          style: { width: '100%' },
          placeholder: tk('bind.tabCard', 'Card'),
          onChange: (v) => {
            if (!v) return unbindOne({ cardId: b.cardId }, 'unbind-card')
            return bindOne({ cardId: str(v), groupId: undefined }, 'bind-card')
          },
        })),
      h(Field, { label: tk('bind.tabGroup', 'Group') },
        h(SelectIn, {
          value: b.groupId,
          options: groupOptions(),
          allowClear: true,
          showSearch: true,
          style: { width: '100%' },
          placeholder: tk('bind.tabGroup', 'Group'),
          onChange: (v) => {
            if (!v) return unbindOne({ groupId: b.groupId }, 'unbind-group')
            return bindOne({ groupId: str(v), cardId: undefined }, 'bind-group')
          },
        })),
      h(Field, { label: tk('persona', 'Persona'), hint: tk('persona.hint', 'Replaces {{persona}} and is injected as the persona block') },
        h(Col, null,
          h(antd.Input, {
            size: 'small',
            style: { maxWidth: 260, marginBottom: 4 },
            value: personaName,
            placeholder: tk('persona.name', 'Your name'),
            onChange: (e) => setPersonaName(e && e.target ? e.target.value : ''),
            'aria-label': tk('persona.name', 'Your name'),
          }),
          h(antd.Input.TextArea, {
            value: personaText,
            autoSize: { minRows: 3, maxRows: 8 },
            placeholder: tk('persona.placeholder', 'Describe who you are in this conversation'),
            onChange: (e) => setPersonaText(e && e.target ? e.target.value : ''),
            'aria-label': tk('persona', 'Persona'),
          }))),
      h(Row, { style: { marginBottom: 10 } },
        h(
          Btn,
          {
            size: 'small',
            loading: busy === 'bind-persona',
            onClick: () => bindOne({ personaName: personaName, personaDescription: personaText }, 'bind-persona'),
            title: tk('bind.personaSave', 'Save persona for this session'),
            'aria-label': tk('bind.personaSave', 'Save persona for this session'),
          },
          tk('bind.personaSave', 'Save for this session'),
        ),
        h(
          Btn,
          {
            size: 'small',
            loading: busy === 'save-persona',
            onClick: savePersonaGlobally,
            title: tk('bind.personaGlobal', 'Save as the global persona'),
            'aria-label': tk('bind.personaGlobal', 'Save as the global persona'),
          },
          tk('bind.personaGlobal', 'Save as default'),
        )),
      h(Field, { label: tk('preset', 'Preset') },
        h(SelectIn, {
          value: b.presetId,
          options: presetOptions(),
          allowClear: true,
          showSearch: true,
          style: { width: '100%' },
          placeholder: tk('preset.placeholder', 'Pick a prompt preset'),
          onChange: (v) => {
            if (!v) return unbindOne({ presetId: b.presetId }, 'unbind-preset')
            return bindOne({ presetId: str(v) }, 'bind-preset')
          },
        })),
      h(Field, { label: tk('worlds', 'World books'), hint: tk('worlds.attach', 'Attach to session') },
        h(antd.Select, {
          mode: 'multiple',
          size: 'small',
          style: { width: '100%' },
          value: b.worldIds,
          placeholder: tk('worlds', 'World books'),
          options: worldOptions(),
          onChange: (v) => bindOne({ worldIds: arr(v).map(str) }, 'bind-worlds'),
          'aria-label': tk('worlds', 'World books'),
        })),
      h(Row, { style: { marginTop: 4 } },
        h(
          Btn,
          {
            size: 'small',
            danger: true,
            loading: busy === 'unbind-all',
            onClick: () => unbindOne({ clear: 'all' }, 'unbind-all'),
            title: tk('unbind', 'Unbind'),
            'aria-label': tk('unbind', 'Unbind'),
          },
          tk('bind.clearAll', 'Unbind everything'),
        )),
    )
  }

  // ── preview tab ───────────────────────────────────────────────────────────

  const PreviewTab = (props) => {
    const { sessionId } = props
    const ui = useUi()
    const [data, setData] = React.useState(null)
    const [loading, setLoading] = React.useState(false)

    // preview: sessionId required — never call it without one, or every mount
    // (and every other tab's re-render) would spam a 加载失败 toast.
    const refresh = React.useCallback(() => {
      if (!sessionId) {
        setData(null)
        setLoading(false)
        return Promise.resolve()
      }
      setLoading(true)
      return call('preview', { sessionId: sessionId }).then(setData).catch((err) => ui.err(errText('load', err))).then(() => setLoading(false))
    }, [sessionId, ui])

    React.useEffect(() => {
      refresh()
    }, [refresh])

    if (!sessionId) {
      return h(Col, { style: { height: '100%', alignItems: 'center', justifyContent: 'center' } },
        h(Empty, { text: tk('preview.emptySession', 'Open the Tavern from a conversation to preview it') }))
    }

    if (!data) {
      return h(Col, { style: { height: '100%', alignItems: 'center', justifyContent: 'center' } },
        loading ? h(Spin, null) : h(Empty, { text: tk('preview.empty', 'Nothing to preview yet') }))
    }

    const o = isObj(data) ? data : {}
    const system = str(o.system)
    const messages = asList(o.messages || o.prompt, 'messages')
    const diag = isObj(o.diagnostics) ? o.diagnostics : {}
    const matched = arr(isObj(diag.wi) ? diag.wi.matched : [])
    const blocks = arr(diag.blocks)

    return h(
      Col,
      { style: { height: '100%', minHeight: 0 } },
      h(
        Row,
        { style: { paddingBottom: 6 } },
        h(Text, { strong: true, style: { fontSize: 13, flex: 1 } }, tk('preview.title', 'Assembly preview')),
        h(IconBtn, { name: 'refresh', label: tk('preview.refresh', 'Reassemble'), loading: loading, onClick: refresh }),
      ),
      h(
        'div',
        { style: { flex: 1, overflow: 'auto', minHeight: 0, paddingRight: 4 } },
        h(Field, { label: tk('preview.system', 'System prompt'), hint: tk('preview.chars', 'Characters') + ': ' + system.length },
          h('pre', {
            style: {
              margin: 0,
              padding: 8,
              fontSize: 12,
              lineHeight: 1.5,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              background: 'var(--ft-bg-muted, rgba(128,128,128,.08))',
              borderRadius: 6,
              maxHeight: 260,
              overflow: 'auto',
            },
          }, system || '—')),
        h(Field, { label: tk('preview.messages', 'Messages') + ' (' + messages.length + ')' },
          messages.length === 0
            ? h(Text, { type: 'secondary', style: { fontSize: 12 } }, '—')
            : messages.map((m, i) =>
                h('div', { key: i, style: { fontSize: 12, padding: '3px 0' } },
                  h('span', { style: { opacity: 0.6, marginRight: 6 } }, str(m && m.role)),
                  h('span', null, str(m && m.content).slice(0, 400))))),
        h(Field, { label: tk('preview.matched', 'World Info matches') },
          matched.length === 0
            ? h(Text, { type: 'secondary', style: { fontSize: 12 } }, tk('preview.matchedNone', 'none'))
            : matched.map((m, i) =>
                h('div', { key: i, style: { fontSize: 12 } },
                  str((m && (m.comment || m.title)) || snippet(m && m.content)) + (m && m.reason ? ' · ' + str(m.reason) : '')))),
        blocks.length
          ? h(Field, { label: tk('preview.blocks', 'Prompt blocks') },
              blocks.map((bk, i) =>
                h('div', { key: i, style: { fontSize: 12, opacity: bk && bk.enabled === false ? 0.5 : 1 } },
                  str(bk && bk.id) + ' · ' + str(bk && bk.chars))))
          : null,
      ),
    )
  }

  // ── the page (plugin.config, id === 'tavern') ─────────────────────────────

  const download = (filename, base64, mime) => {
    try {
      if (typeof document === 'undefined' || typeof atob === 'undefined') return false
      const bin = atob(str(base64))
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
      const blob = new Blob([bytes], { type: mime || 'application/octet-stream' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = filename
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      setTimeout(() => URL.revokeObjectURL(url), 2000)
      return true
    } catch (e) {
      return false
    }
  }

  const TavernConfig = (props) => {
    const ui = useUi()
    const sessionId = currentSessionId(props && props.sessionId)
    const [tab, setTab] = React.useState(preferredTab)
    const [cards, setCards] = React.useState([])
    const [worlds, setWorlds] = React.useState([])
    const [groups, setGroups] = React.useState([])
    const [presets, setPresets] = React.useState([])
    const [personas, setPersonas] = React.useState([])
    const [bindingMap, setBindingMap] = React.useState({})
    const bindings = bindingFor(bindingMap, sessionId)
    const [selectedCardId, setSelectedCardId] = React.useState(null)
    const [cardRaw, setCardRaw] = React.useState(null)
    const [search, setSearch] = React.useState('')
    const [loading, setLoading] = React.useState(true)
    const [failed, setFailed] = React.useState(false)
    const [rev, setRev] = React.useState(0)

    const bump = React.useCallback(() => setRev((n) => n + 1), [])

    // Every list is loaded independently: one missing service must not blank
    // the whole page (a pack backend that has not shipped a method yet still
    // leaves the rest of the UI usable).
    React.useEffect(() => {
      let alive = true
      setLoading(true)
      const soft = (method, args) => call(method, args).catch(() => undefined)
      // getBindings takes NO arguments and answers the whole map for every
      // session (library.js readBindings); we pick this session's entry.
      Promise.all([
        soft('listCards', {}),
        soft('listWorlds', {}),
        soft('listGroups', {}),
        soft('listPresets', {}),
        soft('listPersonas', {}),
        soft('getBindings', {}),
      ])
        .then((res) => {
          if (!alive) return
          const nextCards = cardRows(res[0])
          setCards(nextCards)
          setWorlds(worldRows(res[1]))
          setGroups(groupRows(res[2]))
          setPresets(presetRows(res[3]))
          setPersonas(personaRows(res[4]))
          setBindingMap(isObj(res[5]) ? res[5] : {})
          setSelectedCardId((cur) =>
            cur && nextCards.some((c) => idOf(c) === cur) ? cur : idOf(nextCards[0]) || null,
          )
          setFailed(!res[0] && !res[1] && !res[2])
        })
        .catch((err) => {
          if (alive) {
            setFailed(true)
            ui.err(errText('load', err))
          }
        })
        .then(() => {
          if (alive) setLoading(false)
        })
      return () => {
        alive = false
      }
    }, [sessionId, rev, ui])

    // Load the selected card's full body (the list only carries summaries).
    React.useEffect(() => {
      if (!selectedCardId) return undefined
      let alive = true
      call('getCard', { id: selectedCardId })
        .then((res) => {
          if (!alive) return
          const c = isObj(res) && isObj(res.card) ? res.card : res
          setCardRaw(isObj(c) ? c : null)
        })
        .catch((err) => {
          if (alive) ui.err(errText('load', err))
        })
      return () => {
        alive = false
      }
    }, [selectedCardId, rev, ui])

    const reloadBindings = React.useCallback(
      (res) => {
        // bind()/unbind() answer just this session's binding — merge it in.
        if (isObj(res) && sessionId) {
          setBindingMap((prev) => Object.assign({}, prev, { [sessionId]: res }))
          return
        }
        call('getBindings', {})
          .then((map) => setBindingMap(isObj(map) ? map : {}))
          .catch(() => undefined)
      },
      [sessionId],
    )

    const newCard = () => {
      setSelectedCardId(null)
      setCardRaw({ spec: 'chara_card_v2', spec_version: '2.0', data: { name: '' } })
    }

    const deleteCard = (target) => {
      const id = idOf(target) || str(target && target.id)
      if (!id) return
      ui.confirm(
        {
          title: str(target && target.confirmText) || tk('cards.deleteConfirm', 'Delete this character card?'),
          content: nameOf(target) || str(target && target.name) || id,
          okText: tk('common.delete', 'Delete'),
          cancelText: tk('common.cancel', 'Cancel'),
          okButtonProps: { danger: true },
        },
        () => {
          call('deleteCard', { id: id })
            .then(() => {
              setSelectedCardId(null)
              setCardRaw(null)
              bump()
            })
            .catch((err) => ui.err(errText('delete', err)))
        },
      )
    }

    const exportCardFile = (id, format) => {
      if (!id) return
      const fmt = format === 'png' || format === 'charx' ? format : 'json'
      call('exportCard', { id: id, format: fmt })
        .then((res) => {
          const o = isObj(res) ? res : {}
          const base64 = str(o.base64 || o.data || o.bytes || (typeof res === 'string' ? res : ''))
          const name = str(o.filename || o.name) || (str(cardRaw && cardData(cardRaw).name) || 'card') + '.' + (fmt === 'json' ? 'json' : fmt)
          if (base64) {
            const mime = fmt === 'json' ? 'application/json' : fmt === 'png' ? 'image/png' : 'application/zip'
            if (!download(name, base64, mime)) ui.warn(tk('err.export', 'Export failed'))
            else ui.ok(tk('common.save', 'Save'))
            return
          }
          ui.ok(tk('common.save', 'Save'))
        })
        .catch((err) => ui.err(errText('export', err)))
    }

    const TABS = [
      ['cards', tk('tab.cards', 'Cards'), 'cards'],
      ['worlds', tk('tab.worlds', 'Worlds'), 'worlds'],
      ['groups', tk('tab.groups', 'Groups'), 'groups'],
      ['presets', tk('preset', 'Preset'), 'preset'],
      ['bindings', tk('bind', 'Bind'), 'bind'],
      ['preview', tk('preview.title', 'Preview'), 'preview'],
    ]
    const tabBar = h(
      Row,
      { role: 'tablist', style: { gap: 4, padding: '0 0 8px', flexWrap: 'nowrap' } },
      TABS.map((entry) =>
        h(
          Btn,
          {
            key: entry[0],
            size: 'small',
            type: tab === entry[0] ? 'primary' : 'text',
            role: 'tab',
            'aria-selected': tab === entry[0],
            onClick: () => setTab(entry[0]),
            title: entry[1],
            'aria-label': entry[1],
          },
          entry[1],
        ),
      ),
    )

    let body = null
    if (tab === 'cards') {
      body = h(
        Row,
        { align: 'flex-start', style: { flex: 1, minHeight: 0, gap: 12, flexWrap: 'nowrap' } },
        h(Col, { style: { width: 240, flex: '0 0 auto', height: '100%' } },
          h(CardList, {
            cards: cards,
            selectedId: selectedCardId,
            search: search,
            onSearch: setSearch,
            onSelect: setSelectedCardId,
            onNew: newCard,
            onDelete: deleteCard,
            onImported: (res) => {
              const id = idOf(res) || (isObj(res) && isObj(res.card) ? idOf(res.card) : '')
              bump()
              if (id) setSelectedCardId(id)
              ui.ok(tk('cards.import', 'Import'))
            },
          })),
        h(Col, { style: { flex: 1, height: '100%', minWidth: 0 } },
          cardRaw || !selectedCardId
            ? h(CardEditor, {
                key: selectedCardId || 'new',
                raw: cardRaw,
                cardId: selectedCardId,
                onSaved: (id) => {
                  if (id && id !== selectedCardId) setSelectedCardId(id)
                  bump()
                },
                onDelete: deleteCard,
                onExport: exportCardFile,
              })
            : h(Col, { style: { flex: 1, alignItems: 'center', justifyContent: 'center' } },
                loading ? h(Spin, null) : h(Empty, { text: tk('cards.empty', 'No character cards yet'), tight: true }))),
      )
    } else if (tab === 'worlds') {
      body = h(WorldsTab, {
        sessionId: sessionId,
        bindings: bindings,
        onBindings: reloadBindings,
        onChanged: bump,
      })
    } else if (tab === 'groups') {
      body = h(GroupsTab, { cards: cards, onChanged: bump })
    } else if (tab === 'presets') {
      body = h(PresetsTab, { onChanged: bump })
    } else if (tab === 'bindings') {
      body = h(BindingsTab, {
        sessionId: sessionId,
        bindings: bindings,
        onBindings: reloadBindings,
        cards: cards,
        worlds: worlds,
        groups: groups,
        presets: presets,
        personas: personas,
        onChanged: bump,
      })
    } else {
      body = h(PreviewTab, { sessionId: sessionId })
    }

    return h(
      'div',
      {
        className: 'ft-tavern-page',
        style: {
          display: 'flex',
          flexDirection: 'column',
          height: '100%',
          minHeight: 0,
          padding: '10px 14px 14px',
          boxSizing: 'border-box',
        },
      },
      h(
        Row,
        { style: { paddingBottom: 6, flexWrap: 'nowrap' } },
        h(Col, { style: { flex: 1 } },
          h(Text, { strong: true, style: { fontSize: 15 } }, tk('panel.title', 'Tavern')),
          h(Text, { type: 'secondary', style: { fontSize: 11, display: 'block' } },
            tk('panel.subtitle', 'Roleplay: character cards, world books and groups')),
        ),
        h(IconBtn, { name: 'refresh', label: tk('common.refresh', 'Refresh'), loading: loading, onClick: bump }),
      ),
      failed ? h(Alert, { text: tk('err.load', 'Failed to load') }) : null,
      tabBar,
      h('div', { style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' } }, body),
    )
  }

  // ── seat: shell.nav.item ──────────────────────────────────────────────────

  // Chrome-gate helper: fail open when ctx.chrome is absent (author-time
  // dry-run stub has no chrome), otherwise honour the pin.
  const chromeGate = (seat) => (chrome && typeof chrome.get === 'function' ? chrome.get('tavern', seat) : true)

  // owner props come from LeftSidebar: { mainView, onMainViewChange, collapsed,
  // preventSidebarFocus }. The click dispatches the host event (AppShell listens
  // and opens Plugins ▸ Tavern) instead of moving mainView itself — the config
  // page lives in the Plugins panel, which owns mainView.
  const TavernNavItem = (props) => {
    const { mainView, onMainViewChange, collapsed, preventSidebarFocus } = props
    // The sidebar owns main-view state; capture its switcher so openTavern()
    // (dock / assistant actions / pointer card) can reach the detail page too.
    React.useEffect(() => {
      if (typeof onMainViewChange === 'function') mainViewSwitcher = onMainViewChange
    }, [onMainViewChange])
    const label = tk('nav.title', 'Tavern')
    const active = mainView === 'plugin'
    const go = () => openTavern('cards')
    const glyph = icon('cards', 16)

    if (collapsed) {
      return h(
        'div',
        { style: { marginTop: 4 } },
        h(Btn, {
          type: 'text',
          icon: glyph,
          onMouseDown: preventSidebarFocus,
          onClick: go,
          style: active ? { color: 'var(--ft-accent)' } : undefined,
          title: label,
          'aria-label': label,
        }),
      )
    }

    return h(
      'div',
      {
        className: 'ft-nav-item' + (active ? ' active' : ''),
        role: 'button',
        tabIndex: 0,
        onMouseDown: preventSidebarFocus,
        onClick: go,
        title: label,
        'aria-label': label,
        onKeyDown: (e) => {
          if (e && (e.key === 'Enter' || e.key === ' ')) {
            if (e.preventDefault) e.preventDefault()
            go()
          }
        },
      },
      h(
        'span',
        { className: 'ft-nav-icon', style: { display: 'inline-flex', alignItems: 'center', gap: 8 } },
        glyph,
        h('span', null, label),
      ),
    )
  }

  // ── seat: conversation.input.dock ─────────────────────────────────────────

  // owner props: { sessionId, kbIds, kbOptions, onKbIdsChange, disabled, locale }.
  // Shows the bound card / group name (or 未绑定) and opens the config page.
  // Re-reads the binding whenever sessionId changes.
  const TavernDock = (props) => {
    const sessionId = props && props.sessionId ? str(props.sessionId) : ''
    const [binding, setBinding] = React.useState(null)
    const [names, setNames] = React.useState({ card: '', group: '' })

    React.useEffect(() => {
      if (!sessionId) {
        publishSession(null)
        setBinding(null)
        setNames({ card: '', group: '' })
        return undefined
      }
      publishSession(sessionId)
      let alive = true
      setBinding(null)
      setNames({ card: '', group: '' })
      // getBindings answers the whole { sessionId: Binding } map; pick ours.
      call('getBindings', {})
        .then((res) => {
          if (!alive) return undefined
          const b = bindingFor(res, sessionId)
          setBinding(b)
          // Resolve the display names the row shows (the binding only carries
          // ids). One lookup per bound entity; a failed lookup falls back to
          // the id so the row never goes blank.
          const jobs = []
          if (b.cardId) {
            jobs.push(
              call('listCards', {})
                .then((r) => {
                  const hit = cardRows(r).find((c) => idOf(c) === b.cardId)
                  if (alive) setNames((n) => Object.assign({}, n, { card: (hit && (nameOf(hit) || str(cardData(hit).name))) || '' }))
                })
                .catch(() => undefined),
            )
          }
          if (b.groupId) {
            jobs.push(
              call('listGroups', {})
                .then((r) => {
                  const hit = groupRows(r).find((g) => idOf(g) === b.groupId)
                  if (alive) setNames((n) => Object.assign({}, n, { group: (hit && nameOf(hit)) || '' }))
                })
                .catch(() => undefined),
            )
          }
          return Promise.all(jobs)
        })
        .catch(() => {
          if (alive) setBinding(null)
        })
      return () => {
        alive = false
      }
    }, [sessionId])

    if (!sessionId) return null

    const b = bindingPayload(binding)
    let who = ''
    if (b.groupId) who = tk('dock.group', 'Group') + ': ' + (names.group || b.groupId)
    else if (b.cardId) who = names.card || b.cardId

    const label = who || tk('dock.none', 'Not bound')
    // Title spells out what the row means and what clicking does.
    const openTip = tk('dock.open', 'Open Tavern')
    const title = (who ? tk('dock.current', 'Current character') + ': ' + who : label) + ' · ' + openTip
    return h(
      'div',
      {
        className: 'ft-tavern-dock',
        role: 'button',
        tabIndex: 0,
        onClick: () => openTavern('bindings'),
        onKeyDown: (e) => {
          if (e && (e.key === 'Enter' || e.key === ' ')) {
            if (e.preventDefault) e.preventDefault()
            openTavern('bindings')
          }
        },
        title: title,
        'aria-label': title,
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          padding: '1px 6px',
          marginBottom: 4,
          fontSize: 12,
          borderRadius: 6,
          cursor: 'pointer',
          background: 'var(--ft-bg-muted, rgba(128,128,128,.10))',
          color: who ? 'var(--ft-text-primary, inherit)' : 'var(--ft-text-muted, #888)',
          maxWidth: '100%',
        },
      },
      icon('cards', 12),
      h(
        'span',
        { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
        label,
      ),
    )
  }

  // ── plugin.config entry card (设置 ▸ 插件 ▸ 酒馆) ──────────────────────────
  // The seat is also the left-nav detail page; only the full page carries the
  // editors, so this branch is a pointer instead of a second copy.
  const TavernEntryCard = () =>
    h(
      'div',
      {
        className: 'ft-skills-panel',
        style: { padding: 24, display: 'flex', flexDirection: 'column', gap: 10, alignItems: 'flex-start' },
      },
      h(Text, { strong: true, style: { fontSize: 15 } }, tk('panel.title', 'Tavern')),
      h(Text, { type: 'secondary' }, tk('panel.subtitle', 'Roleplay: character cards, world books and groups')),
      h(
        Text,
        { type: 'secondary', style: { fontSize: 12 } },
        tk('panel.openHint', 'Character cards, world books, presets and bindings live on the Tavern page in the left sidebar.'),
      ),
      h(Btn, { type: 'primary', onClick: () => openTavern('cards') }, tk('panel.open', 'Open Tavern')),
    )

  // ── seat: conversation.session.header ─────────────────────────────────────
  // The host renders this seat WITHOUT owner props, so the live session id
  // arrives through the dock (always mounted under the composer) via
  // publishSession/subscribeSession above. Shows the bound character or group
  // and switches it in place; the name opens the detail page.
  const TavernSessionHeader = () => {
    const [sid, setSid] = React.useState(() => currentSessionId())
    React.useEffect(() => subscribeSession(() => setSid(currentSessionId())), [])
    const [state, setState] = React.useState({ name: '', avatar: '', rows: null })
    const [busy, setBusy] = React.useState(false)

    const load = React.useCallback(() => {
      if (!sid) {
        setState({ name: '', avatar: '', rows: null })
        return undefined
      }
      let alive = true
      Promise.all([call('getBindings', {}), call('listCards', {}), call('listGroups', {})])
        .then((res) => {
          if (!alive) return undefined
          const b = bindingPayload(bindingFor(res && res[0], sid))
          const cards = cardRows(res && res[1])
          const groups = groupRows(res && res[2])
          const rows = {
            cards: cards.map((c) => ({ key: 'card:' + idOf(c), label: nameOf(c) || str(cardData(c).name) || idOf(c) })),
            groups: groups.map((g) => ({
              key: 'group:' + idOf(g),
              label: tk('dock.group', 'Group') + ' · ' + (nameOf(g) || idOf(g)),
            })),
          }
          if (b.groupId) {
            const hit = groups.find((g) => idOf(g) === b.groupId)
            setState({ name: (hit && nameOf(hit)) || b.groupId, avatar: '', rows })
            return undefined
          }
          if (!b.cardId) {
            setState({ name: '', avatar: '', rows })
            return undefined
          }
          const hit = cards.find((c) => idOf(c) === b.cardId)
          setState({ name: (hit && (nameOf(hit) || str(cardData(hit).name))) || b.cardId, avatar: '', rows })
          return call('getCard', { id: b.cardId })
            .then((one) => {
              const b64 = one && typeof one.avatarBase64 === 'string' ? one.avatarBase64 : ''
              if (alive && b64) setState((s) => Object.assign({}, s, { avatar: 'data:image/png;base64,' + b64 }))
              return undefined
            })
            .catch(() => undefined)
        })
        .catch(() => {
          if (alive) setState({ name: '', avatar: '', rows: null })
        })
      return () => {
        alive = false
      }
    }, [sid])

    React.useEffect(load, [load])

    const bindTo = (key) => {
      if (!sid || typeof key !== 'string') return
      if (busy) return
      const next = key.indexOf('group:') === 0 ? { groupId: key.slice(6) } : { cardId: key.slice(5) }
      setBusy(true)
      call('bind', Object.assign({ sessionId: sid }, next))
        .then(() => {
          setBusy(false)
          load()
        })
        .catch(() => setBusy(false))
    }

    if (!sid) return null
    const label = state.name || tk('dock.none', 'Not bound')
    const title = state.name ? tk('dock.current', 'Current character') + ': ' + label : tk('dock.choose', 'Choose a character')
    const items = []
    if (state.rows) {
      if (state.rows.cards.length) items.push({ type: 'group', label: tk('cards', 'Cards'), children: state.rows.cards })
      if (state.rows.groups.length) items.push({ type: 'group', label: tk('tab.groups', 'Groups'), children: state.rows.groups })
    }
    const face = state.avatar
      ? h('img', { src: state.avatar, alt: '', style: { width: 20, height: 20, borderRadius: '50%', objectFit: 'cover' } })
      : h(
          'span',
          {
            style: {
              width: 20,
              height: 20,
              borderRadius: '50%',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: 11,
              background: 'var(--ft-border, #ddd)',
            },
          },
          state.name ? state.name.slice(0, 1) : '?',
        )
    const name = h(
      'span',
      {
        role: 'button',
        tabIndex: 0,
        title,
        'aria-label': title,
        style: { cursor: 'pointer', fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
        onClick: () => openTavern('bindings'),
        onKeyDown: (e) => {
          if (e && (e.key === 'Enter' || e.key === ' ')) {
            if (e.preventDefault) e.preventDefault()
            openTavern('bindings')
          }
        },
      },
      label,
    )
    const caret =
      items.length && !busy
        ? h(
            antd.Dropdown,
            { trigger: ['click'], menu: { items, onClick: ({ key }) => bindTo(key) } },
            h(
              'span',
              {
                role: 'button',
                tabIndex: 0,
                title: tk('bind.switch', 'Switch'),
                'aria-label': tk('bind.switch', 'Switch'),
                style: { cursor: 'pointer', opacity: 0.6, fontSize: 10 },
              },
              '▾',
            ),
          )
        : null
    return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 } }, face, name, caret)
  }

  // ── seat: conversation.chat.assistant-actions ─────────────────────────────
  // Last assistant message only: regenerate the turn (host's editLastUser path
  // re-sends the same user text, so the stale reply is replaced, not duplicated)
  // and let another group member reply next.
  const TavernMessageActions = (props) => {
    const sessionId = props && props.sessionId ? str(props.sessionId) : ''
    const isLast = !!(props && props.isLast)
    const [members, setMembers] = React.useState(null)
    const [bound, setBound] = React.useState(false)
    const [busy, setBusy] = React.useState(false)

    React.useEffect(() => {
      if (!sessionId || !isLast) {
        setBound(false)
        setMembers(null)
        return undefined
      }
      let alive = true
      // listGroups().members is a card-id array (memberMeta carries talkativeness
      // /muted); the old code read `m.id` off the strings, so the 「换人说」
      // dropdown never appeared at all.
      Promise.all([call('getBindings', {}), call('listGroups', {}), call('listCards', {})])
        .then((res) => {
          if (!alive) return
          const b = bindingPayload(bindingFor(res && res[0], sessionId))
          setBound(Boolean(b.cardId || b.groupId))
          if (!b.groupId) {
            setMembers(null)
            return
          }
          const hit = groupRows(res && res[1]).find((g) => idOf(g) === b.groupId)
          const cards = cardRows(res && res[2])
          const meta = hit && isObj(hit.memberMeta) ? hit.memberMeta : {}
          const list =
            hit && Array.isArray(hit.members)
              ? hit.members
                  .map((m) => (isObj(m) ? { id: str(m.id || m.cardId), name: str(m.name), muted: m.muted === true } : { id: str(m), name: '', muted: false }))
                  .filter((m) => m.id && !m.muted && !(isObj(meta[m.id]) && meta[m.id].muted === true))
                  .map((m) => {
                    const card = cards.find((c) => idOf(c) === m.id)
                    return { key: m.id, label: m.name || nameOf(card) || str(cardData(card).name) || m.id }
                  })
              : []
          setMembers(list.length ? list : null)
        })
        .catch(() => {
          if (alive) {
            setBound(false)
            setMembers(null)
          }
        })
      return () => {
        alive = false
      }
    }, [sessionId, isLast])

    if (!isLast || !sessionId || !bound) return null

    const regenerate = (memberId) => {
      if (busy) return
      const api = typeof window !== 'undefined' && window ? window.api : null
      if (!api || typeof api.agentRun !== 'function') return
      setBusy(true)
      const pre = memberId ? call('speakNext', { sessionId, memberId }) : Promise.resolve(null)
      pre
        .then(() => call('lastUserText', { sessionId }))
        .then((res) => {
          const text = res && typeof res.text === 'string' ? res.text : ''
          if (!text.trim()) {
            if (antd.message && antd.message.warning) antd.message.warning(tk('actions.noUser', 'Nothing to regenerate from yet'))
            setBusy(false)
            return undefined
          }
          return Promise.resolve(api.agentRun({ sessionId, goal: text, editLastUser: true })).then(() => setBusy(false))
        })
        .catch(() => setBusy(false))
    }

    const regenTip = tk('actions.regenerate', 'Regenerate')
    const nextTip = tk('actions.speakNext', 'Let another member reply')
    const btns = [
      h(Btn, {
        key: 'regen',
        size: 'small',
        type: 'text',
        icon: icon('refresh', 13),
        title: regenTip,
        'aria-label': regenTip,
        disabled: busy,
        onClick: () => regenerate(),
      }),
    ]
    if (members && members.length) {
      btns.push(
        h(
          antd.Dropdown,
          { key: 'next', trigger: ['click'], menu: { items: members, onClick: ({ key }) => regenerate(key) } },
          h(Btn, {
            size: 'small',
            type: 'text',
            icon: icon('groups', 13),
            title: nextTip,
            'aria-label': nextTip,
            disabled: busy,
          }),
        ),
      )
    }
    btns.push(
      h(Btn, {
        key: 'preview',
        size: 'small',
        type: 'text',
        icon: icon('preview', 13),
        title: tk('preview.title', 'Preview'),
        'aria-label': tk('preview.title', 'Preview'),
        onClick: () => openTavern('preview'),
      }),
    )
    return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 2 } }, btns)
  }

  // ── registration ──────────────────────────────────────────────────────────

  const disposers = []
  const register = (opts, component) => {
    try {
      const d = slots.register(opts, component)
      if (typeof d === 'function') disposers.push(d)
    } catch (err) {
      if (typeof console !== 'undefined' && console.error) console.error('[tavern] register', err)
    }
  }

  // plugin.config — the 设置 ▸ 插件 seat. Host generic page only carries the
  // pin switch, so this renders a pointer card; the editors live on the detail
  // page (shell.main.plugin) exactly like the automation pack.
  register(
    { name: 'plugin.config', id: 'tavern', order: 10, registrant: 'tavern', priority: 50 },
    TavernEntryCard,
  )

  // shell.main.plugin — the left-nav detail page (nav item switches mainView).
  register(
    { name: 'shell.main.plugin', id: 'tavern', order: 10, registrant: 'tavern', priority: 50 },
    TavernConfig,
  )

  // shell.nav.item — gated by the manifest pin (plugin.json pins this seat
  // true, so the entry is visible by default and users can hide it).
  if (chromeGate('shell.nav.item')) {
    register(
      { name: 'shell.nav.item', id: 'tavern', order: 10, registrant: 'tavern', priority: 50 },
      TavernNavItem,
    )
  }

  // conversation.input.dock — UNGATED, like the knowledge pack's own dock: the
  // chrome pin record is derived from manifest `pins`, and plugin.json pins only
  // shell.nav.item, so gating this seat would evaluate false and silently drop
  // the row. It is always safe to mount anyway (it renders null without a
  // sessionId and swallows a failed getBindings).
  register(
    { name: 'conversation.input.dock', id: 'tavern-dock', order: 30, registrant: 'tavern', priority: 50 },
    TavernDock,
  )

  register(
    { name: 'conversation.session.header', id: 'tavern-header', order: 30, registrant: 'tavern', priority: 50 },
    TavernSessionHeader,
  )

  register(
    { name: 'conversation.chat.assistant-actions', id: 'tavern-actions', order: 30, registrant: 'tavern', priority: 50 },
    TavernMessageActions,
  )

  return () => {
    for (const d of disposers.splice(0)) {
      try {
        d()
      } catch (err) {
        if (typeof console !== 'undefined' && console.error) console.error('[tavern] dispose', err)
      }
    }
  }
}
