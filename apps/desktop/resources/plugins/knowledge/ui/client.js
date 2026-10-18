
// Localize a KB error by its code (the backend stores codes now; the raw `error`
// string it also keeps is the Chinese fallback produced before this existed).
function kbfErrText(o, t) {
  var c = o && (o.errorCode || o.fatiaoCode)
  if (c) { var k = 'plugin.knowledge.kb.err.' + c; var s = t(k); if (s && s !== k) return s }
  return o && o.error ? String(o.error) : ''
}
// keep in sync with kbProgress.mjs (this half is string-evaluated, cannot import)
function kbFillProgress(str, vars) {
  var out = str == null ? '' : String(str)
  var keys = Object.keys(vars || {})
  for (var i = 0; i < keys.length; i++) out = out.split('{' + keys[i] + '}').join(String(vars[keys[i]]))
  return out
}
function kbProgressTag(payload, t) {
  var p = payload || {}
  var phase = p.phase || 'uploading'
  if (phase === 'embedding') {
    return { phase: phase, color: 'processing', label: kbFillProgress(t('plugin.knowledge.kb.progress.embedding'), { current: Number(p.current) || 0, total: Number(p.total) || 0 }) }
  }
  if (phase === 'done') return { phase: phase, color: 'success', label: t('plugin.knowledge.kb.progress.done') }
  if (phase === 'error') return { phase: phase, color: 'error', label: kbfErrText({ errorCode: p.code, error: p.error }, t) || t('plugin.knowledge.kb.error') }
  return { phase: 'uploading', color: 'processing', label: t('plugin.knowledge.kb.progress.uploading') }
}
function kbStatusLine(statusInfo, t) {
  if (!statusInfo) return null
  var s = statusInfo
  if (s.state === 'failed') {
    var real = kbfErrText(s, t)
    return (t('plugin.knowledge.kb.status.errorLabel') || 'Error:') + (real || t('plugin.knowledge.kb.state.failed') || String(s.state))
  }
  var labels = { ready: 'plugin.knowledge.kb.state.ready', initializing: 'plugin.knowledge.kb.state.loading', idle: 'plugin.knowledge.kb.state.loading', degraded: 'plugin.knowledge.kb.state.degraded', error: 'plugin.knowledge.kb.state.error' }
  var key = s.state && labels[s.state] ? labels[s.state] : 'plugin.knowledge.kb.state.unknown'
  var label = t(key) || s.state || 'unknown'
  if (s.modelsReady === false) label += ' \u00b7 ' + (t('plugin.knowledge.kb.models.notReady') || 'embedding model not ready')
  return label
}
// Pure-consumer knowledge UI for the knowledge pack.
// No import/require — runs as a dynamic client half. React + antd arrive as
// closure symbols; everything else comes through ctx. Ports the host factory
// pack (slots/factory/knowledge.tsx) so the UI can live entirely in the pack.
// Visual classes (ft-*) preserved.
//
// Seats: shell.nav.item (chrome-gated) → the KB management page
// (shell.main.knowledge), plus the ungated plugin.config page. The composer
// `@` picker (conversation.input.left, a chat/RefAtButton.tsx port) and the
// mounted-KB dock (conversation.input.dock) are GONE: the composer no longer
// picks knowledge bases, so this half registers nothing in the input row.
//
// Chrome gating mirrors the factory pack: gate each seat's REGISTRATION on
// ctx.chrome.get('knowledge', seat). Fail open when ctx.chrome is
// absent (author-time validateClientJs stub has no chrome) so the half stays
// loadable from any harness.
return (ctx) => {
  const { slots, t, chrome } = ctx

  const Text = antd.Typography ? antd.Typography.Text : null
  const chromeGate = (seat) =>
    chrome ? chrome.get('knowledge', seat) : true

  // shell.nav.item occupant (owner props passed by LeftSidebar HostSlotOutlet).
  const KnowledgeNavItem = (props) => {
    const { mainView, onMainViewChange, collapsed, preventSidebarFocus } = props
    const fullLabel = t('plugin.knowledge.nav.label') || '知识库'
    const active = mainView === 'knowledge'
    // Hand-rolled inline SVG book icon — antd icons are NOT exported into this
    // injected closure, so antd.BookOutlined would be undefined at runtime.
    const bookIcon = React.createElement(
      'svg',
      { viewBox: '0 0 1024 1024', width: 16, height: 16, fill: 'currentColor' },
      React.createElement('path', {
        d: 'M832 64H192c-17.7 0-32 14.3-32 32v832c0 17.7 14.3 32 32 32h640c17.7 0 32-14.3 32-32V96c0-17.7-14.3-32-32-32zm-260 72h96v209.9L621.5 312 572 347.4V136zm220 752H232V136h280v296.9c0 3.3 1 6.6 3 9.3a15.9 15.9 0 0 0 22.3 3.7l83.8-59.9 81.4 59.4c2.7 2 6 3.1 9.4 3.1 8.8 0 16-7.2 16-16V136h64v752z',
      }),
    )

    if (collapsed) {
      return React.createElement(
        'div',
        { style: { marginTop: 4 } },
        React.createElement(
          antd.Button,
          {
            type: 'text',
            icon: bookIcon,
            onMouseDown: preventSidebarFocus,
            onClick: () => onMainViewChange('knowledge'),
            style: active ? { color: 'var(--ft-accent)' } : undefined,
            title: fullLabel,
            'aria-label': fullLabel,
          },
        ),
      )
    }

    return React.createElement(
      'div',
      {
        className: 'ft-nav-item' + (active ? ' active' : ''),
        onMouseDown: preventSidebarFocus,
        onClick: () => onMainViewChange('knowledge'),
      },
      React.createElement(
        'span',
        { className: 'ft-nav-icon', style: { display: 'inline-flex', alignItems: 'center' } },
        bookIcon,
      ),
      // Label outside the icon span: .ft-nav-icon forces --ft-text-secondary,
      // so nesting the label there made it look faded (tavern parity).
      React.createElement('span', { className: 'ft-nav-label' }, fullLabel),
    )
  }

  // plugin.config occupant (config-page seat). UNGATED — always available
  // when the plugin is enabled, regardless of chrome pin state. Settings-only:
  // embedding mode (local/cloud) config. KB management (list/create/delete)
  // lives in the left-sidebar knowledge page (KnowledgeMain).
  const KnowledgeConfig = () => {
    const [embedCfg, setEmbedCfg] = React.useState(() => ({
      mode: (ctx.config && ctx.config.embeddingMode) || 'local',
      baseUrl: (ctx.config && ctx.config.cloudBaseUrl) || 'https://api.openai.com',
      apiKey: (ctx.config && ctx.config.cloudApiKey) || '',
      model: (ctx.config && ctx.config.cloudModel) || 'text-embedding-3-small',
      concurrency: Number.isInteger(ctx.config && ctx.config.embedConcurrency) ? ctx.config.embedConcurrency : null,
    }))
    const saveEmbedCfg = React.useCallback((next) => {
      const cfg = {
        embeddingMode: next.mode,
        cloudBaseUrl: (next.baseUrl || 'https://api.openai.com').trim().replace(/\/+$/, '') || 'https://api.openai.com',
        cloudApiKey: next.apiKey || '',
        cloudModel: next.model || 'text-embedding-3-small',
        ...(next.concurrency == null ? {} : { embedConcurrency: next.concurrency }),
      }
      try {
        if (typeof window !== 'undefined' && window.api && typeof window.api.pluginsSetConfig === 'function') {
          void window.api.pluginsSetConfig({ pluginId: 'knowledge', config: cfg })
        } else {
          console.warn('[knowledge] pluginsSetConfig unavailable')
        }
      } catch (e) {
        console.warn('[knowledge] saveEmbedCfg failed', e && e.message)
      }
    }, [])

    const children = []
    children.push(
      React.createElement(antd.Typography.Title, { level: 5, key: 'h' },
        t('plugin.knowledge.kb.title')),
    )
    children.push(
      React.createElement('div', { key: 'embed-mode', style: { marginTop: 8 } },
        React.createElement(Text ? Text : 'span', { type: 'secondary', style: { fontSize: 12, display: 'block', marginBottom: 4 } }, t('plugin.knowledge.kb.embedding.mode.label')),
        React.createElement(antd.Radio.Group, {
          value: embedCfg.mode,
          onChange: (e) => {
            const v = e && e.target ? e.target.value : e
            const next = { ...embedCfg, mode: v }
            setEmbedCfg(next)
            saveEmbedCfg(next)
          },
        },
          React.createElement(antd.Radio, { value: 'local' }, t('plugin.knowledge.kb.embedding.mode.local')),
          React.createElement(antd.Radio, { value: 'cloud' }, t('plugin.knowledge.kb.embedding.mode.cloud')),
        ),
      ),
    )
    if (embedCfg.mode === 'local') {
      children.push(
        React.createElement('div', { key: 'embed-concurrency', style: { marginTop: 8 } },
          React.createElement(Text ? Text : 'span', { type: 'secondary', style: { fontSize: 12, display: 'block', marginBottom: 4 } }, t('plugin.knowledge.kb.embedding.concurrency.label')),
          React.createElement(antd.InputNumber, {
            min: 1,
            max: 16,
            placeholder: t('plugin.knowledge.kb.embedding.concurrency.auto'),
            allowClear: true,
            value: embedCfg.concurrency,
            onChange: (v) => {
              if (v != null && (!Number.isInteger(v) || v < 1 || v > 16)) return
              const next = { ...embedCfg, concurrency: v }
              setEmbedCfg(next)
              saveEmbedCfg(next)
            },
          }),
          React.createElement(Text ? Text : 'span', { type: 'secondary', style: { fontSize: 12, display: 'block', marginTop: 4 } }, t('plugin.knowledge.kb.embedding.concurrency.hint')),
        ),
      )
    }
    if (embedCfg.mode === 'cloud') {
      children.push(
        React.createElement('div', { key: 'embed-baseUrl', style: { marginTop: 8 } },
          React.createElement(Text ? Text : 'span', { type: 'secondary', style: { fontSize: 12, display: 'block', marginBottom: 4 } }, t('plugin.knowledge.kb.embedding.cloud.baseUrl')),
          React.createElement(antd.Input, {
            value: embedCfg.baseUrl,
            placeholder: 'https://api.openai.com',
            onChange: (e) => setEmbedCfg((prev) => ({ ...prev, baseUrl: e.target.value })),
            onBlur: () => saveEmbedCfg(embedCfg),
          }),
        ),
      )
      children.push(
        React.createElement('div', { key: 'embed-apiKey', style: { marginTop: 8 } },
          React.createElement(Text ? Text : 'span', { type: 'secondary', style: { fontSize: 12, display: 'block', marginBottom: 4 } }, t('plugin.knowledge.kb.embedding.cloud.apiKey')),
          React.createElement(antd.Input, {
            value: embedCfg.apiKey,
            placeholder: 'sk-...',
            onChange: (e) => setEmbedCfg((prev) => ({ ...prev, apiKey: e.target.value })),
            onBlur: () => saveEmbedCfg(embedCfg),
          }),
        ),
      )
      children.push(
        React.createElement('div', { key: 'embed-model', style: { marginTop: 8 } },
          React.createElement(Text ? Text : 'span', { type: 'secondary', style: { fontSize: 12, display: 'block', marginBottom: 4 } }, t('plugin.knowledge.kb.embedding.cloud.model')),
          React.createElement(antd.Input, {
            value: embedCfg.model,
            placeholder: 'text-embedding-3-small',
            onChange: (e) => setEmbedCfg((prev) => ({ ...prev, model: e.target.value })),
            onBlur: () => saveEmbedCfg(embedCfg),
          }),
        ),
      )
      children.push(
        React.createElement(Text ? Text : 'span', { key: 'embed-hint', type: 'secondary', style: { fontSize: 12, display: 'block', marginTop: 8 } }, t('plugin.knowledge.kb.embedding.cloud.hint')),
      )
    }
    return React.createElement(
      'div',
      { className: 'ft-kb-config', style: { padding: '8px 0' } },
      children,
    )
  }

  const apiKb = (typeof window !== 'undefined' && window.api) || {}

  const _I = (d, w, h, fw) => React.createElement('svg', { viewBox: '0 0 1024 1024', width: w, height: h, fill: fw || 'currentColor' }, React.createElement('path', { d }))
  const iconBack = (w, h) => _I('M512 128L128 512l384 384 45.2-45.2L256.4 512l300.8-338.8z', w||16, h||16)
  const iconPlus = (w, h) => _I('M482 152h60q8 0 8 8v336h336q8 0 8 8v60q0 8-8 8H550v336q0 8-8 8h-60q-8 0-8-8V552H148q-8 0-8-8v-60q0-8 8-8h336V160q0-8 8-8z', w||12, h||12)
  const iconUpload = (w, h) => _I('M518 312c-3-3-7-4-10-4s-7 1-10 4L360 450c-5 5-5 13 0 18s13 5 18 0l105-105v312c0 7 6 13 13 13s13-6 13-13V363l105 105c5 5 13 5 18 0s5-13 0-18L518 312z M832 640c-7 0-13 6-13 13v128H205V653c0-7-6-13-13-13s-13 6-13 13v141c0 7 6 13 13 13h627c7 0 13-6 13-13V653c0-7-6-13-13-13z', w||16, h||16)
  const iconTrash = (w, h) => _I('M360 184h304v-24c0-22-18-40-40-40H400c-22 0-40 18-40 40v24z M192 184h640v64H192z M256 248h512l-24 576H280z M432 336h64v400h-64z M528 336h64v400h-64z', w||14, h||14)
  const iconEdit = (w, h) => _I('M832 512c0-7-5-12-12-12H640c-7 0-12 5-12 12v88c0 26-21 47-47 47H464c-26 0-47-21-47-47V464c0-26 21-47 47-47h88c7 0 12-5 12-12V224c0-7-5-12-12-12H336c-53 0-96 43-96 96v448c0 53 43 96 96 96h448c53 0 96-43 96-96V512z M688 128L512 304l176 176 176-176z', w||14, h||14)

  const fmtSize = (b) => { if (b >= 1048576) return (b / 1048576).toFixed(1) + ' MB'; return Math.max(1, Math.round(b / 1024)) + ' KB' }

  // KnowledgeDetail: single KB file management
  const KnowledgeDetail = (props) => {
    const kb = props.kb
    const onBack = props.onBack
    const onRefresh = props.onRefresh
    const AppCtx = antd.App && antd.App.useApp ? antd.App.useApp() : null
    const mmsg = AppCtx ? AppCtx.message : antd.message
    const [draftAdds, setDraftAdds] = React.useState([])
    const [draftRemoveIds, setDraftRemoveIds] = React.useState([])
    const [saving, setSaving] = React.useState(false)
    const draftAddsRef = React.useRef(draftAdds)
    draftAddsRef.current = draftAdds
    const savingRef = React.useRef(false)
    const [statusInfo, setStatusInfo] = React.useState(null)
    const [progress, setProgress] = React.useState({})

    const dirty = draftAdds.length > 0 || draftRemoveIds.length > 0

    React.useEffect(() => {
      const id = kb.id
      return () => {
        if (savingRef.current) return
        const left = draftAddsRef.current.map(function(p){return p.pickId})
        if (left.length > 0 && apiKb.kbDropPicks) { try{ void apiKb.kbDropPicks(id, left) } catch(e){} }
      }
    }, [kb.id])

    const loadStatus = React.useCallback(() => {
      if (!apiKb.kbStatus) return
      Promise.resolve(apiKb.kbStatus()).then(function(res){
        if (res && res.ok && res.value) setStatusInfo(res.value)
      }).catch(function(){})
    }, [])

    React.useEffect(() => { loadStatus() }, [loadStatus, kb.id, draftAdds.length, draftRemoveIds.length])

    // D6: while not ready, a status poll IS the retry. Stop once ready; clear on unmount.
    React.useEffect(() => {
      var st = statusInfo && statusInfo.state
      if (st === 'ready') return undefined
      var timer = setInterval(function(){ loadStatus() }, 2000)
      return function(){ clearInterval(timer) }
    }, [statusInfo, loadStatus])

    // Live per-row progress from the worker; every event also refreshes the
    // status line (progress arrival == activity).
    React.useEffect(() => {
      if (!apiKb.onKbProgress) return undefined
      var off = apiKb.onKbProgress(function(p){
        if (!p || typeof p !== 'object') return
        if (p.fileId) setProgress(function(prev){ var next = Object.assign({}, prev); next[p.fileId] = p; return next })
        loadStatus()
      })
      return function(){ if (typeof off === 'function') off() }
    }, [loadStatus])

    const discardDraft = React.useCallback(() => {
      if (savingRef.current) return
      const ids = draftAdds.map(function(p){return p.pickId})
      if (ids.length > 0 && apiKb.kbDropPicks) { try{ void apiKb.kbDropPicks(kb.id, ids) } catch(e){} }
      setDraftAdds([])
      setDraftRemoveIds([])
      onBack()
    }, [draftAdds, kb.id, onBack])

    const requestBack = React.useCallback(() => {
      if (savingRef.current) return
      if (!dirty) { onBack(); return }
      discardDraft()
    }, [dirty, onBack, discardDraft])

    const handlePick = () => {
      if (savingRef.current) return
      if (!apiKb.kbPickFiles) { mmsg.error(t('plugin.knowledge.kb.uploadFailed')); return }
      Promise.resolve(apiKb.kbPickFiles(kb.id)).then(function(res){
        if (!res || !res.ok) { mmsg.error((res && res.message) || t('plugin.knowledge.kb.uploadFailed')); return }
        const files = Array.isArray(res.value && res.value.files) ? res.value.files : []
        const skipped = Array.isArray(res.value && res.value.skipped) ? res.value.skipped : []
        if (skipped.length > 0) mmsg.error(skipped[0].error + (skipped.length > 1 ? ' \u00d7' + skipped.length : ''))
        if (files.length === 0) return
        setDraftAdds(function(prev){
          const seen = new Set(prev.map(function(p){return p.pickId}))
          return prev.concat(files.filter(function(f){ return f.pickId && !seen.has(f.pickId) }))
        })
      }).catch(function(){ mmsg.error(t('plugin.knowledge.kb.uploadFailed')) })
    }

    const dropDraftAdd = (pickId) => {
      setDraftAdds(function(prev){ return prev.filter(function(p){ return p.pickId !== pickId }) })
      if (apiKb.kbDropPicks) { try{ void apiKb.kbDropPicks(kb.id, [pickId]) } catch(e){} }
    }

    const markRemove = (f) => {
      setDraftRemoveIds(function(prev){ return prev.includes(f.id) ? prev : prev.concat([f.id]) })
    }

    const handleSave = () => {
      if (!dirty || savingRef.current) return
      savingRef.current = true
      setSaving(true)
      setDraftAdds(function(prev){ return prev.map(function(p){ return Object.assign({}, p, { phase: 'uploading' }) }) })
      const addIds = draftAdds.map(function(p){return p.pickId})
      Promise.resolve(apiKb.kbCommitFiles(kb.id, addIds, draftRemoveIds)).then(function(res){
        const consumed = new Set(res && res.ok && res.value && Array.isArray(res.value.consumedPickIds) ? res.value.consumedPickIds : [])
        const removed = new Set(res && res.ok && res.value && Array.isArray(res.value.removed) ? res.value.removed : [])
        if (res && res.ok) {
          setDraftAdds(function(prev){ return prev.filter(function(p){ return !consumed.has(p.pickId) }) })
          setDraftRemoveIds(function(prev){ return prev.filter(function(id){ return !removed.has(id) }) })
        }
        return Promise.resolve(onRefresh ? onRefresh() : null).then(function(){
          if (!res || !res.ok) { setDraftAdds(function(prev){ return prev.map(function(p){ var c = Object.assign({}, p); delete c.phase; return c }) }); mmsg.error((res && res.message) || t('plugin.knowledge.kb.commitFailed')); return }
          setDraftAdds(function(prev){ return prev.filter(function(p){ return !consumed.has(p.pickId) }) })
          mmsg.success(t('plugin.knowledge.kb.saveSuccess'))
        })
      }).catch(function(){ mmsg.error(t('plugin.knowledge.kb.commitFailed')) })
        .finally(function(){ savingRef.current = false; setSaving(false); loadStatus() })
    }

    const visibleFiles = React.useMemo(function(){
      const rem = new Set(draftRemoveIds)
      return (kb.files || []).filter(function(f){ return !rem.has(f.id) })
    }, [kb.files, draftRemoveIds])

    const pendingCount = (kb.files || []).filter(function(f){ return f.status === 'pending' }).length
    const queueCounts = statusInfo && statusInfo.queue
    // 队列数字只在有排队/进行中的文件时出现（旧后端没有这个键 -> 不显示）。
    const queueText = queueCounts && (queueCounts.queued > 0 || queueCounts.running > 0)
      ? ' \u00b7 ' + t('plugin.knowledge.kb.queue', { queued: queueCounts.queued, running: queueCounts.running })
      : ''
    const statusText = kb.needsReimport
      ? t('plugin.knowledge.kb.needsReimportShort')
      : pendingCount > 0
      ? (t('plugin.knowledge.kb.pending') || 'pending') + ' ' + pendingCount + queueText
      : (kbStatusLine(statusInfo, t) || (t('plugin.knowledge.kb.ready') || 'ready')) + queueText
    const statusFailed = !!(statusInfo && statusInfo.state === 'failed')

    // keep in sync with mergeDraftAndFiles.mjs
    function mergeDraftAndFiles(draftAdds, files) {
      var claimed = new Set()
      var items = []
      for (var di = 0; di < draftAdds.length; di++) {
        var d = draftAdds[di]
        var match = null
        for (var fi = 0; fi < files.length; fi++) {
          var f = files[fi]
          if (!claimed.has(f.id) && f.name === d.name && f.size === d.size) { match = f; break }
        }
        if (match && (d.phase === 'uploading' || match.status === 'pending')) {
          claimed.add(match.id)
          items.push({ kind: 'file', file: match, key: d.pickId })
        } else {
          items.push({ kind: 'draft', draft: d, key: d.pickId })
        }
      }
      for (var j = 0; j < files.length; j++) {
        var fj = files[j]
        if (!claimed.has(fj.id)) items.push({ kind: 'file', file: fj, key: fj.id })
      }
      return items
    }
    var allItems = mergeDraftAndFiles(draftAdds, visibleFiles)

    const listEl = allItems.length === 0
      ? React.createElement(antd.Empty, { description: t('plugin.knowledge.kb.noFiles'), style: { marginTop: 40 } })
      : React.createElement(antd.List, {
          size: 'small',
          dataSource: allItems,
          renderItem: function(item){
            if (item.kind === 'draft') {
              const p = item.draft
              var isUploading = p.phase === 'uploading'
              return React.createElement(antd.List.Item, { key: item.key },
                React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 8, width: '100%', flexWrap: 'wrap' } },
                  React.createElement(antd.Typography.Text || 'span', { ellipsis: true, style: { maxWidth: 320 } }, p.name),
                  React.createElement(antd.Typography.Text || 'span', { type: 'secondary', style: { fontSize: 12 } }, '.' + p.ext + ' \u00b7 ' + fmtSize(p.size)),
                  isUploading ? React.createElement(antd.Tag, { color: 'processing' }, t('plugin.knowledge.kb.uploading')) : React.createElement(antd.Tag, null, t('plugin.knowledge.kb.draftAdded')),
                  isUploading ? React.createElement('span', { style: { marginLeft: 'auto' } }) : React.createElement(antd.Button, { type: 'text', size: 'small', danger: true, icon: iconTrash(), onClick: function(){ dropDraftAdd(p.pickId) }, disabled: saving, style: { marginLeft: 'auto' }, title: t('plugin.knowledge.kb.deleteFile'), 'aria-label': t('plugin.knowledge.kb.deleteFile') })
                )
              )
            }
            const f = item.file
            const ptag = progress[f.id] ? kbProgressTag(progress[f.id], t) : null
            const tag = ptag
              ? React.createElement(antd.Tag, { color: ptag.color }, ptag.label)
              : f.status === 'error'
              ? React.createElement(antd.Tag, { color: 'error' }, kbfErrText(f, t) || f.error || t('plugin.knowledge.kb.error'))
              : f.preparingAudio
                ? React.createElement(antd.Tag, { color: 'processing' }, t('plugin.knowledge.kb.preparingAudio'))
                : f.status === 'pending'
                  ? (typeof f.embeddingTotal === 'number' && f.embeddingTotal > 0
                    ? React.createElement(antd.Tag, { color: 'processing' },
                      (t('plugin.knowledge.kb.embedding') || '正在入库')
                        .replace('{current}', String(f.embeddingDone ?? 0))
                        .replace('{total}', String(f.embeddingTotal)))
                    : React.createElement(antd.Tag, { color: 'processing' }, t('plugin.knowledge.kb.uploading')))
                  : React.createElement(antd.Tag, { color: 'success' }, t('plugin.knowledge.kb.done'))
            return React.createElement(antd.List.Item, { key: item.key },
              React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 8, width: '100%', flexWrap: 'wrap' } },
                React.createElement(antd.Typography.Text || 'span', { ellipsis: true, style: { maxWidth: 280 } }, f.name),
                React.createElement(antd.Typography.Text || 'span', { type: 'secondary', style: { fontSize: 12 } }, '.' + f.ext + ' \u00b7 ' + fmtSize(f.size)),
                tag,
                f.status === 'error' && (f.error || f.errorCode) ? React.createElement(antd.Typography.Text || 'span', { type: 'danger', style: { fontSize: 12 } }, kbfErrText(f, t) || f.error) : null,
                React.createElement(antd.Popconfirm, { title: t('plugin.knowledge.kb.deleteFileConfirmTitle'), description: (t('plugin.knowledge.kb.deleteFileConfirmBody') || '').replace('{name}', f.name), okText: t('plugin.knowledge.common.delete'), cancelText: t('plugin.knowledge.common.cancel'), okButtonProps: { danger: true }, onConfirm: function(){ markRemove(f) } },
                  React.createElement(antd.Button, { type: 'text', size: 'small', danger: true, icon: iconTrash(), disabled: saving, style: { marginLeft: 'auto' }, title: t('plugin.knowledge.kb.deleteFile'), 'aria-label': t('plugin.knowledge.kb.deleteFile') }))
              )
            )
          },
        })

    return React.createElement('div', { className: 'ft-auto-panel ft-skills-panel', style: { display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' } },
      React.createElement('div', { className: 'ft-skills-header', style: { display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', borderBottom: '1px solid var(--ft-border, #eee)' } },
        dirty
          ? React.createElement(antd.Popconfirm, { title: t('plugin.knowledge.kb.unsavedTitle'), description: t('plugin.knowledge.kb.unsavedBody'), okText: t('plugin.knowledge.common.confirm'), cancelText: t('plugin.knowledge.common.cancel'), onConfirm: requestBack },
              React.createElement(antd.Button, { type: 'text', size: 'small', icon: iconBack(), disabled: saving, title: t('plugin.knowledge.kb.back'), 'aria-label': t('plugin.knowledge.kb.back') }))
          : React.createElement(antd.Button, { type: 'text', size: 'small', icon: iconBack(), onClick: requestBack, disabled: saving, title: t('plugin.knowledge.kb.back'), 'aria-label': t('plugin.knowledge.kb.back') }),
        React.createElement(antd.Typography.Text || 'span', { strong: true, ellipsis: true, style: { fontSize: 14, flex: 1, minWidth: 0 } }, kb.name),
        React.createElement(antd.Typography.Text || 'span', { type: 'secondary', style: { fontSize: 12 }, title: statusFailed ? t('plugin.knowledge.kb.retry') : undefined }, statusText),
        React.createElement(antd.Button, { size: 'small', icon: iconUpload(), onClick: handlePick, disabled: saving, title: t('plugin.knowledge.kb.addFiles'), 'aria-label': t('plugin.knowledge.kb.addFiles') }, t('plugin.knowledge.kb.addFiles')),
        React.createElement(antd.Button, { size: 'small', onClick: function(){ if(savingRef.current) return; const ids=draftAdds.map(function(p){return p.pickId}); if(ids.length>0&&apiKb.kbDropPicks)try{void apiKb.kbDropPicks(kb.id,ids)}catch(e){}; setDraftAdds([]); setDraftRemoveIds([]) }, disabled: !dirty || saving }, t('plugin.knowledge.kb.discard')),
        React.createElement(antd.Button, { size: 'small', type: 'primary', disabled: !dirty, loading: saving, onClick: handleSave }, t('plugin.knowledge.kb.save'))
      ),
      kb.needsReimport ? React.createElement(antd.Alert, { type: 'warning', showIcon: true, message: t('plugin.knowledge.kb.needsReimport'), description: kb.needsReimportReason || undefined, style: { margin: '8px 12px 0' } }) : null,
      React.createElement(antd.Typography.Text || 'span', { type: 'secondary', style: { fontSize: 12, padding: '4px 12px' } }, t('plugin.knowledge.kb.files') + ': ' + visibleFiles.length + (draftAdds.length ? ' +' + draftAdds.length + ' draft' : '') + (draftRemoveIds.length ? ' -' + draftRemoveIds.length : '')),
      React.createElement('div', { className: 'ft-skills-body', style: { flex: 1, overflow: 'auto', padding: '8px 12px' } }, listEl)
    )
  }

  // KnowledgeMain wrapper: list + detail routing
  const KnowledgeMain = () => {
    const AppCtx2 = antd.App && antd.App.useApp ? antd.App.useApp() : null
    const mmsg2 = AppCtx2 ? AppCtx2.message : antd.message
    const [kbs, setKbs] = React.useState([])
    const [loading, setLoading] = React.useState(false)
    const [createName, setCreateName] = React.useState('')
    const [selectedId, setSelectedId] = React.useState(null)
    const [renamingId, setRenamingId] = React.useState(null)
    const [renameValue, setRenameValue] = React.useState('')

    const refresh = React.useCallback(() => {
      setLoading(true)
      return Promise.resolve(apiKb.kbList()).then(function(res){
        if (!res || !res.ok) { mmsg2.error((res && res.message) || t('plugin.knowledge.kb.loadError')); setKbs([]); return }
        setKbs(Array.isArray(res.value) ? res.value : [])
      }).catch(function(){ mmsg2.error(t('plugin.knowledge.kb.loadError')) }).finally(function(){ setLoading(false) })
    }, [])

    React.useEffect(() => { void refresh() }, [refresh])
    React.useEffect(() => {
      if (!apiKb.onKbProgress) return
      // D4: save returns before ingest finishes; refresh the list when a file
      // reaches a terminal phase (live per-row text comes from KnowledgeDetail).
      const off = apiKb.onKbProgress(function(p){
        if (p && (p.phase === 'done' || p.phase === 'error')) void refresh()
      })
      return function(){ if (typeof off === 'function') off() }
    }, [refresh])

    React.useEffect(() => {
      const hasPending = kbs.some(function(kb){ return (kb.files||[]).some(function(f){ return f.status === 'pending' }) })
      if (!hasPending) return
      const id = setInterval(function(){ void refresh() }, 2000)
      return function(){ clearInterval(id) }
    }, [kbs, refresh])

    React.useEffect(() => {
      if (selectedId && !kbs.some(function(k){ return k.id === selectedId })) setSelectedId(null)
    }, [kbs, selectedId])

    const handleCreate = () => {
      const name = createName.trim()
      if (!name) { mmsg2.warning(t('plugin.knowledge.kb.nameRequired')); return }
      Promise.resolve(apiKb.kbCreate(name)).then(function(res){
        if (res && res.ok) { setCreateName(''); void refresh() } else mmsg2.error((res && res.message) || t('plugin.knowledge.kb.loadError'))
      }).catch(function(){ mmsg2.error(t('plugin.knowledge.kb.loadError')) })
    }

    const commitRename = (kb) => {
      const name = renameValue.trim()
      setRenamingId(null)
      if (!name || name === kb.name) return
      Promise.resolve(apiKb.kbRename(kb.id, name)).then(function(res){
        if (res && res.ok) void refresh()
        else mmsg2.error((res && res.message) || t('plugin.knowledge.kb.loadError'))
      }).catch(function(){ mmsg2.error(t('plugin.knowledge.kb.loadError')) })
    }

    const handleDelete = (kb) => {
      return Promise.resolve(apiKb.kbRemove(kb.id)).then(function(res){
        if (res && res.ok) { if (selectedId === kb.id) setSelectedId(null); void refresh() }
        else mmsg2.error((res && res.message) || t('plugin.knowledge.kb.loadError'))
      }).catch(function(){ mmsg2.error(t('plugin.knowledge.kb.loadError')) })
    }

    const selected = selectedId ? kbs.find(function(k){ return k.id === selectedId }) : null
    if (selected) {
      return React.createElement(KnowledgeDetail, { key: selected.id, kb: selected, onBack: function(){ setSelectedId(null) }, onRefresh: refresh })
    }

    const listEl2 = loading && kbs.length === 0
      ? React.createElement('div', { style: { display: 'flex', justifyContent: 'center', marginTop: 40 } }, React.createElement(antd.Spin, null))
      : !loading && kbs.length === 0
        ? React.createElement(antd.Empty, { description: t('plugin.knowledge.kb.empty'), style: { marginTop: 40 } })
        : React.createElement('div', { className: 'ft-auto-list' },
            kbs.map(function(kb){
              const isRenaming = renamingId === kb.id
              return React.createElement('div', {
                key: kb.id,
                className: 'ft-auto-item',
                role: 'button',
                tabIndex: 0,
                style: { cursor: isRenaming ? 'default' : 'pointer', display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', borderBottom: '1px solid var(--ft-border, #f0f0f0)' },
                onClick: function(){ if (isRenaming) return; setSelectedId(kb.id) },
                onKeyDown: function(e){ if ((e.key === 'Enter' || e.key === ' ') && !isRenaming) { e.preventDefault(); setSelectedId(kb.id) } },
              },
                React.createElement('div', { className: 'ft-auto-item-body', style: { flex: 1, minWidth: 0 } },
                  isRenaming
                    ? React.createElement(antd.Input, {
                        size: 'small',
                        autoFocus: true,
                        value: renameValue,
                        placeholder: t('plugin.knowledge.kb.renamePlaceholder'),
                        onChange: function(e){ setRenameValue(e.target.value) },
                        onClick: function(e){ e.stopPropagation() },
                        onPressEnter: function(){ commitRename(kb) },
                        onBlur: function(){ commitRename(kb) },
                        onKeyDown: function(e){ if (e.key === 'Escape') { e.stopPropagation(); setRenamingId(null) } },
                      })
                    : React.createElement('div', { className: 'ft-auto-item-name', style: { fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, kb.name),
                  !isRenaming ? React.createElement('div', { className: 'ft-auto-item-meta', style: { fontSize: 12, color: '#999' } }, t('plugin.knowledge.kb.files') + ': ' + (kb.files||[]).length + ((kb.files||[]).some(function(f){return f.status==='pending'}) ? ' \u00b7 ' + t('plugin.knowledge.kb.pending') : '') + (kb.needsReimport ? ' \u00b7 ' + t('plugin.knowledge.kb.needsReimportShort') : '')) : null
                ),
                React.createElement(antd.Space, { size: 4, onClick: function(e){ e.stopPropagation() } },
                  !isRenaming ? React.createElement(antd.Button, { type: 'text', size: 'small', icon: iconEdit(), title: t('plugin.knowledge.kb.rename'), 'aria-label': t('plugin.knowledge.kb.rename'), onClick: function(e){ e.stopPropagation(); setRenamingId(kb.id); setRenameValue(kb.name) } }) : null,
                  React.createElement(antd.Popconfirm, { title: t('plugin.knowledge.kb.deleteConfirmTitle'), description: (t('plugin.knowledge.kb.deleteConfirmBody') || '').replace('{name}', kb.name), okText: t('plugin.knowledge.common.delete'), cancelText: t('plugin.knowledge.common.cancel'), okButtonProps: { danger: true }, onConfirm: function(){ handleDelete(kb) } },
                    React.createElement(antd.Button, { type: 'text', size: 'small', danger: true, icon: iconTrash(), title: t('plugin.knowledge.common.delete'), 'aria-label': t('plugin.knowledge.common.delete') }))
                )
              )
            })
          )

    return React.createElement('div', { className: 'ft-auto-panel ft-skills-panel', style: { display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' } },
      React.createElement('div', { className: 'ft-skills-header', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px', borderBottom: '1px solid var(--ft-border, #eee)' } },
        React.createElement(antd.Typography.Text || 'span', { strong: true, style: { fontSize: 14 } }, t('plugin.knowledge.kb.title')),
        React.createElement(antd.Space.Compact || 'div', { style: { display: 'flex' } },
          React.createElement(antd.Input, { size: 'small', style: { width: 180 }, placeholder: t('plugin.knowledge.kb.createPlaceholder'), value: createName, onChange: function(e){ setCreateName(e.target.value) }, onPressEnter: handleCreate }),
          React.createElement(antd.Button, { size: 'small', type: 'primary', icon: iconPlus(), onClick: handleCreate, title: t('plugin.knowledge.kb.create'), 'aria-label': t('plugin.knowledge.kb.create') })
        )
      ),
      React.createElement('div', { className: 'ft-skills-body', style: { flex: 1, overflow: 'auto' } }, listEl2)
    )
  }

  const disposers = []
  // UNGATED: config-page seat is always available while the plugin is enabled,
  // so no ctx.chrome gate wraps this registration (id === slug filter selects
  // it on the PluginConfigPage).
  disposers.push(
    slots.register(
      {
        name: 'plugin.config',
        id: 'knowledge',
        order: 10,
        registrant: 'knowledge',
        priority: 50,
      },
      KnowledgeConfig,
    ),
  )
  if (chromeGate('shell.nav.item')) {
    disposers.push(
      slots.register(
        {
          name: 'shell.nav.item',
          id: 'knowledge',
          order: 10,
          registrant: 'knowledge',
          priority: 50,
        },
        KnowledgeNavItem,
      ),
    )
  }
  disposers.push(
    slots.register(
      {
        name: 'shell.main.knowledge',
        id: 'knowledge',
        order: 10,
        registrant: 'knowledge',
        priority: 50,
      },
      KnowledgeMain,
    ),
  )

  return () => {
    for (const d of disposers) d()
  }
}
