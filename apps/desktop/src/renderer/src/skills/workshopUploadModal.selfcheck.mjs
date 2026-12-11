// why: issue #7 — the "Upload to Steam Workshop" modal renders seven form fields.
//      On a compact desktop viewport (e.g. 1280x720, which leaves ~672px of content
//      height) the dialog grew taller than the viewport, so the only way to reach
//      `Cancel` / `Confirm` was to scroll the OUTER backdrop — the header and footer
//      scrolled away with the body. The fix is structural CSS, invisible to a unit
//      test: `.ft-workshop-upload-modal .ant-modal-content` becomes a column flex box
//      capped at `calc(100vh - 48px)`; header/footer are `flex: 0 0 auto` (pinned)
//      and the body is `flex: 1 1 auto; min-height: 0; overflow-y: auto` (the only
//      scrolling region). This gate pins BOTH the JSX hook (`centered` +
//      `className="ft-workshop-upload-modal"`) and those CSS properties, and proves
//      the checks bite via negative mutation controls.
//
// run: node apps/desktop/src/renderer/src/skills/workshopUploadModal.selfcheck.mjs
//      Pure ESM, plain node, no TypeScript syntax and no Electron imports.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const TSX_PATH = join(here, 'WorkshopUploadButton.tsx')
const CSS_PATH = join(here, '..', 'App.css')

const MODAL_CLASS = 'ft-workshop-upload-modal'

/** Escape a literal string for use inside a RegExp. */
function escapeRe(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** The opening `<Modal …>` tag of the upload button, as raw text. */
function modalOpeningTag(tsxSource) {
  const start = tsxSource.indexOf('<Modal')
  assert.notEqual(start, -1, 'no <Modal> element found in WorkshopUploadButton.tsx')
  // Scan to the real end of the opening tag: `>` inside `{}` (arrow functions) or
  // inside a quoted string must not terminate it.
  let depth = 0
  let quote = null
  for (let i = start; i < tsxSource.length; i += 1) {
    const ch = tsxSource[i]
    if (quote !== null) {
      if (ch === '\\') i += 1
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
    } else if (ch === '{' || ch === '(') {
      depth += 1
    } else if (ch === '}' || ch === ')') {
      depth -= 1
    } else if (ch === '>' && depth === 0) {
      return tsxSource.slice(start, i + 1)
    }
  }
  assert.fail('unterminated <Modal> opening tag')
}

/** The declaration block of `selector` in a stylesheet, or null when absent. */
function ruleBody(cssSource, selector) {
  const re = new RegExp(`${escapeRe(selector)}\\s*\\{([^}]*)\\}`, 'm')
  const m = re.exec(cssSource)
  return m ? m[1] : null
}

/** Assert a rule exists and contains `declaration` (matched loosely on whitespace). */
function assertDecl(cssSource, selector, property, valuePattern, label) {
  const body = ruleBody(cssSource, selector)
  assert.ok(body !== null, `missing CSS rule: ${selector}`)
  const re = new RegExp(`(?:^|;)\\s*${escapeRe(property)}\\s*:\\s*${valuePattern}\\s*(?:;|$)`, 'm')
  assert.ok(re.test(body), `${selector} must declare \`${property}\` (${label}); got: ${body.trim()}`)
}

/** Positive check: the modal JSX opts into centering and the scoped class. */
export function checkWorkshopModalMarkup(tsxSource) {
  const tag = modalOpeningTag(tsxSource)
  assert.match(tag, /(?:^|\s)centered(?:\s|=|$)/, '<Modal> must set `centered` so the constrained dialog stays in the viewport')
  assert.ok(
    tag.includes(`className="${MODAL_CLASS}"`),
    `<Modal> must set className="${MODAL_CLASS}" so the height rules are scoped to this dialog`,
  )
  // The fix must not drop the modal's wiring or its seven form fields' container.
  for (const prop of ['open=', 'title=', 'okText=', 'cancelText=', 'okButtonProps=', 'onOk=', 'onCancel=', 'destroyOnClose']) {
    assert.ok(tag.includes(prop), `<Modal> lost its \`${prop}\` prop`)
  }
}

/** Positive check: content is a bounded column, header/footer pinned, body scrolls. */
export function checkWorkshopModalCss(cssSource) {
  // The content box: bounded height, column flex, no inner overflow at this level.
  assertDecl(cssSource, `.${MODAL_CLASS} .ant-modal-content`, 'display', 'flex', 'column layout')
  assertDecl(cssSource, `.${MODAL_CLASS} .ant-modal-content`, 'flex-direction', 'column', 'header/body/footer stack')
  assertDecl(
    cssSource,
    `.${MODAL_CLASS} .ant-modal-content`,
    'max-height',
    '(?:calc\\(\\s*100vh\\s*-\\s*48px\\s*\\)|[^;]*\\bvh\\b)',
    'never taller than the viewport',
  )
  assertDecl(cssSource, `.${MODAL_CLASS} .ant-modal-content`, 'overflow', 'hidden', 'footer cannot spill out')

  // Header and footer never shrink; they stay pinned while the body scrolls.
  assertDecl(cssSource, `.${MODAL_CLASS} .ant-modal-header`, 'flex', '0\\s+0\\s+auto', 'pinned header')
  assertDecl(cssSource, `.${MODAL_CLASS} .ant-modal-footer`, 'flex', '0\\s+0\\s+auto', 'pinned footer')

  // The body is the one scrolling region, and it is allowed to shrink.
  assertDecl(cssSource, `.${MODAL_CLASS} .ant-modal-body`, 'flex', '1\\s+1\\s+auto', 'body takes the remaining height')
  assertDecl(cssSource, `.${MODAL_CLASS} .ant-modal-body`, 'min-height', '0', 'flex item may shrink below content height')
  assertDecl(cssSource, `.${MODAL_CLASS} .ant-modal-body`, 'overflow-y', 'auto', 'body scrolls internally')
  assertDecl(cssSource, `.${MODAL_CLASS} .ant-modal-body`, 'overflow-x', 'hidden', 'no horizontal scrollbar')

  // Flat-surface house rules (spec: zero shadows, zero raw colours in these rules).
  const bodies = [
    ruleBody(cssSource, `.${MODAL_CLASS}`) ?? '',
    ruleBody(cssSource, `.${MODAL_CLASS} .ant-modal-content`) ?? '',
    ruleBody(cssSource, `.${MODAL_CLASS} .ant-modal-header`) ?? '',
    ruleBody(cssSource, `.${MODAL_CLASS} .ant-modal-body`) ?? '',
    ruleBody(cssSource, `.${MODAL_CLASS} .ant-modal-footer`) ?? '',
  ].join('\n')
  assert.doesNotMatch(bodies, /box-shadow\s*:/, 'the upload modal must stay shadow-free')
  assert.doesNotMatch(bodies, /#[0-9a-fA-F]{3,8}\b|rgba?\s*\(/, 'the upload modal must use tokens, not raw colours')
}

// ── Harness ───────────────────────────────────────────────────────────────────
let assertions = 0
const failures = []

function check(name, fn) {
  assertions += 1
  try {
    fn()
    console.log(`PASS ${name}`)
  } catch (e) {
    failures.push(name)
    console.log(`FAIL ${name}: ${e instanceof Error ? e.message : String(e)}`)
  }
}

/** Run `fn` expecting it to throw (negative control); assert the mutant really differs. */
function checkMutant(name, mutate, fn) {
  assertions += 1
  try {
    const original = fn.source
    const mutated = mutate(original)
    assert.notEqual(mutated, original, 'mutation did not change the source — the negative control is inert')
    assert.throws(() => fn(mutated), `${name}: mutated source still passes, the gate is decoration`)
    console.log(`PASS ${name}`)
  } catch (e) {
    failures.push(name)
    console.log(`FAIL ${name}: ${e instanceof Error ? e.message : String(e)}`)
  }
}

const tsxSource = readFileSync(TSX_PATH, 'utf8')
const cssSource = readFileSync(CSS_PATH, 'utf8')

check('markup: <Modal> sets centered + className="ft-workshop-upload-modal"', () => {
  checkWorkshopModalMarkup(tsxSource)
})
check('css: content/header/body/footer flex contract constrains the dialog', () => {
  checkWorkshopModalCss(cssSource)
})

// Negative controls — each mutates an in-memory copy and must turn its gate red.
checkMutant(
  'mutant: removing `centered` fails the markup gate',
  (src) => src.replace(/(<Modal\b[^>]*?)\s+centered(?=\s|>)/, '$1'),
  Object.assign(checkWorkshopModalMarkup, { source: tsxSource }),
)
checkMutant(
  'mutant: removing the ft-workshop-upload-modal class fails the markup gate',
  (src) => src.replace(`className="${MODAL_CLASS}"`, ''),
  Object.assign(checkWorkshopModalMarkup, { source: tsxSource }),
)
checkMutant(
  'mutant: removing `overflow-y: auto` fails the css gate',
  (src) => src.replace(/overflow-y\s*:\s*auto\s*;/g, ''),
  Object.assign(checkWorkshopModalCss, { source: cssSource }),
)
checkMutant(
  'mutant: removing `max-height` fails the css gate',
  (src) => src.replace(/max-height\s*:\s*[^;]+;/g, ''),
  Object.assign(checkWorkshopModalCss, { source: cssSource }),
)

console.log('')
console.log(`${assertions} assertions, ${assertions - failures.length} passed, ${failures.length} failed`)
if (failures.length > 0) {
  console.log(`failures: ${failures.join(', ')}`)
  process.exit(1)
}
console.log('workshop upload modal height contract: OK')
