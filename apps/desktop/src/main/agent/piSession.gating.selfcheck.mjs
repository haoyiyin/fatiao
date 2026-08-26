#!/usr/bin/env node
/**
 * piSession.gating selfcheck — run:
 *   node apps/desktop/src/main/agent/piSession.gating.selfcheck.mjs
 *
 * Textual regression guard: the plugin-gated tools (todo / askUser / subagent)
 * must only be *activated* inside capabilityEnabled(...) expressions. Catches
 * the original bug (an unconditional array element, e.g. `askUserStubFactory,`)
 * and its inverse (an unconditional `factories.push(todoExtension)` with no gate).
 *
 * Reads piSession.ts + sandbox/agentWorker.ts as plain source text via fs only.
 * Legitimate non-gating appearances are exempt: import blocks (incl. multi-line
 * continuations), `name === X` guard comparisons, tool-name namesets
 * (setActiveToolsByName([...]) / new Set([...])), and the inside of a
 * defineTool({...}) factory body.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const FILES = [
  join(HERE, 'piSession.ts'),
  join(HERE, 'sandbox', 'agentWorker.ts'),
]

// Targets whose activation must be capability-gated.
const NAMES = [
  'todoExtension',
  'askUserQuestionExtension',
  'subagentExtension',
  'TODO_TOOL_NAME',
  'ASK_USER_QUESTION_TOOL_NAME',
  'askUserStubFactory',
]
// Only these are pushed under capabilityEnabled(...) — they must each be gated.
const GATED_FACTORIES = new Set([
  'todoExtension',
  'askUserQuestionExtension',
  'subagentExtension',
  'askUserStubFactory',
])

let failed = 0
const fail = (m) => {
  failed++
  console.log(`FAIL  ${m}`)
}

for (const file of FILES) {
  const base = file.split(/[\\/]/).pop()
  const lines = readFileSync(file, 'utf8').split('\n')
  let inImport = false
  let namesetDepth = 0
  let toolDefDepth = 0

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const isImport = inImport || /\bimport\b/.test(line)
    // tool-name namesets: setActiveToolsByName([...]) / new Set([...])
    if (/setActiveToolsByName\(\[|new\s+Set\(\[/.test(line)) namesetDepth++
    if (namesetDepth > 0 && line.includes(']')) namesetDepth--
    // defineTool({...}) factory body (where the gated tool's name lives)
    if (/defineTool\(/.test(line)) toolDefDepth++
    if (toolDefDepth > 0 && /\}\s*\)/.test(line)) toolDefDepth--

    for (const name of NAMES) {
      if (!line.includes(name)) continue
      const defLine = new RegExp(`\\bconst\\s+${name}\\b`).test(line)
      const safe =
        line.includes('capabilityEnabled(') ||
        isImport ||
        namesetDepth > 0 ||
        toolDefDepth > 0 ||
        defLine ||
        /name\s*===/.test(line)
      if (!safe) fail(`${base}:${i + 1} ${name} activated without capabilityEnabled()`)
    }

    // import-block tracking (multi-line aware) — updated after name checks
    if (/\bimport\b/.test(line)) inImport = true
    if (inImport && /\}\s*from\s*['"]|\bfrom\s*['"]/.test(line)) inImport = false
  }

  // Gating presence: each gated factory must be referenced on a capabilityEnabled line.
  for (const name of NAMES) {
    if (!GATED_FACTORIES.has(name)) continue
    if (!lines.some((l) => l.includes(name))) continue // name absent from this file
    const gated = lines.some((l) => l.includes(name) && l.includes('capabilityEnabled('))
    if (gated) console.log(`PASS  ${base} ${name} gated`)
    else fail(`${base} ${name} never capability-gated`)
  }
}

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
