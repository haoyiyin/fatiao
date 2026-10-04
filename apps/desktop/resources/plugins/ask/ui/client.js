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
        sessionId: payload.sessionId != null ? String(payload.sessionId) : null,
      }
      pending.push(item)
      notify()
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

    if (ask.askKind === 'confirm') {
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
