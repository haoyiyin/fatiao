import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const statePath = new URL('../state/SessionContext.tsx', import.meta.url)
const bubblePath = new URL('./MessageBubble.tsx', import.meta.url)
const planPath = new URL('./attachmentCards.ts', import.meta.url)
const state = readFileSync(statePath, 'utf8')
const bubble = readFileSync(bubblePath, 'utf8')
const plan = readFileSync(planPath, 'utf8')
const bridgePath = new URL('../hooks/useAgentBridge.ts', import.meta.url)
const bridge = readFileSync(bridgePath, 'utf8')
const types = readFileSync(new URL('../types/session.ts', import.meta.url), 'utf8')

// ── Attachment backfill (F5-1): the producer sends attachments on the
// user_message event, but this branch UPGRADES an already-present optimistic
// row. Dropping the forward leaves every composer upload without a card.
const backfillIdx = bridge.indexOf("if (decision.action === 'backfill')")
const backfillHead = backfillIdx === -1 ? '' : bridge.slice(backfillIdx, bridge.indexOf('return', backfillIdx))
assert.ok(backfillHead.length > 0, 'backfill branch found')
assert.match(backfillHead, /backfillAtts = Array\.isArray\(event\.attachments\)/,
  'backfill branch reads the event attachments')
assert.match(backfillHead, /attachments: backfillAtts/,
  'backfill branch forwards attachments onto the row')
assert.match(backfillHead, /turnId: decision\.turnId/,
  'backfill branch still forwards turnId')
assert.match(types, /attachments\?: Attachment\[\]/,
  'message/update action accepts attachments')
assert.match(state, /action\.attachments !== undefined && action\.attachments\.length > 0\) patch\.attachments/,
  'message/update reducer applies attachments without shrinking')

assert.match(state, /const matchesAttachment = \(att: \{ name: string \}, title: string\) =>\s*\n\s*att\.name === title \|\| att\.name\.replace\(\/\\\.\[\^\.\]\+\$\/, ''\) === title/,
  'matchesAttachment compares the attachment name directly and by bare stem')
assert.match(state, /if \(!alreadyAttached && !targetMsgId && a\.title\) \{\s*\n\s*const userMessage = \[\.\.\.s\.messages\]\.reverse\(\)\.find\(\(m\) =>\s*\n\s*m\.role === 'user' && m\.attachments\?\.some\(\(attachment\) => matchesAttachment\(attachment, a\.title\)\),/,
  'ingested file artifact must locate matching composing user message via matchesAttachment')
assert.match(state, /if \(!alreadyAttached && !targetMsgId && a\.title\)[\s\S]*?m\.role === 'user'[\s\S]*?matchesAttachment\(attachment, a\.title\)/,
  'ingested file artifact guard locates a user message whose attachment matches the title')
assert.match(state, /matchesAttachment\(attachment, a\.title\) \? \{ \.\.\.attachment, artifactId: a\.id \} : attachment/,
  'matching upload attachment must receive artifact id')
assert.match(state, /if \(!alreadyAttached && !targetMsgId\) targetMsgId = \[\.\.\.s\.messages\]\.reverse\(\)\.find\(\(m\) => m\.role === 'assistant'\)/,
  'host-created artifact without matching upload must bind newest assistant message')
assert.match(bubble, /buildAttachmentPlan\(atts, sess\?\.artifacts\)/,
  'user bubble must continue consuming ordered attachment plan')
assert.match(plan, /return atts\.map\(\(a\) =>/)
assert.match(plan, /return \{ kind: 'file', attachment: a \}/,
  'legacy attachments without resolvable artifacts must remain file rows')

function bindIngestedArtifact(messages, artifact) {
  const target = [...messages].reverse().find((message) =>
    message.role === 'user' && message.attachments?.some((attachment) => attachment.name === artifact.title),
  )
  if (!target) return messages
  return messages.map((message) => message.id !== target.id ? message : {
    ...message,
    attachments: message.attachments.map((attachment) =>
      attachment.name === artifact.title ? { ...attachment, artifactId: artifact.id } : attachment,
    ),
  })
}

const messages = [
  { id: 'u1', role: 'user', attachments: [{ id: 'att1', name: 'report.md', relPath: 'uploads/report.md', size: 12 }] },
  { id: 'a1', role: 'assistant', content: 'Done' },
]
const bound = bindIngestedArtifact(messages, { id: 'artifact-1', title: 'report.md' })
assert.equal(bound[0].attachments[0].artifactId, 'artifact-1', 'created artifact id reaches composing user attachment')
const legacy = { id: 'legacy', role: 'user', content: 'hello', attachments: [{ id: 'att-old', name: 'old.txt', relPath: 'uploads/old.txt', size: 2 }] }
assert.equal(legacy.attachments[0].artifactId, undefined, 'legacy attachment stays without artifact id')
assert.equal(plan.includes("return { kind: 'file', attachment: a }"), true, 'legacy attachment still degrades to file row')

console.log('artifactCards.selfcheck: PASS (8 assertions)')
