/**
 * Why: MarkdownEditor feeds markdownToHtml() straight into contenteditable
 * `innerHTML` and links from the applyLink dialog into live DOM. Escaping only
 * `& < >` and accepting arbitrary URL schemes lets `"` break out of attributes
 * and lets `javascript:` / `data:` / `file:` execute in the renderer.
 *
 * Run: node --import tsx apps/desktop/src/renderer/src/output/editors/mdModelXss.selfcheck.mjs
 *
 * Negative control: the "old esc/scheme check would miss this" assertions at
 * the end fail if escAttr or the allowlists regress to the naive versions.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  escAttr,
  isSafeLinkUrl,
  isSafeImageSrc,
  markdownToHtml,
} from './mdModel.ts'

const here = dirname(fileURLToPath(import.meta.url))
let count = 0
function ok(cond, label) {
  assert.ok(cond, label)
  count++
  console.log('PASS', label)
}
function eq(actual, expected, label) {
  assert.equal(actual, expected, label)
  count++
  console.log('PASS', label)
}

// 1. Attribute escaping covers quotes as well as & < >.
{
  eq(escAttr(`a&b<c>d"e'f`), 'a&amp;b&lt;c&gt;d&quot;e&#39;f', 'escAttr escapes & < > " and \'')
  const img = markdownToHtml('![a" onerror="alert(1)](https://x/i.png)')
  ok(img.includes('<img src="https://x/i.png" alt="a&quot; onerror=&quot;alert(1)"'), 'img alt quotes are escaped')
  ok(!img.includes('alt="a" onerror="'), 'img alt cannot break out of its attribute')
  const link = markdownToHtml('[t](https://x/a" onmouseover="alert(1))')
  ok(link.includes('href="https://x/a&quot; onmouseover=&quot;alert(1)"'), 'href quotes are escaped')
  ok(!link.includes('" onmouseover="'), 'href cannot break out of its attribute')
  const modelSrc = readFileSync(join(here, 'mdModel.ts'), 'utf8')
  ok(modelSrc.includes('data-lang="${escAttr(codeLang)}"'), 'code fence data-lang uses attribute escaping')
}

// 2. Link scheme allowlist: http(s), mailto and scheme-less relative/anchor only.
{
  for (const safe of [
    'https://example.com/a?b=1&c=2',
    'http://example.com',
    'mailto:user@example.com',
    '#section',
    '/local/path',
    './relative',
    '../parent',
    '?q=1',
  ]) {
    ok(isSafeLinkUrl(safe), `link allowlist accepts ${JSON.stringify(safe)}`)
  }
  for (const bad of [
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    '  javascript:alert(1)',
    'java\tscript:alert(1)',
    'java\nscript:alert(1)',
    'vbscript:msgbox(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'blob:https://x/1',
  ]) {
    ok(!isSafeLinkUrl(bad), `link allowlist rejects ${JSON.stringify(bad)}`)
  }
  for (const bad of [
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'java\tscript:alert(1)',
    'vbscript:msgbox(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
  ]) {
    const html = markdownToHtml(`[click](${bad})`)
    ok(html.includes('click'), `rejected link keeps its text for ${JSON.stringify(bad)}`)
    ok(!/href="\s*(?:javascript|vbscript|data|file):/i.test(html), `rejected link emits no dangerous href for ${JSON.stringify(bad)}`)
    ok(!/<a\b/i.test(html), `rejected link renders as safe plain text for ${JSON.stringify(bad)}`)
  }
  ok(markdownToHtml('[x](#top)').includes('<a href="#top">x</a>'), 'anchor link still renders as an anchor')
  ok(markdownToHtml('[x](mailto:a@b.c)').includes('<a href="mailto:a@b.c">x</a>'), 'mailto link still renders as an anchor')
}

// 3. Image src allowlist: http(s) and non-SVG data:image/ only.
{
  for (const safe of [
    'https://example.com/i.png',
    'http://example.com/i.png',
    'data:image/png;base64,AAAA',
    'data:image/jpeg;base64,BBBB',
    'data:image/webp;base64,CCCC',
  ]) {
    ok(isSafeImageSrc(safe), `image allowlist accepts ${JSON.stringify(safe)}`)
  }
  for (const bad of [
    'javascript:alert(1)',
    'data:image/svg+xml;base64,AAAA',
    'DATA:IMAGE/SVG+XML,<svg onload=alert(1)>',
    'data:image/svg+xml,<svg/>',
    'data:text/html,<script>alert(1)</script>',
    'data:application/pdf;base64,AAAA',
    'file:///etc/passwd',
    'vbscript:msgbox(1)',
    '/relative/i.png',
  ]) {
    ok(!isSafeImageSrc(bad), `image allowlist rejects ${JSON.stringify(bad)}`)
  }
  const png = markdownToHtml('![alt](data:image/png;base64,AAAA)')
  ok(png.includes('<img src="data:image/png;base64,AAAA" alt="alt"'), 'safe data:image/png still renders an img')
  for (const bad of [
    'javascript:alert(1)',
    'data:image/svg+xml;base64,AAAA',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
  ]) {
    const html = markdownToHtml(`![alt](${bad})`)
    ok(!/<img\b/i.test(html), `rejected image src emits no img for ${JSON.stringify(bad)}`)
    ok(html.includes('alt'), `rejected image keeps its alt text for ${JSON.stringify(bad)}`)
  }
}

// 4. MarkdownEditor wires the same allowlists into applyLink and paste/file images.
{
  const src = readFileSync(join(here, 'MarkdownEditor.tsx'), 'utf8')
  ok(src.includes("isSafeLinkUrl") && src.includes("isSafeImageSrc") && src.includes("escAttr"), 'MarkdownEditor imports the shared escapers/allowlists')
  const applyAt = src.indexOf('const applyLink = useCallback')
  ok(applyAt > 0, 'applyLink exists')
  const applyBody = src.slice(applyAt, applyAt + 800)
  ok(applyBody.includes('isSafeLinkUrl(url)'), 'applyLink validates the URL scheme before createLink/insertHTML')
  ok(/if \(url !== '' && !isSafeLinkUrl\(url\)\)/.test(applyBody), 'applyLink refuses unsafe URLs')
  ok((src.match(/if \(!isSafeImageSrc\(dataUrl\)\) return/g) || []).length >= 2, 'both file-picker and paste image paths validate the data URL')
  ok(!/alt="\$\{file\.name\.replace/.test(src), 'image alt uses shared attribute escaping, not a partial quote replace')
}

// 5. Negative controls: the old esc() and a naive scheme regex miss these.
{
  const oldEsc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  ok(oldEsc('a" onerror="x') !== escAttr('a" onerror="x'), 'old esc left raw quotes where escAttr now escapes them')
  const naiveSchemeOk = (u) => !/^(?:javascript|data|file|vbscript):/i.test(u.trim())
  ok(naiveSchemeOk('java\tscript:alert(1)'), 'naive scheme check is fooled by embedded control characters')
  ok(!isSafeLinkUrl('java\tscript:alert(1)'), 'real link allowlist rejects control-character scheme obfuscation')
}

console.log(`mdModelXss.selfcheck: ${count} assertions passed`)
