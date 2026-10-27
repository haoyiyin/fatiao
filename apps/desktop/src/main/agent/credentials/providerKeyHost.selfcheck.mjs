#!/usr/bin/env node
/**
 * providerKeyHost.selfcheck — the two host channels the models pack calls (#166).
 *
 * Run: node --import tsx apps/desktop/src/main/agent/credentials/providerKeyHost.selfcheck.mjs
 *
 * These are the replacements for the pack's own `persistApiKey` / `readAuth` /
 * `hasStoredApiKey`, so the important claims are:
 *   (a) saveProviderKey writes the sealed store and NOT plaintext auth.json;
 *   (b) a saved key is readable back through the runtime store (what the run uses);
 *   (c) providerKeyStatus answers a boolean and NEVER a key value;
 *   (d) validation refuses empty ids/keys, oversized keys, and plugin_* providers;
 *   (e) both return a Result envelope (never throw), so the pack's `host.call`
 *       sees `{ok:false,message}` instead of an unhandled rejection;
 *   (f) a rejected save (invalid input) leaves the store untouched.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MAX_PROVIDER_KEY_CHARS, providerKeyStatus, saveProviderKey } from './providerKeyHost.ts'
import { setSecretBackendForTest } from './secretBox'
import { invalidateEncryptedStoreCache, readCredentialSync } from './encryptedStore.ts'
import { migrateAuthJsonToEncryptedSafe } from './migrate.ts'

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

/** Reversible stub cipher (see secretBox.selfcheck for the shape). */
const KEY = 0x11
setSecretBackendForTest({
  available: () => true,
  encrypt: (plain) => {
    const b = Buffer.from(plain, 'utf8')
    const out = Buffer.alloc(b.length)
    for (let i = 0; i < b.length; i++) out[i] = b[i] ^ KEY
    return Buffer.concat([Buffer.from('KXNHOST'), out])
  },
  decrypt: (sealed) => {
    if (sealed.subarray(0, 7).toString('utf8') !== 'KXNHOST') throw new Error('bad magic')
    const body = sealed.subarray(7)
    const out = Buffer.alloc(body.length)
    for (let i = 0; i < body.length; i++) out[i] = body[i] ^ KEY
    return out.toString('utf8')
  },
})

const root = mkdtempSync(join(tmpdir(), 'fatiao-cred-providerkey-'))
const { setModelAuthDataRoot, getCredentialStore } = await import('../modelAuth.ts')

try {
  setModelAuthDataRoot(root)
  invalidateEncryptedStoreCache()
  const authPath = join(root, 'agent', 'auth.json')
  const encPath = join(root, 'agent', 'credentials.enc')

  // ── (a) save writes the SEALED store, not plaintext auth.json ─────────────
  const saved = await saveProviderKey({ providerId: 'custom_abc123', apiKey: 'sk-host-saved-value' })
  check('(a) saveProviderKey succeeds for a custom_ provider', saved.ok === true && saved.value.saved === true, JSON.stringify(saved))
  check('(a) credentials.enc was created', existsSync(encPath))
  check('(a) auth.json was NOT created (no plaintext write path)', !existsSync(authPath))
  check('(a) credentials.enc contains no plaintext key', !readFileSync(encPath, 'utf-8').includes('sk-host-saved-value'))
  check('(a) credentials.enc is 0600 (posix only)', process.platform === 'win32' || (statSync(encPath).mode & 0o777) === 0o600)

  // ── (b) readable back through the store the runs use ──────────────────────
  const cred = readCredentialSync(root, 'custom_abc123')
  check('(b) the sealed credential reads back with the original key', !!cred && cred.type === 'api_key' && cred.key === 'sk-host-saved-value')
  check('(b) the runtime credential store resolves it', getCredentialStore(root).resolveApiKey('custom_abc123') === 'sk-host-saved-value')

  // Overwriting keeps the non-secret env block.
  const store = getCredentialStore(root)
  await store.modify('custom_with_env', async () => ({ type: 'api_key', key: 'sk-first', env: { REGION: 'eu' } }))
  const overwritten = await saveProviderKey({ providerId: 'custom_with_env', apiKey: 'sk-second' })
  check('(b) overwriting a key keeps the non-secret env block', overwritten.ok === true && readCredentialSync(root, 'custom_with_env')?.env?.REGION === 'eu')
  check('(b) overwriting replaces the key', readCredentialSync(root, 'custom_with_env')?.key === 'sk-second')

  // ── (c) status is a boolean, never a value ───────────────────────────────
  const status = await providerKeyStatus({ providerId: 'custom_abc123' })
  check('(c) providerKeyStatus reports hasKey true', status.ok === true && status.value.hasKey === true, JSON.stringify(status))
  check('(c) providerKeyStatus carries no key value', !JSON.stringify(status).includes('sk-host-saved-value'))
  check('(c) providerKeyStatus keys are exactly {hasKey}', status.ok === true && Object.keys(status.value).join(',') === 'hasKey')
  const missing = await providerKeyStatus({ providerId: 'custom_never_set' })
  check('(c) an unset provider reports hasKey false', missing.ok === true && missing.value.hasKey === false)

  // ── (d) validation ────────────────────────────────────────────────────────
  const emptyId = await saveProviderKey({ providerId: '', apiKey: 'k' })
  check('(d) empty providerId rejected', emptyId.ok === false && /providerId required/.test(emptyId.message))
  const emptyKey = await saveProviderKey({ providerId: 'custom_x', apiKey: '   ' })
  check('(d) blank apiKey rejected', emptyKey.ok === false && /apiKey required/.test(emptyKey.message))
  const huge = await saveProviderKey({ providerId: 'custom_x', apiKey: 'k'.repeat(MAX_PROVIDER_KEY_CHARS + 1) })
  check('(d) oversized apiKey rejected', huge.ok === false && /at most/.test(huge.message))
  const plugin = await saveProviderKey({ providerId: 'plugin_evil', apiKey: 'k' })
  check(
    '(d) plugin_ provider rejected without a caller slug',
    plugin.ok === false && /may only write their own key/.test(plugin.message),
    JSON.stringify(plugin),
  )
  const pluginOther = await saveProviderKey({ providerId: 'plugin_evil', apiKey: 'k' }, 'good')
  check(
    '(d) plugin_ provider rejected for ANOTHER pack\'s slug',
    pluginOther.ok === false && /may only write their own key/.test(pluginOther.message),
    JSON.stringify(pluginOther),
  )
  const pluginPrefix = await saveProviderKey({ providerId: 'plugin_evil-2', apiKey: 'k' }, 'evil')
  check(
    '(d) a slug is not a PREFIX match (plugin_evil-2 ≠ plugin_evil)',
    pluginPrefix.ok === false && /may only write their own key/.test(pluginPrefix.message),
  )
  const badId = await saveProviderKey({ providerId: 'bad id with spaces', apiKey: 'k' })
  check('(d) malformed providerId rejected', badId.ok === false && /not a valid provider id/.test(badId.message))
  const junk = await saveProviderKey('not-an-object')
  check('(d) non-object args rejected without throwing', junk.ok === false && typeof junk.message === 'string')
  const statusJunk = await providerKeyStatus(undefined)
  check('(d) providerKeyStatus(undefined) rejected without throwing', statusJunk.ok === false)

  // ── (f) a rejected save leaves the store untouched ────────────────────────
  const before = readFileSync(encPath, 'utf-8')
  await saveProviderKey({ providerId: 'plugin_evil', apiKey: 'sk-must-not-land' })
  await saveProviderKey({ providerId: 'custom_x', apiKey: '' })
  check('(f) rejected saves did not change credentials.enc', readFileSync(encPath, 'utf-8') === before)
  check('(f) rejected saves never created an auth.json', !existsSync(authPath))

  // ── (g) the clear half of saveProviderKey (used when a custom model is removed) ──
  {
    const provider = 'custom_clear_me'
    await saveProviderKey({ providerId: provider, apiKey: 'sk-to-be-cleared' })
    check('(g) the clear fixture was stored first', (await providerKeyStatus({ providerId: provider })).value.hasKey === true)
    const cleared = await saveProviderKey({ providerId: provider, clear: true })
    check('(g) saveProviderKey(clear:true) succeeds', cleared.ok === true && cleared.value.cleared === true, JSON.stringify(cleared))
    check('(g) the credential is gone', (await providerKeyStatus({ providerId: provider })).value.hasKey === false)
    check(
      '(g) clearing never returns a key value',
      !JSON.stringify(cleared).includes('sk-to-be-cleared'),
    )
    const encAfterClear = readFileSync(encPath, 'utf-8')
    check('(g) clearing leaves no plaintext in credentials.enc', !encAfterClear.includes('sk-to-be-cleared'))
    check('(g) clearing a provider that has no key is a quiet success', (await saveProviderKey({ providerId: 'custom_never_set', clear: true })).ok === true)
    check('(g) clearing still rejects plugin_ providers without the caller slug', (await saveProviderKey({ providerId: 'plugin_x', clear: true })).ok === false)
  }

  // ── (h) slug-bound plugin_* keys (provider-plugin-split §3.4) ────────────
  // A provider pack's key lives in the SAME sealed store the runtimes read. The
  // boundary is the service: `plugin_<callerSlug>` and nothing else.
  {
    const own = await saveProviderKey({ providerId: 'plugin_mypack', apiKey: 'sk-plugin-own' }, 'mypack')
    check('(h) saveProviderKey accepts the caller\'s own plugin_ provider', own.ok === true && own.value.saved === true, JSON.stringify(own))
    check(
      '(h) the sealed credential reads back through the runtime store',
      getCredentialStore(root).resolveApiKey('plugin_mypack') === 'sk-plugin-own',
    )
    check('(h) no plaintext landed in auth.json', !existsSync(authPath))
    const ownStatus = await providerKeyStatus({ providerId: 'plugin_mypack' }, 'mypack')
    check('(h) providerKeyStatus works for the caller\'s own plugin_ provider', ownStatus.ok === true && ownStatus.value.hasKey === true)
    check('(h) providerKeyStatus still carries no key value', !JSON.stringify(ownStatus).includes('sk-plugin-own'))
    const foreignStatus = await providerKeyStatus({ providerId: 'plugin_mypack' }, 'otherpack')
    check(
      '(h) another pack cannot even read the status of that provider',
      foreignStatus.ok === false && /may only write their own key/.test(foreignStatus.message),
    )
    const noSlugStatus = await providerKeyStatus({ providerId: 'plugin_mypack' })
    check('(h) status without a caller slug is refused', noSlugStatus.ok === false)

    const encBefore = readFileSync(encPath, 'utf-8')
    const stolen = await saveProviderKey({ providerId: 'plugin_mypack', apiKey: 'sk-stolen' }, 'otherpack')
    check('(h) a foreign write is refused', stolen.ok === false)
    check(
      '(h) a refused foreign write changes no credential',
      readFileSync(encPath, 'utf-8') === encBefore &&
        getCredentialStore(root).resolveApiKey('plugin_mypack') === 'sk-plugin-own',
    )

    const cleared = await saveProviderKey({ providerId: 'plugin_mypack', clear: true }, 'mypack')
    check('(h) the caller can clear its own plugin_ key', cleared.ok === true && cleared.value.cleared === true)
    check('(h) the plugin_ key is gone', getCredentialStore(root).resolveApiKey('plugin_mypack') === undefined)
    check(
      '(h) a foreign clear is refused',
      (await saveProviderKey({ providerId: 'plugin_other', clear: true }, 'mypack')).ok === false,
    )

    // Non-plugin ids keep today's behaviour exactly — the caller slug is ignored.
    const customWithSlug = await saveProviderKey({ providerId: 'custom_with_slug', apiKey: 'sk-custom' }, 'anypack')
    check('(h) non-plugin ids still work when a caller slug is present', customWithSlug.ok === true)
    check(
      '(h) non-plugin status ignores the caller slug',
      (await providerKeyStatus({ providerId: 'custom_with_slug' }, 'anypack')).value.hasKey === true,
    )
  }

  // ── bonus: the migration boot call is idempotent + non-throwing ───────────
  const boot1 = migrateAuthJsonToEncryptedSafe(root)
  const encStamp = readFileSync(encPath, 'utf-8')
  const boot2 = migrateAuthJsonToEncryptedSafe(root)
  check('bonus: repeated boot migration is a no-op', boot1.noop === true && boot2.noop === true)
  check('bonus: boot migration did not rewrite credentials.enc', readFileSync(encPath, 'utf-8') === encStamp)
} finally {
  setSecretBackendForTest(null)
  rmSync(root, { recursive: true, force: true })
}

console.log(failed === 0 ? `\nOK: ${checks} assertions, 0 failure(s)` : `\nFAILED: ${failed}/${checks}`)
if (failed > 0) process.exitCode = 1
assert.ok(checks > 20)
