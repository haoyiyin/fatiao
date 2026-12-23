#!/usr/bin/env node
/**
 * fileSearch selfcheck — run:
 *   node --import tsx apps/desktop/src/main/tools/fileSearch.selfcheck.mjs
 *
 * Locks:
 *  - cold-start warmup gate (first file.search / file.grep finds on-disk fixture);
 *  - host bilingual failure/missing-path messages (migrated from the pack's
 *    fileSearchError / fileSearchMissingPath assertions);
 *  - per-bot file path scoping (bots/<id>, memory, sessions main/main_<bot>/
 *    indexed session owners, traversal refusal, explicit out-of-scope path).
 */
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { installTsHooks } from '../../../scripts/selfcheckHarness.mjs'

installTsHooks()

const here = dirname(fileURLToPath(import.meta.url))
const root = mkdtempSync(join(tmpdir(), 'fatiao-filesearch-'))
mkdirSync(join(root, 'sessions', '20260924', 'fresh'), { recursive: true })
writeFileSync(
  join(root, 'sessions', '20260924', 'fresh', 'cold-start-needle.md'),
  '# cold start\n\nunique-needle-token\n',
)
// bot-scoped fixtures
mkdirSync(join(root, 'bots', 'bot-a'), { recursive: true })
writeFileSync(join(root, 'bots', 'bot-a', 'a.md'), 'unique-needle-token bot-a\n')
mkdirSync(join(root, 'bots', 'bot-b'), { recursive: true })
writeFileSync(join(root, 'bots', 'bot-b', 'b.md'), 'unique-needle-token bot-b\n')
process.env.FATIAO_DATA_ROOT = root

let failed = 0
let passed = 0
function check(cond, label) {
  if (cond) {
    passed++
    console.log(`PASS  ${label}`)
  } else {
    failed++
    console.log(`FAIL  ${label}`)
  }
}

try {
  const mod = await import(pathToFileURL(join(here, 'fileSearch.ts')).href)
  const {
    FILE_SEARCH_TOOLS,
    FILE_SEARCH_TOOL_NAMES,
    searchFailureMessage,
    pathMissingMessage,
    isPathAllowedForBot,
    resolveBotScopeError,
    BOT_SCOPE_ERROR,
  } = mod
  const search = FILE_SEARCH_TOOLS.find((t) => t.name === 'file.search')
  const grep = FILE_SEARCH_TOOLS.find((t) => t.name === 'file.grep')
  check(Boolean(search && grep), 'file.search + file.grep are declared')
  check(
    FILE_SEARCH_TOOL_NAMES.join(',') === 'file.search,file.grep',
    'FILE_SEARCH_TOOL_NAMES derived from FILE_SEARCH_TOOLS',
  )

  // ── cold-start warmup gate ──
  const s = await search.fn({ query: 'cold-start-needle' })
  check(s.ok === true, 'file.search first call ok')
  check(
    typeof s.value?.total === 'number' && s.value.total > 0,
    `file.search first call finds the on-disk fixture (total=${s.value?.total})`,
  )
  const g = await grep.fn({ query: 'unique-needle-token' })
  check(g.ok === true, 'file.grep first call ok')
  check(
    typeof g.value?.total === 'number' && g.value.total > 0,
    `file.grep first call finds the on-disk content (total=${g.value?.total})`,
  )

  // ── bilingual runtime messages (host copy) ──
  const failMsg = searchFailureMessage(new Error('boom'))
  check(failMsg === '搜索失败: Error: boom / Search failed: Error: boom', 'searchFailureMessage zh / en shape')
  const longMsg = searchFailureMessage('x'.repeat(500))
  check(longMsg.includes('x'.repeat(200)) && !longMsg.includes('x'.repeat(201)), 'searchFailureMessage caps detail to 200 chars')
  check(pathMissingMessage('does-not-exist') === '路径不存在: does-not-exist / Path not found: does-not-exist', 'pathMissingMessage bilingual missing path')
  check(pathMissingMessage('') === '' && pathMissingMessage('   ') === '', 'empty path is silent (optional filter)')
  check(pathMissingMessage(join(root, 'bots')) === '', 'existing absolute path is silent')
  check(pathMissingMessage('bots') === '', 'existing relative path is silent')

  const missingSearch = await search.fn({ query: 'whatever', path: 'no-such-dir' })
  check(missingSearch.ok === false && /路径不存在|Path not found/.test(missingSearch.message), 'file.search refuses a missing path')
  const missingGrep = await grep.fn({ query: 'whatever', path: 'no-such-dir' })
  check(missingGrep.ok === false && /路径不存在|Path not found/.test(missingGrep.message), 'file.grep refuses a missing path')

  // ── per-bot scoping pure rules ──
  check(isPathAllowedForBot('workspace/a.md', 'default') === true, 'unscoped workspace path allowed')
  check(isPathAllowedForBot('bots/bot-a/a.md', 'bot-a') === true, 'own bots/<id> allowed')
  check(isPathAllowedForBot('bots/bot-a/a.md', 'default') === false, 'default cannot read custom bot dir')
  check(isPathAllowedForBot('bots/default/x', 'bot-a') === false, 'custom bot cannot read default bot dir')
  check(isPathAllowedForBot('bots/bot-b/b.md', 'bot-a') === false, 'bot A cannot read bot B dir')
  check(isPathAllowedForBot('bots/bot-b/b.md', 'default') === false, 'default cannot read any other bot dir')
  check(isPathAllowedForBot('agent/plugins/memory/data/m.json', 'default') === true, 'default can read legacy memory dir')
  check(isPathAllowedForBot('agent/plugins/memory/data/m.json', 'bot-a') === false, 'custom bot excluded from default memory dir')
  check(isPathAllowedForBot('sessions/main/x', 'default') === true, 'sessions/main allowed for default')
  check(isPathAllowedForBot('sessions/main/x', 'bot-a') === false, 'sessions/main denied for custom bot')
  check(isPathAllowedForBot('sessions/main_bot-a/x', 'bot-a') === true, 'sessions/main_<bot> allowed for that bot')
  check(isPathAllowedForBot('sessions/main_bot-a/x', 'bot-b') === false, 'sessions/main_<other> denied')
  check(isPathAllowedForBot('sessions/main_bot-a/x', 'default') === false, 'default denied custom main session')
  const lookup = (dir) => (dir === 'owner-a' ? 'bot-a' : dir === 'owner-b' ? 'bot-b' : null)
  check(isPathAllowedForBot('sessions/owner-a/file.md', 'bot-a', lookup) === true, 'indexed session owner A allows A')
  check(isPathAllowedForBot('sessions/owner-b/file.md', 'bot-a', lookup) === false, 'indexed session owner B excludes A')
  check(isPathAllowedForBot('sessions/legacy-dir/file.md', 'bot-a', lookup) === true, 'unknown legacy session dir not excluded')
  check(isPathAllowedForBot('../escape', 'default') === false, 'traversal rejected by isPathAllowedForBot')
  check(isPathAllowedForBot('sessions/2026/x/../../bots/bot-b/x', 'bot-a', lookup) === false, 'embedded traversal rejected')

  check(
    resolveBotScopeError('bots/bot-b/b.md', 'bot-a', root) === BOT_SCOPE_ERROR,
    'explicit out-of-scope path returns bilingual scope error',
  )
  check(resolveBotScopeError('../escape', 'default', root) === BOT_SCOPE_ERROR, 'explicit ../ path refused')
  check(resolveBotScopeError('workspace/a.md', 'bot-a', root) === '', 'in-scope explicit path passes scope guard')
  check(resolveBotScopeError('', 'bot-a', root) === '', 'blank explicit path passes scope guard')
  check(
    resolveBotScopeError(join(root, 'bots', 'bot-b', 'b.md'), 'bot-a', root) === BOT_SCOPE_ERROR,
    'absolute path into other bot dir refused',
  )

  const scopedSearch = await search.fn({ query: 'needle', path: 'bots/bot-b' })
  check(
    scopedSearch.ok === false && scopedSearch.message === BOT_SCOPE_ERROR,
    'file.search explicit path outside active default bot scope fails closed',
  )
  const scopedGrep = await grep.fn({ query: 'needle', path: '../outside' })
  check(
    scopedGrep.ok === false && scopedGrep.message === BOT_SCOPE_ERROR,
    'file.grep traversal path fails closed',
  )
} catch (e) {
  failed++
  console.log(`FAIL  selfcheck threw: ${e?.stack || e}`)
} finally {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    /* watcher may still hold the dir; temp hygiene only */
  }
}

if (failed > 0) {
  console.error(`fileSearch.selfcheck: ${failed} FAILURE(S)`)
  process.exit(1)
}
console.log(`fileSearch.selfcheck: OK (${passed} passed)`)
process.exit(0)
