#!/usr/bin/env node
/**
 * secretBox.selfcheck — #166 envelope + fail-open + fail-closed gates.
 *
 * Run: node apps/desktop/src/main/agent/credentials/secretBox.selfcheck.mjs
 *
 * Plain node, no electron: the encryption backend is injected through
 * `setSecretBackendForTest`, which is exactly the seam production uses when
 * `safeStorage` is missing (sandbox worker bundle, plain-node selfchecks).
 *
 * Pinned here:
 *   (a) envelope round-trip through a real (stub) cipher backend;
 *   (b) a malformed / foreign / truncated blob resolves to `undefined`, never
 *       throws (spec §2: "解不开 → undefined，调用方当没配 key");
 *   (c) `isEncryptionAvailable() === false` fails OPEN: the secret is still
 *       readable, but the result is flagged `fallback: true` with
 *       `E_CRED_PLAINTEXT_FALLBACK` and a warning is emitted;
 *   (d) a backend whose decrypt throws (DPAPI user change) returns undefined;
 *   (e) no plaintext of the secret appears in the sealed envelope;
 *   (f) the envelope is versioned `v1:` and the tag byte is inside it.
 */
import assert from 'node:assert/strict'

import {
  E_CRED_PLAINTEXT_FALLBACK,
  ENVELOPE_PREFIX,
  TAG_PLAINTEXT,
  TAG_SEALED,
  decodeEnvelope,
  decryptString,
  encodeEnvelope,
  encryptString,
  isPlaintextFallbackBlob,
  resetSecretBoxWarningsForTest,
  resolveSecretBackend,
  setSecretBackendForTest,
} from './secretBox.ts'

let checks = 0
let failed = 0
function check(name, cond, detail = '') {
  checks++
  if (cond) console.log(`  PASS ${name}`)
  else {
    failed++
    console.error(`  FAIL ${name}${detail ? ' — ' + detail : ''}`)
  }
}

/** A deterministic stand-in for safeStorage: XOR + prefix, reversible by us. */
const KEY = 0x5a
function makeBackend({ available = true, decryptThrows = false } = {}) {
  return {
    available: () => available,
    encrypt: (plain) => {
      const bytes = Buffer.from(plain, 'utf8')
      const out = Buffer.alloc(bytes.length)
      for (let i = 0; i < bytes.length; i++) out[i] = bytes[i] ^ KEY
      return Buffer.concat([Buffer.from('SEALED:'), out])
    },
    decrypt: (sealed) => {
      if (decryptThrows) throw new Error('DPAPI: file was encrypted by a different user')
      const head = sealed.subarray(0, 7).toString('utf8')
      if (head !== 'SEALED:') throw new Error('not our ciphertext')
      const body = sealed.subarray(7)
      const out = Buffer.alloc(body.length)
      for (let i = 0; i < body.length; i++) out[i] = body[i] ^ KEY
      return out.toString('utf8')
    },
  }
}

const SECRET = 'sk-live-abcdef0123456789'

/** ── (a) round-trip through a working backend ─────────────────────────────── */
{
  setSecretBackendForTest(makeBackend())
  resetSecretBoxWarningsForTest()
  const res = encryptString(SECRET)
  check('(a) encrypt returns a v1: envelope', typeof res.blob === 'string' && res.blob.startsWith(ENVELOPE_PREFIX))
  check('(a) encrypted path is NOT flagged as fallback', res.fallback === false && res.code === undefined)
  check('(a) decrypt restores the exact secret', decryptString(res.blob) === SECRET)

  const env = decodeEnvelope(res.blob)
  check('(a) envelope decodes with the sealed tag', !!env && env.tag === TAG_SEALED)
  check('(a) tag byte lives inside the envelope', !!env && env.bytes[0] === 'S'.charCodeAt(0))

  // (e) the ciphertext must not contain the plaintext, nor a base64 of it.
  const body = res.blob.slice(ENVELOPE_PREFIX.length)
  const decoded = Buffer.from(body, 'base64').toString('latin1')
  check('(e) envelope bytes do not contain the plaintext', !decoded.includes(SECRET))
  check('(e) envelope string does not contain the plaintext', !res.blob.includes(SECRET))
  check('(e) envelope string does not contain base64 of the plaintext', !res.blob.includes(Buffer.from(SECRET).toString('base64')))

  // unicode + empty-ish edge cases
  const uni = encryptString('密钥-🔑-with-юникод')
  check('(a) unicode secret round-trips', decryptString(uni.blob) === '密钥-🔑-with-юникод')
  check('(a) empty input → empty blob, no throw', encryptString('').blob === '' && encryptString('').fallback === false)
}

/** ── (b) malformed / foreign blobs are undefined, never a throw ───────────── */
{
  setSecretBackendForTest(makeBackend())
  const bad = [
    ['undefined', undefined],
    ['null', null],
    ['number', 42],
    ['object', { blob: 'v1:AA' }],
    ['empty string', ''],
    ['no prefix', 'AWhlbGxv'],
    ['wrong version', 'v2:AWhlbGxv'],
    ['prefix only', 'v1:'],
    ['not base64', 'v1:!!!!not-base64!!!!'],
    ['single byte', 'v1:AA=='],
    ['unknown tag', encodeEnvelope(Buffer.from('hi'), 9)],
    ['truncated ciphertext', encodeEnvelope(Buffer.from('no-magic'), TAG_SEALED)],
    ['base64 of nothing', `v1:${Buffer.from([TAG_SEALED]).toString('base64')}`],
  ]
  let threw = null
  for (const [label, blob] of bad) {
    let out
    try {
      out = decryptString(blob)
    } catch (e) {
      threw = `${label}: ${e.message}`
      out = '<threw>'
    }
    check(`(b) ${label} → undefined (no throw)`, out === undefined && threw === null, threw ?? String(out))
  }
}

/** ── (c) fail-open when no keyring is available ──────────────────────────── */
{
  setSecretBackendForTest(makeBackend({ available: false }))
  resetSecretBoxWarningsForTest()
  const warnings = []
  const origWarn = console.warn
  console.warn = (...a) => warnings.push(a.map(String).join(' '))
  let res
  try {
    res = encryptString(SECRET)
  } finally {
    console.warn = origWarn
  }
  check('(c) unavailable keyring → fallback flagged', res && res.fallback === true)
  check('(c) unavailable keyring → carries E_CRED_PLAINTEXT_FALLBACK', res.code === E_CRED_PLAINTEXT_FALLBACK)
  check('(c) fallback blob is still a v1 envelope', res.blob.startsWith(ENVELOPE_PREFIX))
  check('(c) fallback blob decodes with the plaintext tag', isPlaintextFallbackBlob(res.blob) && decodeEnvelope(res.blob).tag === TAG_PLAINTEXT)
  check('(c) fallback secret is still readable (no data loss)', decryptString(res.blob) === SECRET)
  check('(c) a warning was emitted (not silent)', warnings.some((w) => w.includes(E_CRED_PLAINTEXT_FALLBACK)), warnings.join(' | '))

  // A plaintext envelope must remain readable even after the keyring comes back:
  // the tag, not the current platform state, decides how to open a blob.
  setSecretBackendForTest(makeBackend())
  check('(c) fallback blob still readable with a working keyring', decryptString(res.blob) === SECRET)
  check('(c) fallback blob never claims to be sealed', !isPlaintextFallbackBlob(encryptString('x').blob))

  // A missing backend entirely (worker bundle stubs electron) is the same path.
  setSecretBackendForTest(null)
  check('(c) no backend at all → no throw, resolveSecretBackend undefined', resolveSecretBackend() === undefined)
  const noBackend = encryptString('k1')
  check('(c) no backend → plaintext fallback + code', noBackend.fallback === true && noBackend.code === E_CRED_PLAINTEXT_FALLBACK)
  check('(c) no backend → sealed blob unreadable (undefined)', decryptString(encodeEnvelope(Buffer.from('x'), TAG_SEALED)) === undefined)
}

/** ── (d) unreadable ciphertext (another machine) → undefined ─────────────── */
{
  setSecretBackendForTest(makeBackend())
  const sealed = encryptString(SECRET).blob
  setSecretBackendForTest(makeBackend({ decryptThrows: true }))
  let out
  let threw = false
  try {
    out = decryptString(sealed)
  } catch {
    threw = true
  }
  check('(d) decrypt failure → undefined, never throws', threw === false && out === undefined)
  // Keyring present but locked/gone mid-flight: available() false → undefined.
  setSecretBackendForTest(makeBackend({ available: false }))
  check('(d) sealed blob + unavailable keyring → undefined (treated as unconfigured)', decryptString(sealed) === undefined)
}

/** ── (f) envelope helpers stay pure ──────────────────────────────────────── */
{
  const enc = encodeEnvelope(Buffer.from('abc'), TAG_SEALED)
  const dec = decodeEnvelope(enc)
  check('(f) encode/decode round-trip is byte-exact', !!dec && dec.bytes.toString('utf8') === 'abc' && dec.tag === TAG_SEALED)
  check('(f) decodeEnvelope is total (never throws on garbage)', (() => {
    for (const junk of [undefined, null, 1, {}, [], '', 'v1:', 'v1:====', 'v1:AAAA']) {
      try {
        decodeEnvelope(junk)
      } catch {
        return false
      }
    }
    return true
  })())
}

setSecretBackendForTest(null)
console.log(failed === 0 ? `\nOK: ${checks} assertions, 0 failure(s)` : `\nFAILED: ${failed}/${checks}`)
if (failed > 0) process.exitCode = 1
assert.ok(checks > 20)
