/**
 * credentialStore — pi's `CredentialStore` backed by `agent/credentials.enc` (#166).
 *
 * pi (`Models`) calls this store for every auth resolution and every write:
 *   read(providerId)                  → stored credential (possibly expired)
 *   list()                            → non-secret metadata only
 *   modify(providerId, fn)            → THE only write path (login, OAuth rotate)
 *   delete(providerId)                → logout
 * (semantics: `node_modules/@earendil-works/pi-ai/dist/auth/types.d.ts`)
 *
 * Two rules from that contract matter more than the rest:
 *
 * 1. **Serialized read-modify-write per provider.** `Models.getAuth()` refreshes
 *    OAuth tokens inside `modify`, so two concurrent requests must not both see
 *    the old token and rotate it twice. We use the exact `enqueue` shape as pi's
 *    `InMemoryCredentialStore` (promise chain per providerId; a rejected task
 *    does not break the chain). Different providers never block each other, so a
 *    slow provider-A write cannot delay provider-B (and no update is lost).
 *
 * 2. **`modify` is the only write path.** `read`/`list` never write, so listing
 *    credentials can never rewrite (or resurrect) the file.
 *
 * Also holds the in-memory runtime-key overlay so a provider's transient key
 * restored by `setRuntimeApiKey` (sandbox hand-off, plugin static keys) wins over
 * disk without ever being persisted.
 *
 * Storage is injected (`CredentialPersistence`) so the selfcheck drives the SAME
 * store logic against a temp root, and so the negative-control mutation can swap
 * in a plaintext `auth.json` reader without editing production code.
 */
import type { Credential, CredentialInfo, CredentialStore } from '@earendil-works/pi-ai'
import {
  deleteCredentialSync,
  listStoredEntries,
  readCredentialSync,
  writeCredentialSync,
} from './encryptedStore'
import { legacyCredentialFor, legacyReferenceProviderIds, removeLegacyReference } from './legacyAuthJson'

/** Durable layer; every method is synchronous (see encryptedStore.ts). */
export type CredentialPersistence = {
  read: (providerId: string) => Credential | undefined
  list: () => Array<{ providerId: string; type: Credential['type'] }>
  write: (providerId: string, credential: Credential) => void
  remove: (providerId: string) => void
}

/** Production persistence: the OS-encrypted file, with the non-secret
 *  auth.json reference fallback layered underneath (see legacyAuthJson.ts). */
export function encryptedPersistence(root: string): CredentialPersistence {
  return {
    read: (providerId) => readCredentialSync(root, providerId) ?? legacyCredentialFor(root, providerId),
    list: () => {
      const entries = listStoredEntries(root)
      const seen = new Set(entries.map((e) => e.providerId))
      for (const providerId of legacyReferenceProviderIds(root)) {
        if (seen.has(providerId)) continue
        entries.push({ providerId, type: 'api_key' })
      }
      return entries
    },
    write: (providerId, credential) => {
      writeCredentialSync(root, providerId, credential)
    },
    remove: (providerId) => {
      deleteCredentialSync(root, providerId)
      // A non-secret `$…`/`!…` reference lives in auth.json (pi resolves it), so
      // logout must drop it there too; refusals are handled inside.
      removeLegacyReference(root, providerId)
    },
  }
}

export type FatiaoCredentialStore = CredentialStore & {
  /** In-memory key that shadows disk for this process only (never persisted). */
  setRuntimeApiKey: (providerId: string, apiKey: string) => void
  removeRuntimeApiKey: (providerId: string) => void
  hasRuntimeApiKey: (providerId: string) => boolean
  /** Effective api key: runtime overlay first, then the durable credential. */
  resolveApiKey: (providerId: string) => string | undefined
  /** Sealed file path this store persists to (diagnostics only). */
  persistence: CredentialPersistence
}

export function createCredentialStoreWith(persist: CredentialPersistence): FatiaoCredentialStore {
  const overrides = new Map<string, string>()
  const chains = new Map<string, Promise<unknown>>()

  /** Serialize tasks per provider id (identical to pi's InMemoryCredentialStore). */
  function enqueue<T>(providerId: string, task: () => Promise<T>): Promise<T> {
    const previous = chains.get(providerId) ?? Promise.resolve()
    const next = (async () => {
      await previous.catch(() => {})
      return task()
    })()
    // Keep the chain alive after a rejection so one failed write cannot wedge
    // every later write for that provider.
    chains.set(
      providerId,
      next.catch(() => {}),
    )
    return next
  }

  function effectiveRead(providerId: string): Credential | undefined {
    const override = overrides.get(providerId)
    if (override) return { type: 'api_key', key: override }
    return persist.read(providerId)
  }

  return {
    persistence: persist,

    async read(providerId: string): Promise<Credential | undefined> {
      return effectiveRead(providerId)
    },

    async list(): Promise<readonly CredentialInfo[]> {
      const entries = new Map<string, Credential['type']>(
        persist.list().map((entry) => [entry.providerId, entry.type]),
      )
      for (const providerId of overrides.keys()) entries.set(providerId, 'api_key')
      // Stable order keeps the Settings rows from jumping between refreshes.
      return [...entries].map(([providerId, type]) => ({ providerId, type }))
    },

    modify(
      providerId: string,
      fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    ): Promise<Credential | undefined> {
      return enqueue(providerId, async () => {
        const current = effectiveRead(providerId)
        const next = await fn(current)
        // `undefined` means "leave the entry unchanged" — pi's contract; note
        // this must NOT clear a runtime override either.
        if (next === undefined) return current
        persist.write(providerId, next)
        // A successful durable write supersedes a stale in-memory override.
        overrides.delete(providerId)
        return next
      })
    },

    delete(providerId: string): Promise<void> {
      return enqueue(providerId, async () => {
        overrides.delete(providerId)
        persist.remove(providerId)
      })
    },

    setRuntimeApiKey(providerId: string, apiKey: string): void {
      if (!providerId) return
      if (typeof apiKey !== 'string' || apiKey.length === 0) return
      overrides.set(providerId, apiKey)
    },

    removeRuntimeApiKey(providerId: string): void {
      overrides.delete(providerId)
    },

    hasRuntimeApiKey(providerId: string): boolean {
      return overrides.has(providerId)
    },

    resolveApiKey(providerId: string): string | undefined {
      const override = overrides.get(providerId)
      if (override) return override
      const cred = persist.read(providerId)
      if (cred && cred.type === 'api_key' && typeof cred.key === 'string' && cred.key.length > 0) {
        return cred.key
      }
      return undefined
    },
  }
}

/** The store every host seat uses: OS-encrypted file under `<root>/agent`. */
export function createCredentialStore(root: string): FatiaoCredentialStore {
  return createCredentialStoreWith(encryptedPersistence(root))
}
