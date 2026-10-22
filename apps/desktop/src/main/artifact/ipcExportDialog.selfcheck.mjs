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
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// ipc.ts imports electron at the top; stub it so the module can be imported headless.
// The repo-wide `_electronStub.mjs` omits `app.on`, which the artifact/pdf graph calls at
// module load (`if (app) app.on('will-quit', …)`), so write a complete stub to a temp file.
const hereDir = dirname(fileURLToPath(import.meta.url))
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

// `@fatiao/shared` must load THIS worktree: node_modules/@fatiao/shared is a symlink into a different
// checkout (/home/user/fatiao), so a package import would silently read a stale `errors.ts` and the new
// E_ARTIFACT_EXPORT_BUSY code would be `undefined`. Same redirect as convertSpreadsheet.selfcheck.mjs.
const WORKTREE_SHARED = join(hereDir, '../../../../../packages/shared/src/index.ts')

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return nextResolve(pathToFileURL(STUB).href, context)
    if (specifier === '@fatiao/shared') return nextResolve(pathToFileURL(WORKTREE_SHARED).href, context)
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
  assert(isError(secondOut) && secondOut.code === 'E_ARTIFACT_EXPORT_BUSY', 'b: second carries E_ARTIFACT_EXPORT_BUSY (not EXPORT_FAILED)')
  assert(isError(secondOut) && secondOut.reason === 'superseded', 'b: second reason = superseded')
  assert(calls.length === 1 && resolvers.length === 1, 'b: no second dialog stacked (only one sheet ever)')
  // answering the one open panel completes the FIRST export
  resolvers[0]({ canceled: false, filePath: '/tmp/first.md' })
  const firstOut = await settleWithin(first, 2000)
  assert(firstOut.kind === 'ok' && firstOut.canceled === false, 'b: first completes after its panel is answered')
  assert(firstOut.kind === 'ok' && firstOut.filePath === '/tmp/first.md', 'b: first filePath preserved')
}

// (b2) issue #154 (b): the refusal must NOT claim to have cancelled anything, must say WHY, and must
// follow the UI locale. The helper is plain-node safe, so it is driven directly (no electron).
{
  const { exportDialogMessage } = await import('./exportDialogMessage.ts')
  assert(typeof exportDialogMessage === 'function', 'b2: exportDialogMessage is importable without electron')
  // rule 2 below resolves its copy with the DEFAULT locale, so pin it: the <dataRoot>/ui-locale file
  // wins over env, therefore point BOTH at zh for this block (restored in the finally).
  const prevDr = process.env.FATIAO_DATA_ROOT
  const prevLoc = process.env.FATIAO_UI_LOCALE
  delete process.env.FATIAO_DATA_ROOT
  process.env.FATIAO_UI_LOCALE = 'zh'
  try {
    const busyZh = exportDialogMessage('busy', 'zh')
    const busyEn = exportDialogMessage('busy', 'en')
    assert(!/取消/.test(busyZh), `b2: zh busy copy does not claim a cancel (got ${busyZh})`)
    assert(!/cancel/i.test(busyEn), `b2: en busy copy does not claim a cancel (got ${busyEn})`)
    assert(/导出对话框/.test(busyZh), `b2: zh busy copy names the already-open dialog (got ${busyZh})`)
    assert(/already open/i.test(busyEn) && /export dialog/i.test(busyEn), `b2: en busy copy names the already-open dialog (got ${busyEn})`)
    assert(!/[\u4e00-\u9fff]/.test(busyEn), `b2: en busy copy carries no CJK (got ${busyEn})`)
    assert(/^zh/i.test('zh-Hant') && exportDialogMessage('busy', 'zh-Hant-TW') === busyZh, 'b2: zh-Hant resolves to the zh copy')
    assert(exportDialogMessage('busy', 'ja') === busyEn, 'b2: any non-zh locale falls back to en')

    // the genuine cancel (window died mid-panel) keeps its historical zh bytes and gains an en twin
    assert(exportDialogMessage('windowClosed', 'zh') === '导出已取消：窗口已关闭。',
      `b2: window-closed zh copy is byte-identical to the historical literal (got ${exportDialogMessage('windowClosed', 'zh')})`)
    assert(/cancel/i.test(exportDialogMessage('windowClosed', 'en')), 'b2: window-closed en copy says canceled')

    // the two kinds must not be the same string, and a bad kind throws rather than rendering blank
    assert(busyZh !== exportDialogMessage('windowClosed', 'zh'), 'b2: busy and window-closed are distinct copy')
    assert((() => { try { exportDialogMessage('nope', 'en'); return false } catch { return true } })(),
      'b2: unknown kind throws instead of a blank message')

    // and the refusal the helper produced is the one rule 2 actually emits
    const win = new FakeWindow()
    const { deps, resolvers } = makeDeps()
    const first = runExportSaveDialog(win, OPTIONS, deps)
    const out = await settleWithin(runExportSaveDialog(win, OPTIONS, deps), 2000)
    assert(isError(out) && out.message === busyZh,
      `b2: rule 2's message IS exportDialogMessage('busy') (got ${isError(out) ? out.message : out})`)
    resolvers[0]({ canceled: true })
    await settleWithin(first, 2000)
  } finally {
    if (prevDr === undefined) delete process.env.FATIAO_DATA_ROOT
    else process.env.FATIAO_DATA_ROOT = prevDr
    if (prevLoc === undefined) delete process.env.FATIAO_UI_LOCALE
    else process.env.FATIAO_UI_LOCALE = prevLoc
  }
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

// (e)/(f) M24 + product decision: the save panel itself has NO timeout. An unanswered panel
// keeps its record for as long as the window lives (a human decides), so a later export is
// superseded — that is correct, not a leak. Only the window dying releases the slot.
{
  // (e) an unanswered panel must wait indefinitely and keep the one-per-window rule
  {
    const win = new FakeWindow()
    const { deps, calls, diag, resolvers } = makeDeps()
    const first = runExportSaveDialog(win, OPTIONS, deps)
    await tick()
    assert(resolvers.length === 1, 'e: first dialog opened')

    // no timer may settle it: still pending after a real wait
    let firstSettled = false
    first.then(() => { firstSettled = true })
    await new Promise((r) => setTimeout(r, 30))
    assert(firstSettled === false, 'e: an unanswered panel never times out on its own')

    // and the one-per-window rule still holds while it is open
    const busyOut = await settleWithin(runExportSaveDialog(win, OPTIONS, deps), 2000)
    assert(isError(busyOut) && busyOut.reason === 'superseded', 'e: a second request is superseded, not stacked')
    assert(calls.length === 1, 'e: no second panel opened')
    assert(!diag.some((d) => d.phase === 'artifact.export_dialog_stale_dropped'), 'e: no stale-drop path exists')

    // the user answers it late -> the original export completes normally
    resolvers[0]({ canceled: false, filePath: '/tmp/first.md' })
    const firstOut = await settleWithin(first, 2000)
    assert(firstOut.kind === 'ok' && firstOut.filePath === '/tmp/first.md', 'e: late answer completes the original export')

    // slot released by that answer
    const after = runExportSaveDialog(win, OPTIONS, deps)
    await tick()
    assert(resolvers.length === 2, 'e: the slot is released once the panel is answered')
    resolvers[1]({ canceled: true })
    await settleWithin(after, 2000)
  }

  // (e2) only the window dying releases an unanswered panel
  {
    const win = new FakeWindow()
    const { deps } = makeDeps()
    const pending = runExportSaveDialog(win, OPTIONS, deps)
    await tick()
    win.close()
    const out = await settleWithin(pending, 2000)
    assert(isError(out) && out.reason === 'window-closed', 'e2: window close is the only release for an open panel')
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
