/**
 * OAuth quota service — per-provider snapshot cache with coalescing and polling.
 *
 * House conventions:
 *  - In-flight coalescing via Promise map so concurrent refreshProvider(id) triggers one readQuota.
 *  - 30s manual refresh cooldown; force:true bypasses it.
 *  - Transient errors keep previous windows (stale:true), never log out.
 *  - Visibility-scoped background polling via setPollingActive().
 */
import type { QuotaSnapshot, OAuthStoredCredential, OAuthSubscriptionAdapter } from './types'
import { getOAuthAdapter, listOAuthAdapters } from './registry'
import { sanitizeOAuthError } from './providers/shared'
import type { Credential } from '@earendil-works/pi-ai'

export type OAuthQuotaServiceOptions = {
  dataRoot: string
  getCredential: (providerId: string) => Promise<Credential | undefined>
  /**
   * Refresh an expired OAuth credential before/after a quota read.
   * Wired by oauth/index.ts to the single-flight `refreshInFlight` helper so
   * adapter.refresh() is never wrapped in CredentialStore.modify().
   */
  refreshCredential?: (providerId: string, cred: OAuthStoredCredential) => Promise<OAuthStoredCredential>
  onSnapshotUpdated: (snapshot: QuotaSnapshot) => void
  onPassiveQuota?: (snapshot: QuotaSnapshot) => void
}

export type OAuthQuotaService = {
  refreshProvider: (providerId: string, opts?: { force?: boolean; background?: boolean }) => Promise<void>
  recordPassiveSnapshot: (snapshot: QuotaSnapshot) => Promise<void>
  clearProvider: (providerId: string) => void
  setPollingActive: (active: boolean) => void
  dispose: () => void
  snapshots: Map<string, QuotaSnapshot>
}

export function createOAuthQuotaService(opts: OAuthQuotaServiceOptions): OAuthQuotaService {
  const snapshots = new Map<string, QuotaSnapshot>()
  const inFlight = new Map<string, Promise<QuotaSnapshot | undefined>>()
  const cooldown = new Map<string, number>()
  /**
   * Per-provider epoch. Bumped by clearProvider() (logout) and dispose() so an
   * in-flight doReadQuota that resolves AFTER logout cannot write a snapshot
   * back into the cache and resurrect a signed-out provider.
   */
  const generation = new Map<string, number>()
  /**
   * Module-local dispose epoch. dispose() clears the generation map, so
   * generationOf() falls back to 0 for every provider afterwards — a read that
   * captured `startedAt = 0` would then look current again. The epoch makes a
   * dispose that happened mid-read observable regardless of generation values.
   */
  let disposeEpoch = 0
  let pollInterval: ReturnType<typeof setInterval> | null = null
  let pollingActive = false

  function generationOf(providerId: string): number {
    return generation.get(providerId) ?? 0
  }
  function bumpGeneration(providerId: string): void {
    generation.set(providerId, generationOf(providerId) + 1)
  }

  async function isCurrentAndConnected(
    providerId: string,
    startedAt: number,
    startedDispose: number,
  ): Promise<boolean> {
    if (disposeEpoch !== startedDispose || generationOf(providerId) !== startedAt) return false
    try {
      const cred = await opts.getCredential(providerId)
      if (disposeEpoch !== startedDispose || generationOf(providerId) !== startedAt) return false
      return Boolean(cred && cred.type === 'oauth')
    } catch {
      return false
    }
  }

  async function doReadQuota(providerId: string, background?: boolean): Promise<QuotaSnapshot> {
    const adapter = getOAuthAdapter(providerId)
    if (!adapter || !adapter.readQuota) {
      return {
        providerId,
        status: 'unavailable',
        windows: [],
        source: 'unavailable',
        readAt: new Date().toISOString(),
        usageUrl: adapter?.usageUrl,
      }
    }
    const cred = await opts.getCredential(providerId)
    if (!cred || cred.type !== 'oauth') {
      return {
        providerId,
        status: 'unavailable',
        windows: [],
        source: 'unavailable',
        readAt: new Date().toISOString(),
        usageUrl: adapter.usageUrl,
      }
    }
    let oauthCred = cred as unknown as OAuthStoredCredential
    const expiredSnapshot = (): QuotaSnapshot => ({
      providerId,
      status: 'expired',
      windows: [],
      source: 'unavailable',
      readAt: new Date().toISOString(),
      usageUrl: adapter.usageUrl,
      error: 'Credential expired',
    })
    /** True once a refresh succeeded in this read (so we never refresh twice). */
    let didRefresh = false
    const refreshNow = async (): Promise<void> => {
      oauthCred = await opts.refreshCredential!(providerId, oauthCred)
      didRefresh = true
    }
    const readWith = (c: OAuthStoredCredential): Promise<QuotaSnapshot> =>
      adapter.readQuota!({ dataRoot: opts.dataRoot, background }, c)

    // Proactive refresh: an expired token makes readQuota answer 401 and the
    // provider would render as `expired` instead of showing fresh quota.
    const needsRefresh =
      adapter.needsRefresh?.(oauthCred, Date.now()) ??
      (oauthCred.expires ? oauthCred.expires - Date.now() <= 60_000 : false)
    if (needsRefresh && adapter.refresh && opts.refreshCredential) {
      try {
        await refreshNow()
      } catch (err) {
        if ((err as { code?: unknown })?.code === 'E_OAUTH_EXPIRED') {
          return expiredSnapshot()
        }
        // transient refresh failure: keep the current credential so readQuota
        // can still try (and a 401 below may force one more refresh).
      }
    }

    let result: QuotaSnapshot | undefined
    let failure: unknown
    try {
      result = await readWith(oauthCred)
    } catch (err) {
      if ((err as { code?: unknown })?.code !== 'E_OAUTH_EXPIRED') {
        failure = err
      } else {
        // 401 from readQuota: force-refresh once and retry, unless we already
        // refreshed earlier in this read.
        let retried = false
        if (!didRefresh && adapter.refresh && opts.refreshCredential) {
          try {
            await refreshNow()
            retried = true
          } catch (refreshErr) {
            if ((refreshErr as { code?: unknown })?.code === 'E_OAUTH_EXPIRED') {
              return expiredSnapshot()
            }
            // transient refresh failure: the credential is still expired
          }
        }
        if (!retried) return expiredSnapshot()
        try {
          result = await readWith(oauthCred)
        } catch (retryErr) {
          if ((retryErr as { code?: unknown })?.code === 'E_OAUTH_EXPIRED') {
            return expiredSnapshot()
          }
          failure = retryErr
        }
      }
    }
    if (result !== undefined) return result

    const prev = snapshots.get(providerId)
    if (prev?.windows.length) {
      return {
        ...prev,
        status: 'error',
        stale: true,
        error: sanitizeOAuthError(String(failure)),
        readAt: new Date().toISOString(),
      }
    }
    throw failure
  }

  async function refreshProviderInternal(providerId: string, runOpts?: { force?: boolean; background?: boolean }): Promise<void> {
    // Guard the in-flight slot before any await so concurrent callers coalesce
    // even while getCredential() is pending.
    const existing = inFlight.get(providerId)
    if (existing) {
      try {
        await existing
      } catch {
        // ignore
      }
      return
    }
    const now = Date.now()
    const prevCooldown = cooldown.get(providerId) ?? 0
    if (!runOpts?.force && now - prevCooldown < 30_000) return
    cooldown.set(providerId, now)

    const startedAt = generationOf(providerId)
    const startedDispose = disposeEpoch
    const p = (async (): Promise<QuotaSnapshot | undefined> => {
      const cred = await opts.getCredential(providerId)
      if (disposeEpoch !== startedDispose || generationOf(providerId) !== startedAt) return undefined
      if (!cred || cred.type !== 'oauth') {
        snapshots.delete(providerId)
        return undefined
      }
      try {
        let snap = await doReadQuota(providerId, runOpts?.background)
        if (snap.status === 'error' && snap.stale === true && snap.windows.length === 0) {
          const prev = snapshots.get(providerId)
          if (prev?.windows.length) {
            snap = {
              ...prev,
              status: 'error',
              stale: true,
              error: snap.error ?? prev.error,
              actionUrl: snap.actionUrl ?? prev.actionUrl,
              readAt: snap.readAt ?? new Date().toISOString(),
            }
          }
        }
        if (!(await isCurrentAndConnected(providerId, startedAt, startedDispose))) return snap
        snapshots.set(providerId, snap)
        opts.onSnapshotUpdated(snap)
        return snap
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code
        if (!(await isCurrentAndConnected(providerId, startedAt, startedDispose))) {
          if (code === 'E_OAUTH_EXPIRED') {
            return {
              providerId,
              status: 'expired',
              windows: [],
              source: 'unavailable',
              readAt: new Date().toISOString(),
              usageUrl: getOAuthAdapter(providerId)?.usageUrl,
              error: 'Credential expired',
            }
          }
          throw err
        }
        const prev = snapshots.get(providerId)
        if (code === 'E_OAUTH_EXPIRED') {
          const expiredSnap: QuotaSnapshot = {
            providerId,
            status: 'expired',
            windows: prev?.windows ?? [],
            source: prev?.source ?? 'unavailable',
            readAt: new Date().toISOString(),
            usageUrl: getOAuthAdapter(providerId)?.usageUrl,
            error: 'Credential expired',
          }
          snapshots.set(providerId, expiredSnap)
          opts.onSnapshotUpdated(expiredSnap)
          return expiredSnap
        }
        if (prev?.windows.length) {
          const staleSnap: QuotaSnapshot = {
            ...prev,
            status: 'error',
            stale: true,
            error: sanitizeOAuthError(String(err)),
            readAt: new Date().toISOString(),
          }
          snapshots.set(providerId, staleSnap)
          opts.onSnapshotUpdated(staleSnap)
          return staleSnap
        }
        // Initial read failure (no previous windows to preserve): record and
        // emit a sanitized error snapshot before rethrowing, so background
        // polling (which swallows rejections) still reaches the renderer.
        const errorSnap: QuotaSnapshot = {
          providerId,
          status: 'error',
          windows: [],
          source: 'unavailable',
          readAt: new Date().toISOString(),
          usageUrl: getOAuthAdapter(providerId)?.usageUrl,
          error: sanitizeOAuthError(err instanceof Error ? err.message : String(err)),
        }
        snapshots.set(providerId, errorSnap)
        opts.onSnapshotUpdated(errorSnap)
        throw err
      }
    })()
    const currentPromise = p
    inFlight.set(providerId, currentPromise)
    try {
      await p
    } finally {
      if (inFlight.get(providerId) === currentPromise) inFlight.delete(providerId)
    }
  }

  return {
    refreshProvider: refreshProviderInternal,

    recordPassiveSnapshot: async (snapshot: QuotaSnapshot) => {
      const providerId = snapshot.providerId
      const startedAt = generationOf(providerId)
      const startedDispose = disposeEpoch
      let cred: Credential | undefined
      try {
        cred = await opts.getCredential(providerId)
      } catch {
        return
      }
      if (!cred || cred.type !== 'oauth') return
      if (disposeEpoch !== startedDispose || generationOf(providerId) !== startedAt) return
      const prev = snapshots.get(providerId)
      // A passive 2xx often carries no quota data. Never let an empty passive
      // snapshot clobber an active read that already produced real windows.
      if (
        prev &&
        prev.windows.length > 0 &&
        snapshot.windows.length === 0 &&
        ((snapshot.status as string) === 'ok' || (snapshot.status as string) === 'unknown')
      ) {
        return
      }
      const merged: QuotaSnapshot = {
        ...snapshot,
        ...(snapshot.plan === undefined && prev?.plan ? { plan: prev.plan } : {}),
        ...(snapshot.accountLabel === undefined && prev?.accountLabel
          ? { accountLabel: prev.accountLabel }
          : {}),
        ...(snapshot.usageUrl === undefined && prev?.usageUrl ? { usageUrl: prev.usageUrl } : {}),
      }
      snapshots.set(providerId, merged)
      opts.onSnapshotUpdated(merged)
    },

    clearProvider: (providerId: string) => {
      bumpGeneration(providerId)
      snapshots.delete(providerId)
      cooldown.delete(providerId)
      inFlight.delete(providerId)
    },

    setPollingActive: (active: boolean) => {
      if (active && !pollingActive) {
        pollingActive = true
        for (const adapter of listOAuthAdapters()) {
          const cred = adapter.readQuota ? opts.getCredential(adapter.id).then((c) => c && c.type === 'oauth' ? c : undefined) : Promise.resolve(undefined)
          cred.then((cred) => {
            if (cred && !snapshots.has(adapter.id)) {
              void refreshProviderInternal(adapter.id, { force: true }).catch(() => {})
            }
          }).catch(() => {})
        }
        pollInterval = setInterval(() => {
          if (!pollingActive) {
            clearInterval(pollInterval!)
            pollInterval = null
            return
          }
          for (const adapter of listOAuthAdapters()) {
            // Retry every signed-in provider with a real readQuota, including
            // ones whose first read errored (they hold an error snapshot, so
            // has() alone would stop them from ever recovering). The credential
            // gate matters: doReadQuota() returns a fake `expired` snapshot when
            // there is no credential, so polling every adapter blindly would
            // pollute signed-out providers with bogus expired state.
            if (adapter.readQuota) {
              void opts.getCredential(adapter.id).then((cred) => {
                if (cred && cred.type === 'oauth') {
                  void refreshProviderInternal(adapter.id, { force: true, background: true }).catch(() => {})
                }
              }).catch(() => {})
            }
          }
        }, 60_000).unref()
      } else if (!active && pollingActive) {
        pollingActive = false
        if (pollInterval) {
          clearInterval(pollInterval)
          pollInterval = null
        }
      }
    },

    dispose: () => {
      disposeEpoch += 1
      pollingActive = false
      if (pollInterval) {
        clearInterval(pollInterval)
        pollInterval = null
      }
      snapshots.clear()
      inFlight.clear()
      cooldown.clear()
      for (const id of [...generation.keys()]) bumpGeneration(id)
      generation.clear()
    },

    snapshots,
  }
}
