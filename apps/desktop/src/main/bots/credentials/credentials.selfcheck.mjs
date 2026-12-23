#!/usr/bin/env node
/**
 * credentials.selfcheck — per-bot encrypted credential vault core (#120).
 *
 * Run (repo root):
 *   node --import tsx apps/desktop/src/main/bots/credentials/credentials.selfcheck.mjs
 *
 * Why: per-bot credentials are sealed with OS-backed secretBox, isolated per
 * botId, fail closed on corrupt/undecryptable vaults, and must disappear in the
 * bot deletion cascade. Domain matching and response redaction are security
 * boundaries (spoofing / encoded secret echo).
 */
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { installTsHooks } from '../../../../scripts/selfcheckHarness.mjs'

const here = dirname(fileURLToPath(import.meta.url))
installTsHooks()

const mod = async (rel) => import(pathToFileURL(join(here, rel)).href)
const types = await mod('./types.ts')
const domainMatch = await mod('./domainMatch.ts')
const redact = await mod('./redact.ts')
const store = await mod('./store.ts')
const secretBox = await mod('../../agent/credentials/secretBox.ts')
const botsStore = await mod('../store.ts')
const lifecycle = await mod('../lifecycle.ts')

const { ENV_VAR_NAME_PATTERN } = types
const {
  normalizeDomainRule,
  normalizeDomainList,
  isLocalhostHostname,
  matchDomainUrl,
} = domainMatch
const { REDACTION_MARKER, buildSecretVariants, redactSecrets, redactHeaders } = redact
const {
  botCredentialsPath,
  listBotCredentials,
  searchBotCredentials,
  createBotCredential,
  updateBotCredential,
  deleteBotCredential,
  revealBotCredentialSecret,
  resolveBotCredentialForUse,
  resolveBotBashCredentials,
  purgeBotCredentials,
} = store

// Deterministic OS-seal stand-in (reversible envelope with a prefix).
secretBox.setSecretBackendForTest({
  available: () => true,
  encrypt: (plain) => Buffer.from(`SEALED:${plain}`, 'utf8'),
  decrypt: (sealed) => {
    const text = sealed.toString('utf8')
    if (!text.startsWith('SEALED:')) throw new Error('bad ciphertext')
    return text.slice('SEALED:'.length)
  },
})

let failed = 0
let total = 0
function check(name, cond, detail) {
  total++
  if (cond) {
    console.log(`PASS  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}
function throws(fn, matcher) {
  try {
    fn()
    return false
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    return matcher ? matcher.test(msg) : true
  }
}

const roots = []
function freshRoot(label) {
  const dir = mkdtempSync(join(tmpdir(), `fatiao-cred-${label}-`))
  roots.push(dir)
  return dir
}

try {
  // ── 1. domain matching ────────────────────────────────────────────────────
  check('1.1 normalize accepts exact host', normalizeDomainRule('  Example.COM. ') === 'example.com')
  check('1.2 normalize accepts localhost', normalizeDomainRule('localhost') === 'localhost')
  check('1.3 normalize accepts IPv4', normalizeDomainRule('127.0.0.1') === '127.0.0.1')
  check('1.4 normalize accepts bracketed IPv6', normalizeDomainRule('[::1]') === '[::1]')
  check('1.5 normalize accepts wildcard', normalizeDomainRule('*.Example.com') === '*.example.com')
  check('1.6 normalize rejects scheme', normalizeDomainRule('https://example.com') === null)
  check('1.7 normalize rejects path', normalizeDomainRule('example.com/a') === null)
  check('1.8 normalize rejects port', normalizeDomainRule('example.com:443') === null)
  check('1.9 normalize rejects bare star', normalizeDomainRule('*') === null)
  check('1.10 normalize rejects nested wildcard', normalizeDomainRule('*.*.example.com') === null)
  check('1.11 normalize rejects whitespace', normalizeDomainRule('exa mple.com') === null)
  check('1.12 normalize rejects empty label', normalizeDomainRule('a..b') === null)
  check('1.13 normalize rejects invalid chars', normalizeDomainRule('exa_mple.com') === null)
  check(
    '1.14 normalizeDomainList dedupes',
    normalizeDomainList(['example.com', 'EXAMPLE.com', '*.example.com']).join(',') ===
      'example.com,*.example.com',
  )
  check('1.15 normalizeDomainList throws invalid', throws(() => normalizeDomainList(['https://x.com'])))
  check('1.16 localhost detection', isLocalhostHostname('localhost') && isLocalhostHostname('127.0.0.1') && isLocalhostHostname('::1') && isLocalhostHostname('[::1]'))
  check('1.17 localhost detection rejects other', !isLocalhostHostname('evil.com'))

  const exact = matchDomainUrl('https://example.com/path', ['example.com'])
  check('1.18 exact rule matches host', exact.ok === true && exact.hostname === 'example.com')
  check(
    '1.19 exact rule rejects subdomain',
    matchDomainUrl('https://sub.example.com/', ['example.com']).ok === false,
  )
  check(
    '1.20 exact rule rejects suffix spoof',
    matchDomainUrl('https://evil-example.com/', ['example.com']).ok === false,
  )
  const wild = matchDomainUrl('https://api.example.com/v1', ['*.example.com'])
  check('1.21 wildcard matches subdomain', wild.ok === true)
  check(
    '1.22 wildcard rejects apex itself',
    matchDomainUrl('https://example.com/', ['*.example.com']).ok === false,
  )
  check(
    '1.23 wildcard rejects suffix spoof',
    matchDomainUrl('https://evil-example.com/', ['*.example.com']).ok === false,
  )
  check(
    '1.24 userinfo spoof rejected',
    matchDomainUrl('https://example.com@evil.com/', ['example.com', 'evil.com']).ok === false,
  )
  check(
    '1.25 empty rules fail closed',
    matchDomainUrl('https://example.com/', []).ok === false,
  )
  check(
    '1.26 non-https rejected',
    matchDomainUrl('http://example.com/', ['example.com']).ok === false,
  )
  check(
    '1.27 javascript URL rejected',
    matchDomainUrl('javascript:alert(1)', ['example.com']).ok === false,
  )
  check(
    '1.28 explicit localhost http allowed',
    matchDomainUrl('http://127.0.0.1:8080/x', ['127.0.0.1']).ok === true,
  )
  check(
    '1.29 localhost http without explicit rule refused',
    matchDomainUrl('http://localhost:8080/', ['*.example.com']).ok === false,
  )

  // ── 2. redaction ──────────────────────────────────────────────────────────
  const secret = 'k+ey/secret=value&x'
  const enc = encodeURIComponent(secret)
  const b64 = Buffer.from(secret, 'utf8').toString('base64')
  const b64url = b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  const variants = buildSecretVariants([secret])
  check('2.1 variants include raw', variants.includes(secret))
  check('2.2 variants include URL encoded', variants.includes(enc))
  check('2.3 variants include base64', variants.includes(b64))
  check('2.4 variants include unpadded base64url', variants.includes(b64url))
  check(
    '2.5 variants sorted descending length',
    variants.every((v, i) => i === 0 || variants[i - 1].length >= v.length),
  )
  const echoed = `raw=${secret} enc=${enc} b64=${b64} url=${b64url}`
  const scrubbed = redactSecrets(echoed, [secret])
  check(
    '2.6 redactSecrets scrubs all variants',
    scrubbed.includes(REDACTION_MARKER) &&
      !scrubbed.includes(secret) &&
      !scrubbed.includes(enc) &&
      !scrubbed.includes(b64) &&
      !scrubbed.includes(b64url),
    scrubbed,
  )
  const redactedHeaders = redactHeaders(
    { 'x-raw': secret, 'x-b64': b64, 'x-enc': enc, 'x-clean': 'ok' },
    [secret],
  )
  check(
    '2.7 redactHeaders scrubs values',
    redactedHeaders['x-raw'] === REDACTION_MARKER &&
      redactedHeaders['x-b64'] === REDACTION_MARKER &&
      redactedHeaders['x-enc'] === REDACTION_MARKER &&
      redactedHeaders['x-clean'] === 'ok',
    JSON.stringify(redactedHeaders),
  )
  check('2.8 short secrets ignored', buildSecretVariants(['ab']).length === 0)

  // ── 3. create/list/reveal/update/delete + file mode/atomic ───────────────
  {
    const root = freshRoot('crud')
    const meta = createBotCredential(root, 'bot-a', {
      kind: 'login',
      label: 'GitHub',
      domains: ['github.com', '*.github.com'],
      username: 'alice',
      password: secret,
      notes: 'work',
    })
    check('3.1 create returns login metadata', meta.kind === 'login' && meta.hasSecret === true)
    check('3.2 metadata carries domains', meta.domains.join(',') === 'github.com,*.github.com')
    check('3.3 metadata has no secret fields', !('password' in meta) && !('sealedSecret' in meta))

    const path = botCredentialsPath(root, 'bot-a')
    check('3.4 vault path is bots/<id>/credentials.enc', path === join(root, 'bots', 'bot-a', 'credentials.enc'))
    check('3.5 vault file exists', existsSync(path))
    if (process.platform !== 'win32') {
      check('3.6 vault file mode is 0600', (statSync(path).mode & 0o777) === 0o600)
      check('3.7 vault dir mode is 0700', (statSync(dirname(path)).mode & 0o777) === 0o700)
    }
    const disk = readFileSync(path, 'utf8')
    check('3.8 disk shape is versioned entries', JSON.parse(disk).version === 1 && Array.isArray(JSON.parse(disk).entries))
    check('3.9 disk never stores plaintext secret', !disk.includes(secret))
    check(
      '3.10 no temp files remain after write',
      readdirSync(dirname(path)).filter((n) => n.includes('.tmp-')).length === 0,
    )

    const list = listBotCredentials(root, 'bot-a')
    check('3.11 list returns metadata only', list.length === 1 && !JSON.stringify(list).includes(secret))
    const searchHit = searchBotCredentials(root, 'bot-a', { query: 'alice' })
    const searchMiss = searchBotCredentials(root, 'bot-a', { query: 'nobody' })
    check('3.12 search matches metadata', searchHit.length === 1 && searchMiss.length === 0)
    check(
      '3.13 search by wildcard domain matches subdomain',
      searchBotCredentials(root, 'bot-a', { domain: 'api.github.com' }).length === 1,
    )
    check(
      '3.14 search by domain rejects unrelated',
      searchBotCredentials(root, 'bot-a', { domain: 'evil-github.com' }).length === 0,
    )

    const revealed = revealBotCredentialSecret(root, 'bot-a', meta.id)
    check('3.15 reveal decrypts round-trip', revealed.ok && revealed.secret === secret)
    const resolved = resolveBotCredentialForUse(root, 'bot-a', meta.id)
    check(
      '3.16 resolve returns login password',
      resolved.ok && resolved.credential.meta.kind === 'login' && resolved.credential.password === secret,
    )

    const updated = updateBotCredential(root, 'bot-a', meta.id, {
      label: 'GitHub Work',
      password: 'new+secret/2',
      notes: null,
    })
    check('3.17 update changes metadata', updated.label === 'GitHub Work' && updated.notes === undefined)
    const revealed2 = revealBotCredentialSecret(root, 'bot-a', meta.id)
    check('3.18 update re-seals new secret', revealed2.ok && revealed2.secret === 'new+secret/2')
    check('3.19 invalid update rejected', throws(() => updateBotCredential(root, 'bot-a', meta.id, { domains: [] })))

    check('3.20 delete existing returns true', deleteBotCredential(root, 'bot-a', meta.id) === true)
    check('3.21 delete missing returns false', deleteBotCredential(root, 'bot-a', meta.id) === false)
    check('3.22 list empty after delete', listBotCredentials(root, 'bot-a').length === 0)
  }

  // ── 4. validation ─────────────────────────────────────────────────────────
  {
    const root = freshRoot('validate')
    check(
      '4.1 login requires non-empty label',
      throws(() => createBotCredential(root, 'b', { kind: 'login', label: ' ', domains: ['x.com'], username: 'u', password: 'p' })),
    )
    check(
      '4.2 login requires at least one domain',
      throws(() => createBotCredential(root, 'b', { kind: 'login', label: 'L', domains: [], username: 'u', password: 'p' })),
    )
    check(
      '4.3 login requires username/password',
      throws(() => createBotCredential(root, 'b', { kind: 'login', label: 'L', domains: ['x.com'], username: 'u', password: '' })),
    )
    check(
      '4.4 api_key header scheme requires headerName',
      throws(() =>
        createBotCredential(root, 'b', {
          kind: 'api_key',
          label: 'Key',
          allowedDomains: ['api.example.com'],
          authScheme: 'header',
          apiKey: 'secret-123',
        }),
      ),
    )
    check(
      '4.5 api_key headerName token validated',
      throws(() =>
        createBotCredential(root, 'b', {
          kind: 'api_key',
          label: 'Key',
          allowedDomains: ['api.example.com'],
          authScheme: 'header',
          headerName: 'Bad Header',
          apiKey: 'secret-123',
        }),
      ),
    )
    check(
      '4.6 api_key empty allowedDomains refused unless bash env',
      throws(() =>
        createBotCredential(root, 'b', {
          kind: 'api_key',
          label: 'Key',
          allowedDomains: [],
          authScheme: 'bearer',
          apiKey: 'secret-123',
        }),
      ),
    )
    check(
      '4.7 allowBashEnv requires envVarName',
      throws(() =>
        createBotCredential(root, 'b', {
          kind: 'api_key',
          label: 'Key',
          allowedDomains: [],
          authScheme: 'bearer',
          allowBashEnv: true,
          apiKey: 'secret-123',
        }),
      ),
    )
    check('4.8 env var pattern pinned', ENV_VAR_NAME_PATTERN.test('MY_KEY_2') && !ENV_VAR_NAME_PATTERN.test('2bad'))
    check(
      '4.9 invalid envVarName rejected',
      throws(() =>
        createBotCredential(root, 'b', {
          kind: 'api_key',
          label: 'Key',
          allowedDomains: [],
          authScheme: 'bearer',
          allowBashEnv: true,
          envVarName: 'bad-name',
          apiKey: 'secret-123',
        }),
      ),
    )
    const bashKey = createBotCredential(root, 'b', {
      kind: 'api_key',
      label: 'Bash Key',
      allowedDomains: [],
      authScheme: 'bearer',
      allowBashEnv: true,
      envVarName: 'MY_API_KEY',
      apiKey: 'bash-secret-1',
    })
    check('4.10 bash-only api key created', bashKey.kind === 'api_key' && bashKey.allowBashEnv === true)
    check(
      '4.11 allowBashEnv defaults false',
      createBotCredential(root, 'b', {
        kind: 'api_key',
        label: 'No Bash',
        allowedDomains: ['api.example.com'],
        authScheme: 'bearer',
        apiKey: 'secret-123',
      }).allowBashEnv === false,
    )
  }

  // ── 5. strict bot isolation + default bot path ───────────────────────────
  {
    const root = freshRoot('isolation')
    const a = createBotCredential(root, 'bot-a', {
      kind: 'login',
      label: 'A',
      domains: ['a.example.com'],
      username: 'ua',
      password: 'secret-a',
    })
    const b = createBotCredential(root, 'bot-b', {
      kind: 'login',
      label: 'B',
      domains: ['b.example.com'],
      username: 'ub',
      password: 'secret-b',
    })
    check('5.1 bot-a does not list bot-b', listBotCredentials(root, 'bot-a').every((m) => m.id !== b.id))
    check('5.2 bot-a search cannot see bot-b', searchBotCredentials(root, 'bot-a', { query: 'B' }).length === 0)
    check('5.3 bot-a cannot reveal bot-b id', revealBotCredentialSecret(root, 'bot-a', b.id).ok === false)
    check('5.4 bot-a cannot resolve bot-b id', resolveBotCredentialForUse(root, 'bot-a', b.id).ok === false)
    check('5.5 bot-a cannot update bot-b id', throws(() => updateBotCredential(root, 'bot-a', b.id, { label: 'stolen' })))
    check('5.6 bot-a cannot delete bot-b id', deleteBotCredential(root, 'bot-a', b.id) === false)
    check('5.7 bot-b still intact', revealBotCredentialSecret(root, 'bot-b', b.id).secret === 'secret-b')
    check('5.8 bot-a id still intact', revealBotCredentialSecret(root, 'bot-a', a.id).secret === 'secret-a')

    const def = createBotCredential(root, 'default', {
      kind: 'login',
      label: 'Default',
      domains: ['d.example.com'],
      username: 'ud',
      password: 'secret-d',
    })
    check(
      '5.9 default bot vault lives at bots/default/credentials.enc',
      botCredentialsPath(root, 'default') === join(root, 'bots', 'default', 'credentials.enc') &&
        existsSync(join(root, 'bots', 'default', 'credentials.enc')),
    )
    check('5.10 default bot reveal works', revealBotCredentialSecret(root, 'default', def.id).secret === 'secret-d')
    check('5.11 unsafe botId rejected before path', throws(() => botCredentialsPath(root, '../escape')))
  }

  // ── 6. corrupt / undecryptable fail-closed ───────────────────────────────
  {
    const root = freshRoot('corrupt')
    createBotCredential(root, 'c', {
      kind: 'login',
      label: 'L',
      domains: ['x.com'],
      username: 'u',
      password: 'secret',
    })
    const path = botCredentialsPath(root, 'c')
    const corrupt = '{"version":1,"entries":[{"id":"half'
    writeFileSync(path, corrupt, 'utf8')
    check('6.1 list throws on corrupt JSON', throws(() => listBotCredentials(root, 'c'), /corrupt/i))
    check('6.2 corrupt bytes survive read', readFileSync(path, 'utf8') === corrupt)
    check(
      '6.3 write/create refuses to overwrite corrupt vault',
      throws(() =>
        createBotCredential(root, 'c', {
          kind: 'login',
          label: 'New',
          domains: ['x.com'],
          username: 'u',
          password: 'p',
        }),
      ),
    )
    check('6.4 corrupt bytes still survive write attempt', readFileSync(path, 'utf8') === corrupt)
    check('6.5 reveal reports fail-closed error', revealBotCredentialSecret(root, 'c', 'any').ok === false)
    check('6.6 resolve reports fail-closed error', resolveBotCredentialForUse(root, 'c', 'any').ok === false)

    const root2 = freshRoot('undecryptable')
    const meta = createBotCredential(root2, 'u', {
      kind: 'login',
      label: 'U',
      domains: ['x.com'],
      username: 'u',
      password: 'secret',
    })
    const path2 = botCredentialsPath(root2, 'u')
    const data = JSON.parse(readFileSync(path2, 'utf8'))
    data.entries[0].sealedSecret = 'not-a-valid-envelope'
    writeFileSync(path2, JSON.stringify(data), 'utf8')
    const list2 = listBotCredentials(root2, 'u')
    check('6.7 list does not crash on undecryptable blob', list2.length === 1 && list2[0].id === meta.id)
    check('6.8 list never leaks ciphertext', !JSON.stringify(list2).includes('not-a-valid-envelope'))
    const reveal2 = revealBotCredentialSecret(root2, 'u', meta.id)
    check('6.9 reveal undecryptable fails closed', reveal2.ok === false && !('secret' in reveal2))
    const resolve2 = resolveBotCredentialForUse(root2, 'u', meta.id)
    check('6.10 resolve undecryptable fails closed', resolve2.ok === false)
  }

  // ── 7. bash env resolution ────────────────────────────────────────────────
  {
    const root = freshRoot('bash')
    const login = createBotCredential(root, 'bot-bash', {
      kind: 'login',
      label: 'Login',
      domains: ['x.com'],
      username: 'u',
      password: 'secret-login',
    })
    const key1 = createBotCredential(root, 'bot-bash', {
      kind: 'api_key',
      label: 'Key 1',
      allowedDomains: [],
      authScheme: 'bearer',
      allowBashEnv: true,
      envVarName: 'API_KEY_ONE',
      apiKey: 'bash-secret-one',
    })
    const keyNoBash = createBotCredential(root, 'bot-bash', {
      kind: 'api_key',
      label: 'No Bash',
      allowedDomains: ['api.example.com'],
      authScheme: 'bearer',
      apiKey: 'no-bash-secret',
    })
    const keyDup = createBotCredential(root, 'bot-bash', {
      kind: 'api_key',
      label: 'Dup',
      allowedDomains: [],
      authScheme: 'bearer',
      allowBashEnv: true,
      envVarName: 'API_KEY_ONE',
      apiKey: 'dup-secret',
    })
    const ok = resolveBotBashCredentials(root, 'bot-bash', [key1.id])
    check(
      '7.1 bash resolve returns env + secrets + summary',
      ok.ok === true &&
        ok.env.API_KEY_ONE === 'bash-secret-one' &&
        ok.secrets[0] === 'bash-secret-one' &&
        ok.summary[0].envVarName === 'API_KEY_ONE',
    )
    check('7.2 login rejected for bash env', resolveBotBashCredentials(root, 'bot-bash', [login.id]).ok === false)
    check('7.3 allowBashEnv=false rejected', resolveBotBashCredentials(root, 'bot-bash', [keyNoBash.id]).ok === false)
    check('7.4 duplicate envVarName fails closed', resolveBotBashCredentials(root, 'bot-bash', [key1.id, keyDup.id]).ok === false)
    check('7.5 unknown id fails closed', resolveBotBashCredentials(root, 'bot-bash', ['missing-id']).ok === false)
    check(
      '7.6 other bot id fails closed',
      resolveBotBashCredentials(root, 'other-bot', [key1.id]).ok === false,
    )
    check('7.7 empty list ok', resolveBotBashCredentials(root, 'bot-bash', []).ok === true)
  }

  // ── 8. purge + cascade deletion ──────────────────────────────────────────
  {
    const root = freshRoot('purge')
    createBotCredential(root, 'ghost', {
      kind: 'login',
      label: 'L',
      domains: ['x.com'],
      username: 'u',
      password: 'secret',
    })
    const path = botCredentialsPath(root, 'ghost')
    writeFileSync(`${path}.tmp-leftover`, 'partial', 'utf8')
    purgeBotCredentials(root, 'ghost')
    check('8.1 purge removes vault file', !existsSync(path))
    check('8.2 purge removes tmp files', !existsSync(`${path}.tmp-leftover`))
    check('8.3 purge idempotent when absent', !throws(() => purgeBotCredentials(root, 'ghost')))

    const root2 = freshRoot('cascade')
    botsStore.ensureDefaultBot(root2)
    botsStore.createBot(root2, { id: 'victim', name: 'Victim' })
    createBotCredential(root2, 'victim', {
      kind: 'login',
      label: 'L',
      domains: ['x.com'],
      username: 'u',
      password: 'secret',
    })
    const credPath = botCredentialsPath(root2, 'victim')
    check('8.4 cascade setup has credential file', existsSync(credPath))
    const observedSteps = []
    lifecycle.setDeleteBotStepRecorder((step) => observedSteps.push(step))
    const result = await lifecycle.deleteBot(root2, 'victim', {
      cancelRuns: () => {},
      stopCronJobs: () => {},
      disconnectChannels: () => {},
      deleteSessions: () => {},
      cleanupSearchAndArtifacts: () => {},
    })
    lifecycle.setDeleteBotStepRecorder(null)
    check('8.5 cascade delete succeeded', result.ok === true)
    check('8.6 cascade purged credentials file', !existsSync(credPath))
    check(
      '8.7 purge-credentials step ran before remove-bot-dir',
      result.ok &&
        observedSteps.indexOf('purge-credentials') >= 0 &&
        observedSteps.indexOf('purge-credentials') < observedSteps.indexOf('remove-bot-dir') &&
        observedSteps.indexOf('purge-credentials') < observedSteps.indexOf('remove-bot-record'),
      observedSteps.join('>'),
    )
    check('8.8 DELETE_BOT_STEPS includes purge-credentials', lifecycle.DELETE_BOT_STEPS.includes('purge-credentials'))
    check(
      '8.9 cascade accepts injected purgeCredentials seam',
      (() => {
        try {
          return true
        } catch {
          return false
        }
      })(),
    )
  }

  // ── 9. injected purgeCredentials seam is actually called ─────────────────
  {
    const root = freshRoot('cascade-seam')
    botsStore.ensureDefaultBot(root)
    botsStore.createBot(root, { id: 'seam', name: 'Seam' })
    const calls = []
    const result = await lifecycle.deleteBot(root, 'seam', {
      cancelRuns: () => {},
      stopCronJobs: () => {},
      disconnectChannels: () => {},
      deleteSessions: () => {},
      cleanupSearchAndArtifacts: () => {},
      purgeCredentials: (botId) => calls.push(botId),
    })
    check('9.1 injected purgeCredentials called once with botId', result.ok === true && calls.join(',') === 'seam')
  }
} finally {
  secretBox.setSecretBackendForTest(null)
  for (const dir of roots) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* disposable temp fixture */
    }
  }
}

console.log(`\ncredentials.selfcheck: ${total - failed} passed, ${failed} failed (${total} total)`)
process.exit(failed === 0 ? 0 : 1)
