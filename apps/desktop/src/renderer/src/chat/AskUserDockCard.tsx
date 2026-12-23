import { useEffect, useState } from 'react'
import { Button, Checkbox, Input } from 'antd'
import { t, type AppLocale, type MessageKey } from '../i18n/i18n'

export type AskUserDockKind = 'select' | 'multi_select' | 'input' | 'confirm'

export interface AskUserDockOption {
  label: string
  description?: string
  preview?: string
}

export interface AskUserDockItem {
  requestId: string
  sessionId: string
  askKind: AskUserDockKind
  title: string
  message: string
  options: AskUserDockOption[]
  placeholder: string
  allowCustom: boolean
}

const ASK_KINDS: ReadonlySet<string> = new Set(['select', 'multi_select', 'input', 'confirm'])

/** Safely normalise either the legacy string[] options or the native option objects. */
export function normalizeAskOptions(raw: unknown): AskUserDockOption[] {
  if (!Array.isArray(raw)) return []
  const out: AskUserDockOption[] = []
  for (const entry of raw) {
    if (typeof entry === 'string') {
      if (entry.trim()) out.push({ label: entry })
      continue
    }
    if (!entry || typeof entry !== 'object') continue
    const rec = entry as Record<string, unknown>
    const label =
      typeof rec.label === 'string'
        ? rec.label
        : typeof rec.value === 'string'
          ? rec.value
          : ''
    if (!label.trim()) continue
    const option: AskUserDockOption = { label }
    if (typeof rec.description === 'string' && rec.description) option.description = rec.description
    if (typeof rec.preview === 'string' && rec.preview) option.preview = rec.preview
    out.push(option)
  }
  return out
}

/** Unknown ask kinds fall back to the single-select card, matching the host. */
export function deriveAskKind(raw: unknown): AskUserDockKind {
  return typeof raw === 'string' && ASK_KINDS.has(raw) ? (raw as AskUserDockKind) : 'select'
}

/** Parse an `ask_user` agent event into the dock item shape (null when invalid). */
export function parseAskUserEvent(payload: unknown): AskUserDockItem | null {
  if (!payload || typeof payload !== 'object') return null
  const p = payload as Record<string, unknown>
  if (p.kind !== 'ask_user') return null
  if (typeof p.requestId !== 'string' || p.requestId.length === 0) return null
  if (p.sessionId == null) return null
  const sessionId = String(p.sessionId)
  if (!sessionId) return null
  const rawOptions = p.askOptions !== undefined ? p.askOptions : p.options
  return {
    requestId: p.requestId,
    sessionId,
    askKind: deriveAskKind(p.askKind),
    title: typeof p.title === 'string' ? p.title : '',
    message: typeof p.message === 'string' ? p.message : '',
    options: normalizeAskOptions(rawOptions),
    placeholder: typeof p.placeholder === 'string' ? p.placeholder : '',
    allowCustom: p.allowCustom !== false,
  }
}

/**
 * Pure queue reducer: enqueue session-scoped ask events and clear matching
 * requestIds on answer/terminal events. Returns the same Map when nothing
 * changed so subscribers do not re-render spuriously.
 */
export function nextAskQueues(
  current: Map<string, AskUserDockItem[]>,
  payload: unknown,
): Map<string, AskUserDockItem[]> {
  if (!payload || typeof payload !== 'object') return current
  const p = payload as Record<string, unknown>
  const kind = typeof p.kind === 'string' ? p.kind : ''

  if (kind === 'ask_user') {
    const item = parseAskUserEvent(payload)
    if (!item) return current
    const existing = current.get(item.sessionId) ?? []
    if (existing.some((x) => x.requestId === item.requestId)) return current
    const next = new Map(current)
    const queue = existing.slice()
    queue.push(item)
    next.set(item.sessionId, queue)
    return next
  }

  if (
    kind === 'ask_user_answered' ||
    kind === 'done' ||
    kind === 'cancelled' ||
    kind === 'error'
  ) {
    const requestId = p.requestId != null ? String(p.requestId) : ''
    const sessionId = p.sessionId != null ? String(p.sessionId) : ''
    const next = new Map(current)
    if (requestId) {
      let changed = false
      for (const [key, list] of next) {
        const filtered = list.filter((x) => x.requestId !== requestId)
        if (filtered.length !== list.length) {
          changed = true
          if (filtered.length > 0) next.set(key, filtered)
          else next.delete(key)
        }
      }
      return changed ? next : current
    }
    if (
      sessionId &&
      (kind === 'done' || kind === 'cancelled' || kind === 'error') &&
      next.has(sessionId)
    ) {
      const copy = new Map(next)
      copy.delete(sessionId)
      return copy
    }
  }
  return current
}

export function canSubmitMultiSelect(selected: readonly string[], custom: string): boolean {
  return selected.length > 0 || custom.trim().length > 0
}

/** Build the real string[] answer: checked labels plus an optional custom value. */
export function buildMultiSelectAnswer(selected: readonly string[], custom: string): string[] {
  const out: string[] = []
  for (const value of selected) {
    if (typeof value === 'string' && value.length > 0 && !out.includes(value)) out.push(value)
  }
  const trimmed = custom.trim()
  if (trimmed.length > 0 && !out.includes(trimmed)) out.push(trimmed)
  return out
}

const askQueues = new Map<string, AskUserDockItem[]>()
const askListeners = new Set<() => void>()
let askUnsubscribe: (() => void) | null = null

function notifyAskListeners(): void {
  for (const fn of askListeners) {
    try {
      fn()
    } catch {
      /* ignore listener failures */
    }
  }
}

function ensureAskSubscription(): void {
  if (askUnsubscribe) return
  const api = typeof window !== 'undefined' ? window.api : undefined
  if (typeof api?.onAgentLog !== 'function') return
  askUnsubscribe = api.onAgentLog((payload: unknown) => {
    const next = nextAskQueues(askQueues, payload)
    if (next === askQueues) return
    askQueues.clear()
    for (const [key, value] of next) askQueues.set(key, value)
    notifyAskListeners()
  })
}

function releaseAskSubscription(): void {
  if (askListeners.size > 0 || !askUnsubscribe) return
  try {
    askUnsubscribe()
  } catch {
    /* ignore unsubscribe failures */
  }
  askUnsubscribe = null
}

function removeAskRequest(sessionId: string, requestId: string): void {
  const next = nextAskQueues(askQueues, {
    kind: 'ask_user_answered',
    requestId,
    sessionId,
  })
  if (next === askQueues) return
  askQueues.clear()
  for (const [key, value] of next) askQueues.set(key, value)
  notifyAskListeners()
}

export function AskUserDockCard({
  sessionId,
  locale,
}: {
  sessionId: string | null | undefined
  locale: AppLocale
}): JSX.Element | null {
  const sid = sessionId ? String(sessionId) : ''
  const [tick, setTick] = useState(0)
  const [selected, setSelected] = useState<string[]>([])
  const [customOpen, setCustomOpen] = useState(false)
  const [customText, setCustomText] = useState('')
  const [inputText, setInputText] = useState('')

  useEffect(() => {
    if (!sid) return undefined
    ensureAskSubscription()
    const listener = (): void => setTick((n) => (n + 1) % 1_000_000_000)
    askListeners.add(listener)
    listener()
    return () => {
      askListeners.delete(listener)
      releaseAskSubscription()
    }
  }, [sid])

  const active = sid ? askQueues.get(sid)?.[0] ?? null : null
  const activeRequestId = active ? active.requestId : null

  useEffect(() => {
    setSelected([])
    setCustomOpen(false)
    setCustomText('')
    setInputText('')
  }, [activeRequestId])

  // `tick` is read so the module-store subscription always re-renders this card.
  void tick

  if (!sid) return null
  if (!active) return null

  const answer = (value: string | string[] | boolean | null): void => {
    const api = typeof window !== 'undefined' ? window.api : undefined
    if (typeof api?.agentAnswer === 'function') {
      try {
        void Promise.resolve(
          api.agentAnswer({ requestId: active.requestId, value }),
        ).catch(() => {})
      } catch {
        /* ignore bridge failures — the host will emit a terminal event */
      }
    }
    removeAskRequest(sid, active.requestId)
  }

  const toggleOption = (label: string): void => {
    setSelected((cur) =>
      cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label],
    )
  }

  const title =
    active.title && active.title !== 'undefined'
      ? active.title
      : t(locale, 'askUser.title' as MessageKey)

  const optionNodes = active.options.map((opt, index) => (
    <button
      key={`${index}-${opt.label}`}
      type="button"
      className="ft-ask-dock-option"
      onClick={() => (active.askKind === 'multi_select' ? toggleOption(opt.label) : answer(opt.label))}
    >
      {active.askKind === 'multi_select' && (
        <Checkbox
          checked={selected.includes(opt.label)}
          tabIndex={-1}
          onClick={(e) => e.stopPropagation()}
          onChange={() => toggleOption(opt.label)}
        />
      )}
      <span className="ft-ask-dock-option-body">
        <span className="ft-ask-dock-option-label">{opt.label}</span>
        {opt.description && (
          <span className="ft-ask-dock-option-desc">{opt.description}</span>
        )}
        {opt.preview && <pre className="ft-ask-dock-option-preview">{opt.preview}</pre>}
      </span>
    </button>
  ))

  return (
    <div className="ft-ask-dock-card" data-request-id={active.requestId}>
      <div className="ft-ask-dock-title">{title}</div>
      {active.message && <div className="ft-ask-dock-message">{active.message}</div>}

      {active.askKind === 'confirm' && (
        <div className="ft-ask-dock-actions">
          <Button onClick={() => answer(false)}>{t(locale, 'askUser.no' as MessageKey)}</Button>
          <Button type="primary" onClick={() => answer(true)}>
            {t(locale, 'askUser.yes' as MessageKey)}
          </Button>
        </div>
      )}

      {active.askKind === 'input' && (
        <>
          <Input.TextArea
            rows={3}
            value={inputText}
            placeholder={
              active.placeholder || t(locale, 'askUser.typeSomething' as MessageKey)
            }
            onChange={(e) => setInputText(e.target.value)}
          />
          <div className="ft-ask-dock-actions">
            <Button onClick={() => answer(null)}>
              {t(locale, 'askUser.cancel' as MessageKey)}
            </Button>
            <Button
              type="primary"
              disabled={inputText.trim().length === 0}
              onClick={() => answer(inputText.trim())}
            >
              {t(locale, 'askUser.ok' as MessageKey)}
            </Button>
          </div>
        </>
      )}

      {(active.askKind === 'select' || active.askKind === 'multi_select') && (
        <>
          <div className="ft-ask-dock-options">{optionNodes}</div>
          {active.allowCustom && (
            <div className="ft-ask-dock-other">
              <Button
                type="text"
                size="small"
                className="ft-ask-dock-other-toggle"
                onClick={() => setCustomOpen((v) => !v)}
              >
                {t(locale, 'askUser.other' as MessageKey)}
              </Button>
              {customOpen && (
                <Input.TextArea
                  rows={2}
                  value={customText}
                  placeholder={t(locale, 'askUser.otherPlaceholder' as MessageKey)}
                  onChange={(e) => setCustomText(e.target.value)}
                />
              )}
            </div>
          )}
          <div className="ft-ask-dock-actions">
            <Button onClick={() => answer(null)}>
              {t(locale, 'askUser.cancel' as MessageKey)}
            </Button>
            {active.askKind === 'multi_select' ? (
              <Button
                type="primary"
                disabled={!canSubmitMultiSelect(selected, customOpen ? customText : '')}
                onClick={() =>
                  answer(buildMultiSelectAnswer(selected, customOpen ? customText : ''))
                }
              >
                {t(locale, 'askUser.ok' as MessageKey)}
              </Button>
            ) : (
              customOpen && (
                <Button
                  type="primary"
                  disabled={customText.trim().length === 0}
                  onClick={() => answer(customText.trim())}
                >
                  {t(locale, 'askUser.ok' as MessageKey)}
                </Button>
              )
            )}
          </div>
        </>
      )}
    </div>
  )
}
