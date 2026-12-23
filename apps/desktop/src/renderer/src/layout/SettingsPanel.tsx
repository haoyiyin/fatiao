import { useCallback, useEffect, useState } from 'react'
import { Button, Segmented, Select, Switch } from 'antd'
import {
  SettingOutlined,
  CloudOutlined,
  InfoCircleOutlined,
  BgColorsOutlined,
  GlobalOutlined,
  SafetyCertificateOutlined,
  SoundOutlined,
} from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t, listLocales, subscribeLocales, localeDisplayName } from '../i18n/i18n'
import type { AppLocale } from '../i18n/i18n'
import type { ThemeMode } from '../types/settings'
import AboutSection from './AboutSection'
import ApprovalSettingsSection from './ApprovalSettingsSection'
import { CustomModelsSection } from './CustomModelsSection'
import { OAuthProvidersSection } from './OAuthProvidersSection'
import { ApiKeyProvidersSection } from './ApiKeyProvidersSection'
import type { SettingsTabKey } from './settingsNav'
import { hasOpenAntdOverlay, shouldCloseSettingsOnEscape } from './settingsEscape'
import { HostSlotOutlet, useSlotEntries } from '../slots/SlotHost'

interface SettingsPanelProps {
  tab: SettingsTabKey
  onTabChange: (tab: SettingsTabKey) => void
  onClose: () => void
  /** "open the Login card on this provider" jump (Steam bonus banner). */
  oauthLoginIntent?: { providerId: string; nonce: number } | null
  /** Clears the intent once the OAuth section has consumed it. */
  onConsumeOAuthLoginIntent?: () => void
  /** "open the FatiaoAI top-up modal" jump (chat-area balance reminder). */
  oauthTopupIntent?: { providerId: string; nonce: number } | null
  /** Clears the top-up intent once the OAuth section has consumed it. */
  onConsumeOAuthTopupIntent?: () => void
}

interface EscapeEvent {
  key: string
  target: EventTarget | null
  stopPropagation: () => void
  preventDefault: () => void
  defaultPrevented?: boolean
}

export default function SettingsPanel({
  tab,
  onTabChange,
  onClose,
  oauthLoginIntent = null,
  onConsumeOAuthLoginIntent,
  oauthTopupIntent = null,
  onConsumeOAuthTopupIntent,
}: SettingsPanelProps): JSX.Element {
  const { settings, sandboxAvailable, setTheme, setLocale, setAgentSandbox, setCompletionChime } = useSettings()
  const { locale } = settings
  const [localeVersion, setLocaleVersion] = useState(0)
  useEffect(() => subscribeLocales(() => setLocaleVersion((v) => v + 1)), [])
  // macOS microphone TCC state (main process permissions.ts, surfaced via
  // settings:get). Only the actionable denial is rendered — a card on every
  // grant would be noise. Best-effort: a failed read just hides the card.
  const [micDenied, setMicDenied] = useState(false)
  useEffect(() => {
    if (window.api.platform !== 'darwin') return
    let alive = true
    void (async () => {
      try {
        const res = (await window.api.settingsGet()) as {
          ok?: boolean
          value?: { microphoneAccess?: string }
        }
        const state = res?.ok ? res.value?.microphoneAccess : undefined
        if (alive) setMicDenied(state === 'denied' || state === 'restricted')
      } catch {
        /* permission state is best-effort */
      }
    })()
    return () => {
      alive = false
    }
  }, [])
  /** One Escape handler for both routes into the panel (root + document, see below). */
  const handleEscape = useCallback(
    (e: EscapeEvent) => {
      if (e.key !== 'Escape') return
      if (e.defaultPrevented) return
      if (shouldCloseSettingsOnEscape(e.target, document)) {
        e.stopPropagation()
        onClose()
        return
      }
      // Inline custom-model form owns the first Escape: clicking its cancel button
      // runs the exact same closeForm() path. Open antd popups keep their own key.
      if (hasOpenAntdOverlay(document)) {
        return
      }
      const cancel = document.querySelector<HTMLButtonElement>(
        '[data-ft-model-form="open"] [data-ft-model-form-cancel="1"]',
      )
      if (cancel) {
        e.preventDefault()
        cancel.click()
      }
    },
    [onClose],
  )
  // The panel root only sees keys while focus is inside it, and a click on the
  // sidebar gear never moves focus (its onMouseDown is preventDefault-ed), so a
  // real Escape in that state lands on <body>. The document listener covers it;
  // `stopPropagation` above keeps the two routes from firing twice.
  useEffect(() => {
    document.addEventListener('keydown', handleEscape)
    return () => document.removeEventListener('keydown', handleEscape)
  }, [handleEscape])

  const tabEntries = useSlotEntries('settings.tab')
  const tabStr = tab as string
  const activePluginId = tabStr.startsWith('plugin:') ? tabStr.slice('plugin:'.length) : null

  return (
    <div
      className="ft-settings-panel"
      style={{ display: 'flex', flexDirection: 'column', height: '100%' }}
      onKeyDown={handleEscape}
    >
      {/* Header row: tabs only. Leaving Settings is the sidebar's job — every nav
          row is a destination, and the gear toggles back to the view Settings was
          opened from. A panel-local X duplicated the sidebar and was removed
          (user decision: settings is a main view, not a modal). */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '12px 16px 0' }}>
        <div className="ft-slot-scroll-x" style={{ flex: 1, minWidth: 0 }}>
          <Segmented
            value={tab}
            onChange={(val) => onTabChange(val as SettingsTabKey)}
            options={[
              { label: t(locale, 'settings.tabGeneral'), value: 'general', icon: <SettingOutlined /> },
              { label: t(locale, 'settings.tabModel'), value: 'model', icon: <CloudOutlined /> },
              { label: t(locale, 'settings.tabAbout'), value: 'about', icon: <InfoCircleOutlined /> },
              ...tabEntries.map((entry) => ({
                label: <HostSlotOutlet name="settings.tab" opts={{ filterId: entry.id }} />,
                value: 'plugin:' + entry.id,
              })),
            ]}
          />
        </div>
      </div>
      <div style={{ flex: 1, overflow: 'auto', minHeight: 0, padding: 16 }}>
        {tab === 'general' ? (
          <>

            <div style={{ marginBottom: 24 }}>
              <div style={{ marginBottom: 8, fontWeight: 500 }}>
                <BgColorsOutlined /> {t(locale, 'settings.theme')}
              </div>
              <Segmented
                value={settings.theme}
                onChange={(val) => setTheme(val as ThemeMode)}
                options={[
                  { label: t(locale, 'settings.themeSystem'), value: 'system' },
                  { label: t(locale, 'settings.themeLight'), value: 'light' },
                  { label: t(locale, 'settings.themeDark'), value: 'dark' }
                ]}
                block
              />
            </div>

            <div style={{ marginBottom: 24 }}>
              <div style={{ marginBottom: 8, fontWeight: 500 }}>
                <GlobalOutlined /> {t(locale, 'settings.language')}
              </div>
              {/* Single-source row. A Windows run recorded the language select's
                  innerText as `Arabic|Arabic` while the select held exactly one
                  `.ant-select-selection-item`; the second copy was rc-select's
                  own `aria-live="polite"` span, which the component renders
                  INSIDE `.ant-select` only while the control holds focus, so
                  innerText joined both. Blanking the built-in label with
                  labelRender and drawing the name once in a sibling label keeps
                  every reading of this row at exactly one name in both states,
                  and the label stays the control's accessible name. The select
                  keeps its 200px width and fixed height, so the row does not
                  move; only the text node that carries the name changed. */}
              <div style={{ position: 'relative', display: 'inline-flex', alignItems: 'center' }}>
                <Select
                  id="ft-settings-locale"
                  value={settings.locale}
                  onChange={(v) => setLocale(v)}
                  listHeight={360}
                  style={{ width: 200 }}
                  labelRender={() => ''}
                  options={listLocales()
                    .filter((code) => ['zh', 'zh-hant', 'en', 'ja', 'ko', 'ru', 'vi', 'ar', 'es'].includes(code))
                    .map((code) => ({
                      value: code,
                      label: localeDisplayName(code),
                    }))}
                />
                <label
                  htmlFor="ft-settings-locale"
                  style={{
                    position: 'absolute',
                    insetInlineStart: 11,
                    top: '50%',
                    transform: 'translateY(-50%)',
                    pointerEvents: 'none',
                    maxWidth: 160,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {localeDisplayName(settings.locale)}
                </label>
              </div>
            </div>

            <div style={{ marginBottom: 24 }}>
              <div style={{ marginBottom: 8, fontWeight: 500 }}>
                <SafetyCertificateOutlined /> {t(locale, 'settings.sandbox')}
              </div>
              <div style={{ marginBottom: 8, fontSize: 13, color: 'var(--ft-text-secondary)' }}>
                {t(locale, 'settings.sandboxDesc')}
              </div>
              <Switch
                checked={settings.agentSandbox === true}
                onChange={setAgentSandbox}
                disabled={!sandboxAvailable}
              />
              {!sandboxAvailable && (
                <span style={{ marginInlineStart: 8, fontSize: 12, color: 'var(--ft-text-muted)' }}>
                  {t(locale, 'settings.sandboxUnavailable')}
                </span>
              )}
            </div>

            <ApprovalSettingsSection locale={locale} />

            <div style={{ marginBottom: 24 }}>
              <div style={{ marginBottom: 8, fontWeight: 500 }}>
                <SoundOutlined /> {t(locale, 'settings.completionChime')}
              </div>
              <div style={{ marginBottom: 8, fontSize: 13, color: 'var(--ft-text-secondary)' }}>
                {t(locale, 'settings.completionChimeDesc')}
              </div>
              <Switch
                checked={settings.completionChime !== false}
                onChange={setCompletionChime}
              />
            </div>

            {micDenied && (
              <div style={{ marginBottom: 24 }}>
                <div style={{ marginBottom: 8, fontSize: 13, color: 'var(--ft-text-secondary)' }}>
                  {t(locale, 'chat.err.E_ACCESS_DENIED')}
                </div>
                <Button
                  size="small"
                  onClick={() => {
                    // Opens the macOS Microphone privacy pane so a denial can be
                    // undone. Main-side handler is sender-gated + Zod-validated;
                    // mediaGate.ts still decides whether prompting is allowed.
                    const api = window.api as unknown as {
                      settingsOpenMicrophoneSettings?: () => Promise<unknown>
                    }
                    void api.settingsOpenMicrophoneSettings?.().catch(() => {})
                  }}
                >
                  {t(locale, 'nav.settings')}
                </Button>
              </div>
            )}
          </>
        ) : tab === 'model' ? (
          <>
            <OAuthProvidersSection
              initialLoginIntent={oauthLoginIntent}
              onConsumeLoginIntent={onConsumeOAuthLoginIntent}
              initialTopupIntent={oauthTopupIntent}
              onConsumeTopupIntent={onConsumeOAuthTopupIntent}
            />
            <ApiKeyProvidersSection />
            <CustomModelsSection />
          </>
        ) : (
          activePluginId ? (
            <HostSlotOutlet name="settings.tab" opts={{ filterId: activePluginId }} />
          ) : (
            <AboutSection />
          )
        )}
      </div>
    </div>
  )
}
