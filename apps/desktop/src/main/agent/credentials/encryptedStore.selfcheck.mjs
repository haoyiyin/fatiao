#!/usr/bin/env node
/**
 * encryptedStore.selfcheck — #166 sealed credential store semantics + cache.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setSecretBackendForTest } from './secretBox'
import {
  invalidateEncryptedStoreCache,
  readCredentialSync,
  writeCredentialSync,
  deleteCredentialSync,
  readCredentialsFile,
  setEncryptedStoreReadHookForTest,
} from './encryptedStore.ts'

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

// Counting backend: counts decrypt calls, so we can prove caching works.
let decrypts = 0
setSecretBackendForTest({
  available: () => true,
  encrypt: (plain) => {
    const b = Buffer.from(plain, 'utf8')
    const out = Buffer.alloc(b.length)
    for (let i = 0; i < b.length; i++) out[i] = b[i] ^ 0x77
    return Buffer.concat([Buffer.from('SCRTBOX'), out])
  },
  decrypt: (sealed) => {
    decrypts++
    if (sealed.subarray(0, 7).toString('utf8') !== 'SCRTBOX') throw new Error('bad magic')
    const body = sealed.subarray(7)
    const out = Buffer.alloc(body.length)
    for (let i = 0; i < body.length; i++) out[i] = body[i] ^ 0x77
    return out.toString('utf8')
  },
})

const root = mkdtempSync(join(tmpdir(), 'fatiao-enc-store-selfcheck-'))
const agentDir = join(root, 'agent')
mkdirSync(agentDir, { recursive: true })

try {
  // ── (a) readCredentialSync: unknown provider → undefined ────────────────
  {
    const cred = readCredentialSync(root, 'unknown-provider')
    check('(a) unknown provider returns undefined', cred === undefined)
  }

  // ── (b) writeCredentialSync persists a sealed blob ──────────────────────
  {
    const cred = { type: 'api_key', key: 'sk-a-1', env: { REGION: 'us' } }
    const r = writeCredentialSync(root, 'anthropic', cred)
    check('(b) writeCredentialSync returns fallback=false when keyring exists', !r.fallback)
    const back = readCredentialSync(root, 'anthropic')
    check('(b) read back matches what was written', back?.key === 'sk-a-1' && back?.env?.REGION === 'us')
    const raw = JSON.parse(readFileSync(join(agentDir, 'credentials.enc'), 'utf8'))
    check('(b) credentials.enc holds v1 envelopes, not plaintext keys', raw.v === 1 && typeof raw.items.anthropic.blob === 'string' && !raw.items.anthropic.blob.includes('sk-a-1'))
  }

  // ── (c) deleteCredentialSync removes the entry ──────────────────────────
  {
    deleteCredentialSync(root, 'anthropic')
    const after = readCredentialSync(root, 'anthropic')
    check('(c) deleteCredentialSync clears the credential', after === undefined)
  }

  // ── (d) corrupt file reads as empty ─────────────────────────────────────
  {
    const corruptRoot = mkdtempSync(join(tmpdir(), 'fatiao-enc-corrupt-'))
    try {
      mkdirSync(join(corruptRoot, 'agent'), { recursive: true })
      writeFileSync(join(corruptRoot, 'agent', 'credentials.enc'), '{ not json at all', 'utf8')
      invalidateEncryptedStoreCache()
      const cred = readCredentialSync(corruptRoot, 'anything')
      check('(d) corrupt credentials.enc → undefined, no throw', cred === undefined)
    } finally {
      rmSync(corruptRoot, { recursive: true, force: true })
    }
  }

  // ── (e) undecryptable blob reads as undefined ───────────────────────────
  {
    const badRoot = mkdtempSync(join(tmpdir(), 'fatiao-enc-badblob-'))
    try {
      mkdirSync(join(badRoot, 'agent'), { recursive: true })
      const badBlob = 'v1:' + Buffer.from('corrupt-sealed-data', 'utf8').toString('base64')
      writeFileSync(
        join(badRoot, 'agent', 'credentials.enc'),
        JSON.stringify({ v: 1, items: { bad: { type: 'api_key', blob: badBlob } } }),
        'utf8',
      )
      invalidateEncryptedStoreCache()
      const cred = readCredentialSync(badRoot, 'bad')
      check('(e) undecryptable blob → undefined, no throw', cred === undefined)
    } finally {
      rmSync(badRoot, { recursive: true, force: true })
    }
  }

  // ── (f) cached decrypt: repeated reads hit the cache, writes invalidate ──
  {
    decrypts = 0
    invalidateEncryptedStoreCache()
    const cred = { type: 'api_key', key: 'sk-fresh-cache-test' }
    writeCredentialSync(root, 'cache-test', cred)
    // Must read to trigger a decrypt
    const c1 = readCredentialSync(root, 'cache-test')
    check('(f) first read decrypts once', decrypts === 1 && c1?.key === 'sk-fresh-cache-test')
    const c2 = readCredentialSync(root, 'cache-test')
    check('(f) second read hits the cache', decrypts === 1 && c2?.key === 'sk-fresh-cache-test')
    const c3 = readCredentialSync(root, 'cache-test')
    check('(f) third read still hits the cache', decrypts === 1)

    // Write another provider → stamp changes → cache invalidated → decrypt again.
    writeCredentialSync(root, 'another', { type: 'api_key', key: 'sk-another' })
    const c4 = readCredentialSync(root, 'another')
    check('(f) a write invalidates the cache (decrypt count increments)', decrypts === 2 && c4?.key === 'sk-another')

    // Delete one entry → stamp changes → cache invalidated.
    deleteCredentialSync(root, 'cache-test')
    const c5 = readCredentialSync(root, 'another')
    check('(f) a delete invalidates the cache (decrypt count increments)', decrypts === 3 && c5?.key === 'sk-another')
  }

  // ── (g) returned object is a shallow copy ───────────────────────────────
  {
    invalidateEncryptedStoreCache()
    const cred = { type: 'api_key', key: 'sk-copy-test', env: { X: 'y' } }
    writeCredentialSync(root, 'copy-test', cred)
    const first = readCredentialSync(root, 'copy-test')
    assert(first !== undefined)
    const second = readCredentialSync(root, 'copy-test')
    assert(second !== undefined)
    check('(g) two reads return different objects', first !== second)
    // Mutating the nested env block should NOT affect the next read's value.
    if (first.env) first.env.X = 'mutated'
    const third = readCredentialSync(root, 'copy-test')
    check('(g) mutating the returned object does not poison the cache', third?.env?.X === 'y')
    // Top-level mutation also doesn't matter (shallow clone), but the nested test is stronger.
    if (first.key) first.key = 'hacked'
    const fourth = readCredentialSync(root, 'copy-test')
    check('(g) top-level mutation does not poison the cache', fourth?.key === 'sk-copy-test')
  }

  // ── (h) explicit invalidateEncryptedStoreCache forces re-decrypt ────────
  {
    decrypts = 0
    invalidateEncryptedStoreCache()
    const cred = { type: 'api_key', key: 'sk-inv' }
    writeCredentialSync(root, 'inv-test', cred)
    // Must read to trigger a decrypt
    const c1 = readCredentialSync(root, 'inv-test')
    check('(h) first read decrypts', decrypts === 1 && c1?.key === 'sk-inv')
    invalidateEncryptedStoreCache()
    const c2 = readCredentialSync(root, 'inv-test')
    check('(h) after invalidate, next read decrypts again', decrypts === 2 && c2?.key === 'sk-inv')
  }

  // ── (i) transient read error must not poison fileCache ──────────────────
  {
    const poisonRoot = mkdtempSync(join(tmpdir(), 'fatiao-enc-poison-'))
    try {
      mkdirSync(join(poisonRoot, 'agent'), { recursive: true })
      invalidateEncryptedStoreCache()
      writeCredentialSync(poisonRoot, 'provider-a', { type: 'api_key', key: 'sk-a' })
      writeCredentialSync(poisonRoot, 'provider-b', { type: 'api_key', key: 'sk-b' })

      const ebusy = Object.assign(new Error('locked'), { code: 'EBUSY' })
      setEncryptedStoreReadHookForTest(() => {
        throw ebusy
      })
      let tolerant
      try {
        tolerant = readCredentialsFile(poisonRoot)
      } finally {
        setEncryptedStoreReadHookForTest(null)
      }
      check('(i) non-strict read returns empty while locked', Object.keys(tolerant.items).length === 0)

      // A subsequent strict write must re-read the real file, not a cached empty.
      writeCredentialSync(poisonRoot, 'provider-c', { type: 'api_key', key: 'sk-c' })
      const a = readCredentialSync(poisonRoot, 'provider-a')
      const b = readCredentialSync(poisonRoot, 'provider-b')
      const c = readCredentialSync(poisonRoot, 'provider-c')
      check(
        '(i) write after transient read error preserves all existing providers',
        a?.key === 'sk-a' && b?.key === 'sk-b' && c?.key === 'sk-c',
        JSON.stringify({ a, b, c }),
      )
    } finally {
      setEncryptedStoreReadHookForTest(null)
      rmSync(poisonRoot, { recursive: true, force: true })
    }
  }

  // ── (j) corrupt parse is never cached under the real stamp ──────────────
  {
    const corruptRoot = mkdtempSync(join(tmpdir(), 'fatiao-enc-corrupt-cache-'))
    try {
      mkdirSync(join(corruptRoot, 'agent'), { recursive: true })
      const file = join(corruptRoot, 'agent', 'credentials.enc')
      writeFileSync(file, '{ broken json', 'utf8')
      invalidateEncryptedStoreCache()
      const first = readCredentialsFile(corruptRoot)
      check('(j) corrupt tolerant read yields empty', Object.keys(first.items).length === 0)
      const strict = readCredentialsFile(corruptRoot, { strictRead: true })
      check('(j) corrupt strict read also yields empty for recovery', Object.keys(strict.items).length === 0)
      // Recovering via write must persist fresh data without stale-cache loss.
      writeCredentialSync(corruptRoot, 'fresh', { type: 'api_key', key: 'sk-fresh' })
      const rawAfter = JSON.parse(readFileSync(file, 'utf8'))
      check('(j) recovery write replaces corrupt file with valid envelope', rawAfter.v === 1 && typeof rawAfter.items === 'object')
      check('(j) fresh credential persists after corrupt recovery', readCredentialSync(corruptRoot, 'fresh')?.key === 'sk-fresh')
    } finally {
      rmSync(corruptRoot, { recursive: true, force: true })
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}

if (failed) {
  console.log(`\nencryptedStore.selfcheck FAILED ${failed}`)
  process.exit(1)
}
console.log('\nencryptedStore.selfcheck PASSED')
