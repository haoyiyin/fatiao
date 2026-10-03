// kbProgress.mjs — pure progress/status formatting for the knowledge UI.
//
// ui/client.js is a STRING evaluated with `new Function('React','antd', src)`,
// so it cannot `import` this file; it keeps a hand-copied twin of these
// functions (search "keep in sync with kbProgress.mjs" in client.js). This
// module is the unit-testable source of truth — keep both sides byte-aligned
// semantically.

// Localize a KB error by its code, falling back to the stored message. The
// backend stores codes; the raw `error` is the pre-localization fallback.
export function kbfErrText(o, t) {
  const c = o && (o.errorCode || o.fatiaoCode)
  if (c) {
    const k = 'plugin.knowledge.kb.err.' + c
    const s = t(k)
    if (s && s !== k) return s
  }
  return o && o.error ? String(o.error) : ''
}

function fill(str, vars) {
  let out = str == null ? '' : String(str)
  const entries = Object.entries(vars || {})
  for (const [k, v] of entries) out = out.split('{' + k + '}').join(String(v))
  return out
}

// knowledge:progress payload -> per-row tag descriptor { phase, color, label }.
export function progressTagFor(payload, t) {
  const p = payload || {}
  const phase = p.phase || 'uploading'
  if (phase === 'embedding') {
    return {
      phase,
      color: 'processing',
      label: fill(t('plugin.knowledge.kb.progress.embedding'), {
        current: Number(p.current) || 0,
        total: Number(p.total) || 0,
      }),
    }
  }
  if (phase === 'done') {
    return { phase, color: 'success', label: t('plugin.knowledge.kb.progress.done') }
  }
  if (phase === 'error') {
    const label = kbfErrText({ errorCode: p.code, error: p.error }, t) || t('plugin.knowledge.kb.error')
    return { phase, color: 'error', label }
  }
  return { phase: 'uploading', color: 'processing', label: t('plugin.knowledge.kb.progress.uploading') }
}

// status payload -> status-line text. `failed` shows the real error and NEVER
// appends the "not ready" suffix; other non-ready states keep the suffix.
export function kbStatusLine(statusInfo, t) {
  if (!statusInfo) return null
  const s = statusInfo
  if (s.state === 'failed') {
    const real = kbfErrText(s, t)
    return (
      (t('plugin.knowledge.kb.status.errorLabel') || 'Error:') +
      (real || t('plugin.knowledge.kb.state.failed') || String(s.state))
    )
  }
  const labels = {
    ready: 'plugin.knowledge.kb.state.ready',
    initializing: 'plugin.knowledge.kb.state.loading',
    idle: 'plugin.knowledge.kb.state.loading',
    degraded: 'plugin.knowledge.kb.state.degraded',
    error: 'plugin.knowledge.kb.state.error',
  }
  const key = s.state && labels[s.state] ? labels[s.state] : 'plugin.knowledge.kb.state.unknown'
  let label = t(key) || s.state || 'unknown'
  if (s.modelsReady === false) {
    label += ' \u00b7 ' + (t('plugin.knowledge.kb.models.notReady') || 'embedding model not ready')
  }
  return label
}

// Locale keys this module renders. ui/kbProgress.selfcheck.mjs asserts each one
// exists in both `zh` and `en`, and that the `kb.progress.*` namespace has no
// unreferenced strays (both directions).
export const KB_PROGRESS_KEYS = Object.freeze([
  'plugin.knowledge.kb.status.errorLabel',
  'plugin.knowledge.kb.state.failed',
  'plugin.knowledge.kb.state.ready',
  'plugin.knowledge.kb.state.loading',
  'plugin.knowledge.kb.state.degraded',
  'plugin.knowledge.kb.state.error',
  'plugin.knowledge.kb.state.unknown',
  'plugin.knowledge.kb.models.notReady',
  'plugin.knowledge.kb.error',
  'plugin.knowledge.kb.progress.uploading',
  'plugin.knowledge.kb.progress.embedding',
  'plugin.knowledge.kb.progress.done',
  'plugin.knowledge.kb.retry',
])
