#!/usr/bin/env node
/**
 * sendableText selfcheck — run (repo root):
 *   node apps/desktop/src/renderer/src/chat/sendableText.selfcheck.mjs
 *
 * Plain node, no test framework, no React. Imports the REAL
 * sendableText.ts directly (node 22 strips types natively).
 * Invisible code points are built with String.fromCharCode — this file
 * contains no literal invisible characters.
 */
import { readFileSync } from 'node:fs'
import { join as joinPath } from 'node:path'

const { stripInvisibles, isSendableText } = await import('./sendableText.ts')

let pass = 0
let fail = 0
function ok(cond, name) {
  if (cond) { pass++; console.log(`ok - ${name}`) }
  else { fail++; console.log(`FAIL - ${name}`) }
}

const ZWSP = String.fromCharCode(0x200b)
const ZWNJ = String.fromCharCode(0x200c)
const ZWJ = String.fromCharCode(0x200d)
const WJ = String.fromCharCode(0x2060)
const BOM = String.fromCharCode(0xfeff)
// ZWJ-joined family emoji, built from code points (joiners must not kill it).
const FAMILY = String.fromCodePoint(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467)

// --- isSendableText: empty / whitespace stays unsendable ---
ok(isSendableText('') === false, 'w3c-empty-string-unsendable')
ok(isSendableText(' ') === false, 'w3c-ascii-space-unsendable')
ok(isSendableText('\t\n') === false, 'w3c-tab-newline-unsendable')

// --- isSendableText: each invisible alone is unsendable (THE fix) ---
ok(isSendableText(ZWSP) === false, 'w3c-zwsp-single-unsendable')
ok(isSendableText(ZWNJ) === false, 'w3c-zwnj-single-unsendable')
ok(isSendableText(ZWJ) === false, 'w3c-zwj-single-unsendable')
ok(isSendableText(WJ) === false, 'w3c-wj-single-unsendable')
ok(isSendableText(BOM) === false, 'w3c-bom-single-unsendable')

// --- isSendableText: invisible runs and mixes ---
ok(isSendableText(ZWSP + ZWNJ + ZWJ + WJ + BOM) === false, 'w3c-mixed-invisible-run-unsendable')
ok(isSendableText(ZWSP + ' ') === false, 'w3c-zwsp-plus-space-unsendable')
ok(isSendableText(' ' + ZWSP + '\t') === false, 'w3c-space-zwsp-tab-unsendable')

// --- isSendableText: real content stays sendable ---
ok(isSendableText('hello') === true, 'w3c-ascii-word-sendable')
ok(isSendableText('  hello  ') === true, 'w3c-padded-word-sendable')
ok(isSendableText('hello' + ZWSP) === true, 'w3c-word-plus-zwsp-sendable')
ok(isSendableText('你好 world') === true, 'w3c-cjk-en-sendable')
ok(isSendableText(FAMILY) === true, 'w3c-family-emoji-sendable')

// --- stripInvisibles contract ---
ok(stripInvisibles('a' + ZWSP + 'b') === 'ab', 'w3c-strip-removes-zwsp')
ok(stripInvisibles(FAMILY).length === FAMILY.length - 2, 'w3c-strip-keeps-emoji-glyphs')
ok(stripInvisibles(stripInvisibles('x' + ZWSP + WJ)) === stripInvisibles('x' + ZWSP + WJ), 'w3c-strip-idempotent')
ok(stripInvisibles('plain') === 'plain', 'w3c-strip-leaves-plain')

// --- purity: no React/DOM/electron/renderer imports in the pure module ---
const modSrc = readFileSync(joinPath(import.meta.dirname, 'sendableText.ts'), 'utf8')
ok(!/from\s+['"]react['"]/.test(modSrc), 'w3c-pure-no-react')
ok(!/from\s+['"]electron['"]/.test(modSrc), 'w3c-pure-no-electron')
ok(!/\bdocument\b|\bwindow\b/.test(modSrc), 'w3c-pure-no-dom')

// --- source pin: composer + newtask must not use the raw trim emptiness guard ---
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1')
}
for (const f of ['ChatComposer.tsx', 'NewTaskPage.tsx']) {
  const src = stripComments(readFileSync(joinPath(import.meta.dirname, f), 'utf8'))
  const needle = 'trim().length > 0'
  ok(!src.includes(needle), `w3c-pin-no-raw-trim-guard:${f}`)
  ok(src.includes('isSendableText'), `w3c-pin-uses-isSendableText:${f}`)
}

console.log(`\nRESULT: pass=${pass} fail=${fail}`)
process.exit(fail ? 1 : 0)
