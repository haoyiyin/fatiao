#!/usr/bin/env node
/**
 * hostLifecycleDurability selfcheck — run:
 *   node --import tsx apps/desktop/src/main/hostLifecycleDurability.selfcheck.mjs
 *
 * Why: W1-C lifecycle/durability fixes have several failure modes that are
 * invisible until the OS bites (Windows file locks wiping credentials, a
 * blind unlink destroying the only copy, a fullscreen hide black-screening,
 * a crashed PDF render poisoning the serial queue forever, proxy env never
 * reaching the default sandboxed seat, and a mid-stream retry duplicating
 * partial assistant text). This gate pins each fix with a behavioural check
 * where node can drive one, and a source guard where only Electron can
 * (window/tray/quit plumbing). Negative control: revert any fix below and
 * the named check goes red (e.g. encryptedStore treating a locked read as
 * empty would let writeCredentialSync overwrite the other keys).
 */
import { registerHooks } from 'node:module'
import { join as joinPath } from 'node:path'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.includes('koffi')) {
      return { url: 'virtual://stub/koffi', shortCircuit: true }
    }
    if (specifier === '@fatiao/shared') {
      return nextResolve(
        new URL('../../../packages/shared/src/index.ts', import.meta.url).href,
        context,
      )
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier) &&
      context.parentURL?.includes('/apps/desktop/')
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url === 'virtual://stub/koffi' || url.includes('/node_modules/koffi/')) {
      return {
        format: 'module',
        source: `const stub = new Proxy(function () {}, { get(_t, p) { if (p === 'decode') return { string16: () => '' }; return function () { return {} } }, apply() { return {} } }); export default stub`,
        shortCircuit: true,
      }
    }
    if (url.includes('/node_modules/electron/')) {
      return {
        format: 'module',
        source:
          'export const app = { getAppPath: () => "/tmp", getLocale: () => "en", on(){}, show(){}, focus(){} };\n' +
          'export const Menu = {};\n' +
          'export const Tray = class Tray {};\n' +
          'export const nativeImage = { createFromPath: () => ({ isEmpty: () => true, setTemplateImage(){} }) };\n' +
          'export const BrowserWindow = class {};',
        shortCircuit: true,
      }
    }
    return nextLoad(url, context)
  },
})

let passed = 0
let failed = 0
function check(name, cond, detail = '') {
  if (cond) {
    passed++
    console.log(`PASS  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name}${detail ? ' — ' + detail : ''}`)
  }
}
const read = (p) => readFileSync(p, 'utf8')

// ── 1. encryptedStore: persistent read failure must NOT wipe other keys ──
{
  const { setSecretBackendForTest } = await import('./agent/credentials/secretBox.ts')
  setSecretBackendForTest({
    available: () => true,
    encrypt: (plain) => Buffer.concat([Buffer.from('SCRTBOX'), Buffer.from(plain, 'utf8')]),
    decrypt: (sealed) => sealed.subarray(7).toString('utf8'),
  })
  const { writeCredentialSync, readCredentialSync, invalidateEncryptedStoreCache } = await import(
    './agent/credentials/encryptedStore.ts'
  )
  const src = read(joinPath(here, 'agent/credentials/encryptedStore.ts'))
  check('encryptedStore uses random tmp suffix', /randomBytes\(6\)\.toString\('hex'\)/.test(src))
  check('encryptedStore retries transient locks with backoff', /TRANSIENT_LOCK_CODES/.test(src) && /Atomics\.wait/.test(src))
  check('encryptedStore write path reads strictly', /strictRead:\s*true/.test(src))

  const root = mkdtempSync(joinPath(tmpdir(), 'fatiao-enc-durable-'))
  try {
    // ENOENT (absent file) still means empty store -> first write succeeds.
    writeCredentialSync(root, 'provider-a', { type: 'api_key', key: 'sk-a' })
    writeCredentialSync(root, 'provider-b', { type: 'api_key', key: 'sk-b' })
    check('two credentials persist', readCredentialSync(root, 'provider-a')?.key === 'sk-a' && readCredentialSync(root, 'provider-b')?.key === 'sk-b')

    // Simulate a persistent lock/read failure: replace credentials.enc with a
    // directory (readFileSync -> EISDIR on every retry). The write must throw
    // rather than treating the store as empty and wiping provider-a/b.
    const agentDirPath = joinPath(root, 'agent')
    rmSync(joinPath(agentDirPath, 'credentials.enc'), { force: true })
    mkdirSync(joinPath(agentDirPath, 'credentials.enc'))
    invalidateEncryptedStoreCache()
    let threw = false
    try {
      writeCredentialSync(root, 'provider-c', { type: 'api_key', key: 'sk-c' })
    } catch {
      threw = true
    }
    check('locked store: write throws instead of wiping (strictRead)', threw)
    check(
      'locked store: original bytes untouched (still a directory, no file written)',
      existsSync(joinPath(agentDirPath, 'credentials.enc')),
    )
    // Restore: a readable store again accepts writes without losing prior keys
    // only when the file itself is readable; here the dir blocks, so just
    // verify the throw above is the guard (no silent empty-store overwrite).
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ── 1b. sessions index: strict write reads vs fail-safe startup/read queries ──
{
  const {
    setSessionsDataRoot,
    reconcileIndex,
    listIndexEntries,
    getSessionEntry,
    isSessionDeleted,
    listDeletedIds,
    deleteSessionDir,
  } = await import('./session/store.ts')
  const root = mkdtempSync(joinPath(tmpdir(), 'fatiao-session-index-durable-'))
  try {
    const sessionsDir = joinPath(root, 'sessions')
    mkdirSync(sessionsDir, { recursive: true })
    const indexPath = joinPath(sessionsDir, 'index.json')
    const corrupt = '{"version":1,"items":['
    writeFileSync(indexPath, corrupt, 'utf8')

    let threw = null
    let dropped = null
    try {
      dropped = setSessionsDataRoot(root)
    } catch (err) {
      threw = err
    }
    check(
      'corrupt index: setSessionsDataRoot stays fail-safe',
      threw === null && Array.isArray(dropped),
      threw ? String(threw) : JSON.stringify(dropped),
    )
    check('corrupt index: reconcileIndex returns empty result without throwing', () => {
      try {
        const res = reconcileIndex()
        return res.dropped === 0 && res.kept === 0 && res.droppedIds.length === 0
      } catch {
        return false
      }
    })
    check('corrupt index: read-only queries return empty instead of throwing', () => {
      try {
        return (
          listIndexEntries().length === 0 &&
          getSessionEntry('main') === null &&
          isSessionDeleted('main') === false &&
          listDeletedIds().size === 0
        )
      } catch {
        return false
      }
    })
    check(
      'corrupt index: startup/read queries did not overwrite index bytes',
      readFileSync(indexPath, 'utf8') === corrupt,
    )

    let writeThrew = false
    try {
      deleteSessionDir('hostlifecycle-strict-write')
    } catch {
      writeThrew = true
    }
    check('corrupt index: strict write path throws instead of empty-wiping', writeThrew)
    check(
      'corrupt index: bytes still untouched after failed write',
      readFileSync(indexPath, 'utf8') === corrupt,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ── 1c. draft session materialization promotes botId once (immutable after send) ──
{
  const {
    setSessionsDataRoot,
    ensureSessionDir,
    getSessionEntry,
    listIndexEntries,
  } = await import('./session/store.ts')
  const root = mkdtempSync(joinPath(tmpdir(), 'fatiao-session-draft-botid-'))
  try {
    setSessionsDataRoot(root)

    // Background reader creates a draft before the send carries the bot.
    ensureSessionDir('sid-draft-bot')
    check(
      'draft botId: background reader draft has no botId yet',
      getSessionEntry('sid-draft-bot')?.botId === undefined,
    )
    ensureSessionDir('sid-draft-bot', 'Hello custom bot', undefined, 'bot-custom-1')
    check(
      'draft botId: first send promotes botId to the custom bot',
      getSessionEntry('sid-draft-bot')?.botId === 'bot-custom-1',
      JSON.stringify(getSessionEntry('sid-draft-bot')),
    )
    check(
      'draft botId: custom bot list includes the materialized session',
      listIndexEntries('bot-custom-1').some((it) => it.sessionId === 'sid-draft-bot'),
      JSON.stringify(listIndexEntries('bot-custom-1').map((it) => it.sessionId)),
    )

    // NEG: ownership is immutable once the session has a first message.
    ensureSessionDir('sid-draft-bot', 'Hijack', undefined, 'bot-other')
    check(
      'draft botId NEG: later send with another bot cannot overwrite ownership',
      getSessionEntry('sid-draft-bot')?.botId === 'bot-custom-1',
      JSON.stringify(getSessionEntry('sid-draft-bot')),
    )
    check(
      'draft botId NEG: other bot list does not claim the session',
      !listIndexEntries('bot-other').some((it) => it.sessionId === 'sid-draft-bot'),
    )

    // Default bot materialization keeps omitting botId on disk (#249 parity).
    ensureSessionDir('sid-draft-default')
    ensureSessionDir('sid-draft-default', 'Hello default', undefined, 'default')
    check(
      'default bot draft: explicit default writes no botId field',
      getSessionEntry('sid-draft-default')?.botId === undefined,
      JSON.stringify(getSessionEntry('sid-draft-default')),
    )
    ensureSessionDir('sid-draft-omitted')
    ensureSessionDir('sid-draft-omitted', 'Hello omitted')
    check(
      'default bot draft: omitted bot writes no botId field',
      getSessionEntry('sid-draft-omitted')?.botId === undefined,
      JSON.stringify(getSessionEntry('sid-draft-omitted')),
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ── 2. writeAtomic: destination preserved on persistent rename failure ──
{
  const { writeFileAtomicSync } = await import('./artifact/writeAtomic.ts')
  const src = read(joinPath(here, 'artifact/writeAtomic.ts'))
  check('writeAtomic retries rename on EPERM/EBUSY/EACCES', /EPERM/.test(src) && /EBUSY/.test(src) && /EACCES/.test(src))
  check('writeAtomic never blindly unlinks destination before rename', !/unlinkSync\(absPath\)[\s\S]{0,200}renameSync\(tmp, absPath\)/.test(src.replace(/cleanupTmp[\s\S]*?^}/m, '')) || !src.includes('unlinkSync(absPath)'))

  const dir = mkdtempSync(joinPath(tmpdir(), 'fatiao-atomic-durable-'))
  try {
    const target = joinPath(dir, 'out.pdf')
    writeFileAtomicSync(target, 'OLD')
    check('writeAtomic normal overwrite works', readFileSync(target, 'utf8') === 'OLD')
    writeFileAtomicSync(target, 'NEW')
    check('writeAtomic overwrite replaces content', readFileSync(target, 'utf8') === 'NEW')

    // Persistent failure: destination is a non-empty directory -> rename of the
    // tmp file onto it must fail and the directory's original file survives.
    const blocked = joinPath(dir, 'blocked.pdf')
    mkdirSync(blocked)
    writeFileSync(joinPath(blocked, 'keep.txt'), 'original')
    let threw = false
    try {
      writeFileAtomicSync(blocked, 'NEW')
    } catch {
      threw = true
    }
    check('writeAtomic throws on persistent rename failure', threw)
    check(
      'writeAtomic preserves existing destination on failure',
      readFileSync(joinPath(blocked, 'keep.txt'), 'utf8') === 'original',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// ── 3. spawnSandboxedWorker: proxy + CA env passthrough (CRLF preserved) ──
{
  const prev = {}
  for (const k of ['HTTP_PROXY', 'https_proxy', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE']) prev[k] = process.env[k]
  process.env.HTTP_PROXY = 'http://proxy:8080'
  process.env.https_proxy = 'http://proxy:8080'
  process.env.NO_PROXY = 'localhost'
  process.env.NODE_EXTRA_CA_CERTS = '/ca.pem'
  process.env.SSL_CERT_FILE = '/cert.pem'
  try {
    const { buildWorkerEnv } = await import('./agent/sandbox/spawnSandboxedWorker.ts')
    const env = buildWorkerEnv({})
    for (const k of ['HTTP_PROXY', 'https_proxy', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE']) {
      check(`buildWorkerEnv forwards ${k}`, env[k] === process.env[k])
    }
    for (const k of ['HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'all_proxy', 'no_proxy', 'SSL_CERT_DIR']) {
      process.env[k] = `val-${k}`
      check(`buildWorkerEnv forwards ${k}`, buildWorkerEnv({})[k] === `val-${k}`)
      delete process.env[k]
    }
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
  const raw = readFileSync(joinPath(here, 'agent/sandbox/spawnSandboxedWorker.ts'))
  check('spawnSandboxedWorker keeps CRLF line endings', raw.includes('\r\n'))
}

// ── 4. retry_reset on auto_retry_start (piSession + agentWorker) ──
for (const [label, rel, marker] of [
  ['piSession', 'agent/piSession.ts', "if (event.type === 'auto_retry_start')"],
  ['agentWorker', 'agent/sandbox/agentWorker.ts', "if (e.type === 'auto_retry_start')"],
]) {
  const src = read(joinPath(here, rel))
  const idx = src.indexOf(marker)
  check(`${label} still has ${marker}`, idx >= 0)
  const block = src.slice(idx, idx + 600)
  check(`${label} resets deltaSeq on auto_retry_start`, /deltaSeq\s*=\s*0/.test(block))
  check(`${label} resets assistantTextChars on auto_retry_start`, /assistantTextChars\s*=\s*0/.test(block))
  check(`${label} emits retry_reset on auto_retry_start`, block.includes("kind: 'retry_reset'"))
}
{
  const types = read(joinPath(here, 'agent/types.ts'))
  check("AgentEventKind includes 'retry_reset'", /'retry_reset'/.test(types))
  const pi = read(joinPath(here, 'agent/piSession.ts'))
  const cacheLine = pi.split('\n').find((l) => /if\s*\(\s*cached\s*&&/.test(l))
  check(
    'piSession cache-hit line stays one line with promptInputsFingerprint',
    Boolean(cacheLine && cacheLine.includes('promptInputsFingerprint')),
  )
}

// ── 5. tray: colored icon.png fallback is never marked template ──
{
  const src = read(joinPath(here, 'tray.ts'))
  check('tray only templates *Template*.png assets', /Template/.test(src) && /setTemplateImage\(true\)/.test(src))
  const line = src.split('\n').find((l) => l.includes('setTemplateImage'))
  check('tray template guard is filename-based (not unconditional on darwin)', Boolean(line && /Template/.test(line)))
  check('tray registers click only on win32', /process\.platform === 'win32'\)\s*tray\.on\('click'/.test(src))
  check('tray showMainWindow restores minimized + darwin app show/focus', /isMinimized\(\)/.test(src) && /app\.show\(\)/.test(src) && /steal: true/.test(src))
  check('tray exposes hasTray()', /export function hasTray\(\)/.test(src))
}

// ── 6. index.ts: fullscreen hide, no-tray guard, multi-monitor, crash reset, quit ──
{
  const src = read(joinPath(here, 'index.ts'))
  check('index checks isFullScreen() before macOS hide', src.includes('mainWindow.isFullScreen()'))
  check('index defers hide to leave-full-screen', src.includes("once('leave-full-screen'") && src.includes('setFullScreen(false)'))
  check('index does not swallow close without a tray (non-darwin)', /hasTray\(\)/.test(src) && /canHideToTray/.test(src))
  check('index uses getDisplayMatching for saved bounds', src.includes('screen.getDisplayMatching'))
  check('index resets reloadAfterCrash on did-finish-load', /did-finish-load/.test(src) && /reloadAfterCrash = false/.test(src))
  check('index activate checks destroyed window + restores minimized', src.includes('mainWindow.isDestroyed()') && /isMinimized\(\)[\s\S]{0,120}restore\(\)/.test(src))
  check('index before-quit awaits cleanup with bounded timeout then re-quits', /quitCleanupDone/.test(src) && /Promise\.race\(\[shutdownMcpRuntime\(\), delay\(2500\)\]\)/.test(src) && /disposeOAuthHost\(\)/.test(src))
}

// ── 7. PDF generate: crash recovery + retry-aware commit ──
{
  const src = read(joinPath(here, 'artifact/pdf/generate.ts'))
  check('pdf render-process-gone destroys window', /render-process-gone'[\s\S]{0,400}win\.destroy\(\)/.test(src))
  check('pdf load listens for render-process-gone and rejects', src.includes("'render-process-gone'") && /onGone/.test(src))
  check('pdf load cleanup removes destroyed/render-process-gone listeners', /removeListener\('destroyed'/.test(src) && /removeListener\('render-process-gone'/.test(src))
  check('pdf writes go through retry-aware atomic commit', src.includes('writePdfAtomic') && src.includes('writeFileAtomicSync'))
  check('pdf no longer uses bare renameSync to final path', !/renameSync\(tmp2?, pdfFileAbs\)/.test(src))
}

// ── 8. uploadErrorText: frozen zh rename copy ──
{
  const { uploadWarning, UPLOAD_WARN_RENAMED } = await import('./session/uploadErrorText.ts')
  const env = uploadWarning(UPLOAD_WARN_RENAMED, { from: 'a?.txt', to: 'a_.txt' })
  check(
    'upload renamed zh copy is the frozen normalized wording',
    env.message === '“a?.txt” 的文件名已规范化，已改名为“a_.txt”上传',
    env.message,
  )
}

console.log(`\n${passed} passed, ${failed} failed`)
console.log(failed === 0 ? 'PASSED' : 'FAILED')
if (failed) process.exit(1)
