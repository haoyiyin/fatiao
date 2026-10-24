/**
 * legacyAuthJson — read-only, secret-safe view of the pre-#166 `agent/auth.json`.
 *
 * Why this exists at all: pi's `AuthStorage` lets a user store an **environment
 * reference** instead of a literal secret —
 *
 *   { "openai": { "type": "api_key", "key": "$OPENAI_API_KEY" } }
 *   { "aws":    { "type": "api_key", "key": "!op read op://vault/aws" } }
 *
 * pi resolves those at request time (`resolveConfigValue`), so the value on disk
 * is NOT a secret. `migrate.ts` deliberately leaves them in place (sealing the
 * literal `$OPENAI_API_KEY` string would be pointless and would change what pi
 * resolves). This module keeps that behaviour working after the switch to the
 * encrypted store.
 *
 * The hard rule, and the reason this file is a separate module with its own
 * guard: **a literal secret in auth.json is never served from here.** Only
 * `$…` / `!…` references pass `isSecretReference`. If the guard is removed, a
 * plaintext key that a half-migrated profile still has on disk becomes readable
 * through `createCredentialStore(root).read()` — the migrate gate's
 * "auth.json has no plaintext key reachable through the credential store"
 * assertion turns red exactly then (see migrate.selfcheck.mjs §6).
 *
 * Synchronous, tolerant, never throws: a corrupt/missing auth.json is "no legacy
 * entry".
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { authPath } from '../agentPaths'
import type { Credential } from '@earendil-works/pi-ai'

/**
 * True when a stored `key` string is a pi config REFERENCE rather than a
 * secret: `$NAME` / `${NAME}` templates and `!command` invocation. pi resolves
 * both at request time.
 */
export function isSecretReference(key: unknown): boolean {
  if (typeof key !== 'string' || key.length === 0) return false
  return key.startsWith('$') || key.startsWith('!')
}

/** Read auth.json; undefined for missing/corrupt/non-object. Never throws. */
export function readLegacyAuthJson(root: string): Record<string, unknown> | undefined {
  try {
    const path = authPath(root)
    if (!existsSync(path)) return undefined
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    return parsed as Record<string, unknown>
  } catch {
    return undefined
  }
}

/**
 * The legacy credential for one provider, but ONLY when it is a non-secret
 * reference (see the header). A literal key, a `key: null` stub, or anything
 * else resolves to `undefined`.
 */
export function legacyCredentialFor(root: string, providerId: string): Credential | undefined {
  const data = readLegacyAuthJson(root)
  if (!data) return undefined
  const record = data[providerId]
  if (!record || typeof record !== 'object' || Array.isArray(record)) return undefined
  const rec = record as Record<string, unknown>
  if (rec['type'] !== 'api_key') return undefined
  if (!isSecretReference(rec['key'])) return undefined
  const out: Record<string, unknown> = { type: 'api_key', key: rec['key'] }
  if (rec['env'] && typeof rec['env'] === 'object' && !Array.isArray(rec['env'])) out['env'] = rec['env']
  return out as Credential
}

/** Provider ids in auth.json that hold a non-secret reference (metadata only). */
export function legacyReferenceProviderIds(root: string): string[] {
  const data = readLegacyAuthJson(root)
  if (!data) return []
  const ids: string[] = []
  for (const [providerId, record] of Object.entries(data)) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) continue
    const rec = record as Record<string, unknown>
    if (rec['type'] !== 'api_key') continue
    if (!isSecretReference(rec['key'])) continue
    ids.push(providerId)
  }
  return ids
}

/**
 * Drop a NON-SECRET reference entry from auth.json (logout path). Refuses to
 * touch anything that is not a `$…`/`!…` reference, so this can never become the
 * code path that deletes a literal secret. Best-effort: a failure leaves the
 * file untouched and the caller still gets its enc-side delete.
 */
export function removeLegacyReference(root: string, providerId: string): void {
  const data = readLegacyAuthJson(root)
  if (!data || !(providerId in data)) return
  const record = data[providerId]
  if (!record || typeof record !== 'object' || Array.isArray(record)) return
  if (!isSecretReference((record as Record<string, unknown>)['key'])) return
  const next = { ...data }
  delete next[providerId]
  try {
    const path = authPath(root)
    const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, path)
  } catch {
    /* best-effort: the enc-side delete already happened */
  }
}
