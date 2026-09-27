import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { closePackWindows, isPackWindowUrl } from './packWindows.ts'

const dir = '/tmp/Fatiao/plugins/demo'
const url = pathToFileURL(join(dir, 'ui', 'index.html')).href
assert.equal(isPackWindowUrl(url, dir), true)
const caseUrl = pathToFileURL('/tmp/fatiao/PLUGINS/DEMO/ui/index.html').href
assert.equal(isPackWindowUrl(caseUrl, dir), process.platform === 'win32' || process.platform === 'darwin')
assert.equal(isPackWindowUrl('https://example.com/index.html', dir), false)
assert.equal(isPackWindowUrl(pathToFileURL('/tmp/Fatiao/plugins/other/index.html').href, dir), false)
assert.equal(isPackWindowUrl(pathToFileURL('/tmp/Fatiao/plugins/demo-old/index.html').href, dir), false)
assert.equal(isPackWindowUrl(pathToFileURL(join(dir, '..', 'other', 'index.html')).href, dir), false)
const windows = [
  { webContents: { getURL: () => url }, destroyed: false, destroy() { this.destroyed = true }, isDestroyed() { return this.destroyed } },
  { webContents: { getURL: () => 'https://example.com' }, destroyed: false, destroy() { this.destroyed = true }, isDestroyed() { return this.destroyed } },
]
assert.equal(closePackWindows(() => windows, dir), 1)
assert.equal(windows[0].destroyed, true)
assert.equal(windows[1].destroyed, false)
console.log('packWindows selfcheck: 8 assertions passed')
