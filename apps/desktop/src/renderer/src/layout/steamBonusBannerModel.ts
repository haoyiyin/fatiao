import { FATIAOAI_OAUTH_PROVIDER_ID, type FatiaoBonusStatus } from './quotaRingModel'

/** sessionStorage key: dismissing hides the banner for the rest of the session. */
export const STEAM_BONUS_BANNER_DISMISSED_KEY = 'fatiao.steamBonusBanner.dismissed'

/**
 * Pure visibility decision.
 *
 * Only a confirmed Steam owner who has NOT yet signed into FatiaoAI sees the
 * prompt. `null` means "not probed yet" and must stay hidden, otherwise the
 * banner flashes for every user before the async probes resolve.
 */
export function shouldShowSteamBonusBanner(input: {
  steamEntitled: boolean | null
  fatiaoAiSignedIn: boolean | null
  dismissed: boolean
  fatiaoAiBonusStatus?: FatiaoBonusStatus | null
}): boolean {
  if (input.steamEntitled !== true || input.dismissed) return false
  if (input.fatiaoAiSignedIn === false) return true
  if (input.fatiaoAiSignedIn === true) return input.fatiaoAiBonusStatus === 'claimable'
  return false
}

interface ProviderLike {
  providerId?: unknown
  id?: unknown
  signedIn?: unknown
  status?: unknown
}

function providerList(providers: unknown): ProviderLike[] {
  if (Array.isArray(providers)) return providers as ProviderLike[]
  if (providers && typeof providers === 'object') {
    const record = providers as { providers?: unknown; value?: { providers?: unknown } }
    if (Array.isArray(record.providers)) return record.providers as ProviderLike[]
    if (Array.isArray(record.value?.providers)) return record.value.providers as ProviderLike[]
  }
  return []
}

/** True when the FatiaoAI provider is present and connected in any envelope shape. */
export function isFatiaoAiSignedInFromProviders(providers: unknown): boolean {
  return providerList(providers).some((p) => {
    const id = p?.providerId ?? p?.id
    return id === FATIAOAI_OAUTH_PROVIDER_ID && (p.signedIn === true || p.status === 'connected')
  })
}

/** Safe read: Node selfchecks have no `sessionStorage`. */
export function loadBannerDismissed(): boolean {
  try {
    const storage = (globalThis as { sessionStorage?: Storage }).sessionStorage
    return storage?.getItem(STEAM_BONUS_BANNER_DISMISSED_KEY) === '1'
  } catch {
    return false
  }
}

/** Safe write: a blocked storage quota must never break the banner. */
export function saveBannerDismissed(): void {
  try {
    const storage = (globalThis as { sessionStorage?: Storage }).sessionStorage
    storage?.setItem(STEAM_BONUS_BANNER_DISMISSED_KEY, '1')
  } catch {
    /* sessionStorage can be unavailable (private mode / Node selfcheck). */
  }
}
