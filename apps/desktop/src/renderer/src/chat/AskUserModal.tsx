import { useEffect, useRef, useState } from 'react'
import type { AppLocale } from '../i18n/i18n'
import { t } from '../i18n/i18n'


export type PluginAskPrompt = {
  askId: string
  title: string
  message?: string
  options: string[]
  multiSelect: boolean
}

/**
 * Plugin custom ask card (capability-gated: askUser). Checkbox multi /
 * radio single, like host select — dismissed via OK (submit) / Cancel.
 * Submit invokes pluginAsk:answer with the chosen indices; the plugin caller
 * awaits the answer via ctx.fatiao.ask.result(askId).
 */
function PluginAskCard({
  prompt,
  locale,
  onAnswer,
}: {
  prompt: PluginAskPrompt
  locale: AppLocale
  onAnswer: (indices: number[]) => void
}): JSX.Element {
  const [checked, setChecked] = useState<number[]>([])

  const rid = prompt?.askId
  useEffect(() => {
    setChecked([])
  }, [rid])

  const toggle = (i: number): void => {
    if (prompt.multiSelect) {
      setChecked((cur) => (cur.includes(i) ? cur.filter((x) => x !== i) : [...cur, i]))
    } else {
      setChecked([i])
    }
  }

  const handleSubmit = (): void => {
    if (checked.length === 0) return
    onAnswer(checked)
  }

  const handleCancel = (): void => {
    onAnswer([])
  }

  return (
    <div className="ft-ask-user-card ft-plugin-ask">
      {prompt.title && prompt.title !== 'undefined' ? (
        <div className="ft-ask-user-title">{prompt.title}</div>
      ) : null}
      {prompt.message && <div className="ft-ask-user-message">{prompt.message}</div>}
      <div className="ft-ask-user-chips">
        {prompt.options.map((opt, i) => (
          <button
            key={`${i}-${opt}`}
            className={`ft-ask-user-chip${checked.includes(i) ? ' ft-ask-user-chip-selected' : ''}`}
            onClick={() => toggle(i)}
          >
            {opt}
          </button>
        ))}
      </div>
      <div className="ft-ask-user-actions">
        <button
          className="ft-ask-user-btn ft-ask-user-btn-ok"
          disabled={checked.length === 0}
          onClick={handleSubmit}
        >
          {t(locale, 'askUser.ok')}
        </button>
        <button className="ft-ask-user-btn ft-ask-user-btn-cancel" onClick={handleCancel}>
          {t(locale, 'askUser.cancel')}
        </button>
      </div>
    </div>
  )
}

/**
 * Self-subscribing host for plugin asks. Listens on pluginAsk:show and renders
 * a single PluginAskCard; on answer it invokes pluginAsk:answer and clears.
 */
export function PluginAskHost({ locale }: { locale: AppLocale }): JSX.Element {
  const [prompt, setPrompt] = useState<PluginAskPrompt | null>(null)
  const askIdRef = useRef<string | null>(null)

  useEffect(() => {
    const api = (window as unknown as Window).api
    if (typeof api?.onPluginAskShow !== 'function') return
    const off = api.onPluginAskShow((p: PluginAskPrompt) => {
      askIdRef.current = p.askId
      setPrompt(p)
    })
    return off
  }, [])

  const onAnswer = (indices: number[]): void => {
    const api = (window as unknown as Window).api
    const askId = askIdRef.current
    if (askId) void api?.pluginAskAnswer?.({ askId, indices })
    askIdRef.current = null
    setPrompt(null)
  }

  return prompt ? (
    <PluginAskCard prompt={prompt} locale={locale} onAnswer={onAnswer} />
  ) : (
    <></>
  )
}
