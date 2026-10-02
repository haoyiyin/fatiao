// ask client half — renders the agent ask_user HITL prompt as an INLINE
// card at the `conversation.input.dock` seat (above the input box),
// session-filtered.
//
// - Registers one occupant at `conversation.input.dock` (single seat, session
//   scope). The host passes `owner={{ sessionId }}` to the dock.
// - The card renders the FIRST pending ask that belongs to its own session (not
//   the global head), so two sessions can each see their own question at the
//   same time. The global FIFO order is preserved inside each session.
// - One FIFO queue in the module closure holds ALL asks (tagged with
//   sessionId). Answering (or cancelling) calls
//   `window.api.agentAnswer({ requestId, value })` — the exact value shape the
//   host's `agent:answer` handler resolves the pending HITL promise with.
//
// No import/require — runs as a dynamic client half. React + antd arrive as
// closure symbols; everything else comes through ctx.
return (ctx) => {
  const { slots, t } = ctx
  const api = (typeof window !== 'undefined' && window.api) || {}

  // Unified dock button style — gray elevated bg + border + color override so
  // primary white text stays readable on the elevated surface.
  const dockBtnStyle = {
    background: 'var(--ft-bg-elevated, rgba(128,128,128,0.06))',
    border: '1px solid var(--ft-border-color, rgba(128,128,128,0.25))',
    borderRadius: 8,
    fontSize: 12,
    color: 'var(--ft-text-primary, inherit)',
    whiteSpace: 'normal',
    overflowWrap: 'anywhere',
    wordBreak: 'break-word',
    height: 'auto',
    textAlign: 'left',
    justifyContent: 'flex-start',
  }

  // FIFO queue of pending asks for ALL sessions; tag each with sessionId.
  const pending = []
  // Free-text drafts keyed by requestId. One module-level string would leak
  // typed text between sessions (the client half outlives session switches).
  const drafts = new Map()

  // Per-instance re-render subscriptions. Every mounted AskCard subscribes its
  // local state setter so any enqueue/answer notify() re-renders the relevant
  // card(s) — each card re-reads the first pending ask of ITS session.
  const subscribers = new Set()
  const notify = () => {
    for (const fn of subscribers) {
      try { fn((v) => (v + 1) % 1e9) } catch (e) { /* ignore */ }
    }
  }

  const titleText = () => (t('plugin.ask.title') || 'Ask')
  const okText = () => (t('plugin.ask.btnOk') || 'OK')
  const cancelText = () => (t('plugin.ask.btnCancel') || 'Cancel')
  const yesText = () => (t('plugin.ask.btnYes') || 'Yes')
  const noText = () => (t('plugin.ask.btnNo') || 'No')
  const typeSomethingText = () => (t('plugin.ask.typeSomething') || 'Type something…')
  // M1b confirmation card (tool approval): three info lines + three buttons.
  const approveText = () => (t('plugin.ask.approve') || 'Approve')
  const denyText = () => (t('plugin.ask.deny') || 'Deny')
  const alwaysText = () => (t('plugin.ask.always') || "Don't ask again for this kind")
  const whatText = () => (t('plugin.ask.approvalWhat') || 'What it does')
  const whyText = () => (t('plugin.ask.approvalWhy') || "Why you're asked")
  const impactText = () => (t('plugin.ask.approvalImpact') || 'Impact')
  const explainingText = () => (t('plugin.ask.explaining') || 'Analyzing…')
  const revText = (rec) =>
    rec === 'recoverable'
      ? (t('plugin.ask.recoverable') || 'Reversible')
      : rec === 'irreversible'
        ? (t('plugin.ask.irreversible') || 'Not reversible')
        : (t('plugin.ask.unknownReversibility') || 'Reversibility unknown')
  const scopeText = (inWorkspace) =>
    inWorkspace === true
      ? (t('plugin.ask.inWorkspace') || 'inside the workspace')
      : (t('plugin.ask.outsideWorkspace') || 'outside the workspace')

  const answer = (ask, value) => {
    if (typeof api.agentAnswer === 'function') {
      api.agentAnswer({ requestId: ask.requestId, value: value == null ? null : value })
    }
    const idx = pending.indexOf(ask)
    if (idx !== -1) pending.splice(idx, 1)
    drafts.delete(ask.requestId)
    notify()
  }

  const onAgentLog = (payload) => {
    if (!payload || typeof payload !== 'object') return
    if (payload.kind === 'ask_user') {
      if (!payload.requestId) return
      const item = {
        requestId: String(payload.requestId),
        askKind: typeof payload.askKind === 'string' ? payload.askKind : 'select',
        title: typeof payload.title === 'string' ? payload.title : '',
        message: typeof payload.message === 'string' ? payload.message : '',
        options: Array.isArray(payload.options)
          ? payload.options.filter((o) => typeof o === 'string')
          : [],
        placeholder: typeof payload.placeholder === 'string' ? payload.placeholder : '',
        // M1b: the tool-approval confirmation view (what / why / impact).
        approval: payload.approval && typeof payload.approval === 'object' ? payload.approval : null,
        // Phase B: the model-generated Chinese copy arrives LATER on a
        // separate ask_user_explain event, matched by requestId.
        explain: null,
        explainPending: true,
        sessionId: payload.sessionId != null ? String(payload.sessionId) : null,
      }
      pending.push(item)
      // Phase B: if the host never sends ask_user_explain (no model, timeout,
      // run teardown) clear the「正在分析…」placeholder so the card falls back to
      // the raw tool preview instead of showing it forever.
      if (item.approval) {
        const timer = setTimeout(() => {
          item.explainPending = false
          notify()
        }, 8000)
        if (timer.unref) timer.unref()
      }
      notify()
    } else if (payload.kind === 'ask_user_explain') {
      // Phase B: the main model finished writing 要做什么 / 为什么问你 for an
      // open card. Fold it in by requestId; a card already answered/vanished is
      // simply not found (host is display-only here).
      const rid = payload.requestId != null ? String(payload.requestId) : null
      const i = rid == null ? -1 : pending.findIndex((a) => a.requestId === rid)
      if (i !== -1 && payload.what && payload.why) {
        pending[i].explain = { what: String(payload.what), why: String(payload.why) }
        pending[i].explainPending = false
        notify()
      }
    } else if (payload.kind === 'ask_user_answered') {
      // Answered elsewhere (e.g. host card during the replace transition):
      // drop the matching pending ask without re-answering.
      const rid = payload.requestId != null ? String(payload.requestId) : null
      const i = rid == null ? -1 : pending.findIndex((a) => a.requestId === rid)
      if (i !== -1) {
        pending.splice(i, 1)
        if (rid != null) drafts.delete(rid)
        notify()
      }
    }
  }

  const renderCard = (ask) => {
    const header = (ask.title && ask.title !== 'undefined') ? ask.title : titleText()
    const children = []
    children.push(
      React.createElement(
        'div',
        { key: 'hdr', style: { color: 'var(--ft-text-muted, #888)', fontSize: 12, fontWeight: 600, marginBottom: 6, whiteSpace: 'normal', overflowWrap: 'anywhere', wordBreak: 'break-word' } },
        header,
      ),
    )
    if (ask.message) {
      children.push(
        React.createElement(
          'div',
          { key: 'body', style: { whiteSpace: 'pre-wrap', marginBottom: 8 } },
          ask.message,
        ),
      )
    }

    if (ask.approval) {
      // M1b — the tool-approval confirmation card: "what" / "why" / "impact",
      // then 批准 / 拒绝 (and 这类以后别问 when the choice can persist). The
      // third button is shown only when the SERVER says the project-scope write
      // is possible (`canRemember`): a shape-less `uncovered` call has no
      // concrete rule id, `rememberApproval` refuses it, and clicking would be a
      // silent no-op (Wave 5). An event without the flag (older/raw) falls back
      // to the recoverability check.
      const ap = ask.approval
      const showRemember = ap.canRemember === true || (ap.canRemember === undefined && ap.recoverability === 'recoverable')
      const infoRow = (key, label, value) =>
        React.createElement(
          'div',
          { key, style: { marginBottom: 4, whiteSpace: 'normal', overflowWrap: 'anywhere', wordBreak: 'break-word' } },
          React.createElement('span', { style: { color: 'var(--ft-text-muted, #888)' } }, label + '：'),
          React.createElement('span', null, value),
        )
      // 「要做什么」— prefer the AI-written sentence. While it is still being
      // generated keep the raw tool preview visible and append a 「正在分析…」
      // hint (the card must never hide WHAT is about to run, and an existing
      // selfcheck pins that the raw action is on screen from the first paint);
      // if there is no raw action at all show just the hint. A timeout/no-model
      // clears `explainPending` (fallback timer below) and the hint goes away.
      const whatBase = ap.action || ''
      const whatValue =
        ask.explain && ask.explain.what
          ? ask.explain.what
          : ask.explainPending
            ? (whatBase ? whatBase + '（' + explainingText() + '）' : explainingText())
            : whatBase
      // 「为什么问你」— AI sentence first; otherwise the old rule
      // label/rationale/modelReason (never the placeholder, so the row is never
      // left blank while generation is in flight).
      const whyParts = []
      if (ap.ruleLabel) whyParts.push(ap.ruleLabel)
      else if (ap.ruleId) whyParts.push(ap.ruleId)
      if (ap.rationale) whyParts.push(ap.rationale)
      if (ap.modelReason) whyParts.push(ap.modelReason)
      const whyValue =
        ask.explain && ask.explain.why
          ? ask.explain.why
          : whyParts.length
            ? whyParts.join(' — ')
            : null
      const impactParts = []
      if (Array.isArray(ap.paths) && ap.paths.length) impactParts.push(ap.paths.join(', '))
      if (Array.isArray(ap.hosts) && ap.hosts.length) impactParts.push(ap.hosts.join(', '))
      impactParts.push(revText(ap.recoverability))
      impactParts.push(scopeText(ap.inWorkspace))
      children.push(
        React.createElement(
          'div',
          { key: 'apinfo', style: { marginBottom: 8 } },
          infoRow('what', whatText(), whatValue),
          whyValue ? infoRow('why', whyText(), whyValue) : null,
          infoRow('impact', impactText(), impactParts.join(' · ')),
        ),
      )
      const apBtns = [
        React.createElement(antd.Button, { key: 'approve', type: 'primary', style: dockBtnStyle, onClick: () => answer(ask, 'approve') }, approveText()),
        React.createElement(antd.Button, { key: 'deny', style: dockBtnStyle, onClick: () => answer(ask, 'deny') }, denyText()),
      ]
      if (showRemember) {
        apBtns.push(
          React.createElement(antd.Button, { key: 'always', style: dockBtnStyle, onClick: () => answer(ask, 'always') }, alwaysText()),
        )
      }
      children.push(
        React.createElement('div', { key: 'apbtns', style: { display: 'flex', flexWrap: 'wrap', gap: 8 } }, ...apBtns),
      )
    } else if (ask.askKind === 'confirm') {
      children.push(
        React.createElement(
          'div',
          { key: 'btns', style: { display: 'flex', gap: 8 } },
          React.createElement(antd.Button, { key: 'no', style: dockBtnStyle, onClick: () => answer(ask, false) }, noText()),
          React.createElement(antd.Button, { key: 'yes', type: 'primary', style: dockBtnStyle, onClick: () => answer(ask, true) }, yesText()),
        ),
      )
    } else if (ask.askKind === 'select' && ask.options.length) {
      const opts = ask.options.map((opt, i) =>
        React.createElement(antd.Button, { key: 'opt' + i, type: 'primary', style: dockBtnStyle, onClick: () => answer(ask, opt) }, opt),
      )
      opts.push(
        React.createElement(antd.Button, { key: 'cancel', style: dockBtnStyle, onClick: () => answer(ask, null) }, cancelText()),
      )
      children.push(
        React.createElement(
          'div',
          { key: 'opts', style: { display: 'flex', flexWrap: 'wrap', gap: 8, maxHeight: '40vh', overflowY: 'auto' } },
          ...opts,
        ),
      )
    } else {
      // input (free text) — also the fallback for any unrecognized askKind.
      children.push(
        React.createElement(antd.Input.TextArea, {
          key: 'input',
          rows: 3,
          placeholder: ask.placeholder || typeSomethingText(),
          value: drafts.get(ask.requestId) || '',
          onChange: (e) => {
            drafts.set(ask.requestId, e && e.target ? e.target.value : '')
            notify()
          },
        }),
      )
      children.push(
        React.createElement(
          'div',
          { key: 'ibtns', style: { display: 'flex', gap: 8, marginTop: 8 } },
          React.createElement(antd.Button, { key: 'ok', type: 'primary', style: dockBtnStyle, onClick: () => answer(ask, (drafts.get(ask.requestId) || '').trim() || null) }, okText()),
          React.createElement(antd.Button, { key: 'icancel', style: dockBtnStyle, onClick: () => answer(ask, null) }, cancelText()),
        ),
      )
    }

    return React.createElement(
      'div',
      {
        key: 'card',
        style: {
          background: 'var(--ft-bg-elevated, rgba(128,128,128,0.06))',
          border: '1px solid var(--ft-border-color, rgba(128,128,128,0.25))',
          borderRadius: 8,
          padding: '8px 10px',
          fontSize: 12,
          color: 'var(--ft-text-primary, inherit)',
          marginTop: 4,
        },
      },
      children,
    )
  }

  // Occupant at the dock seat (renders once). Strict session semantics: a null
  // or undefined sessionId subscribes to nothing and renders null — it never shows
  // another session's question. A set sessionId shows the FIRST pending ask whose
  // sessionId matches, so a pending question in another session cannot block this
  // one (the queue itself stays a single global FIFO).
  const AskCard = (props) => {
    const sessionId = props && props.sessionId ? props.sessionId : null
    const [, force] = React.useState(0)
    React.useEffect(() => {
      if (sessionId) {
        subscribers.add(force)
        return () => { subscribers.delete(force) }
      }
    }, [])
    if (!sessionId) return null
    const own = pending.find((a) => a.sessionId === sessionId)
    if (!own) return null
    return renderCard(own)
  }

  // Subscribe at the client-half scope; keep the unsubscribe for dispose.
  const unsub = (typeof api.onAgentLog === 'function') ? api.onAgentLog(onAgentLog) : null

  const disposers = []
  disposers.push(
    slots.register(
      { name: 'conversation.input.dock', id: 'ask', order: 10, registrant: 'ask', priority: 50 },
      AskCard,
    ),
  )

  return () => {
    if (typeof unsub === 'function') { try { unsub() } catch (e) { /* ignore */ } }
    for (const d of disposers) { try { d() } catch (e) { /* ignore */ } }
  }
}
