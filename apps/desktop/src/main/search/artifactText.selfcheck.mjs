#!/usr/bin/env node
/**
 * search/artifactText selfcheck — run:
 *   node --import tsx apps/desktop/src/main/search/artifactText.selfcheck.mjs
 *
 * WHY: `artifactSearchText` is the ONLY thing that turns an artifact document
 * into searchable text. It must reach nested content of every shape while never
 * indexing storage detail (paths / data URLs), and it must cap pathological
 * docs. A generic walk (no per-format switch) is the point; this pins that it
 * keeps working for a shape nobody thought about.
 */
import { artifactSearchText, ARTIFACT_TEXT_MAX_CHARS } from './artifactText.ts'

let passed = 0
let failed = 0
function check(label, cond, detail) {
  if (cond) {
    passed++
    console.log(`PASS: ${label}`)
  } else {
    failed++
    console.error(`FAIL: ${label}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

const doc = {
  title: '季度总结',
  content: {
    markdown: '# 标题\n正文内容',
    path: '/secret/abs/path.md',
    sourcePath: 'relative/x',
    previewRef: 'abc',
    thumbDataUrl: 'data:image/png;base64,AAAA',
    rows: [['名称', '数值'], ['营收', 123]],
    nested: { deep: { text: '深层文字' } },
    empty: '',
    nil: null,
  },
}

const text = artifactSearchText(doc)
check('includes title', text.includes('季度总结'))
check('includes markdown', text.includes('正文内容'))
check('includes nested deep string', text.includes('深层文字'))
check('includes numeric cell as string', text.includes('123'))
check('excludes path key', !text.includes('/secret/abs/path.md'))
check('excludes sourcePath key', !text.includes('relative/x'))
check('excludes previewRef key', !text.includes('abc'))
check('excludes data: url value', !text.includes('AAAA'))

check('empty doc yields empty string', artifactSearchText({}) === '')
check('null content is safe', artifactSearchText({ title: 'T', content: null }) === 'T')
check(
  'cap enforced',
  artifactSearchText({ title: 'x', content: { markdown: 'y'.repeat(ARTIFACT_TEXT_MAX_CHARS + 500) } }).length ===
    ARTIFACT_TEXT_MAX_CHARS,
)

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
