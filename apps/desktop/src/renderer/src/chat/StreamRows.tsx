import { useState, useEffect, useRef } from 'react'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import type { Message } from '../types/session'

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

/**
 * Tool-call stream row: one line per tool invocation with status icon,
 * running dots / ok / fail glyph, expandable args + result details.
 */
export function ToolCallRow({ message }: { message: Message }): JSX.Element {
  const { locale } = useSettings().settings
  const [open, setOpen] = useState(false)
  const running = message.toolRunning === true
  const ok = message.toolOk === true
  const isAsk = message.toolName === 'ask_user_question'
  const argsText = (() => {
    try {
      return message.toolArgs != null ? JSON.stringify(message.toolArgs, null, 2) : ''
    } catch {
      return String(message.toolArgs)
    }
  })()
  const resultText = (() => {
    if (message.toolValue == null) return message.toolOk === false ? message.content || '' : ''
    if (typeof message.toolValue === 'string') return message.toolValue
    try {
      return JSON.stringify(message.toolValue, null, 2)
    } catch {
      return String(message.toolValue)
    }
  })()
  return (
    <div className="ft-tool-row" data-state={running ? 'running' : ok ? 'ok' : 'fail'} data-open={open || undefined}>
      <button
        type="button"
        className="ft-tool-row-head"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="ft-tool-row-icon">{running ? '◌' : ok ? '✓' : '✗'}</span>
        <span className="ft-tool-row-name">{isAsk ? t(locale, 'chat.askTrace') : message.toolName}</span>
        {!running &&
          isAsk
            ? message.toolQuestion && (
              <span className="ft-tool-row-summary" title={message.toolQuestion}>
                {message.toolQuestion.slice(0, 60)}
              </span>
            )
            : ok === false && message.content && (
              <span className="ft-tool-row-summary" title={message.content}>
                {message.content.slice(0, 60)}
              </span>
            )}
        {running && (
          <span className="ft-tool-row-summary" aria-label={t(locale, 'chat.toolRunning')}>
            {t(locale, 'chat.toolRunning')}
            <span className="ft-tool-row-dots" />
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
          {argsText && (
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
