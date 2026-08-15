#!/usr/bin/env node
/** Generate KB upload test fixtures covering many formats and sizes. */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const outDir = process.argv[2] || '/tmp/kb-fixtures'
mkdirSync(outDir, { recursive: true })

const ZH = '这是知识库上传测试文本，用于验证各种格式的解析和检索能力。'
function textOf(chars) {
  let s = ''
  while (s.length < chars) s += ZH + '\n'
  return s.slice(0, chars)
}

// --- text-ish formats (content ~100KB each) ---
writeFileSync(join(outDir, 'plain.txt'), textOf(100_000), 'utf-8')
writeFileSync(join(outDir, 'note.md'), '# 标题\n\n' + textOf(100_000), 'utf-8')
writeFileSync(join(outDir, 'data.csv'), 'a,b,c\n' + Array.from({ length: 5000 }, (_, i) => `${i},值${i},${ZH}`).join('\n'), 'utf-8')
writeFileSync(join(outDir, 'doc.json'), JSON.stringify({ title: '测试', items: Array.from({ length: 5000 }, (_, i) => ({ id: i, text: ZH + i })) }), 'utf-8')
writeFileSync(join(outDir, 'doc.yaml'), 'title: 测试\nitems:\n' + Array.from({ length: 5000 }, (_, i) => `  - id: ${i}\n    text: ${ZH}${i}`).join('\n'), 'utf-8')
writeFileSync(join(outDir, 'page.html'), '<html><body>' + Array.from({ length: 5000 }, (_, i) => `<p>${ZH}${i}</p>`).join('') + '</body></html>', 'utf-8')
writeFileSync(join(outDir, 'nb.ipynb'), JSON.stringify({ cells: Array.from({ length: 2000 }, (_, i) => ({ cell_type: 'markdown', source: `${ZH} ${i}` })), nbformat: 4, nbformat_minor: 5 }), 'utf-8')

// --- size sweep for .txt (the format that hits the 5MB cap) ---
for (const mb of [0.05, 0.5, 1, 3, 4.9, 6]) {
  const bytes = Math.floor(mb * 1024 * 1024)
  const n = Math.floor(bytes / Buffer.byteLength(ZH))
  writeFileSync(join(outDir, `size_${mb}mb.txt`), ZH.repeat(n), 'utf-8')
}

// --- oversize non-txt (6MB should be rejected by 5MB cap) ---
writeFileSync(join(outDir, 'oversize.md'), textOf(6 * 1024 * 1024), 'utf-8')

// --- empty file (should be rejected with E_KB_PARSE_FAILED) ---
writeFileSync(join(outDir, 'empty.txt'), '', 'utf-8')

// --- unsupported extension ---
writeFileSync(join(outDir, 'bad.xyz'), 'not supported', 'utf-8')

console.log('fixtures written to', outDir)
