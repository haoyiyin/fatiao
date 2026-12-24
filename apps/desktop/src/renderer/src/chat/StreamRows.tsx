import { useState, useEffect, useRef, useSyncExternalStore } from 'react'
import { useSettings } from '../state/SettingsContext'
import { t, type MessageKey } from '../i18n/i18n'
import { pickLocalizedText } from '../i18n/localizedText'
import {
  getPluginLocaleVersion,
  pluginLocaleTitle,
  subscribePluginLocaleTables,
} from '../plugins/pluginLocaleText'
import type { Message, TraceCategory } from '../types/session'
import { humanizeToolCall, formatToolDuration, shouldShowLiveToolTimer, extractToolErrorSnippet } from './toolDisplay'

function firstLine(text: string): string {
  const nl = text.indexOf('\n')
  return nl === -1 ? text : text.slice(0, nl)
}

/** Latest line while streaming, first line when finished (dsh ReasoningRow behavior). */
function latestLine(text: string): string {
  const visible = text.trimEnd()
  const nl = visible.lastIndexOf('\n')
  return nl === -1 ? visible : visible.slice(nl + 1)
}

export const APPROVAL_NEEDED_PREFIX = 'auto-approval: user confirmation needed'
export const APPROVAL_DENIED_PREFIX = 'auto-approval denied'

/**
 * Failed-row summary for auto-approval blocks: map the model-facing English
 * prefix (assembled in main/agent/toolApproval.ts, must stay verbatim) to a
 * localized headline + the original reason text. Pure function (no hooks).
 */
export function approvalSummaryOf(content: string, label: (key: string) => string, locale?: string): string | null {
  const sep = (locale ?? '').toLowerCase().startsWith('zh') ? '：' : ': '
  const strip = (prefix: string): string =>
    firstLine(content).slice(prefix.length).replace(/^:\s*/, '').slice(0, 60)
  if (content.startsWith(APPROVAL_NEEDED_PREFIX)) {
    const reason = strip(APPROVAL_NEEDED_PREFIX)
    return reason ? `${label('toolRow.approvalNeeded')}${sep}${reason}` : label('toolRow.approvalNeeded')
  }
  if (content.startsWith(APPROVAL_DENIED_PREFIX)) {
    const reason = strip(APPROVAL_DENIED_PREFIX)
    return reason ? `${label('toolRow.approvalDenied')}${sep}${reason}` : label('toolRow.approvalDenied')
  }
  return null
}

// ── Trace row categories (Slice 4, renderer side) ─────────────────────────
// Purely presentational: the producer already decided the category and shipped
// it as `Message.traceCategory`. Absent/invalid values (pre-Slice-4 persisted
// rows, bridged/legacy producers, mocks) are classified HERE from the raw tool
// name so an old row keeps its segment instead of degrading to an unlabelled
// row. The raw name is matched verbatim — never trimmed or normalized — because
// it is an opaque identity (same rule as toolCallId).
// Built-in fallback labels (the legacy selfchecks slice this literal table
// and execute it standalone, where the imported `t` is not in scope). Runtime
// rendering always goes through categoryLabel() below, which resolves the
// requested locale (all 9 shipped locales) via the i18n keys.
const CATEGORY_LABEL: Record<TraceCategory, { zh: string; en: string }> = {
  tool: { zh: typeof t === 'function' ? t('zh', 'stream.category.tool') : '\u5de5\u5177', en: typeof t === 'function' ? t('en', 'stream.category.tool') : 'Tool' },
  skill: { zh: typeof t === 'function' ? t('zh', 'stream.category.skill') : '\u6280\u80fd', en: typeof t === 'function' ? t('en', 'stream.category.skill') : 'Skill' },
  plugin: { zh: typeof t === 'function' ? t('zh', 'stream.category.plugin') : '\u63d2\u4ef6', en: typeof t === 'function' ? t('en', 'stream.category.plugin') : 'Plugin' },
  terminal: { zh: typeof t === 'function' ? t('zh', 'stream.category.terminal') : '\u7ec8\u7aef', en: typeof t === 'function' ? t('en', 'stream.category.terminal') : 'Terminal' },
  prompt: { zh: typeof t === 'function' ? t('zh', 'stream.category.prompt') : '\u63d0\u793a\u8bcd', en: typeof t === 'function' ? t('en', 'stream.category.prompt') : 'Prompt' },
}

function categoryLabel(locale: string, category: TraceCategory): string {
  return t(locale, `stream.category.${category}` as MessageKey)
}

/** Distinct glyph per segment, so rows stay tellable apart at a glance. The
 * status glyph (◌/✓/✗) is untouched and still leads the row. */
const CATEGORY_ICON: Record<TraceCategory, string> = {
  tool: '⚙',
  skill: '✦',
  plugin: '◈',
  terminal: '$',
  prompt: '¶',
}

function pick(locale: string, pair: { zh: string; en: string }): string {
  return locale.toLowerCase().startsWith('zh') ? pair.zh : pair.en
}

// ── Plugin badge (QA-1028 #5) ─────────────────────────────────────────────
// The badge used to print the generic category word for every row, so a plugin
// call read 「提示词」 long after the pack had been renamed 灵魂. The badge now
// names the PLUGIN when we can resolve one, and only falls back to the category
// word when the slug is unknown (uninstalled pack, leftover row, failed IPC).
/** slug → the pack's own display copy (`plugins:list` name/nameEn + whether the
 *  pack is the enabled system-prompt declarer). */
export type PluginBadgeCopy = Record<
  string,
  { name?: string; nameEn?: string; prompt?: boolean }
>

/**
 * Slug of the plugin a trace row came from, or null.
 *
 * Plugin tool rows carry it in the tool name (`plugin.<slug>.<tool>`, or the api
 * form `plugin_<slug>_<tool>`). A prompt row has no slug at all: it is the
 * system prompt, whose sole source is the enabled pack declaring
 * `capabilities.prompt` — resolved exactly like main/agent/systemPrompt.ts
 * `resolvePromptTemplate` (enabled declarers, sorted slug, first wins), so the
 * badge cannot disagree with the pack that actually composed the prompt.
 */
export function traceRowPluginSlug(input: {
  category: TraceCategory
  toolName: unknown
  copy: PluginBadgeCopy
}): string | null {
  if (input.category === 'prompt') {
    const declarers = Object.keys(input.copy)
      .filter((slug) => input.copy[slug]?.prompt === true)
      .sort()
    return declarers.length > 0 ? declarers[0] : null
  }
  const name = typeof input.toolName === 'string' ? input.toolName : ''
  const m = /^plugin[._]([a-z0-9]+(?:-[a-z0-9]+)*)[._]/.exec(name)
  return m === null ? null : m[1]
}

/** Badge text: the plugin's own name when there is one, else the category word. */
export function traceBadgeLabel(input: {
  locale: string
  category: TraceCategory
  pluginName?: string | undefined
}): string {
  const name = typeof input.pluginName === 'string' ? input.pluginName.trim() : ''
  return name !== '' ? name : typeof categoryLabel === 'function' ? categoryLabel(input.locale, input.category) : pick(input.locale, CATEGORY_LABEL[input.category])
}

/** Pack-declared name for `slug` in `locale` (locale table first, then the
 *  manifest's zh/en pair). Undefined when the pack is unknown — the caller then
 *  keeps the category word. */
function pluginBadgeName(
  locale: string,
  slug: string | null,
  copy: PluginBadgeCopy,
): string | undefined {
  if (slug === null) return undefined
  const row = copy[slug]
  if (!row) return undefined
  return pluginLocaleTitle(slug, locale) ?? pickLocalizedText(locale, row.name, row.nameEn)
}

let badgeCopyCache: PluginBadgeCopy | null = null
let badgeCopyInflight: Promise<void> | null = null
const badgeCopyListeners = new Set<() => void>()
const EMPTY_BADGE_COPY: PluginBadgeCopy = {}

function badgeCopySnapshot(): PluginBadgeCopy {
  return badgeCopyCache ?? EMPTY_BADGE_COPY
}

function subscribeBadgeCopy(cb: () => void): () => void {
  badgeCopyListeners.add(cb)
  return () => {
    badgeCopyListeners.delete(cb)
  }
}

/** Read `plugins:list` ONCE per app run (every trace row shares the cache). A
 *  failed IPC leaves the generic labels — a badge must never break the stream. */
function loadBadgeCopy(): Promise<void> {
  if (badgeCopyInflight !== null) return badgeCopyInflight
  badgeCopyInflight = (async () => {
    const next: PluginBadgeCopy = {}
    try {
      const raw = (await window.api.pluginsList()) as {
        ok?: boolean
        value?: {
          slug?: string
          name?: string
          nameEn?: string
          enabled?: boolean
          capabilities?: { prompt?: boolean }
        }[]
      }
      const rows = Array.isArray(raw?.value) ? raw.value : []
      for (const row of rows) {
        if (!row?.slug) continue
        next[row.slug] = {
          name: typeof row.name === 'string' ? row.name : undefined,
          nameEn: typeof row.nameEn === 'string' ? row.nameEn : undefined,
          prompt: row.enabled === true && row.capabilities?.prompt === true,
        }
      }
    } catch {
      // keep {}: every badge falls back to its category word
    }
    badgeCopyCache = next
    for (const cb of badgeCopyListeners) cb()
  })()
  return badgeCopyInflight
}

/**
 * Which visible trace segment this row belongs to.
 *
 * A VALID producer category always wins — the producer classified from the RAW
 * pi tool name plus the registry name, both of which are unavailable here. Only
 * a missing/invalid value falls back to the raw-name table, mirroring
 * main/agent/traceEvents.classifyToolName (raw name only):
 *   bash → terminal, skill_author / skill.* / skill_* → skill,
 *   plugin.* / plugin_* → plugin, everything else → tool.
 * Never throws, never returns a value outside the taxonomy.
 */
function traceCategoryOf(message: Message): TraceCategory {
  const shipped = message.traceCategory
  if (
    shipped === 'terminal' ||
    shipped === 'skill' ||
    shipped === 'plugin' ||
    shipped === 'tool' ||
    shipped === 'prompt'
  ) {
    return shipped
  }
  const name = typeof message.toolName === 'string' ? message.toolName : ''
  if (name === 'bash') return 'terminal'
  if (name === 'skill_author') return 'skill'
  if (name.startsWith('skill.') || name.startsWith('skill_')) return 'skill'
  if (name.startsWith('plugin.') || name.startsWith('plugin_')) return 'plugin'
  return 'tool'
}

/** Narrow `unknown` to a plain record without a type assertion. */
function asRecord(value: unknown): Record<string, unknown> {
  const out = Object.create(null)
  if (typeof value === 'object' && value !== null) {
    for (const entry of Object.entries(value)) out[entry[0]] = entry[1]
  }
  return out
}

/** Terminal rows show the command itself, not a dump of the whole args object. */
function terminalCommandOf(args: unknown): string {
  if (typeof args === 'string') return args
  for (const entry of Object.entries(asRecord(args))) {
    if ((entry[0] === 'command' || entry[0] === 'script') && typeof entry[1] === 'string') {
      return entry[1]
    }
  }
  return ''
}

/**
 * Prompt row body: the producer's ALREADY redacted + byte-capped preview.
 * Never the raw prompt — it is not in the message at all — and never
 * reconstructed here. `toolValue` is the pre-traceText alias (older rows).
 */
function promptTextOf(message: Message): string {
  if (typeof message.traceText === 'string') return message.traceText
  if (typeof message.toolValue === 'string') return message.toolValue
  return ''
}

/** What a prompt trace row contributes to its HEAD line. */
export interface PromptHeadView {
  /** Localized category label — the ONLY summary a COLLAPSED prompt row shows. */
  category: string
  /** Prompt subtype chip: expanded only (a collapsed row shows the label alone). */
  kind: string | null
  /** Bounded preview headline: expanded only. Never the preview body while collapsed. */
  summary: string | null
}

/**
 * QA-1026 §4 — the ONE collapse decision for a prompt trace row, extracted as a
 * pure function so a plain-node selfcheck can assert it without rendering.
 *
 * The producer ships an already-redacted, byte-capped preview plus a headline
 * clipped from its first line (`traceLabel`). A COLLAPSED row must not print
 * that headline — the row is the category label alone — and the preview body
 * plus the subtype appear only once the row is expanded.
 */
export function promptRowHead(input: {
  locale: string
  expanded: boolean
  promptType?: string | null
  traceLabel?: string | null
}): PromptHeadView {
  const category = typeof categoryLabel === 'function' ? categoryLabel(input.locale, 'prompt') : pick(input.locale, CATEGORY_LABEL.prompt)
  if (!input.expanded) return { category, kind: null, summary: null }
  const kind =
    typeof input.promptType === 'string' && input.promptType.length > 0 ? input.promptType : null
  const summary =
    typeof input.traceLabel === 'string' && input.traceLabel.length > 0 ? input.traceLabel : null
  return { category, kind, summary }
}

/**
 * Tool-call stream row: one line per tool invocation with status icon,
 * running dots / ok / fail glyph, expandable args + result details.
 *
 * Every trace category (tool / skill / plugin / terminal / prompt) renders
 * through this one row: the segment label + glyph lead the row, the raw tool
 * name still follows it, and the details expand behind the same
 * `aria-expanded` button. Completed rows are never hidden and never lose their
 * ok/fail state.
 */
export function ToolCallRow({
  message,
  resolveBotName,
}: {
  message: Message
  resolveBotName?: (botId: string) => string | undefined
}): JSX.Element {
  const { locale } = useSettings().settings
  const [open, setOpen] = useState(false)
  const [elapsedMs, setElapsedMs] = useState<number | null>(null)
  const [copiedKey, setCopiedKey] = useState<'args' | 'result' | null>(null)
  const copiedTimerRef = useRef<NodeJS.Timeout | null>(null)
  useEffect(() => () => {
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
  }, [])
  const running = message.toolRunning === true
  const ok = message.toolOk === true
  const isAsk =
    message.toolName === 'plugin.ask.question' ||
    message.toolName === 'ask_user_question' ||
    message.toolName === 'ask_question' ||
    message.toolName === 'plugin_ask_question'
  const cat = traceCategoryOf(message)
  // Live duration timer while running
  useEffect(() => {
    if (!running) {
      setElapsedMs(null)
      return
    }
    const startTs = message.toolStartedAt ?? message.createdAt ?? Date.now()
    const interval = setInterval(() => {
      setElapsedMs(Date.now() - startTs)
    }, 200)
    return () => clearInterval(interval)
  }, [running, message.toolStartedAt])
  // QA-1028 #5: badge copy for the row (one shared cache per app run).
  const badgeCopy = useSyncExternalStore(subscribeBadgeCopy, badgeCopySnapshot)
  useSyncExternalStore(subscribePluginLocaleTables, getPluginLocaleVersion)
  useEffect(() => {
    void loadBadgeCopy()
  }, [])
  const badge = traceBadgeLabel({
    locale,
    category: cat,
    pluginName: pluginBadgeName(
      locale,
      traceRowPluginSlug({ category: cat, toolName: message.toolName, copy: badgeCopy }),
      badgeCopy,
    ),
  })

  const commandText = cat === 'terminal' ? terminalCommandOf(message.toolArgs) : ''
  const promptText = cat === 'prompt' ? promptTextOf(message) : ''
  const promptLabel = typeof message.traceLabel === 'string' ? message.traceLabel : ''
  const promptType =
    typeof message.promptType === 'string' && message.promptType.length > 0 ? message.promptType : ''
  // QA-1026 §4: collapsed prompt rows carry NO text beyond the category label.
  const promptHead = promptRowHead({
    locale,
    expanded: open,
    promptType,
    traceLabel: promptLabel,
  })
  // Humanized verb for non-ask/non-prompt rows
  const humanized = !isAsk && cat !== 'prompt'
    ? humanizeToolCall(
        message.toolName,
        message.toolArgs ?? {},
        locale,
        (key, vars) => t(locale, key as MessageKey, vars),
        resolveBotName ? { resolveBotName } : undefined,
      )
    : null
  // Duration display: live timer while running, static on completion
  const showDuration = running && elapsedMs != null ? shouldShowLiveToolTimer(elapsedMs) : (!running && message.durationMs != null)
  const durationText = running && elapsedMs != null ? formatToolDuration(elapsedMs) : (message.durationMs != null ? formatToolDuration(message.durationMs) : undefined)
  // Lazy stringify only when open to avoid 200ms unbounded JSON.stringify on every render
  const MAX_DETAIL_CHARS = 50_000
  const truncateDetail = (s: string): string => s.length > MAX_DETAIL_CHARS ? s.slice(0, MAX_DETAIL_CHARS) + '…' : s
  const argsText = open && message.toolArgs != null ? (() => {
    try {
      return truncateDetail(JSON.stringify(message.toolArgs, null, 2))
    } catch {
      return truncateDetail(String(message.toolArgs))
    }
  })() : ''
  const resultText = open ? (() => {
    // N2: the host already flattened pi's error envelope into plain text —
    // never JSON-dump `{content:[{type:'text',text}]}` at the user.
    if (message.toolOk === false && message.content) return truncateDetail(message.content)
    if (message.toolValue == null) return message.toolOk === false ? truncateDetail(message.content || '') : ''
    if (typeof message.toolValue === 'string') return truncateDetail(message.toolValue)
    try {
      return truncateDetail(JSON.stringify(message.toolValue, null, 2))
    } catch {
      return truncateDetail(String(message.toolValue))
    }
  })() : ''
  return (
    <div
      className="ft-tool-row"
      data-state={running ? 'running' : ok ? 'ok' : 'fail'}
      data-open={open || undefined}
      data-category={cat}
    >
      <button
        type="button"
        className="ft-tool-row-head"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="ft-tool-row-icon">{running ? '◌' : ok ? '✓' : '✗'}</span>
        <span className="ft-tool-row-cat" title={badge}>
          <span aria-hidden="true">{CATEGORY_ICON[cat]}</span> {badge}
        </span>
        <span
          className={`ft-tool-row-name${humanized?.mapped === true ? ' ft-tool-row-name--human' : ''}`}
          title={!isAsk && !message.toolName ? message.content : undefined}
        >
          {isAsk ? t(locale, 'chat.askTrace') : (humanized?.mapped === true ? humanized.verb : message.toolName)}
          {/* QA-1029b: a call that arrived with an empty function.name used to
              render as a bare "⚙ Tool" — indistinguishable from a product bug. The
              raw pi sentence stays in `title`; the row gets a real label. */}
          {!isAsk && !message.toolName ? t(locale, 'chat.toolNameless') : null}
        </span>
        {promptHead.kind && <span className="ft-tool-row-kind">{promptHead.kind}</span>}
        {running ? (
          <span className="ft-tool-row-summary" aria-label={t(locale, 'chat.toolRunning')}>
            {commandText.slice(0, 60) || humanized?.target || t(locale, 'chat.toolRunning')}
            <span className="ft-tool-row-dots" />
          </span>
        ) : isAsk ? (
          message.toolQuestion && (
            <span className="ft-tool-row-summary" title={message.toolQuestion}>
              {message.toolQuestion.slice(0, 60)}
            </span>
          )
        ) : cat === 'prompt' ? (
          // Collapsed ⇒ nothing here: the category label above IS the whole row.
          // Expanded ⇒ the bounded headline rides beside the subtype; the full
          // (still bounded) preview lives in the detail body behind `open`.
          promptHead.summary !== null && (
            <span className="ft-tool-row-summary" title={promptLabel}>
              {promptHead.summary}
            </span>
          )
        ) : ok === false && message.content ? (
          <span className="ft-tool-row-summary ft-tool-row-summary--error" title={message.content}>
            {approvalSummaryOf(message.content, (key) => t(locale, key), locale) ?? extractToolErrorSnippet(message.content, message.toolValue) ?? (message.content.split('\n')[0] ?? message.content).slice(0, 60)}
          </span>
        ) : cat === 'terminal' && commandText ? (
          <span className="ft-tool-row-summary" title={commandText}>
            {commandText.slice(0, 60)}
          </span>
        ) : humanized?.target ? (
          <span className="ft-tool-row-summary ft-tool-row-summary--target" title={humanized.target}>
            {humanized.target}
          </span>
        ) : (
          <span className="ft-tool-row-summary">
            {ok ? t(locale, 'toolRow.completed') : t(locale, 'chat.toolFail')}
          </span>
        )}
        {showDuration && <span className="ft-tool-row-duration" title={t(locale, 'toolRow.duration')}>{durationText}</span>}
        <span className="ft-tool-row-chevron">{open ? '▾' : '▸'}</span>
      </button>
      {open && (
        <div className="ft-tool-row-detail">
          {/* Arguments/Command section with copy button */}
          {(() => {
            const argsPayload = cat === 'terminal' ? commandText : argsText
            const rawNameBadge = humanized?.mapped === true && humanized.rawName ? (<code className="ft-tool-row-raw-name" title={t(locale, 'toolRow.rawName')}>{humanized.rawName}</code>) : null
            return (
              <>
                {argsPayload && (
                  <div className="ft-tool-row-detail-head">
                    <span className="ft-tool-row-detail-label">
                      {cat === 'terminal' ? t(locale, 'toolRow.command') : t(locale, 'chat.toolArgs')}
                    </span>
                    {rawNameBadge && <>{rawNameBadge}</>}
                    <button
                      type="button"
                      className="ft-tool-row-copy-btn"
                      onClick={(e) => {
                        e.stopPropagation()
                        void (async () => {
                          const text = cat === 'terminal' ? commandText : argsText
                          try {
                            await navigator.clipboard.writeText(text)
                          } catch {
                            // fallback for older browsers / restricted contexts
                            const ta = document.createElement('textarea')
                            ta.value = text
                            document.body.appendChild(ta)
                            ta.select()
                            try {
                              document.execCommand('copy')
                            } catch {
                              // still fail — silently drop
                            }
                            document.body.removeChild(ta)
                          }
                          setCopiedKey('args')
                          if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
                          copiedTimerRef.current = setTimeout(() => setCopiedKey(null), 1500)
                        })()
                      }}
                      aria-label={t(locale, 'toolRow.copy')}
                      title={t(locale, 'toolRow.copy')}
                    >
                      {copiedKey === 'args' ? t(locale, 'toolRow.copied') : t(locale, 'toolRow.copy')}
                    </button>
                  </div>
                )}
                {argsPayload && <pre className="ft-tool-row-pre">{cat === 'terminal' ? commandText : argsText}</pre>}
                {!argsPayload && rawNameBadge && (
                  <div className="ft-tool-row-detail-head">{rawNameBadge}</div>
                )}
              </>
            )
          })()}
          {isAsk && message.toolQuestion && (
            <>
              <div className="ft-tool-row-detail-label">{t(locale, 'chat.askQuestion')}</div>
              <pre className="ft-tool-row-pre">{message.toolQuestion}</pre>
            </>
          )}
          {cat === 'prompt' ? (
            <>
              {promptType && (
                <>
                  <div className="ft-tool-row-detail-label">{t(locale, 'toolRow.promptType')}</div>
                  <pre className="ft-tool-row-pre">{promptType}</pre>
                </>
              )}
              <div className="ft-tool-row-detail-label">{t(locale, 'toolRow.preview')}</div>
              {promptText ? (
                <pre className="ft-tool-row-pre">{promptText}</pre>
              ) : (
                <div className="ft-tool-row-note">{t(locale, 'toolRow.withheld')}</div>
              )}
              {message.traceTruncated === true && (
                <div className="ft-tool-row-note">{t(locale, 'toolRow.truncated')}</div>
              )}
            </>
          ) : null}
          {resultText && (
            <>
              <div className="ft-tool-row-detail-head">
                <span className="ft-tool-row-detail-label">{t(locale, 'chat.toolResult')}</span>
                <button
                  type="button"
                  className="ft-tool-row-copy-btn"
                  onClick={(e) => {
                    e.stopPropagation()
                    void (async () => {
                      try {
                        await navigator.clipboard.writeText(resultText)
                      } catch {
                        // fallback for older browsers / restricted contexts
                        const ta = document.createElement('textarea')
                        ta.value = resultText
                        document.body.appendChild(ta)
                        ta.select()
                        try {
                          document.execCommand('copy')
                        } catch {
                          // still fail — silently drop
                        }
                        document.body.removeChild(ta)
                      }
                      setCopiedKey('result')
                      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
                      copiedTimerRef.current = setTimeout(() => setCopiedKey(null), 1500)
                    })()
                  }}
                  aria-label={t(locale, 'toolRow.copy')}
                  title={t(locale, 'toolRow.copy')}
                >
                  {copiedKey === 'result' ? t(locale, 'toolRow.copied') : t(locale, 'toolRow.copy')}
                </button>
              </div>
              <pre className="ft-tool-row-pre">{resultText}</pre>
            </>
          )}
          {!running && (
            <>
              <div className="ft-tool-row-detail-label">{t(locale, 'toolRow.status')}</div>
              <div className="ft-tool-row-status">
                {ok ? t(locale, 'toolRow.completed') : t(locale, 'chat.toolFail')}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}
