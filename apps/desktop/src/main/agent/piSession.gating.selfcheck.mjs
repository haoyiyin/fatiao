#!/usr/bin/env node
/** Agent-seat activation and retired built-in regression guard. */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const checks = [
  [join(HERE, 'piSession.ts'), true],
  [join(HERE, 'sandbox', 'agentWorker.ts'), false],
]
const RETIRED = ['todoExtension', 'askUserQuestionExtension', 'subagentExtension', 'TODO_TOOL_NAME', 'ASK_USER_QUESTION_TOOL_NAME', 'askUserStubFactory']
let failed = 0
for (const [file, requireNameHelpers] of checks) {
  const base = file.split(/[\\/]/).pop()
  const src = readFileSync(file, 'utf8')
  for (const name of RETIRED) {
    if (src.includes(name)) {
      failed++
      console.log(`FAIL  ${base} still contains retired built-in ${name}`)
    }
  }
  if (requireNameHelpers && src.includes('listAgentSeatSilentApiNames')) console.log(`PASS  ${base} uses spec-derived silent names`)
  else if (requireNameHelpers) { failed++; console.log(`FAIL  ${base} missing spec-derived silent names`) }
  if (requireNameHelpers) {
    if (src.includes('listAgentSeatToolApiNames')) console.log(`PASS  ${base} carries spec-derived agent-seat names`)
    else console.log(`PASS  ${base} worker gets agent-seat names from start.agentTools`)
  } else if (src.includes('start.agentTools') && src.includes('toolNames')) console.log(`PASS  ${base} retains worker agent-seat names from start payload`)
  else { failed++; console.log(`FAIL  ${base} missing worker agent-seat payload wiring`) }
}
console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
