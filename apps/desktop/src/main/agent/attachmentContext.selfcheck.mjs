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

rmSync(sessionDir, { recursive: true, force: true })
console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
