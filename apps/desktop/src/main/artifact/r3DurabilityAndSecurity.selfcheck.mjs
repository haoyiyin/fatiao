/**
 * R3 durability + security regression gate for the storage/artifacts lane.
 * Run: node --import tsx apps/desktop/src/main/artifact/r3DurabilityAndSecurity.selfcheck.mjs
 *
 * Why: six independent fixes in this worktree each protect user data at a
 * different boundary, and each previously failed silently:
 *  1. artifact/store.ts — macOS (case-insensitive APFS) path containment must
 *     fold case/NFC so `Agent/credentials.enc` cannot slip past the `agent`
 *     sensitive-root guard, while Linux stays case-sensitive; `channels/`,
 *     `bots/`, `logs/` and `bots.json` under dataRoot must be jailed too.
 *  2. artifact/export.ts — exportFileName must never emit `Report..pdf`,
 *     `My Notes.`, Windows-illegal characters, reserved device basenames
 *     (CON/NUL/COM1…), or trailing dots/spaces that the OS refuses.
 *  3. artifact/pptxMedia.ts + ipc.ts — zip entry reads go through a shared
 *     budget (per-entry / cumulative / entry-count caps against zip bombs),
 *     and the hydrate cache is LRU-capped at 64 entries.
 *  4. settings/store.ts — a corrupt settings.json is backed up to a
 *     timestamped `.corrupt.<ts>.bak` without pinning cacheMtimeMs to the
 *     corrupt file; transient EBUSY/EPERM/EACCES reads retry with bounded
 *     backoff and setMainSettings() fails closed instead of overwriting.
 *  5. session/uiEvents.ts — appends reuse the lastSeqByFile cache, but a
 *     truncated/deleted/recreated file invalidates it (seq resets to 1).
 *  6. session/store.ts — sweepDraftSessions() on a corrupt sessions/index.json
 *     returns {pruned:[]} without throwing and leaves the bytes untouched
 *     (cleanup must never look like "empty index" and clobber user sessions).
 *
 * Node only. Temp dirs. No electron (stubbed for ipc.ts), no network.
 *
 * Negative controls (flip the fix → this gate goes red):
 *  - dropping darwin case/NFC folding in isPathContained → §1 darwin checks fail
 *  - removing channels/bots/logs/bots.json from SENSITIVE_* lists → §1 throws fail
 *  - reverting exportFileName normalisation → §2 exact-string checks fail
 *  - removing budget caps in readZipEntryBounded → §3 rejects fail
 *  - dropping HYDRATE_CACHE_MAX eviction → §3 source check fails
 *  - pinning cacheMtimeMs to a corrupt file / skipping backup → §4 reload check fails
 *  - removing lastSeqByFile cache/invalidation → §5 cache-size/reset checks fail
 *  - routing sweepDraftSessions through strict loadIndex()+save → §6 throws/clobbers
 */
import { registerHooks } from 'node:module'
import { pathToFileURL, fileURLToPath } from 'node:url'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  statSync, utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, normalize as normalizePath } from 'node:path'
import { Readable } from 'node:stream'

const hereDir = dirname(fileURLToPath(import.meta.url))

// ipc.ts imports electron at the top; stub it so the module loads headless
// (same approach as exportCancel.selfcheck.mjs).
const stubDir = mkdtempSync(join(tmpdir(), 'fatiao-r3-electron-stub-'))
const STUB = join(stubDir, 'electronStub.mjs')
writeFileSync(STUB, `
export const app={getPath:()=>'/tmp',getAppPath:()=>'/tmp',getVersion:()=>'0',isPackaged:false,on:()=>{},once:()=>{},whenReady:()=>Promise.resolve(),quit:()=>{}};
export const ipcMain={handle:()=>{},on:()=>{},removeHandler:()=>{}};
export const ipcRenderer={on:()=>{},invoke:async()=>{}};
export const dialog={showOpenDialog:async()=>({canceled:true}),showSaveDialog:async()=>({canceled:true})};
export const shell={openExternal:async()=>{}};
export const BrowserWindow={getAllWindows:()=>[],getFocusedWindow:()=>null,fromWebContents:()=>null};
export const fsPromises={};
export const session={defaultSession:{}};
export const net={request:()=>{}};
export const nativeImage={createFromPath:()=>({})};
export const screen={getPrimaryDisplay:()=>({workAreaSize:{width:0,height:0}})};
export const Tray=class{}; export const Notification=class{}; export const globalShortcut={register:()=>true,unregisterAll:()=>{}};
export const protocol={handle:()=>{},registerFileProtocol:()=>{}};
export default {app,ipcMain,dialog,shell,BrowserWindow,session};
`, 'utf8')

// @fatiao/shared must resolve to THIS worktree's source, not a stale symlink target.
const WORKTREE_SHARED = join(hereDir, '../../../../../packages/shared/src/index.ts')
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return nextResolve(pathToFileURL(STUB).href, context)
    if (specifier === '@fatiao/shared') return nextResolve(pathToFileURL(WORKTREE_SHARED).href, context)
    return nextResolve(specifier, context)
  },
})

let passed = 0
function assert(cond, label) {
  if (!cond) { console.error('FAIL:', label); throw new Error(label) }
  passed += 1
  console.log('PASS:', label)
}
function throwMessage(fn) {
  try { fn(); return null } catch (err) { return String(err?.message ?? err) }
}
async function assertRejectsAsync(fn, pattern, label) {
  try { await fn() } catch (err) {
    assert(pattern.test(String(err?.message ?? err)), `${label} (got: ${err?.message ?? err})`)
    return
  }
  assert(false, `${label} (did not throw)`)
}

const roots = []
function tempRoot(prefix) {
  const r = mkdtempSync(join(tmpdir(), prefix))
  roots.push(r)
  return r
}

try {
  const dataRoot = tempRoot('fatiao-r3-artifact-')
  const settingsRoot = tempRoot('fatiao-r3-settings-')
  process.env.FATIAO_DATA_ROOT = dataRoot

  const store = await import('./store.ts')
  const sessionStore = await import('../session/store.ts')
  const { exportFileName } = await import('./export.ts')
  const { createZipReadBudget, readZipEntryBuffer, readZipEntryString } = await import('./pptxMedia.ts')
  const settings = await import('../settings/store.ts')
  const uiEvents = await import('../session/uiEvents.ts')

  store.setArtifactDataRoot(dataRoot)
  sessionStore.setSessionsDataRoot(dataRoot)

  // ── 1. store.ts: case-aware containment + sensitive data-root jail ──
  assert(
    store.isPathContained('/Data/Agent/credentials.enc', '/data/agent', 'darwin') === true,
    '1.1 darwin (case-insensitive APFS): /Data/Agent/... is contained in /data/agent',
  )
  assert(
    store.isPathContained('/Data/Agent/credentials.enc', '/data/agent', 'linux') === false,
    '1.2 linux (case-sensitive): /Data/Agent/... is NOT contained in /data/agent',
  )
  assert(
    store.isPathContained('/Data/Café/credentials.enc', '/data/café', 'darwin') === true,
    '1.3 darwin: NFC folding contains decomposed-Unicode candidate',
  )
  assert(
    store.isPathContained('/data/agent', '/data/agent', 'darwin') === true &&
      store.isPathContained('/data/agent2/x', '/data/agent', 'darwin') === false,
    '1.4 darwin: equal path contained, sibling prefix (agent2) is not',
  )

  const sess = sessionStore.ensureSessionDir('sess_r3_jail', 'r3 jail')
  const sid = sess.sessionId
  const sessionDir = sessionStore.resolveSessionAbsolutePath(sid)
  assert(!!sessionDir, '1.5 test session dir resolved')
  mkdirSync(sessionDir, { recursive: true })

  for (const dir of ['channels', 'bots', 'logs', 'agent']) {
    mkdirSync(join(dataRoot, dir), { recursive: true })
    writeFileSync(join(dataRoot, dir, 'secret.txt'), 'host-owned secret')
    assert(
      throwMessage(() => store.resolveArtifactPath(`${dir}/secret.txt`)) === 'Path escapes data root',
      `1.6 resolveArtifactPath blocks dataRoot/${dir}/secret.txt`,
    )
    assert(
      throwMessage(() => store.resolveArtifactPathForSession(join(dataRoot, dir, 'secret.txt'), sid)) ===
        'Path escapes session directory',
      `1.7 resolveArtifactPathForSession blocks absolute dataRoot/${dir}/secret.txt`,
    )
  }
  writeFileSync(join(dataRoot, 'agent', 'credentials.enc'), 'sealed')
  assert(
    throwMessage(() => store.resolveArtifactPath('agent/credentials.enc')) === 'Path escapes data root',
    '1.8 resolveArtifactPath blocks agent/credentials.enc',
  )
  writeFileSync(join(dataRoot, 'bots.json'), '{"bots":[]}')
  assert(
    throwMessage(() => store.resolveArtifactPath('bots.json')) === 'Path escapes data root',
    '1.9 resolveArtifactPath blocks dataRoot/bots.json',
  )
  assert(
    throwMessage(() => store.resolveArtifactPathForSession(join(dataRoot, 'bots.json'), sid)) ===
      'Path escapes session directory',
    '1.10 resolveArtifactPathForSession blocks absolute dataRoot/bots.json',
  )
  // Case-variant on darwin: the sensitive guard folds via isPathContained(platform),
  // which 1.1 proved folds case on darwin. Pin the delegation in source.
  const storeSrc = readFileSync(new URL('./store.ts', import.meta.url), 'utf8')
  assert(
    /function isSensitiveDataRootPath\([\s\S]*?isPathContained\(abs, join\(root, rel\), platform\)/.test(storeSrc),
    '1.11 isSensitiveDataRootPath delegates to isPathContained(abs, join(root,rel), platform) — darwin case-folds Agent/credentials.enc into the agent jail',
  )
  assert(
    storeSrc.includes("'channels'") && storeSrc.includes("'bots'") &&
      storeSrc.includes("'logs'") && storeSrc.includes("'bots.json'"),
    '1.12 sensitive lists name channels/bots/logs dirs and bots.json file',
  )
  assert(
    /function isInsideSessionTree\(abs: string, sessionId: string \| undefined\): boolean \{[\s\S]*?return isPathContained\(abs, root\)/.test(storeSrc),
    '1.13 isInsideSessionTree delegates to isPathContained (no raw startsWith jail)',
  )

  writeFileSync(join(sessionDir, 'ok.txt'), 'legit')
  assert(
    store.resolveArtifactPathForSession('ok.txt', sid) === normalizePath(join(sessionDir, 'ok.txt')),
    '1.14 normal session file still resolves',
  )
  assert(
    store.resolveArtifactPathForSession(join(sessionDir, 'ok.txt'), sid) === normalizePath(join(sessionDir, 'ok.txt')),
    '1.15 normal session file resolves via absolute path too',
  )
  assert(
    store.resolveArtifactPath(`sessions/${sid.split('/').pop() ?? ''}/ok.txt`) !== null ||
      typeof store.resolveArtifactPath('ok.txt') === 'string',
    '1.16 resolveArtifactPath permits an ordinary dataRoot-relative name',
  )

  // ── 2. export.ts: exportFileName normalisation ──
  assert(exportFileName('Final Report', '.pdf') === 'Final Report.pdf', '2.1 no double dot with dotted ext')
  assert(exportFileName('My Notes', '') === 'My Notes', '2.2 no trailing dot with empty ext')
  assert(
    exportFileName('a:b*c?d"e<f>g|h', '.txt') === 'a_b_c_d_e_f_g_h.txt',
    `2.3 Windows-illegal chars replaced (got ${exportFileName('a:b*c?d"e<f>g|h', '.txt')})`,
  )
  assert(!/[:*?"<>|/\\]/.test(exportFileName('a:b*c?d"e<f>g|h', '.txt').slice(0, -'.txt'.length)), '2.4 no illegal char survives in base')
  assert(exportFileName('CON', '.txt') === '_CON.txt', '2.5 reserved CON prefixed')
  assert(exportFileName('nul', '') === '_nul', '2.6 reserved nul prefixed, no ext dot')
  assert(exportFileName('COM1', 'log') === '_COM1.log', '2.7 reserved COM1 prefixed, bare ext normalised')
  const trailing = exportFileName('trailing...  ', '.md')
  assert(trailing === 'trailing.md', `2.8 trailing dots/spaces stripped before ext (got ${JSON.stringify(trailing)})`)
  assert(!/[. ]\.md$/.test(trailing), '2.9 no dot/space immediately before .md')

  // ── 3. pptxMedia budget + ipc hydrate LRU ──
  const fakeEntry = (text, declared) => ({
    _data: { uncompressedSize: declared ?? Buffer.byteLength(text) },
    async: async () => Buffer.from(text, 'utf8'),
  })
  const streamEntry = (chunks) => ({ nodeStream: () => Readable.from(chunks.map((c) => Buffer.from(c, 'utf8'))) })

  {
    const budget = createZipReadBudget({ maxEntryBytes: 8, maxTotalBytes: 100, maxEntries: 10 })
    const ok = await readZipEntryBuffer(fakeEntry('12345678'), budget)
    assert(Buffer.isBuffer(ok) && ok.toString('utf8') === '12345678', '3.1 read within budget succeeds (async entry)')
  }
  {
    const budget = createZipReadBudget({ maxEntryBytes: 4, maxTotalBytes: 100, maxEntries: 10 })
    await assertRejectsAsync(
      () => readZipEntryBuffer(fakeEntry('12345'), budget),
      /entry exceeds 4 bytes/,
      '3.2 entry exceeding maxEntryBytes rejected',
    )
  }
  {
    // Streaming path: chunks accumulate past the per-entry cap mid-stream.
    const budget = createZipReadBudget({ maxEntryBytes: 4, maxTotalBytes: 100, maxEntries: 10 })
    await assertRejectsAsync(
      () => readZipEntryBuffer(streamEntry(['12', '345']), budget),
      /entry exceeds 4 bytes/,
      '3.3 streamed entry exceeding maxEntryBytes rejected mid-stream',
    )
    const okBudget = createZipReadBudget({ maxEntryBytes: 16, maxTotalBytes: 100, maxEntries: 10 })
    const s = await readZipEntryString(streamEntry(['hel', 'lo']), okBudget)
    assert(s === 'hello', '3.4 streamed read within budget succeeds as string')
  }
  {
    const budget = createZipReadBudget({ maxEntryBytes: 100, maxTotalBytes: 10, maxEntries: 10 })
    await readZipEntryBuffer(fakeEntry('123456'), budget) // 6 of 10 total
    await assertRejectsAsync(
      () => readZipEntryBuffer(fakeEntry('123456'), budget),
      /total uncompressed size exceeds 10 bytes/,
      '3.5 cumulative reads exceeding maxTotalBytes rejected',
    )
  }
  {
    const budget = createZipReadBudget({ maxEntryBytes: 100, maxTotalBytes: 100, maxEntries: 1 })
    await readZipEntryString(fakeEntry('ab'), budget)
    await assertRejectsAsync(
      () => readZipEntryString(fakeEntry('cd'), budget),
      /entry count limit exceeded \(1\)/,
      '3.6 reads exceeding maxEntries rejected',
    )
  }
  assert(
    createZipReadBudget().maxEntries >= 1 && createZipReadBudget().maxEntryBytes > 0,
    '3.7 default budget has sane caps',
  )

  const ipc = await import('./ipc.ts')
  const ipcSrc = readFileSync(new URL('./ipc.ts', import.meta.url), 'utf8')
  assert(
    /const HYDRATE_CACHE_MAX = 64/.test(ipcSrc),
    '3.8 ipc.ts caps hydrateCache at HYDRATE_CACHE_MAX = 64',
  )
  assert(
    /while \(hydrateCache\.size > HYDRATE_CACHE_MAX\) \{[\s\S]*?hydrateCache\.delete\(oldest\)/.test(ipcSrc),
    '3.9 hydrateCacheSet evicts oldest entries while over cap (LRU eviction)',
  )
  assert(
    /function hydrateCacheGet[\s\S]*?hydrateCache\.delete\(key\)[\s\S]*?hydrateCache\.set\(key, hit\)/.test(ipcSrc),
    '3.10 hydrateCacheGet touches LRU order (delete + re-set on hit)',
  )
  assert(typeof ipc.__testHydrateCacheSize === 'function', '3.11 __testHydrateCacheSize exported')
  ipc.__testClearHydrateCache()
  assert(ipc.__testHydrateCacheSize() === 0, '3.12 cleared hydrate cache reports size 0')

  // ── 4. settings/store.ts: corrupt backup, no mtime pinning, fail-closed ──
  settings.setSettingsDataRoot(settingsRoot)
  const settingsPath = join(settingsRoot, 'settings.json')
  const corruptRaw = '{"version":2,"agentSandbox":tr'
  writeFileSync(settingsPath, corruptRaw)
  const corruptStat = statSync(settingsPath)

  const defaults = settings.getMainSettings()
  assert(defaults && defaults.version === 2, '4.1 corrupt settings.json loads as defaults (no throw)')
  const backups1 = readdirSync(settingsRoot).filter((f) => /^settings\.json\.corrupt\.\d+\.bak$/.test(f))
  assert(backups1.length === 1, `4.2 exactly one timestamped corrupt backup created (got ${backups1.length})`)
  assert(
    readFileSync(join(settingsRoot, backups1[0]), 'utf8') === corruptRaw,
    '4.3 backup preserves the corrupt bytes verbatim',
  )
  settings.getMainSettings()
  const backups2 = readdirSync(settingsRoot).filter((f) => /^settings\.json\.corrupt\.\d+\.bak$/.test(f))
  assert(backups2.length === 1, '4.4 repeat read of same corrupt file does not spam backups')

  // No mtime pinning: replace corrupt bytes with valid settings but restore the
  // corrupt file's exact mtime — a pinned cache (cacheMtimeMs === corrupt mtime)
  // would serve stale defaults; correct behaviour (-2 sentinel) reloads.
  const valid = { version: 2, agentSandbox: false, agentSelfImprove: false, sandboxHardening: false, customModels: [], lastModel: null, thinkingLevels: {}, oauthModelOverrides: {} }
  writeFileSync(settingsPath, JSON.stringify(valid))
  utimesSync(settingsPath, corruptStat.atime, corruptStat.mtime)
  const reloaded = settings.getMainSettings()
  assert(
    reloaded.agentSandbox === false && reloaded.agentSelfImprove === false,
    '4.5 fixing settings.json (same mtime as corrupt file) reloads cleanly — corrupt mtime was not pinned',
  )
  assert(
    readdirSync(settingsRoot).filter((f) => /^settings\.json\.corrupt\.\d+\.bak$/.test(f)).length === 1,
    '4.6 clean reload creates no new backup',
  )

  const settingsSrc = readFileSync(new URL('../settings/store.ts', import.meta.url), 'utf8')
  assert(
    settingsSrc.includes("'EBUSY'") && settingsSrc.includes("'EPERM'") && settingsSrc.includes("'EACCES'"),
    '4.7 transient read codes EBUSY/EPERM/EACCES recognised',
  )
  assert(
    /LOAD_RETRY_BACKOFF_MS/.test(settingsSrc) && /isTransientReadCode\(code\) && delay !== undefined/.test(settingsSrc),
    '4.8 bounded retry backoff on transient reads',
  )
  assert(
    settingsSrc.includes('cacheMtimeMs = lastLoadFailed ? -2 : mtime'),
    '4.9 failed loads are not pinned (cacheMtimeMs = -2 sentinel)',
  )
  assert(
    /if \(lastLoadWasTransient\) \{[\s\S]*?throw new Error\(\s*`settings\.json is temporarily unreadable/.test(settingsSrc),
    '4.10 setMainSettings fails closed when lastLoadWasTransient',
  )
  assert(
    /if \(!lastBackupOk\) \{[\s\S]*?throw new Error\('settings\.json is corrupt and could not be backed up/.test(settingsSrc),
    '4.11 setMainSettings fails closed when corrupt backup failed',
  )
  assert(
    settingsSrc.includes('settings.json is corrupt') && settingsSrc.includes('.corrupt.${ts}.bak'),
    '4.12 timestamped backup naming (.corrupt.<ts>.bak) in source',
  )

  // ── 5. uiEvents.ts: seq cache + truncation/deletion invalidation ──
  uiEvents.__testClearLastSeqCache()
  const uiSess = sessionStore.ensureSessionDir('sess_r3_uievents', 'r3 ui')
  const uiDir = sessionStore.resolveSessionAbsolutePath(uiSess.sessionId)
  const uiPath = join(uiDir, uiEvents.UI_EVENTS_FILENAME)

  const a1 = uiEvents.appendUiEvent(uiSess.sessionId, 'msg', 'm1', { x: 1 })
  const a2 = uiEvents.appendUiEvent(uiSess.sessionId, 'msg', 'm2', { x: 2 })
  const a3 = uiEvents.appendUiEvent(uiSess.sessionId, 'title', 't1', { title: 'hi' })
  assert(a1.ok && a1.seq === 1 && a2.ok && a2.seq === 2 && a3.ok && a3.seq === 3,
    `5.1 appends increment seq sequentially (1,2,3 — got ${a1.seq},${a2.seq},${a3.seq})`)
  assert(uiEvents.__testLastSeqCacheSize() > 0, '5.2 lastSeqByFile cache populated after appends')

  // Truncate to empty → cache invalidated, next seq resets to 1.
  writeFileSync(uiPath, '')
  const b1 = uiEvents.appendUiEvent(uiSess.sessionId, 'msg', 'm3', { x: 3 })
  assert(b1.ok && b1.seq === 1, `5.3 truncated-to-empty file resets seq to 1 (got ${b1.seq})`)

  // Delete + recreate → next seq resets to 1.
  rmSync(uiPath, { force: true })
  const c1 = uiEvents.appendUiEvent(uiSess.sessionId, 'msg', 'm4', { x: 4 })
  assert(c1.ok && c1.seq === 1, `5.4 deleted file resets seq to 1 (got ${c1.seq})`)
  const c2 = uiEvents.appendUiEvent(uiSess.sessionId, 'msg', 'm5', { x: 5 })
  assert(c2.ok && c2.seq === 2, '5.5 recreated file increments from 1 again')
  assert(uiEvents.__testLastSeqCacheSize() > 0, '5.6 cache repopulated after recreate')

  // External rewrite with a different size must invalidate the cache and
  // continue from the file's actual tail seq (41 → 42), not the stale cache.
  writeFileSync(uiPath, JSON.stringify({ v: 1, seq: 41, ts: Date.now(), k: 'msg', id: 'ext', d: {} }) + '\n')
  const d1 = uiEvents.appendUiEvent(uiSess.sessionId, 'msg', 'm6', { x: 6 })
  assert(d1.ok && d1.seq === 42, `5.7 external rewrite invalidates cache, continues at 42 (got ${d1.seq})`)

  // ── 6. session/store.ts: corrupt sessions index must survive sweep ──
  const indexPath = join(dataRoot, 'sessions', 'index.json')
  mkdirSync(join(dataRoot, 'sessions'), { recursive: true })
  const corruptIndex = '{"version":1,"items":[{"sessionId":'
  writeFileSync(indexPath, corruptIndex)
  let sweepResult
  let sweepThrew = null
  try { sweepResult = sessionStore.sweepDraftSessions() } catch (err) { sweepThrew = err }
  assert(sweepThrew === null, `6.1 sweepDraftSessions does not throw on corrupt index (threw: ${sweepThrew})`)
  assert(
    sweepResult && Array.isArray(sweepResult.pruned) && sweepResult.pruned.length === 0,
    `6.2 sweepDraftSessions returns {pruned:[]} on corrupt index (got ${JSON.stringify(sweepResult)})`,
  )
  assert(
    readFileSync(indexPath, 'utf8') === corruptIndex,
    '6.3 corrupt sessions/index.json bytes left untouched on disk',
  )

  console.log(`OK: ${passed} assertions passed (r3 durability + security)`)
} finally {
  for (const r of roots) { try { rmSync(r, { recursive: true, force: true }) } catch { /* best-effort */ } }
  try { rmSync(stubDir, { recursive: true, force: true }) } catch { /* best-effort */ }
}
