/**
 * autonomousGate selfcheck — run:
 *   node apps/desktop/src/main/agent/autonomousGate.selfcheck.mjs
 * (imports sibling .ts via Node typeless ESM; fake runner + fake execInCwd)
 */
import { runGatedGoal } from './autonomousGate.ts'

function assert(cond, label) {
  if (!cond) {
    console.error('FAIL:', label)
    process.exit(1)
  }
  console.log('PASS:', label)
}

// (a) gate exit 0 → ok, attempts 1
{
  let execs = 0
  const r = await runGatedGoal({
    sessionId: 's',
    goal: 'g',
    gate: { command: 'ok' },
    runOnce: async () => ({ ok: true }),
    execInCwd: async () => {
      execs++
      return { exitCode: 0, stdout: '', stderr: '' }
    },
  })
  assert(r.status === 'ok' && r.attempts === 1, 'a: exit 0 → ok, attempts 1')
  assert(execs === 1, 'a: gate ran once')
}

// (b) gate always fails, output changes, runner keeps "fixing" → gate_failed at maxRetries+1
{
  let n = 0
  const r = await runGatedGoal({
    sessionId: 's',
    goal: 'g',
    gate: { command: 'fail', maxRetries: 2 },
    runOnce: async () => ({ ok: true }),
    execInCwd: async () => {
      n++
      return { exitCode: 1, stdout: `out${n}`, stderr: '' }
    },
  })
  assert(r.status === 'gate_failed', 'b: gate_failed')
  assert(r.attempts === 3, 'b: attempts === maxRetries+1')
  assert(typeof r.gateOutput === 'string' && r.gateOutput.length > 0, 'b: gateOutput present')
}

// (c) unchanged gate output hash → dedup stops early
{
  const r = await runGatedGoal({
    sessionId: 's',
    goal: 'g',
    gate: { command: 'fail', maxRetries: 5 },
    runOnce: async () => ({ ok: true }),
    execInCwd: async () => ({ exitCode: 1, stdout: 'same', stderr: '' }),
  })
  assert(r.status === 'gate_failed', 'c: gate_failed')
  assert(r.attempts < 6, 'c: stops early (attempts < maxRetries+1)')
  assert(r.attempts === 2, 'c: attempts === 2')
}

// (d) runOnce fails → run_failed, gate never exec'd
{
  let execs = 0
  const r = await runGatedGoal({
    sessionId: 's',
    goal: 'g',
    gate: { command: 'x' },
    runOnce: async () => ({ ok: false, message: 'boom' }),
    execInCwd: async () => {
      execs++
      return { exitCode: 0, stdout: '', stderr: '' }
    },
  })
  assert(r.status === 'run_failed', 'd: run_failed')
  assert(execs === 0, 'd: gate never exec')
}

// (e) no gate → direct passthrough
{
  let runs = 0
  const r = await runGatedGoal({
    sessionId: 's',
    goal: 'g',
    runOnce: async () => {
      runs++
      return { ok: true }
    },
  })
  assert(r.status === 'ok' && r.attempts === 1, 'e: no gate passthrough ok')
  assert(runs === 1, 'e: runOnce called once')
}

console.log('OK autonomousGate.selfcheck')
