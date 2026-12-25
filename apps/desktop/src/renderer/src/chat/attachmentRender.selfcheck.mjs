// Selfcheck for Lane C attachment render plan (spec issues 4+5).
// Pure node, no Electron, no DOM.
// Run: node apps/desktop/src/renderer/src/chat/attachmentRender.selfcheck.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { buildAttachmentPlan, shouldRenderAttachmentsOnly } from './attachmentCards.ts'

const dir = dirname(fileURLToPath(import.meta.url))
let n = 0
function check(name, cond) {
  n++
  if (!cond) {
    console.error(`FAIL: ${name}`)
    process.exit(1)
  }
}

// ---- 1. order preserved: card, file, card-with-missing-artifact, plain ----
const atts = [
  { id: 'a1', name: 'one.docx', size: 10, artifactId: 'art-1' },
  { id: 'a2', name: 'plain.txt', size: 20 },
  { id: 'a3', name: 'missing.pdf', size: 30, artifactId: 'art-gone' },
  { id: 'a4', name: 'two.xlsx', size: 40, artifactId: 'art-2' },
]
const arts = [{ id: 'art-2' }, { id: 'art-1' }]
const plan = buildAttachmentPlan(atts, arts)
check('plan length equals attachments length', plan.length === atts.length)
check('order kept: [0] card art-1', plan[0].kind === 'card' && plan[0].artifact.id === 'art-1')
check('order kept: [1] plain file', plan[1].kind === 'file' && plan[1].attachment.id === 'a2')
check('missing artifact degrades to file (never null)', plan[2].kind === 'file' && plan[2].attachment.id === 'a3')
check('order kept: [3] card art-2', plan[3].kind === 'card' && plan[3].artifact.id === 'art-2')

// ---- 2. no artifacts store -> all file rows, count identity ----
const plan2 = buildAttachmentPlan(atts, undefined)
check('no store: all file', plan2.every((p) => p.kind === 'file'))
check('no store: count identity', plan2.length === atts.length)

// ---- 3. empty / null inputs ----
check('empty array -> empty plan', buildAttachmentPlan([], arts).length === 0)
check('null attachments -> empty plan', buildAttachmentPlan(null, arts).length === 0)
check('null artifacts -> all file', buildAttachmentPlan(atts, null).every((p) => p.kind === 'file'))

// ---- 4. blank artifactId treated as plain ----
const plan4 = buildAttachmentPlan([{ id: 'b1', name: 'x', size: 1, artifactId: '' }], [{ id: '' }])
check('blank artifactId -> file', plan4.length === 1 && plan4[0].kind === 'file')

// ---- 5. attachments-only rule (issue 5) ----
check('user + no text + atts -> attachments only', shouldRenderAttachmentsOnly('user', false, 2) === true)
check('user + text -> false', shouldRenderAttachmentsOnly('user', true, 2) === false)
check('user + no text + no atts -> false', shouldRenderAttachmentsOnly('user', false, 0) === false)
check('assistant never attachments-only', shouldRenderAttachmentsOnly('assistant', false, 2) === false)

// ---- 6. source-level mutation guards on MessageBubble.tsx ----
const src = readFileSync(join(dir, 'MessageBubble.tsx'), 'utf8')
check('bubble imports buildAttachmentPlan', /buildAttachmentPlan/.test(src))
check('bubble uses attachments-only rule', /shouldRenderAttachmentsOnly/.test(src))
check('old swallow branch gone (no "if (!art) return null")', !/if\s*\(!art\)\s*return\s*null/.test(src))
check('plan computed from attachments + artifacts', /buildAttachmentPlan\(atts, sess\?\.artifacts\)/.test(src))
check('both edit + normal paths render plan', (src.match(/<AttachmentPlanGroup /g) || []).length >= 2)
check('card rows pass attachment fileSize + fileName', /fileSize=\{item\.attachment\.size\}/.test(src) && /fileName=\{item\.attachment\.name\}/.test(src))
check('unlinked fallback aligns with compact bubble (FileOutlined + formatted size)', /<FileOutlined\b/.test(src) && /formatArtifactBytes\(item\.attachment\.size\)/.test(src))

console.log(`attachmentRender.selfcheck: ${n} passed`)
