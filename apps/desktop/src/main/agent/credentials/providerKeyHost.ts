/**
 * providerKeyHost — the two host services the `models` pack needs after #166.
 *
 * Before this issue the pack wrote `agent/auth.json` itself
 * (`persistApiKey` / `readAuth` / `hasStoredApiKey` in its backend.js). That made
 * the pack the second author of the credential SoR and, worse, forced it to
 * write plaintext. Now the host owns the write and the pack only asks:
 *
 *   saveProviderKey({ providerId, apiKey }) → { ok: true, value: { saved: true } }
 *   saveProviderKey({ providerId, clear:true }) → { ok: true, value: { saved:false, cleared:true } }
 *   providerKeyStatus({ providerId })       → { ok: true, value: { hasKey: boolean } }
 *
 * `clear` rides on `saveProviderKey` instead of a third service name because the
 * host's host-service allowlist lives in a parent-owned file: two entries, as
 * §2 specifies, is the whole surface the pack gets.
 *
 * Both are exported from here so the PARENT can register them next to the other
 * host services (see the wiring block at the bottom of this file). Nothing in
 * this file imports electron or the pack runtime, so it is directly testable.
 *
 * Deliberate split:
 *   - `providerKeyStatus` answers a boolean only. A pack can never read a key
 *     value back out, not even its own — the one pointer in the pack that needs
 *     the value (the limit probe) does its HTTP call through `detectModelLimits`
 *     inside the pack, which receives the key from the caller's form, not from
 *     storage. Losing stored-key probing there is accepted: leaking keys through
 *     a host read channel is not.
 *   - `saveProviderKey` re-verifies by reading back through the SAME store the
 *     runtimes use, so a "saved" answer means the next run can actually
 *     authenticate.
 *
 * SLUG-BOUND `plugin_*` (provider packs, #provider-plugin-split): a pack may
 * write/read/clear its OWN provider key (`plugin_<callerSlug>`) — that is where
 * a provider pack's user key lives now, never in its plaintext `config.json`.
 * Any other `plugin_*` id, or a call without a caller slug, is refused. Every
 * non-plugin id behaves exactly as before.
 */
/** Same Result envelope the host IPC handlers use (modelAuthIpc.ts). */
type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string }
export type Result<T> = Ok<T> | Err

export type SaveProviderKeyArgs = { providerId: string; apiKey: string }
export type ProviderKeyStatusArgs = { providerId: string }

/** Max accepted key length (matches the models pack's own form cap). */
export const MAX_PROVIDER_KEY_CHARS = 8192

const PLUGIN_PROVIDER_PREFIX = 'plugin_'
/** pip's own provider ids are `[a-z0-9_-]`, plus our `custom_<uuid>` family. */
const PROVIDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

function failure(message: string): { ok: false; message: string } {
  return { ok: false, message }
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** Refusal text shared with the OAuth services (see agent/modelAuthInteraction.ts). */
export const ERR_NOT_OWN_KEY = 'plugin providers may only write their own key'

/**
 * `plugin_<slug>` ids are only reachable for the calling pack itself.
 *
 * Returns null when the id is allowed, else the refusal message. Non-plugin ids
 * are always allowed (the caller is the IPC/host layer for `custom_*` etc.).
 */
export function pluginIdRefusal(providerId: string, callerSlug: string | undefined): string | null {
  if (!providerId.startsWith(PLUGIN_PROVIDER_PREFIX)) return null
  const slug = str(callerSlug)
  if (!slug) return ERR_NOT_OWN_KEY
  return providerId === PLUGIN_PROVIDER_PREFIX + slug ? null : ERR_NOT_OWN_KEY
}

/**
 * Persist one provider api key into the OS-encrypted credential store.
 *
 * `plugin_*` is accepted only for the caller's own provider id (see
 * pluginIdRefusal); the pack's plaintext config is no longer a key source.
 */
export async function saveProviderKey(
  args: unknown,
  callerSlug?: string,
): Promise<Result<{ saved: boolean; cleared?: true }>> {
  const a = (args && typeof args === 'object' ? args : {}) as Partial<
    Record<keyof SaveProviderKeyArgs, unknown> & { clear?: unknown }
  >
  const providerId = str(a.providerId)
  const apiKey = typeof a.apiKey === 'string' ? a.apiKey : ''
  if (!providerId) return failure('providerId required')
  if (!PROVIDER_ID_RE.test(providerId)) return failure('providerId is not a valid provider id')
  const refusal = pluginIdRefusal(providerId, callerSlug)
  if (refusal) return failure(refusal)
  // `clear: true` is the removal half of this ONE service (a third service name
  // would need another parent-owned allowlist entry). It deletes the sealed
  // credential and never reads one back.
  if (a.clear === true) {
    try {
      const { getCredentialStore, tryModelAuthDataRoot } = await import('../modelAuth')
      const root = tryModelAuthDataRoot()
      if (!root) return failure('model auth data root not set')
      await getCredentialStore(root).delete(providerId)
      return { ok: true, value: { saved: false, cleared: true } }
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  }
  if (!apiKey.trim()) return failure('apiKey required')
  if (apiKey.length > MAX_PROVIDER_KEY_CHARS) {
    return failure(`apiKey: at most ${MAX_PROVIDER_KEY_CHARS} characters`)
  }

  try {
    // Imported lazily: modelAuth pulls in the pi/plugin provider registry, and
    // loading that at module scope would make this file unusable in a
    // plain-node selfcheck (and would cycle through pluginRuntime).
    const { persistApiKey } = await import('../modelAuth')
    await persistApiKey(providerId, apiKey.trim())
    return { ok: true, value: { saved: true } }
  } catch (err) {
    return failure(err instanceof Error ? err.message : String(err))
  }
}

/** Does this provider have a usable stored key right now? Boolean only. */
export async function providerKeyStatus(
  args: unknown,
  callerSlug?: string,
): Promise<Result<{ hasKey: boolean }>> {
  const a = (args && typeof args === 'object' ? args : {}) as Partial<Record<keyof ProviderKeyStatusArgs, unknown>>
  const providerId = str(a.providerId)
  if (!providerId) return failure('providerId required')
  if (!PROVIDER_ID_RE.test(providerId)) return failure('providerId is not a valid provider id')
  const refusal = pluginIdRefusal(providerId, callerSlug)
  if (refusal) return failure(refusal)
  try {
    const { hasStoredApiKey } = await import('../modelAuth')
    return { ok: true, value: { hasKey: hasStoredApiKey(providerId) } }
  } catch (err) {
    return failure(err instanceof Error ? err.message : String(err))
  }
}

/**
 * PARENT WIRING (do not import this file from index.ts; register the two
 * services inside `provideHostServices()` in pluginRuntime.ts, right after the
 * `modelStoreChanged` block). Both take the CALLER SLUG as the second argument:
 *
 *   provideHostService('saveProviderKey', async (args, callerSlug) =>
 *     saveProviderKey(args, callerSlug))
 *   provideHostService('providerKeyStatus', async (args, callerSlug) =>
 *     providerKeyStatus(args, callerSlug))
 *
 * And in index.ts, next to `migrateAgentLayoutIfNeeded(dataRoot)`:
 *
 *   const { migrateAuthJsonToEncryptedSafe } = await import('./agent/credentials/migrate')
 *   migrateAuthJsonToEncryptedSafe(dataRoot)
 *
 * (The runtime factories already run the same migration before composing, so
 * this boot call only makes the sealed file appear before the first runtime and
 * is safe to run twice — it is a byte-level no-op the second time.)
 */
export const PROVIDER_KEY_HOST_SERVICE_NAMES = ['saveProviderKey', 'providerKeyStatus'] as const
