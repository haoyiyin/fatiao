/**
 * #252 — Bot Config: the per-bot settings surface (stage column).
 *
 * STRICTLY bot-scoped. There is no global plugin installation here and no
 * "inherit the global skills" toggle: app-wide plugin management lives on the
 * rail, and a bot's skills ARE its own skills dir (`botSkillsDir`,
 * `main/bots/store.ts`). Two doors are deliberately absent —
 *   · `settings.model` / provider consoles (host-owned, rail ▸ Settings),
 *   · the global skills page (removed from the rail with #252).
 *
 * The five tabs are `botConfigModel.ts#BOT_CONFIG_TABS`; the delete rules
 * (`default` immutable, custom bot needs confirmation, land on `default`'s main
 * chat afterwards) are the same module, so the view cannot drift from its gate.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { App, Button, Input, Select, Spin, Typography } from 'antd'
import { DeleteOutlined, EditOutlined, PlusOutlined } from '@ant-design/icons'
import { t } from '../i18n/i18n'
import { parseModelValue, modelValueFromOverride } from '../hooks/useChatModelOptions'
import { BotAvatar } from './BotAvatar'
import SkillsPanel from '../skills/SkillsPanel'
import PluginsPanel from '../plugins/PluginsPanel'
import { BotCredentialsTab } from './BotCredentialsTab'
import {
  BOT_CONFIG_TABS,
  BOT_CONFIG_TAB_KEYS,
  DELETE_IMPACT_KEYS,
  canDeleteBot,
  mainChatAfterBotDelete,
  needsDeleteConfirm,
  isValidDailyAt,
  type BotConfigTab,
  type CronTargetSession,
} from './botConfigModel'

const { Text } = Typography

/** Envelope helper for the two shapes the renderer talks to (host Result / plugin call). */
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

interface MemoryRow {
  target: 'user' | 'memory' | 'failure'
  content: string
  preview: string
}

interface CronRow {
  id: string
  name?: string
  goal?: string
  targetSession?: CronTargetSession
  enabled?: boolean
  schedule?: { kind?: string; dailyAt?: string }
  lastRunAt?: number | null
}

export function BotConfigView({
  botId,
  bots,
  locale,
  modelOptions,
  onCreateSkill,
  onCreatePlugin,
  onChanged,
  onDeleted,
  onGenerateAvatar,
}: {
  botId: string
  bots: readonly BotRecord[]
  locale: string
  modelOptions: readonly { label: string; value: string }[]
  onCreateSkill: () => void
  /** #265 — the bot's Plugins tab can author a pack too; it opens in the main chat composer. */
  onCreatePlugin: () => void
  /** Re-read the registry (the caller owns the rail/sidebar lists). */
  onChanged: () => void
  /** Called after a successful delete; the caller lands on `default`'s main chat. */
  onDeleted: (nextSessionId: string) => void
  onGenerateAvatar?: (botId: string) => void
}): JSX.Element {
  const { message, modal } = App.useApp()
  const [tab, setTab] = useState<BotConfigTab>('general')
  const bot = useMemo(() => bots.find((b) => b.id === botId) ?? null, [bots, botId])

  // ── General tab draft ──
  const [name, setName] = useState(bot?.name ?? '')
  const [soul, setSoul] = useState(bot?.soul ?? '')
  const [model, setModel] = useState<string | undefined>(modelValueFromOverride(bot?.defaultModel ?? null))
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    const fresh = bots.find((b) => b.id === botId) ?? null
    setName(fresh?.name ?? '')
    setSoul(fresh?.soul ?? '')
    setModel(modelValueFromOverride(fresh?.defaultModel ?? null))
    setTab('general')
    // Seed on BOT CHANGE only: `bots` also refreshes on every `bots:changed` push
    // (#255), and re-seeding there would wipe whatever the user is typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botId])

  const saveGeneral = useCallback(async () => {
    const trimmed = name.trim()
    if (!trimmed) return
    setSaving(true)
    try {
      const res = await window.api.bots.update(botId, {
        name: trimmed,
        soul: soul || null,
        defaultModel: parseModelValue(model ?? '') ?? null,
      })
      if (!(res as { ok?: boolean })?.ok) {
        message.error(messageOf(res) || t(locale, 'bot.general.saveFailed'))
        return
      }
      message.success(t(locale, 'bot.general.saved'))
      onChanged()
    } catch (err) {
      message.error(err instanceof Error ? err.message : t(locale, 'bot.general.saveFailed'))
    } finally {
      setSaving(false)
    }
  }, [botId, locale, message, onChanged, name, soul, model])

  const requestDelete = useCallback(() => {
    if (!canDeleteBot(botId)) return
    if (!needsDeleteConfirm(botId)) return
    // #264 — `modal.confirm` (the `App.useApp()` instance), never the static
    // `Modal.confirm`: the static call renders outside this `<App>`'s ConfigProvider
    // context and drops the dark/light theme tokens (light panel on a dark app).
    modal.confirm({
      title: t(locale, 'bot.delete.confirm'),
      okText: t(locale, 'bot.delete.action'),
      okButtonProps: { danger: true },
      cancelText: t(locale, 'common.cancel'),
      content: (
        <div className="ft-bot-delete-impact">
          <p>{t(locale, 'bot.delete.warn')}</p>
          <ul>
            {DELETE_IMPACT_KEYS.map((key) => (
              <li key={key}>{t(locale, `bot.delete.impact.${key}`)}</li>
            ))}
          </ul>
        </div>
      ),
      onOk: async () => {
        const res = await window.api.bots.delete(botId)
        if (!(res as { ok?: boolean })?.ok) {
          message.error(messageOf(res) || t(locale, 'bot.delete.failed'))
          return
        }
        onDeleted(mainChatAfterBotDelete(botId))
      },
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botId, locale, message, modal, onDeleted])

  return (
    <div className="ft-botconfig">
      <div className="ft-botconfig-head">
        {/* Draft, not the saved record: the header has to answer "what will I get" while typing. */}
        <button
          type="button"
          className="ft-botconfig-avatar-btn"
          title={t(locale, 'bot.avatar.clickToGenerate')}
          aria-label={t(locale, 'bot.avatar.clickToGenerate')}
          onClick={() => onGenerateAvatar?.(botId)}
        >
          <BotAvatar bot={{ id: bot?.id ?? botId, name: name.trim() || bot?.name || botId, avatar: bot?.avatar }} size={32} />
        </button>
        <div className="ft-botconfig-titles">
          <Text strong className="ft-botconfig-name">
            {bot?.name ?? botId}
          </Text>
          <Text type="secondary" className="ft-botconfig-sub">
            {t(locale, 'bot.config')}
          </Text>
        </div>
      </div>
      <div className="ft-botconfig-tabs" role="tablist" aria-label={t(locale, 'bot.config')}>
        {BOT_CONFIG_TABS.map((id) => (
          <button
            key={id}
            type="button"
            role="tab"
            id={`ft-bot-tab-${id}`}
            aria-selected={tab === id}
            aria-controls={`ft-bot-panel-${id}`}
            className={`ft-botconfig-tab${tab === id ? ' active' : ''}`}
            onClick={() => setTab(id)}
          >
            {t(locale, BOT_CONFIG_TAB_KEYS[id])}
          </button>
        ))}
      </div>

      {tab === 'general' ? (
        <div className="ft-botconfig-panel" role="tabpanel" id="ft-bot-panel-general" aria-labelledby="ft-bot-tab-general">
          <div className="ft-bot-form">
            <label className="ft-bot-field">
              <span className="ft-bot-field-label">{t(locale, 'bot.general.name')}</span>
              <Input value={name} maxLength={64} onChange={(e) => setName(e.target.value)} />
            </label>

            <label className="ft-bot-field">
              <span className="ft-bot-field-label">{t(locale, 'bot.general.soul')}</span>
              <Input.TextArea value={soul} onChange={(e) => setSoul(e.target.value)} autoSize={{ minRows: 4, maxRows: 14 }} />
            </label>
            <label className="ft-bot-field">
              <span className="ft-bot-field-label">{t(locale, 'bot.general.model')}</span>
              <Select
                allowClear
                style={{ width: '100%' }}
                value={model}
                onChange={(v) => setModel(v)}
                options={modelOptions.map((o) => ({ label: o.label, value: o.value }))}
                placeholder={t(locale, 'bot.create.model')}
              />
            </label>
            <div className="ft-bot-form-actions">
              <Button type="text" loading={saving} disabled={name.trim().length === 0} onClick={() => void saveGeneral()}>
                {t(locale, 'bot.general.save')}
              </Button>
            </div>
          </div>
          <div className="ft-bot-danger">
            <div className="ft-bot-danger-copy">
              <Text strong className="ft-bot-danger-title">
                {t(locale, 'bot.delete.zone')}
              </Text>
              <Text type="secondary" className="ft-bot-danger-desc">
                {canDeleteBot(botId) ? t(locale, 'bot.delete.warn') : t(locale, 'bot.delete.defaultLocked')}
              </Text>
            </div>
            <Button
              danger
              type="text"
              icon={<DeleteOutlined />}
              // Disabled — never hidden: the `default` bot must be visibly locked.
              disabled={!canDeleteBot(botId)}
              aria-disabled={!canDeleteBot(botId)}
              onClick={requestDelete}
            >
              {t(locale, 'bot.delete.action')}
            </Button>
          </div>
        </div>
      ) : null}

      {tab === 'memory' ? <BotMemoryPanel key={botId} botId={botId} locale={locale} /> : null}

      {tab === 'skills' ? (
        <div className="ft-botconfig-panel" role="tabpanel" id="ft-bot-panel-skills" aria-labelledby="ft-bot-tab-skills">
          {/* Bot-scoped: `SkillsPanel` forwards `botId` to every `skills:*` call. */}
          <SkillsPanel botId={botId} onCreate={onCreateSkill} />
        </div>
      ) : null}

      {tab === 'plugins' ? (
        <div className="ft-botconfig-panel" role="tabpanel" id="ft-bot-panel-plugins" aria-labelledby="ft-bot-tab-plugins">
          {/* #265 — the shared pack catalog through THIS bot's switches: toggle only,
              no uninstall (that is the Marketplace's), so bot A cannot empty bot B. */}
          <PluginsPanel botId={botId} onCreate={onCreatePlugin} />
        </div>
      ) : null}

      {tab === 'cron' ? <BotCronPanel botId={botId} locale={locale} /> : null}

      {tab === 'channels' ? <BotChannelsPanel botId={botId} locale={locale} /> : null}

      {tab === 'credentials' ? <BotCredentialsTab key={botId} botId={botId} locale={locale} /> : null}
    </div>
  )
}

/* ── Memory tab: the pack owns the store, the host routes the call ───────────── */

function BotMemoryPanel({ botId, locale }: { botId: string; locale: string }): JSX.Element {
  const { message } = App.useApp()
  const [rows, setRows] = useState<MemoryRow[]>([])
  const [loading, setLoading] = useState(true)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const seqRef = useRef(0)
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      // Invalidate any in-flight memoryList from this bot/unmount.
      seqRef.current++
    }
  }, [botId])

  const load = useCallback(() => {
    if (!aliveRef.current) return
    const seq = ++seqRef.current
    setLoading(true)
    void window.api.bots
      .memoryList(botId)
      .then((res) => {
        if (!aliveRef.current || seq !== seqRef.current) return
        const value = valueOf<{ entries?: MemoryRow[] }>(res)
        setRows(Array.isArray(value?.entries) ? value.entries : [])
      })
      .catch(() => {
        if (!aliveRef.current || seq !== seqRef.current) return
        setRows([])
      })
      .finally(() => {
        if (!aliveRef.current || seq !== seqRef.current) return
        setLoading(false)
      })
  }, [botId])
  useEffect(load, [load])

  const add = async (): Promise<void> => {
    const content = draft.trim()
    if (!content) return
    setBusy(true)
    try {
      const res = await window.api.bots.memoryAdd(botId, content)
      if (!(res as { ok?: boolean })?.ok) {
        message.error(messageOf(res) || t(locale, 'bot.memory.addFailed'))
        return
      }
      setDraft('')
      load()
    } finally {
      setBusy(false)
    }
  }

  const remove = async (row: MemoryRow): Promise<void> => {
    const res = await window.api.bots.memoryRemove(botId, row.target, row.content)
    if (!(res as { ok?: boolean })?.ok) {
      message.error(messageOf(res) || t(locale, 'bot.memory.removeFailed'))
      return
    }
    load()
  }

  return (
    <div className="ft-botconfig-panel" role="tabpanel" id="ft-bot-panel-memory" aria-labelledby="ft-bot-tab-memory">
      <div className="ft-bot-memory-add">
        <Input.TextArea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={t(locale, 'bot.memory.addPlaceholder')}
          autoSize={{ minRows: 2, maxRows: 6 }}
        />
        <Button type="text" icon={<PlusOutlined />} loading={busy} disabled={!draft.trim()} onClick={() => void add()}>
          {t(locale, 'bot.memory.add')}
        </Button>
      </div>
      {loading ? <Spin size="small" /> : null}
      {!loading && rows.length === 0 ? (
        <div className="ft-empty-line">{t(locale, 'bot.memory.empty')}</div>
      ) : (
        <ul className="ft-bot-memory-list">
          {rows.map((row, idx) => (
            <li key={`${row.target}:${idx}:${row.content.slice(0, 32)}`} className="ft-bot-memory-row">
              <Text className="ft-bot-memory-text">{row.preview || row.content}</Text>
              <Button
                type="text"
                size="small"
                icon={<DeleteOutlined />}
                aria-label={t(locale, 'bot.memory.remove')}
                title={t(locale, 'bot.memory.remove')}
                onClick={() => void remove(row)}
              />
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/* ── Cron tab: view/edit/delete over the `automation` pack's `pluginJobs.json` ─
 * #266 — there is deliberately NO create form or "Add" button here. New jobs are
 * created in conversation (the `automation` tool); this tab only maintains the
 * jobs the bot already owns.
 */

function BotCronPanel({ botId, locale }: { botId: string; locale: string }): JSX.Element {
  const { message } = App.useApp()
  const [rows, setRows] = useState<CronRow[]>([])
  const [loading, setLoading] = useState(true)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [goal, setGoal] = useState('')
  const [at, setAt] = useState('09:00')
  const [target, setTarget] = useState<CronTargetSession>('main')
  const [saving, setSaving] = useState(false)

  const load = useCallback(() => {
    setLoading(true)
    void window.api.bots
      .cronList(botId)
      .then((res) => {
        const value = valueOf<CronRow[]>(res)
        setRows(Array.isArray(value) ? value.filter((j) => typeof j?.goal === 'string') : [])
      })
      .catch(() => setRows([]))
      .finally(() => setLoading(false))
  }, [botId])
  useEffect(load, [load])

  const startEdit = (row: CronRow): void => {
    setEditingId(row.id)
    setGoal(row.goal ?? '')
    setAt(row.schedule?.dailyAt ?? '09:00')
    setTarget(row.targetSession === 'new' ? 'new' : 'main')
  }

  const cancelEdit = (): void => {
    setEditingId(null)
    setGoal('')
  }

  const save = async (id: string): Promise<void> => {
    const text = goal.trim()
    if (!text || !isValidDailyAt(at)) return
    setSaving(true)
    try {
      const res = await window.api.bots.cronUpdate(botId, id, {
        goal: text,
        dailyAt: at.trim(),
        targetSession: target,
      })
      if (!(res as { ok?: boolean })?.ok) {
        message.error(messageOf(res) || t(locale, 'bot.cron.saveFailed'))
        return
      }
      cancelEdit()
      load()
    } finally {
      setSaving(false)
    }
  }

  const remove = async (id: string): Promise<void> => {
    const res = await window.api.bots.cronRemove(botId, id)
    if (!(res as { ok?: boolean })?.ok) {
      message.error(messageOf(res) || t(locale, 'bot.cron.removeFailed'))
      return
    }
    if (editingId === id) cancelEdit()
    load()
  }

  return (
    <div className="ft-botconfig-panel" role="tabpanel" id="ft-bot-panel-cron" aria-labelledby="ft-bot-tab-cron">
      {loading ? <Spin size="small" /> : null}
      {!loading && rows.length === 0 ? (
        <div className="ft-empty-line">{t(locale, 'bot.cron.empty')}</div>
      ) : (
        <ul className="ft-bot-cron-list">
          {rows.map((row) =>
            editingId === row.id ? (
              <li
                key={row.id}
                className="ft-bot-cron-row ft-bot-cron-row-editing"
                style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8 }}
              >
                <label className="ft-bot-field">
                  <span className="ft-bot-field-label">{t(locale, 'bot.cron.goal')}</span>
                  <Input.TextArea
                    value={goal}
                    onChange={(e) => setGoal(e.target.value)}
                    autoSize={{ minRows: 2, maxRows: 6 }}
                  />
                </label>
                <div className="ft-bot-form-row">
                  <label className="ft-bot-field">
                    <span className="ft-bot-field-label">{t(locale, 'bot.cron.at')}</span>
                    <Input value={at} onChange={(e) => setAt(e.target.value)} placeholder="09:00" style={{ width: 96 }} />
                  </label>
                  <label className="ft-bot-field">
                    <span className="ft-bot-field-label">{t(locale, 'bot.cron.target')}</span>
                    <Select
                      value={target}
                      onChange={(v) => setTarget(v as CronTargetSession)}
                      style={{ width: 180 }}
                      options={[
                        { label: t(locale, 'bot.cron.target.main'), value: 'main' },
                        { label: t(locale, 'bot.cron.target.new'), value: 'new' },
                      ]}
                    />
                  </label>
                  <Button
                    type="text"
                    loading={saving}
                    disabled={!goal.trim() || !isValidDailyAt(at)}
                    onClick={() => void save(row.id)}
                  >
                    {t(locale, 'bot.cron.save')}
                  </Button>
                  <Button type="text" onClick={cancelEdit}>
                    {t(locale, 'common.cancel')}
                  </Button>
                </div>
              </li>
            ) : (
              <li key={row.id} className="ft-bot-cron-row">
                <Text className="ft-bot-cron-goal">{row.goal}</Text>
                <Text type="secondary" className="ft-bot-cron-when">
                  {row.schedule?.dailyAt ?? ''} ·{' '}
                  {t(locale, row.targetSession === 'new' ? 'bot.cron.target.new' : 'bot.cron.target.main')}
                </Text>
                <Button
                  type="text"
                  size="small"
                  icon={<EditOutlined />}
                  aria-label={t(locale, 'bot.cron.edit')}
                  title={t(locale, 'bot.cron.edit')}
                  onClick={() => startEdit(row)}
                />
                <Button
                  type="text"
                  size="small"
                  icon={<DeleteOutlined />}
                  aria-label={t(locale, 'bot.cron.remove')}
                  title={t(locale, 'bot.cron.remove')}
                  onClick={() => void remove(row.id)}
                />
              </li>
            ),
          )}
        </ul>
      )}
    </div>
  )
}

/* ── Channels tab: a bot and its IM binding are ONE entity (#251) ───────────── */

interface ChannelRow {
  channel: string
  enabled: boolean
  connected: number
  accountCount: number
  label?: { zh?: string; en?: string }
}

function BotChannelsPanel({ botId, locale }: { botId: string; locale: string }): JSX.Element {
  const { message } = App.useApp()
  const [rows, setRows] = useState<ChannelRow[]>([])
  const [bound, setBound] = useState<string>('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)

  const load = useCallback(() => {
    setLoading(true)
    void Promise.all([
      window.api.channels.catalog(),
      window.api.channels.statusForBot(botId),
    ])
      .then(([catalogRaw, statusRaw]) => {
        const catalog = valueOf<ChannelRow[]>(catalogRaw) ?? []
        const status = valueOf<{ channel?: string; bound?: boolean }>(statusRaw)
        setRows(catalog)
        setBound(status?.bound && typeof status.channel === 'string' ? status.channel : '')
      })
      .catch(() => setRows([]))
      .finally(() => setLoading(false))
  }, [botId])
  useEffect(load, [load])

  const bind = async (channel: string): Promise<void> => {
    setBusy(true)
    try {
      const res = await window.api.channels.bind({ botId, channel })
      if (!(res as { ok?: boolean })?.ok) {
        message.error(messageOf(res) || t(locale, 'bot.channels.bindFailed'))
        return
      }
      load()
    } finally {
      setBusy(false)
    }
  }

  const unbind = async (): Promise<void> => {
    setBusy(true)
    try {
      await window.api.channels.unbind(botId)
      load()
    } finally {
      setBusy(false)
    }
  }

  // Channel rows ship zh/en labels only (`ChannelRow.label`); Traditional Chinese is
  // the one other locale that reads the Chinese label rather than the English one.
  const label = (row: ChannelRow): string =>
    ((locale === 'zh' || locale === 'zh-hant') ? row.label?.zh : row.label?.en) || row.label?.en || row.channel

  return (
    <div className="ft-botconfig-panel" role="tabpanel" id="ft-bot-panel-channels" aria-labelledby="ft-bot-tab-channels">
      {loading ? <Spin size="small" /> : null}
      {!loading && rows.length === 0 ? <div className="ft-empty-line">{t(locale, 'bot.channels.empty')}</div> : null}
      <ul className="ft-bot-channel-list">
        {rows.map((row) => {
          const isBound = bound === row.channel
          return (
            <li key={row.channel} className="ft-bot-channel-row">
              <span className="ft-bot-channel-name">{label(row)}</span>
              <Text type="secondary" className="ft-bot-channel-state">
                {isBound ? t(locale, 'bot.channels.bound') : t(locale, 'bot.channels.unbound')}
              </Text>
              {isBound ? (
                <Button type="text" size="small" loading={busy} onClick={() => void unbind()}>
                  {t(locale, 'bot.channels.unbind')}
                </Button>
              ) : (
                <Button
                  type="text"
                  size="small"
                  loading={busy}
                  disabled={bound.length > 0}
                  onClick={() => void bind(row.channel)}
                >
                  {t(locale, 'bot.channels.bind')}
                </Button>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

export default BotConfigView
