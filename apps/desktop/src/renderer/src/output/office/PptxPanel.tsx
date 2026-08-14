import { useCallback, useState } from 'react'
import { Alert, App, Button, Input } from 'antd'
import { useSettings } from '../../state/SettingsContext'
import { t } from '../../i18n/i18n'
import { OfficePreview } from './OfficePreview'

interface PptxPanelProps {
  id: string
}

interface OfficeBatchResult {
  ok?: boolean
  value?: { summary?: { succeeded?: number; failed?: number } }
  message?: string
}

/**
 * PPTX 只读预览 + 全文档查找替换。
 * 实测 officecli：`set / --find X --replace Y`（等价 batch props {find,replace}）作用于 / 即全文替换。
 */
export function PptxPanel({ id }: PptxPanelProps): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings
  const { message } = App.useApp()

  const [find, setFind] = useState('')
  const [replace, setReplace] = useState('')
  const [saving, setSaving] = useState(false)
  const [previewKey, setPreviewKey] = useState(0)

  const handleReplace = useCallback(async () => {
    const f = find.trim()
    if (!f || saving) return
    setSaving(true)
    try {
      const res = (await window.api.officeBatch({
        id,
        commands: [{ op: 'set', path: '/', props: { find: f, replace } }],
      })) as OfficeBatchResult
      if (res?.ok) {
        message.success(t(locale, 'output.pptx.replaceSuccess'))
        setPreviewKey((k) => k + 1)
      } else {
        message.error(res?.message || t(locale, 'output.pptx.replaceFail'))
      }
    } catch (e) {
      message.error(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }, [id, find, replace, saving, locale, message])

  return (
    <div className="ft-office-pptx">
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 8 }}
        message={t(locale, 'output.pptx.note')}
      />

      <div className="ft-office-pptx-preview" style={{ height: 380, overflow: 'hidden' }}>
        <OfficePreview key={previewKey} id={id} sub="pptx" />
      </div>

      <div
        className="ft-office-pptx-replace"
        style={{ display: 'flex', gap: 8, marginTop: 12 }}
      >
        <Input
          size="small"
          placeholder={t(locale, 'output.pptx.findPlaceholder')}
          value={find}
          onChange={(e) => setFind(e.target.value)}
          onPressEnter={handleReplace}
          disabled={saving}
        />
        <Input
          size="small"
          placeholder={t(locale, 'output.pptx.replacePlaceholder')}
          value={replace}
          onChange={(e) => setReplace(e.target.value)}
          onPressEnter={handleReplace}
          disabled={saving}
        />
        <Button
          type="primary"
          size="small"
          loading={saving}
          disabled={!find.trim()}
          onClick={handleReplace}
        >
          {t(locale, 'output.pptx.replaceBtn')}
        </Button>
      </div>
    </div>
  )
}

export default PptxPanel
