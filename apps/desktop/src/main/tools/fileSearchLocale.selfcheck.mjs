#!/usr/bin/env node
/**
 * fileSearchLocale selfcheck — run (from the worktree root):
 *   node --import tsx apps/desktop/src/main/tools/fileSearchLocale.selfcheck.mjs
 *
 * Issue #153, host half. Wave 1 localized the file PACK (backend.js copy +
 * bilingual tools.json), but the text the MODEL reads at registration comes
 * from the HOST ToolDef: familyTools.ts keeps the host def and overlays only
 * `fn` with the pack handler, and piTools.ts registers `def.description` from
 * the host registry. So fileSearch.ts was still Chinese-only in three surfaces
 * the model sees: FILE_SEARCH_TOOLS[].description, the zod .describe() strings
 * (they become the JSON-schema property descriptions) and the runtime failure
 * observation. This locks all three bilingual and freezes the Chinese half
 * byte-for-byte so the fix cannot quietly rewrite the product copy.
 *
 * No electron: fileSearch.ts imports zod + ./types + ../pluginHost/
 * capabilityRegistry + the @ff-labs/fff-node TYPE only. The last one is
 * asserted below (type-only import) — the native module is never loaded here,
 * and the failure-observation leg goes through the exported seam instead of
 * mocking the native finder.
 */
import { pathToFileURL, fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { readFileSync } from 'node:fs'

const here = dirname(fileURLToPath(import.meta.url))
const sourcePath = join(here, 'fileSearch.ts')
const source = readFileSync(sourcePath, 'utf8')

let failed = 0
function check(cond, label) {
  if (cond) console.log(`PASS  ${label}`)
  else {
    failed++
    console.log(`FAIL  ${label}`)
  }
}

const CJK = /[\u4e00-\u9fff]/
const ASCII_WORD = /[A-Za-z]/
// A string is "bilingual" only when it has BOTH a CJK run and a Latin run. This
// is the guard that goes RED if a future edit reintroduces a CJK-only string.
const bilingual = (s) => typeof s === 'string' && CJK.test(s) && ASCII_WORD.test(s)

// ── the frozen Chinese halves, copied from HEAD before the change ──
// git show HEAD:apps/desktop/src/main/tools/fileSearch.ts — do not "fix" these;
// they are what shipped and what the product still says in Chinese.
const ZH = {
  'file.search':
    '在本地数据目录中按文件名/路径模糊搜索文件（sessions/agent/skills/workspace 等）。查文件在不在、路径是什么时用这个，比 find / 快。',
  'file.grep':
    '在本地数据目录中搜索文件内容（纯文本或正则）。想确认某段内容出现在哪个文件时用这个，比 bash grep 快。',
  searchQuery: '文件名/路径搜索词，支持模糊与空格分隔',
  searchPath: '仅返回相对路径以此开头的文件（如 src/main）',
  searchLimit: '返回条数，默认 20',
  grepQuery: '内容搜索词（纯文本或正则）',
  grepPath: '仅搜索相对路径以此开头的文件',
  grepRegex: 'query 按正则匹配，默认 false',
  grepContext: '匹配行前后上下文行数，默认 0',
  grepLimit: '返回匹配条数，默认 20',
  searchFailed: '搜索失败:',
}

// ── (0) the module is electron-free and really loadable headless ──
check(!/from 'electron'/.test(source), 'fileSearch.ts imports no electron (static)')
check(!/\bimport\(\s*['"]electron['"]\s*\)/.test(source), 'fileSearch.ts imports no electron (dynamic)')
check(
  /import type \{[^}]*\} from '@ff-labs\/fff-node'/.test(source),
  '@ff-labs/fff-node is imported as a TYPE only (native module never loaded)',
)
check(!/\r/.test(source), 'fileSearch.ts is LF-only (no CR)')

const mod = await import(pathToFileURL(sourcePath).href)
const { FILE_SEARCH_TOOLS, searchSchema, grepSchema, searchFailureMessage, pathMissingMessage } = mod

check(Array.isArray(FILE_SEARCH_TOOLS), 'FILE_SEARCH_TOOLS is exported as an array')
check(typeof searchFailureMessage === 'function', 'searchFailureMessage is exported (failure-observation seam)')
check(typeof pathMissingMessage === 'function', 'pathMissingMessage is exported (missing-path guard seam)')
check(
  Boolean(searchSchema && searchSchema.shape && grepSchema && grepSchema.shape),
  'searchSchema + grepSchema are exported and expose .shape (JSON-schema property descriptions)',
)

// ── (1) tool descriptions: bilingual in ONE string, Chinese half byte-identical ──
for (const name of ['file.search', 'file.grep']) {
  const def = FILE_SEARCH_TOOLS.find((t) => t.name === name)
  check(Boolean(def), `${name}: ToolDef is declared`)
  if (!def) continue
  check(bilingual(def.description), `${name}: description carries a CJK run AND an ASCII-English run`)
  check(def.description.startsWith(ZH[name]), `${name}: Chinese half is byte-identical to the pre-change literal`)
  const tail = def.description.slice(ZH[name].length)
  check(tail.startsWith(' / '), `${name}: Chinese half is followed by the " / " separator`)
  check(
    ASCII_WORD.test(tail.slice(3)),
    `${name}: an English half follows the separator (not just a stray Latin char)`,
  )
}

// ── (2) zod .describe() text on EVERY property: bilingual, zh prefix frozen ──
const schemaCases = [
  ['file.search', searchSchema, { query: ZH.searchQuery, path: ZH.searchPath, limit: ZH.searchLimit }],
  [
    'file.grep',
    grepSchema,
    {
      query: ZH.grepQuery,
      path: ZH.grepPath,
      regex: ZH.grepRegex,
      context: ZH.grepContext,
      limit: ZH.grepLimit,
    },
  ],
]

for (const [toolName, schema, expected] of schemaCases) {
  const entries = Object.entries(schema.shape)
  check(entries.length === Object.keys(expected).length, `${toolName}: schema exposes exactly the expected properties`)
  for (const [key, sub] of entries) {
    const label = `${toolName}.${key}`
    check(typeof sub.description === 'string', `${label}: .describe() text is a string`)
    check(bilingual(sub.description), `${label}: .describe() text carries a CJK run AND an ASCII-English run`)
    const zh = expected[key]
    check(Boolean(zh), `${label}: has a frozen Chinese expectation (no silently-added property)`)
    if (!zh) continue
    check(sub.description.startsWith(zh), `${label}: Chinese prefix is byte-identical to the pre-change literal`)
    check(
      sub.description.slice(zh.length).startsWith(' / '),
      `${label}: Chinese prefix is followed by the " / " separator`,
    )
  }
}

// ── (3) runtime failure observation: bilingual, via the exported seam ──
// Direct assertions on the seam (no native finder, no mocking). Both call sites
// route through it, so production cannot drift from what is pinned here.
{
  const err = new Error('index not ready')
  const fromError = searchFailureMessage(err)
  const fromString = searchFailureMessage('plain boom')
  check(bilingual(fromError), 'failure observation from an Error is bilingual')
  check(bilingual(fromString), 'failure observation from a plain string is bilingual')
  check(
    fromError.startsWith(`${ZH.searchFailed} Error: index not ready`),
    'failure observation keeps the Chinese prefix verbatim',
  )
  check(
    fromError === '搜索失败: Error: index not ready / Search failed: Error: index not ready',
    'failure observation is zh / en, same detail twice',
  )
  check(fromString === `搜索失败: plain boom / Search failed: plain boom`, 'plain-string failure observation has the same shape')
  // The 200-char slice shipped with the original message and must survive.
  const long = 'x'.repeat(500)
  const clipped = searchFailureMessage(long)
  check(clipped.includes('x'.repeat(200)) && !clipped.includes('x'.repeat(201)), 'failure observation keeps the 200-char error slice')
  check(
    (source.match(/searchFailureMessage\(r\.error\)/g) ?? []).length === 2,
    'both runtime failure sites call searchFailureMessage(r.error)',
  )
  check(
    (source.match(/搜索失败/g) ?? []).length === 1,
    'the Chinese failure literal exists in exactly one place (the seam)',
  )
}

// ── (3b) missing-path guard: a nonexistent `path` must be REFUSED, not an empty
// result set. The pack backend has always done this (`searchPathError`); the host
// executor did not, so on the fallback path a typo'd path answered
// {ok:true, items:[]} and the model reported "no such file anywhere". Issue #153's
// detection half, on the host side.
{
  const root = process.env.FATIAO_DATA_ROOT
  process.env.FATIAO_DATA_ROOT = here
  try {
    const missing = pathMissingMessage('definitely-not-here-153')
    check(bilingual(missing), 'missing-path message is bilingual')
    check(
      missing === `路径不存在: definitely-not-here-153 / Path not found: definitely-not-here-153`,
      'missing-path message keeps the pack wording, zh half byte-identical',
    )
    check(pathMissingMessage('fileSearch.ts') === '', 'an existing relative path is silent')
    check(pathMissingMessage(join(here, 'fileSearch.ts')) === '', 'an existing absolute path is silent')
    check(pathMissingMessage('') === '', 'an empty path is silent (filter is optional)')
    check(pathMissingMessage('   ') === '', 'a blank path is silent')
    // Both executors must guard before touching the finder.
    check(
      (source.match(/pathMissingMessage\(args\.path \?\? ''\)/g) ?? []).length === 2,
      'both file.search and file.grep guard the path before searching',
    )
  } finally {
    if (root === undefined) delete process.env.FATIAO_DATA_ROOT
    else process.env.FATIAO_DATA_ROOT = root
  }
}

// ── (4) global guard: nothing asserted above may be CJK-only ──
{
  const asserted = [
    ...FILE_SEARCH_TOOLS.map((t) => t.description),
    ...schemaCases.flatMap(([, schema]) => Object.values(schema.shape).map((s) => s.description)),
    searchFailureMessage('guard'),
  ]
  check(asserted.every(bilingual), 'every asserted model-visible string passes the CJK+ASCII guard')
  check(asserted.every((s) => !/^\s*$/.test(s)), 'no asserted string is empty')
}

console.log('')
console.log(
  failed === 0
    ? `SUMMARY: fileSearchLocale selfcheck PASSED (all asserts green)`
    : `SUMMARY: fileSearchLocale selfcheck FAILED (${failed} assert(s) red)`,
)
process.exit(failed === 0 ? 0 : 1)
