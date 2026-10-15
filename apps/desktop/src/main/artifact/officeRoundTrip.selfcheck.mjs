/**
 * Round-trip fidelity harness for doc / sheet / deck.
 * Run: node --import tsx apps/desktop/src/main/artifact/officeRoundTrip.selfcheck.mjs
 *
 * Uses the REAL writers (docToDocx/sheetToXlsx/deckToPptx) and the REAL parsers
 * (parseDoc/parseSheet/parseDeck): build a fixture, export to a temp file, re-import, diff.
 * Assert the parts we CLAIM to support survive; a loss of a claimed feature is a FINDING
 * (printed prominently — never a red test), and a documented ceiling is printed as CEILING.
 * A DIFFERENCE THAT IS ONLY A DIFFERENT REPRESENTATION (visually equivalent — e.g. the writer expressed a
 * property through a paragraph style and the parser materializes it onto the run on import) is also printed
 * as CEILING, with an explanation naming both code paths; it is still detected and still printed.
 * Only infrastructure failures (writer throws / parser returns null) exit non-zero.
 */
import { buildDocFixture, buildSheetFixture, buildDeckFixture, roundTripDoc, roundTripSheet, roundTripDeck, diffDoc, diffSheet, diffDeck, probeDocxRunOverride } from './officeRoundTrip.ts'

let findings = 0
let ceilings = 0

function fail(label, detail) {
  console.error(`FAIL: ${label}`)
  if (detail) console.error(`  ${detail}`)
  process.exit(1)
}

function renderIssues(formatLabel, claimed, issues) {
  const fs = issues.filter((i) => !i.ceilingRef)
  const cs = issues.filter((i) => i.ceilingRef)
  findings += fs.length
  ceilings += cs.length
  const verdict = fs.length === 0 ? 'OK — claimed parts survive' : `${fs.length} FINDING(S)`
  console.log(`FIDELITY ${formatLabel}: ${claimed} → ${verdict}${cs.length ? `; ${cs.length} documented ceiling(s)` : ''}`)
  for (const f of fs) {
    console.log(`  FINDING: ${f.path} expected ${JSON.stringify(f.expected)} got ${JSON.stringify(f.actual)}`)
  }
  // One line per distinct documented ceiling, listing every path it accounts for (a single ceiling ref can
  // cover several properties — e.g. all style-materialized heading runs share one explanation).
  const byRef = new Map()
  for (const c of cs) {
    const paths = byRef.get(c.ceilingRef) ?? []
    paths.push(c.path)
    byRef.set(c.ceilingRef, paths)
  }
  for (const [ref, paths] of byRef) {
    console.log(`  CEILING: ${paths.join(', ')} — ${ref}`)
  }
  return fs.length
}

// ── doc ──
try {
  const m = buildDocFixture()
  const rt = await roundTripDoc(m)
  renderIssues('doc', 'paragraph/heading/list text, run bold/italic/underline, tables, CJK', diffDoc(m, rt))
} catch (e) {
  fail('doc round-trip infrastructure', e?.message ?? String(e))
}

// ── doc: explicit run property vs style-derived property (Job 2 regression guard) ──
try {
  const probe = await probeDocxRunOverride()
  const h1 = probe.heading1StyleRuns
  const [inherited, boldOff, sized, both] = probe.runs
  console.log(
    `OVERRIDE doc: writer's Heading1 style resolved from word/styles.xml = bold ${!!h1.bold} / ${h1.size ?? null}pt; paragraph re-imported with ${probe.runs.length} run(s)`,
  )
  const checks = [
    ['no run rPr → inherits style bold + style size', !!inherited?.bold === true && inherited?.size === h1.size],
    // `!= null` is load-bearing: if the parser merged/dropped runs, `boldOff` is undefined and
    // `undefined !== true` would PASS vacuously (the guard would stop guarding).
    ['explicit <w:b w:val="0"/> beats style bold (run NOT bold)', boldOff != null && boldOff.bold !== true],
    ['explicit <w:sz w:val="40"/> beats style size (20pt, not the style size)', sized?.size === 20],
    ['explicit bold-off + explicit size together', both?.bold !== true && both?.size === 20],
  ]
  for (const [label, ok] of checks) {
    if (ok) console.log(`  PASS: ${label}`)
    else {
      findings += 1
      console.log(`  BUG (explicit run property CLOBBERED by the style): ${label}`)
    }
  }
} catch (e) {
  fail('doc explicit-override probe infrastructure', e?.message ?? String(e))
}

// ── sheet ──
try {
  const m = buildSheetFixture()
  const rt = await roundTripSheet(m)
  renderIssues('sheet', 'values, formulas, number formats, fonts/fills/borders, merges, dims', diffSheet(m, rt))
} catch (e) {
  fail('sheet round-trip infrastructure', e?.message ?? String(e))
}

// ── deck ──
try {
  const m = buildDeckFixture()
  const rt = await roundTripDeck(m)
  renderIssues('deck', 'slide count, block text, fills/lines, background ref, effects flag', diffDeck(m, rt))
} catch (e) {
  fail('deck round-trip infrastructure', e?.message ?? String(e))
}

// ── doc: link is content-level — diffDoc must surface a dropped link as FINDING (never ceiling) ──
try {
  const a = { version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'see ' }, { text: 'site', link: 'https://example.com' }] }] }
  const b = { version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'see ' }, { text: 'site' }] }] }
  const issues = diffDoc(a, b)
  const linkIssues = issues.filter((i) => i.path.endsWith('.link'))
  if (linkIssues.length !== 1) fail('doc link FINDING leg', `expected exactly one .link issue, got ${JSON.stringify(issues)}`)
  if (linkIssues[0].ceilingRef) fail('doc link FINDING leg', 'link loss must never carry ceilingRef')
  console.log('  PASS: doc link loss surfaces as FINDING (no ceiling)')
} catch (e) {
  fail('doc link FINDING leg infrastructure', e?.message ?? String(e))
}

console.log(`officeRoundTrip.selfcheck: complete (${findings} finding(s), ${ceilings} ceiling(s))`)

// Findings are reported above and must be encoded as printed warnings + commented exclusions;
// the harness never fails on a fidelity loss — only infra failure exits non-zero.
process.exit(0)
