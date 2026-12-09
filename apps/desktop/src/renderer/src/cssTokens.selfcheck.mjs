// why: QA lane 2B. Two CSS classes of bug kept shipping and cannot be caught by
//      a screenshot: (1) `--ft-border` / `--ft-border-strong` are border
//      SHORTHANDS, so `border: 1px solid var(--ft-border)` feeds the browser
//      `1px solid 1px solid rgba(...)` and the whole declaration is dropped;
//      (2) a `var(--ft-*)` referenced without a declaration silently falls back
//      to nothing (or a hard-coded light value baked into the fallback), which
//      is exactly how dark mode grew white-on-white surfaces.
// run: node --import tsx apps/desktop/src/renderer/src/cssTokens.selfcheck.mjs
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, extname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const APP_CSS = join(HERE, 'App.css')

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL  ${name}: ${e.message}`)
  }
}

const stripCssComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '')
const stripTsComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')

// ── (0) pure predicates (negative controls below prove they can fail) ───────
// A border shorthand token is never a colour. Every `border*: Npx solid|dashed|
// dotted var(--ft-border…)` is invalid CSS; so is `border-color: var(--ft-border
// [-strong])` (the colour tokens end in `-color` and are allowed).
const INVALID_BORDER_SHORTHAND =
  /\bborder(?:-(?:top|bottom|left|right|inline-start|inline-end))?\s*:\s*\d+px\s+(?:solid|dashed|dotted)\s+var\(--ft-border(?:-strong)?(?=\s*[,)]|\s*[;!}])/g
const INVALID_BORDER_COLOR =
  /\bborder-color\s*:\s*var\(--ft-border(?:-strong)?\s*(?=[,;)])/g

function invalidBorderHits(text) {
  const hits = []
  for (const m of text.matchAll(INVALID_BORDER_SHORTHAND)) hits.push(m[0])
  for (const m of text.matchAll(INVALID_BORDER_COLOR)) hits.push(m[0])
  return hits
}

function extractBlock(css, selectorRe) {
  const m = css.match(selectorRe)
  return m ? m[1] : ''
}
function varsDeclared(block) {
  return new Set([...block.matchAll(/(--ft-[a-z0-9-]+)\s*:/g)].map((m) => m[1]))
}
function varsReferenced(text) {
  return new Set([...text.matchAll(/var\(\s*(--ft-[a-z0-9-]+)/g)].map((m) => m[1]))
}

const DARK_SELECTOR = /:root\s*,\s*\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/
const LIGHT_SELECTOR = /\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/
// Tokens that legitimately live in the shared `:root` half of the dark block
// (radius/easing are theme-independent; light inherits them).
const ROOT_ONLY = new Set(['--ft-ease', '--ft-radius-sm', '--ft-radius-md', '--ft-radius-lg', '--ft-radius-pill'])

function themeAudit(css) {
  const dark = varsDeclared(extractBlock(css, DARK_SELECTOR))
  const light = varsDeclared(extractBlock(css, LIGHT_SELECTOR))
  const all = varsDeclared(css)
  const refs = varsReferenced(css)
  return {
    dark,
    light,
    darkOnlyTheme: [...dark].filter((v) => !light.has(v) && !ROOT_ONLY.has(v)).sort(),
    lightOnlyTheme: [...light].filter((v) => !dark.has(v)).sort(),
    undeclared: [...refs].filter((v) => !all.has(v)).sort(),
  }
}

// ── negative controls: the predicates must reject known-bad input ───────────
check('(0a) predicate flags every invalid border shorthand shape', () => {
  const bad = [
    '.a { border: 1px solid var(--ft-border); }',
    '.b { border-bottom: 1px solid var(--ft-border); }',
    '.c { border-left: 1px dashed var(--ft-border, #ccc); }',
    '.d { border-inline-start: 1px dotted var(--ft-border-strong); }',
    '.e { border-color: var(--ft-border); }',
    '.f { border-color: var(--ft-border-strong); }',
  ]
  for (const sample of bad) assert.deepEqual(invalidBorderHits(sample).length, 1, sample)
})

check('(0b) predicate allows shorthand tokens and the colour tokens', () => {
  const good = [
    '.a { border: var(--ft-border); }',
    '.b { border-bottom: var(--ft-border-strong); }',
    '.c { border: 1px dashed var(--ft-border-color); }',
    '.d { border-top: 1px dashed var(--ft-border-color); }',
    '.e { border-color: var(--ft-border-color); }',
    '.f { border-color: var(--ft-border-strong-color); }',
  ]
  for (const sample of good) assert.deepEqual(invalidBorderHits(sample), [], sample)
})

check('(0c) themeAudit catches an undeclared reference and a one-sided token', () => {
  const broken = `:root, [data-theme="dark"] {\n  --ft-text: #fff;\n  --ft-only-dark: #111;\n}\n[data-theme="light"] {\n  --ft-text: #000;\n}\n.x { color: var(--ft-text); background: var(--ft-missing); }`
  const audit = themeAudit(broken)
  assert.deepEqual(audit.undeclared, ['--ft-missing'])
  assert.deepEqual(audit.darkOnlyTheme, ['--ft-only-dark'])
})

// ── (1) every CSS/TSX file: no invalid border shorthand/colour ──────────────
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) walk(p, out)
    else if (['.ts', '.tsx', '.css'].includes(extname(p))) out.push(p)
  }
  return out
}
const files = walk(HERE)
check(`(1a) scanned the renderer tree (${files.length} css/ts/tsx files)`, () => {
  assert.ok(files.length > 50, `only ${files.length} files found — walk() is wrong`)
})

check('(1b) zero invalid `Npx solid|dashed|dotted var(--ft-border…)` rules', () => {
  const hits = []
  for (const file of files) {
    const text = file.endsWith('.css') ? stripCssComments(readFileSync(file, 'utf8')) : stripTsComments(readFileSync(file, 'utf8'))
    for (const hit of invalidBorderHits(text)) hits.push(`${file.slice(HERE.length + 1)}: ${hit}`)
  }
  assert.deepEqual(hits, [], `invalid border declarations:\n${hits.join('\n')}`)
})

// ── (2) App.css token layer: references declared, dark/light parity ─────────
const css = stripCssComments(readFileSync(APP_CSS, 'utf8'))
const audit = themeAudit(css)

check('(2a) zero undeclared var(--ft-*) references in App.css', () => {
  assert.deepEqual(audit.undeclared, [], `undeclared tokens: ${audit.undeclared.join(', ')}`)
})

check('(2b) every theme token is declared in BOTH dark and light blocks', () => {
  assert.deepEqual(audit.darkOnlyTheme, [], `dark-only tokens: ${audit.darkOnlyTheme.join(', ')}`)
  assert.deepEqual(audit.lightOnlyTheme, [], `light-only tokens: ${audit.lightOnlyTheme.join(', ')}`)
})

check('(2c) the QA lane 2B tokens exist in both theme blocks', () => {
  const required = [
    '--ft-bg',
    '--ft-bg-code',
    '--ft-bg-muted',
    '--ft-primary',
    '--ft-accent-soft',
    '--ft-mono',
    '--ft-fill-quaternary',
    '--ft-desktop-view-edge',
    '--ft-border-color',
    '--ft-border-strong-color',
  ]
  for (const token of required) {
    assert.ok(audit.dark.has(token), `${token} missing from :root, [data-theme="dark"]`)
    assert.ok(audit.light.has(token), `${token} missing from [data-theme="light"]`)
  }
})

check('(2d) OAuth action rows can wrap instead of clipping at narrow widths', () => {
  const oauthRow = extractBlock(css, /\.ft-oauth-row\s*\{([\s\S]*?)\n\}/)
  assert.match(oauthRow, /flex-wrap:\s*wrap/, '.ft-oauth-row must wrap at narrow viewports')
})

check('(2e) OAuth links use the readable focus colour token', () => {
  const link = extractBlock(css, /\.ft-oauth-pending-url-row a\s*\{([\s\S]*?)\n\}/)
  assert.match(link, /color:\s*var\(--ft-focus\)/, 'OAuth link colour must be var(--ft-focus)')
})

check('(2f) turn rail / OAuth offsets use logical properties', () => {
  const targets = ['/.ft-oauth-', '/.ft-turn-rail']
  for (const file of [APP_CSS]) {
    const text = stripCssComments(readFileSync(file, 'utf8'))
    const start = text.indexOf('.ft-oauth-section')
    const tail = text.slice(start)
    for (const selector of targets) {
      const re = new RegExp(`${selector.replace('/', '\\/')}[^{]*\\{[^}]*\\}`, 'g')
      for (const block of tail.match(re) ?? []) {
        assert.ok(!/(?:^|[;{]\s*)(?:margin|padding|border)-left\s*:/.test(block), `physical direction in ${selector}: ${block.trim()}`)
        assert.ok(!/(?:^|[;{]\s*)left\s*:/.test(block), `physical left in ${selector}: ${block.trim()}`)
      }
    }
  }
})

console.log(`\ncssTokens.selfcheck.mjs: ${passed} passed / ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
