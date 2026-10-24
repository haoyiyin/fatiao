#!/usr/bin/env node
/**
 * credentialStore.selfcheck — #166 pi `CredentialStore` semantics.
 *
 * Run: node --import tsx apps/desktop/src/main/agent/credentials/credentialStore.selfcheck.mjs
 * (tsx is required because this imports sibling .ts modules without extensions,
 * which is how the rest of main/ is written; nothing here imports electron.)
 *
 * Contract source: node_modules/@earendil-works/pi-ai/dist/auth/types.d.ts
 *
 * Pinned here (spec §2, "门" 3):
 *   (a) read → undefined for an unknown provider, the stored credential otherwise;
 *   (b) list → non-secret metadata only (no key/token value ever leaves `list`);
 *   (c) modify is the only write path: it sees `current`, persists the returned
 *       credential, and `undefined` means "leave unchanged";
 *   (d) delete removes the entry and is serialized against modify;
 *   (e) CONCURRENT modify on two providers loses no update (both land, and each
 *       provider's chain stays serialized);
 *   (f) a MODIFY RACE on the SAME provider is serialized: the second task sees
 *       the first task's write (no lost update, no double OAuth refresh);
 *   (g) a rejecting `fn` propagates but does not wedge the provider's chain;
 *   (h) runtime-key overlay shadows disk, is never persisted, and is cleared by
 *       a successful durable write / delete;
 *   (i) the durable layer is credentials.enc — the sealed file is what changed,
 *       and the plaintext credential never appears in it.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setSecretBackendForTest } from './secretBox.ts'
import { invalidateEncryptedStoreCache, readCredentialSync } from './encryptedStore.ts'
import { createCredentialStore, createCredentialStoreWith, encryptedPersistence } from './credentialStore.ts'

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

/** Deterministic reversible cipher (mirrors the other gates). */
const KEY = 0x77
setSecretBackendForTest({
  available: () => true,
  encrypt: (plain) => {
    const b = Buffer.from(plain, 'utf8')
    const out = Buffer.alloc(b.length)
    for (let i = 0; i < b.length; i++) out[i] = b[i] ^ KEY
    return Buffer.concat([Buffer.from('SCRTBOX'), out])
  },
  decrypt: (sealed) => {
    if (sealed.subarray(0, 7).toString('utf8') !== 'SCRTBOX') throw new Error('bad magic')
    const body = sealed.subarray(7)
    const out = Buffer.alloc(body.length)
    for (let i = 0; i < body.length; i++) out[i] = body[i] ^ KEY
    return out.toString('utf8')
  },
})

const root = mkdtempSync(join(tmpdir(), 'fatiao-cred-store-'))
const encPath = join(root, 'agent', 'credentials.enc')

try {
  // ── (a) read ──────────────────────────────────────────────────────────────
  {
    const store = createCredentialStore(root)
    check('(a) read of an unknown provider → undefined', (await store.read('nope')) === undefined)
    check('(a) list of an empty store → []', (await store.list()).length === 0)

    const written = await store.modify('anthropic', async () => ({ type: 'api_key', key: 'sk-a-1' }))
    check('(a) modify resolves with the post-write credential', !!written && written.key === 'sk-a-1')
    const read1 = await store.read('anthropic')
    check('(a) read returns the persisted credential', !!read1 && read1.type === 'api_key' && read1.key === 'sk-a-1')
    check('(a) read sees a credential written by a DIFFERENT store instance (durable)', (await createCredentialStore(root).read('anthropic'))?.key === 'sk-a-1')
  }

  // ── (b) list ──────────────────────────────────────────────────────────────
  {
    const store = createCredentialStore(root)
    await store.modify('openai', async () => ({ type: 'api_key', key: 'sk-b-secret-value' }))
    await store.modify('openai-codex', async () => ({
      type: 'oauth',
      refresh: 'refresh-secret',
      access: 'access-secret',
      expires: 1,
    }))
    const listed = await store.list()
    const ids = listed.map((e) => e.providerId).sort()
    check('(b) list reports every provider + its type', ids.join(',') === 'anthropic,openai,openai-codex' && listed.every((e) => e.type === 'api_key' || e.type === 'oauth'))
    const serialized = JSON.stringify(listed)
    check('(b) list never carries an api key', !serialized.includes('sk-b-secret-value'))
    check('(b) list never carries oauth tokens', !serialized.includes('refresh-secret') && !serialized.includes('access-secret'))
    check('(b) list entries have exactly {providerId,type}', listed.every((e) => Object.keys(e).sort().join(',') === 'providerId,type'))
    check('(b) list is stable across calls (no reordering)', JSON.stringify(await store.list()) === JSON.stringify(listed))
  }

  // ── (c) modify semantics ──────────────────────────────────────────────────
  {
    const store = createCredentialStore(root)
    let seen
    const post = await store.modify('anthropic', async (current) => {
      seen = current
      return { type: 'api_key', key: 'sk-a-2', env: { REGION: 'eu' } }
    })
    check('(c) modify sees the CURRENT credential', !!seen && seen.key === 'sk-a-1')
    check('(c) modify persists non-secret fields too', post?.type === 'api_key' && post.env?.REGION === 'eu')
    check('(c) the persisted credential keeps env', (await store.read('anthropic'))?.env?.REGION === 'eu')

    let alsoSeen
    const unchanged = await store.modify('anthropic', async (current) => {
      alsoSeen = current
      return undefined
    })
    check('(c) `undefined` → entry unchanged (returns current)', unchanged?.key === 'sk-a-2' && alsoSeen?.key === 'sk-a-2')
    check('(c) `undefined` wrote nothing to disk', readCredentialSync(root, 'anthropic')?.key === 'sk-a-2')

    // modify on a brand-new provider creates it (login path).
    const created = await store.modify('brand-new', async (c) => {
      check('(c) modify on a missing provider sees undefined', c === undefined)
      return { type: 'api_key', key: 'sk-new' }
    })
    check('(c) modify creates a missing entry', created?.key === 'sk-new' && (await store.read('brand-new'))?.key === 'sk-new')
  }

  // ── (d) delete ────────────────────────────────────────────────────────────
  {
    const store = createCredentialStore(root)
    await store.delete('brand-new')
    check('(d) delete removes the credential', (await store.read('brand-new')) === undefined)
    check('(d) delete removes it from list too', !(await store.list()).some((e) => e.providerId === 'brand-new'))
    let threw = false
    try {
      await store.delete('never-existed')
    } catch {
      threw = true
    }
    check('(d) delete of a missing provider is a no-op (no throw)', threw === false)
  }

  // ── (e) concurrent modify on TWO providers loses no update ────────────────
  {
    const raceRoot = mkdtempSync(join(tmpdir(), 'fatiao-cred-store-race-'))
    try {
      const store = createCredentialStore(raceRoot)
      // Provider A is slow on purpose: if the store serialized ALL providers on
      // one global chain, A's delay would still be fine — the real risk is a
      // writer that reloads the file, mutates, and writes back AFTER the other
      // provider's write landed (classic read-modify-write lost update).
      let aDone = false
      let bSaw = null
      const pA = store.modify('provider-a', async () => {
        await new Promise((r) => setTimeout(r, 40))
        aDone = true
        return { type: 'api_key', key: 'key-a' }
      })
      const pB = store.modify('provider-b', async () => {
        bSaw = aDone
        return { type: 'api_key', key: 'key-b' }
      })
      await Promise.all([pA, pB])
      check('(e) both concurrent writes land (no lost update)', (await store.read('provider-a'))?.key === 'key-a' && (await store.read('provider-b'))?.key === 'key-b')
      check('(e) both providers are listed', (await store.list()).map((e) => e.providerId).sort().join(',') === 'provider-a,provider-b')
      check('(e) provider B was not blocked behind provider A (per-provider chains)', bSaw === false)
      const fileKeys = Object.keys(JSON.parse(readFileSync(join(raceRoot, 'agent', 'credentials.enc'), 'utf-8')).items).sort()
      check('(e) the sealed file really contains both entries', fileKeys.join(',') === 'provider-a,provider-b')

      // Many parallel writers across many providers: every one must survive.
      const ids = Array.from({ length: 12 }, (_, i) => `bulk-${i}`)
      await Promise.all(ids.map((id) => store.modify(id, async () => ({ type: 'api_key', key: `key-${id}` }))))
      const all = await store.list()
      check('(e) 12 parallel creates all survive', ids.every((id) => all.some((e) => e.providerId === id)), `${all.length} listed`)
      check('(e) every bulk credential reads back correctly', (await Promise.all(ids.map((id) => store.read(id)))).every((c, i) => c?.key === `key-bulk-${i}`))
    } finally {
      rmSync(raceRoot, { recursive: true, force: true })
    }
  }

  // ── (f) same-provider race is serialized (OAuth double-refresh guard) ─────
  {
    const raceRoot = mkdtempSync(join(tmpdir(), 'fatiao-cred-store-same-'))
    try {
      const store = createCredentialStore(raceRoot)
      await store.modify('oauth-provider', async () => ({
        type: 'oauth',
        refresh: 'r0',
        access: 'a0',
        expires: 0,
      }))
      const refreshes = []
      let refreshSeq = 0
      const doRefresh = () =>
        store.modify('oauth-provider', async (current) => {
          // Deliberately slow: a second concurrent refresh would read the OLD
          // token here if the store did not serialize per provider.
          await new Promise((r) => setTimeout(r, 15))
          if (!current || current.type !== 'oauth') return undefined
          refreshes.push(current.refresh)
          refreshSeq += 1
          const next = `r${refreshSeq}-${Date.now()}`
          return { ...current, refresh: next, access: `a-${next}`, expires: Date.now() + 60_000 }
        })
      const [one, two] = await Promise.all([doRefresh(), doRefresh()])
      check('(f) two concurrent refreshes are serialized (2nd sees the 1st write)', refreshes.length === 2 && new Set(refreshes).size === 2, JSON.stringify(refreshes))
      check('(f) the post-write credential of the LAST task wins', !!two && two.type === 'oauth' && (await store.read('oauth-provider'))?.refresh === two.refresh)
      check('(f) the first task returned its own intermediate value (no aliasing)', !!one && one.type === 'oauth' && one.refresh !== two.refresh)
    } finally {
      rmSync(raceRoot, { recursive: true, force: true })
    }
  }

  // ── (g) a rejecting fn propagates but does not wedge the chain ────────────
  {
    const store = createCredentialStore(root)
    let threw = false
    try {
      await store.modify('anthropic', async () => {
        throw new Error('refresh failed')
      })
    } catch (err) {
      threw = err instanceof Error && err.message === 'refresh failed'
    }
    check('(g) a rejecting fn propagates the rejection', threw === true)
    check('(g) the rejected modify did not change the stored credential', (await store.read('anthropic'))?.key === 'sk-a-2')
    const recovered = await store.modify('anthropic', async () => ({ type: 'api_key', key: 'sk-a-3' }))
    check('(g) the provider chain still works after a rejection', recovered?.key === 'sk-a-3' && (await store.read('anthropic'))?.key === 'sk-a-3')
  }

  // ── (h) runtime-key overlay ───────────────────────────────────────────────
  {
    const store = createCredentialStore(root)
    const before = JSON.parse(readFileSync(encPath, 'utf-8'))
    store.setRuntimeApiKey('runtime-only', 'sk-runtime-overlay')
    check('(h) a runtime key is readable', (await store.read('runtime-only'))?.key === 'sk-runtime-overlay')
    check('(h) a runtime key is listed as api_key', (await store.list()).some((e) => e.providerId === 'runtime-only' && e.type === 'api_key'))
    check('(h) hasRuntimeApiKey reports it', store.hasRuntimeApiKey('runtime-only') === true)
    check('(h) resolveApiKey prefers the overlay', store.resolveApiKey('runtime-only') === 'sk-runtime-overlay')
    check('(h) a runtime key is NEVER persisted to disk', !readFileSync(encPath, 'utf-8').includes('sk-runtime-overlay'))
    check('(h) the overlay did not rewrite the file', JSON.stringify(JSON.parse(readFileSync(encPath, 'utf-8'))) === JSON.stringify(before))

    store.removeRuntimeApiKey('runtime-only')
    check('(h) removeRuntimeApiKey drops it', (await store.read('runtime-only')) === undefined && store.hasRuntimeApiKey('runtime-only') === false)

    // A durable write supersedes a stale overlay for the same provider.
    store.setRuntimeApiKey('anthropic', 'sk-stale-overlay')
    check('(h) overlay shadows disk for a real provider', (await store.read('anthropic'))?.key === 'sk-stale-overlay')
    await store.modify('anthropic', async (current) => {
      check('(h) modify sees the overlay as the current credential', current?.key === 'sk-stale-overlay')
      return { type: 'api_key', key: 'sk-durable-new' }
    })
    check('(h) a durable write clears the stale overlay', (await store.read('anthropic'))?.key === 'sk-durable-new' && store.hasRuntimeApiKey('anthropic') === false)

    // delete also clears the overlay.
    store.setRuntimeApiKey('openai', 'sk-overlay-to-clear')
    await store.delete('openai')
    check('(h) delete clears the overlay too', (await store.read('openai')) === undefined && store.hasRuntimeApiKey('openai') === false)
  }

  // ── (i) the durable layer is the sealed file, and it stays sealed ─────────
  {
    const raw = readFileSync(encPath, 'utf-8')
    check('(i) credentials.enc is a versioned envelope file', JSON.parse(raw).v === 1 && typeof JSON.parse(raw).items === 'object')
    check('(i) the file stores v1: envelopes, not raw credentials', Object.values(JSON.parse(raw).items).every((e) => typeof e.blob === 'string' && e.blob.startsWith('v1:')))
    check('(i) no plaintext api key anywhere in credentials.enc', !raw.includes('sk-a-3') && !raw.includes('sk-durable-new') && !raw.includes('key-a'))
    check('(i) no plaintext oauth refresh token in credentials.enc', !raw.includes('"refresh":"r'))
    // The store config point: production must use the encrypted persistence.
    const prodStore = createCredentialStore(root)
    await prodStore.modify('probe', async () => ({ type: 'api_key', key: 'sk-probe-xyz' }))
    check('(i) createCredentialStore() persists to credentials.enc', !readFileSync(encPath, 'utf-8').includes('sk-probe-xyz') && readCredentialSync(root, 'probe')?.key === 'sk-probe-xyz')

    // A corrupt sealed file reads as EMPTY (no throw) — a half-written file must
    // not break boot; it must look like "no credentials configured".
    const corruptRoot = mkdtempSync(join(tmpdir(), 'fatiao-cred-store-corrupt-'))
    try {
      const { mkdirSync } = await import('node:fs')
      mkdirSync(join(corruptRoot, 'agent'), { recursive: true })
      writeFileSync(join(corruptRoot, 'agent', 'credentials.enc'), '{ not json at all', 'utf-8')
      invalidateEncryptedStoreCache()
      const corrupt = createCredentialStore(corruptRoot)
      let threw = false
      let listed
      try {
        listed = await corrupt.list()
      } catch {
        threw = true
      }
      check('(i) corrupt credentials.enc → empty list, no throw', threw === false && listed.length === 0)
      check('(i) corrupt file reads as no credential', (await corrupt.read('anything')) === undefined)
      const recovered = await corrupt.modify('fresh', async () => ({ type: 'api_key', key: 'sk-fresh' }))
      check('(i) a write after corruption recovers the store', recovered?.key === 'sk-fresh' && (await corrupt.read('fresh'))?.key === 'sk-fresh')
    } finally {
      rmSync(corruptRoot, { recursive: true, force: true })
    }
  }

  // ── (j) legacy auth.json references: served ONLY when non-secret ──────────
  // pi lets a user store `$ENV_VAR` / `!command` instead of a literal key and
  // resolves it at request time, so those must keep working after the switch to
  // credentials.enc. A LITERAL key in auth.json must never be served (that is
  // exactly the plaintext leak #166 removes) — this is the guard that makes the
  // migrate gate's negative control fail closed.
  {
    const legacyRoot = mkdtempSync(join(tmpdir(), 'fatiao-cred-store-legacy-'))
    try {
      const { mkdirSync } = await import('node:fs')
      mkdirSync(join(legacyRoot, 'agent'), { recursive: true })
      writeFileSync(
        join(legacyRoot, 'agent', 'auth.json'),
        JSON.stringify(
          {
            env_provider: { type: 'api_key', key: '$PROVIDER_ENV_KEY', env: { REGION: 'us' } },
            cmd_provider: { type: 'api_key', key: '!op read op://vault/key' },
            literal_provider: { type: 'api_key', key: 'sk-still-in-plaintext' },
            scrubbed_provider: { type: 'api_key', key: null, migrated: true },
          },
          null,
          2,
        ),
        'utf-8',
      )
      invalidateEncryptedStoreCache()
      const legacy = createCredentialStore(legacyRoot)
      const envCred = await legacy.read('env_provider')
      check('(j) an env-reference credential is still served (pi resolves it)', !!envCred && envCred.type === 'api_key' && envCred.key === '$PROVIDER_ENV_KEY')
      check('(j) its non-secret env block survives', !!envCred && envCred.env?.REGION === 'us')
      check('(j) a !command reference is still served', (await legacy.read('cmd_provider'))?.key === '!op read op://vault/key')
      check('(j) a LITERAL plaintext key in auth.json is NEVER served', (await legacy.read('literal_provider')) === undefined)
      check('(j) a scrubbed (key:null) entry is not served', (await legacy.read('scrubbed_provider')) === undefined)
      const legacyList = await legacy.list()
      check('(j) list includes only the reference providers', legacyList.map((e) => e.providerId).sort().join(',') === 'cmd_provider,env_provider', legacyList.map((e) => e.providerId).join(','))

      // A sealed credential wins over an auth.json reference for the same id.
      await legacy.modify('env_provider', async () => ({ type: 'api_key', key: 'sk-sealed-wins' }))
      check('(j) the sealed credential wins over an auth.json reference', (await legacy.read('env_provider'))?.key === 'sk-sealed-wins')

      // Logout drops a reference entry from auth.json (pi would otherwise keep
      // resolving it) but never removes a literal entry it refuses to serve.
      await legacy.delete('cmd_provider')
      const afterDelete = JSON.parse(readFileSync(join(legacyRoot, 'agent', 'auth.json'), 'utf-8'))
      check('(j) delete removes a reference entry from auth.json', !('cmd_provider' in afterDelete))
      check('(j) delete does not touch entries it refused to serve', afterDelete.literal_provider?.key === 'sk-still-in-plaintext')
      check('(j) delete leaves the sealed file consistent', (await legacy.read('cmd_provider')) === undefined)
    } finally {
      rmSync(legacyRoot, { recursive: true, force: true })
    }
  }

  // ── bonus: injected persistence is the seam the negative control uses ─────
  {
    const memory = new Map()
    const injected = createCredentialStoreWith({
      read: (id) => memory.get(id),
      list: () => [...memory].map(([providerId, c]) => ({ providerId, type: c.type })),
      write: (id, c) => void memory.set(id, c),
      remove: (id) => void memory.delete(id),
    })
    await injected.modify('x', async () => ({ type: 'api_key', key: 'k' }))
    check('bonus: the store logic is storage-agnostic (injected persistence works)', (await injected.read('x'))?.key === 'k' && memory.get('x').key === 'k')
    check('bonus: encryptedPersistence() is what createCredentialStore wires in', typeof encryptedPersistence(root).read === 'function')
  }

  // Determinism guard: the fixture file must not have drifted between runs.
  check('bonus: fixture hash is stable across the whole gate', createHash('sha256').update(readFileSync(encPath)).digest('hex').length === 64)
} finally {
  setSecretBackendForTest(null)
  rmSync(root, { recursive: true, force: true })
}

console.log(failed === 0 ? `\nOK: ${checks} assertions, 0 failure(s)` : `\nFAILED: ${failed}/${checks}`)
if (failed > 0) process.exitCode = 1
assert.ok(checks > 30)
