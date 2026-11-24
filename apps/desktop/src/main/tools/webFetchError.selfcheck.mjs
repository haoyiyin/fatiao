import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { classifyFetchBodyError } from '../../../resources/plugins/web/backend.js'

const hostPath = new URL('./webTools.ts', import.meta.url)
const packPath = new URL('../../../resources/plugins/web/webCore.mjs', import.meta.url)
const host = await readFile(hostPath, 'utf8')
const pack = await readFile(packPath, 'utf8')
const packAdapter = await readFile(new URL('../../../resources/plugins/web/backend.js', import.meta.url), 'utf8')

assert.match(host, /if \(!document\?\.documentElement \|\| !document\.body\) return \{ markdown: '', title: '' \}/)
assert.match(host, /if \(!doc2\?\.body && !doc2\?\.documentElement\) return \{ markdown: '', title \}/)
assert.match(pack, /if \(!doc2\?\.body && !doc2\?\.documentElement\) return \{ markdown: '', title \}/)
assert.match(host, /if \(looksBlocked\(rawHtml, result\.status\)\)/)
assert.match(pack, /if \(looksBlocked\(rawHtml, result\.status\)\)/)
assert.match(packAdapter, /from '\.\/webCore\.mjs'/)

assert.deepEqual(classifyFetchBodyError(200, 'OK', '# readable'), null)
assert.equal(classifyFetchBodyError(200, 'OK', ' \u00a0\u200b')?.fatiaoCode, 'E_FETCH_EMPTY')
assert.equal(classifyFetchBodyError(403, 'Forbidden', '')?.message, 'HTTP 403 Forbidden')
for (const status of [404, 500]) {
  const error = classifyFetchBodyError(status, status === 404 ? 'Not Found' : 'Internal Server Error', '')
  assert.equal(error?.message, `HTTP ${status} ${status === 404 ? 'Not Found' : 'Internal Server Error'}`)
  assert.equal(error?.fatiaoCode, 'E_FETCH_NETWORK')
}
assert.match(host, /classifyFetchBodyError\(result\.status, result\.statusText, '', true\)/)
assert.match(pack, /classifyFetchBodyError\(result\.status, result\.statusText, ''\)/)
assert.match(host, /if \(result\.status >= 400\)/)
assert.match(pack, /if \(result\.status >= 400\)/)
console.log('webFetchError.selfcheck: 17 assertions passed')
