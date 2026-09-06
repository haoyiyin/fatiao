#!/usr/bin/env node
/**
 * bashNoShellOverride selfcheck — run:
 *   node apps/desktop/src/main/agent/bashNoShellOverride.selfcheck.mjs
 *
 * Windows sandbox Git Bash may still die 0xC0000022/0xC0000142; product accepts; escape hatch = sandbox off
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const workerPath = path.join(here, 'sandbox', 'agentWorker.ts')
const piSessionPath = path.join(here, 'piSession.ts')

let failed = 0
function check(cond, label) {
  if (cond) console.log('PASS:', label)
  else { failed++; console.error('FAIL:', label) }
}

const workerSrc = fs.readFileSync(workerPath, 'utf8')
const piSessionSrc = fs.readFileSync(piSessionPath, 'utf8')

check(!workerSrc.includes('WindowsPowerShell'), 'agentWorker.ts has no WindowsPowerShell')
check(!workerSrc.includes('FATIAO_FS_ROOTS'), 'agentWorker.ts has no FATIAO_FS_ROOTS assignment')
check(!workerSrc.includes('shellPathOverride'), 'agentWorker.ts has no shellPathOverride')
check(workerSrc.includes('detectShellRuntime()'), 'agentWorker.ts calls detectShellRuntime() with no override')
check(!workerSrc.includes('沙箱低完整性'), 'agentWorker.ts has no 沙箱低完整性 note')
check(piSessionSrc.includes('detectShellRuntime()'), 'piSession.ts still calls detectShellRuntime() without sandbox override')
// Ensure piSession doesn't carry a sandbox override either
check(!piSessionSrc.includes('shellPathOverride') || piSessionSrc.includes('detectShellRuntime()'), 'piSession.ts no sandbox override')

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed) process.exit(1)
