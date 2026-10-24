/**
 * migrate — move plaintext `agent/auth.json` secrets into `agent/credentials.enc` (#166).
 *
 * The old shape (still what pi's own `AuthStorage` reads) is
 *
 *   { "<providerId>": { "type": "api_key", "key": "sk-…", "env": { … } },
 *     "<providerId>": { "type": "oauth", "refresh": "…", "access": "…", "expires": 0 } }
 *
 * The migration is deliberately conservative, because this touches the only copy
 * of a user's credentials:
 *
 *  1. **Write + read-back-verify BEFORE touching auth.json.** Each credential is
 *     sealed into credentials.enc and immediately unsealed again; only when the
 *     round-trip returns the identical credential do we consider it moved.
 *  2. **Never delete the file.** A scrubbed entry becomes
 *     `{ type:'api_key', key:null, migrated:true }`, so pi's own reader keeps
 *     seeing a provider entry (it reports "not configured" for a null key) and a
 *     downgrade cannot silently resurrect a deleted key.
 *  3. **Preserve non-secret fields.** `env` (Cloudflare account/gateway ids,
 *     provider-scoped config) and any unknown sibling fields survive inside the
 *     sealed credential AND stay readable in auth.json.
 *  4. **Idempotent.** A second run finds no plaintext key left and writes
 *     nothing — the gate asserts byte equality of both files.
 *  5. **All-or-nothing per run.** If the encrypted write (or its verification)
 *     fails, auth.json is left BYTE-IDENTICAL and the run reports the failure;
 *     nothing is half-migrated.
 *  6. **Never throws** — a boot path calls this.
 *
 * The auth.json rewrite itself is tmp + rename, so a crash mid-write leaves the
 * old file intact.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { dirname } from 'path'
import { agentDir, authPath } from '../agentPaths'
import type { Credential } from '@earendil-works/pi-ai'
import {
  deleteCredentialSync,
  readCredentialSync,
  readCredentialsFile,
  writeCredentialSync,
  ensureCredentialsDir,
} from './encryptedStore'
import { decryptString, isPlaintextFallbackBlob } from './secretBox'

/** Marker written onto a scrubbed entry so the state is self-describing. */
export const MIGRATED_MARKER = true

export type AuthJsonRecord = Record<string, unknown>

export type MigrationResult = {
  /** Provider ids whose secret is now sealed. */
  migrated: string[]
  /** Provider ids skipped because they carry no secret (already migrated etc.). */
  skipped: string[]
  /** Provider ids whose migration failed (auth.json untouched for these). */
  failed: Array<{ providerId: string; reason: string }>
  /** True when auth.json was rewritten in this run. */
  rewroteAuthJson: boolean
  /** True when this run found nothing to do (second run is a no-op). */
  noop: boolean
  /**
   * Present when the whole run aborted before rewriting auth.json (encrypted
   * write/verify failure). auth.json was not touched in that case.
   */
  aborted?: string
}

/** Test seam: throw from here to simulate a failing encrypted write. */
let writeFailing = false
export function setMigrationWriteFailureForTest(on: boolean): void {
  writeFailing = on
}

/** Test seam: throw while rewriting auth.json (after the sealed write verified). */
let authRewriteFailing = false
export function setMigrationAuthRewriteFailureForTest(on: boolean): void {
  authRewriteFailing = on
}

/**
 * Test seam: simulate a keyring that SILENTLY mangles plaintext (write succeeds,
 * read-back differs) — the exact failure the read-back verification exists for.
 * A real instance: a Linux keyring that switches backend between the write and
 * the read, so the sealed bytes cannot be unsealed by the new key.
 */
let readBackMangling = false
export function setMigrationReadBackMangleForTest(on: boolean): void {
  readBackMangling = on
}

function readAuthJson(root: string): AuthJsonRecord | undefined {
  const path = authPath(root)
  if (!existsSync(path)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    return parsed as AuthJsonRecord
  } catch {
    // Corrupt auth.json: nothing trustworthy to migrate. Leave it alone — a
    // later login overwrites it, and deleting a corrupt file loses nothing but
    // also fixes nothing.
    return undefined
  }
}

/** Fields that must be stripped from the plaintext copy after migration. */
const SECRET_FIELDS = ['key', 'refresh', 'access'] as const

/**
 * True when this auth.json record still holds a plaintext secret. `key: null`
 * (our own scrubbed shape) and a key expressed as an ENV REFERENCE
 * (`$MY_KEY` / `!op read …`, which pi resolves at request time and which is not
 * a secret at rest) both count as "nothing to migrate".
 */
export function hasPlaintextSecret(record: unknown): boolean {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false
  const rec = record as Record<string, unknown>
  const type = rec['type']
  if (type === 'api_key') {
    const key = rec['key']
    return typeof key === 'string' && key.length > 0 && !key.startsWith('$') && !key.startsWith('!')
  }
  if (type === 'oauth') {
    return ['refresh', 'access'].some(
      (f) => typeof rec[f] === 'string' && (rec[f] as string).length > 0,
    )
  }
  return false
}

/** Keep everything except the secret fields; add the migrated marker. */
export function scrubRecord(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(record)) {
    if ((SECRET_FIELDS as readonly string[]).includes(k)) continue
    out[k] = v
  }
  out['type'] = record['type'] ?? 'api_key'
  out['key'] = null
  out['migrated'] = MIGRATED_MARKER
  return out
}

/** Rebuild the credential we seal from a raw auth.json record. */
function credentialFromRecord(record: Record<string, unknown>): Credential | undefined {
  const type = record['type']
  if (type === 'api_key') {
    const key = record['key']
    const env = record['env']
    const cred: Record<string, unknown> = { type: 'api_key' }
    if (typeof key === 'string' && key.length > 0) cred['key'] = key
    if (env && typeof env === 'object' && !Array.isArray(env)) cred['env'] = env
    return cred as Credential
  }
  if (type === 'oauth') {
    const out: Record<string, unknown> = { type: 'oauth' }
    for (const [k, v] of Object.entries(record)) {
      if (k === 'type') continue
      // `migrated` is OUR marker, never part of the credential.
      if (k === 'migrated') continue
      out[k] = v
    }
    if (typeof out['refresh'] !== 'string' || out['refresh'].length === 0) return undefined
    if (typeof out['expires'] !== 'number') out['expires'] = 0
    if (typeof out['access'] !== 'string') out['access'] = ''
    return out as Credential
  }
  return undefined
}

/** Structural equality good enough for "did the sealed copy round-trip?". */
function sameCredential(a: Credential | undefined, b: Credential | undefined): boolean {
  if (!a || !b) return false
  try {
    return JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b))
  } catch {
    return false
  }
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = sortKeys((value as Record<string, unknown>)[k])
    }
    return out
  }
  return value
}

function atomicWriteAuthJson(root: string, data: AuthJsonRecord): void {
  const path = authPath(root)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 })
    if (authRewriteFailing) throw new Error('simulated auth.json rewrite failure (test seam)')
    renameSync(tmp, path)
  } catch (err) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* best-effort tmp cleanup */
    }
    throw err
  }
}

/**
 * Migrate every plaintext secret in `agent/auth.json` into the sealed store.
 *
 * Runs at boot (before any runtime reads credentials) and is safe to call on
 * every start: after the first successful run it is a byte-level no-op.
 * Never throws.
 */
export function migrateAuthJsonToEncrypted(root: string): MigrationResult {
  const result: MigrationResult = {
    migrated: [],
    skipped: [],
    failed: [],
    rewroteAuthJson: false,
    noop: true,
  }
  if (!root) {
    result.aborted = 'no data root'
    return result
  }

  let data: AuthJsonRecord | undefined
  try {
    data = readAuthJson(root)
  } catch (err) {
    result.aborted = `auth.json unreadable: ${err instanceof Error ? err.message : String(err)}`
    return result
  }
  if (!data) return result

  const providerIds = Object.keys(data)
  const pending = providerIds.filter((id) => hasPlaintextSecret(data![id]))
  if (pending.length === 0) {
    // Nothing to do — do NOT rewrite the file (idempotency is a byte claim).
    return result
  }
  result.noop = false

  ensureCredentialsDir(root)
  const nextAuth: AuthJsonRecord = { ...data }
  const migratedNow: string[] = []

  for (const providerId of pending) {
    const record = data[providerId] as Record<string, unknown>
    const credential = credentialFromRecord(record)
    if (!credential) {
      result.failed.push({ providerId, reason: 'unrecognized credential shape' })
      continue
    }
    try {
      if (writeFailing) throw new Error('simulated encrypted write failure (test seam)')
      // 1) seal
      const sealed = writeCredentialSync(root, providerId, credential)
      // A plaintext-fallback blob is NOT encryption: it is the same secret in the
      // clear, base64-wrapped. Scrubbing auth.json on top of it would move the
      // secret without protecting it (and would tell the user it is sealed when
      // it is not), so treat it as a failed write and abort the whole run —
      // auth.json keeps the original bytes and the key stays usable.
      if (sealed.fallback) {
        // Roll the unencrypted entry back out of the store so credentials.enc
        // does not keep a plaintext copy either.
        try {
          deleteCredentialSync(root, providerId)
        } catch {
          /* best-effort: the call site below still aborts the migration */
        }
        throw new Error(
          'OS encryption unavailable (safeStorage/Keychain/DPAPI) — refusing to move the key into an unencrypted store',
        )
      }
      if (readBackMangling) {
        // Simulated keyring mangle: the write "succeeded" but what comes back is
        // not what went in. Only the read-back check below can catch this.
        writeCredentialSync(root, providerId, { ...credential, key: 'MANGLED' } as typeof credential)
      }
      // 2) verify by unsealing and comparing — a keyring that silently mangles
      //    the plaintext (or a store that dropped the entry) fails here, while
      //    auth.json still holds the original bytes.
      const readBack = readCredentialSync(root, providerId)
      if (!sameCredential(readBack, credential)) {
        throw new Error('read-back verification failed')
      }
      migratedNow.push(providerId)
    } catch (err) {
      result.failed.push({
        providerId,
        reason: err instanceof Error ? err.message : String(err),
      })
    }
  }

  // Every pending provider must be verified before we touch auth.json: a partial
  // migration would leave some secrets in the clear with no second chance.
  if (migratedNow.length !== pending.length) {
    result.aborted = 'encrypted write/verify failed — auth.json left untouched'
    return result
  }

  for (const providerId of migratedNow) {
    nextAuth[providerId] = scrubRecord(data[providerId] as Record<string, unknown>)
  }

  try {
    atomicWriteAuthJson(root, nextAuth)
    result.rewroteAuthJson = true
    result.migrated = migratedNow
  } catch (err) {
    // The sealed copy is already durable (and verified), so the secret is safe;
    // auth.json just still shows the plaintext key. Report it, retry next boot.
    result.aborted = `auth.json rewrite failed: ${err instanceof Error ? err.message : String(err)}`
    result.failed.push(
      ...migratedNow.map((providerId) => ({
        providerId,
        reason: 'sealed ok but auth.json not rewritten',
      })),
    )
  }

  result.skipped = providerIds.filter((id) => !pending.includes(id))
  return result
}

/**
 * Re-seal entries that a previous run left in the plaintext-fallback shape.
 *
 * Reachable state: an older build (before the fallback guard above) could run
 * the migration with no keyring, scrub auth.json and leave the secret in
 * credentials.enc as a base64 of the plaintext. The migration itself will never
 * look at those entries again (auth.json no longer has a plaintext key), so this
 * pass is the only thing that can upgrade them once a keyring exists.
 *
 * Never throws; returns the provider ids that were actually re-sealed.
 */
export function resealFallbackCredentials(root: string): string[] {
  const resealed: string[] = []
  if (!root) return resealed
  let items: Record<string, { type: Credential['type']; blob: string }>
  try {
    items = readCredentialsFile(root).items
  } catch {
    return resealed
  }
  for (const [providerId, entry] of Object.entries(items)) {
    if (!isPlaintextFallbackBlob(entry.blob)) continue
    try {
      const plain = decryptString(entry.blob)
      if (!plain) continue
      const credential = JSON.parse(plain) as Credential
      if (credential.type !== 'api_key' && credential.type !== 'oauth') continue
      const sealed = writeCredentialSync(root, providerId, credential)
      if (sealed.fallback) continue
      if (!sameCredential(readCredentialSync(root, providerId), credential)) continue
      resealed.push(providerId)
    } catch {
      /* leave the entry as it is: an unusable one must not break boot */
    }
  }
  return resealed
}

/**
 * Host boot call: migrate + report. Wrapped so a throw can never abort startup
 * (the underlying function already promises not to throw; this is belt+braces).
 */
export function migrateAuthJsonToEncryptedSafe(root: string): MigrationResult {
  try {
    const res = migrateAuthJsonToEncrypted(root)
    // Upgrade anything an older build left behind as plaintext-in-.enc. Runs even
    // when auth.json has nothing left to migrate — that is exactly the state such
    // a build produced. No keyring → no-op (every write reports fallback).
    const resealed = resealFallbackCredentials(root)
    if (resealed.length > 0) {
      console.log(`[credentials] re-sealed ${resealed.length} plaintext credential(s) left by an older build`)
    }
    if (res.migrated.length > 0) {
      console.log(`[credentials] migrated ${res.migrated.length} plaintext credential(s) into credentials.enc`)
    }
    if (res.aborted) {
      // Distinguish "this machine has no OS keyring" (nothing is broken, the key
      // simply stays where it was until a keyring is available) from a genuine
      // write/verify failure, so the log tells the user which one it is.
      const why = res.failed.some((f) => f.reason.includes('OS encryption unavailable'))
        ? 'OS keyring unavailable — key left in auth.json, will retry when a keyring is available'
        : res.aborted
      console.warn(`[credentials] migration incomplete: ${why}`)
    }
    return res
  } catch (err) {
    console.warn('[credentials] migration crashed (ignored):', err instanceof Error ? err.message : String(err))
    return {
      migrated: [],
      skipped: [],
      failed: [],
      rewroteAuthJson: false,
      noop: true,
      aborted: err instanceof Error ? err.message : String(err),
    }
  }
}

/** True when the sealed store already holds an entry (used to skip a re-read). */
export function hasEncryptedEntry(root: string, providerId: string): boolean {
  try {
    return providerId in readCredentialsFile(root).items
  } catch {
    return false
  }
}

/** re-export for the host wiring / diagnostics */
export { agentDir }
