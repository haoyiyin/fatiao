/**
 * secretBox — OS-backed encryption for provider credentials (#166).
 *
 * Why: `agent/auth.json` used to hold provider API keys in plaintext, so any
 * process (or backup, or cloud-sync folder) that could read the data root could
 * also read every key. From now on the durable copy is `agent/credentials.enc`
 * where every secret is sealed with Electron `safeStorage`
 * (Windows DPAPI / macOS Keychain / Linux libsecret).
 *
 * Envelope: `v1:<base64>` where the decoded bytes start with a one-byte tag:
 *   0 = ciphertext produced by `safeStorage.encryptString`
 *   1 = PLAINTEXT FALLBACK (no keyring available — see below)
 * The tag lives INSIDE the envelope so the on-disk shape stays exactly
 * `v1:<base64>` and `decodeEnvelope` stays pure/testable.
 *
 * Fail-open rule (spec §2, deliberate — a Linux box without a keyring must not
 * lose the user's ability to run): when `safeStorage.isEncryptionAvailable()`
 * is false we still persist the secret, but unwrapped, and we say so loudly
 * (`fallback: true` + code `E_CRED_PLAINTEXT_FALLBACK`, one console.warn).
 * We never throw and we never silently pretend it was encrypted.
 *
 * Fail-closed read rule: a blob we cannot open (different machine / DPAPI user
 * change / keyring reset) resolves to `undefined` → the caller treats it as
 * "no key configured". Never throws, so boot and runs survive.
 *
 * Pure logic only at module scope: electron is resolved LAZILY (and may be
 * absent — the sandbox worker bundle stubs it, and selfchecks run under plain
 * node), so this file is safe to import anywhere.
 */
import { createRequire } from 'node:module'

/** Stable code for the "stored without encryption" diagnostic. */
export const E_CRED_PLAINTEXT_FALLBACK = 'E_CRED_PLAINTEXT_FALLBACK'
/** Stable code for "envelope present but unreadable on this machine". */
export const E_CRED_UNDECRYPTABLE = 'E_CRED_UNDECRYPTABLE'

export const ENVELOPE_PREFIX = 'v1:'
/** Payload produced by safeStorage.encryptString. */
export const TAG_SEALED = 0
/** Payload stored in clear because no keyring was available. */
export const TAG_PLAINTEXT = 1

export type SecretBackend = {
  /** True when the platform keyring is usable right now. */
  available: () => boolean
  encrypt: (plain: string) => Buffer
  decrypt: (sealed: Buffer) => string
}

export type EncryptResult = {
  /** `v1:<base64>` envelope, always non-empty for a non-empty input. */
  blob: string
  /** True when the secret was NOT encrypted (fail-open path). */
  fallback: boolean
  /** Present only when `fallback` is true. */
  code?: string
}

/** ── envelope (pure) ─────────────────────────────────────────────────────── */

/** Wrap raw bytes in the versioned envelope. `tag` picks sealed vs plaintext. */
export function encodeEnvelope(bytes: Buffer, tag: number = TAG_SEALED): string {
  const tagged = Buffer.concat([Buffer.from([tag & 0xff]), bytes])
  return `${ENVELOPE_PREFIX}${tagged.toString('base64')}`
}

/**
 * Strict decode: `undefined` for anything that is not a well-formed v1
 * envelope (missing prefix, bad base64, empty payload, unknown tag).
 */
export function decodeEnvelope(blob: unknown): { tag: number; bytes: Buffer } | undefined {
  if (typeof blob !== 'string') return undefined
  if (!blob.startsWith(ENVELOPE_PREFIX)) return undefined
  const body = blob.slice(ENVELOPE_PREFIX.length)
  if (!body) return undefined
  let tagged: Buffer
  try {
    tagged = Buffer.from(body, 'base64')
  } catch {
    return undefined
  }
  // Buffer.from('!!!','base64') yields an empty buffer instead of throwing, and
  // a lossy decode would silently produce garbage — reject both.
  if (tagged.length < 2) return undefined
  if (tagged.toString('base64').replace(/=+$/, '') !== body.replace(/=+$/, '')) return undefined
  const tag = tagged[0]
  if (tag !== TAG_SEALED && tag !== TAG_PLAINTEXT) return undefined
  return { tag, bytes: tagged.subarray(1) }
}

/** ── backend resolution ─────────────────────────────────────────────────── */

let cachedBackend: SecretBackend | null | undefined

/**
 * Install a deterministic backend for selfchecks. `null` restores the real
 * (lazily resolved) electron backend.
 *
 * The override lives on `globalThis` (not in module scope) on purpose: under
 * `node --import tsx` a specifier with an extension (`'./secretBox.ts'`) and
 * without one (`'./secretBox'`) can resolve to two module instances. A module-
 * scoped override would only reach the instance the test imported, while
 * production code (`encryptedStore.ts`) keeps using the un-overridden one — every
 * gate would then silently run on the plaintext fallback path and still pass.
 */
const GLOBAL_BACKEND_KEY = Symbol.for('fatiao.credentials.testBackend')
export function setSecretBackendForTest(backend: SecretBackend | null): void {
  ;(globalThis as Record<symbol, unknown>)[GLOBAL_BACKEND_KEY] = backend ?? undefined
  cachedBackend = undefined
}

function testBackendOverride(): SecretBackend | null {
  const installed = (globalThis as Record<symbol, unknown>)[GLOBAL_BACKEND_KEY]
  return (installed as SecretBackend | undefined) ?? null
}

function electronBackend(): SecretBackend | undefined {
  try {
    // Lazy on purpose: the sandbox worker bundle stubs electron away and the
    // selfchecks run under plain node. A top-level require would crash both.
    const req = createRequire(import.meta.url)
    const mod = req('electron') as { safeStorage?: Record<string, unknown> } | string | undefined
    const safeStorage = typeof mod === 'object' && mod ? mod.safeStorage : undefined
    const ss = safeStorage as
      | {
          isEncryptionAvailable?: () => boolean
          encryptString?: (plain: string) => Buffer
          decryptString?: (sealed: Buffer) => string
        }
      | undefined
    if (!ss || typeof ss.encryptString !== 'function' || typeof ss.decryptString !== 'function') {
      return undefined
    }
    return {
      available: () => {
        try {
          return ss.isEncryptionAvailable?.() === true
        } catch {
          return false
        }
      },
      encrypt: (plain: string) => ss.encryptString!(plain),
      decrypt: (sealed: Buffer) => ss.decryptString!(sealed),
    }
  } catch {
    return undefined
  }
}

/** The backend in use, or undefined when the platform has no safeStorage. */
export function resolveSecretBackend(): SecretBackend | undefined {
  const override = testBackendOverride()
  if (override) return override
  if (cachedBackend === undefined) cachedBackend = electronBackend() ?? null
  return cachedBackend ?? undefined
}

let warnedFallback = false
/** Selfcheck helper: re-arm the one-time fallback warning. */
export function resetSecretBoxWarningsForTest(): void {
  warnedFallback = false
}

function warnFallbackOnce(reason: string): void {
  if (warnedFallback) return
  warnedFallback = true
  console.warn(
    `[credentials] ${E_CRED_PLAINTEXT_FALLBACK}: OS encryption unavailable (${reason}); ` +
      'provider keys are stored UNENCRYPTED in agent/credentials.enc. Install a system keyring ' +
      '(gnome-keyring / kwallet) to fix this.',
  )
}

/** ── public API ─────────────────────────────────────────────────────────── */

/**
 * Encrypt one secret. Empty/undefined input → empty blob (callers never store
 * an empty secret; the store drops such entries).
 *
 * Never throws. When the platform cannot encrypt we fail OPEN (plaintext
 * envelope + `fallback: true` + `E_CRED_PLAINTEXT_FALLBACK`) and log once.
 */
export function encryptString(plain: string): EncryptResult {
  if (typeof plain !== 'string' || plain.length === 0) {
    return { blob: '', fallback: false }
  }
  const backend = resolveSecretBackend()
  if (!backend) {
    warnFallbackOnce('no safeStorage in this runtime')
    return { blob: encodeEnvelope(Buffer.from(plain, 'utf8'), TAG_PLAINTEXT), fallback: true, code: E_CRED_PLAINTEXT_FALLBACK }
  }
  let available = false
  try {
    available = backend.available() === true
  } catch {
    available = false
  }
  if (!available) {
    warnFallbackOnce('safeStorage.isEncryptionAvailable() === false')
    return { blob: encodeEnvelope(Buffer.from(plain, 'utf8'), TAG_PLAINTEXT), fallback: true, code: E_CRED_PLAINTEXT_FALLBACK }
  }
  try {
    const sealed = backend.encrypt(plain)
    if (!sealed || sealed.length === 0) {
      warnFallbackOnce('safeStorage returned an empty ciphertext')
      return { blob: encodeEnvelope(Buffer.from(plain, 'utf8'), TAG_PLAINTEXT), fallback: true, code: E_CRED_PLAINTEXT_FALLBACK }
    }
    return { blob: encodeEnvelope(sealed, TAG_SEALED), fallback: false }
  } catch {
    warnFallbackOnce('safeStorage.encryptString threw')
    return { blob: encodeEnvelope(Buffer.from(plain, 'utf8'), TAG_PLAINTEXT), fallback: true, code: E_CRED_PLAINTEXT_FALLBACK }
  }
}

/**
 * Decrypt one envelope. `undefined` (never a throw) when the blob is malformed,
 * was written by another machine's keyring, or the keyring is gone now.
 */
export function decryptString(blob: unknown): string | undefined {
  const env = decodeEnvelope(blob)
  if (!env) return undefined
  if (env.tag === TAG_PLAINTEXT) return env.bytes.toString('utf8')
  const backend = resolveSecretBackend()
  if (!backend) return undefined
  try {
    if (backend.available() !== true) return undefined
    const plain = backend.decrypt(env.bytes)
    return typeof plain === 'string' && plain.length > 0 ? plain : undefined
  } catch {
    return undefined
  }
}

/** True when `blob` is a plaintext-fallback envelope (diagnostics only). */
export function isPlaintextFallbackBlob(blob: unknown): boolean {
  return decodeEnvelope(blob)?.tag === TAG_PLAINTEXT
}
