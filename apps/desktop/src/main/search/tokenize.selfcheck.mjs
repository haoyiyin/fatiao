#!/usr/bin/env node
/**
 * search/tokenize selfcheck — run:
 *   node --import tsx apps/desktop/src/main/search/tokenize.selfcheck.mjs
 *
 * WHY: the whole CJK-substring contract lives in this pure module. Every other
 * search gate trusts these functions; this pins them directly, including the
 * single-character CJK path (no bigram possible) and the LIKE/FTS expression
 * escaping that keeps the query path free of SQL/FTS syntax injection.
 */
import {
  parseQuery,
  searchTokens,
  buildMatchExpr,
  textMatchesQuery,
  makeSnippet,
  normalizeForSearch,
  isCjkChar,
} from './tokenize.ts'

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

// ── normalize / classify ──
check('normalizeForSearch lowercases', normalizeForSearch('Hello WORLD') === 'hello world')
check('isCjkChar true for CJK', isCjkChar('周') === true)
check('isCjkChar false for ascii', isCjkChar('a') === false)

// ── searchTokens: CJK bigrams + latin words ──
check('searchTokens CJK bigram', JSON.stringify(searchTokens('周报')) === JSON.stringify(['周报']))
check('searchTokens mixed', JSON.stringify(searchTokens('AI 模型')) === JSON.stringify(['ai', '模型']))
check('searchTokens single CJK char kept', JSON.stringify(searchTokens('周')) === JSON.stringify(['周']))

// ── parseQuery ──
{
  const q = parseQuery('季度 summary')
  check('parseQuery cjk run', JSON.stringify(q.cjk) === JSON.stringify(['季度']))
  check('parseQuery word', JSON.stringify(q.words) === JSON.stringify(['summary']))
  check('parseQuery tokens include both', q.tokens.includes('季度') && q.tokens.includes('summary'))
  check('parseQuery not empty', q.empty === false)
}
{
  const q = parseQuery('周')
  check('parseQuery single CJK -> singleCjk', JSON.stringify(q.singleCjk) === JSON.stringify(['周']))
  check('parseQuery single CJK -> no tokens', q.tokens.length === 0)
  check('parseQuery single CJK not empty', q.empty === false)
}
check('parseQuery whitespace-only is empty', parseQuery('   ').empty === true)
check('parseQuery punctuation-only is empty', parseQuery('!!! ,,, ...').empty === true)
{
  const q = parseQuery('模型 大语言')
  check(
    'parseQuery two CJK runs -> bigrams of both',
    q.tokens.includes('模型') && q.tokens.includes('大语') && q.tokens.includes('语言'),
    JSON.stringify(q.tokens),
  )
  check('parseQuery cjk runs preserved', JSON.stringify(q.cjk) === JSON.stringify(['模型', '大语言']), JSON.stringify(q.cjk))
}

// ── buildMatchExpr: quoting kills FTS syntax injection ──
check('buildMatchExpr quotes + ANDs', buildMatchExpr(['a', 'b']) === '"a" AND "b"')
check('buildMatchExpr escapes embedded quote', buildMatchExpr(['a"b']) === '"a""b"')
check('buildMatchExpr empty for none', buildMatchExpr([]) === '')

// ── textMatchesQuery: CJK substring, not token equality ──
check('textMatchesQuery CJK substring inside longer text', textMatchesQuery('我们今天完成了季度报告的整理', parseQuery('季度')))
check('textMatchesQuery CJK substring not at boundary', textMatchesQuery('abc季度xyz', parseQuery('季度')))
check('textMatchesQuery rejects absent CJK', textMatchesQuery('月度总结', parseQuery('季度')) === false)
check('textMatchesQuery single CJK char', textMatchesQuery('关于周报', parseQuery('周')))
check('textMatchesQuery rejects absent single char', textMatchesQuery('月报', parseQuery('周')) === false)
check('textMatchesQuery empty query false', textMatchesQuery('anything', parseQuery('  ')) === false)

// ── makeSnippet ──
{
  const long = 'x'.repeat(200) + '季度' + 'y'.repeat(200)
  const s = makeSnippet(long, parseQuery('季度'))
  check('makeSnippet windows around the hit and keeps it', s.includes('季度') && s.length < long.length)
  check('makeSnippet marks context with ellipsis', s.startsWith('…') && s.endsWith('…'))
}
{
  const s = makeSnippet('短文本', parseQuery('季度'))
  check('makeSnippet fallback for non-matching text returns text', s === '短文本')
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
