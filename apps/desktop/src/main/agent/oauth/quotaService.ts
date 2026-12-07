/**
 * OAuth quota service — per-provider snapshot cache with coalescing and polling.
 *
 * House conventions:
 *  - In-flight coalescing via Promise map so concurrent refreshProvider(id) triggers one readQuota.
 *  - 30s manual refresh cooldown; force:true bypasses it.
 *  - Transient errors keep previous windows (stale:true), never log out.
 *  - Visibility-scoped background polling via setPollingActive().
 */
import type { QuotaSnapshot, OAuthSubscriptionAdapter } from './types'
import { getOAuthAdapter, listOAuthAdapters } from './registry'
import type { Credential } from '@earendil-works/pi-ai'

export type OAuthQuotaServiceOptions = {
  dataRoot: string
  getCredential: (providerId: string) => Promise<Credential | undefined>
  onSnapshotUpdated: (snapshot: QuotaSnapshot) => void
  onPassiveQuota?: (snapshot: QuotaSnapshot) => void
}

export type OAuthQuotaService = {
  refreshProvider: (providerId: string, opts?: { force?: boolean }) => Promise<void>
  recordPassiveSnapshot: (snapshot: QuotaSnapshot) => void
  clearProvider: (providerId: string) => void
  setPollingActive: (active: boolean) => void
  dispose: () => void
  snapshots: Map<string, QuotaSnapshot>
}

export function createOAuthQuotaService(opts: OAuthQuotaServiceOptions): OAuthQuotaService {
  const snapshots = new Map<string, QuotaSnapshot>()
  const inFlight = new Map<string, Promise<QuotaSnapshot>>()
  const cooldown = new Map<string, number>()
  let pollInterval: ReturnType<typeof setInterval> | null = null
  let pollingActive = false

  async function doReadQuota(providerId: string): Promise<QuotaSnapshot> {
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
        status: 'expired',
        windows: [],
        source: 'unavailable',
        readAt: new Date().toISOString(),
        error: 'Credential expired',
      }
    }
    try {
      return await adapter.readQuota({ dataRoot: opts.dataRoot }, cred)
    } catch (err) {
      if ((err as { code?: unknown })?.code === 'E_OAUTH_EXPIRED') {
        return {
          providerId,
          status: 'expired',
          windows: [],
          source: 'unavailable',
          readAt: new Date().toISOString(),
          error: 'Credential expired',
        }
      }
      const prev = snapshots.get(providerId)
      if (prev?.windows.length) {
        return {
          ...prev,
          status: 'error',
          stale: true,
          error: String(err),
          readAt: new Date().toISOString(),
        }
      }
      throw err
    }
  }

  async function refreshProviderInternal(providerId: string, runOpts?: { force?: boolean }): Promise<void> {
    const now = Date.now()
    const prevCooldown = cooldown.get(providerId) ?? 0
    if (!runOpts?.force && now - prevCooldown < 30_000) return
    cooldown.set(providerId, now)

    const cred = await opts.getCredential(providerId)
    if (!cred || cred.type !== 'oauth') {
      snapshots.delete(providerId)
      return
    }

    const existing = inFlight.get(providerId)
    if (existing) {
      try {
        await existing
      } catch {
        // ignore
      }
      return
    }
    const p = (async () => {
      try {
        const snap = await doReadQuota(providerId)
        snapshots.set(providerId, snap)
        opts.onSnapshotUpdated(snap)
        return snap
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code
        const prev = snapshots.get(providerId)
        if (code === 'E_OAUTH_EXPIRED') {
          const expiredSnap: QuotaSnapshot = {
            providerId,
            status: 'expired',
            windows: prev?.windows ?? [],
            source: prev?.source ?? 'unavailable',
            readAt: new Date().toISOString(),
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
            error: String(err),
            readAt: new Date().toISOString(),
          }
          snapshots.set(providerId, staleSnap)
          opts.onSnapshotUpdated(staleSnap)
          return staleSnap
        }
        throw err
      }
    })()
    inFlight.set(providerId, p)
    try {
      await p
    } finally {
      inFlight.delete(providerId)
    }
  }

  return {
    refreshProvider: refreshProviderInternal,

    recordPassiveSnapshot: (snapshot: QuotaSnapshot) => {
      snapshots.set(snapshot.providerId, snapshot)
      opts.onSnapshotUpdated(snapshot)
    },

    clearProvider: (providerId: string) => {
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
          })
        }
        pollInterval = setInterval(() => {
          if (!pollingActive) {
            clearInterval(pollInterval!)
            pollInterval = null
            return
          }
          for (const adapter of listOAuthAdapters()) {
            if (adapter.readQuota && snapshots.has(adapter.id)) {
              void refreshProviderInternal(adapter.id, { force: true }).catch(() => {})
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
      pollingActive = false
      if (pollInterval) {
        clearInterval(pollInterval)
        pollInterval = null
      }
      snapshots.clear()
      inFlight.clear()
      cooldown.clear()
    },

    snapshots,
  }
}
