#!/usr/bin/env node
/**
 * migrate.selfcheck — #166 auth.json → credentials.enc migration gates.
 *
 * Run: node apps/desktop/src/main/agent/credentials/migrate.selfcheck.mjs
 *
 * Plain node, no electron (the crypto backend is injected). This is the gate the
 * parent's negative control mutates: making `credentialStore.read` read plaintext
 * auth.json must turn NEG-AUTHJSON-CLEAN red (see the `migration leaves no
 * plaintext key…` assertion block).
 *
 * Pinned here (spec §2, "门" 2):
 *   1. a hand-written auth.json with a plaintext key migrates: the sealed store
 *      reads back the ORIGINAL key;
 *   2. auth.json's `key` becomes null and `migrated:true`, while `env` and any
 *      unknown sibling field survive;
 *   3. a SECOND run is byte-identical on BOTH files (idempotency);
 *   4. an atomic-write failure leaves auth.json BYTE-IDENTICAL (no half-migration);
 *   5. the file is never deleted — even when every secret moved;
 *   6. auth.json itself contains no plaintext key after the run (NEG-AUTHJSON-CLEAN);
 *   7. env-reference keys (`$VAR`, `!cmd`) are left alone (they are not secrets at
 *      rest) and oauth credentials migrate too;
 *   8. corrupt auth.json / missing file / empty root are no-ops, never throws.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// NOTE: extensionless on purpose — `encryptedStore.ts`/`migrate.ts` import
// `'./secretBox'`, and under `node --import tsx` `'./secretBox'` and
// `'./secretBox.ts'` resolve to DIFFERENT module instances. Importing the `.ts`
// specifier here would inject the test backend into an instance production code
// never touches, so every gate below would silently exercise the plaintext
// fallback path and still pass.
import { setSecretBackendForTest, encodeEnvelope, decodeEnvelope, isPlaintextFallbackBlob, TAG_PLAINTEXT, TAG_SEALED } from './secretBox'
import { deleteCredentialSync, readCredentialSync, readCredentialsFile, credentialsFileExists, invalidateEncryptedStoreCache } from './encryptedStore.ts'
import { createCredentialStore } from './credentialStore.ts'
import {
  migrateAuthJsonToEncrypted,
  migrateAuthJsonToEncryptedSafe,
  resealFallbackCredentials,
  setMigrationWriteFailureForTest,
  setMigrationReadBackMangleForTest,
  setMigrationAuthRewriteFailureForTest,
} from './migrate.ts'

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

/** Deterministic reversible cipher (same shape as the secretBox gate). */
const KEY = 0x33
setSecretBackendForTest({
  available: () => true,
  encrypt: (plain) => {
    const b = Buffer.from(plain, 'utf8')
    const out = Buffer.alloc(b.length)
    for (let i = 0; i < b.length; i++) out[i] = b[i] ^ KEY
    return Buffer.concat([Buffer.from('MAGIC01'), out])
  },
  decrypt: (sealed) => {
    if (sealed.subarray(0, 7).toString('utf8') !== 'MAGIC01') throw new Error('bad magic')
    const body = sealed.subarray(7)
    const out = Buffer.alloc(body.length)
    for (let i = 0; i < body.length; i++) out[i] = body[i] ^ KEY
    return out.toString('utf8')
  },
})

const sha256 = (p) => (existsSync(p) ? createHash('sha256').update(readFileSync(p)).digest('hex') : '<missing>')
const readJson = (p) => JSON.parse(readFileSync(p, 'utf-8'))

const root = mkdtempSync(join(tmpdir(), 'fatiao-cred-migrate-'))
const authPath = join(root, 'agent', 'auth.json')
const encPath = join(root, 'agent', 'credentials.enc')

try {
  mkdirSync(join(root, 'agent'), { recursive: true })
  const ORIGINAL_KEY = 'sk-plaintext-0123456789abcdef'
  const OAUTH_REFRESH = 'refresh-token-secret'
  writeFileSync(
    authPath,
    JSON.stringify(
      {
        anthropic: {
          type: 'api_key',
          key: ORIGINAL_KEY,
          env: { CLOUDFLARE_ACCOUNT_ID: 'acct-123', CLOUDFLARE_GATEWAY_ID: 'gw-9' },
        },
        'openai-codex': {
          type: 'oauth',
          refresh: OAUTH_REFRESH,
          access: 'access-token-secret',
          expires: 1234567890,
          accountId: 'acct-oauth',
        },
        local_ollama: { type: 'api_key', key: '$OLLAMA_KEY' },
        shell_key: { type: 'api_key', key: '!op read op://vault/key' },
        already_migrated: { type: 'api_key', key: null, migrated: true },
      },
      null,
      2,
    ),
    { encoding: 'utf-8', mode: 0o600 },
  )
  invalidateEncryptedStoreCache()

  const authBefore = sha256(authPath)

  // ── 1+2: the migration itself ─────────────────────────────────────────────
  const res = migrateAuthJsonToEncrypted(root)
  check('1. migration reports the two real secrets as migrated', res.migrated.sort().join(',') === 'anthropic,openai-codex', JSON.stringify(res))
  check('1. migration rewrote auth.json', res.rewroteAuthJson === true && res.noop === false)
  check('1. migration did not abort', res.aborted === undefined && res.failed.length === 0, JSON.stringify(res.failed))
  check('1. sealed store file exists', credentialsFileExists(root) && existsSync(encPath))
  check('1. env-reference + !command credentials are skipped (not secrets at rest)', res.skipped.includes('local_ollama') && res.skipped.includes('shell_key'))

  const sealed = readCredentialSync(root, 'anthropic')
  check('1. sealed store reads back the ORIGINAL api key', !!sealed && sealed.type === 'api_key' && sealed.key === ORIGINAL_KEY, JSON.stringify(sealed))
  check(
    '2. env survives inside the sealed credential',
    !!sealed && sealed.env && sealed.env['CLOUDFLARE_ACCOUNT_ID'] === 'acct-123' && sealed.env['CLOUDFLARE_GATEWAY_ID'] === 'gw-9',
  )
  const sealedOauth = readCredentialSync(root, 'openai-codex')
  check(
    '1. oauth credential migrated (refresh/access/expires/extra field intact)',
    !!sealedOauth &&
      sealedOauth.type === 'oauth' &&
      sealedOauth.refresh === OAUTH_REFRESH &&
      sealedOauth.access === 'access-token-secret' &&
      sealedOauth.expires === 1234567890 &&
      sealedOauth.accountId === 'acct-oauth',
  )

  const authAfter = readJson(authPath)
  check(
    '2. auth.json api_key entry scrubbed (key:null + migrated:true)',
    authAfter.anthropic?.type === 'api_key' && authAfter.anthropic.key === null && authAfter.anthropic.migrated === true,
  )
  check('2. auth.json keeps the non-secret env block', JSON.stringify(authAfter.anthropic.env) === JSON.stringify({ CLOUDFLARE_ACCOUNT_ID: 'acct-123', CLOUDFLARE_GATEWAY_ID: 'gw-9' }))
  check('2. auth.json oauth entry carries no refresh/access', !('refresh' in authAfter['openai-codex']) && !('access' in authAfter['openai-codex']), JSON.stringify(authAfter['openai-codex']))
  check('2. auth.json oauth entry keeps the non-secret extras', authAfter['openai-codex'].expires === 1234567890 && authAfter['openai-codex'].accountId === 'acct-oauth')
  check(
    '2. auth.json still lists every provider (migration scrubs entries, never removes them)',
    ['anthropic', 'openai-codex', 'local_ollama', 'shell_key', 'already_migrated'].every((id) => id in authAfter),
    Object.keys(authAfter).join(','),
  )
  check('5. auth.json file was NOT deleted', existsSync(authPath))
  check('5. auth.json is 0600 (posix only)', process.platform === 'win32' || (statSync(authPath).mode & 0o777) === 0o600)
  check('5. credentials.enc is 0600 (posix only)', process.platform === 'win32' || (statSync(encPath).mode & 0o777) === 0o600)

  // ── 6: NEG-AUTHJSON-CLEAN — the negative-control assertion ────────────────
  // The parent's negative control mutates `credentialStore.read` to read the
  // plaintext auth.json directly. Two assertions below are the tripwire:
  //   (ii) is the direct one — the store must SOURCE secrets from credentials.enc.
  //   (i)  catches a revert of the write/scrub path.
  {
    const rawAuth = readFileSync(authPath, 'utf-8')
    check('6. NEG-AUTHJSON-CLEAN: auth.json has no plaintext key', !rawAuth.includes(ORIGINAL_KEY), 'auth.json still contains the api key in clear')
    check('6. NEG-AUTHJSON-CLEAN: auth.json has no plaintext oauth refresh token', !rawAuth.includes(OAUTH_REFRESH), 'auth.json still contains the refresh token in clear')
    check('6. NEG-AUTHJSON-CLEAN: auth.json has no plaintext oauth access token', !rawAuth.includes('access-token-secret'))
    const rawEnc = readFileSync(encPath, 'utf-8')
    check('6. NEG-AUTHJSON-CLEAN: credentials.enc holds no plaintext key either', !rawEnc.includes(ORIGINAL_KEY))
    check('6. the migration actually changed auth.json bytes', sha256(authPath) !== authBefore)

    // (ii) Store-vs-file sourcing. Plant a DECOY plaintext key in auth.json
    // (exactly what the pre-#166 world had) WITHOUT re-running the migration,
    // then ask the credential store for the credential. A store that reads the
    // sealed file answers with the real key; a store mutated back to "read
    // auth.json plaintext" answers with the decoy and turns this RED.
    const DECOY = 'sk-DECOY-plaintext-authjson-must-not-be-read'
    const planted = JSON.parse(rawAuth)
    planted.anthropic = {
      type: 'api_key',
      key: DECOY,
      env: { CLOUDFLARE_ACCOUNT_ID: 'acct-123', CLOUDFLARE_GATEWAY_ID: 'gw-9' },
    }
    writeFileSync(authPath, JSON.stringify(planted, null, 2), { encoding: 'utf-8', mode: 0o600 })
    invalidateEncryptedStoreCache()
    const store = createCredentialStore(root)
    const viaStore = await store.read('anthropic')
    check(
      '6. NEG-AUTHJSON-CLEAN: store resolves the key from credentials.enc, not from plaintext auth.json',
      !!viaStore && viaStore.type === 'api_key' && viaStore.key === ORIGINAL_KEY,
      `got ${JSON.stringify(viaStore)}`,
    )
    check('6. NEG-AUTHJSON-CLEAN: the planted plaintext decoy is never surfaced', !!viaStore && viaStore.key !== DECOY)
    check('6. the effective credential still resolves after migration (data really moved)', readCredentialSync(root, 'anthropic')?.key === ORIGINAL_KEY)

    // Restore the migrated state for the idempotency block below: the sealed
    // entry still holds the ORIGINAL key, and auth.json goes back to scrubbed.
    // (Do it by hand: re-running the migration would legitimately absorb the
    // planted plaintext key, which is not what this block is testing.)
    planted.anthropic = { type: 'api_key', key: null, migrated: true, env: planted.anthropic.env }
    writeFileSync(authPath, JSON.stringify(planted, null, 2), { encoding: 'utf-8', mode: 0o600 })
    invalidateEncryptedStoreCache()
  }

  // ── 3: idempotency — a second run must not change a single byte ───────────
  {
    const authStamp = sha256(authPath)
    const encStamp = sha256(encPath)
    const again = migrateAuthJsonToEncrypted(root)
    check('3. second run is a no-op', again.noop === true && again.migrated.length === 0 && again.rewroteAuthJson === false)
    check('3. second run leaves auth.json byte-identical', sha256(authPath) === authStamp)
    check('3. second run leaves credentials.enc byte-identical', sha256(encPath) === encStamp)
    const third = migrateAuthJsonToEncrypted(root)
    check('3. third run still a no-op (stable)', third.noop === true && sha256(authPath) === authStamp && sha256(encPath) === encStamp)
  }

  // ── 4: atomic-write failure leaves auth.json untouched ────────────────────
  {
    const failRoot = mkdtempSync(join(tmpdir(), 'fatiao-cred-migrate-fail-'))
    try {
      mkdirSync(join(failRoot, 'agent'), { recursive: true })
      const failAuth = join(failRoot, 'agent', 'auth.json')
      writeFileSync(failAuth, JSON.stringify({ acme: { type: 'api_key', key: 'sk-must-survive', env: { R: '1' } } }, null, 2), {
        encoding: 'utf-8',
        mode: 0o600,
      })
      const before = sha256(failAuth)
      invalidateEncryptedStoreCache()

      setMigrationWriteFailureForTest(true)
      let threw = false
      let failure
      try {
        failure = migrateAuthJsonToEncrypted(failRoot)
      } catch {
        threw = true
      } finally {
        setMigrationWriteFailureForTest(false)
      }
      check('4. simulated encrypted-write failure does not throw', threw === false)
      check('4. failure reports an abort + a per-provider failure', !!failure && !!failure.aborted && failure.failed.length === 1, JSON.stringify(failure))
      check('4. failure leaves auth.json BYTE-IDENTICAL', sha256(failAuth) === before, 'auth.json was rewritten despite a failed sealed write')
      check('4. failure did not claim the credential migrated', failure.migrated.length === 0)
      check('4. failure leaves the plaintext in place (nothing lost)', readJson(failAuth).acme.key === 'sk-must-survive')

      // A keyring that silently MANGLES the payload on the way back is caught by
      // the read-back verification: the write "succeeded", so without that check
      // the secret would be lost AND auth.json would be scrubbed.
      setMigrationReadBackMangleForTest(true)
      let mangle
      try {
        mangle = migrateAuthJsonToEncrypted(failRoot)
      } finally {
        setMigrationReadBackMangleForTest(false)
      }
      check('4a. a mangled read-back aborts the migration', !!mangle && mangle.migrated.length === 0)
      check(
        '4a. a mangled read-back leaves auth.json BYTE-IDENTICAL (secret never lost)',
        sha256(failAuth) === before,
        'auth.json was scrubbed even though the sealed copy did not read back',
      )
      check(
        '4a. a mangled read-back is reported as a failure, not a success',
        !!mangle && mangle.failed.length === 1 && /read-back verification failed/.test(mangle.failed[0].reason),
        JSON.stringify(mangle?.failed),
      )
      // Reset the sealed entry the mangle seam wrote, so 4b starts from the
      // "plaintext only" state it asserts on.
      deleteCredentialSync(failRoot, 'acme')
      invalidateEncryptedStoreCache()

      // Same guarantee when the auth.json rewrite itself fails (sealed write OK).
      const before2 = sha256(failAuth)
      invalidateEncryptedStoreCache()
      setMigrationAuthRewriteFailureForTest(true)
      let failure2
      try {
        failure2 = migrateAuthJsonToEncrypted(failRoot)
      } finally {
        setMigrationAuthRewriteFailureForTest(false)
      }
      check('4b. auth.json-rewrite failure reports an abort', !!failure2 && !!failure2.aborted, JSON.stringify(failure2))
      check('4b. auth.json-rewrite failure leaves auth.json BYTE-IDENTICAL', sha256(failAuth) === before2)
      check('4b. no stray .tmp- file is left behind', !readdirHasTmp(join(failRoot, 'agent')))

      // And the next (healthy) run still migrates — the failure was retryable.
      const recovered = migrateAuthJsonToEncrypted(failRoot)
      check('4c. a later run recovers and migrates', recovered.migrated.join(',') === 'acme' && readJson(failAuth).acme.key === null)
    } finally {
      rmSync(failRoot, { recursive: true, force: true })
    }
  }

  // ── 7: env references + oauth edge cases are already covered above ────────
  check('7. env-reference key left verbatim in auth.json', readJson(authPath).local_ollama.key === '$OLLAMA_KEY')
  check('7. command-reference key left verbatim in auth.json', readJson(authPath).shell_key.key === '!op read op://vault/key')
  check('7. already-migrated entry untouched', readJson(authPath).already_migrated.migrated === true && readJson(authPath).already_migrated.key === null)

  // ── 8: tolerant no-ops ────────────────────────────────────────────────────
  {
    const emptyRoot = mkdtempSync(join(tmpdir(), 'fatiao-cred-migrate-empty-'))
    try {
      let threw = false
      let r
      try {
        r = migrateAuthJsonToEncrypted(emptyRoot)
      } catch {
        threw = true
      }
      check('8. missing auth.json → no-op, no throw, no file created', threw === false && r.noop === true && !existsSync(join(emptyRoot, 'agent', 'auth.json')))

      mkdirSync(join(emptyRoot, 'agent'), { recursive: true })
      writeFileSync(join(emptyRoot, 'agent', 'auth.json'), '{ this is not json', 'utf-8')
      const brokenStamp = sha256(join(emptyRoot, 'agent', 'auth.json'))
      let threw2 = false
      let r2
      try {
        r2 = migrateAuthJsonToEncrypted(emptyRoot)
      } catch {
        threw2 = true
      }
      check('8. corrupt auth.json → no-op, no throw', threw2 === false && r2.noop === true)
      check('8. corrupt auth.json is left byte-identical (never destroyed)', sha256(join(emptyRoot, 'agent', 'auth.json')) === brokenStamp)
      check('8. empty root string → aborted, no throw', migrateAuthJsonToEncrypted('').aborted === 'no data root')
    } finally {
      rmSync(emptyRoot, { recursive: true, force: true })
    }
  }

  // No temp files left behind in the live fixture either.
  check('9. no .tmp- files left in agent/', !readdirHasTmp(join(root, 'agent')))
} finally {
  setSecretBackendForTest(null)
  rmSync(root, { recursive: true, force: true })
}

// Deterministic "sealed" backend, reused by gates 10 and 11.
const sealedBackend = {
  available: () => true,
  encrypt: (plain) => {
    const b = Buffer.from(plain, 'utf8')
    const out = Buffer.alloc(b.length)
    for (let i = 0; i < b.length; i++) out[i] = b[i] ^ KEY
    return Buffer.concat([Buffer.from('MAGIC01'), out])
  },
  decrypt: (sealed) => {
    if (sealed.subarray(0, 7).toString('utf8') !== 'MAGIC01') throw new Error('bad magic')
    const body = sealed.subarray(7)
    const out = Buffer.alloc(body.length)
    for (let i = 0; i < body.length; i++) out[i] = body[i] ^ KEY
    return out.toString('utf8')
  },
}

// ── 10. No OS keyring → refuse to migrate (NEG: silent plaintext-into-.enc) ──
// A plaintext-fallback blob is base64 of the same secret, so scrubbing auth.json
// around it would leave just as much plaintext on disk while claiming the key is
// sealed. The migration must abort and touch NEITHER file.
{
  const root = mkdtempSync(join(tmpdir(), 'fatiao-mig-nokeyring-'))
  try {
    mkdirSync(join(root, 'agent'), { recursive: true })
    const PLAIN = 'sk-LIVE-FALLBACK-MUST-NOT-MOVE-2f19'
    writeFileSync(join(root, 'agent', 'auth.json'), JSON.stringify({ p1: { type: 'api_key', key: PLAIN } }, null, 2), 'utf-8')
    const authBefore = sha256(join(root, 'agent', 'auth.json'))

    setSecretBackendForTest({
      available: () => false,
      encrypt: () => {
        throw new Error('must not be called when available() is false')
      },
      decrypt: () => {
        throw new Error('must not be called when available() is false')
      },
    })
    invalidateEncryptedStoreCache()

    const r = migrateAuthJsonToEncrypted(root)
    check('10. no keyring → migration aborts', typeof r.aborted === 'string' && r.aborted.length > 0, r.aborted)
    check('10. nothing reported as migrated', r.migrated.length === 0)
    check('10. auth.json left BYTE-IDENTICAL (key still usable)', sha256(join(root, 'agent', 'auth.json')) === authBefore)
    check('10. auth.json still holds the plaintext key', readFileSync(join(root, 'agent', 'auth.json'), 'utf-8').includes(PLAIN))
    check('10. credentials.enc holds no copy of it', !readFileSync(join(root, 'agent', 'credentials.enc'), 'utf-8').includes(PLAIN))
    check('10. no .tmp- files left in agent/', !readdirHasTmp(join(root, 'agent')))

    // A later boot with a working keyring must still migrate (the retry path).
    setSecretBackendForTest(sealedBackend)
    invalidateEncryptedStoreCache()
    const r2 = migrateAuthJsonToEncrypted(root)
    check('10. with a keyring the retry DOES migrate', r2.migrated.includes('p1'), JSON.stringify(r2))
    check('10. and only then is auth.json scrubbed', JSON.parse(readFileSync(join(root, 'agent', 'auth.json'), 'utf-8')).p1.key === null)
    check('10. the sealed copy reads back', readCredentialSync(root, 'p1').key === PLAIN)
  } finally {
    setSecretBackendForTest(null)
    rmSync(root, { recursive: true, force: true })
  }
}

// ── 11. Heal a data root an OLDER build already damaged ──────────────────────
// Such a build scrubbed auth.json and left the secret in credentials.enc as a
// plaintext-fallback blob. The migration never revisits those entries, so the
// re-seal pass is the only path back to "no plaintext on disk".
{
  const root = mkdtempSync(join(tmpdir(), 'fatiao-mig-heal-'))
  try {
    mkdirSync(join(root, 'agent'), { recursive: true })
    const PLAIN = 'sk-OLD-BUILD-LEFT-THIS-6b04'
    // Legacy state: auth.json already scrubbed, .enc holds the base64 plaintext.
    writeFileSync(join(root, 'agent', 'auth.json'), JSON.stringify({ p1: { type: 'api_key', key: null, migrated: true } }, null, 2), 'utf-8')
    const fallbackBlob = encodeEnvelope(Buffer.from(JSON.stringify({ type: 'api_key', key: PLAIN }), 'utf8'), TAG_PLAINTEXT)
    writeFileSync(join(root, 'agent', 'credentials.enc'), JSON.stringify({ v: 1, items: { p1: { type: 'api_key', blob: fallbackBlob } } }, null, 2), 'utf-8')
    invalidateEncryptedStoreCache()
    check(
      '11. the damaged state really does hold the plaintext',
      Buffer.from(fallbackBlob.slice(3), 'base64').subarray(1).toString('utf8').includes(PLAIN),
    )

    // 11a. with no keyring, the heal pass must leave the file byte-identical.
    setSecretBackendForTest({ available: () => false, encrypt: () => Buffer.from('x'), decrypt: (b) => b.toString('utf8') })
    invalidateEncryptedStoreCache()
    const before = sha256(join(root, 'agent', 'credentials.enc'))
    const none = resealFallbackCredentials(root)
    check('11. no keyring → nothing re-sealed', none.length === 0, JSON.stringify(none))
    check('11. no keyring → file byte-identical', sha256(join(root, 'agent', 'credentials.enc')) === before)

    // 11b. once a keyring exists the entry is upgraded and still readable.
    setSecretBackendForTest(sealedBackend)
    invalidateEncryptedStoreCache()
    const healed = resealFallbackCredentials(root)
    check('11. keyring → the damaged entry is re-sealed', healed.includes('p1'), JSON.stringify(healed))
    const blob = readCredentialsFile(root).items.p1.blob
    check('11. the stored blob is now sealed', !isPlaintextFallbackBlob(blob) && decodeEnvelope(blob).tag === TAG_SEALED)
    check('11. credentials.enc holds no plaintext any more', !readFileSync(join(root, 'agent', 'credentials.enc'), 'utf-8').includes(PLAIN))
    check('11. the key still reads back', readCredentialSync(root, 'p1').key === PLAIN)
    check('11. auth.json is untouched by the heal pass', JSON.parse(readFileSync(join(root, 'agent', 'auth.json'), 'utf-8')).p1.key === null)
    check('11. healing is idempotent', resealFallbackCredentials(root).length === 0)
    check('11. the host wrapper does not throw', typeof migrateAuthJsonToEncryptedSafe(root) === 'object')
  } finally {
    setSecretBackendForTest(null)
    rmSync(root, { recursive: true, force: true })
  }
}

function readdirHasTmp(dir) {
  try {
    return readdirSync(dir).some((n) => n.includes('.tmp-'))
  } catch {
    return false
  }
}

console.log(failed === 0 ? `\nOK: ${checks} assertions, 0 failure(s)` : `\nFAILED: ${failed}/${checks}`)
if (failed > 0) process.exitCode = 1
assert.ok(checks > 25)
