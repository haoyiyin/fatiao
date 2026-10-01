#!/usr/bin/env node
/**
 * fetchReceipt selfcheck — issue #7 F15 (the host-side `web.fetch` half).
 *
 *   node apps/desktop/src/main/tools/fetchReceipt.selfcheck.mjs
 *
 * Pins the two rules the report asked for: a successful fetch echoes the params
 * that took effect, and a fetched-but-empty body is a hard failure carrying the
 * "do not invent data" instruction. Also source-guards webTools.ts so the receipt
 * and the empty-body guard cannot silently disappear from either return path.
 *
 * Imports the real fetchReceipt.ts through the node typeless-ESM resolve hook
 * (same mechanism as pluginAskIpc.selfcheck.mjs).
 */
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/^\.\.?\//.test(specifier) && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const here = dirname(fileURLToPath(import.meta.url))
const { buildFetchReceipt, contentIsEmpty, EMPTY_CONTENT_MESSAGE } = await import(
  pathToFileURL(join(here, 'fetchReceipt.ts')).href
)

let failed = 0
function ok(label, cond, detail = '') {
  if (cond) console.log(`PASS  ${label}`)
  else {
    failed++
    console.log(`FAIL  ${label}${detail ? ' — ' + detail : ''}`)
  }
}

ok('empty string is empty', contentIsEmpty(''))
ok('whitespace only is empty', contentIsEmpty('   \n\t '))
ok('NBSP / zero-width only is empty', contentIsEmpty('\u00a0\u200b\u00a0'))
ok('null/undefined are empty', contentIsEmpty(null) && contentIsEmpty(undefined))
ok('real text is not empty', !contentIsEmpty('# 公司 2026 战略'))
ok('text with padding is not empty', !contentIsEmpty('\n\n  hi \n'))

const receipt = buildFetchReceipt('https://example.com/a', 8000, 2 * 1024 * 1024, 10, 'http')
ok('receipt carries the url', receipt.url === 'https://example.com/a')
ok('receipt carries the effective timeout', receipt.timeoutMs === 8000)
ok('receipt carries the byte ceiling', receipt.maxBytes === 2 * 1024 * 1024)
ok('receipt carries the redirect budget', receipt.redirects === 10)
ok('receipt names the path that served it', receipt.via === 'http')
ok(
  'receipt is JSON-serialisable (it rides inside the tool result)',
  JSON.parse(JSON.stringify(receipt)).url === receipt.url,
)
ok(
  'the empty-body message tells the model not to invent data',
  /不要凭记忆补数字/.test(EMPTY_CONTENT_MESSAGE),
)
ok(
  'the empty-body message offers a way forward',
  /web\.search|换 URL/.test(EMPTY_CONTENT_MESSAGE),
)

// ── source guards: both return paths must carry the receipt + the empty guard ──
const src = readFileSync(join(here, 'webTools.ts'), 'utf8')
const fetchBlock = src.split('export const WEB_FETCH_TOOL')[1] ?? ''
ok('webTools defines the empty-body helper', /function emptyBody\(url: string\)/.test(src))
ok('the helper uses the new E_FETCH_EMPTY code', /FatiaoErrorCode\.FETCH_EMPTY/.test(src))
ok(
  'the plain-HTTP path refuses an empty body',
  /if \(contentIsEmpty\(markdown\)\) return emptyBody\(result\.finalUrl\)/.test(fetchBlock),
)
ok(
  'the browser-fallback path refuses an empty body',
  /if \(contentIsEmpty\(markdown\)\) return emptyBody\(b\.finalUrl\)/.test(fetchBlock),
)
ok(
  'the plain-HTTP success path echoes the receipt',
  /buildFetchReceipt\(result\.finalUrl, a\.timeoutMs, DEFAULT_MAX_BYTES, MAX_REDIRECTS, 'http'\)/.test(fetchBlock),
)
ok(
  'the browser success path echoes the receipt',
  /buildFetchReceipt\(b\.finalUrl, a\.timeoutMs, DEFAULT_MAX_BYTES, MAX_REDIRECTS, 'browser'\)/.test(fetchBlock),
)
ok(
  'the fetch schema still keeps maxBytes out of the model\u2019s hands',
  !/maxBytes: z\./.test(fetchBlock),
)

console.log(`fetchReceipt selfcheck: ${failed ? 'FAILED (' + failed + ')' : 'ok'}`)
process.exit(failed ? 1 : 0)
