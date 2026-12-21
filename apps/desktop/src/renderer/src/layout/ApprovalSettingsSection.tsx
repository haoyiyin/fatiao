import { useCallback, useEffect, useState } from 'react'
import { Button, Input, InputNumber } from 'antd'
import { SafetyCertificateOutlined } from '@ant-design/icons'
import { t } from '../i18n/i18n'

const { TextArea } = Input

interface ApprovalSettingsSectionProps {
  locale: string
}

const DEFAULT_SETTINGS: ApprovalPolicySettings = {
  allowPatterns: [],
  denyPatterns: [],
  smartPolicy: '',
  timeoutSec: 300,
}

export default function ApprovalSettingsSection({ locale }: ApprovalSettingsSectionProps): JSX.Element {
  const [settings, setSettings] = useState<ApprovalPolicySettings>(DEFAULT_SETTINGS)
  const [memory, setMemory] = useState<ApprovalMemoryEntryView[]>([])
  const [allowInput, setAllowInput] = useState('')
  const [denyInput, setDenyInput] = useState('')
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle')

  const load = useCallback(async () => {
    try {
      const res = await window.api.approvalSettingsGet()
      if (res?.ok && res.value) {
        setSettings(res.value.settings ?? DEFAULT_SETTINGS)
        setMemory(Array.isArray(res.value.memory) ? res.value.memory : [])
      }
    } catch {
      /* best effort: the defaults stay editable */
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const savePatch = useCallback(
    async (patch: Partial<ApprovalPolicySettings>): Promise<boolean> => {
      try {
        const res = await window.api.approvalSettingsSet(patch)
        if (res?.ok) {
          if (res.value) setSettings(res.value)
          return true
        }
        return false
      } catch {
        return false
      }
    },
    [],
  )

  const addPattern = useCallback(
    async (kind: 'allow' | 'deny') => {
      const value = (kind === 'allow' ? allowInput : denyInput).trim()
      if (!value) return
      const current = kind === 'allow' ? settings.allowPatterns : settings.denyPatterns
      if (current.includes(value)) return
      const next = [...current, value]
      const ok = await savePatch(kind === 'allow' ? { allowPatterns: next } : { denyPatterns: next })
      if (ok) {
        if (kind === 'allow') setAllowInput('')
        else setDenyInput('')
      }
    },
    [allowInput, denyInput, savePatch, settings.allowPatterns, settings.denyPatterns],
  )

  const removePattern = useCallback(
    async (kind: 'allow' | 'deny', pattern: string) => {
      const current = kind === 'allow' ? settings.allowPatterns : settings.denyPatterns
      const next = current.filter((p) => p !== pattern)
      await savePatch(kind === 'allow' ? { allowPatterns: next } : { denyPatterns: next })
    },
    [savePatch, settings.allowPatterns, settings.denyPatterns],
  )

  const savePolicy = useCallback(async () => {
    setSaveState('saving')
    const clampedTimeout = Math.min(3600, Math.max(30, Math.round(settings.timeoutSec || 300)))
    const ok = await savePatch({ smartPolicy: settings.smartPolicy, timeoutSec: clampedTimeout })
    setSaveState(ok ? 'saved' : 'error')
    if (ok) window.setTimeout(() => setSaveState('idle'), 2000)
  }, [savePatch, settings.smartPolicy, settings.timeoutSec])

  const revokeMemory = useCallback(async (id: string) => {
    try {
      const res = await window.api.approvalMemoryRevoke(id)
      if (res?.ok) {
        setMemory(res.value?.memory ?? ((cur) => cur.filter((entry) => entry.id !== id)))
      }
    } catch {
      /* keep the row when the host could not revoke it */
    }
  }, [])

  const clearMemory = useCallback(async () => {
    try {
      const res = await window.api.approvalMemoryClear()
      if (res?.ok) setMemory(res.value?.memory ?? [])
    } catch {
      /* keep rows when the host could not clear them */
    }
  }, [])

  const renderPatternList = (
    kind: 'allow' | 'deny',
    titleKey: 'settings.approval.allowTitle' | 'settings.approval.denyTitle',
    patterns: string[],
    value: string,
    setValue: (v: string) => void,
  ): JSX.Element => (
    <div className="ft-approval-settings-section">
      <div className="ft-approval-settings-subheading">{t(locale, titleKey)}</div>
      <div className="ft-approval-settings-list">
        {patterns.length === 0 ? (
          <div className="ft-approval-settings-empty">{t(locale, 'settings.approval.patternEmpty')}</div>
        ) : (
          patterns.map((pattern) => (
            <div className="ft-approval-settings-row" key={pattern}>
              <span className="ft-approval-settings-pattern">{pattern}</span>
              <Button
                size="small"
                onClick={() => void removePattern(kind, pattern)}
                aria-label={t(locale, 'settings.approval.remove')}
              >
                ×
              </Button>
            </div>
          ))
        )}
      </div>
      <div className="ft-approval-settings-add">
        <Input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={t(locale, 'settings.approval.patternPlaceholder')}
          maxLength={300}
          onPressEnter={() => void addPattern(kind)}
        />
        <Button onClick={() => void addPattern(kind)}>{t(locale, 'settings.approval.add')}</Button>
      </div>
    </div>
  )

  return (
    <div className="ft-approval-settings">
      <div className="ft-approval-settings-heading">
        <SafetyCertificateOutlined /> {t(locale, 'settings.approval.title')}
      </div>

      {renderPatternList(
        'allow',
        'settings.approval.allowTitle',
        settings.allowPatterns,
        allowInput,
        setAllowInput,
      )}
      {renderPatternList(
        'deny',
        'settings.approval.denyTitle',
        settings.denyPatterns,
        denyInput,
        setDenyInput,
      )}

      <div className="ft-approval-settings-section">
        <div className="ft-approval-settings-subheading">{t(locale, 'settings.approval.policyTitle')}</div>
        <div className="ft-approval-settings-field">
          <label className="ft-approval-settings-label" htmlFor="ft-approval-smart-policy">
            {t(locale, 'settings.approval.smartPolicyLabel')}
          </label>
          <TextArea
            id="ft-approval-smart-policy"
            value={settings.smartPolicy}
            onChange={(e) => setSettings((cur) => ({ ...cur, smartPolicy: e.target.value }))}
            placeholder={t(locale, 'settings.approval.smartPolicyPlaceholder')}
            maxLength={1000}
            autoSize={{ minRows: 3, maxRows: 6 }}
          />
        </div>
        <div className="ft-approval-settings-field">
          <label className="ft-approval-settings-label" htmlFor="ft-approval-timeout">
            {t(locale, 'settings.approval.timeoutLabel')}
          </label>
          <InputNumber
            id="ft-approval-timeout"
            min={30}
            max={3600}
            value={settings.timeoutSec}
            onChange={(value) =>
              setSettings((cur) => ({
                ...cur,
                timeoutSec: typeof value === 'number' ? value : cur.timeoutSec,
              }))
            }
          />
        </div>
        <div className="ft-approval-settings-actions">
          <Button onClick={() => void savePolicy()} disabled={saveState === 'saving'}>
            {t(locale, 'settings.approval.save')}
          </Button>
          {saveState === 'saved' && (
            <span className="ft-approval-settings-feedback">{t(locale, 'settings.approval.saved')}</span>
          )}
          {saveState === 'error' && (
            <span className="ft-approval-settings-feedback ft-approval-settings-feedback--error">
              {t(locale, 'settings.approval.saveFailed')}
            </span>
          )}
        </div>
      </div>

      <div className="ft-approval-settings-section">
        <div className="ft-approval-settings-subheading">{t(locale, 'settings.approval.memoryTitle')}</div>
        {memory.length === 0 ? (
          <div className="ft-approval-settings-empty">{t(locale, 'settings.approval.memoryEmpty')}</div>
        ) : (
          <div className="ft-approval-settings-list">
            {memory.map((entry) => (
              <div className="ft-approval-settings-row" key={entry.id}>
                <div className="ft-approval-settings-memory-main">
                  <div className="ft-approval-settings-memory-line">
                    <span className="ft-approval-settings-badge">
                      {t(
                        locale,
                        entry.scope === 'project'
                          ? 'settings.approval.scopeProject'
                          : 'settings.approval.scopeSession',
                      )}
                    </span>
                    <span>{entry.toolName}</span>
                    <span>{entry.label || entry.shapeId}</span>
                  </div>
                  {entry.scope === 'project' && entry.owner && (
                    <span className="ft-approval-settings-owner" title={entry.owner}>
                      {entry.owner}
                    </span>
                  )}
                </div>
                <Button size="small" onClick={() => void revokeMemory(entry.id)}>
                  {t(locale, 'settings.approval.revoke')}
                </Button>
              </div>
            ))}
          </div>
        )}
        {memory.length > 0 && (
          <div className="ft-approval-settings-actions">
            <Button size="small" onClick={() => void clearMemory()}>
              {t(locale, 'settings.approval.clearAll')}
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}
