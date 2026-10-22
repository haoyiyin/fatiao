// WHY this selfcheck exists: dropping files on the New Task hero composer did
// nothing and said nothing — the hero card carried no onDragEnter/onDragOver/
// onDragLeave/onDrop at all while ChatComposer.tsx did, so the only drop target
// in the app was on the screen the user had not reached yet. This pins both
// halves of the fix:
//   (A) the pure drop plan (accepted / oversize / cap / empty) — node-only;
//   (B) the wiring: the hero card element carries the four handlers, the drop
//       handler resolves the draft session id the same way the picker path does
//       and stages the bytes through session:ingestFiles, and the report goes
//       through the same localized helpers the picker uses.
// (B) reads the real .tsx source, which is why it goes red on the pre-fix file:
// before this change the card element had no drag handler at all. It matches the
// JSX attributes and the calls the handler BODY makes, not comments — the
// handler comments are stripped before the body asserts run.
//
// Run from the repo root:
//   node --import tsx apps/desktop/src/renderer/src/chat/heroDrop.selfcheck.mjs

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { planHeroDrop } from './heroDrop.ts'
import { ATTACHMENT_MAX } from './ChatComposer.tsx'
import { DROP_FILE_BYTES_MAX } from './composerDrop.ts'

let passed = 0
const failures = []
function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`ok ${passed} - ${name}`)
  } catch (error) {
    failures.push(name)
    console.error(`FAIL - ${name}: ${error?.message ?? error}`)
  }
}

/** A dropped-file stand-in with the two fields the plan reads. */
const file = (name, size) => ({ name, size, arrayBuffer: async () => new ArrayBuffer(size) })

// ── (A) the pure plan ────────────────────────────────────────────────────────
check('(A) empty drop plans nothing and reports no limit', () => {
  const plan = planHeroDrop([], 0, ATTACHMENT_MAX)
  assert.deepEqual(plan.accepted, [])
  assert.deepEqual(plan.oversize, [])
  assert.equal(plan.overLimit, false)
})

check('(A) a normal drop is accepted whole', () => {
  const plan = planHeroDrop([file('a.pdf', 1024), file('b.png', 2048)], 0, ATTACHMENT_MAX)
  assert.deepEqual(plan.accepted.map((f) => f.name), ['a.pdf', 'b.png'])
  assert.equal(plan.oversize.length, 0)
  assert.equal(plan.overLimit, false)
  assert.equal(plan.remaining, ATTACHMENT_MAX)
})

check('(A) an oversize file is separated, not accepted', () => {
  const plan = planHeroDrop([file('big.zip', DROP_FILE_BYTES_MAX + 1), file('ok.txt', 10)], 0, ATTACHMENT_MAX)
  assert.deepEqual(plan.accepted.map((f) => f.name), ['ok.txt'])
  assert.deepEqual(plan.oversize.map((f) => f.name), ['big.zip'])
})

check('(A) the batch is capped by the REMAINING slots, not the full cap', () => {
  const many = Array.from({ length: 5 }, (_, i) => file(`f${i}.txt`, 10))
  const plan = planHeroDrop(many, ATTACHMENT_MAX - 2, ATTACHMENT_MAX)
  assert.equal(plan.remaining, 2)
  assert.deepEqual(plan.accepted.map((f) => f.name), ['f0.txt', 'f1.txt'])
  assert.equal(plan.overLimit, true)
})

check('(A) a drop onto an already-full composer is reported as a limit, not silently ignored', () => {
  const plan = planHeroDrop([file('a.txt', 10)], ATTACHMENT_MAX, ATTACHMENT_MAX)
  assert.equal(plan.remaining, 0)
  assert.equal(plan.accepted.length, 0)
  assert.equal(plan.overLimit, true)
})

check('(A) oversize-only drop still reports oversize with no limit toast', () => {
  const plan = planHeroDrop([file('huge.bin', DROP_FILE_BYTES_MAX + 2)], 0, ATTACHMENT_MAX)
  assert.equal(plan.accepted.length, 0)
  assert.equal(plan.oversize.length, 1)
  assert.equal(plan.overLimit, false)
})

// ── (B) the wiring in the real component ─────────────────────────────────────
const here = dirname(fileURLToPath(import.meta.url))
const ntpSource = readFileSync(join(here, 'NewTaskPage.tsx'), 'utf8')

/** The hero card element: from `const card = (` to its closing JSX. */
const cardStart = ntpSource.indexOf('const card = (')
const cardEnd = ntpSource.indexOf('const modelTaken', 0) > -1 ? ntpSource.indexOf('return (', cardStart) : ntpSource.length
const cardSrc = cardStart < 0 ? '' : ntpSource.slice(cardStart, cardEnd)

/** The drop handler body, comments stripped so commented-out calls cannot pass. */
function handlerBody(name) {
  const at = ntpSource.indexOf(`const ${name} = useCallback(`)
  if (at < 0) return ''
  const end = ntpSource.indexOf('\n  }, [', at)
  const raw = ntpSource.slice(at, end < 0 ? ntpSource.length : end)
  return raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}
const dropBody = handlerBody('handleDropFiles')

check('(B) the hero card element exists', () => {
  assert.ok(cardStart >= 0, 'no `const card = (` in NewTaskPage.tsx')
  assert.ok(cardSrc.length > 200, 'card element looks empty')
})

check('(B) the hero card carries all four drag handlers', () => {
  for (const attr of ['onDragEnter=', 'onDragOver=', 'onDragLeave=', 'onDrop=']) {
    assert.ok(cardSrc.includes(attr), `hero card is missing ${attr}`)
  }
})

check('(B) the drop handler receives the dropped file list', () => {
  assert.match(cardSrc, /onDrop=\{[^}]*handleDropFiles\(\s*e\.dataTransfer\.files\s*\)/, 'onDrop does not hand e.dataTransfer.files to handleDropFiles')
  assert.ok(dropBody.length > 400, 'handleDropFiles body not found / too small')
})

check('(B) a drop stages through the same ingest channel the picker path uses', () => {
  assert.ok(dropBody.includes('window.api.sessionIngestFiles('), 'drop does not call window.api.sessionIngestFiles')
  assert.ok(dropBody.includes('arrayBuffer()'), 'dropped bytes are never read')
})

check('(B) the drop resolves the draft session id exactly like the picker', () => {
  assert.ok(dropBody.includes('let sid = existingSid ?? pendingDraftSid'), 'drop does not reuse the reserved draft sid')
  assert.ok(dropBody.includes('pendingDraftSid = sid'), 'drop does not reserve a draft sid when none exists')
  assert.ok(dropBody.includes("type: 'session/setDraftAttachments'"), 'first drop does not hand the chips over atomically')
})

check('(B) the report is localized through the picker helpers, not a literal', () => {
  assert.ok(dropBody.includes('uploadErrorText(locale'), 'oversize/failure report is not localized')
  assert.ok(dropBody.includes('localizeUploadWarnings('), 'warnings are not localized')
  assert.ok(dropBody.includes('uploadWarningSeparator('), 'warnings are joined without the locale separator')
  assert.ok(dropBody.includes("t(locale, 'composer.attachLimit')"), 'cap report does not use the existing i18n key')
})

check('(B) the same one-at-a-time lock guards the drop as the picker', () => {
  assert.ok(dropBody.includes('isAttachInFlight(DRAFT_ATTACH_KEY)'), 'drop can race an in-flight picker upload')
  assert.ok(dropBody.includes('withAttachLock(DRAFT_ATTACH_KEY'), 'drop is not serialized behind the attach lock')
})

check('(B) a drag over the hero shows an affordance', () => {
  assert.ok(ntpSource.includes('setDraggingFiles(true)'), 'no drag state is set')
  assert.match(cardSrc, /ft-composer-dragging/, 'card does not reflect the drag state')
})

console.log(
  `\nheroDrop.selfcheck: ${passed} passed, ${failures.length} failed, ${passed + failures.length} assertions`,
)
if (failures.length > 0) process.exitCode = 1
