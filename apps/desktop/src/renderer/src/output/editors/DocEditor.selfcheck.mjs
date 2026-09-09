/**
 * Run: node src/renderer/src/output/editors/DocEditor.selfcheck.mjs
 * Covers: DocEditor JSON-driven doc editor (type:'doc' / DocModel)
 */
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execSync } from 'node:child_process'

const here = dirname(fileURLToPath(import.meta.url))
const file = join(here, 'DocEditor.tsx')

function ok(cond, label) {
  assert.ok(cond, label)
  console.log('PASS', label)
}

// 1. file exists and default export
ok(existsSync(file), 'DocEditor.tsx exists')
{
  const src = readFileSync(file, 'utf8')
  ok(/export\s+default\s+function\s+DocEditor/.test(src), 'default exports function DocEditor')
}

// 2. JSON model driven: references doc / DocModel / blocks, no turndown / not dangerouslySetInnerHTML user injection
{
  const src = readFileSync(file, 'utf8')
  ok(src.includes('DocModel') || src.includes('DocBlock'), 'references DocModel/DocBlock')
  ok(src.includes('doc') && src.includes('blocks'), 'references doc / blocks')
  ok(!src.includes('turndown'), 'does not use turndown (not markdown-string sourced)')
  // allow renderDoc internal escaping; but should not use dangerouslySetInnerHTML for user input outside renderDoc
  ok(!/dangerouslySetInnerHTML/.test(src), 'does not use dangerouslySetInnerHTML')
}

// 3. calls setDraft with { type: 'doc', doc: ... }
{
  const src = readFileSync(file, 'utf8')
  ok(src.includes('setDraft'), 'calls setDraft')
  ok(/setDraft.*\{\s*type:\s*'doc'\s*,\s*doc/.test(src), "setDraft constructs { type: 'doc', doc: ... }")
}

// 4. data-bp-block positioning
{
  const src = readFileSync(file, 'utf8')
  ok(src.includes('data-bp-block'), 'has data-bp-block')
}

// 5. composition gate
{
  const src = readFileSync(file, 'utf8')
  ok(src.includes('compositionstart') && src.includes('compositionend'), 'has compositionstart/compositionend gate')
  ok(src.includes('isComposing') || src.includes('isComposingRef') || src.includes('composing'), 'has isComposing flag')
}

// 6. blur write-back (not onChange realtime)
{
  const src = readFileSync(file, 'utf8')
  ok(/addEventListener\s*\(\s*['"]blur['"]/.test(src) || /addEventListener.*blur/.test(src), 'has blur write-back')
  ok(!/onChange.*setDraft/.test(src), 'not using onChange realtime write-back')
}

// 7. immutable update pattern
{
  const src = readFileSync(file, 'utf8')
  ok(src.includes('{ ...') || src.includes('.map('), 'has immutable update pattern ({ ... or .map() )')
  ok(!/draft\.doc.*\.(push|pop|splice)\s*\(/.test(src), 'no direct mutate of draft (push/pop/splice on draft)')
}

// 8. tsc web pass
{
  const desktopRoot = join(here, '..', '..', '..', '..', '..')
  const out = execSync('node ../../node_modules/typescript/bin/tsc --noEmit -p tsconfig.web.json 2>&1', { cwd: desktopRoot, encoding: 'utf8' })
  void out
  console.log('PASS', 'tsc --noEmit -p tsconfig.web.json passes')
}

console.log('DocEditor.selfcheck: all passed')
