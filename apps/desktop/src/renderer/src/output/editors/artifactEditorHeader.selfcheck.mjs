// Selfcheck for the artifact editor header (QA-1029b Lane H).
// Source guards on the real App.css + ArtifactEditorShell.tsx, plus a NEGATIVE control
// (the pre-fix CSS fixture must fail the same predicates) so the gate cannot be vacuous.
// Run: node apps/desktop/src/renderer/src/output/editors/artifactEditorHeader.selfcheck.mjs
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const css = readFileSync(join(here, '..', '..', 'App.css'), 'utf8')
const shell = readFileSync(join(here, 'ArtifactEditorShell.tsx'), 'utf8')
const i18n = readFileSync(join(here, '..', '..', 'i18n', 'i18n.ts'), 'utf8')

let n = 0
const assert = (cond, msg) => {
  n++
  if (!cond) {
    console.error(`FAIL: ${msg}`)
    process.exit(1)
  }
}

/** Body of a single class rule. [^}]* keeps the match inside one rule. */
const ruleOf = (c, cls) => {
  const m = c.match(new RegExp(`\\.${cls}\\s*\\{([^}]*)\\}`))
  // comments are not declarations — a "// flex-basis floor (6ch)" note must not be parsed
  return m ? m[1].replace(/\/\*[\s\S]*?\*\//g, '') : null
}

/** Effective flex-shrink: explicit longhand, else the 2nd value of the shorthand, else 1. */
function shrinkOf(body) {
  const long = /flex-shrink:\s*(-?[\d.]+)/.exec(body)
  if (long) return Number(long[1])
  const short = /(?:^|[;{\s])flex:\s*(\S+)\s+(-?[\d.]+)/.exec(body)
  if (short) return Number(short[2])
  return 1
}

/** Effective flex-basis of the title: longhand, else the 3rd shorthand value; null if none. */
function basisOf(body) {
  const long = /flex-basis:\s*([^;]+)/.exec(body)
  if (long) return long[1].trim()
  const short = /(?:^|[;{\s])flex:\s*\S+\s+\S+\s+([^;]+)/.exec(body)
  return short ? short[1].trim() : null
}

/** A basis with a real floor: not 0 / 0% / auto / content-automatic (i.e. not collapsible). */
const hasBasisFloor = (b) => b !== null && !/^(0|0%|0px|auto|content)$/.test(b)

const STATUS = 'ft-artifact-editor-status'
const TITLE = 'ft-artifact-editor-title'
const ACTIONS = 'ft-artifact-editor-actions'

const LABELS = [
  { key: 'editor.fidelityPreview', en: 'Fidelity preview (read-only)', zh: '含原件保真预览（不可编辑）' },
  { key: 'editor.originalKept', en: 'Original kept (for fidelity PDF export)', zh: '已保留原件（用于导出原件 PDF）' },
]

/**
 * Every predicate as one list of failures, so the negative control can run the exact same
 * checks on the pre-fix fixture and prove they go red.
 */
function checkCss(c) {
  const fails = []

  // 1. the status line must be able to give space back (it used to hold 237px of 287px)
  const status = ruleOf(c, STATUS)
  if (!status) {
    fails.push('no .ft-artifact-editor-status rule in App.css')
  } else {
    if (shrinkOf(status) === 0) {
      fails.push('.ft-artifact-editor-status must not be flex-shrink: 0 (it eats the header and pushes actions off-screen)')
    }
    if (!/min-width:\s*0/.test(status)) {
      fails.push('.ft-artifact-editor-status must set min-width: 0 (flex items refuse to shrink below content without it)')
    }
    if (!/overflow:\s*hidden/.test(status)) {
      fails.push('.ft-artifact-editor-status must set overflow: hidden (a squeezed label must be clipped, not spill)')
    }
  }

  // 2. the actions must always be reachable — never shrinkable
  const actions = ruleOf(c, ACTIONS)
  if (!actions) {
    fails.push('no .ft-artifact-editor-actions rule in App.css')
  } else {
    if (shrinkOf(actions) !== 0) {
      fails.push('.ft-artifact-editor-actions must keep flex-shrink: 0 (Undo/Redo/Export must never be squeezed off)')
    }
    if (!/margin-left:\s*auto/.test(actions)) {
      fails.push('.ft-artifact-editor-actions must keep margin-left: auto (pinned to the right edge)')
    }
  }

  // 3. the title needs a floor before the status is squeezed, and must still truncate
  const title = ruleOf(c, TITLE)
  if (!title) {
    fails.push('no .ft-artifact-editor-title rule in App.css')
  } else {
    const basis = basisOf(title)
    if (!hasBasisFloor(basis)) {
      fails.push(`.ft-artifact-editor-title needs a flex-basis floor (got ${basis ?? 'none'}; a zero-width title is half the defect)`)
    }
    if (!/text-overflow:\s*ellipsis/.test(title)) {
      fails.push('.ft-artifact-editor-title must keep text-overflow: ellipsis (a truncated name must read as truncated)')
    }
  }

  return fails
}

/** Both secondary labels keep their exact copy under their i18n keys, gain title= and truncate inline. */
function checkLabels(s, i18nSource = i18n) {
  const fails = []
  for (const { key, en, zh } of LABELS) {
    // 1. i18n.ts still carries the exact verbatim en + zh copy under this key
    const keyEsc = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const values = [...i18nSource.matchAll(new RegExp(`["']${keyEsc}["']\\s*:\\s*["']([^"']*)["']`, 'g'))].map((m) => m[1])
    for (const text of [en, zh]) {
      if (!values.includes(text)) fails.push(`i18n key ${key} copy changed or removed: "${text}"`)
    }
    // 2. the opening <Text ...> tag around the label key reference renders the key
    const ref = `'${key}'`
    const at = s.indexOf(ref)
    if (at < 0) {
      fails.push(`label key not rendered in ArtifactEditorShell.tsx: ${key}`)
      continue
    }
    const open = s.lastIndexOf('<Text', at)
    const close = s.indexOf('>', at + ref.length)
    if (open < 0 || close < 0) {
      fails.push(`${key} is not inside a <Text …> opening tag`)
      continue
    }
    const tag = s.slice(open, close + 1)
    if (!/\btitle=\{/.test(tag)) {
      fails.push(`${key} has no title= — a truncated label would be unreadable on hover`)
    }
    for (const [k, re] of [
      ['overflow', /overflow:\s*'hidden'/],
      ['textOverflow', /textOverflow:\s*'ellipsis'/],
      ['whiteSpace', /whiteSpace:\s*'nowrap'/],
      ['minWidth', /minWidth:\s*0/],
    ]) {
      if (!re.test(tag)) fails.push(`${key} is missing the inline ${k} ellipsis style (it stays ${en.length} chars wide)`)
    }
  }
  return fails
}

// ---- green on the real sources ----
const cssFails = checkCss(css)
assert(cssFails.length === 0, `App.css header guards: ${cssFails.join('; ')}`)
const labelFails = checkLabels(shell)
assert(labelFails.length === 0, `ArtifactEditorShell.tsx label guards: ${labelFails.join('; ')}`)
const statusBody = ruleOf(css, STATUS)
assert(shrinkOf(statusBody) === 1, `status line is shrinkable (flex-shrink ${shrinkOf(statusBody)})`)
assert(hasBasisFloor(basisOf(ruleOf(css, TITLE))), 'title carries a real flex-basis floor')

// ---- NEGATIVE control: the measured pre-fix CSS must FAIL the same predicates ----
// Byte-for-byte what App.css carried before this lane (status 237px, flex-shrink: 0, no
// min-width; title `flex: 1` with no floor).
const PRE_FIX_CSS = `
.ft-artifact-editor-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
  margin-left: auto;
}
.ft-artifact-editor-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
  min-width: 0;
}
.ft-artifact-editor-status {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
`
const ncStatus = ruleOf(PRE_FIX_CSS, STATUS)
const ncTitle = ruleOf(PRE_FIX_CSS, TITLE)
assert(shrinkOf(ncStatus) === 0, 'negative control fixture really is the pre-fix CSS (status flex-shrink 0)')
assert(!/min-width/.test(ncStatus), 'negative control fixture really has no min-width on the status')
assert(!hasBasisFloor(basisOf(ncTitle)), 'negative control fixture really has no title flex-basis floor')
const ncFails = checkCss(PRE_FIX_CSS)
assert(
  ncFails.some((f) => f.includes('must not be flex-shrink: 0')),
  `NEGCTL: pre-fix status flex-shrink: 0 must fail by name (got: ${ncFails.join('; ') || 'NOTHING'})`,
)
assert(
  ncFails.some((f) => f.includes('min-width: 0')),
  `NEGCTL: pre-fix missing status min-width must fail by name (got: ${ncFails.join('; ') || 'NOTHING'})`,
)
assert(
  ncFails.some((f) => f.includes('flex-basis floor')),
  `NEGCTL: pre-fix title without a basis floor must fail by name (got: ${ncFails.join('; ') || 'NOTHING'})`,
)
console.log(`NEGCTL pre-fix CSS -> ${ncFails.length} fails: ${ncFails.join('; ')}`)

// ---- second negative control: restoring `flex-shrink: 0` on the real status block ----
const mutated = css.replace(
  /(\.ft-artifact-editor-status\s*\{[^}]*?)flex:\s*0\s+1\s+auto;/,
  '$1flex-shrink: 0;',
)
assert(mutated !== css, 'negative control #2 actually mutated the real App.css')
const mutFails = checkCss(mutated)
assert(
  mutFails.some((f) => f.includes('must not be flex-shrink: 0')),
  `NEGCTL #2: restored flex-shrink: 0 must fail by name (got: ${mutFails.join('; ') || 'NOTHING'})`,
)

// ---- third negative control: un-truncating a secondary label ----
const noEllipsis = shell.replace(/textOverflow:\s*'ellipsis',\n/g, '')
assert(noEllipsis !== shell, 'negative control #3 actually mutated the shell')
assert(
  checkLabels(noEllipsis).some((f) => f.includes('textOverflow')),
  'NEGCTL #3: dropped inline textOverflow must fail by name',
)

console.log(`PASSED ${n} assertions`)
