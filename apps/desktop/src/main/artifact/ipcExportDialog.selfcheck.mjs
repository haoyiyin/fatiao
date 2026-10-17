#!/usr/bin/env node
/**
 * ipcExportDialog selfcheck — the artifact:export save-dialog phase must be lifecycle-bound
 * and single-per-window, and format downgrades must be marked.
 *
 * Run (headless, no GUI, no native dialog — everything injected):
 *   cd apps/desktop && node --import tsx src/main/artifact/ipcExportDialog.selfcheck.mjs
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// ipc.ts imports electron at the top; stub it so the module can be imported headless.
// The repo-wide `_electronStub.mjs` omits `app.on`, which the artifact/pdf graph calls at
// module load (`if (app) app.on('will-quit', …)`), so write a complete stub to a temp file.
const stubDir = mkdtempSync(join(tmpdir(), 'fatiao-exportdialog-stub-'))
const STUB = join(stubDir, 'electronStub.mjs')
writeFileSync(STUB, `
export const app={getPath:()=>'/tmp',getAppPath:()=>'/tmp',getVersion:()=>'0',isPackaged:false,on:()=>{},once:()=>{},whenReady:()=>Promise.resolve(),quit:()=>{}};
export const ipcMain={handle:()=>{},on:()=>{},removeHandler:()=>{}};
export const ipcRenderer={on:()=>{},invoke:async()=>{}};
export const dialog={showOpenDialog:async()=>({canceled:true}),showSaveDialog:async()=>({canceled:true})};
export const shell={openExternal:async()=>{}};
export const BrowserWindow={getAllWindows:()=>[],fromWebContents:()=>null};
export const session={defaultSession:{}};
export default {app,ipcMain,dialog,shell,BrowserWindow,session};
`, 'utf8')

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return nextResolve(pathToFileURL(STUB).href, context)
    return nextResolve(specifier, context)
  },
})

let failed = 0
function assert(cond, label) {
  if (cond) console.log('PASS:', label)
  else { console.error('FAIL:', label); failed++ }
}

// ── fake window (EventEmitter-ish, no electron) ──
class FakeWindow {
  constructor() { this.destroyed = false; this._listeners = new Map() }
  isDestroyed() { return this.destroyed }
  once(event, cb) {
    const list = this._listeners.get(event) ?? []
    list.push(cb)
    this._listeners.set(event, list)
    return this
  }
  removeListener(event, cb) {
    const list = this._listeners.get(event) ?? []
    this._listeners.set(event, list.filter((f) => f !== cb))
    return this
  }
  emit(event) {
    const list = this._listeners.get(event) ?? []
    this._listeners.set(event, [])
    for (const cb of list) cb()
  }
  close() { this.destroyed = true; this.emit('closed') }
}

// ── fake deps: controllable save dialog + captured diag ──
function makeDeps() {
  const calls = []
  const diag = []
  const resolvers = []
  const deps = {
    dataRoot: '/tmp/fatiao-test-dataroot',
    appendDiag: (_dr, entry) => diag.push(entry),
    showSaveDialog: (win, options) => {
      calls.push({ win, options })
      return new Promise((resolve) => resolvers.push(resolve))
    },
  }
  return { deps, calls, diag, resolvers }
}

// race a promise so a hang becomes a named FAIL instead of an infinite wait
// let the helper's deferred showSaveDialog(...) invocation run (it is scheduled on a microtask)
const tick = () => new Promise((r) => setTimeout(r, 0))

async function settleWithin(promise, ms) {
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ __hang: true, ms }), ms)
  })
  try { return await Promise.race([promise, timeout]) } finally { clearTimeout(timer) }
}
const isError = (o) => !!o && o.kind === 'error'

const mod = await import('./ipc.ts')
const { runExportSaveDialog, exportDegradeMarker } = mod
assert(typeof runExportSaveDialog === 'function', 'ipc.ts exports runExportSaveDialog')
assert(typeof exportDegradeMarker === 'function', 'ipc.ts exports exportDegradeMarker')

const OPTIONS = { title: '导出产物', defaultPath: 'x.md', filters: [{ name: 'MD', extensions: ['md'] }] }

// (a) window destroyed mid-dialog -> settles with the error code, does NOT hang
{
  const win = new FakeWindow()
  const { deps, resolvers } = makeDeps()
  const pending = runExportSaveDialog(win, OPTIONS, deps)
  await tick()
  assert(resolvers.length === 1, 'a: dialog opened once')
  win.close() // window dies while the dialog is unanswered
  const out = await settleWithin(pending, 2000)
  assert(!out.__hang, 'a: settles within 2000ms (no hang)')
  assert(isError(out), 'a: window closed mid-dialog settles as error')
  assert(isError(out) && out.code === 'E_ARTIFACT_EXPORT_FAILED', 'a: carries E_ARTIFACT_EXPORT_FAILED')
  assert(isError(out) && out.reason === 'window-closed', 'a: reason = window-closed')
}

// (a2) window already destroyed before opening -> error, dialog never invoked
{
  const win = new FakeWindow()
  win.destroyed = true
  const { deps, calls } = makeDeps()
  const out = await settleWithin(runExportSaveDialog(win, OPTIONS, deps), 2000)
  assert(isError(out) && out.code === 'E_ARTIFACT_EXPORT_FAILED', 'a2: pre-destroyed window -> coded error')
  assert(calls.length === 0, 'a2: dialog never opened for destroyed window')
}

// (b) second export on same window while first pending -> SECOND fails FAST (no stacked sheet,
// no queued panel). The first keeps its panel and completes normally when answered (MAC-EXPORT-10).
{
  const win = new FakeWindow()
  const { deps, calls, resolvers } = makeDeps()
  const first = runExportSaveDialog(win, OPTIONS, deps)
  await tick()
  assert(calls.length === 1 && resolvers.length === 1, 'b: first dialog open')
  const second = runExportSaveDialog(win, OPTIONS, deps)
  const secondOut = await settleWithin(second, 2000)
  assert(!secondOut.__hang, 'b: second settles within 2000ms (no queued sheet behind the open panel)')
  assert(isError(secondOut), 'b: second settles as error')
  assert(isError(secondOut) && secondOut.code === 'E_ARTIFACT_EXPORT_FAILED', 'b: second carries error code')
  assert(isError(secondOut) && secondOut.reason === 'superseded', 'b: second reason = superseded')
  assert(calls.length === 1 && resolvers.length === 1, 'b: no second dialog stacked (only one sheet ever)')
  // answering the one open panel completes the FIRST export
  resolvers[0]({ canceled: false, filePath: '/tmp/first.md' })
  const firstOut = await settleWithin(first, 2000)
  assert(firstOut.kind === 'ok' && firstOut.canceled === false, 'b: first completes after its panel is answered')
  assert(firstOut.kind === 'ok' && firstOut.filePath === '/tmp/first.md', 'b: first filePath preserved')
}

// (c) diagnostics: begin/end with real elapsed ms + canceled flag; rule1/rule2 lines emitted
{
  const win = new FakeWindow()
  const { deps, diag, resolvers } = makeDeps()
  const pending = runExportSaveDialog(win, OPTIONS, deps)
  win.close()
  await settleWithin(pending, 2000)
  const begin = diag.find((d) => d.phase === 'artifact.export_dialog_begin')
  const end = diag.find((d) => d.phase === 'artifact.export_dialog_end')
  assert(!!begin, 'c: begin diag line emitted')
  assert(!!end, 'c: end diag line emitted')
  assert(typeof end?.elapsedMs === 'number' && end.elapsedMs >= 0, 'c: end has numeric elapsedMs')
  assert(typeof end?.canceled === 'boolean', 'c: end has boolean canceled flag')
  assert(end?.canceled === true, 'c: closed-dialog end reports canceled=true')
  assert(diag.some((d) => d.phase === 'artifact.export_dialog_rule1_window_closed'), 'c: rule1 (window closed) diag emitted')
}
{
  const win = new FakeWindow()
  const { deps, diag, resolvers } = makeDeps()
  const first = runExportSaveDialog(win, OPTIONS, deps)
  const second = runExportSaveDialog(win, OPTIONS, deps)
  const secondOut = await settleWithin(second, 2000)
  assert(diag.some((d) => d.phase === 'artifact.export_dialog_rule2_superseded'), 'c2: rule2 (superseded) diag emitted')
  assert(isError(secondOut) && secondOut.reason === 'superseded', 'c2: second is the one that fails')
  assert(diag.some((d) => d.phase === 'artifact.export_dialog_end' && d.outcome === 'error' && d.reason === 'superseded'),
    'c2: superseded end diag emitted for the rejected call')
  // deliver the first so it does not leak an open promise
  resolvers[0]({ canceled: true })
  await settleWithin(first, 2000)
}

// (d) degrade marker present only on an actual downgrade
{
  const down = exportDegradeMarker('xlsx', 'md')
  assert(down.degraded === true, 'd: requested xlsx resolved md -> degraded=true')
  assert(down.requestedExt === 'xlsx', 'd: degrade marker carries requestedExt')
  const same = exportDegradeMarker('md', 'md')
  assert(same.degraded === undefined && same.requestedExt === undefined, 'd: equal ext -> no marker')
  const none = exportDegradeMarker(undefined, 'md')
  assert(none.degraded === undefined && none.requestedExt === undefined, 'd: no requested ext -> no marker')
}

// (e)/(f) M24: a dialog whose underlying `showSaveDialog` never settles (window still ALIVE) used to
// pin its record in `pendingExportDialogs` forever -> every later export answered `superseded`
// (`导出已取消：该窗口已有导出对话框。`) until the app was restarted. A record older than
// EXPORT_DIALOG_STALE_MS is treated as leaked: dropped + diagnosed, and the new request proceeds.
if (typeof mod.__testAgeExportDialog !== 'function' || typeof mod.resolveExportDialogStaleMs !== 'function') {
  assert(false, 'e/f: stale-dialog seam missing from ipc.ts (__testAgeExportDialog / resolveExportDialogStaleMs)')
} else {
  const { __testAgeExportDialog, resolveExportDialogStaleMs, EXPORT_DIALOG_STALE_MS } = mod

  // (e) leaked (never-settling) dialog must age out
  {
    const win = new FakeWindow()
    const { deps, calls, diag, resolvers } = makeDeps()
    const first = runExportSaveDialog(win, OPTIONS, deps)
    await tick()
    assert(resolvers.length === 1, 'e: first dialog opened')

    // fresh record keeps rule 2 intact — the fix must not weaken one-per-window
    const busyOut = await settleWithin(runExportSaveDialog(win, OPTIONS, deps), 2000)
    assert(isError(busyOut) && busyOut.reason === 'superseded', 'e: fresh record still supersedes')

    // leak: the panel never answers, the window stays alive -> age the record past the threshold
    __testAgeExportDialog(win, EXPORT_DIALOG_STALE_MS + 1)
    let firstSettled = false
    first.then(() => { firstSettled = true })
    const third = runExportSaveDialog(win, OPTIONS, deps)
    await tick()
    assert(resolvers.length === 2, 'e: stale record dropped -> a new panel is opened')
    assert(calls.length === 2, 'e: stale drop re-enters the dialog path (no superseded)')
    assert(diag.some((d) => d.phase === 'artifact.export_dialog_stale_dropped'), 'e: stale drop is diagnosed')
    assert(diag.some((d) => d.phase === 'artifact.export_dialog_stale_dropped' && d.staleMs === EXPORT_DIALOG_STALE_MS),
      'e: stale diag carries the threshold')
    // the stale record must NOT cancel/answer the panel the user may still be looking at
    assert(firstSettled === false, 'e: stale drop leaves the user-open first dialog untouched')

    // the dropped record's own settle must not clobber the new record (identity-scoped clear)
    const fourthOut = await settleWithin(runExportSaveDialog(win, OPTIONS, deps), 2000)
    assert(isError(fourthOut) && fourthOut.reason === 'superseded', 'e: new record stays authoritative')

    resolvers[0]({ canceled: true })
    const firstOut = await settleWithin(first, 2000)
    assert(firstOut.kind === 'ok' && firstOut.canceled === true, 'e: first dialog still settles normally when answered late')
    resolvers[1]({ canceled: false, filePath: '/tmp/third.md' })
    const thirdOut = await settleWithin(third, 2000)
    assert(thirdOut.kind === 'ok' && thirdOut.filePath === '/tmp/third.md', 'e: third export gets its own answer')
  }

  // (f) underlying showSaveDialog rejects while the window lives -> record cleared, no leak
  {
    const win = new FakeWindow()
    const calls = []
    const diag = []
    const deps = {
      dataRoot: '/tmp/fatiao-test-dataroot',
      appendDiag: (_dr, entry) => diag.push(entry),
      showSaveDialog: (_w, options) => { calls.push(options); return Promise.reject(new Error('dialog boom')) },
    }
    const out = await settleWithin(runExportSaveDialog(win, OPTIONS, deps), 2000)
    assert(isError(out) && out.reason === 'dialog-error', 'f: rejected dialog settles as dialog-error')
    const second = await settleWithin(runExportSaveDialog(win, OPTIONS, deps), 2000)
    assert(calls.length === 2, 'f: record cleared after rejection (second request opens its own dialog)')
    assert(isError(second) && second.reason === 'dialog-error', 'f: second request is not superseded')
  }

  // (g) threshold resolution: default 120000, env override, garbage falls back
  assert(EXPORT_DIALOG_STALE_MS === 120000, 'g: default stale threshold is 120000ms')
  assert(resolveExportDialogStaleMs({}) === 120000, 'g: unset env -> default')
  assert(resolveExportDialogStaleMs({ FATIAO_EXPORT_DIALOG_STALE_MS: '5000' }) === 5000, 'g: env override honoured')
  assert(resolveExportDialogStaleMs({ FATIAO_EXPORT_DIALOG_STALE_MS: '5000.5' }) === 120000, 'g: fractional -> default')
  assert(resolveExportDialogStaleMs({ FATIAO_EXPORT_DIALOG_STALE_MS: '-1' }) === 120000, 'g: negative -> default')
  assert(resolveExportDialogStaleMs({ FATIAO_EXPORT_DIALOG_STALE_MS: '0' }) === 0, 'g: 0 disables the stale drop (old behaviour)')
  assert(resolveExportDialogStaleMs({ FATIAO_EXPORT_DIALOG_STALE_MS: '1e12' }) === 2147483647, 'g: oversized clamped to MAX_TIMER_MS')
}

// source guards: both production call sites use the shared helper (logic not forked), and the
// old unbounded `await dialog.showSaveDialog(win` call sites are gone.
{
  const src = readFileSync(new URL('./ipc.ts', import.meta.url), 'utf8')
  const helperCalls = (src.match(/await runExportSaveDialog\(/g) || []).length
  // 2 in artifact:export + 2 in artifact:saveFile — every save dialog is lifecycle-bound
  // and shares the one-per-window registry (rule 2 is per WINDOW, not per handler).
  assert(helperCalls === 4, `all production save dialogs use the shared helper (got ${helperCalls})`)
  assert(!src.includes('await dialog.showSaveDialog('), 'no direct unbounded dialog.showSaveDialog call remains (helper owns it)')
  assert(src.includes('...exportDegradeMarker(ext, format.ext)'), 'success payload spreads the degrade marker')
}

if (failed > 0) {
  console.error(`ipcExportDialog.selfcheck: ${failed} FAILED`)
  process.exit(1)
}
console.log('ipcExportDialog.selfcheck: all passed')
