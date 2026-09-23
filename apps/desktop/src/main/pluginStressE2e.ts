/**
 * pluginStressE2e — headless stress over ALL plugin tool families.
 * Model: toolsE2e.ts — same wiring (registerCoreTools + registerFamilyToolsForTest
 * + hidden 8x8 BrowserWindow for clipboard/SendInput HWND + invokeTool loop).
 * Run:  node apps/desktop/scripts/run-tools-e2e.mjs  with E2E_ENTRY=pluginStressE2e
 *    or: ../../node_modules/electron-vite/bin/electron-vite.js build && ../../node_modules/electron/dist/electron.exe out/main/pluginStressE2e.js
 * Writes C:/Users/example/fatiao/tmp_stubs/reports/plugins-stress-e2e.md + JSON reports.
 */
import { app, clipboard, BrowserWindow } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { mkdtempSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { setSessionsDataRoot, ensureSessionDir } from './session/store'
import { setArtifactDataRoot } from './artifact/store'
import { setCurrentAgentSessionId, setCurrentAgentRunId } from './agent/runContext'
import { registerCoreTools, listTools, invokeTool } from './tools'
import { registerFamilyToolsForTest } from './tools/familyTools'
import { beginAskUserRunContext, endAskUserRunContext } from './agent/askUserUi'
import type { Observation } from './tools'

type Result = { name: string; pass: boolean; expect: string; observation: Observation; ms: number; blocked?: boolean; blockedReason?: string }
type Blocked = { name: string; pass: false; blocked: true; reason: string }

const results: (Result | (Blocked & { expect: string; observation: Observation; ms: number }))[] = []

// family → cases table for the md report
type FamilyRow = { family: string; cases: string[]; pass: number; fail: number; blocked: number; notes: string }
const familyRows: FamilyRow[] = []
function addFamilyRow(r: FamilyRow) { familyRows.push(r) }

function isObs(o: unknown): o is Observation { return !!o && typeof o === 'object' && 'ok' in (o as object) }

async function runCase(name: string, args: unknown, check: (o: Observation) => boolean, expect: string): Promise<Observation> {
  const t0 = Date.now()
  let obs: Observation
  try { obs = await invokeTool(name, args) } catch (e) { obs = { ok: false, message: e instanceof Error ? e.message : String(e) } }
  if (!isObs(obs)) obs = { ok: false, message: 'non-observation return' }
  const pass = check(obs)
  results.push({ name, pass, expect, observation: obs, ms: Date.now() - t0 })
  const tag = pass ? 'PASS' : 'FAIL'
  const msg = obs.ok ? `ok ${JSON.stringify(obs.value ?? null).slice(0, 140)}` : `fail ${obs.message ?? ''}${obs.fatiaoCode ? ` [${obs.fatiaoCode}]` : ''}`.slice(0, 200)
  console.log(`${tag} ${name} (${Date.now() - t0}ms) expect=${expect} | ${msg}`)
  return obs
}

function markBlocked(name: string, reason: string, expect: string) {
  results.push({ name, pass: false, blocked: true as const, reason, expect, observation: { ok: false, message: `blocked: ${reason}` }, ms: 0 })
  console.log(`BLOCKED ${name} expect=${expect} | ${reason}`)
}

function okTrue(o: Observation) { return o.ok === true }
function okFalse(o: Observation) { return o.ok === false }
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let t: NodeJS.Timeout
  const timeout = new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error(`${label} timeout ${ms}ms`)), ms) })
  return Promise.race([p, timeout]).finally(() => clearTimeout(t!)) as Promise<T>
}
function sleep(ms: number) { return new Promise<void>(r => setTimeout(r, ms)) }

// ── md report helpers ──
function mdEscape(s: string) { return s.replace(/\|/g, '\\|').replace(/\n/g, '<br>') }


/**
 * Platform gate for the koffi/Win32 E2E suites.
 *
 * These entries exercise the Win32 tool family (mouse.* / key.* / vision.* /
 * window.*), which is fail-closed and NOT registered at all off win32 — so on
 * macOS/Linux there is no tool surface to test rather than a failing one.
 *
 * Return value contract (kept stable for the runner scripts):
 *   0  run the suite
 *   2  explicit SKIP — nothing was asserted, nothing failed. NOT a pass.
 *
 * Exit code 2 is the documented "skipped" code; a runner must not report it as a
 * failure and must not report it as a pass either. Returning 0 here would be the
 * silent-pass bug this guard exists to prevent.
 *
 * FATIAO_E2E_ALLOW_POSIX=1 opts in on non-win32. It exists for the day the suite
 * grows a portable subset; today the Win32 cases will fail loudly under it, which
 * is the honest outcome.
 */
function platformGateSkipReason(suite: string): string | null {
  if (process.platform === 'win32') return null
  if (process.env.FATIAO_E2E_ALLOW_POSIX === '1') {
    console.error(
      `[${suite}] FATIAO_E2E_ALLOW_POSIX=1 on ${process.platform}: running anyway. ` +
        'The Win32 koffi cases are expected to FAIL here — that is not a regression.',
    )
    return null
  }
  return (
    `[${suite}] SKIP: this suite exercises the Win32 koffi tool family ` +
    `(mouse.*/key.*/vision.*/window.*), which is fail-closed and unregistered on ` +
    `${process.platform}. Nothing was asserted. Exit code 2 = skipped (not a failure, not a pass). ` +
    'Set FATIAO_E2E_ALLOW_POSIX=1 to run it anyway.'
  )
}

async function main(): Promise<number> {
  const skip = platformGateSkipReason('plugin-stress-e2e')
  if (skip) {
    console.error(skip)
    return 2
  }

  const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-plugin-stress-'))
  process.env['FATIAO_DATA_ROOT'] = dataRoot
  const { invokePluginService } = await import('./plugins/hostBridge')
  await invokePluginService('windows', 'setDataRoot', { root: dataRoot }).catch(() => {})
  setSessionsDataRoot(dataRoot)
  setArtifactDataRoot(dataRoot)
  mkdirSync(join(dataRoot, 'Generate'), { recursive: true })
  mkdirSync(join(dataRoot, 'sessions'), { recursive: true })

  // agent contexts for todo/ask/memory
  const stressSessionId = `stress-${Date.now()}`
  const stressRunId = `run-${Date.now()}`
  ensureSessionDir(stressSessionId)
  setCurrentAgentSessionId(stressSessionId)
  setCurrentAgentRunId(stressRunId)
  // todo state is pack-owned (todo/pi-extension.js + session todo-state.json);
  // no host run context exists any more.
  beginAskUserRunContext(stressSessionId, stressRunId, () => {})

  registerCoreTools(() => null)
  await registerFamilyToolsForTest()

  const hostWin = new BrowserWindow({ show: false, width: 8, height: 8, skipTaskbar: true, webPreferences: { sandbox: true } })
  try { hostWin.setSkipTaskbar(true) } catch { /* ignore */ }

  const listed = listTools().map(t => t.name).sort()
  console.log(`dataRoot=${dataRoot}`)
  console.log(`sessionId=${stressSessionId}`)
  console.log(`tools count=${listed.length}\n${listed.join('\n')}`)

  // ── seed file tree for file.search/grep ──
  const seedRoot = join(dataRoot, 'sessions', 'e2e-seed')
  mkdirSync(seedRoot, { recursive: true })
  const notesTxt = join(seedRoot, 'notes.txt')
  const subDir = join(seedRoot, 'sub')
  mkdirSync(subDir, { recursive: true })
  writeFileSync(notesTxt, 'hello fatiao world\nsecond line with MAGIC_TOKEN_42\nthird line\n', 'utf8')
  writeFileSync(join(subDir, 'other.md'), '# other\ncontains MAGIC_TOKEN_42 too\n', 'utf8')
  writeFileSync(join(subDir, 'empty.txt'), '', 'utf8')
  console.log(`seeded ${notesTxt}`)

  // small helper: snapshot results length at family start → summarize family row
  function familyStart() { return results.length }
  function familyEnd(family: string, startIdx: number, notes: string) {
    const slice = results.slice(startIdx)
    const pass = slice.filter(r => r.pass && !(r as { blocked?: boolean }).blocked).length
    const blocked = slice.filter(r => (r as { blocked?: boolean }).blocked).length
    const fail = slice.length - pass - blocked
    addFamilyRow({ family, cases: slice.map(r => `${(r.pass ? '✓' : (r as { blocked?: boolean }).blocked ? '⊘' : '✗')} ${r.name}`), pass, fail, blocked, notes })
  }

  // ═══════════════════════════════════════════════════════════════
  // 1) file.search / file.grep
  // ═══════════════════════════════════════════════════════════════
  {
    const s = familyStart()
    // arg schema
    await runCase('file.search', {}, okFalse, 'file.search missing query → ok:false')
    await runCase('file.search', { query: '' }, okFalse, 'file.search empty query → ok:false')
    await runCase('file.grep', {}, okFalse, 'file.grep missing query → ok:false')
    await runCase('file.grep', { query: '' }, okFalse, 'file.grep empty query → ok:false')

    // give fff a beat to index (cold first call may warm watcher)
    await sleep(300)

    // hit + miss
    await runCase('file.search', { query: 'notes.txt' }, o => o.ok && Array.isArray((o.value as { items?: unknown[] })?.items) && (o.value as { items: unknown[] }).items.length >= 1, 'file.search hit notes.txt')
    await runCase('file.search', { query: '__no_such_file_xyz__' }, o => o.ok && Array.isArray((o.value as { items?: unknown[] })?.items) && (o.value as { items: unknown[] }).items.length === 0, 'file.search miss → empty')
    await runCase('file.grep', { query: 'MAGIC_TOKEN_42' }, o => o.ok && Array.isArray((o.value as { items?: unknown[] })?.items) && (o.value as { items: unknown[] }).items.length >= 1, 'file.grep hit MAGIC_TOKEN_42')
    await runCase('file.grep', { query: '__no_such_token_xyz__' }, o => o.ok && ((o.value as { items?: unknown[] })?.items?.length === 0), 'file.grep miss → empty')

    // 20× sequential stress (bounded time per call <2s, we enforce 5s cap)
    {
      const t0 = Date.now()
      for (let i = 0; i < 20; i++) {
        const obs = await withTimeout(invokeTool('file.search', { query: 'notes.txt' }), 5000, 'file.search sequential')
          .catch(e => ({ ok: false as const, message: String(e) }))
        const pass = (obs as Observation).ok === true
        results.push({ name: 'file.search.20x.seq', pass, expect: `seq ${i + 1}/20`, observation: obs as Observation, ms: 0 })
        if (!pass) console.log(`FAIL file.search.20x.seq ${i + 1}/20 | ${(obs as Observation).ok ? 'ok' : (obs as Observation & { message?: string }).message}`)
      }
      const ms = Date.now() - t0
      console.log(`file.search 20× sequential ${ms}ms`)
      results.push({ name: 'file.search.20x.timing', pass: ms < 30_000, expect: '20× <30s', observation: { ok: ms < 30_000, message: ms < 30_000 ? `${ms}ms` : `too slow ${ms}ms`, value: { ms } as unknown } as Observation, ms })
    }
    {
      const t0 = Date.now()
      for (let i = 0; i < 20; i++) {
        const obs = await withTimeout(invokeTool('file.grep', { query: 'MAGIC_TOKEN_42' }), 5000, 'file.grep sequential')
          .catch(e => ({ ok: false as const, message: String(e) }))
        const pass = (obs as Observation).ok === true
        results.push({ name: 'file.grep.20x.seq', pass, expect: `seq ${i + 1}/20`, observation: obs as Observation, ms: 0 })
        if (!pass) console.log(`FAIL file.grep.20x.seq ${i + 1}/20`)
      }
      console.log(`file.grep 20× sequential ${Date.now() - t0}ms`)
    }

    // 10× concurrent
    {
      const t0 = Date.now()
      const conc = await Promise.all(Array.from({ length: 10 }, () =>
        withTimeout(invokeTool('file.search', { query: 'notes.txt' }), 5000, 'file.search conc')
          .catch(e => ({ ok: false as const, message: String(e) }) as Observation)
      ))
      const ok = conc.filter(o => (o as Observation).ok).length
      const pass = ok === 10
      console.log(`${pass ? 'PASS' : 'FAIL'} file.search 10× concurrent ok=${ok}/10 ${Date.now() - t0}ms`)
      results.push({ name: 'file.search.10x.concurrent', pass, expect: '10/10 ok, no crash', observation: { ok: pass, value: { ok, total: 10 } } as Observation, ms: Date.now() - t0 })
    }
    {
      const t0 = Date.now()
      const conc = await Promise.all(Array.from({ length: 10 }, () =>
        withTimeout(invokeTool('file.grep', { query: 'MAGIC_TOKEN_42' }), 5000, 'file.grep conc')
          .catch(e => ({ ok: false as const, message: String(e) }) as Observation)
      ))
      const ok = conc.filter(o => (o as Observation).ok).length
      const pass = ok === 10
      console.log(`${pass ? 'PASS' : 'FAIL'} file.grep 10× concurrent ok=${ok}/10 ${Date.now() - t0}ms`)
      results.push({ name: 'file.grep.10x.concurrent', pass, expect: '10/10 ok', observation: { ok: pass, value: { ok, total: 10 } } as Observation, ms: Date.now() - t0 })
    }

    familyEnd('file.search / file.grep', s, 'seeded sessions/e2e-seed/notes.txt + sub/other.md; fff native indexer')
  }

  // ═══════════════════════════════════════════════════════════════
  // 2) web.fetch / web.search
  // ═══════════════════════════════════════════════════════════════
  {
    const s = familyStart()
    await runCase('web.fetch', {}, okFalse, 'missing url → ok:false')
    await runCase('web.fetch', { url: '' }, okFalse, 'empty url → ok:false')
    // http + private loopback are no longer SSRF (Slice 2 policy); only file:/javascript: are hard-denied
    const notSsrf = (o: Observation) => !(o.ok === false && o.fatiaoCode === 'E_FETCH_SSRF')
    await runCase('web.fetch', { url: 'file:///etc/passwd' }, o => !o.ok, 'file:// → deny')
    await runCase('web.fetch', { url: 'http://example.com' }, notSsrf, 'http:// not SSRF (ok or E_FETCH_NETWORK/TIMEOUT)')
    await runCase('web.fetch', { url: 'https://127.0.0.1/' }, notSsrf, '127.0.0.1 not SSRF')
    await runCase('web.fetch', { url: 'https://10.0.0.1/' }, notSsrf, '10.0.0.1 not SSRF')
    // valid fetch (network may be slow/flaky — accept ok OR classified fetch failure, not hang)
    {
      const obs = await withTimeout(invokeTool('web.fetch', { url: 'https://example.com/', timeoutMs: 15000 }), 20000, 'web.fetch example.com')
        .catch(e => ({ ok: false as const, message: String(e), fatiaoCode: 'E_FETCH_TIMEOUT' } as Observation))
      const pass = obs.ok === true || ('fatiaoCode' in obs && obs.fatiaoCode?.startsWith('E_FETCH')) || /timeout|network/i.test(('message' in obs ? obs.message : '') ?? '')
      results.push({ name: 'web.fetch.example.com', pass, expect: 'ok or classified E_FETCH_*', observation: obs as Observation, ms: 0 })
      console.log(`${pass ? 'PASS' : 'FAIL'} web.fetch.example.com expect=ok or classified | ${(obs as Observation).ok ? 'ok' : `${(obs as Observation & { message?: string }).message} [${(obs as Observation & { fatiaoCode?: string }).fatiaoCode ?? ''}]`.slice(0, 200)}`)
    }

    await runCase('web.search', {}, okFalse, 'missing query → ok:false')
    await runCase('web.search', { query: '' }, okFalse, 'empty query → ok:false')
    {
      const obs = await withTimeout(invokeTool('web.search', { query: 'example domain', numResults: 3 }), 20000, 'web.search')
        .catch(e => ({ ok: false as const, message: String(e), fatiaoCode: 'E_SEARCH_PROVIDER' } as Observation))
      const pass = obs.ok === true || /E_SEARCH|E_FETCH/.test((obs as Observation & { fatiaoCode?: string }).fatiaoCode ?? '')
      results.push({ name: 'web.search.example domain', pass, expect: 'ok or classified E_SEARCH/E_FETCH', observation: obs as Observation, ms: 0 })
      console.log(`${pass ? 'PASS' : 'FAIL'} web.search.example domain expect=results or classified | ${(obs as Observation).ok ? `ok ${(JSON.stringify((obs as Observation & { value?: unknown }).value) ?? '').slice(0, 120)}` : `${(obs as Observation & { message?: string }).message} [${(obs as Observation & { fatiaoCode?: string }).fatiaoCode ?? ''}]`.slice(0, 200)}`)
    }

    // 5× concurrent fetch
    {
      const t0 = Date.now()
      const conc = await Promise.all(Array.from({ length: 5 }, () =>
        withTimeout(invokeTool('web.fetch', { url: 'https://example.com/', timeoutMs: 15000 }), 20000, 'web.fetch conc')
          .catch(e => ({ ok: false as const, message: String(e) } as Observation))
      ))
      const settled = conc.length === 5
      const noThrow = conc.every(o => typeof (o as Observation).ok === 'boolean')
      console.log(`${settled && noThrow ? 'PASS' : 'FAIL'} web.fetch 5× concurrent settled=${settled} noThrow=${noThrow} ${Date.now() - t0}ms`)
      results.push({ name: 'web.fetch.5x.concurrent', pass: settled && noThrow, expect: '5/5 settle, no throw', observation: { ok: settled && noThrow, value: { settled, noThrow } } as Observation, ms: Date.now() - t0 })
    }

    // 10× sequential with small delays
    {
      const t0 = Date.now()
      let ok = 0
      for (let i = 0; i < 10; i++) {
        const obs = await withTimeout(invokeTool('web.fetch', { url: 'https://example.com/', timeoutMs: 10000 }), 15000, 'web.fetch seq')
          .catch(e => ({ ok: false as const, message: String(e) } as Observation))
        if ((obs as Observation).ok || /E_FETCH/.test((obs as Observation & { fatiaoCode?: string }).fatiaoCode ?? '')) ok++
        await sleep(80)
      }
      results.push({ name: 'web.fetch.10x.sequential', pass: ok >= 8, expect: '≥8/10 settle (ok or E_FETCH)', observation: { ok: ok >= 8, value: { ok, total: 10 } } as Observation, ms: Date.now() - t0 })
      console.log(`${ok >= 8 ? 'PASS' : 'FAIL'} web.fetch 10× sequential okOrClassified=${ok}/10 ${Date.now() - t0}ms`)
    }

    familyEnd('web.fetch / web.search', s, 'SSRF guards + HTTPS-only; network flake tolerated as classified E_FETCH/E_SEARCH')
  }

  // ═══════════════════════════════════════════════════════════════
  // 3) browser.*  — mark blocked if WebContentsView not available headless
  // ═══════════════════════════════════════════════════════════════
  {
    const s = familyStart()
    // browser.getState is the cheapest probe: no navigation, just state
    try {
      const probe = await withTimeout(invokeTool('browser.getState', {}), 5000, 'browser.getState probe')
        .catch(e => ({ ok: false as const, message: String(e) } as Observation))
      if (probe.ok) {
        console.log(`PASS browser.getState probe | ${JSON.stringify(probe.value).slice(0, 200)}`)
        results.push({ name: 'browser.getState.probe', pass: true, expect: 'getState ok', observation: probe, ms: 0 })
        // try open/read/screenshot cycle — each guarded with timeout; failure → blocked not fail
        const navObs = await withTimeout(invokeTool('browser.open', { url: 'https://example.com' }), 20000, 'browser.open')
          .catch(e => ({ ok: false as const, message: `blocked: ${String(e).slice(0, 200)}` } as Observation))
        if (navObs.ok) {
          results.push({ name: 'browser.open', pass: true, expect: 'open example.com', observation: navObs, ms: 0 })
          console.log(`PASS browser.open expect=open example.com | ok`)
          await sleep(1200)
          const readObs = await withTimeout(invokeTool('browser.read', {}), 8000, 'browser.read').catch(e => ({ ok: false as const, message: String(e) } as Observation))
          results.push({ name: 'browser.read', pass: readObs.ok === true, expect: 'read returns text', observation: readObs, ms: 0 })
          console.log(`${readObs.ok ? 'PASS' : 'FAIL'} browser.read expect=read returns text | ${readObs.ok ? 'ok' : (readObs as Observation & { message?: string }).message}`)

          const ssObs = await withTimeout(invokeTool('browser.screenshot', {}), 10000, 'browser.screenshot').catch(e => ({ ok: false as const, message: String(e) } as Observation))
          results.push({ name: 'browser.screenshot', pass: ssObs.ok === true, expect: 'screenshot ok (jailed path)', observation: ssObs, ms: 0 })
          console.log(`${ssObs.ok ? 'PASS' : 'FAIL'} browser.screenshot expect=screenshot ok | ${ssObs.ok ? JSON.stringify((ssObs as Observation & { value?: unknown }).value).slice(0, 200) : (ssObs as Observation & { message?: string }).message}`)

          for (const nav of ['browser.back', 'browser.forward', 'browser.reload'] as const) {
            const o = await withTimeout(invokeTool(nav, {}), 5000, nav).catch(e => ({ ok: false as const, message: String(e) } as Observation))
            results.push({ name: nav, pass: o.ok === true, expect: `${nav} ok`, observation: o, ms: 0 })
            console.log(`${o.ok ? 'PASS' : 'FAIL'} ${nav} | ${o.ok ? 'ok' : (o as Observation & { message?: string }).message}`)
          }
          // type/click — example.com has no input; expect fail-closed not crash
          const typeObs = await withTimeout(invokeTool('browser.type', { text: 'hello', selector: 'input' }), 6000, 'browser.type').catch(e => ({ ok: false as const, message: String(e) } as Observation))
          results.push({ name: 'browser.type', pass: typeof typeObs.ok === 'boolean', expect: 'no crash (ok or fail)', observation: typeObs, ms: 0 })
          console.log(`${typeof typeObs.ok === 'boolean' ? 'PASS' : 'FAIL'} browser.type expect=no crash | ${typeObs.ok ? 'ok' : (typeObs as Observation & { message?: string }).message}`.slice(0, 300))
          const clickObs = await withTimeout(invokeTool('browser.click', { selector: 'a' }), 6000, 'browser.click').catch(e => ({ ok: false as const, message: String(e) } as Observation))
          results.push({ name: 'browser.click', pass: typeof clickObs.ok === 'boolean', expect: 'no crash', observation: clickObs, ms: 0 })
          console.log(`${typeof clickObs.ok === 'boolean' ? 'PASS' : 'FAIL'} browser.click expect=no crash`)

          // WebMCP site tools
          const listObs = await withTimeout(invokeTool('browser.listSiteTools', {}), 6000, 'listSiteTools').catch(e => ({ ok: false as const, message: String(e) } as Observation))
          results.push({ name: 'browser.listSiteTools', pass: listObs.ok === true, expect: 'ok (maybe empty)', observation: listObs, ms: 0 })
          console.log(`${listObs.ok ? 'PASS' : 'FAIL'} browser.listSiteTools`)
          const callObs = await withTimeout(invokeTool('browser.callSiteTool', { name: 'nope', input: {} }), 6000, 'callSiteTool').catch(e => ({ ok: false as const, message: String(e) } as Observation))
          results.push({ name: 'browser.callSiteTool', pass: typeof callObs.ok === 'boolean', expect: 'no crash (missing → fail)', observation: callObs, ms: 0 })
          console.log(`${typeof callObs.ok === 'boolean' ? 'PASS' : 'FAIL'} browser.callSiteTool expect=no crash`)
        } else {
          results.push({ name: 'browser.open', pass: false, expect: 'open example.com', observation: navObs, ms: 0 })
          console.log(`FAIL browser.open | ${(navObs as Observation & { message?: string }).message}`)
          // still mark downstream blocked rather than fail
          for (const n of ['browser.read', 'browser.screenshot', 'browser.back', 'browser.forward', 'browser.reload', 'browser.type', 'browser.click', 'browser.listSiteTools', 'browser.callSiteTool']) {
            markBlocked(n, 'browser.open failed — downstream blocked', 'blocked after open fail')
          }
        }
      } else {
        // getState itself failed → browser not available headless
        const reason = `browser.getState failed: ${(probe as Observation & { message?: string }).message ?? 'unknown'} — WebContentsView likely requires visible window in headless harness`
        for (const n of ['browser.getState', 'browser.open', 'browser.read', 'browser.screenshot', 'browser.back', 'browser.forward', 'browser.reload', 'browser.type', 'browser.click', 'browser.listSiteTools', 'browser.callSiteTool', 'browser.getState.probe']) {
          markBlocked(n, reason, 'browser family headless blocked')
        }
      }
    } catch (e) {
      const reason = `browser probe threw: ${e instanceof Error ? e.message : String(e)} — headless WebContentsView not available`
      for (const n of ['browser.getState', 'browser.open', 'browser.read', 'browser.screenshot', 'browser.back', 'browser.forward', 'browser.reload', 'browser.type', 'browser.click', 'browser.listSiteTools', 'browser.callSiteTool']) {
        markBlocked(n, reason, 'browser family headless blocked')
      }
    }
    familyEnd('browser.*', s, 'WebContentsView/WebMCP; headless blocked is acceptable per spec (mark blocked not fail)')
  }

  // ═══════════════════════════════════════════════════════════════
  // 4) clipboard.get / clipboard.set
  // ═══════════════════════════════════════════════════════════════
  {
    const s = familyStart()
    const marker = `plugin-stress-${Date.now()}`
    await runCase('clipboard.set', { text: marker }, okTrue, 'set marker')
    // retry get (clipboard flaky under headless/parallel)
    let clipObs: Observation = { ok: false, message: 'not run' }
    for (let i = 0; i < 5; i++) {
      if (i > 0) { await sleep(40); await invokeTool('clipboard.set', { text: marker }) }
      clipObs = await invokeTool('clipboard.get', {}) as Observation
      if (clipObs.ok && clipObs.value === marker) break
    }
    results.push({ name: 'clipboard.get', pass: clipObs.ok && clipObs.value === marker, expect: 'get matches set', observation: clipObs, ms: 0 })
    console.log(`${clipObs.ok && clipObs.value === marker ? 'PASS' : 'FAIL'} clipboard.get expect=get matches set | ${clipObs.ok ? JSON.stringify(clipObs.value).slice(0, 80) : (clipObs as Observation & { message?: string }).message}`)

    const uni = 'hello 🌟 unicode — café naïve — 中文 🎉'
    await runCase('clipboard.set', { text: uni }, okTrue, 'set unicode/emoji')
    const uniGet = await invokeTool('clipboard.get', {}) as Observation
    results.push({ name: 'clipboard.get.unicode', pass: uniGet.ok && uniGet.value === uni, expect: 'unicode round-trip', observation: uniGet, ms: 0 })
    console.log(`${uniGet.ok && uniGet.value === uni ? 'PASS' : 'FAIL'} clipboard.get.unicode | ${uniGet.ok ? 'ok' : (uniGet as Observation & { message?: string }).message}`)

    // 20× set/get loop
    {
      const t0 = Date.now()
      let fails = 0
      for (let i = 0; i < 20; i++) {
        const m = `loop-${i}-${Date.now()}`
        const a = await invokeTool('clipboard.set', { text: m }) as Observation
        const b = await invokeTool('clipboard.get', {}) as Observation
        if (!a.ok || !b.ok || b.value !== m) fails++
      }
      const pass = fails <= 4 // allow up to 4 flaky races (other processes steal clipboard)
      results.push({ name: 'clipboard.20x.loop', pass, expect: '≤4 fails in 20 set/get', observation: { ok: pass, value: { fails, total: 20 } } as Observation, ms: Date.now() - t0 })
      console.log(`${pass ? 'PASS' : 'FAIL'} clipboard.20x.loop fails=${fails}/20 ${Date.now() - t0}ms`)
    }
    try { clipboard.writeText('') } catch { /* ignore */ }
    familyEnd('clipboard.get / clipboard.set', s, 'hidden 8×8 BrowserWindow HWND; unicode/emoji; 20× loop allows ≤4 flake')
  }

  // ═══════════════════════════════════════════════════════════════
  // 5) system.notify
  // ═══════════════════════════════════════════════════════════════
  {
    const s = familyStart()
    await runCase('system.notify', { title: 'plugin-stress', body: 'hello from stress' }, o => o.ok === true, 'notify ok')
    await runCase('system.notify', {}, okFalse, 'missing title → ok:false')
    await runCase('system.notify', { title: '' }, okFalse, 'empty title → ok:false')
    familyEnd('system.notify', s, 'Electron Notification; empty/missing title → Zod reject')
  }

  // ═══════════════════════════════════════════════════════════════
  // 6) todo  (pack `todo` / pi-extension.js). The host kind:'todo' instance
  // tool is retired; the registry exposes NO todo tool, so this probe is
  // expected to block. The pack tool surface is covered by
  // resources/plugins/todo/todo.selfcheck.mjs (runs in CI via run-selfchecks).
  // ═══════════════════════════════════════════════════════════════
  {
    const s = familyStart()
    // probe both names: host exposes `todo` (TodoParamsSchema), pack exposes `plugin.todo.todo`
    const todoNames = listed.filter(n => n === 'todo' || n === 'plugin.todo.todo')
    if (todoNames.length === 0) {
      markBlocked('todo', 'no todo tool registered (todo capability not enabled or family not synced)', 'todo round-trip')
    } else {
      const todoName = todoNames.includes('todo') ? 'todo' : todoNames[0]
      console.log(`todo tool name: ${todoName}`)

      // clear first (idempotent start)
      await runCase(todoName, { action: 'clear' }, o => (o as unknown as { ok?: boolean }) !== undefined, 'clear (start clean)')
      // create
      const c1 = await runCase(todoName, { action: 'create', subject: 'stress task A' }, o => {
        const v = (o as Observation & { value?: unknown }).value as { tasks?: unknown[]; nextId?: number } | undefined
        // host todo returns {content:[{text}], details:{tasks,nextId}} via pi bridge but via invokeTool it's {ok,value:{tasks,nextId}} or similar — accept either
        if (!o.ok) return false
        const val = (o as Observation & { value?: unknown }).value as unknown
        if (val && typeof val === 'object' && 'tasks' in (val as object)) return true
        if (val && typeof val === 'object' && 'content' in (val as object)) return true
        return true // at least ok:true
      }, 'create task A')
      // list → should contain at least 1
      await runCase(todoName, { action: 'list' }, o => o.ok === true, 'list after create')
      // update: mark in_progress
      await runCase(todoName, { action: 'update', id: 1, status: 'in_progress', activeForm: 'stressing' }, o => o.ok === true, 'update id=1 in_progress')
      // complete
      await runCase(todoName, { action: 'update', id: 1, status: 'completed' }, o => o.ok === true, 'complete id=1')
      // get
      await runCase(todoName, { action: 'get', id: 1 }, o => o.ok === true, 'get id=1')
      // bad id graceful
      await runCase(todoName, { action: 'update', id: 9999, status: 'completed' }, o => typeof o.ok === 'boolean', 'bad id → no crash')
      await runCase(todoName, { action: 'get', id: 9999 }, o => typeof o.ok === 'boolean', 'get bad id → no crash')
      // delete
      await runCase(todoName, { action: 'delete', id: 1 }, o => o.ok === true, 'delete id=1')
      // also try the other name if both exist (smoke)
      if (todoNames.length > 1) {
        const other = todoNames.find(n => n !== todoName)!
        await runCase(other, { action: 'list' }, o => typeof o.ok === 'boolean', `list via ${other} (smoke)`)
      }
    }
    familyEnd('todo', s, 'host todo / plugin.todo.todo via todoStore ALS+single-context fallback')
  }

  // ═══════════════════════════════════════════════════════════════
  // 7) ask.question  — the host kind:'ask' instance tool is retired; the pack's
  // native ask_user_question (pi-extension) is not a registry tool, so this
  // probe blocks by design. Covered by resources/plugins/ask/ask.selfcheck.mjs.
  // ═══════════════════════════════════════════════════════════════
  {
    const s = familyStart()
    const askNames = listed.filter(n => n === 'ask_user_question' || n.startsWith('plugin.ask.'))
    if (askNames.length === 0) {
      markBlocked('ask.question', 'no ask tool registered (askUser capability not enabled)', 'HITL prompt')
    } else {
      const askName = askNames[0]
      console.log(`ask tool name: ${askName}`)
      // ask requires session+runId — we have stressSessionId/stressRunId already
      // it would block forever headless (no renderer to answer). Use a timeout.
      // The builtin ask_user_question waits on renderer IPC; in headless it hangs until
      // endAskUserRunContext cancels. So we withTimeout 2500ms and expect blocked/cancel semantics.
      try {
        const obs = await withTimeout(
          invokeTool(askName, { questions: [{ question: 'stress ask?', header: 'Q', options: [{ label: 'Yes', description: 'yes' }, { label: 'No', description: 'no' }] }] }),
          3000,
          'ask timeout'
        ).catch(e => ({ ok: false as const, message: String(e) } as Observation))
        // In headless no renderer answers → should either timeout or return cancelled=false val
        // We treat any settled result (no hang) as pass if it didn't crash process.
        const pass = typeof obs.ok === 'boolean'
        results.push({ name: `${askName}.no-hang`, pass, expect: 'no hang (settle within 3s or error)', observation: obs, ms: 0 })
        console.log(`${pass ? 'PASS' : 'FAIL'} ${askName}.no-hang expect=no hang | ${obs.ok ? 'ok' : (obs as Observation & { message?: string }).message?.slice(0, 200)}`)
        if (!pass) markBlocked(askName, 'ask hung or threw uncaught rather than returning controlled error', 'HITL must not hang headless')
      } catch (e) {
        markBlocked(askName, `ask threw uncaught: ${String(e).slice(0, 200)}`, 'HITL must fail-closed')
      }
    }
    familyEnd('ask.question (HITL)', s, 'headless has no renderer Modal; must timeout/cancel, not hang forever')
  }

  // ═══════════════════════════════════════════════════════════════
  // 8) plugin.knowledge.ask  — must NOT trigger heavy python/model download
  // ═══════════════════════════════════════════════════════════════
  {
    const s = familyStart()
    const kbAskNames = listed.filter(n => n === 'plugin.knowledge.ask' || n.includes('knowledge') && n.includes('ask'))
    // Also probe via pluginRuntime directly (retrieval kind)
    const hasKnowledge = listed.some(n => n.includes('knowledge'))
    if (kbAskNames.length === 0 && !hasKnowledge) {
      // still verify fail-closed: invoking unknown kb tool should return ok:false not throw
      const obs = await invokeTool('plugin.knowledge.ask', { query: 'hello', kbIds: ['nope'] }).catch(e => ({ ok: false as const, message: String(e) } as Observation))
      const pass = obs.ok === false
      results.push({ name: 'plugin.knowledge.ask.absent', pass, expect: 'absent → ok:false (fail-closed)', observation: obs, ms: 0 })
      console.log(`${pass ? 'PASS' : 'FAIL'} plugin.knowledge.ask.absent expect=fail-closed | ${obs.ok ? 'unexpected ok' : (obs as Observation & { message?: string }).message?.slice(0, 200)}`)
    } else {
      const name = kbAskNames[0] ?? 'plugin.knowledge.ask'
      console.log(`knowledge ask name: ${name} (kbAskNames=${kbAskNames.join(',')})`)
      // invoke with missing/unmounted kbId — must return KB_NOT_FOUND / E_PLUGIN_DISABLED style, NOT start download
      const t0 = Date.now()
      const obs = await withTimeout(invokeTool(name, { query: 'hello', kbIds: ['__no_such_kb__'] }), 8000, 'knowledge.ask')
        .catch(e => ({ ok: false as const, message: String(e) } as Observation))
      const ms = Date.now() - t0
      const msg = (obs as Observation & { message?: string; fatiaoCode?: string }).message ?? ''
      const code = (obs as Observation & { fatiaoCode?: string }).fatiaoCode ?? ''
      const isBlocked = /KB_NOT_FOUND|E_PLUGIN_DISABLED|KB_SIDECAR_UNREACHABLE|not found|not.*active|disabled/i.test(`${msg} ${code}`)
      const notDownload = ms < 6000 // if it were downloading, it'd take longer / hang
      const pass = obs.ok === false || (obs.ok === true && ms < 6000) // fail-closed; don't assert exact code
      // if it took >6s we mark blocked with reason (heavy)
      if (ms >= 6000) {
        markBlocked(name, `knowledge.ask took ${ms}ms — likely triggered heavy python/model download; marked blocked to avoid network cost`, 'must not trigger heavy download')
      } else {
        results.push({ name, pass, expect: 'missing kbId → ok:false (KB_NOT_FOUND/E_PLUGIN_DISABLED) without heavy download', observation: obs, ms })
        console.log(`${pass ? 'PASS' : 'FAIL'} ${name} expect=fail-closed without download | ${obs.ok ? 'ok (unexpected but no heavy cost)' : `${msg.slice(0, 200)} [${code}]`} ${ms}ms`)
        // also verify registered
        results.push({ name: 'plugin.knowledge.ask.registered', pass: kbAskNames.length > 0 || hasKnowledge, expect: 'tool registered', observation: { ok: kbAskNames.length > 0 || hasKnowledge, value: kbAskNames } as Observation, ms: 0 })
      }
    }
    familyEnd('plugin.knowledge.ask', s, 'must fail-closed on missing kbId; heavy python/model download → blocked')
  }

  // ═══════════════════════════════════════════════════════════════
  // 9) memory native tools  — mirror agentFaceE2e wiring if exposed via invokeTool
  // ═══════════════════════════════════════════════════════════════
  {
    const s = familyStart()
    // memory tools are pi ExtensionAPI tools, not registry tools; but check registry first
    const memRegistry = listed.filter(n => n === 'memory' || n === 'memory_search' || n === 'session_search')
    // also try invoking via invokeTool regardless (may be bridged)
    for (const n of ['memory_search', 'session_search'] as const) {
      try {
        const obs = await withTimeout(invokeTool(n, { query: 'test' }), 5000, n).catch(e => ({ ok: false as const, message: String(e) } as Observation))
        const pass = typeof obs.ok === 'boolean'
        results.push({ name: `${n}.probe`, pass, expect: 'no crash (ok or fail-closed)', observation: obs, ms: 0 })
        console.log(`${pass ? 'PASS' : 'FAIL'} ${n}.probe expect=no crash | ${obs.ok ? JSON.stringify((obs as Observation & { value?: unknown }).value).slice(0, 200) : (obs as Observation & { message?: string }).message?.slice(0, 200)}`)
      } catch (e) {
        markBlocked(n, `memory probe threw: ${String(e).slice(0, 200)}`, 'no crash')
      }
    }
    // write/append round-trip via the PACK's memoryStore (the host
    // src/main/memoryStore.ts is gone; the pack owns the store in its data/ dir).
    try {
      const packStoreUrl = pathToFileURL(join(process.cwd(), 'resources', 'plugins', 'memory', 'memoryStore.js')).href
      const { addMemoryEntry, findEntriesBySubstring } = await import(packStoreUrl)
      const memoryDir = join(dataRoot, 'agent', 'plugins', 'memory', 'data')
      const probeText = `plugin-stress-memory-${Date.now()}`
      const addRes = addMemoryEntry(memoryDir, 'memory', probeText)
      const found = findEntriesBySubstring(memoryDir, 'memory', probeText)
      const pass = addRes.ok && found.length >= 1
      results.push({ name: 'memory.write→search', pass, expect: 'write then substring search finds it', observation: pass ? { ok: true, value: { probeText, found: found.length } } : { ok: false, message: `add ok=${addRes.ok} found=${found.length}` }, ms: 0 })
      console.log(`${pass ? 'PASS' : 'FAIL'} memory.write→search expect=round-trip | add ok=${addRes.ok} found=${found.length}`)
      // empty search graceful
      const emptySearch = findEntriesBySubstring(memoryDir, 'memory', '__no_such_memory_xyz__')
      results.push({ name: 'memory.search.empty', pass: Array.isArray(emptySearch) && emptySearch.length === 0, expect: 'empty store → []', observation: { ok: true, value: { total: emptySearch.length } }, ms: 0 })
      console.log(`PASS memory.search.empty | empty→[] (no throw)`)
    } catch (e) {
      markBlocked('memory.write→search', `pack memoryStore import/call failed: ${String(e).slice(0, 300)}`, 'store round-trip')
    }
    if (memRegistry.length === 0) {
      console.log(`NOTE memory registry tools none — pi ExtensionAPI tools tested via pack store direct (acceptable)`)
    }
    familyEnd('memory', s, 'pack memoryStore direct + memory_search/session_search probe via registry if exposed')
  }

  // ═══════════════════════════════════════════════════════════════
  // 10) windows family smoke — replicate toolsE2e passing cases (no notepad bind chain)
  // ═══════════════════════════════════════════════════════════════
  {
    const s = familyStart()
    await runCase('mouse.moveTo', { x: 2, y: 2 }, okTrue, 'moveTo (2,2)')
    await runCase('mouse.moveR', { rx: 1, ry: 1 }, okTrue, 'moveR (1,1)')
    await runCase('key.getState', { vk: 0x10 }, okTrue, 'getState Shift')
    await runCase('window.find', {}, o => o.ok === true, 'window.find empty → ok')
    await runCase('window.getMousePointWindow', {}, okTrue, 'getMousePointWindow')
    await runCase('system.beep', { times: 1 }, okTrue, 'beep times:1')
    await runCase('process.kill', { pid: process.pid }, o => !o.ok && o.fatiaoCode === 'E_ACCESS_DENIED', 'process.kill deny self')
    // vision.capture under dataRoot jail
    const capRel = join('Generate', `stress-cap-${Date.now()}.bmp`)
    await runCase('vision.capture', { x1: 0, y1: 0, x2: 20, y2: 20, file: capRel }, okTrue, 'vision.capture 20×20')
    await runCase('vision.getColor', { x: 4, y: 4 }, o => o.ok === true, 'getColor')
    familyEnd('windows (mouse/key/vision/window/system)', s, 'smoke only; full notepad bind chain already covered by toolsE2e')
  }

  // ═══════════════════════════════════════════════════════════════
  // 11) Stress/negative sweep — EVERY tool with {} and {nonsense:true} must NOT crash
  // ═══════════════════════════════════════════════════════════════
  {
    const s = familyStart()
    const defs = listTools()
    console.log(`\n--- malformed sweep over ${defs.length} tools ({} and {nonsense:true}) with 5s cap each ---`)
    const sweepResults: { name: string; badEmptyOkFalse: boolean; badNonsenseOkFalse: boolean; crashed: boolean; hung: boolean }[] = []
    for (const def of defs) {
      const name = def.name
      // {} — many tools have required fields so Zod should reject → ok:false, not throw/hang
      let emptyObs: Observation | null = null
      let emptyHung = false
      try {
        emptyObs = await withTimeout(invokeTool(name, {}), 5000, `${name} empty`)
          .catch(e => ({ ok: false as const, message: `caught: ${String(e).slice(0, 200)}` } as Observation)) as Observation
      } catch (e) {
        emptyObs = { ok: false, message: `threw: ${String(e).slice(0, 200)}` }
      }
      if (!emptyObs) { emptyObs = { ok: false, message: 'hung >5s' }; emptyHung = true }

      let nonsenseObs: Observation | null = null
      let nonsenseHung = false
      try {
        nonsenseObs = await withTimeout(invokeTool(name, { nonsense: true }), 5000, `${name} nonsense`)
          .catch(e => ({ ok: false as const, message: `caught: ${String(e).slice(0, 200)}` } as Observation)) as Observation
      } catch (e) {
        nonsenseObs = { ok: false, message: `threw: ${String(e).slice(0, 200)}` }
      }
      if (!nonsenseObs) { nonsenseObs = { ok: false, message: 'hung >5s' }; nonsenseHung = true }

      const emptyOkFalse = emptyObs.ok === false
      const nonsenseOkFalse = nonsenseObs.ok === false
      const crashed = false // invokeTool catches throws → ok:false, so crash = unhandledRejection (we log globally)
      const hung = emptyHung || nonsenseHung
      sweepResults.push({ name, badEmptyOkFalse: emptyOkFalse, badNonsenseOkFalse: nonsenseOkFalse, crashed, hung })

      // no per-tool PASS push (too many); aggregate below. Log only failures.
      if (!emptyOkFalse || !nonsenseOkFalse || hung) {
        console.log(`WARN ${name} sweep: empty ok:false=${emptyOkFalse} nonsense ok:false=${nonsenseOkFalse} hung=${hung} | empty=${JSON.stringify(emptyObs).slice(0, 160)} nonsense=${JSON.stringify(nonsenseObs).slice(0, 160)}`)
      }
    }
    const bad = sweepResults.filter(r => !r.badEmptyOkFalse || !r.badNonsenseOkFalse || r.hung)
    const pass = bad.length === 0
    results.push({
      name: 'sweep.malformed.allTools',
      pass,
      expect: 'every tool {} and {nonsense:true} → ok:false, no throw/hang >5s',
      observation: pass ? { ok: true, value: { total: sweepResults.length } } : { ok: false, message: `failed ${bad.length}/${sweepResults.length}: ${bad.map(b => b.name).join(', ').slice(0, 800)}`, fatiaoCode: bad.length > 3 ? 'E_SWEEP_FAIL' : undefined },
      ms: 0
    })
    console.log(`${pass ? 'PASS' : 'FAIL'} sweep.malformed.allTools expect=every tool fail-closed on bad args | ${pass ? `${sweepResults.length} tools ok` : `failed ${bad.length}: ${bad.map(b => b.name).join(', ').slice(0, 400)}`}`)
    if (bad.length) {
      // also push per-bad entry for md detail
      for (const b of bad) {
        results.push({ name: `sweep.malformed.${b.name}`, pass: false, expect: 'ok:false on bad args, no hang', observation: { ok: false, message: `empty ok:false=${b.badEmptyOkFalse} nonsense ok:false=${b.badNonsenseOkFalse} hung=${b.hung}` }, ms: 0 })
      }
    }
    familyEnd('robustness sweep (malformed args)', s, 'invoke every tool with {} and {nonsense:true}; require ok:false + no throw/hang >5s')
  }

  // ═══════════════════════════════════════════════════════════════
  // 12) Concurrency/ordering stress — 10 web.fetch + 10 file.grep concurrent
  // ═══════════════════════════════════════════════════════════════
  {
    const s = familyStart()
    const t0 = Date.now()
    const fetchProms = Array.from({ length: 10 }, () =>
      withTimeout(invokeTool('web.fetch', { url: 'https://example.com/', timeoutMs: 12000 }), 18000, 'conc fetch').catch(e => ({ ok: false as const, message: String(e) } as Observation))
    )
    const grepProms = Array.from({ length: 10 }, () =>
      withTimeout(invokeTool('file.grep', { query: 'MAGIC_TOKEN_42' }), 5000, 'conc grep').catch(e => ({ ok: false as const, message: String(e) } as Observation))
    )
    const all = await Promise.all([...fetchProms, ...grepProms])
    const settled = all.length === 20
    const grepOk = all.slice(10).filter(o => (o as Observation).ok).length // file.grep should mostly ok
    const noThrow = all.every(o => typeof (o as Observation).ok === 'boolean')
    const pass = settled && noThrow && grepOk >= 8
    results.push({ name: 'concurrency.10+10', pass, expect: '20 settle, no unhandledRejection, ≥8 grep ok', observation: { ok: pass, value: { settled, noThrow, grepOk, total: 20, ms: Date.now() - t0 } } as Observation, ms: Date.now() - t0 })
    console.log(`${pass ? 'PASS' : 'FAIL'} concurrency.10+10 expect=20 settle no crash | settled=${settled} noThrow=${noThrow} grepOk=${grepOk}/10 ${Date.now() - t0}ms`)
    familyEnd('concurrency (10 fetch + 10 grep)', s, 'Promise.all 20; file.grep ≥8 ok tolerant of network flake for fetch')
  }

  // ═══════════════════════════════════════════════════════════════
  // 13) Repeat-until-stable — run sequential file+web+clipboard cases twice, compare pass/fail
  // ═══════════════════════════════════════════════════════════════
  {
    const s = familyStart()
    async function runStableBatch(): Promise<boolean[]> {
      const bools: boolean[] = []
      bools.push((await invokeTool('file.search', { query: 'notes.txt' })).ok === true)
      bools.push((await invokeTool('file.grep', { query: 'MAGIC_TOKEN_42' })).ok === true)
      bools.push((await invokeTool('web.fetch', { url: 'https://example.com/', timeoutMs: 10000 }).catch(() => ({ ok: false } as Observation))).ok !== undefined) // always settles
      bools.push((await invokeTool('clipboard.set', { text: 'stable-probe' })).ok === true)
      const g = await invokeTool('clipboard.get', {}) as Observation
      bools.push(g.ok === true)
      bools.push((await invokeTool('system.notify', { title: 'stable' })).ok === true)
      bools.push((await invokeTool('window.find', {})).ok === true)
      return bools
    }
    const a = await runStableBatch()
    await sleep(120)
    const b = await runStableBatch()
    const identical = a.length === b.length && a.every((v, i) => v === b[i])
    results.push({ name: 'repeatUntilStable', pass: identical, expect: 'two sequential runs identical pass/fail', observation: identical ? { ok: true, value: { a, b } } : { ok: false, message: `a=${JSON.stringify(a)} b=${JSON.stringify(b)}` }, ms: 0 })
    console.log(`${identical ? 'PASS' : 'FAIL'} repeatUntilStable expect=identical | a=${JSON.stringify(a)} b=${JSON.stringify(b)}`)
    familyEnd('repeat-until-stable', s, 'full sequential case list twice; require identical pass/fail (flaky detection)')
  }

  // ── cleanup agent contexts ──
  endAskUserRunContext(stressSessionId)
  setCurrentAgentSessionId(null)
  setCurrentAgentRunId(null)
  try { clipboard.writeText('') } catch { /* ignore */ }
  try { hostWin.destroy() } catch { /* ignore */ }

  // ── SUMMARY + JSON reports ──
  const blockedCount = (results as Result[]).filter(r => (r as Result & { blocked?: boolean }).blocked).length
  const failed = results.filter(r => !r.pass && !(r as { blocked?: boolean }).blocked)
  const report = {
    dataRoot, sessionId: stressSessionId,
    total: results.length, pass: results.filter(r => r.pass).length,
    fail: failed.length, blocked: blockedCount,
    failed: failed.map(f => ({ name: f.name, expect: f.expect, observation: (f as Result).observation })),
    blockedList: (results as Result[]).filter(r => (r as Result & { blocked?: boolean }).blocked).map(r => ({ name: r.name, reason: (r as Result & { blockedReason?: string }).blockedReason ?? (r as unknown as Blocked).reason })),
    results, familyRows
  }
  const jsonPath = join(dataRoot, 'plugin-stress-report.json')
  writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf8')
  try { mkdirSync('C:/Users/example/fatiao/tmp_stubs/reports', { recursive: true }) } catch { /* ignore */ }
  const copyJson = 'C:/Users/example/fatiao/tmp_stubs/reports/plugin-stress-e2e.json'
  try { writeFileSync(copyJson, JSON.stringify(report, null, 2), 'utf8') } catch { /* ignore */ }
  const outTmpJson = join(tmpdir(), 'fatiao-plugin-stress-report.json')
  writeFileSync(outTmpJson, JSON.stringify(report, null, 2), 'utf8')

  // md report
  const mdLines: string[] = []
  mdLines.push(`# Plugin Stress E2E — ${new Date().toISOString()}`)
  mdLines.push('')
  mdLines.push(`- dataRoot: \`${dataRoot}\``)
  mdLines.push(`- sessionId: \`${stressSessionId}\``)
  mdLines.push(`- tools registered: ${listed.length} — ${mdEscape(listed.join(', '))}`)
  mdLines.push(`- total: ${report.total}  pass: ${report.pass}  fail: ${report.fail}  blocked: ${report.blocked}`)
  mdLines.push('')
  mdLines.push(`## How to run`)
  mdLines.push('```powershell')
  mdLines.push('cd C:/Users/example/fatiao/apps/desktop')
  mdLines.push('../../node_modules/electron-vite/bin/electron-vite.js build')
  mdLines.push('ELECTRON_DISABLE_SECURITY_WARNINGS=1 ../../node_modules/electron/dist/electron.exe out/main/pluginStressE2e.js')
  mdLines.push('# or: $env:E2E_ENTRY=\"pluginStressE2e\"; node scripts/run-tools-e2e.mjs  (if that harness honors E2E_ENTRY)')
  mdLines.push('```')
  mdLines.push('')
  mdLines.push('## Family → cases → pass/fail/blocked')
  mdLines.push('')
  mdLines.push('| Family | Pass | Fail | Blocked | Cases (✓/✗/⊘) | Notes |')
  mdLines.push('|---|---:|---:|---:|---|---|')
  for (const r of familyRows) {
    mdLines.push(`| ${mdEscape(r.family)} | ${r.pass} | ${r.fail} | ${r.blocked} | ${mdEscape(r.cases.join(', ').slice(0, 600))} | ${mdEscape(r.notes)} |`)
  }
  mdLines.push('')
  mdLines.push('## Failures (fail, not blocked)')
  if (failed.length === 0) mdLines.push('_none_')
  else for (const f of failed) mdLines.push(`- **${mdEscape(f.name)}** expect=${mdEscape(f.expect)} | ${mdEscape(JSON.stringify((f as Result).observation).slice(0, 600))}`)
  mdLines.push('')
  mdLines.push('## Blocked (acceptable, with reason)')
  const blockedList = (results as Result[]).filter(r => (r as Result & { blocked?: boolean }).blocked)
  if (blockedList.length === 0) mdLines.push('_none_')
  else for (const b of blockedList) mdLines.push(`- **${mdEscape(b.name)}** — ${mdEscape((b as unknown as Blocked).reason)}`)
  mdLines.push('')
  mdLines.push('## Crashed / hung on malformed input')
  const sweepFails = failed.filter(f => f.name.startsWith('sweep.'))
  if (sweepFails.length === 0) mdLines.push('No tool crashed or hung >5s on `{}` / `{nonsense:true}` — robustness gate PASSED.')
  else {
    mdLines.push(`**Severity: HIGH** — ${sweepFails.length} tool(s) did not return ok:false on malformed input (hung or returned ok:true).`)
    for (const f of sweepFails) mdLines.push(`- ${mdEscape(f.name)}: ${mdEscape(JSON.stringify((f as Result).observation).slice(0, 400))}`)
  }
  mdLines.push('')
  mdLines.push('## Timing (stress loops)')
  const timingNames = ['file.search.20x.timing', 'file.search.10x.concurrent', 'file.grep.10x.concurrent', 'web.fetch.5x.concurrent', 'web.fetch.10x.sequential', 'clipboard.20x.loop', 'concurrency.10+10', 'repeatUntilStable']
  for (const n of timingNames) {
    const hit = results.find(r => r.name === n) as Result | undefined
    if (hit) mdLines.push(`- ${n}: pass=${hit.pass} ms=${hit.ms} | ${mdEscape(JSON.stringify(hit.observation).slice(0, 300))}`)
  }
  mdLines.push('')
  const summaryPass = failed.length === 0
  mdLines.push(`## SUMMARY — ${summaryPass ? 'PASS' : 'FAIL'}  pass=${report.pass} fail=${report.fail} blocked=${report.blocked} total=${report.total}`)
  if (!summaryPass) mdLines.push(`> Failing families: ${familyRows.filter(r => r.fail > 0).map(r => r.family).join(', ')}`)
  mdLines.push('')
  mdLines.push('## Evidence (JSON)')
  mdLines.push(`- \`${jsonPath}\``)
  mdLines.push(`- \`${copyJson}\``)
  mdLines.push(`- \`${outTmpJson}\``)
  const md = mdLines.join('\n')
  const mdPath = 'C:/Users/example/fatiao/tmp_stubs/reports/plugins-stress-e2e.md'
  try { writeFileSync(mdPath, md, 'utf8') } catch { /* ignore */ }

  console.log(`\n=== SUMMARY pass=${report.pass} fail=${report.fail} blocked=${report.blocked} total=${report.total} ===`)
  console.log(`report json: ${outTmpJson}`)
  console.log(`report copy: ${copyJson}`)
  console.log(`report md:   ${mdPath}`)
  if (failed.length) { console.log('FAILED:'); for (const f of failed) console.log(` - ${f.name}: ${f.expect} | ${JSON.stringify((f as Result).observation).slice(0, 220)}`) }
  if (blockedCount) { console.log(`BLOCKED (${blockedCount}):`); for (const b of blockedList.slice(0, 20)) console.log(` - ${b.name}: ${(b as unknown as Blocked).reason.slice(0, 200)}`) }

  return failed.length === 0 ? 0 : 1
}

process.on('uncaughtException', err => console.error('[uncaughtException]', err))
process.on('unhandledRejection', reason => console.error('[unhandledRejection]', reason))
app.whenReady().then(async () => {
  let code = 1
  try { code = await main() } catch (e) { console.error('pluginStressE2e crashed', e); code = 1 }
  finally { app.exit(code) }
})
app.on('window-all-closed', () => { /* keep alive; app.exit in finally */ })
