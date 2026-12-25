import { useCallback, useEffect, useState } from 'react'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import { openSettingsModelForOAuthLogin } from './settingsNav'
import {
  isFatiaoAiSignedInFromProviders,
  loadBannerDismissed,
  saveBannerDismissed,
  shouldShowSteamBonusBanner,
} from './steamBonusBannerModel'

interface SteamProfileEnvelope {
  ok?: boolean
  entitled?: boolean
  value?: { entitled?: boolean }
}

function readSteamEntitled(raw: unknown): boolean {
  const res = raw as SteamProfileEnvelope | null | undefined
  if (!res) return false
  if (res.ok === false) return false
  return Boolean(res.value?.entitled ?? res.entitled)
}

/**
 * In-app Steam-owner prompt for the FatiaoAI $5 credit.
 *
 * Visibility is pure (`shouldShowSteamBonusBanner`): Steam entitled, FatiaoAI
 * signed in with a claimable bonus and no bound email, not dismissed. Clicking
 * Claim jumps straight to Settings ▸ Model ▸ Login with the signed-in bind
 * email form pre-selected.
 */
export default function SteamBonusBanner({
  onClaim,
  fatiaoAiBonusStatus,
  fatiaoAiHasEmail,
}: {
  onClaim?: () => void
  fatiaoAiBonusStatus?: import('./quotaRingModel').FatiaoBonusStatus | null
  fatiaoAiHasEmail?: boolean | null
} = {}): JSX.Element | null {
  const { settings } = useSettings()
  const locale = settings.locale
  const [steamEntitled, setSteamEntitled] = useState<boolean | null>(null)
  const [fatiaoAiSignedIn, setFatiaoAiSignedIn] = useState<boolean | null>(null)
  const [dismissed, setDismissed] = useState<boolean>(() => loadBannerDismissed())

  const probeProviders = useCallback(async () => {
    const listProviders = window.api?.modelAuthListOAuthProviders
    if (typeof listProviders !== 'function') {
      setFatiaoAiSignedIn(false)
      return
    }
    try {
      const raw = await listProviders()
      setFatiaoAiSignedIn(isFatiaoAiSignedInFromProviders(raw))
    } catch {
      setFatiaoAiSignedIn(false)
    }
  }, [])

  useEffect(() => {
    let cancelled = false

    const probeSteam = window.api?.steamProfile
    if (typeof probeSteam !== 'function') {
      setSteamEntitled(false)
    } else {
      void probeSteam()
        .then((raw) => {
          if (!cancelled) setSteamEntitled(readSteamEntitled(raw))
        })
        .catch(() => {
          if (!cancelled) setSteamEntitled(false)
        })
    }

    void probeProviders()

    const unsubscribe = window.api?.onModelAuthEvent?.((payload) => {
      const ev = payload as { type?: string } | null | undefined
      if (ev?.type !== 'oauth_providers_changed') return
      // Signing into FatiaoAI elsewhere must vanish the prompt immediately.
      void probeProviders()
    })

    return () => {
      cancelled = true
      unsubscribe?.()
    }
  }, [probeProviders])

  const handleClaim = useCallback(() => {
    if (onClaim) {
      onClaim()
      return
    }
    openSettingsModelForOAuthLogin('fatiaoai-oauth')
  }, [onClaim])

  const handleDismiss = useCallback(() => {
    saveBannerDismissed()
    setDismissed(true)
  }, [])

  if (!shouldShowSteamBonusBanner({ steamEntitled, fatiaoAiSignedIn, dismissed, fatiaoAiBonusStatus, fatiaoAiHasEmail })) {
    return null
  }

  return (
    <div className="ft-steam-bonus-banner" data-ft-steam-bonus-banner="1" role="region" aria-live="polite">
      <div className="ft-steam-bonus-copy">
        <div className="ft-steam-bonus-title">{t(locale, 'steamBonus.banner.title')}</div>
        <div className="ft-steam-bonus-subtitle">{t(locale, 'steamBonus.banner.subtitle')}</div>
      </div>
      <div className="ft-steam-bonus-actions">
        <button
          type="button"
          className="ft-steam-bonus-claim"
          data-ft-steam-bonus-claim="1"
          onClick={handleClaim}
        >
          {t(locale, 'steamBonus.banner.claim')}
        </button>
        <button
          type="button"
          className="ft-steam-bonus-dismiss"
          data-ft-steam-bonus-dismiss="1"
          aria-label={t(locale, 'steamBonus.banner.dismiss')}
          title={t(locale, 'steamBonus.banner.dismiss')}
          onClick={handleDismiss}
        >
          ×
        </button>
      </div>
    </div>
  )
}
