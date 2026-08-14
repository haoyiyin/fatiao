import { useEffect, useState } from 'react'
import { Alert, Spin } from 'antd'
import { useSettings } from '../../state/SettingsContext'
import { t } from '../../i18n/i18n'

export type OfficeSub = 'docx' | 'xlsx' | 'pptx'

interface OfficePreviewProps {
  id: string
  sub: OfficeSub
}

interface OfficePreviewResult {
  ok?: boolean
  value?: { html?: string }
  message?: string
}

export function OfficePreview({ id, sub }: OfficePreviewProps): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings
  const [html, setHtml] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    setHtml(null)
    void (async () => {
      try {
        const res = (await window.api.officePreview({ id })) as OfficePreviewResult
        if (cancelled) return
        if (res?.ok && typeof res.value?.html === 'string') {
          setHtml(res.value.html)
        } else {
          setError(res?.message || 'Preview failed')
        }
      } catch {
        if (!cancelled) setError('Preview failed')
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [id])

  if (loading) {
    return (
      <div className="ft-office-preview ft-artifact-loading">
        <Spin size="small" />
        <span style={{ marginLeft: 8 }}>{t(locale, 'output.artifactLoading')}</span>
      </div>
    )
  }

  if (error || !html) {
    return (
      <div className="ft-office-preview">
        <Alert
          type="error"
          showIcon
          message={error ?? t(locale, 'artifact.err.notFound')}
          description={
            locale === 'zh'
              ? '预览不可用，可用系统方式打开或另存该文件。'
              : 'Preview unavailable. Open or save the file via the system.'
          }
        />
      </div>
    )
  }

  return (
    <div className="ft-artifact-html">
      {/* sandbox="" blocks scripts/forms/popups — safe preview */}
      <iframe className="ft-html-preview" sandbox="" srcDoc={html} title={`${sub} preview`} />
    </div>
  )
}

export default OfficePreview
