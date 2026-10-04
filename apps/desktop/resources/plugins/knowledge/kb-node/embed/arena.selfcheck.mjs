#!/usr/bin/env node
// kb-node/embed/arena.selfcheck.mjs — source-level regression lock for the macOS
// ONNX Runtime CPU-arena crash fix.
//
//   node apps/desktop/resources/plugins/knowledge/kb-node/embed/arena.selfcheck.mjs
//
// Why this exists: under Electron (only) ORT's CPU memory arena aborts the whole
// app with SIGTRAP inside BFCArena::Extend on the first run(). The fix is a single
// session option, `enableCpuMemArena: false`, in `InferenceSession.create(...)`.
// It is easy for a future "tidy up the session options" pass to drop that line and
// silently re-break macOS. This guard is a pure-source assertion (no native load,
// no model, any platform) that pins the option in place — and a NEGATIVE CONTROL
// proves the check actually goes red when the option is virtually removed.
//
// Evidence + real-device verification: docs/analysis/kb-macos-ort-arena.md
// (verified on the real Mac, patched pack goes SIGTRAP → full PASS).

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SOURCE_PATH = join(HERE, 'index.mjs')
const SOURCE = readFileSync(SOURCE_PATH, 'utf8')

let passed = 0
let failed = 0
function check(label, cond, detail) {
  if (cond) {
    passed++
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label, detail === undefined ? '' : `| ${String(detail)}`)
  }
}

/**
 * Brace-match the options object of the `InferenceSession.create(..., { ... })`
 * call and return its source text, or null if the call/object is missing.
 * Walking depth from just after `create(` means the object we land on is the
 * second argument (the first is the `join(...)` path expression).
 */
function extractCreateOptions(src) {
  const callAt = src.indexOf('InferenceSession.create(')
  if (callAt === -1) return null
  let depth = 0
  let open = -1
  for (let i = callAt + 'InferenceSession.create('.length; i < src.length; i++) {
    const ch = src[i]
    if (ch === '(' || ch === '[' || ch === '{') {
      if (ch === '{' && depth === 0) {
        open = i
        break
      }
      depth++
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth--
      if (depth < 0) break // first argument closed and no options object followed
    }
  }
  if (open === -1) return null
  let d = 0
  for (let i = open; i < src.length; i++) {
    const ch = src[i]
    if (ch === '{') d++
    else if (ch === '}') {
      d--
      if (d === 0) return src.slice(open, i + 1)
    }
  }
  return null
}

/** Drop line and block comments so prose can't satisfy the checks. */
function stripComments(s) {
  return s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
}

/** Inspect a source string. Returns the option flags + whether a segment was found. */
function inspect(src) {
  const segment = extractCreateOptions(src)
  if (segment === null) return { found: false }
  const code = stripComments(segment)
  return {
    found: true,
    code,
    arena: /enableCpuMemArena\s*:\s*false/.test(code),
    graphOpt: /graphOptimizationLevel\s*:\s*['"]all['"]/.test(code),
    providers: /executionProviders\s*:\s*\[\s*['"]cpu['"]\s*\]/.test(code),
    threads: /intraOpNumThreads\s*:\s*threads/.test(code),
  }
}

// ── positive: the shipped source must carry the fix ─────────────────────────
const live = inspect(SOURCE)
check('InferenceSession.create options object is present', live.found, SOURCE_PATH)
if (live.found) {
  check('options set enableCpuMemArena: false (macOS BFCArena SIGTRAP fix)', live.arena, live.code)
  check('options keep graphOptimizationLevel: "all"', live.graphOpt, live.code)
  check('options keep executionProviders: ["cpu"]', live.providers, live.code)
  check('options keep intraOpNumThreads: threads', live.threads, live.code)
}

// ── negative control: virtually delete that option line, expect a red check ──
// Removes every line carrying the option (including the explanatory comment
// mention) so the flag is genuinely gone from the options object.
const WITHOUT_ARENA = SOURCE.replace(/^.*enableCpuMemArena\s*:\s*false.*$/gm, '')
check('negative control actually altered the source', WITHOUT_ARENA !== SOURCE)
const dead = inspect(WITHOUT_ARENA)
const negativeWentRed = dead.found && dead.arena === false
check('negative control: removing the line turns the check red', negativeWentRed, dead)
// The rest of the options must survive the virtual deletion — proves the red is
// specific to the arena line and not a broken extractor.
check('negative control: extractor still sees the other options',
  dead.graphOpt === true && dead.providers === true, dead)

console.log(`\narena.selfcheck: ${passed} pass / ${failed} fail`)
process.exit(failed === 0 ? 0 : 1)
