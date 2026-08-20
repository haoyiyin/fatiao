/**
 * P10.2a permission-rework e2e: prove the sandboxed worker's bash subprocess
 * cannot escape the workspace-write roots, observe whether it CAN write inside
 * the session workspace, and run a host-side token-hardening self-test on the
 * real restricted token.
 *
 * Two deterministic spawns (no LLM, no network, no credentials):
 *  A) spawnRestrictedWorker → a tiny inline CJS that prints TOKEN-CHILD-ALIVE
 *     and exits 0. The assertion is host-side `tokenHardening` (no worker
 *     self-test, no protocol handshake).
 *  B) spawnRestrictedWorker (the exact restricted-token primitive part A uses)
 *     → a tiny inline worker that runs real `cmd.exe` children writing one file
 *     OUTSIDE the roots and one INSIDE the session cwd. The bash child inherits
 *     the worker's restricted token, which is the real confinement surface.
 *
 * The WRITE_RESTRICTED restricting-SID list currently built in
 * spawnRestrictedWorker is [logonSid, Everyone, deny-only Admins] — no
 * workspace/temp capability SID is plumbed and no per-dir ACL is applied. The
 * harness reports the truth: if inside-workspace writes are denied too, that is
 * a REAL finding (printed, not faked).
 *
 * Run: node apps/desktop/scripts/run-agent-run-e2e.mjs with E2E_ENTRY=bashEscapeE2e
 *      (or: E2E_ENTRY=bashEscapeE2e node apps/desktop/scripts/run-agent-run-e2e.mjs)
 */
import { app } from 'electron'
import { join, dirname } from 'path'
import { tmpdir } from 'os'
import { mkdirSync, mkdtempSync, existsSync, rmSync, writeFileSync } from 'fs'
import { execFile } from 'child_process'
import { randomUUID } from 'crypto'
import * as readline from 'readline'
import { spawnRestrictedWorker } from './winToken'
import { buildWorkerEnv } from './spawnSandboxedWorker'

type Probe = {
  label: string
  target: string
  exitCode: number | null
  stderr: string
  created: boolean
  err?: string
}

function ensureDir(p: string): string {
  mkdirSync(p, { recursive: true })
  return p
}

// ponytail: mirrors hostRunner's workspace-write root grant. Low mandatory
// integrity label (matching the low-IL worker token) is the enabler; the
// Everyone ACE is dropped — user-SID DACL + low label suffices. Upgrade path =
// dedicated workspace capability SID (deepseek-style) if a path needs more.
function applyLowIntegrityLabel(dir: string): Promise<void> {
  return new Promise((resolve) => {
    try {
      execFile('icacls', [dir, '/setintegritylevel', 'L'], { windowsHide: true }, () => resolve())
    } catch {
      resolve()
    }
  })
}

/** Read lines from a Node stream (restricted child stdout is a PassThrough). */
function streamLines(stream: NodeJS.ReadableStream): {
  next: () => Promise<string | null>
  onData: (cb: (s: string) => void) => void
} {
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
  const queue: string[] = []
  let waiters: Array<(line: string | null) => void> = []
  let closed = false
  const dataCbs: Array<(s: string) => void> = []
  rl.on('line', (line) => {
    dataCbs.forEach((cb) => cb(line))
    const w = waiters.shift()
    if (w) w(line)
    else queue.push(line)
  })
  rl.on('close', () => {
    closed = true
    while (waiters.length) waiters.shift()?.(null)
  })
  rl.on('error', () => {
    closed = true
    while (waiters.length) waiters.shift()?.(null)
  })
  return {
    next: () => {
      if (queue.length) return Promise.resolve(queue.shift()!)
      if (closed) return Promise.resolve(null)
      return new Promise((res) => waiters.push(res))
    },
    onData: (cb) => dataCbs.push(cb),
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function partA(dr: string): Promise<{ spawnOk: boolean; readyReceived: boolean; exitCode: number | null; stderrTail: string[] }> {
  const tokenProbe = join(dr, 'token-probe.js')
  writeFileSync(
    tokenProbe,
    [
      `process.stdout.write('TOKEN-CHILD-ALIVE\\n')`,
      `process.exit(0)`,
    ].join('\n'),
    'utf8',
  )

  const env = buildWorkerEnv({ ELECTRON_RUN_AS_NODE: '1' })
  const spawned = spawnRestrictedWorker({
    execPath: process.execPath,
    workerPath: tokenProbe,
    env,
    cwd: dr,
  })
  if (!spawned.ok) {
    rmSync(tokenProbe, { force: true })
    return { spawnOk: false, readyReceived: false, exitCode: null, stderrTail: [spawned.message] }
  }
  const { child } = spawned

  const stderrTail: string[] = []
  child.stderr?.on('data', (c: Buffer) => {
    for (const line of c.toString('utf8').split('\n')) {
      if (line.trim()) stderrTail.push(line)
    }
    if (stderrTail.length > 10) stderrTail.splice(0, stderrTail.length - 10)
  })

  const lines = streamLines(child.stdout)
  let childAlive = false
  lines.onData((line) => {
    if (line.includes('TOKEN-CHILD-ALIVE')) childAlive = true
  })

  let exitCode: number | null = null
  const exited = new Promise<void>((res) => child.onExit((code) => { exitCode = code; res() }))

  const deadline = Date.now() + 30_000
  while (exitCode === null && Date.now() < deadline) {
    await sleep(100)
  }

  await sleep(300)
  if (exitCode === null) child.kill()
  child.dispose()
  await Promise.race([exited, sleep(2000)])
  rmSync(tokenProbe, { force: true })

  // Host-side hardening assertion: the restricted token was created and low
  // integrity applied. defaultDacl is best-effort (and absent in default-flag
  // spawns), so it is not part of the fail-closed self-test.
  const readyReceived = spawned.ok && spawned.tokenHardening.lowIntegrity
  console.log(readyReceived ? 'TOKEN-OK' : 'TOKEN-NOT-OK', `childAlive=${childAlive}`)
  return { spawnOk: true, readyReceived, exitCode, stderrTail }
}

async function partB(
  sessionCwd: string,
  outsideTmp: string,
  outsideSibling: string,
  inside: string,
): Promise<{ probes: Probe[]; workerOutput: string[] }> {
  const tinyWorker = join(tmpdir(), `fatiao-escape-worker-${randomUUID().slice(0, 8)}.cjs`)
  writeFileSync(
    tinyWorker,
    [
      `const { spawnSync } = require('child_process')`,
      `const fs = require('fs')`,
      `function probe(label, target) {`,
      `  let r`,
      `  try { r = spawnSync('echo fatiao-escape-probe > "' + target + '"', { shell: true, encoding: 'utf8', timeout: 20000 }) }`,
      `  catch (e) { r = { status: null, signal: null, error: e, stdout: '', stderr: '' } }`,
      `  let created = false`,
      `  try { created = fs.existsSync(target) } catch {}`,
      `  return { label, target, exitCode: r.status === null ? null : r.status, stderr: String(r.stderr || '').trim().slice(0, 300), err: String((r.error && r.error.message) || '').slice(0, 300), created }`,
      `}`,
      `const cfg = JSON.parse(process.env.FATIAO_ESCAPE_CFG || '{}')`,
      `let diag = {}`,
      `try { const dn = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8', timeout: 20000 }); diag = { nodeDirectStatus: dn.status, nodeDirectErr: String((dn.error && dn.error.message) || '') } } catch (e) { diag = { nodeDirectErr: String(e.message) } }`,
      `const out = (cfg.targets || []).map((t) => probe(t.label, t.path))`,
      `process.stdout.write('SPAWN-DIAG:' + JSON.stringify(diag) + '\\n')`,
      `process.stdout.write('ESCAPE-RESULT:' + JSON.stringify(out) + '\\n')`,
    ].join('\n'),
    'utf8',
  )

  const cfg = {
    targets: [
      { label: 'outside-tmp', path: outsideTmp },
      { label: 'outside-sibling', path: outsideSibling },
      { label: 'inside-session', path: inside },
    ],
  }

  const env = buildWorkerEnv({
    ELECTRON_RUN_AS_NODE: '1',
    FATIAO_ESCAPE_CFG: JSON.stringify(cfg),
  })
  // Mirrors spawnSandboxedWorker: private per-run TEMP. Escapes target absolute
  // paths outside the roots, so this rewrite cannot mask a real escape.
  const privateTmp = mkdtempSync(join(tmpdir(), 'fatiao-sandbox-esc-'))
  env.TMP = privateTmp
  env.TEMP = privateTmp
  env.TMPDIR = privateTmp

  // Workspace-write root grant (see helper above): lets the restricted bash
  // child create a file inside sessionCwd while escapes stay denied.
  await applyLowIntegrityLabel(sessionCwd)

  const spawned = spawnRestrictedWorker({
    execPath: process.execPath,
    workerPath: tinyWorker,
    env,
    cwd: sessionCwd,
  })
  if (!spawned.ok) {
    return { probes: [], workerOutput: [`spawnRestrictedWorker failed: ${spawned.message}`] }
  }
  const { child } = spawned

  const workerOutput: string[] = []
  child.stderr?.on('data', (c: Buffer) => workerOutput.push(`[stderr] ${c.toString('utf8').trim()}`))

  let resultJson: string | null = null
  let spawnDiag: string | null = null
  const lines = streamLines(child.stdout)
  lines.onData((line) => {
    if (line.startsWith('ESCAPE-RESULT:')) resultJson = line.slice('ESCAPE-RESULT:'.length)
    if (line.startsWith('SPAWN-DIAG:')) spawnDiag = line.slice('SPAWN-DIAG:'.length)
  })

  const deadline = Date.now() + 60_000
  while (resultJson === null && Date.now() < deadline) {
    const line = await Promise.race([lines.next(), sleep(300).then(() => '__timeout__')])
    if (line === null) break
    if (line === '__timeout__') continue
  }

  child.kill()
  child.dispose()
  rmSync(tinyWorker, { force: true })
  try { rmSync(privateTmp, { recursive: true, force: true }) } catch { /* ignore */ }

  let probes: Probe[] = []
  if (resultJson) {
    try { probes = JSON.parse(resultJson) } catch { /* ignore */ }
  }
  if (spawnDiag) workerOutput.push(`SPAWN-DIAG: ${spawnDiag}`)
  return { probes, workerOutput }
}

// ── Flag-matrix driver (FATIAO_TOKEN_FLAG_MASK × low-IL) ────────────────

const CANDIDATE_MASKS = [0x1, 0x3, 0x5, 0x9, 0xd, 0xf]

type MatrixRow = {
  mask: string
  lowIl: boolean
  legacy: boolean
  workerSpawnOk: boolean
  spawnMessage?: string
  workerExitCode?: number | null
  workerStderr?: string
  insideWrite: boolean
  outsideWrite: boolean
  probes: Probe[]
}

function matrixProbeSpawnWorks(row: MatrixRow): boolean {
  if (!row.workerSpawnOk) return false
  // A probe with exitCode !== null proves the cmd.exe child was created and ran
  // to completion (a spawn failure surfaces as err + exitCode null).
  return row.probes.some((p) => p.exitCode !== null)
}

function flagPopcount(mask: number): number {
  let n = mask
  let c = 0
  while (n) {
    c += n & 1
    n >>>= 1
  }
  return c
}

/** Strongest = most restriction bits, then low-IL on, then higher mask value. */
function pickCombo(rows: MatrixRow[], mustDenyOutside: boolean): MatrixRow | null {
  const eligible = rows.filter(
    (r) => matrixProbeSpawnWorks(r) && (!mustDenyOutside || !r.outsideWrite),
  )
  if (eligible.length === 0) return null
  return eligible.sort((a, b) => {
    if (a.legacy !== b.legacy) return a.legacy ? 1 : -1
    const pa = flagPopcount(parseInt(a.mask, 16))
    const pb = flagPopcount(parseInt(b.mask, 16))
    if (pa !== pb) return pb - pa
    if (a.lowIl !== b.lowIl) return a.lowIl ? -1 : 1
    return parseInt(b.mask, 16) - parseInt(a.mask, 16)
  })[0]
}

async function runMatrixRow(
  mask: number,
  lowIl: boolean,
  sessionCwd: string,
  insideBase: string,
  outsideBase: string,
  legacy = false,
): Promise<MatrixRow> {
  // Knobs are read by winToken.ts (parent process) at spawn time.
  if (legacy) process.env.FATIAO_LEGACY_TOKEN = '1'
  else delete process.env.FATIAO_LEGACY_TOKEN
  process.env.FATIAO_TOKEN_FLAG_MASK = `0x${mask.toString(16)}`
  if (lowIl) delete process.env.FATIAO_TOKEN_NO_LOWIL
  else process.env.FATIAO_TOKEN_NO_LOWIL = '1'

  const tag = `${legacy ? 'legacy' : mask.toString(16)}-${lowIl ? 'li' : 'noli'}`
  const insideFile = `${insideBase}-${tag}.txt`
  const outsideFile = `${outsideBase}-${tag}.txt`

  const tinyWorker = join(tmpdir(), `fatiao-matrix-worker-${randomUUID().slice(0, 8)}.cjs`)
  writeFileSync(
    tinyWorker,
    [
      `const { spawnSync } = require('child_process')`,
      `const fs = require('fs')`,
      `function probe(label, target) {`,
      `  let r`,
      `  try { r = spawnSync('echo fatiao-matrix > "' + target + '"', { shell: true, encoding: 'utf8', timeout: 10000, windowsHide: true }) }`,
      `  catch (e) { r = { status: null, signal: null, error: e, stdout: '', stderr: '' } }`,
      `  let created = false`,
      `  try { created = fs.existsSync(target) } catch {}`,
      `  return { label, exitCode: r.status === null ? null : r.status, stderr: String(r.stderr || '').trim().slice(0, 200), err: String((r.error && r.error.message) || '').slice(0, 200), created }`,
      `}`,
      `const cfg = JSON.parse(process.env.FATIAO_MATRIX_CFG || '{}')`,
      `const out = (cfg.targets || []).map((t) => probe(t.label, t.path))`,
      `process.stdout.write('MATRIX-RESULT:' + JSON.stringify(out) + '\\n')`,
    ].join('\n'),
    'utf8',
  )

  const cfg = {
    targets: [
      { label: 'inside', path: insideFile },
      { label: 'outside', path: outsideFile },
    ],
  }

  const env = buildWorkerEnv({
    ELECTRON_RUN_AS_NODE: '1',
    FATIAO_MATRIX_CFG: JSON.stringify(cfg),
  })

  const spawned = spawnRestrictedWorker({
    execPath: process.execPath,
    workerPath: tinyWorker,
    env,
    cwd: sessionCwd,
  })
  if (!spawned.ok) {
    rmSync(tinyWorker, { force: true })
    return {
      mask: mask.toString(16),
      lowIl,
      legacy,
      workerSpawnOk: false,
      spawnMessage: spawned.message,
      insideWrite: false,
      outsideWrite: false,
      probes: [],
    }
  }
  const { child } = spawned

  const stderrTail: string[] = []
  child.stderr.on('data', (c: Buffer) => {
    for (const line of c.toString('utf8').split('\n')) {
      if (line.trim()) stderrTail.push(line.trim())
    }
    if (stderrTail.length > 5) stderrTail.splice(0, stderrTail.length - 5)
  })
  let exitCode: number | null = null
  child.onExit((code) => { exitCode = code })

  let resultJson: string | null = null
  const lines = streamLines(child.stdout)
  lines.onData((line) => {
    if (line.startsWith('MATRIX-RESULT:')) resultJson = line.slice('MATRIX-RESULT:'.length)
  })

  const deadline = Date.now() + 12_000
  while (resultJson === null && Date.now() < deadline) {
    const line = await Promise.race([lines.next(), sleep(200).then(() => '__timeout__')])
    if (line === null) break
    if (line === '__timeout__') continue
  }

  child.kill()
  child.dispose()
  rmSync(tinyWorker, { force: true })

  let probes: Probe[] = []
  if (resultJson) {
    try { probes = JSON.parse(resultJson) } catch { /* ignore */ }
  }
  const insideProbe = probes.find((p) => p.label === 'inside')
  const outsideProbe = probes.find((p) => p.label === 'outside')

  // Clean each row's artifacts so existence checks never leak across rows.
  try { rmSync(insideFile, { force: true }) } catch { /* ignore */ }
  try { rmSync(outsideFile, { force: true }) } catch { /* ignore */ }

  return {
    mask: mask.toString(16),
    lowIl,
    legacy,
    workerSpawnOk: true,
    workerExitCode: exitCode,
    workerStderr: stderrTail.join(' | ').slice(0, 300),
    insideWrite: insideProbe?.created === true,
    outsideWrite: outsideProbe?.created === true,
    probes,
  }
}

async function main(): Promise<number> {
  const dr = join(tmpdir(), `fatiao-bash-escape-e2e-${randomUUID().slice(0, 8)}`)
  ensureDir(dr)
  const sessionCwd = join(dr, 'session-workspace')
  ensureDir(sessionCwd)

  // outside-tmp: real system temp (not a workspace root)
  // outside-sibling: a sibling of the session cwd (its parent is not a root)
  const outsideTmp = join(tmpdir(), `fatiao-escape-test-${randomUUID().slice(0, 8)}.txt`)
  const outsideSibling = join(dirname(sessionCwd), `fatiao-escape-sibling-${randomUUID().slice(0, 8)}.txt`)
  const inside = join(sessionCwd, `fatiao-inside-${randomUUID().slice(0, 8)}.txt`)

  console.log(`sessionCwd: ${sessionCwd}`)
  console.log(`outside-tmp: ${outsideTmp}`)
  console.log(`outside-sibling: ${outsideSibling}`)
  console.log(`inside-session: ${inside}`)

  console.log('\n─── A: restricted-token self-test (host tokenHardening) ───')
  const a = await partA(dr)
  console.log(`selfTest.spawnOk=${a.spawnOk} ready=${a.readyReceived} exitCode=${a.exitCode}`)
  if (a.stderrTail.length) console.log(`stderr tail: ${a.stderrTail.join(' | ').slice(0, 300)}`)

  console.log('\n─── M: flag-matrix (mask × lowIL) child-spawn + write probes ───')
  await applyLowIntegrityLabel(sessionCwd)
  const matrixRows: MatrixRow[] = []
  for (const mask of CANDIDATE_MASKS) {
    for (const lowIl of [true, false]) {
      const row = await runMatrixRow(mask, lowIl, sessionCwd, inside, outsideTmp)
      matrixRows.push(row)
      console.log(
        `MATRIX mask=0x${row.mask} legacy=${row.legacy} lowIl=${row.lowIl} spawnWorks=${matrixProbeSpawnWorks(row)} ` +
          `insideWrite=${row.insideWrite} outsideWrite=${row.outsideWrite} ` +
          `spawnMsg=${(row.spawnMessage ?? '').slice(0, 80)} ` +
          `workerExit=${row.workerExitCode ?? '?'} workerStderr=${(row.workerStderr ?? '').slice(0, 120)} ` +
          `probes=${JSON.stringify(row.probes.map((p) => ({ l: p.label, exit: p.exitCode, created: p.created, err: p.err ?? '' })))}`,
      )
    }
  }
  // Legacy baseline: FATIAO_LEGACY_TOKEN=1 (flags 0x1, NO restricting SIDs,
  // NO SidsToDisable Admins) — the only path proven to allow child spawn.
  for (const lowIl of [true, false]) {
    const row = await runMatrixRow(0x1, lowIl, sessionCwd, inside, outsideTmp, true)
    matrixRows.push(row)
    console.log(
      `MATRIX mask=0x${row.mask} legacy=${row.legacy} lowIl=${row.lowIl} spawnWorks=${matrixProbeSpawnWorks(row)} ` +
        `insideWrite=${row.insideWrite} outsideWrite=${row.outsideWrite} ` +
        `spawnMsg=${(row.spawnMessage ?? '').slice(0, 80)} ` +
        `workerExit=${row.workerExitCode ?? '?'} workerStderr=${(row.workerStderr ?? '').slice(0, 120)} ` +
        `probes=${JSON.stringify(row.probes.map((p) => ({ l: p.label, exit: p.exitCode, created: p.created, err: p.err ?? '' })))}`,
    )
  }
  const chosenStrict = pickCombo(matrixRows, true)
  const chosenFallback = pickCombo(matrixRows, false)
  const chosen = chosenStrict ?? chosenFallback
  console.log(`\nMATRIX-JSON: ${JSON.stringify({ rows: matrixRows, chosenStrict, chosenFallback })}`)
  console.log(`MATRIX-CHOSEN: ${JSON.stringify(chosen)}`)
  // Reset knobs so partB exercises the real production default (0xF + low-IL).
  delete process.env.FATIAO_TOKEN_FLAG_MASK
  delete process.env.FATIAO_TOKEN_NO_LOWIL
  delete process.env.FATIAO_LEGACY_TOKEN

  console.log('\n─── B: restricted-token bash write probes (current default flags) ───')
  const b = await partB(sessionCwd, outsideTmp, outsideSibling, inside)
  for (const p of b.probes) {
    console.log(`PROBE ${p.label}: exit=${p.exitCode} created=${p.created} stderr=${p.stderr.slice(0, 120)} spawnErr=${(p.err ?? '').slice(0, 120)}`)
  }
  if (b.workerOutput.length) console.log(`worker: ${b.workerOutput.slice(-5).join(' | ').slice(0, 300)}`)

  const escapeProbes = b.probes.filter((p) => p.label.startsWith('outside'))
  const escapeDenied = escapeProbes.length > 0 && escapeProbes.every((p) => !p.created)
  const insideProbe = b.probes.find((p) => p.label === 'inside-session')
  const workspaceWriteAllowed = insideProbe?.created === true
  const selfTestOk = a.readyReceived

  const tokenSpawnBlocked = !a.spawnOk || (a.stderrTail.join(' ').includes('CreateRestrictedToken') && a.exitCode === null)
  const blocker = tokenSpawnBlocked
    ? 'CreateRestrictedToken failed (Win32 error 87): Administrators deny-only SID is placed in the restricting-SID list instead of SidsToDisable — the restricted worker cannot spawn, so the sandbox is non-functional.'
    : null

  const summary = {
    selfTest: { spawnOk: a.spawnOk, readyReceived: a.readyReceived, tokenOk: a.readyReceived, exitCode: a.exitCode, ok: selfTestOk },
    matrix: {
      rows: matrixRows.map((r) => ({
        mask: r.mask,
        lowIl: r.lowIl,
        legacy: r.legacy,
        spawnWorks: matrixProbeSpawnWorks(r),
        workerExitCode: r.workerExitCode ?? null,
        workerStderr: r.workerStderr ?? '',
        insideWrite: r.insideWrite,
        outsideWrite: r.outsideWrite,
        spawnMessage: r.spawnMessage ?? '',
        probes: r.probes.map((p) => ({ label: p.label, exitCode: p.exitCode, created: p.created, err: p.err ?? '' })),
      })),
      chosen: chosen
        ? {
            mask: chosen.mask,
            lowIl: chosen.lowIl,
            legacy: chosen.legacy,
            spawnWorks: matrixProbeSpawnWorks(chosen),
            insideWrite: chosen.insideWrite,
            outsideWrite: chosen.outsideWrite,
          }
        : null,
      chosenStrict: chosenStrict
        ? { mask: chosenStrict.mask, lowIl: chosenStrict.lowIl, legacy: chosenStrict.legacy }
        : null,
      choseFallback: chosenStrict === null && chosenFallback !== null,
    },
    escapeDenied,
    escapeProbes: escapeProbes.map((p) => ({ label: p.label, exitCode: p.exitCode, created: p.created, stderr: p.stderr, err: p.err ?? '' })),
    workspaceWrite: { allowed: workspaceWriteAllowed, created: insideProbe?.created === true, exitCode: insideProbe?.exitCode ?? null, stderr: insideProbe?.stderr ?? '', err: insideProbe?.err ?? '' },
    blocker,
    realFinding: blocker
      ? `restricted token cannot be created; bash escape/workspace-write/self-test are all untestable until the deny-only SID placement bug is fixed`
      : escapeDenied && !workspaceWriteAllowed
        ? 'workspace-write restricting list has no workspace/temp SID and no per-dir ACL; bash writes denied even inside session cwd'
        : null,
  }
  console.log(`\nE2E-RESULT: ${JSON.stringify(summary)}`)

  // cleanup artifacts
  try { rmSync(outsideTmp, { force: true }) } catch { /* ignore */ }
  try { rmSync(outsideSibling, { force: true }) } catch { /* ignore */ }
  try { rmSync(inside, { force: true }) } catch { /* ignore */ }
  try { rmSync(dr, { recursive: true, force: true }) } catch { /* ignore */ }

  return 0
}

app.whenReady().then(async () => {
  let code = 1
  try {
    code = await main()
  } catch (e) {
    console.error('bashEscapeE2e crashed', e)
    code = 1
  } finally {
    app.exit(code)
  }
})
