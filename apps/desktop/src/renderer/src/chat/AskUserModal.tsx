import { useEffect, useState } from 'react'
import type { AppLocale } from '../i18n/i18n'
import { t } from '../i18n/i18n'

export type AskUserPrompt = {
  requestId: string
  sessionId: string
  runId: string
  askKind: 'select' | 'input' | 'confirm'
  title: string
  options?: string[]
  placeholder?: string
  message?: string
}

type Props = {
  prompt: AskUserPrompt | null
  locale: AppLocale
  onAnswer: (requestId: string, value: string | boolean | null) => void
}

/**
 * Inline ask-user card (no Modal). Rendered inside the chat column.
 *
 * - select: clickable chips + TextArea fallback
 * - input: TextArea + submit + cancel
 * - confirm: Yes / No buttons
 */
export default function AskUserCard({ prompt, locale, onAnswer }: Props): JSX.Element {
  const [custom, setCustom] = useState('')

  // reset local state when request changes
  const rid = prompt?.requestId
  useEffect(() => {
    setCustom('')
  }, [rid])

  if (!prompt) return <></>

  const handlePickOption = (opt: string) => {
    onAnswer(prompt.requestId, opt)
  }

  const handleSubmitCustom = () => {
    if (!custom.trim()) return
    onAnswer(prompt.requestId, custom.trim())
  }

  const handleCancel = () => {
    onAnswer(prompt.requestId, null)
  }

  const handleConfirm = (v: boolean) => {
    onAnswer(prompt.requestId, v)
  }

  return (
    <div className="ft-ask-user-card">
      {prompt.title && prompt.title !== 'undefined' ? (
        <div className="ft-ask-user-title">{prompt.title}</div>
      ) : null}

      {prompt.askKind === 'confirm' && (
        <>
          {prompt.message && (
            <div className="ft-ask-user-message">{prompt.message}</div>
          )}
          <div className="ft-ask-user-actions">
            <button
              className="ft-ask-user-btn ft-ask-user-btn-ok"
              onClick={() => handleConfirm(true)}
            >
              {t(locale, 'askUser.ok')}
            </button>
            <button
              className="ft-ask-user-btn ft-ask-user-btn-cancel"
              onClick={() => handleConfirm(false)}
            >
              {t(locale, 'askUser.cancel')}
            </button>
          </div>
        </>
      )}

      {prompt.askKind === 'select' && (
        <>
          {(prompt.options && prompt.options.length > 0) && (
            <div className="ft-ask-user-chips">
              {prompt.options.map((opt) => (
                <button
                  key={opt}
                  className="ft-ask-user-chip"
                  onClick={() => handlePickOption(opt)}
                >
                  {opt}
                </button>
              ))}
            </div>
          )}
          <div className="ft-ask-user-custom">
            <textarea
              className="ft-ask-user-input"
              rows={2}
              placeholder={t(locale, 'askUser.typeSomething')}
              value={custom}
              onChange={(e) => setCustom(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  handleSubmitCustom()
                }
              }}
            />
            <div className="ft-ask-user-actions">
              <button
                className="ft-ask-user-btn ft-ask-user-btn-ok"
                disabled={!custom.trim()}
                onClick={handleSubmitCustom}
              >
                {t(locale, 'askUser.ok')}
              </button>
              <button
                className="ft-ask-user-btn ft-ask-user-btn-cancel"
                onClick={handleCancel}
              >
                {t(locale, 'askUser.cancel')}
              </button>
            </div>
          </div>
        </>
      )}

      {prompt.askKind === 'input' && (
        <>
          <textarea
            className="ft-ask-user-input"
            rows={3}
            placeholder={prompt.placeholder || t(locale, 'askUser.typeSomething')}
            value={custom}
            onChange={(e) => setCustom(e.target.value)}
            autoFocus
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                handleSubmitCustom()
              }
            }}
          />
          <div className="ft-ask-user-actions">
            <button
              className="ft-ask-user-btn ft-ask-user-btn-ok"
              onClick={handleSubmitCustom}
            >
              {t(locale, 'askUser.ok')}
            </button>
            <button
              className="ft-ask-user-btn ft-ask-user-btn-cancel"
              onClick={handleCancel}
            >
              {t(locale, 'askUser.cancel')}
            </button>
          </div>
        </>
      )}
    </div>
  )
}
