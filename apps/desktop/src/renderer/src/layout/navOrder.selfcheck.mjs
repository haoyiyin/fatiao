// why: issue #212 — the collapsed rail and the expanded list must both order
//      主 chat → 动态 → 资源库 → 插件 → 技能. They drifted once already
//      (library sat after skills in both), so pin the source order in both blocks.
//      The Ideas row is GONE (UI correction): the expected list no longer carries
//      nav.ideas, and its absence is asserted below so it cannot quietly return.
// run: node --import tsx apps/desktop/src/renderer/src/layout/navOrder.selfcheck.mjs
//      FATIAO_NAV_MUT=expanded-swap  ... (must exit 1)
//      FATIAO_NAV_MUT=collapsed-swap ... (must exit 1)
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SRC = join(dirname(fileURLToPath(import.meta.url)), 'LeftSidebar.tsx')
const EXPECTED = ['nav.mainChat', 'nav.activity', 'nav.library', 'nav.plugins', 'nav.skills']

const KEY_RE = /t\(locale, '(nav\.[a-zA-Z]+)'\)/g

// Ordered keys out of a slice. A button renders the same key twice (title + aria-label),
// so only drops are consecutive duplicates — order is what matters here, not counts.
function navKeys(text) {
  const found = []
  for (const m of text.matchAll(KEY_RE)) {
    if (!EXPECTED.includes(m[1])) continue
    found.push({ key: m[1], start: m.index, end: m.index + m[0].length })
  }
  const kept = found.filter((e, i) => i === 0 || found[i - 1].key !== e.key)
  return { order: kept.map((e) => e.key), kept }
}

function slice(src, from, to) {
  const a = src.indexOf(from)
  assert.ok(a >= 0, `anchor missing: ${from}`)
  const b = src.indexOf(to, a)
  assert.ok(b > a, `anchor missing after "${from}": ${to}`)
  return src.slice(a, b)
}

const raw = readFileSync(SRC, 'utf8')

// expanded list: <div className="ft-sidebar-nav"> … up to the scroll slot
let expandedText = slice(raw, '<div className="ft-sidebar-nav">', '<div className="ft-nav-items-scroll">')
// collapsed rail: the unfold button sits above the icon buttons, so start at its class
let collapsedText = slice(raw, 'ft-sider-collapse-btn', 'ft-nav-items-scroll')

const MUT = process.env.FATIAO_NAV_MUT
if (MUT) {
  const target = MUT === 'expanded-swap' ? 'expanded' : MUT === 'collapsed-swap' ? 'collapsed' : null
  assert.ok(target, `unknown FATIAO_NAV_MUT=${MUT}`)
  const text = target === 'expanded' ? expandedText : collapsedText
  const { kept } = navKeys(text)
  assert.ok(kept.length >= 2, 'need two entries to swap')
  // Swap the two key literals across the whole slice (title + aria-label both carry one);
  // analysed text only, never written to disk.
  const [x, y] = kept
  const swapped = text
    .replaceAll(`'${x.key}'`, `'@@${x.key}'`)
    .replaceAll(`'${y.key}'`, `'${x.key}'`)
    .replaceAll(`'@@${x.key}'`, `'${y.key}'`)
  if (target === 'expanded') expandedText = swapped
  else collapsedText = swapped
}

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    fn()
    pass++
    console.log(`PASS ${name}`)
  } catch (e) {
    fail++
    console.log(`FAIL ${name}: ${e.message}`)
  }
}

check('expanded list order', () => {
  assert.deepEqual(navKeys(expandedText).order, EXPECTED)
})
check('collapsed rail order', () => {
  assert.deepEqual(navKeys(collapsedText).order, EXPECTED)
})
check('both renderings carry the same five entries', () => {
  assert.deepEqual(navKeys(collapsedText).order, navKeys(expandedText).order)
})
check('the removed Ideas row is absent from BOTH renderings (no nav.ideas, no ideas route)', () => {
  assert.ok(!navKeys(expandedText).order.includes('nav.ideas'), 'expanded list still has nav.ideas')
  assert.ok(!navKeys(collapsedText).order.includes('nav.ideas'), 'collapsed rail still has nav.ideas')
  assert.ok(!/onMainViewChange\('ideas'\)/.test(raw), 'LeftSidebar still routes to ideas')
})

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
