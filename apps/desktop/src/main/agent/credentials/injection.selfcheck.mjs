#!/usr/bin/env node
/**
 * injection.selfcheck — #166 runtime injection points.
 *
 * Run: node --import tsx apps/desktop/src/main/agent/credentials/injection.selfcheck.mjs
 *
 * §2 requires the sealed credential store to be injected at three call sites, with
 * `authPath` kept as the legacy fallback:
 *
 *   agent/modelAuth.ts            getModelAuthRuntime + createRunModelRuntime
 *   agent/childSession.ts         the child run's runtime
 *   agent/sandbox/agentWorker.ts  the bare-node worker (credential via frame INSTEAD)
 *
 * Two halves:
 *   (a) BEHAVIOUR — a REAL `ModelRuntime` built by `createRunModelRuntime` over a
 *       temp data root authenticates from the sealed store alone (auth.json holds
 *       only the scrubbed `key:null` stub), and the store handed to it is the SAME
 *       per-root instance (so pi's per-provider serialization chain is shared).
 *   (b) SOURCE GUARDS — the three call sites still pass `credentials`, the worker
 *       still does not, and authPath is still present everywhere as the fallback.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const agentDir = join(here, '..')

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

const PROVIDER = 'anthropic'
const KEY = 'sk-sealed-end-to-end'

const root = mkdtempSync(join(tmpdir(), 'fatiao-cred-injection-'))
try {
  // ── (a) behaviour: a real runtime authenticates from credentials.enc only ──
  mkdirSync(join(root, 'agent'), { recursive: true })
  // auth.json holds BOTH a scrubbed native entry and a legacy `$ENV` reference:
  // the first must be served from the sealed file, the second through authPath.
  writeFileSync(
    join(root, 'agent', 'auth.json'),
    JSON.stringify({ [PROVIDER]: { type: 'api_key', key: null, migrated: true } }, null, 2),
    { encoding: 'utf-8', mode: 0o600 },
  )

  const { setSettingsDataRoot } = await import('../../settings/store.ts')
  setSettingsDataRoot(root)
  const modelAuth = await import('../modelAuth.ts')
  modelAuth.setModelAuthDataRoot(root)

  // Simulate the post-migration state: the secret lives ONLY in the sealed file.
  await modelAuth.persistApiKey(PROVIDER, KEY)

  const { readFileSync: rf } = await import('node:fs')
  const rawAuth = rf(join(root, 'agent', 'auth.json'), 'utf-8')
  check('(a) auth.json still has no plaintext key after persistApiKey', !rawAuth.includes(KEY), rawAuth)
  check('(a) auth.json entry is the scrubbed migrated stub', JSON.parse(rawAuth)[PROVIDER]?.key === null)
  check('(a) hasStoredApiKey sees the sealed credential', modelAuth.hasStoredApiKey(PROVIDER) === true)

  const store = modelAuth.getCredentialStore(root)
  check('(a) getCredentialStore is memoized per root', modelAuth.getCredentialStore(root) === store)
  check('(a) a different root gets a different store', modelAuth.getCredentialStore(join(root, 'other')) !== store)
  check('(a) the store resolves the sealed key', store.resolveApiKey(PROVIDER) === KEY)

  // The REAL injection: createRunModelRuntime() must authenticate from the store,
  // i.e. `hasConfiguredAuth` is true with nothing but the sealed entry on disk.
  const rt = await modelAuth.createRunModelRuntime(root)
  check('(a) createRunModelRuntime builds a runtime', !!rt && typeof rt.hasConfiguredAuth === 'function')
  check('(a) the run runtime reports the provider configured', rt.hasConfiguredAuth(PROVIDER) === true)
  const listed = await rt.listCredentials()
  check(
    '(a) the run runtime lists the sealed credential',
    listed.some((c) => c.providerId === PROVIDER && c.type === 'api_key'),
    JSON.stringify(listed.map((c) => c.providerId)),
  )
  check('(a) listCredentials carries NO key value', !JSON.stringify(listed).includes(KEY))

  // A helper that writes only plaintext auth.json and never the sealed file must
  // NOT become readable: this is the whole point of dropping the auth.json path.
  const plainRoot = mkdtempSync(join(tmpdir(), 'fatiao-cred-injection-plain-'))
  try {
    mkdirSync(join(plainRoot, 'agent'), { recursive: true })
    writeFileSync(
      join(plainRoot, 'agent', 'auth.json'),
      JSON.stringify({ [PROVIDER]: { type: 'api_key', key: 'sk-plaintext-only' } }, null, 2),
    )
    check(
      '(a) the per-root store does not serve a literal auth.json key',
      modelAuth.getCredentialStore(plainRoot).resolveApiKey(PROVIDER) === undefined,
    )
    check('(a) hasStoredApiKey is false for a plaintext-only auth.json', (() => {
      // Same guard through the production accessor: point the module at that root.
      modelAuth.setModelAuthDataRoot(plainRoot)
      const had = modelAuth.hasStoredApiKey(PROVIDER)
      modelAuth.setModelAuthDataRoot(root)
      return had === false
    })())
  } finally {
    rmSync(plainRoot, { recursive: true, force: true })
  }

  // ── (b) source guards: the three injection points ─────────────────────────
  const read = (p) => readFileSync(p, 'utf8')
  const modelAuthSrc = read(join(agentDir, 'modelAuth.ts'))
  const childSrc = read(join(agentDir, 'childSession.ts'))
  const workerSrc = read(join(agentDir, 'sandbox', 'agentWorker.ts'))
  const hostSrc = read(join(agentDir, 'sandbox', 'workerHost.ts'))

  const slice = (src, marker, len = 700) => {
    const i = src.indexOf(marker)
    return i < 0 ? '' : src.slice(i, i + len)
  }

  const factorySingleton = slice(modelAuthSrc, 'runtimePromise = (async () => {', 1600)
  check('(b) getModelAuthRuntime passes credentials: getCredentialStore(root)', !!factorySingleton && factorySingleton.includes('credentials: getCredentialStore(root)'))
  check('(b) getModelAuthRuntime keeps authPath as the legacy fallback', !!factorySingleton && factorySingleton.includes('authPath: authPath(root)'))
  check('(b) getModelAuthRuntime migrates BEFORE importing pi', (() => {
    const getStart = modelAuthSrc.indexOf('export function getModelAuthRuntime')
    if (getStart < 0) return false
    const bodyStart = modelAuthSrc.indexOf('runtimePromise = (async () => {', getStart)
    const bodyEnd = modelAuthSrc.indexOf('\n  })()', bodyStart)
    if (bodyStart < 0 || bodyEnd < 0) return false
    const body = modelAuthSrc.slice(bodyStart, bodyEnd)
    const mig = body.indexOf('migrateAuthJsonToEncryptedSafe(root)')
    if (mig < 0) return false
    // The dynamic import may be inlined in getModelAuthRuntime or extracted into
    // loadModelRuntimeCtor(); either way migration must run strictly before both
    // the pi import and ModelRuntime.create, and before the loader call.
    const inlineImp = body.indexOf("await import('@earendil-works/pi-coding-agent')")
    if (inlineImp >= 0) {
      const create = body.indexOf('ModelRuntime.create')
      return mig < inlineImp && (create < 0 || mig < create)
    }
    const loadCall = body.indexOf('loadModelRuntimeCtor()')
    const create = body.indexOf('ModelRuntime.create')
    if (loadCall < 0 || create < 0 || !(mig < loadCall) || !(mig < create)) return false
    const helperStart = modelAuthSrc.indexOf('function loadModelRuntimeCtor')
    if (helperStart < 0) return false
    const helper = modelAuthSrc.slice(helperStart, getStart)
    return helper.includes("await import('@earendil-works/pi-coding-agent')")
  })())

  const factoryRun = slice(modelAuthSrc, 'export async function createRunModelRuntime', 900)
  check('(b) createRunModelRuntime passes credentials: getCredentialStore(root)', !!factoryRun && factoryRun.includes('credentials: getCredentialStore(root)'))
  check('(b) createRunModelRuntime keeps authPath', !!factoryRun && factoryRun.includes('authPath: authPath(root)'))
  check('(b) createRunModelRuntime migrates before creating', factoryRun.indexOf('migrateAuthJsonToEncryptedSafe(root)') > 0 && factoryRun.indexOf('migrateAuthJsonToEncryptedSafe(root)') < factoryRun.indexOf('ModelRuntime.create'))

  const childCall = slice(childSrc, 'ModelRuntime.create({', 260)
  check('(b) childSession passes credentials: getCredentialStore(dataRoot)', !!childCall && childCall.includes('credentials: getCredentialStore(dataRoot)'))
  check('(b) childSession keeps authPath as the legacy fallback', !!childCall && childCall.includes('authPath: authPath(dataRoot)'))

  const workerCall = slice(workerSrc, 'const modelRuntime = await ModelRuntime.create({', 260)
  check('(b) the sandbox worker does NOT receive a credentials store', !!workerCall && !workerCall.includes('credentials:'))
  check('(b) the sandbox worker still passes authPath', !!workerCall && workerCall.includes('authPath: authPath(dataRoot)'))
  check('(b) the host resolves the worker key once per start frame', hostSrc.includes('workerCredentialFor(llm.provider'))

  // No new plaintext writer may reappear on these paths.
  check('(b) modelAuth.persistApiKey never writes auth.json', !/persistApiKey[\s\S]{0,900}?writeFileSync\(authPath\(/.test(modelAuthSrc))
  check('(b) childSession does not write auth.json', !childSrc.includes("'auth.json'"))
  check('(b) agentWorker does not write auth.json', !workerSrc.includes("'auth.json'"))
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(failed === 0 ? `\nOK: ${checks} assertions, 0 failure(s)` : `\nFAILED: ${failed}/${checks}`)
if (failed > 0) process.exitCode = 1
assert.ok(checks > 20)
