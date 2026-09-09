/**
 * Run: node src/renderer/src/output/editors/DeckEditor.selfcheck.mjs
 * Covers: DeckEditor JSON-driven deck editor (type:'deck' / DeckModel)
 */
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execSync } from 'node:child_process'

const here = dirname(fileURLToPath(import.meta.url))
const file = join(here, 'DeckEditor.tsx')

function ok(cond, label) {
  assert.ok(cond, label)
  console.log('PASS', label)
}

// 1. file exists and default export
ok(existsSync(file), 'DeckEditor.tsx exists')
{
  const src = readFileSync(file, 'utf8')
  ok(/export\s+default\s+function\s+DeckEditor/.test(src), 'default exports function DeckEditor')
}

// 2. JSON model driven: references deck/DeckModel/slides/blocks, NOT section.slide HTML parsing as primary datasource
{
  const src = readFileSync(file, 'utf8')
  ok(src.includes('deck') && src.includes('DeckModel'), 'references deck / DeckModel')
  ok(src.includes('slides'), 'references slides')
  ok(src.includes('blocks'), 'references blocks')
  ok(!/querySelectorAll\s*\(\s*['"]section\.slide['"]\s*\)/.test(src), 'does not use querySelectorAll(\'section.slide\') as primary datasource')
}

// 3. calls setDraft with { type: 'deck', deck: ... }
{
  const src = readFileSync(file, 'utf8')
  ok(src.includes('setDraft'), 'calls setDraft')
  ok(/setDraft.*\{\s*type:\s*'deck'\s*,\s*deck/.test(src), "setDraft constructs { type: 'deck', deck: ... }")
}

// 4. data-bp-slide / data-bp-block for write-back positioning
{
  const src = readFileSync(file, 'utf8')
  ok(src.includes('data-bp-slide'), 'has data-bp-slide')
  ok(src.includes('data-bp-block'), 'has data-bp-block')
}

// 5. composition gate
{
  const src = readFileSync(file, 'utf8')
  ok(src.includes('compositionstart') && src.includes('compositionend'), 'has compositionstart/compositionend gate')
  ok(src.includes('isComposing'), 'has isComposing flag')
}

// 6. blur write-back (not onChange realtime)
{
  const src = readFileSync(file, 'utf8')
  ok(/addEventListener\s*\(\s*['"]blur['"]/.test(src) || /\.addEventListener.*blur/.test(src), 'has blur write-back')
  // ensure no onChange on the editable element driving setDraft
  // Heuristic: blur path should contain setDraft; onChange should not be the write-back trigger
  ok(!/onChange.*setDraft/.test(src), 'not using onChange realtime write-back')
}

// 7. immutable update迹象
{
  const src = readFileSync(file, 'utf8')
  ok(src.includes('{ ...') || src.includes('.map('), 'has immutable update pattern ({ ... or .map() )')
  ok(!/draft\.deck.*\.(push|pop|splice)\s*\(/.test(src), 'no direct mutate of draft (push/pop/splice on draft)')
}

// 8. tsc web pass
{
  const desktopRoot = join(here, '..', '..', '..', '..', '..')
  const out = execSync('node ../../node_modules/typescript/bin/tsc --noEmit -p tsconfig.web.json 2>&1', { cwd: desktopRoot, encoding: 'utf8' })
  void out
  console.log('PASS', 'tsc --noEmit -p tsconfig.web.json passes')
}

// 9. slide switch flushes pending edit and resets editingRef (prevents lost edit + lock)
{
  const src = readFileSync(file, 'utf8')
  ok(src.includes('flushPendingEdit'), 'has flushPendingEdit helper')
  ok(/onClick.*flushPendingEdit.*setSelectedIndex/s.test(src), 'thumbnail onClick flushes before setSelectedIndex')
  ok((src.match(/editingRef\.current\s*=\s*false/g) || []).length >= 3, 'editingRef reset in multiple paths (blur/flush/unmount)')
  ok(src.includes('isComposingRef.current') && /isComposing.*true.*false/s.test(src), 'flush preserves composition gate (skips write when composing)')
}

// 10. unmount flushes pending edit (cleanup calls flush) and avoids stale closure via ref
{
  const src = readFileSync(file, 'utf8')
  ok(src.includes('flushPendingEditRef'), 'has flushPendingEditRef to avoid stale closure')
  // the []-deps unmount effect must invoke flush via ref before resetting refs
  ok(/useEffect\(\(\) => \{[\s\S]*?flushPendingEditRef\.current\(\)[\s\S]*?return \(\) =>[\s\S]*?flushPendingEditRef\.current\(\)/s.test(src) || (src.includes('flushPendingEditRef.current()') && /return \(\) => \{[\s\S]*?flushPendingEditRef\.current\(\)/s.test(src)), 'unmount cleanup calls flushPendingEditRef.current()')
  ok(src.includes("window.addEventListener('blur'") || src.includes('window.addEventListener("blur"'), 'has window blur listener to flush on switch')
  ok(src.includes('visibilitychange'), 'has visibilitychange listener')
}

// 11. unmount cleanup must use useLayoutEffect (React 18: passive useEffect runs after safelyDetachRef nulls refs)
{
  const src = readFileSync(file, 'utf8')
  ok(src.includes('useLayoutEffect'), 'imports/uses useLayoutEffect')
  ok(/useLayoutEffect\(\(\) => \{[\s\S]*?flushPendingEditRef\.current\(\)[\s\S]*?return \(\) =>[\s\S]*?flushPendingEditRef\.current\(\)/s.test(src), 'unmount flush is inside useLayoutEffect, not useEffect')
  ok(src.includes("window.addEventListener('blur'") && src.includes('visibilitychange'), 'useLayoutEffect still retains window blur + visibilitychange listeners')
}

// 12. deck.slides dirty data guard
{
  const src = readFileSync(file, 'utf8')
  ok(/Array\.isArray\s*\(\s*deck\.slides\s*\)/.test(src), 'guards deck.slides with Array.isArray')
  ok(!/const n = deck \? deck\.slides\.length/.test(src), 'n no longer uses bare deck.slides.length')
}

console.log('DeckEditor.selfcheck: all passed')
