import { useState, useEffect, useRef } from 'react'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import type { Message, TraceCategory } from '../types/session'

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
export function approvalSummaryOf(content: string, label: (key: string) => string): string | null {
  const strip = (prefix: string): string =>
    firstLine(content).slice(prefix.length).replace(/^:\s*/, '').slice(0, 60)
  if (content.startsWith(APPROVAL_NEEDED_PREFIX)) {
    const reason = strip(APPROVAL_NEEDED_PREFIX)
    return reason ? `${label('toolRow.approvalNeeded')}：${reason}` : label('toolRow.approvalNeeded')
  }
  if (content.startsWith(APPROVAL_DENIED_PREFIX)) {
    const reason = strip(APPROVAL_DENIED_PREFIX)
    return reason ? `${label('toolRow.approvalDenied')}：${reason}` : label('toolRow.approvalDenied')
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
const CATEGORY_LABEL: Record<TraceCategory, { zh: string; en: string }> = {
  tool: { zh: '工具', en: 'Tool' },
  skill: { zh: '技能', en: 'Skill' },
  plugin: { zh: '插件', en: 'Plugin' },
  terminal: { zh: '终端', en: 'Terminal' },
  prompt: { zh: '提示词', en: 'Prompt' },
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
  return locale === 'zh' ? pair.zh : pair.en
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
  const category = pick(input.locale, CATEGORY_LABEL.prompt)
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
export function ToolCallRow({ message }: { message: Message }): JSX.Element {
  const { locale } = useSettings().settings
  const [open, setOpen] = useState(false)
  const running = message.toolRunning === true
  const ok = message.toolOk === true
  const isAsk = message.toolName === 'plugin.ask.question' || message.toolName === 'ask_user_question'
  const cat = traceCategoryOf(message)
  const argsText = (() => {
    try {
      return message.toolArgs != null ? JSON.stringify(message.toolArgs, null, 2) : ''
    } catch {
      return String(message.toolArgs)
    }
  })()
  const resultText = (() => {
    // N2: the host already flattened pi's error envelope into plain text —
    // never JSON-dump `{content:[{type:'text',text}]}` at the user.
    if (message.toolOk === false && message.content) return message.content
    if (message.toolValue == null) return message.toolOk === false ? message.content || '' : ''
    if (typeof message.toolValue === 'string') return message.toolValue
    try {
      return JSON.stringify(message.toolValue, null, 2)
    } catch {
      return String(message.toolValue)
    }
  })()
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
        <span className="ft-tool-row-cat" title={pick(locale, CATEGORY_LABEL[cat])}>
          <span aria-hidden="true">{CATEGORY_ICON[cat]}</span> {pick(locale, CATEGORY_LABEL[cat])}
        </span>
        <span className="ft-tool-row-name">{isAsk ? t(locale, 'chat.askTrace') : message.toolName}</span>
        {promptHead.kind && <span className="ft-tool-row-kind">{promptHead.kind}</span>}
        {running ? (
          <span className="ft-tool-row-summary" aria-label={t(locale, 'chat.toolRunning')}>
            {t(locale, 'chat.toolRunning')}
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
          <span className="ft-tool-row-summary" title={message.content}>
            {approvalSummaryOf(message.content, (key) => t(locale, key)) ?? (message.content.split('\n')[0] ?? message.content).slice(0, 60)}
          </span>
        ) : cat === 'terminal' && commandText ? (
          <span className="ft-tool-row-summary" title={commandText}>
            {commandText.slice(0, 60)}
          </span>
        ) : (
          <span className="ft-tool-row-summary">
            {ok ? t(locale, 'toolRow.completed') : t(locale, 'chat.toolFail')}
          </span>
        )}
        <span className="ft-tool-row-chevron">{open ? '▾' : '▸'}</span>
      </button>
      {open && (
        <div className="ft-tool-row-detail">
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
          ) : (
            <>
              {cat === 'terminal'
                ? commandText && (
                  <>
                    <div className="ft-tool-row-detail-label">{t(locale, 'toolRow.command')}</div>
                    <pre className="ft-tool-row-pre">{commandText}</pre>
                  </>
                )
                : argsText && (
                  <>
                    <div className="ft-tool-row-detail-label">{t(locale, 'chat.toolArgs')}</div>
                    <pre className="ft-tool-row-pre">{argsText}</pre>
                  </>
                )}
              {resultText && (
                <>
                  <div className="ft-tool-row-detail-label">{t(locale, 'chat.toolResult')}</div>
                  <pre className="ft-tool-row-pre">{resultText}</pre>
                </>
              )}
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

/**
 * Reasoning stream row (dsh ReasoningRow): collapsed one-liner — latest line
 * scrolling while streaming, first line when done — expandable to full text.
 */
export function ReasoningStreamRow({ text, running }: { text: string; running: boolean }): JSX.Element {
  const { locale } = useSettings().settings
  const [open, setOpen] = useState(false)
  const summaryRef = useRef<HTMLSpanElement>(null)
  const summary = running ? latestLine(text) : firstLine(text)
  // While streaming, keep the summary scrolled to its tail (left→right scroll).
  useEffect(() => {
    const el = summaryRef.current
    if (!el) return
    el.scrollLeft = running ? el.scrollWidth - el.clientWidth : 0
  }, [running, summary])

  return (
    <div className="ft-reason-row" data-state={running ? 'running' : 'ok'} data-open={open || undefined}>
      <button
        type="button"
        className="ft-reason-row-head"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="ft-reason-row-icon">✻</span>
        <span className="ft-reason-row-title">{t(locale, 'chat.thinking.label')}</span>
        <span ref={summaryRef} className="ft-reason-row-summary">
          {summary}
        </span>
        <span className="ft-reason-row-chevron">{open ? '▾' : '▸'}</span>
      </button>
      {open && <pre className="ft-reason-row-body">{text}</pre>}
    </div>
  )
}
