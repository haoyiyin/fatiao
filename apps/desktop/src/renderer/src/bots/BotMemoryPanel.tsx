/**
 * Bot Config ▸ Memory. Per-bot core memory (USER.md / MEMORY.md /
 * failures.md), structured fact store, pending consolidation suggestions and consolidation log.
 *
 * STRICTLY bot-scoped: every call passes `botId`, stale async responses are
 * dropped through `seqRef`/`aliveRef` on bot switch/unmount, and live updates
 * only follow `window.api.bots.onChanged` events for this bot's memory kind.
 * The renderer never names a plugin slug; the host owns the routing.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  App,
  Button,
  Empty,
  Input,
  Modal,
  Popconfirm,
  Segmented,
  Select,
  Spin,
  Tag,
  Typography,
} from 'antd'
import {
  CheckOutlined,
  ClockCircleOutlined,
  CloseOutlined,
  DeleteOutlined,
  EditOutlined,
  HistoryOutlined,
  PlusOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons'
import { localeToLangTag, t } from '../i18n/i18n'

const { Text } = Typography
const MEMORY_TOAST_KEY = 'bot-memory-status'

const MEMORY_TARGETS: readonly BotMemoryTarget[] = ['user', 'memory', 'failure']
const FACT_CATEGORIES: readonly BotFactCategory[] = ['user_pref', 'project', 'tool', 'general']
const FACT_ORIGINS: readonly BotFactOrigin[] = ['said', 'confirmed', 'inferred', 'unknown']
const MEMORY_CHAR_LIMITS: Record<BotMemoryTarget, number> = { user: 5000, memory: 5000, failure: 10000 }

type MemorySubTab = 'core' | 'facts' | 'log'
type MemoryFilter = 'all' | BotMemoryTarget
type FactCategoryFilter = 'all' | BotFactCategory

interface EditingMemory {
  target: BotMemoryTarget
  oldContent: string
  content: string
}

function valueOf<T>(raw: unknown): T | null {
  if (raw && typeof raw === 'object' && (raw as { ok?: unknown }).ok === true) {
    return ((raw as { value?: T }).value ?? null) as T | null
  }
  return null
}

function messageOf(raw: unknown): string {
  if (raw && typeof raw === 'object') {
    const m = (raw as { message?: unknown }).message
    if (typeof m === 'string' && m) return m
  }
  return ''
}

function formatWhen(locale: string, ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts)) return ''
  try {
    return new Date(ts).toLocaleString(localeToLangTag(locale))
  } catch {
    return new Date(ts).toISOString()
  }
}

function parseEntityInput(raw: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const part of raw.split(/[,，\n]+/)) {
    const value = part.trim()
    if (!value || seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out
}

function suggestionKindLabel(locale: string, kind: string): string {
  const known = new Set([
    'confirm_inferred',
    'resolve_conflict',
    'merge_duplicate',
    'prune_stale',
    'memory_pressure',
  ])
  return known.has(kind) ? t(locale, `bot.memory.suggestion.kind.${kind}`) : kind
}

function triggerLabel(locale: string, trigger: string): string {
  if (trigger === 'manual' || trigger === 'scheduled' || trigger === 'catchup') {
    return t(locale, `bot.memory.log.trigger.${trigger}`)
  }
  return trigger
}

function memoryConsolidationStatusLabel(locale: string, status: string): string {
  if (status === 'ok' || status === 'noop' || status === 'error') {
    return t(locale, `bot.memory.log.status.${status}`)
  }
  return status
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function formatRunSummary(locale: string, run: BotConsolidationRun): string {
  if (run.status === 'noop') return t(locale, 'bot.memory.log.status.noop')
  const s = run.stats && typeof run.stats === 'object' ? (run.stats as Record<string, unknown>) : null
  if (
    s &&
    (typeof s.newMessages === 'number' ||
      typeof s.extracted === 'number' ||
      typeof s.promoted === 'number')
  ) {
    return t(locale, 'bot.memory.log.runStats', {
      scanned: String(num(s.newMessages)),
      extracted: String(num(s.extracted)),
      promoted: String(num(s.promoted)),
      merged: String(num(s.merged)),
      suggestions: String(num(s.suggestionsCreated ?? s.pendingSuggestions)),
    })
  }
  return run.summary || ''
}

export function BotMemoryPanel({ botId, locale }: { botId: string; locale: string }): JSX.Element {
  const { message } = App.useApp()
  const notifySuccess = (content: string): void => {
    message.success({ key: MEMORY_TOAST_KEY, content, className: 'ft-bot-memory-toast' })
  }
  const notifyError = (content: string): void => {
    message.error({ key: MEMORY_TOAST_KEY, content, className: 'ft-bot-memory-toast' })
  }
  const aliveRef = useRef(true)
  const seqRef = useRef(0)
  const factsSeqRef = useRef(0)
  const historySeqRef = useRef(0)

  const [tab, setTab] = useState<MemorySubTab>('core')
  const [loading, setLoading] = useState(true)
  const [memory, setMemory] = useState<BotMemorySnapshot>({ entries: [], counts: {} })
  const [status, setStatus] = useState<BotConsolidationStatus | null>(null)

  // Core memory controls
  const [memoryFilter, setMemoryFilter] = useState<MemoryFilter>('all')
  const [addTarget, setAddTarget] = useState<BotMemoryTarget>('memory')
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [editingMemory, setEditingMemory] = useState<EditingMemory | null>(null)

  // Consolidation controls
  const [organizing, setOrganizing] = useState(false)
  const [resolvingId, setResolvingId] = useState<number | null>(null)

  // Fact controls
  const [facts, setFacts] = useState<BotFactRecord[]>([])
  const [factsLoading, setFactsLoading] = useState(true)
  const [factSearch, setFactSearch] = useState('')
  const [appliedSearch, setAppliedSearch] = useState('')
  const [factStatusFilter, setFactStatusFilter] = useState<'active' | 'ended' | 'all'>('active')
  const [factCategoryFilter, setFactCategoryFilter] = useState<FactCategoryFilter>('all')
  const [factDraft, setFactDraft] = useState('')
  const [factDraftCategory, setFactDraftCategory] = useState<BotFactCategory>('general')
  const [factDraftEntities, setFactDraftEntities] = useState('')
  const [factBusy, setFactBusy] = useState(false)
  const [editingFact, setEditingFact] = useState<BotFactRecord | null>(null)
  const [factEditContent, setFactEditContent] = useState('')
  const [factEditCategory, setFactEditCategory] = useState<BotFactCategory>('general')
  const [factEditOrigin, setFactEditOrigin] = useState<BotFactOrigin>('unknown')
  const [factEditMode, setFactEditMode] = useState<'correct' | 'change'>('correct')
  const [factEditEntities, setFactEditEntities] = useState('')
  const [factSaving, setFactSaving] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [historyFact, setHistoryFact] = useState<BotFactRecord | null>(null)
  const [historyRows, setHistoryRows] = useState<BotFactVersion[]>([])
  const [historyLoading, setHistoryLoading] = useState(false)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      seqRef.current++
      factsSeqRef.current++
      historySeqRef.current++
    }
  }, [botId])

  useEffect(() => {
    setTab('core')
    setMemory({ entries: [], counts: {} })
    setStatus(null)
    setMemoryFilter('all')
    setAddTarget('memory')
    setDraft('')
    setEditingMemory(null)
    setFacts([])
    setFactSearch('')
    setAppliedSearch('')
    setFactStatusFilter('active')
    setFactCategoryFilter('all')
    setFactDraft('')
    setFactDraftCategory('general')
    setFactDraftEntities('')
    setEditingFact(null)
    setHistoryOpen(false)
    setHistoryFact(null)
    setHistoryRows([])
  }, [botId])

  const loadMain = useCallback(() => {
    if (!aliveRef.current) return
    const seq = ++seqRef.current
    setLoading(true)
    void Promise.all([window.api.bots.memoryList(botId), window.api.bots.memoryConsolidationStatus(botId)])
      .then(([memoryRes, statusRes]) => {
        if (!aliveRef.current || seq !== seqRef.current) return
        if ((memoryRes as { ok?: boolean })?.ok) {
          const value = valueOf<BotMemorySnapshot>(memoryRes)
          setMemory({
            entries: Array.isArray(value?.entries) ? value.entries : [],
            counts: value?.counts && typeof value.counts === 'object' ? value.counts : {},
          })
        } else {
          notifyError(messageOf(memoryRes) || t(locale, 'bot.memory.loadFailed'))
          setMemory({ entries: [], counts: {} })
        }
        if ((statusRes as { ok?: boolean })?.ok) {
          setStatus(valueOf<BotConsolidationStatus>(statusRes))
        } else {
          setStatus(null)
        }
      })
      .catch((err) => {
        if (!aliveRef.current || seq !== seqRef.current) return
        notifyError(err instanceof Error ? err.message : t(locale, 'bot.memory.loadFailed'))
        setMemory({ entries: [], counts: {} })
        setStatus(null)
      })
      .finally(() => {
        if (!aliveRef.current || seq !== seqRef.current) return
        setLoading(false)
      })
  }, [botId, locale, message])

  useEffect(() => {
    loadMain()
  }, [loadMain])

  const loadFacts = useCallback(() => {
    if (!aliveRef.current) return
    const seq = ++factsSeqRef.current
    setFactsLoading(true)
    const opts: BotFactsListOpts = {}
    if (appliedSearch) opts.query = appliedSearch
    opts.status = factStatusFilter
    if (factCategoryFilter !== 'all') opts.category = factCategoryFilter
    void window.api.bots
      .factsList(botId, opts)
      .then((res) => {
        if (!aliveRef.current || seq !== factsSeqRef.current) return
        if (!(res as { ok?: boolean })?.ok) {
          notifyError(messageOf(res) || t(locale, 'bot.memory.facts.loadFailed'))
          setFacts([])
          return
        }
        const value = valueOf<BotFactRecord[]>(res)
        setFacts(Array.isArray(value) ? value : [])
      })
      .catch((err) => {
        if (!aliveRef.current || seq !== factsSeqRef.current) return
        notifyError(err instanceof Error ? err.message : t(locale, 'bot.memory.facts.loadFailed'))
        setFacts([])
      })
      .finally(() => {
        if (!aliveRef.current || seq !== factsSeqRef.current) return
        setFactsLoading(false)
      })
  }, [botId, appliedSearch, factStatusFilter, factCategoryFilter, locale, message])

  useEffect(() => {
    loadFacts()
  }, [loadFacts])

  useEffect(() => {
    const unsubscribe = window.api.bots.onChanged((payload) => {
      if (!payload || payload.kind !== 'memory' || payload.botId !== botId) return
      if (!aliveRef.current) return
      loadMain()
      loadFacts()
    })
    return unsubscribe
  }, [botId, loadMain, loadFacts])

  const memoryChars = useMemo(() => {
    const chars: Record<BotMemoryTarget, number> = { user: 0, memory: 0, failure: 0 }
    for (const row of memory.entries) {
      if (row.target in chars) chars[row.target] += row.content.length
    }
    return chars
  }, [memory.entries])

  const filteredMemory = useMemo(
    () => memory.entries.filter((row) => memoryFilter === 'all' || row.target === memoryFilter),
    [memory.entries, memoryFilter],
  )

  const pendingSuggestions = status?.pendingSuggestions ?? []

  const runConsolidation = async (): Promise<void> => {
    if (organizing) return
    setOrganizing(true)
    try {
      const res = await window.api.bots.memoryConsolidationRun(botId)
      if (!aliveRef.current) return
      if (!(res as { ok?: boolean })?.ok) {
        notifyError(messageOf(res) || t(locale, 'bot.memory.organizeFailed'))
        return
      }
      const result = valueOf<BotConsolidationCycleResult>(res)
      notifySuccess(
        t(locale, 'bot.memory.organizeDone', {
          extracted: result?.extracted ?? 0,
          merged: result?.merged ?? 0,
          suggestions: result?.suggestionCount ?? 0,
        }),
      )
      loadMain()
      loadFacts()
    } catch (err) {
      if (!aliveRef.current) return
      notifyError(err instanceof Error ? err.message : t(locale, 'bot.memory.organizeFailed'))
    } finally {
      if (aliveRef.current) setOrganizing(false)
    }
  }

  const resolveSuggestion = async (id: number, decision: 'accept' | 'dismiss'): Promise<void> => {
    if (resolvingId !== null) return
    setResolvingId(id + (decision === 'dismiss' ? 1_000_000 : 0))
    try {
      const res = await window.api.bots.memorySuggestionResolve(botId, id, decision)
      if (!aliveRef.current) return
      if (!(res as { ok?: boolean })?.ok) {
        notifyError(messageOf(res) || t(locale, 'bot.memory.resolveFailed'))
        return
      }
      notifySuccess(
        t(locale, decision === 'accept' ? 'bot.memory.resolvedAccepted' : 'bot.memory.resolvedDismissed'),
      )
      loadMain()
      loadFacts()
    } catch (err) {
      if (!aliveRef.current) return
      notifyError(err instanceof Error ? err.message : t(locale, 'bot.memory.resolveFailed'))
    } finally {
      if (aliveRef.current) setResolvingId(null)
    }
  }

  const addMemory = async (): Promise<void> => {
    const content = draft.trim()
    if (!content) return
    setBusy(true)
    try {
      const res = await window.api.bots.memoryAdd(botId, content, addTarget)
      if (!aliveRef.current) return
      if (!(res as { ok?: boolean })?.ok) {
        notifyError(messageOf(res) || t(locale, 'bot.memory.addFailed'))
        return
      }
      setDraft('')
      loadMain()
    } catch (err) {
      if (!aliveRef.current) return
      notifyError(err instanceof Error ? err.message : t(locale, 'bot.memory.addFailed'))
    } finally {
      if (aliveRef.current) setBusy(false)
    }
  }

  const saveMemory = async (): Promise<void> => {
    if (!editingMemory) return
    const content = editingMemory.content.trim()
    if (!content) return
    setBusy(true)
    try {
      const res = await window.api.bots.memoryUpdate(
        botId,
        editingMemory.target,
        editingMemory.oldContent,
        content,
      )
      if (!aliveRef.current) return
      if (!(res as { ok?: boolean })?.ok) {
        notifyError(messageOf(res) || t(locale, 'bot.memory.saveFailed'))
        return
      }
      notifySuccess(t(locale, 'bot.memory.updated'))
      setEditingMemory(null)
      loadMain()
    } catch (err) {
      if (!aliveRef.current) return
      notifyError(err instanceof Error ? err.message : t(locale, 'bot.memory.saveFailed'))
    } finally {
      if (aliveRef.current) setBusy(false)
    }
  }

  const removeMemory = async (row: BotMemoryEntry): Promise<void> => {
    try {
      const res = await window.api.bots.memoryRemove(botId, row.target, row.content)
      if (!aliveRef.current) return
      if (!(res as { ok?: boolean })?.ok) {
        notifyError(messageOf(res) || t(locale, 'bot.memory.removeFailed'))
        return
      }
      if (editingMemory && editingMemory.oldContent === row.content && editingMemory.target === row.target) {
        setEditingMemory(null)
      }
      loadMain()
    } catch (err) {
      if (!aliveRef.current) return
      notifyError(err instanceof Error ? err.message : t(locale, 'bot.memory.removeFailed'))
    }
  }

  const addFact = async (): Promise<void> => {
    const content = factDraft.trim()
    if (!content) return
    setFactBusy(true)
    try {
      const entities = parseEntityInput(factDraftEntities)
      const input: BotFactInput = {
        content,
        category: factDraftCategory,
        origin: 'said',
        ...(entities.length > 0 ? { entities } : {}),
      }
      const res = await window.api.bots.factsAdd(botId, input)
      if (!aliveRef.current) return
      if (!(res as { ok?: boolean })?.ok) {
        notifyError(messageOf(res) || t(locale, 'bot.memory.facts.addFailed'))
        return
      }
      setFactDraft('')
      setFactDraftEntities('')
      notifySuccess(t(locale, 'bot.memory.facts.added'))
      loadFacts()
      loadMain()
    } catch (err) {
      if (!aliveRef.current) return
      notifyError(err instanceof Error ? err.message : t(locale, 'bot.memory.facts.addFailed'))
    } finally {
      if (aliveRef.current) setFactBusy(false)
    }
  }

  const openFactEdit = (fact: BotFactRecord): void => {
    setEditingFact(fact)
    setFactEditContent(fact.content)
    setFactEditCategory(fact.category)
    setFactEditOrigin(fact.origin)
    setFactEditMode('correct')
    setFactEditEntities(fact.entities.join(', '))
  }

  const closeFactEdit = (): void => {
    setEditingFact(null)
    setFactEditContent('')
    setFactEditEntities('')
  }

  const saveFactEdit = async (): Promise<void> => {
    if (!editingFact) return
    const content = factEditContent.trim()
    if (!content) return
    setFactSaving(true)
    try {
      const res = await window.api.bots.factsUpdate(botId, editingFact.id, {
        mode: factEditMode,
        content,
        category: factEditCategory,
        origin: factEditOrigin,
        entities: parseEntityInput(factEditEntities),
        expectVersion: editingFact.versionId,
      })
      if (!aliveRef.current) return
      if (!(res as { ok?: boolean })?.ok) {
        notifyError(messageOf(res) || t(locale, 'bot.memory.facts.saveFailed'))
        return
      }
      notifySuccess(t(locale, 'bot.memory.facts.saved'))
      closeFactEdit()
      loadFacts()
      loadMain()
    } catch (err) {
      if (!aliveRef.current) return
      notifyError(err instanceof Error ? err.message : t(locale, 'bot.memory.facts.saveFailed'))
    } finally {
      if (aliveRef.current) setFactSaving(false)
    }
  }

  const endFact = async (fact: BotFactRecord): Promise<void> => {
    try {
      const res = await window.api.bots.factsUpdate(botId, fact.id, { mode: 'end' })
      if (!aliveRef.current) return
      if (!(res as { ok?: boolean })?.ok) {
        notifyError(messageOf(res) || t(locale, 'bot.memory.facts.endFailed'))
        return
      }
      notifySuccess(t(locale, 'bot.memory.facts.ended'))
      loadFacts()
      loadMain()
    } catch (err) {
      if (!aliveRef.current) return
      notifyError(err instanceof Error ? err.message : t(locale, 'bot.memory.facts.endFailed'))
    }
  }

  const forgetFact = async (fact: BotFactRecord): Promise<void> => {
    try {
      const res = await window.api.bots.factsForget(botId, fact.id)
      if (!aliveRef.current) return
      if (!(res as { ok?: boolean })?.ok) {
        notifyError(messageOf(res) || t(locale, 'bot.memory.facts.forgetFailed'))
        return
      }
      notifySuccess(t(locale, 'bot.memory.facts.forgotten'))
      if (historyFact?.id === fact.id) setHistoryOpen(false)
      loadFacts()
      loadMain()
    } catch (err) {
      if (!aliveRef.current) return
      notifyError(err instanceof Error ? err.message : t(locale, 'bot.memory.facts.forgetFailed'))
    }
  }

  const openHistory = (fact: BotFactRecord): void => {
    if (!aliveRef.current) return
    const seq = ++historySeqRef.current
    setHistoryFact(fact)
    setHistoryOpen(true)
    setHistoryRows([])
    setHistoryLoading(true)
    void window.api.bots
      .factsHistory(botId, fact.id)
      .then((res) => {
        if (!aliveRef.current || seq !== historySeqRef.current) return
        if (!(res as { ok?: boolean })?.ok) {
          notifyError(messageOf(res) || t(locale, 'bot.memory.facts.historyFailed'))
          return
        }
        const value = valueOf<BotFactVersion[]>(res)
        setHistoryRows(Array.isArray(value) ? value : [])
      })
      .catch((err) => {
        if (!aliveRef.current || seq !== historySeqRef.current) return
        notifyError(err instanceof Error ? err.message : t(locale, 'bot.memory.facts.historyFailed'))
      })
      .finally(() => {
        if (!aliveRef.current || seq !== historySeqRef.current) return
        setHistoryLoading(false)
      })
  }

  const closeHistory = (): void => {
    historySeqRef.current++
    setHistoryOpen(false)
    setHistoryFact(null)
    setHistoryRows([])
    setHistoryLoading(false)
  }

  const factCategoryOptions = useMemo(
    () => [
      { value: 'all', label: t(locale, 'bot.memory.facts.category.all') },
      ...FACT_CATEGORIES.map((c) => ({ value: c, label: t(locale, `bot.memory.facts.category.${c}`) })),
    ],
    [locale],
  )

  const factStatusOptions = useMemo(
    () => [
      { value: 'active', label: t(locale, 'bot.memory.facts.status.active') },
      { value: 'ended', label: t(locale, 'bot.memory.facts.status.ended') },
      { value: 'all', label: t(locale, 'bot.memory.facts.status.all') },
    ],
    [locale],
  )

  const memoryConsolidationRuns = status?.recentRuns?.length
    ? status.recentRuns
    : status?.lastRun
      ? [status.lastRun]
      : []

  return (
    <div
      className="ft-botconfig-panel ft-bot-memory"
      role="tabpanel"
      id="ft-bot-panel-memory"
      aria-labelledby="ft-bot-tab-memory"
    >
      <div className="ft-bot-memory-head">
        <div className="ft-bot-memory-meta">
          <Tag className="ft-bot-memory-schedule">
            <ClockCircleOutlined />{' '}
            {t(locale, 'bot.memory.scheduleAt', { time: status?.schedule?.dailyAt ?? '03:00' })}
          </Tag>
          <Text className="ft-bot-memory-lastrun">
            {status?.lastRun
              ? `${t(locale, 'bot.memory.lastRun')} ${formatWhen(locale, status.lastRun.finishedAt || status.lastRun.startedAt)}`
              : t(locale, 'bot.memory.neverRun')}
          </Text>
          {status?.lastRun && formatRunSummary(locale, status.lastRun) ? (
            <Text className="ft-bot-memory-lastsummary">
              {formatRunSummary(locale, status.lastRun)}
            </Text>
          ) : null}
        </div>
        <Button
          type="text"
          icon={<ThunderboltOutlined />}
          loading={organizing}
          onClick={() => void runConsolidation()}
        >
          {t(locale, 'bot.memory.organize')}
        </Button>
      </div>

      {pendingSuggestions.length > 0 ? (
        <section className="ft-bot-memory-pending">
          <div className="ft-bot-memory-section-head">
            <Text strong>{t(locale, 'bot.memory.pendingTitle')}</Text>
            <Tag>{pendingSuggestions.length}</Tag>
          </div>
          <ul className="ft-bot-memory-pending-list">
            {pendingSuggestions.map((suggestion) => (
              <li key={suggestion.id} className="ft-bot-memory-suggestion-card">
                <div className="ft-bot-memory-suggestion-head">
                  <Tag className="ft-bot-memory-kind">{suggestionKindLabel(locale, suggestion.kind)}</Tag>
                  <Text strong className="ft-bot-memory-suggestion-title">{suggestion.title}</Text>
                </div>
                {suggestion.summary ? (
                  <Text type="secondary" className="ft-bot-memory-suggestion-summary">
                    {suggestion.summary}
                  </Text>
                ) : null}
                <div className="ft-bot-memory-suggestion-actions">
                  <Button
                    type="text"
                    size="small"
                    icon={<CheckOutlined />}
                    loading={resolvingId === suggestion.id}
                    onClick={() => void resolveSuggestion(suggestion.id, 'accept')}
                  >
                    {t(locale, 'bot.memory.accept')}
                  </Button>
                  <Button
                    type="text"
                    size="small"
                    icon={<CloseOutlined />}
                    loading={resolvingId === suggestion.id + 1_000_000}
                    onClick={() => void resolveSuggestion(suggestion.id, 'dismiss')}
                  >
                    {t(locale, 'bot.memory.dismiss')}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <Segmented
        className="ft-bot-memory-seg"
        value={tab}
        onChange={(value) => setTab(value as MemorySubTab)}
        options={[
          { value: 'core', label: t(locale, 'bot.memory.tab.core') },
          { value: 'facts', label: t(locale, 'bot.memory.tab.facts') },
          { value: 'log', label: t(locale, 'bot.memory.tab.log') },
        ]}
      />

      {tab === 'core' ? (
        <section className="ft-bot-memory-section">
          {loading ? <Spin size="small" /> : null}
          <div className="ft-bot-memory-budget">
            {MEMORY_TARGETS.map((target) => (
              <div key={target} className="ft-bot-memory-budget-item">
                <span className={`ft-bot-memory-target-dot ft-bot-memory-target-dot--${target}`} aria-hidden="true" />
                <Text className="ft-bot-memory-budget-label">{t(locale, `bot.memory.target.${target}`)}</Text>
                <Text type="secondary" className="ft-bot-memory-budget-value">
                  {t(locale, 'bot.memory.budget', {
                    used: memoryChars[target],
                    limit: MEMORY_CHAR_LIMITS[target],
                  })}
                </Text>
              </div>
            ))}
          </div>

          <div className="ft-bot-memory-add">
            <Select
              className="ft-bot-memory-target-select"
              value={addTarget}
              onChange={(value: BotMemoryTarget) => setAddTarget(value)}
              aria-label={t(locale, 'bot.memory.addTarget')}
              options={MEMORY_TARGETS.map((target) => ({
                value: target,
                label: t(locale, `bot.memory.target.${target}`),
              }))}
            />
            <Input.TextArea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder={t(locale, 'bot.memory.addPlaceholder')}
              autoSize={{ minRows: 2, maxRows: 6 }}
            />
            <Button
              type="text"
              icon={<PlusOutlined />}
              loading={busy}
              disabled={!draft.trim()}
              onClick={() => void addMemory()}
            >
              {t(locale, 'bot.memory.add')}
            </Button>
          </div>

          <div className="ft-bot-memory-filter">
            <Text type="secondary">{t(locale, 'bot.memory.filterTarget')}</Text>
            <Select
              value={memoryFilter}
              onChange={(value: MemoryFilter) => setMemoryFilter(value)}
              style={{ width: 150 }}
              options={[
                { value: 'all', label: t(locale, 'bot.memory.filter.all') },
                ...MEMORY_TARGETS.map((target) => ({
                  value: target,
                  label: t(locale, `bot.memory.target.${target}`),
                })),
              ]}
            />
          </div>

          {!loading && filteredMemory.length === 0 ? (
            <div className="ft-empty-line">{t(locale, 'bot.memory.empty')}</div>
          ) : (
            <ul className="ft-bot-memory-list">
              {filteredMemory.map((row, idx) => {
                const editing =
                  editingMemory &&
                  editingMemory.target === row.target &&
                  editingMemory.oldContent === row.content
                return (
                  <li key={`${row.target}:${idx}:${row.content.slice(0, 32)}`} className="ft-bot-memory-row">
                    <Tag className={`ft-bot-memory-target-tag ft-bot-memory-target-tag--${row.target}`}>
                      {t(locale, `bot.memory.target.${row.target}`)}
                    </Tag>
                    {editing && editingMemory ? (
                      <>
                        <Input.TextArea
                          className="ft-bot-memory-edit-input"
                          value={editingMemory.content}
                          autoSize={{ minRows: 2, maxRows: 6 }}
                          onChange={(e) =>
                            setEditingMemory((prev) => (prev ? { ...prev, content: e.target.value } : prev))
                          }
                        />
                        <Button
                          type="text"
                          size="small"
                          loading={busy}
                          disabled={!editingMemory.content.trim()}
                          onClick={() => void saveMemory()}
                        >
                          {t(locale, 'bot.memory.save')}
                        </Button>
                        <Button type="text" size="small" onClick={() => setEditingMemory(null)}>
                          {t(locale, 'common.cancel')}
                        </Button>
                      </>
                    ) : (
                      <>
                        <Text className="ft-bot-memory-text">{row.preview || row.content}</Text>
                        <Button
                          type="text"
                          size="small"
                          icon={<EditOutlined />}
                          aria-label={t(locale, 'bot.memory.edit')}
                          title={t(locale, 'bot.memory.edit')}
                          onClick={() =>
                            setEditingMemory({ target: row.target, oldContent: row.content, content: row.content })
                          }
                        />
                        <Popconfirm
                          title={t(locale, 'bot.memory.deleteConfirm')}
                          okText={t(locale, 'bot.memory.remove')}
                          cancelText={t(locale, 'common.cancel')}
                          okButtonProps={{ danger: true }}
                          onConfirm={() => void removeMemory(row)}
                        >
                          <Button
                            danger
                            type="text"
                            size="small"
                            icon={<DeleteOutlined />}
                            aria-label={t(locale, 'bot.memory.remove')}
                            title={t(locale, 'bot.memory.remove')}
                          />
                        </Popconfirm>
                      </>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </section>
      ) : null}

      {tab === 'facts' ? (
        <section className="ft-bot-memory-section">
          <div className="ft-bot-memory-facts-toolbar">
            <Input.Search
              allowClear
              value={factSearch}
              onChange={(e) => setFactSearch(e.target.value)}
              onSearch={(value) => setAppliedSearch(value.trim())}
              placeholder={t(locale, 'bot.memory.facts.searchPlaceholder')}
              className="ft-bot-memory-search"
            />
            <Select
              value={factStatusFilter}
              onChange={(value: 'active' | 'ended' | 'all') => setFactStatusFilter(value)}
              style={{ width: 130 }}
              options={factStatusOptions}
            />
            <Select
              value={factCategoryFilter}
              onChange={(value: FactCategoryFilter) => setFactCategoryFilter(value)}
              style={{ width: 150 }}
              options={factCategoryOptions}
            />
          </div>

          <div className="ft-bot-memory-facts-add">
            <Input.TextArea
              value={factDraft}
              onChange={(e) => setFactDraft(e.target.value)}
              placeholder={t(locale, 'bot.memory.facts.addPlaceholder')}
              autoSize={{ minRows: 2, maxRows: 5 }}
            />
            <div className="ft-bot-memory-facts-add-row">
              <Select
                value={factDraftCategory}
                onChange={(value: BotFactCategory) => setFactDraftCategory(value)}
                style={{ width: 140 }}
                aria-label={t(locale, 'bot.memory.facts.categoryLabel')}
                options={FACT_CATEGORIES.map((category) => ({
                  value: category,
                  label: t(locale, `bot.memory.facts.category.${category}`),
                }))}
              />
              <Input
                value={factDraftEntities}
                onChange={(e) => setFactDraftEntities(e.target.value)}
                placeholder={t(locale, 'bot.memory.facts.entitiesPlaceholder')}
                aria-label={t(locale, 'bot.memory.facts.entitiesLabel')}
                className="ft-bot-memory-facts-entities"
              />
              <Button
                type="text"
                icon={<PlusOutlined />}
                loading={factBusy}
                disabled={!factDraft.trim()}
                onClick={() => void addFact()}
              >
                {t(locale, 'bot.memory.facts.add')}
              </Button>
            </div>
          </div>

          {factsLoading ? <Spin size="small" /> : null}
          {!factsLoading && facts.length === 0 ? (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={t(locale, 'bot.memory.facts.empty')}
              className="ft-bot-memory-facts-empty"
            />
          ) : (
            <ul className="ft-bot-memory-facts-list">
              {facts.map((fact) => (
                <li key={fact.id} className="ft-bot-memory-fact-card">
                  <div className="ft-bot-memory-fact-content">
                    <Text className="ft-bot-memory-fact-text">{fact.content}</Text>
                  </div>
                  <div className="ft-bot-memory-fact-tags">
                    <Tag className={`ft-bot-fact-status ft-bot-fact-status--${fact.status}`}>
                      {t(locale, `bot.memory.facts.status.${fact.status}`)}
                    </Tag>
                    <Tag>{t(locale, `bot.memory.facts.category.${fact.category}`)}</Tag>
                    <Tag>{t(locale, `bot.memory.facts.origin.${fact.origin}`)}</Tag>
                    <Tag>{t(locale, 'bot.memory.facts.trust', { value: Math.round(fact.trust * 100) })}</Tag>
                    <Tag>{t(locale, 'bot.memory.facts.version', { version: fact.versionId })}</Tag>
                    {fact.entities.map((entity) => (
                      <Tag key={entity} className="ft-bot-fact-entity">{entity}</Tag>
                    ))}
                  </div>
                  <div className="ft-bot-memory-fact-actions">
                    <Button
                      type="text"
                      size="small"
                      icon={<EditOutlined />}
                      onClick={() => openFactEdit(fact)}
                    >
                      {t(locale, 'bot.memory.facts.edit')}
                    </Button>
                    {fact.status === 'active' ? (
                      <Popconfirm
                        title={t(locale, 'bot.memory.facts.endConfirm')}
                        okText={t(locale, 'bot.memory.facts.end')}
                        cancelText={t(locale, 'common.cancel')}
                        onConfirm={() => void endFact(fact)}
                      >
                        <Button type="text" size="small">
                          {t(locale, 'bot.memory.facts.end')}
                        </Button>
                      </Popconfirm>
                    ) : null}
                    <Button
                      type="text"
                      size="small"
                      icon={<HistoryOutlined />}
                      onClick={() => openHistory(fact)}
                    >
                      {t(locale, 'bot.memory.facts.history')}
                    </Button>
                    <Popconfirm
                      title={t(locale, 'bot.memory.facts.forgetConfirm')}
                      okText={t(locale, 'bot.memory.facts.forget')}
                      cancelText={t(locale, 'common.cancel')}
                      okButtonProps={{ danger: true }}
                      onConfirm={() => void forgetFact(fact)}
                    >
                      <Button danger type="text" size="small" className="ft-bot-memory-fact-forget" icon={<DeleteOutlined />}>
                        {t(locale, 'bot.memory.facts.forget')}
                      </Button>
                    </Popconfirm>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}

      {tab === 'log' ? (
        <section className="ft-bot-memory-section">
          {loading ? <Spin size="small" /> : null}
          {memoryConsolidationRuns.length === 0 ? (
            <div className="ft-empty-line">{t(locale, 'bot.memory.log.empty')}</div>
          ) : (
            <ul className="ft-bot-memory-log-list">
              {memoryConsolidationRuns.map((run) => {
                const summary = formatRunSummary(locale, run)
                return (
                  <li key={run.id} className="ft-bot-memory-log-row">
                    <div className="ft-bot-memory-log-head">
                      <Text strong>{formatWhen(locale, run.finishedAt || run.startedAt)}</Text>
                      <Tag>{triggerLabel(locale, run.trigger)}</Tag>
                      <Tag className={`ft-bot-memory-status ft-bot-memory-status--${run.status}`}>
                        {memoryConsolidationStatusLabel(locale, run.status)}
                      </Tag>
                    </div>
                    {summary ? (
                      <Text className="ft-bot-memory-log-summary">
                        {summary}
                      </Text>
                    ) : null}
                  </li>
                )
              })}
            </ul>
          )}
          <div className="ft-bot-memory-file-log-head">
            <Text strong>{t(locale, 'bot.memory.log.fileTitle')}</Text>
          </div>
          {status?.consolidationLogTail ? (
            <pre className="ft-bot-memory-file-log">{status.consolidationLogTail}</pre>
          ) : (
            <div className="ft-empty-line">{t(locale, 'bot.memory.log.fileEmpty')}</div>
          )}
        </section>
      ) : null}

      <Modal
        open={editingFact !== null}
        title={t(locale, 'bot.memory.facts.editTitle')}
        okText={t(locale, 'bot.memory.facts.save')}
        cancelText={t(locale, 'common.cancel')}
        confirmLoading={factSaving}
        onOk={() => void saveFactEdit()}
        onCancel={closeFactEdit}
        destroyOnClose
      >
        <div className="ft-bot-memory-fact-edit">
          <label className="ft-bot-field">
            <span className="ft-bot-field-label">{t(locale, 'bot.memory.facts.modeLabel')}</span>
            <Segmented
              value={factEditMode}
              onChange={(value) => setFactEditMode(value as 'correct' | 'change')}
              options={[
                { value: 'correct', label: t(locale, 'bot.memory.facts.mode.correct') },
                { value: 'change', label: t(locale, 'bot.memory.facts.mode.change') },
              ]}
            />
          </label>
          <label className="ft-bot-field">
            <span className="ft-bot-field-label">{t(locale, 'bot.memory.facts.contentLabel')}</span>
            <Input.TextArea
              value={factEditContent}
              autoSize={{ minRows: 3, maxRows: 8 }}
              onChange={(e) => setFactEditContent(e.target.value)}
            />
          </label>
          <label className="ft-bot-field">
            <span className="ft-bot-field-label">{t(locale, 'bot.memory.facts.categoryLabel')}</span>
            <Select
              value={factEditCategory}
              onChange={(value: BotFactCategory) => setFactEditCategory(value)}
              options={FACT_CATEGORIES.map((category) => ({
                value: category,
                label: t(locale, `bot.memory.facts.category.${category}`),
              }))}
            />
          </label>
          <label className="ft-bot-field">
            <span className="ft-bot-field-label">{t(locale, 'bot.memory.facts.originLabel')}</span>
            <Select
              value={factEditOrigin}
              onChange={(value: BotFactOrigin) => setFactEditOrigin(value)}
              options={FACT_ORIGINS.map((origin) => ({
                value: origin,
                label: t(locale, `bot.memory.facts.origin.${origin}`),
              }))}
            />
          </label>
          <label className="ft-bot-field">
            <span className="ft-bot-field-label">{t(locale, 'bot.memory.facts.entitiesLabel')}</span>
            <Input
              value={factEditEntities}
              placeholder={t(locale, 'bot.memory.facts.entitiesPlaceholder')}
              onChange={(e) => setFactEditEntities(e.target.value)}
            />
          </label>
        </div>
      </Modal>

      <Modal
        open={historyOpen}
        title={t(locale, 'bot.memory.facts.historyTitle')}
        footer={null}
        onCancel={closeHistory}
        destroyOnClose
      >
        {historyLoading ? <Spin size="small" /> : null}
        {!historyLoading && historyRows.length === 0 ? (
          <div className="ft-empty-line">{t(locale, 'bot.memory.facts.historyEmpty')}</div>
        ) : (
          <ul className="ft-bot-memory-history-list">
            {historyRows.map((row) => (
              <li key={row.id} className="ft-bot-memory-history-row">
                <div className="ft-bot-memory-history-head">
                  <Tag>{row.action}</Tag>
                  <Tag>{t(locale, 'bot.memory.facts.version', { version: row.versionId })}</Tag>
                  <Text type="secondary">{formatWhen(locale, row.createdAt)}</Text>
                </div>
                <Text className="ft-bot-memory-history-content">{row.content}</Text>
              </li>
            ))}
          </ul>
        )}
      </Modal>
    </div>
  )
}

export default BotMemoryPanel
