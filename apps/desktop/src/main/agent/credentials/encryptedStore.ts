/**
 * encryptedStore — the on-disk shape of #166: `<dataRoot>/agent/credentials.enc`.
 *
 * File shape (versioned so a future change can migrate instead of guessing):
 *
 *   { "v": 1,
 *     "items": { "<providerId>": { "type": "api_key" | "oauth", "blob": "v1:<base64>" } } }
 *
 * One entry per provider (`Credential` is one-per-provider by pi's contract),
 * and the WHOLE credential is sealed into `blob` — `key` (api_key) and
 * `refresh`/`access` (oauth) are all secret, so sealing the serialized
 * credential is both simpler and strictly safer than field-picking.
 *
 * Hard properties (each one is exercised by a selfcheck):
 *   - file mode 0600 wherever the OS honours it;
 *   - writes are tmp + rename (a reader never sees a half-written file);
 *   - a corrupt / unparsable file reads as EMPTY, never throws (boot survives);
 *   - an undecryptable blob reads as "no credential" (see secretBox), never
 *     throws — a key sealed on another machine must not break startup.
 *
 * Everything here is synchronous: pi's `CredentialStore` is async, but
 * `hasStoredApiKey()` on the host side is a sync API used inside the login
 * flow, so the primitives must be sync and the async store is a thin wrapper.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'fs'
import { randomBytes } from 'crypto'
import { dirname } from 'path'
import { agentDir, credentialsPath } from '../agentPaths'
import { decryptString, encryptString, isPlaintextFallbackBlob } from './secretBox'
import type { Credential } from '@earendil-works/pi-ai'

export const CREDENTIALS_FILE_VERSION = 1

export type StoredEntry = { type: Credential['type']; blob: string }
export type CredentialsFile = { v: number; items: Record<string, StoredEntry> }

/** Test seam: throw here to simulate a failed atomic write (migrate gate). */
let writeHook: (() => void) | null = null
export function setEncryptedStoreWriteHookForTest(fn: (() => void) | null): void {
  writeHook = fn
}

/** Test seam: throw here to simulate a transient read/lock failure. */
let readHook: (() => void) | null = null
export function setEncryptedStoreReadHookForTest(fn: (() => void) | null): void {
  readHook = fn
}

/** Per-file read cache, invalidated by stat (mtime + size + inode). */
type FileCacheEntry = { stamp: string; file: CredentialsFile }
const fileCache = new Map<string, FileCacheEntry>()

/** Per-file decrypted-credential cache, keyed by (path, blob). Stores Credential objects with deep-ish clones. */
type PlainMap = Map<string, Credential>
const plainCache = new Map<string, PlainMap>()

function stampOf(path: string): string {
  try {
    const st = statSync(path)
    return `${st.mtimeMs}:${st.size}:${st.ino}`
  } catch {
    return 'missing'
  }
}

/** Drop the in-process cache (tests that rewrite the file by hand). */
export function invalidateEncryptedStoreCache(): void {
  fileCache.clear()
  plainCache.clear()
}

function emptyFile(): CredentialsFile {
  return { v: CREDENTIALS_FILE_VERSION, items: {} }
}

function normalizeItems(raw: unknown): Record<string, StoredEntry> {
  const items: Record<string, StoredEntry> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return items
  for (const [providerId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!providerId || !value || typeof value !== 'object') continue
    const rec = value as { type?: unknown; blob?: unknown }
    if (rec.type !== 'api_key' && rec.type !== 'oauth') continue
    if (typeof rec.blob !== 'string' || rec.blob.length === 0) continue
    items[providerId] = { type: rec.type, blob: rec.blob }
  }
  return items
}

const TRANSIENT_LOCK_CODES = new Set(['EBUSY', 'EPERM', 'EACCES'])

function sleepSyncMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function isTransientLockError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' && TRANSIENT_LOCK_CODES.has(code)
}

/** Read with bounded retry on transient Windows lock errors. ENOENT → null. */
function readFileWithLockRetry(path: string): string | null {
  let lastErr: unknown
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      if (readHook) readHook()
      return readFileSync(path, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null
      lastErr = err
      if (!isTransientLockError(err)) throw err
      if (attempt < 4) sleepSyncMs(Math.min(15 * 2 ** attempt, 120))
    }
  }
  throw lastErr
}

function renameWithLockRetry(tmp: string, path: string): void {
  let lastErr: unknown
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      renameSync(tmp, path)
      return
    } catch (err) {
      lastErr = err
      if (!isTransientLockError(err)) throw err
      if (attempt < 4) sleepSyncMs(Math.min(15 * 2 ** attempt, 120))
    }
  }
  throw lastErr
}

/**
 * Whole file, tolerant: missing / bad JSON / bad shape → empty items.
 * Persistent non-ENOENT read/lock errors when `strictRead` is set throw instead
 * (write path must not treat a locked store as empty and wipe other keys).
 * Corrupt JSON still reads as empty even with `strictRead` so a half-written
 * file can be recovered by a subsequent write.
 */
export function readCredentialsFile(root: string, opts?: { strictRead?: boolean }): CredentialsFile {
  const path = credentialsPath(root)
  const stamp = stampOf(path)
  const hit = fileCache.get(path)
  if (hit && hit.stamp === stamp) return hit.file
  if (stamp === 'missing') {
    const file = emptyFile()
    fileCache.set(path, { stamp, file })
    return file
  }
  let raw: string | null
  try {
    raw = readFileWithLockRetry(path)
  } catch (err) {
    // Never poison fileCache with an empty file stamped as the real file: a
    // later strict write would then overwrite credentials.enc and wipe every
    // other provider. Drop any stale cache entry and let callers tolerate or
    // propagate the error.
    fileCache.delete(path)
    if (opts?.strictRead) throw err
    // Read path (boot) stays tolerant: a locked/corrupt file reads as empty
    // rather than crashing startup. The WRITE path passes strictRead.
    return emptyFile()
  }
  if (raw === null) {
    // Genuine ENOENT (file vanished between stat and read): do not cache under
    // the stale non-missing stamp.
    fileCache.delete(path)
    return emptyFile()
  }
  let file: CredentialsFile
  try {
    const parsed = JSON.parse(raw) as unknown
    const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
    file = { v: CREDENTIALS_FILE_VERSION, items: normalizeItems(obj['items']) }
  } catch {
    fileCache.delete(path)
    // Corrupt file: treat as empty (even on strictRead) so recovery writes can
    // replace a half-written file. Never cache the failed parse under the
    // file's stamp; the next read/write re-reads the real bytes.
    return emptyFile()
  }
  fileCache.set(path, { stamp, file })
  return file
}

function writeCredentialsFile(root: string, file: CredentialsFile): void {
  const path = credentialsPath(root)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const body = JSON.stringify({ v: CREDENTIALS_FILE_VERSION, items: file.items }, null, 2)
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}`
  try {
    writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 })
    if (writeHook) writeHook()
    renameWithLockRetry(tmp, path)
    try {
      chmodSync(path, 0o600)
    } catch {
      /* win32 has no POSIX mode — the ACL inherits from the parent dir */
    }
  } catch (err) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* tmp cleanup is best-effort */
    }
    throw err
  } finally {
    fileCache.delete(path)
    plainCache.delete(path)
  }
}

/** Raw (still sealed) entry for one provider. */
export function readStoredEntry(root: string, providerId: string): StoredEntry | undefined {
  if (!providerId) return undefined
  return readCredentialsFile(root).items[providerId]
}

export function listStoredEntries(root: string): Array<{ providerId: string; type: Credential['type'] }> {
  return Object.entries(readCredentialsFile(root).items).map(([providerId, entry]) => ({
    providerId,
    type: entry.type,
  }))
}

/**
 * Unseal one credential. `undefined` when the entry is missing, the blob is
 * corrupt, or the OS cannot open it on this machine (secretBox returns
 * undefined for all three) — callers treat that as "not configured".
 */
export function readCredentialSync(root: string, providerId: string): Credential | undefined {
  const entry = readStoredEntry(root, providerId)
  if (!entry) return undefined
  const path = credentialsPath(root)
  const plainMap = plainCache.get(path)
  if (plainMap?.has(entry.blob)) {
    // Return a fresh clone so callers can't mutate cached data.
    const cached = plainMap.get(entry.blob)!
    return {
      ...cached,
      ...(cached.env ? { env: { ...cached.env } } : {}),
    }
  }
  const json = decryptString(entry.blob)
  if (json === undefined) {
    if (!isPlaintextFallbackBlob(entry.blob)) {
      // One line, no secret: tells the user why Settings suddenly shows
      // "not configured" (new machine / DPAPI user change / reset keyring).
      console.warn(
        `[credentials] E_CRED_UNDECRYPTABLE: stored credential for '${providerId}' cannot be opened on this machine`,
      )
    }
    return undefined
  }
  try {
    const parsed = JSON.parse(json) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const cred = parsed as { type?: unknown; env?: unknown }
    if (cred.type !== 'api_key' && cred.type !== 'oauth') return undefined
    // Store raw parsed object; clone on every read.
    const pm = plainCache.get(path) ?? new Map()
    pm.set(entry.blob, cred)
    plainCache.set(path, pm)
    // Return a fresh clone so callers can't mutate cached data.
    return {
      ...cred,
      ...(cred.env ? { env: { ...cred.env } } : {}),
    } as Credential
  } catch {
    return undefined
  }
}

/** Seal + persist one credential (overwrites that provider's entry). */
export function writeCredentialSync(root: string, providerId: string, credential: Credential): { fallback: boolean } {
  if (!providerId) throw new Error('writeCredentialSync: providerId required')
  const json = JSON.stringify(credential)
  const sealed = encryptString(json)
  if (!sealed.blob) throw new Error('writeCredentialSync: empty plaintext')
  const file = readCredentialsFile(root, { strictRead: true })
  const next: CredentialsFile = {
    v: CREDENTIALS_FILE_VERSION,
    items: { ...file.items, [providerId]: { type: credential.type, blob: sealed.blob } },
  }
  writeCredentialsFile(root, next)
  return { fallback: sealed.fallback }
}

/** Remove one provider's entry. No-op (and no write) when absent. */
export function deleteCredentialSync(root: string, providerId: string): void {
  if (!providerId) return
  const file = readCredentialsFile(root, { strictRead: true })
  if (!(providerId in file.items)) return
  const items = { ...file.items }
  delete items[providerId]
  writeCredentialsFile(root, { v: CREDENTIALS_FILE_VERSION, items })
}

/** True when the sealed file exists at all (diagnostics / tests). */
export function credentialsFileExists(root: string): boolean {
  try {
    return existsSync(credentialsPath(root))
  } catch {
    return false
  }
}

/** Ensure `agent/` exists (the store itself creates it on first write). */
export function ensureCredentialsDir(root: string): void {
  try {
    mkdirSync(agentDir(root), { recursive: true })
  } catch {
    /* best-effort: a failed mkdir surfaces on the first write */
  }
}
