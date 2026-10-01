#!/usr/bin/env node
/**
 * attachmentContext selfcheck — run:
 *   node apps/desktop/src/main/agent/attachmentContext.selfcheck.mjs
 *
 * Real readFileSync path over a temp session dir:
 * small UTF-8 file → inline block; big file → note line; missing → note line;
 * null dir / empty list → ''.
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { buildAttachmentContext, stripDisplayAttachmentSuffix } from './attachmentContext.ts'

let failed = 0
const check = (cond, label) => {
  if (cond) console.log('PASS:', label)
  else { failed++; console.error('FAIL:', label) }
}

const sessionDir = mkdtempSync(join(tmpdir(), 'fatiao-attachctx-'))
mkdirSync(join(sessionDir, 'uploads'), { recursive: true })
writeFileSync(join(sessionDir, 'uploads', 'small.txt'), 'hello attachment 附件内容', 'utf8')
writeFileSync(join(sessionDir, 'uploads', 'big.bin'), Buffer.alloc(20000, 1))

const out = buildAttachmentContext(sessionDir, [
  { name: 'small.txt', relPath: 'uploads/small.txt', size: 30 },
  { name: 'big.bin', relPath: 'uploads/big.bin', size: 20000 },
  { name: 'missing.txt', relPath: 'uploads/missing.txt', size: 10 },
])

check(out.includes('## 附件: small.txt'), 'small file inlined with header')
check(out.includes('hello attachment 附件内容'), 'small file content present')
check(out.includes('```txt'), 'fenced block present')
check(!out.includes('\uFFFD'), 'no replacement char')
check(out.includes('[附件] big.bin (uploads/big.bin, 20000 bytes)'), 'big file note line')
check(out.includes('可用 read 工具按相对路径读取'), 'read-tool hint present')
check(out.includes('[附件] missing.txt'), 'missing file note line')
check(!out.includes('## 附件: missing.txt'), 'missing file NOT inlined')
check(buildAttachmentContext(sessionDir, []) === '', 'empty list → empty string')
check(buildAttachmentContext(sessionDir, undefined) === '', 'undefined → empty string')
check(buildAttachmentContext(null, [{ name: 'x', relPath: 'uploads/x' }]).includes('[附件] x'), 'null dir → note line')

// stripDisplayAttachmentSuffix — display vs model split
const typed = '帮我看看这个文件'
const withAttach = typed + buildAttachmentContext(sessionDir, [
  { name: 'small.txt', relPath: 'uploads/small.txt', size: 30 },
  { name: 'big.bin', relPath: 'uploads/big.bin', size: 20000 },
])
check(stripDisplayAttachmentSuffix(withAttach) === typed, 'strip round-trip typed+buildAttachmentContext → typed')
check(stripDisplayAttachmentSuffix(typed) === typed, 'strip identity on clean text')
check(stripDisplayAttachmentSuffix('') === '', 'strip empty → empty')

// note-line form alone
const noteSuffix = '\n\n[附件] big.bin (uploads/big.bin, 20000 bytes) — 可用 read 工具按相对路径读取'
check(stripDisplayAttachmentSuffix(typed + noteSuffix) === typed, 'strip note-line form')
check(stripDisplayAttachmentSuffix(typed + noteSuffix + noteSuffix) === typed, 'strip two note-lines')

// inline form alone
const inlineSuffix = '\n\n## 附件: small.txt\n\n```txt\nhello\n```'
check(stripDisplayAttachmentSuffix(typed + inlineSuffix) === typed, 'strip ## 附件: inline form')
check(stripDisplayAttachmentSuffix(typed + inlineSuffix + noteSuffix) === typed, 'strip mixed inline+note')
check(stripDisplayAttachmentSuffix(typed + noteSuffix + inlineSuffix) === typed, 'strip mixed note+inline (order)')
check(stripDisplayAttachmentSuffix(typed + inlineSuffix + inlineSuffix) === typed, 'strip two inline blocks')

// do NOT strip a user sentence that merely contains 附件 in the middle
const midSentence = '请把附件发给我看看，这个附件很重要'
check(stripDisplayAttachmentSuffix(midSentence) === midSentence, 'do NOT strip mid-sentence 附件')
check(stripDisplayAttachmentSuffix(midSentence + '，谢谢') === midSentence + '，谢谢', 'do NOT strip mid-sentence with suffix text')
const tricky = '今天讨论了[附件]的概念'
check(stripDisplayAttachmentSuffix(tricky) === tricky, 'do NOT strip fake note-like mid text')
const trickyInline = '请解释 ## 附件: 是什么'
check(stripDisplayAttachmentSuffix(trickyInline) === trickyInline, 'do NOT strip fake inline-like mid text')

// prefix forms (piSession steer / agentWorker steer+followUp)
const prefixCtx = buildAttachmentContext(sessionDir, [
  { name: 'small.txt', relPath: 'uploads/small.txt', size: 30 },
  { name: 'big.bin', relPath: 'uploads/big.bin', size: 20000 },
])
check(stripDisplayAttachmentSuffix(prefixCtx + '\n\n' + typed) === typed, 'strip PREFIX buildAttachmentContext+\\n\\n+typed → typed')
check(stripDisplayAttachmentSuffix(prefixCtx + '\n\n' + typed) === typed && stripDisplayAttachmentSuffix(stripDisplayAttachmentSuffix(prefixCtx + '\n\n' + typed)) === typed, 'strip prefix idempotent')
check(stripDisplayAttachmentSuffix(prefixCtx + '\n\n' + typed + noteSuffix) === typed, 'strip prefix+suffix → typed')
check(stripDisplayAttachmentSuffix(prefixCtx + '\n\n' + typed + inlineSuffix) === typed, 'strip prefix+inline suffix → typed')
const prefixNoteOnly = noteSuffix
check(stripDisplayAttachmentSuffix(prefixNoteOnly + '\n\n' + typed) === typed, 'strip prefix note-only + typed → typed')
check(stripDisplayAttachmentSuffix(inlineSuffix + '\n\n' + typed) === typed, 'strip prefix inline-only + typed → typed')

// issue #20 — never promise a read for a file that is not there
// (an Office attachment is converted into an artifact card; the app keeps its own copy of the
//  original and the session-dir file above is gone — the point is that the note must not promise
//  a read of a path that is not there)
const goneDocx = buildAttachmentContext(sessionDir, [
  { name: 'report.docx', relPath: 'uploads/report.docx', size: 2027 },
])
check(!goneDocx.includes('可用 read 工具'), 'missing .docx note makes NO read promise')
check(goneDocx.includes('已由应用转换为产物卡'), 'missing .docx note explains the conversion')
check(!goneDocx.includes('## 附件: report.docx'), 'missing .docx is NOT inlined')
check(goneDocx.includes('uploads/report.docx'), 'missing .docx note still names the path factually')

const goneTxt = buildAttachmentContext(sessionDir, [{ name: 'x.txt', relPath: 'uploads/x.txt', size: 5 }])
check(!goneTxt.includes('可用 read 工具'), 'missing non-office file makes NO read promise')
check(goneTxt.includes('会话目录中不存在'), 'missing non-office file says it is absent')

writeFileSync(join(sessionDir, 'uploads', 'kept.docx'), Buffer.alloc(4096, 0xff))
const keptDocx = buildAttachmentContext(sessionDir, [
  { name: 'kept.docx', relPath: 'uploads/kept.docx', size: 4096 },
])
check(keptDocx.includes('可用 read 工具按相对路径读取'), 'a present binary file KEEPS the read hint')

const smallOnly = buildAttachmentContext(sessionDir, [{ name: 'small.txt', relPath: 'uploads/small.txt', size: 30 }])
check(smallOnly.includes('## 附件: small.txt') && !smallOnly.includes('可用 read 工具'), 'present small file still inlined, no note')

// the new notes must not leak into the rendered chat (strip, both positions)
const convertedNote = '\n\n[附件] report.docx — 已由应用转换为产物卡（会话目录中的 uploads/report.docx 已不在，无法用 read 读取）'
const missingNote = '\n\n[附件] x.txt — 会话目录中不存在 uploads/x.txt，无法用 read 读取'
// a file that exists but cannot be read must not be misreported as converted/absent
mkdirSync(join(sessionDir, 'uploads', 'dir.docx'))
const unreadable = buildAttachmentContext(sessionDir, [
  { name: 'dir.docx', relPath: 'uploads/dir.docx', size: 0 },
])
check(unreadable.includes('无法用 read 读取') && unreadable.includes('EISDIR'), 'unreadable existing path reports the read error')
check(!unreadable.includes('已由应用转换为产物卡'), 'unreadable path is not reported as converted')
check(!unreadable.includes('会话目录中不存在'), 'unreadable path is not reported as absent')
check(!unreadable.includes('可用 read 工具按相对路径读取'), 'unreadable path makes no read promise')
check(stripDisplayAttachmentSuffix(typed + unreadable) === typed, 'strip unreadable-note')
check(stripDisplayAttachmentSuffix(typed + convertedNote) === typed, 'strip converted-note suffix')
check(stripDisplayAttachmentSuffix(typed + missingNote) === typed, 'strip missing-note suffix')
check(stripDisplayAttachmentSuffix(convertedNote + '\n\n' + typed) === typed, 'strip converted-note prefix')
check(stripDisplayAttachmentSuffix(typed + smallOnly + convertedNote) === typed, 'strip inline + converted note')
check(stripDisplayAttachmentSuffix(typed + missingNote + missingNote) === typed, 'strip two missing-notes')
check(stripDisplayAttachmentSuffix('附件里说无法用 read 读取吗？') === '附件里说无法用 read 读取吗？', 'do NOT strip a user sentence about 附件')

// inline is whitelist-only: "≤16KB and no U+FFFD" is not proof of text
writeFileSync(join(sessionDir, 'uploads', 'blob.bin'), Buffer.alloc(64, 0x07))
const blob = buildAttachmentContext(sessionDir, [{ name: 'blob.bin', relPath: 'uploads/blob.bin', size: 64 }])
check(!blob.includes('## 附件: blob.bin'), 'a UTF-8-clean binary is NOT inlined')
check(blob.includes('可用 read 工具按相对路径读取'), 'a UTF-8-clean binary gets the path note instead')

writeFileSync(join(sessionDir, 'uploads', 'notes.weird'), 'plain ascii text', 'utf8')
check(
  !buildAttachmentContext(sessionDir, [{ name: 'notes.weird', relPath: 'uploads/notes.weird', size: 16 }]).includes('## 附件:'),
  'an unknown extension is NOT inlined',
)

writeFileSync(join(sessionDir, 'uploads', 'README'), 'no extension here', 'utf8')
check(
  !buildAttachmentContext(sessionDir, [{ name: 'README', relPath: 'uploads/README', size: 18 }]).includes('## 附件:'),
  'an extensionless file is NOT inlined',
)

writeFileSync(join(sessionDir, 'uploads', 'clean.docx'), 'x'.repeat(32), 'utf8')
check(
  !buildAttachmentContext(sessionDir, [{ name: 'clean.docx', relPath: 'uploads/clean.docx', size: 32 }]).includes('## 附件: clean.docx'),
  'a .docx is never inlined even when its bytes look like text',
)

for (const [name, body] of [
  ['note.md', '# hi'],
  ['data.json', '{"a":1}'],
  ['rows.csv', 'a,b'],
  ['page.HTML', '<p>hi</p>'],
  ['script.py', 'print(1)'],
]) {
  writeFileSync(join(sessionDir, 'uploads', name), body, 'utf8')
  check(
    buildAttachmentContext(sessionDir, [{ name, relPath: `uploads/${name}`, size: body.length }]).includes(`## 附件: ${name}`),
    `${name} is inlined (case-insensitive extension match)`,
  )
}

rmSync(sessionDir, { recursive: true, force: true })
console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
