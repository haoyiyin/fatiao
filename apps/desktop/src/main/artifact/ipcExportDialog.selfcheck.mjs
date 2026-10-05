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

// (b) second export on same window while first pending -> first settles coded, second opens + completes
{
  const win = new FakeWindow()
  const { deps, calls, resolvers } = makeDeps()
  const first = runExportSaveDialog(win, OPTIONS, deps)
  await tick()
  assert(calls.length === 1 && resolvers.length === 1, 'b: first dialog open')
  const second = runExportSaveDialog(win, OPTIONS, deps)
  await tick()
  const firstOut = await settleWithin(first, 2000)
  assert(!firstOut.__hang, 'b: superseded first settles within 2000ms (no hang)')
  assert(isError(firstOut), 'b: superseded first settles as error')
  assert(isError(firstOut) && firstOut.code === 'E_ARTIFACT_EXPORT_FAILED', 'b: first carries error code')
  assert(isError(firstOut) && firstOut.reason === 'superseded', 'b: first reason = superseded')
  assert(calls.length === 2 && resolvers.length === 2, 'b: second dialog opened (never stacked — its own call)')
  resolvers[1]({ canceled: false, filePath: '/tmp/second.md' })
  const secondOut = await settleWithin(second, 2000)
  assert(secondOut.kind === 'ok' && secondOut.canceled === false, 'b: second completes')
  assert(secondOut.kind === 'ok' && secondOut.filePath === '/tmp/second.md', 'b: second filePath preserved')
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
  await settleWithin(first, 2000)
  assert(diag.some((d) => d.phase === 'artifact.export_dialog_rule2_superseded'), 'c2: rule2 (superseded) diag emitted')
  // deliver the second so it does not leak an open promise
  resolvers[1]({ canceled: true })
  await settleWithin(second, 2000)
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
