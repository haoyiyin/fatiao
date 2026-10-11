#!/usr/bin/env node
/**
 * workspaceExportDeliver selfcheck — the workspace ⬇ export's "choose where to save" phase.
 *
 * Run:
 *   cd apps/desktop && node --import tsx src/main/artifact/workspaceExportDeliver.selfcheck.mjs
 *
 * Plain node (no electron): the module under test takes the save dialog / writer / card poster as
 * injected deps — the same seam `ipcExportDialog.selfcheck.mjs` uses for the artifact export dialog
 * (which `workspace/ipc.ts` injects here in production).
 *
 * The teeth: the cancel case MUST still write the session copy and post the card. Mutation-test it by
 * making cancel return early (see the lane report) — "cancel still posts a card" goes red.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const mod = await import('./workspaceExportDeliver.ts')
const {
  buildWorkspaceExportFileName,
  sanitizeExportNameSegment,
  slideIdFromWorkspaceUrl,
  deliverWorkspaceExport,
} = mod

let failed = 0
let checks = 0
function check(label, cond) {
  checks++
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

// ── filename / slide-id helpers ─────────────────────────────────────────────
check('buildWorkspaceExportFileName: project+slide+ext', buildWorkspaceExportFileName('my-deck', 'cover', 'pptx') === 'my-deck-cover.pptx')
check('buildWorkspaceExportFileName: missing slide → project only', buildWorkspaceExportFileName('my-deck', '', 'pdf') === 'my-deck.pdf')
check('buildWorkspaceExportFileName: nameless → slides.<ext>', buildWorkspaceExportFileName('', '', 'pdf') === 'slides.pdf')
check('buildWorkspaceExportFileName: strips path separators', buildWorkspaceExportFileName('a/b\\c', 's', 'pdf') === 'a-b-c-s.pdf')
check('buildWorkspaceExportFileName: strips invalid windows chars', buildWorkspaceExportFileName('a:b*c?', 's', 'pdf') === 'a-b-c--s.pdf')
check('sanitizeExportNameSegment: trailing dot/space trimmed', sanitizeExportNameSegment('name. ') === 'name')
check("slideIdFromWorkspaceUrl: '/s/foo' → foo", slideIdFromWorkspaceUrl('http://127.0.0.1:5322/s/foo') === 'foo')
check('slideIdFromWorkspaceUrl: percent-decodes', slideIdFromWorkspaceUrl('http://x/s/a%20b') === 'a b')
check('slideIdFromWorkspaceUrl: gallery → empty', slideIdFromWorkspaceUrl('http://x/') === '')
check('slideIdFromWorkspaceUrl: undefined → empty', slideIdFromWorkspaceUrl(undefined) === '')

// ── deliverWorkspaceExport harness ──────────────────────────────────────────
const SESSION = '/sessions/x/proj.pdf'
const CHOSEN = '/home/u/Downloads/proj-cover.pdf'
const BUF = Buffer.from('rendered-bytes')

function makeDeps({ dialog, write, card } = {}) {
  const writes = []
  const cards = []
  const logs = []
  const deps = {
    showSaveDialog: async () => dialog ?? { kind: 'ok', canceled: true },
    writeFile: (abs, buffer) => {
      writes.push({ abs, size: buffer.length })
      if (write && write.throwingFor && abs === write.throwingFor) throw new Error('EACCES: read-only')
    },
    postCard: async (abs) => {
      cards.push(abs)
      if (card && card.throwing) throw new Error('card boom')
      return card?.id ?? 'art-1'
    },
    log: (m) => logs.push(m),
  }
  return { deps, writes, cards, logs }
}

const OPTS = { title: 'Export file', buffer: BUF, sessionAbs: SESSION, defaultDir: '/home/u/Downloads', defaultName: 'proj-cover.pdf', format: 'pdf' }

// (1) selected path → external write + session write + card
{
  const { deps, writes, cards, logs } = makeDeps({ dialog: { kind: 'ok', canceled: false, filePath: CHOSEN } })
  let seenOptions
  deps.showSaveDialog = async (o) => {
    seenOptions = o
    return { kind: 'ok', canceled: false, filePath: CHOSEN }
  }
  const out = await deliverWorkspaceExport(OPTS, deps)
  check('selected: savedPath = chosen path', out.savedPath === CHOSEN)
  check('selected: canceled=false', out.canceled === false)
  check('selected: card id returned', out.cardId === 'art-1')
  check('selected: session copy written', writes.some((w) => w.abs === SESSION))
  check('selected: chosen path written', writes.some((w) => w.abs === CHOSEN && w.size === BUF.length))
  check('selected: card posted for the session copy', cards.length === 1 && cards[0] === SESSION)
  check('selected: no dialogError/writeError', out.dialogError === undefined && out.writeError === undefined)
  check('selected: defaultPath joins downloads dir + name', seenOptions.defaultPath === join('/home/u/Downloads', 'proj-cover.pdf'))
  check('H50: the caller-supplied title reaches showSaveDialog verbatim', seenOptions.title === OPTS.title)
  check('H50: the dialog options are exactly title/defaultPath/filters',
    Object.keys(seenOptions).sort().join(',') === 'defaultPath,filters,title')
  check('selected: filter carries the format', seenOptions.filters[0].extensions[0] === 'pdf')
  check('selected: no cancel log', logs.every((l) => !/canceled/.test(l)))
}

// (2) CANCELED → NO external write, session copy + card still happen (the contract)
{
  const { deps, writes, cards } = makeDeps({ dialog: { kind: 'ok', canceled: true } })
  const out = await deliverWorkspaceExport(OPTS, deps)
  check('canceled: no external path written', !writes.some((w) => w.abs === CHOSEN))
  check('canceled: session copy written', writes.some((w) => w.abs === SESSION))
  check('canceled: card posted anyway', cards.length === 1 && cards[0] === SESSION)
  check('canceled: savedPath = session copy', out.savedPath === SESSION)
  check('canceled: canceled=true + cardId kept', out.canceled === true && out.cardId === 'art-1')
  check('canceled: no error', out.dialogError === undefined && out.writeError === undefined)
}

// (3) dialog ERROR → non-fatal: session copy + card, dialogError reported
{
  const { deps, writes, cards } = makeDeps({ dialog: { kind: 'error', message: 'window closed', reason: 'window-closed' } })
  const out = await deliverWorkspaceExport(OPTS, deps)
  check('dialog error: non-fatal (session copy written)', writes.some((w) => w.abs === SESSION))
  check('dialog error: card still posted', cards.length === 1)
  check('dialog error: dialogError surfaced', out.dialogError === 'window closed')
  check('dialog error: canceled=true', out.canceled === true)
}

// (4) chosen path NOT writable → session copy + card survive, writeError reported
{
  const { deps, writes, cards } = makeDeps({ dialog: { kind: 'ok', canceled: false, filePath: CHOSEN }, write: { throwingFor: CHOSEN } })
  const out = await deliverWorkspaceExport(OPTS, deps)
  check('write error: session copy still written', writes.some((w) => w.abs === SESSION))
  check('write error: card still posted', cards.length === 1)
  check('write error: writeError surfaced', /EACCES/.test(out.writeError ?? ''))
  check('write error: savedPath falls back to session copy', out.savedPath === SESSION)
}

// (5) postCard throws → export still succeeds with the session copy
{
  const { deps } = makeDeps({ dialog: { kind: 'ok', canceled: true }, card: { throwing: true } })
  const out = await deliverWorkspaceExport(OPTS, deps)
  check('card throw: no cardId, no throw', out.cardId === undefined)
  check('card throw: savedPath = session copy', out.savedPath === SESSION)
}

// (2) title is REQUIRED with NO fallback: the literal is gone from the module, so a caller that
// omits it gets `undefined` through (a TS compile error in production), never a hidden zh caption.
{
  let seen
  const { deps } = makeDeps({ dialog: { kind: 'ok', canceled: true } })
  deps.showSaveDialog = async (o) => { seen = o; return { kind: 'ok', canceled: true } }
  const noTitle = { ...OPTS }
  delete noTitle.title
  await deliverWorkspaceExport(noTitle, deps)
  check('H50: no hardcoded fallback caption when the caller omits title', seen.title === undefined)

  const src = readFileSync(join(here, 'workspaceExportDeliver.ts'), 'utf8')
  check('H50 source: no 导出产物 literal left in the module', !src.includes('导出产物'))
  check('H50 source: title declared as a required opts field', /\n[ ]{4}title: string\n/.test(src))
  check('H50 source: title is not optional', !/title\s*\?\s*:/.test(src))
  check('H50 source: no `opts.title ||` default', !/title:\s*opts\.title\s*\|\|/.test(src))
}

// ── source guard: the dialog is asked AFTER generation (caller parity) ──────
{
  const ipcSrc = readFileSync(join(here, '..', 'workspace', 'ipc.ts'), 'utf8')
  const genIdx = ipcSrc.indexOf("const buffer = format === 'pptx' ? await exportWorkspacePptx(wc) : await exportWorkspacePdf(wc)")
  const deliverIdx = ipcSrc.indexOf('await deliverWorkspaceExport(')
  check('workspace/ipc.ts: dialog runs after the buffer exists', genIdx > 0 && deliverIdx > genIdx)
  check('workspace/ipc.ts: reuses the shared runExportSaveDialog', ipcSrc.includes('runExportSaveDialog(win, options, {'))
  check('workspace/ipc.ts: cards via the file-card import helper', ipcSrc.includes('importSessionCwdFileAsFileCard'))
}

// ── negative control: invert the cancel-card expectation (must go red) ──────
if (process.env.FATIAO_DELIVER_NEGCTL === '1') {
  const { deps, cards } = makeDeps({ dialog: { kind: 'ok', canceled: true } })
  await deliverWorkspaceExport(OPTS, deps)
  check('NEGCTL: cancel expected to SKIP the card (deliberately wrong)', cards.length === 0)
}

console.log(`\nworkspaceExportDeliver.selfcheck: ${checks - failed}/${checks} passed`)
if (failed > 0) {
  console.error(`workspaceExportDeliver.selfcheck: ${failed} FAILED`)
  process.exit(1)
}
console.log('workspaceExportDeliver.selfcheck: ALL PASSED')
