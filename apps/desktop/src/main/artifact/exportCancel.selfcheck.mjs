#!/usr/bin/env node
/**
 * exportCancel selfcheck — issue #154 (c): `artifact:export:cancel` must stop the WAITING for the
 * CALLING renderer only, must never write a file after a cancel landed, and must not be stolen by a
 * short-lived sibling export of the same window.
 *
 * The wave-1 cancel registry (`createExportCancelGate` / `requestExportCancel` /
 * `cancelPendingExportDialog` in ipc.ts) shipped without a selfcheck, so the cancel leg of #154 was
 * unproven. This file drives the registry directly (headless, no electron) plus two source guards
 * that pin the production wiring inside the `artifact:export` handler.
 *
 * Run (from the WORKTREE ROOT, no GUI, no native dialog — everything injected):
 *   node --import tsx apps/desktop/src/main/artifact/exportCancel.selfcheck.mjs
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
const stubDir = mkdtempSync(join(tmpdir(), 'fatiao-exportcancel-stub-'))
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
// checkout (/home/user/fatiao), so a package import would silently read a stale `errors.ts`.
// Same redirect as ipcExportDialog.selfcheck.mjs.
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

const mod = await import('./ipc.ts')
const { createExportCancelGate, requestExportCancel, cancelPendingExportDialog, runExportSaveDialog } = mod
const { ExportCanceledError } = await import('./export.ts')
assert(typeof createExportCancelGate === 'function', 'ipc.ts exports createExportCancelGate')
assert(typeof requestExportCancel === 'function', 'ipc.ts exports requestExportCancel')
assert(typeof cancelPendingExportDialog === 'function', 'ipc.ts exports cancelPendingExportDialog')
assert(typeof ExportCanceledError === 'function', "export.ts exports ExportCanceledError")

const never = () => new Promise(() => {})
const isCanceledError = (e) => e instanceof ExportCanceledError

// (1) a cancel lands mid-render -> the raced wait rejects with ExportCanceledError, no hang
{
  const gate = createExportCancelGate(101)
  assert(gate.canceled() === false, '1: gate starts uncancelled')
  const raced = gate.race(never())
  const before = await Promise.race([
    raced.then((v) => ({ __value: v }), (e) => ({ __err: e })),
    (async () => { await tick(); return { __pending: true } })(),
  ])
  assert(before.__pending === true, '1: race keeps waiting while no cancel landed')
  assert(requestExportCancel(101) === true, '1: requestExportCancel reports the export as in flight')
  assert(gate.canceled() === true, '1: gate.canceled() is true right after requestExportCancel')
  const after = await settleWithin(raced.then((v) => ({ __value: v }), (e) => ({ __err: e })), 2000)
  assert(!after.__hang, '1: the pending race settles within 2000ms after the cancel (no hang)')
  assert(isCanceledError(after.__err), '1: race rejects with ExportCanceledError')
  gate.dispose()
}

// (2) work that settles FIRST wins the race and leaves the gate uncancelled
{
  const gate = createExportCancelGate(201)
  const value = { buffer: Buffer.from('x') }
  const out = await settleWithin(gate.race(Promise.resolve(value)), 2000)
  assert(out === value, '2: race(Promise.resolve(v)) resolves with v itself')
  assert(gate.canceled() === false, '2: canceled() stays false when the work won the race')
  // the gate was never cancelled, so disposing it leaves nothing to cancel
  gate.dispose()
  assert(requestExportCancel(201) === false, '2: dispose after a winning race leaves no canceller behind')
}

// (3) idempotence: nothing registered -> false; a second request after a cancel -> false, no throw
{
  assert(requestExportCancel(301) === false, '3: requestExportCancel with nothing registered returns false')
  const gate = createExportCancelGate(302)
  gate.race(never()).catch(() => {})
  assert(requestExportCancel(302) === true, '3: first cancel on a live export returns true')
  let threw = false
  let second
  try { second = requestExportCancel(302) } catch { threw = true }
  assert(threw === false && second === false, '3: a second cancel is idempotent (false, no throw)')
  gate.dispose()
}

// (4) per-sender isolation: cancelling one renderer never touches another
{
  const gateA = createExportCancelGate(401)
  const gateB = createExportCancelGate(402)
  const racedA = gateA.race(never())
  const valueB = { ok: 'b' }
  const racedB = gateB.race(Promise.resolve(valueB))
  assert(requestExportCancel(401) === true, '4: cancel for sender 401 reports an export in flight')
  assert(gateA.canceled() === true, '4: sender 401 gate is cancelled')
  assert(gateB.canceled() === false, '4: sender 402 gate is untouched by 401 cancel (per-sender isolation)')
  const outA = await settleWithin(racedA.then((v) => ({ __value: v }), (e) => ({ __err: e })), 2000)
  assert(isCanceledError(outA.__err), '4: the cancelled sender race rejects with ExportCanceledError')
  const outB = await settleWithin(racedB, 2000)
  assert(outB === valueB, '4: the other sender race still wins normally with its value')
  // B's gate is still registered until its handler disposes it (the production `finally`), so a cancel
  // now WOULD find it — the isolation above is about the other sender's request, not about a leak.
  gateA.dispose()
  gateB.dispose()
  assert(requestExportCancel(401) === false && requestExportCancel(402) === false,
    '4: after both handlers dispose, neither sender has a canceller left')
}

// (5) dispose() is identity-scoped: a disposed gate can no longer be cancelled
{
  const gate = createExportCancelGate(501)
  const sibling = createExportCancelGate(502)
  gate.dispose()
  assert(requestExportCancel(501) === false, '5: cancel after dispose returns false (its own canceller is gone)')
  // the sibling on another sender is unaffected — proves dispose removed only its own entry
  assert(requestExportCancel(502) === true, '5: dispose did not remove another sender\u2019s canceller')
  assert(sibling.canceled() === true, '5: the untouched sibling is cancelled normally')
  sibling.dispose()
}

// (6) two gates for the SAME sender (the rule-2 refusal path registers its gate before failing).
// The registry is a Set per sender on purpose: a short-lived gate disposing must not steal the
// still-running export's cancellability — a single-slot map would.
{
  const id = 600
  const hitsA = []
  const hitsB = []
  const longGate = createExportCancelGate(id, () => hitsA.push('long'))
  const shortGate = createExportCancelGate(id, () => hitsB.push('short'))
  assert(requestExportCancel(id) === true, '6: one cancel request with two live gates of a sender returns true')
  assert(longGate.canceled() === true && shortGate.canceled() === true,
    '6: while BOTH gates are live one cancel request reaches BOTH')
  assert(hitsA.length === 1 && hitsB.length === 1, '6: both live onCancel hooks fired exactly once')
  longGate.dispose()
  shortGate.dispose()

  const longRunner = createExportCancelGate(id)
  const refused = createExportCancelGate(id)
  refused.dispose() // the rule-2 refusal already answered; its gate is gone
  assert(requestExportCancel(id) === true,
    '6b: cancel still finds the long-running export after the short-lived gate disposed')
  assert(longRunner.canceled() === true,
    '6b: the long-running gate is the one cancelled (Set-per-sender: dispose did not steal it)')
  longRunner.dispose()
}

// (7) onCancel runs synchronously exactly once, and a throwing onCancel still flips canceled()
{
  let count = 0
  const gate = createExportCancelGate(701, () => { count++ })
  gate.race(never()).catch(() => {})
  requestExportCancel(701)
  assert(count === 1, `7: onCancel already ran exactly once when requestExportCancel returned (got ${count})`)
  requestExportCancel(701)
  assert(count === 1, `7: a repeated cancel does not re-run onCancel (got ${count})`)

  const throwing = createExportCancelGate(702, () => { throw new Error('onCancel boom') })
  throwing.race(never()).catch(() => {})
  let threw = false
  try { requestExportCancel(702) } catch { threw = true }
  assert(threw === false, '7: a throwing onCancel does not escape requestExportCancel (the try/catch holds)')
  assert(throwing.canceled() === true, '7: a throwing onCancel still flips canceled()')
  throwing.dispose()
  gate.dispose()
}

// (8) cancelPendingExportDialog settles a GENUINE pending save-dialog record as {kind:'ok', canceled:true}
const OPTIONS = { title: '导出产物', defaultPath: 'x.md', filters: [{ name: 'MD', extensions: ['md'] }] }
{
  const win = new FakeWindow()
  const { deps, resolvers } = makeDeps()
  assert(cancelPendingExportDialog(win) === false, '8: cancelPendingExportDialog returns false when no record is pending')
  const pending = runExportSaveDialog(win, OPTIONS, deps)
  await tick()
  assert(resolvers.length === 1, '8: the real runExportSaveDialog opened one dialog and holds its record')
  assert(cancelPendingExportDialog(win) === true, '8: cancelPendingExportDialog settles the pending record')
  const out = await settleWithin(pending, 2000)
  assert(!out.__hang && out.kind === 'ok', '8: the cancelled save-dialog settles as kind:ok within 2000ms')
  assert(out.kind === 'ok' && out.canceled === true, '8: the settled outcome is canceled:true')
  assert(out.kind === 'ok' && out.filePath === undefined, '8: the settled outcome carries no filePath')
  assert(cancelPendingExportDialog(win) === false, '8: the record is released (second call returns false)')
  resolvers[0]({ canceled: true }) // let the abandoned dialog promise settle
}

// (8b) end to end: the gate's onCancel is what settles the open panel (the artifact:export wiring)
{
  const win = new FakeWindow()
  const { deps, resolvers } = makeDeps()
  let dialogWin = win
  const gate = createExportCancelGate(801, () => { if (dialogWin) cancelPendingExportDialog(dialogWin) })
  const pending = runExportSaveDialog(win, OPTIONS, deps)
  await tick()
  assert(resolvers.length === 1, '8b: dialog phase is pending before the cancel')
  assert(requestExportCancel(801) === true, '8b: cancel during the dialog phase is accepted')
  const out = await settleWithin(pending, 2000)
  assert(out.kind === 'ok' && out.canceled === true,
    "8b: cancel settled the open panel as canceled, so the handler answers {canceled:true} and never writes")
  gate.dispose()
  dialogWin = null
  resolvers[0]({ canceled: true })
}

// source guards: the production handler must actually use the registry. A mutation that puts the
// bare `await withExportTimeout(...)` back (no `gate.race`) must make the first guard RED.
{
  const src = readFileSync(new URL('./ipc.ts', import.meta.url), 'utf8')
  assert(/const result = await gate\.race\(withExportTimeout\(exportArtifactFile\(/.test(src),
    'src: export handler awaits gate.race(withExportTimeout(...)) so a cancel stops the waiting')
  assert(/if \(gate\.canceled\(\)\) return success\(\{ canceled: true \}\)\s*\r?\n\s*writeFileAtomicSync\(filePath, result\.buffer\)/.test(src),
    'src: export handler checks gate.canceled() before writeFileAtomicSync (no file written after a cancel)')
  assert(/finally \{\s*\r?\n\s*gate\.dispose\(\)/.test(src),
    'src: export handler disposes its gate in a finally (no leaked canceller on any exit path)')
  assert(src.includes("ipcMain.handle('artifact:export:cancel'"),
    'src: artifact:export:cancel is registered')
  assert(/requestExportCancel\(e\.sender\.id\)/.test(src),
    'src: artifact:export:cancel cancels requestExportCancel(e.sender.id) — only the calling renderer')
  const raceCalls = (src.match(/gate\.race\(withExportTimeout\(/g) || []).length
  assert(raceCalls === 1, `src: exactly one export path is raced against the gate (got ${raceCalls})`)
}

if (failed > 0) {
  console.error(`exportCancel.selfcheck: ${failed} FAILED`)
  process.exit(1)
}
console.log('exportCancel.selfcheck: all passed')
