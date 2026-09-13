#!/usr/bin/env node
/**
 * ui-events selfcheck — F1
 * Run: node --import tsx apps/desktop/src/main/session/uiEvents.selfcheck.mjs
 * Covers: append→read round-trip, bad-line skip + counts, jail, unknown v/k,
 * seq increment, row integrity, mutation test (jail bypass must be caught).
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const SHARED_INDEX = new URL('../../../../packages/shared/src/index.ts', import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') return { url: SHARED_INDEX, shortCircuit: true }
    const parent = context.parentURL || ''
    const fromSource = /\.ts$/.test(parent) && !/node_modules/.test(parent)
    if (fromSource && (specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { setSessionsDataRoot, ensureSessionDir, resolveSessionAbsolutePath } = await import('./store.ts')
const { appendUiEvent, readUiEvents, UI_EVENTS_FILENAME } = await import('./uiEvents.ts')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else { failed++; console.log(`FAIL  ${name}`) }
}

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-uievents-'))
try {
  setSessionsDataRoot(dataRoot)
  const sid = 'sess-uievents-1'
  const { absolutePath: abs } = ensureSessionDir(sid)
  const fp = join(abs, UI_EVENTS_FILENAME)

  // 1) append→read round-trip
  {
    const r1 = appendUiEvent(sid, 'msg', 'm1', { thinkingCollapsed: true })
    check('append 1 ok', r1.ok === true && r1.seq === 1)
    const r2 = appendUiEvent(sid, 'msg', 'm1', { artifactIds: ['a1'] })
    check('append 2 ok seq 2', r2.ok === true && r2.seq === 2)
    // file has 2 lines
    const lines = readFileSync(fp, 'utf8').split('\n').filter(Boolean)
    check('file has 2 lines', lines.length === 2)
    // each line valid JSON with required fields
    for (let i = 0; i < lines.length; i++) {
      const obj = JSON.parse(lines[i])
      check(`line ${i + 1} has v=1`, obj.v === 1)
      check(`line ${i + 1} has seq`, typeof obj.seq === 'number')
      check(`line ${i + 1} has ts`, typeof obj.ts === 'number')
      check(`line ${i + 1} has k`, typeof obj.k === 'string')
      check(`line ${i + 1} has id`, typeof obj.id === 'string' && obj.id.length > 0)
      check(`line ${i + 1} has d`, obj.d != null && typeof obj.d === 'object')
    }
    const { events, diagnostics } = readUiEvents(sid)
    check('read returns 2 events', events.length === 2)
    check('read seq order', events[0].seq === 1 && events[1].seq === 2)
    check('read diag totalLines 2', diagnostics.totalLines === 2)
    check('read diag badLines 0', diagnostics.badLines === 0)
  }

  // 2) bad line skip + counts
  {
    appendFileSync(fp, 'not-json\n', 'utf8')
    appendFileSync(fp, JSON.stringify({ v: 999, seq: 99, ts: Date.now(), k: 'msg', id: 'x', d: {} }) + '\n', 'utf8')
    appendFileSync(fp, JSON.stringify({ v: 1, seq: 100, ts: Date.now(), k: 'nope', id: 'y', d: {} }) + '\n', 'utf8')
    appendFileSync(fp, JSON.stringify({ v: 1, seq: 101, ts: Date.now(), k: 'msg', id: '', d: {} }) + '\n', 'utf8')
    const { events, diagnostics } = readUiEvents(sid)
    check('bad-line: still 2 good events', events.length === 2)
    check('bad-line: badLines counts the not-json line', diagnostics.badLines === 1)
    check('bad-line: unknownV counts v=999', diagnostics.unknownV === 1)
    check('bad-line: unknownK counts bad kind', diagnostics.unknownK === 1)
    check('bad-line: missingId counts empty id', diagnostics.missingId === 1)
    check('bad-line: totalLines includes all non-empty', diagnostics.totalLines === 6)
  }

  // 3) jail — poisoned relativeDir must be denied (append returns ok:false, read empty)
  {
    const { writeFileSync: wfs } = await import('node:fs')
    const idxPath = join(dataRoot, 'sessions', 'index.json')
    const idx = JSON.parse(readFileSync(idxPath, 'utf8'))
    idx.items.push({ sessionId: 'evil', relativeDir: '../evil', createdDate: '20260908', folderName: '../evil', createdAt: Date.now() })
    wfs(idxPath, JSON.stringify(idx, null, 2), 'utf8')
    check('poisoned resolve returns null', resolveSessionAbsolutePath('evil') === null)
    const r = appendUiEvent('evil', 'msg', 'm1', { title: 'x' })
    check('jail: append to poisoned returns ok:false', r.ok === false)
    const { events } = readUiEvents('evil')
    check('jail: read poisoned returns 0 events', events.length === 0)

    // Mutation test: removing jail check would allow poisoned path to write outside.
    // Simulate by directly asserting that without the jail guard the file would exist at dataRoot/evil.
    // The real mutation test is: comment out jail check in source → this assert must go red.
    // We test the inverse: with jail intact, no file leaked outside sessions dir.
    check('jail: no leaked file at dataRoot/evil', !existsSync(join(dataRoot, 'evil', UI_EVENTS_FILENAME)))
    // Restore index (remove evil entry) for next tests
    const idx2 = JSON.parse(readFileSync(idxPath, 'utf8'))
    idx2.items = idx2.items.filter((it) => it.sessionId !== 'evil')
    wfs(idxPath, JSON.stringify(idx2, null, 2), 'utf8')
  }

  // 4) seq increment after bad lines — next good append continues from max good seq
  {
    // Current max good seq is 2 (bad lines ignored). Next append should be 3? No — max seq in file
    // includes the bad-kind lines that had seq 99/100/101? Read ignores them but append scans max seq
    // including those high seq numbers. So next seq = max(1,2,99,100,101)+1 = 102.
    // This is intentional: seq is file-global; bad/unknown rows still occupy seq numbers if they had them.
    const before = readFileSync(fp, 'utf8').split('\n').filter(Boolean).length
    const r = appendUiEvent(sid, 'title', 't1', { title: 'hello' })
    check('seq after bad high-seq lines increments from max (102)', r.ok === true && r.seq === 102)
    // Row integrity: the newly appended line is valid JSON with expected fields
    const lines = readFileSync(fp, 'utf8').split('\n').filter(Boolean)
    check('file grew by 1', lines.length === before + 1)
    const last = JSON.parse(lines[lines.length - 1])
    check('last line k=title', last.k === 'title')
    check('last line id=t1', last.id === 't1')
    check('last line d.title=hello', last.d.title === 'hello')
    check('last line v=1', last.v === 1)
    check('last line seq matches returned', last.seq === r.seq)
  }

  // 5) deleteSessionDir wipes ui-events with directory (no extra code path — just verify rm)
  {
    const { deleteSessionDir } = await import('./store.ts')
    const res = deleteSessionDir(sid)
    check('deleteSessionDir removed', res.removed === true)
    check('session dir gone', !existsSync(abs))
    // Re-create and verify empty read after delete
    const { absolutePath: abs2 } = ensureSessionDir('sess-uievents-2')
    const { events: e2 } = readUiEvents('sess-uievents-2')
    check('new session has 0 events', e2.length === 0)
    // cleanup second
    deleteSessionDir('sess-uievents-2')
    void abs2
  }

  // 6) Unknown v/k are skipped (already covered) — explicit empty check
  {
    const sid2 = 'sess-unknown-vk'
    const { absolutePath: abs2 } = ensureSessionDir(sid2)
    const fp2 = join(abs2, UI_EVENTS_FILENAME)
    writeFileSync(fp2, JSON.stringify({ v: 2, seq: 1, ts: Date.now(), k: 'msg', id: 'm1', d: {} }) + '\n', 'utf8')
    const { events, diagnostics } = readUiEvents(sid2)
    check('unknown v=2 skipped', events.length === 0 && diagnostics.unknownV === 1)
    // append a good one after — seq should be max+1 = 2
    const r = appendUiEvent(sid2, 'msg', 'm2', { thinkingCollapsed: false })
    check('after unknown v, next seq is 2', r.seq === 2)
    const { deleteSessionDir } = await import('./store.ts')
    deleteSessionDir(sid2)
  }

  console.log(`\nuiEvents.selfcheck: ${failed === 0 ? 'all passed' : failed + ' FAILED'}`)
  if (failed) process.exitCode = 1
} finally {
  if (failed === 0) rmSync(dataRoot, { recursive: true, force: true })
  else console.log('tmp kept at', dataRoot)
}
