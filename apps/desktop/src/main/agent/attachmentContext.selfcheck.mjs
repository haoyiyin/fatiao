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
import { buildAttachmentContext } from './attachmentContext.ts'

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

rmSync(sessionDir, { recursive: true, force: true })
console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
