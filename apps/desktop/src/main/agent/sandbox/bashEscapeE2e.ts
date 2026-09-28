/**
 * Sandbox bash e2e: prove the sandboxed worker's bash subprocess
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
 * Measured truth on the report's own Windows box (no Git Bash installed):
 * SidsToDisable=[Administrators deny-only] makes spawned cmd.exe children fail
 * to initialise with 0xC0000142 STATUS_DLL_INIT_FAILED and EMPTY stderr;
 * node.exe children still work. The same 0x1 flags WITHOUT the deny-admin entry
 * run the shell fine, allow the inside-cwd write and still deny the outside
 * write — so the write isolation is intact and the real defect is child init.
 * The product default now uses that shape (0x1 = DISABLE_MAX_PRIVILEGE, no
 * SidsToDisable); FATIAO_TOKEN_DENY_ADMIN=1 restores the deny-only entry and is
 * the mechanism-evidence baseline that reproduces the crash. WRITE_RESTRICTED
 * masks (0x9/0xd/0xf) fail spawnSync with EPERM. The harness classifies every
 * probe (ok/denied/crashed/blocked) and never blames a missing workspace/temp
 * ACL for a child-init crash.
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
import { spawnRestrictedWorker, queryProcessElevation } from './winToken'
import { detectShellRuntime } from '../shellDetect'
import { buildWorkerEnv } from './spawnSandboxedWorker'

type Probe = {
  label: string
  target: string
  exitCode: number | null
  stderr: string
  created: boolean
  err?: string
  /** Assigned by the harness after the raw worker JSON is parsed. */
  cls?: ProbeClass
}

type ProbeClass = 'ok' | 'denied' | 'crashed' | 'blocked'
type ProbeCounts = { ok: number; denied: number; crashed: number; blocked: number }

// Child-init failures (see header): 0xC0000005 / 0xC0000022 / 0xC0000142.
const CRASH_EXIT_CODES = [3221225477, 3221225506, 3221225794] as const

/** Exactly one class per probe. */
function classifyProbe(p: { exitCode: number | null; created: boolean; err?: string }): ProbeClass {
  // spawnSync(...) EPERM under WRITE_RESTRICTED masks — nothing was created.
  if (p.err && /EPERM/.test(p.err)) return 'blocked'
  if (p.exitCode !== null && (CRASH_EXIT_CODES as readonly number[]).includes(p.exitCode)) return 'crashed'
  if (p.exitCode === null && !!p.err) return 'crashed'
  if (p.exitCode === 0 && p.created) return 'ok'
  // Shell ran to completion but the write was refused (exit 1/5 + access denied).
  return 'denied'
}

function withClasses(probes: Probe[]): Probe[] {
  return probes.map((p) => ({ ...p, cls: classifyProbe(p) }))
}

function countProbes(probes: Probe[]): ProbeCounts {
  const c: ProbeCounts = { ok: 0, denied: 0, crashed: 0, blocked: 0 }
  for (const p of probes) c[p.cls ?? classifyProbe(p)]++
  return c
}

/** Accurate finding for crashed/blocked probes — never the missing-ACL story. */
function probeFinding(probes: Probe[]): string | null {
  const blocked = probes.find((p) => p.cls === 'blocked')
  if (blocked) {
    return `WRITE_RESTRICTED shell spawn is blocked (spawnSync EPERM, err=${(blocked.err ?? '').slice(0, 120)}); the shell never starts, so this is not a write-ACL problem.`
  }
  const crashed = probes.find((p) => p.cls === 'crashed')
  if (crashed) {
    const hex = crashed.exitCode !== null ? `0x${(crashed.exitCode >>> 0).toString(16).toUpperCase()}` : 'unknown'
    return (
      `restricted-token shell children cannot initialise (exit ${crashed.exitCode} = ${hex}, stderr ${crashed.stderr ? 'non-empty' : 'EMPTY'}); ` +
      `this is a child-process init failure, not a missing workspace/temp ACL.`
    )
  }
  return null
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

// ── Environment block (printed before any probe) ───────────────────────

/** Usual Git for Windows install locations (the product bash tool needs one). */
const GIT_BASH_CANDIDATES = [
  'C:\\Program Files\\Git\\bin\\bash.exe',
  'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
]

type EnvBlock = {
  platform: NodeJS.Platform
  hostElevated: boolean | null
  shellPath: string | null
  shellSource: string
  shellNote: string
  gitBashFound: string | null
  gitBashCandidates: string[]
  noGitBashNote: string
}

function collectEnvironment(): EnvBlock {
  let hostElevated: boolean | null = null
  try {
    hostElevated = queryProcessElevation()
  } catch {
    /* non-win32 / koffi unavailable */
  }
  let shell: ReturnType<typeof detectShellRuntime>
  try {
    shell = detectShellRuntime()
  } catch {
    shell = { platform: process.platform, arch: process.arch, shellPath: null, shellSource: 'none', note: 'detectShellRuntime threw' }
  }
  const gitBashFound = GIT_BASH_CANDIDATES.find((p) => existsSync(p)) ?? null
  return {
    platform: process.platform,
    hostElevated,
    shellPath: shell.shellPath,
    shellSource: shell.shellSource,
    shellNote: shell.note,
    gitBashFound,
    gitBashCandidates: GIT_BASH_CANDIDATES,
    noGitBashNote:
      'With no Git Bash installed, the production bash tool does not run commands: pi getShellConfig() throws "No bash shell found. Install Git for Windows" on win32. The cmd.exe fallback below only exists inside bashGuard.',
  }
}

function printEnvironment(env: EnvBlock): void {
  console.log('\n─── ENVIRONMENT ───')
  console.log(`platform=${env.platform} hostElevated=${env.hostElevated === null ? 'unknown' : env.hostElevated}`)
  console.log(`shell: path=${env.shellPath ?? 'null'} source=${env.shellSource}`)
  console.log(`shell note: ${env.shellNote}`)
  console.log(`git-bash: found=${env.gitBashFound ?? 'none'} candidates=${env.gitBashCandidates.join(', ')}`)
  console.log(`git-bash note: ${env.noGitBashNote}`)
}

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
    try { probes = withClasses(JSON.parse(resultJson) as Probe[]) } catch { /* ignore */ }
  }
  if (spawnDiag) workerOutput.push(`SPAWN-DIAG: ${spawnDiag}`)
  return { probes, workerOutput }
}

// ── Flag-matrix driver (FATIAO_TOKEN_FLAG_MASK × low-IL) ────────────────

const CANDIDATE_MASKS = [0x1, 0x3, 0x5, 0x9, 0xd, 0xf]

type MatrixRow = {
  mask: string
  lowIl: boolean
  denyAdmin: boolean
  workerSpawnOk: boolean
  spawnMessage?: string
  workerExitCode?: number | null
  workerStderr?: string
  insideWrite: boolean
  outsideWrite: boolean
  probeClasses: ProbeCounts
  finding: string | null
  probes: Probe[]
}

function matrixProbeSpawnWorks(row: MatrixRow): boolean {
  if (!row.workerSpawnOk) return false
  // A probe classified ok/denied proves a cmd.exe child was created and ran to
  // completion. crashed (child init failure) and blocked (spawnSync EPERM) mean
  // the shell never actually ran.
  return row.probes.some((p) => (p.cls ?? classifyProbe(p)) === 'ok' || (p.cls ?? classifyProbe(p)) === 'denied')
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
    if (a.denyAdmin !== b.denyAdmin) return a.denyAdmin ? 1 : -1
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
  denyAdmin = false,
): Promise<MatrixRow> {
  // Knobs are read by winToken.ts (parent process) at spawn time.
  if (denyAdmin) process.env.FATIAO_TOKEN_DENY_ADMIN = '1'
  else delete process.env.FATIAO_TOKEN_DENY_ADMIN
  process.env.FATIAO_TOKEN_FLAG_MASK = `0x${mask.toString(16)}`
  if (lowIl) delete process.env.FATIAO_TOKEN_NO_LOWIL
  else process.env.FATIAO_TOKEN_NO_LOWIL = '1'

  const tag = `${denyAdmin ? 'deny-admin' : mask.toString(16)}-${lowIl ? 'li' : 'noli'}`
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
      denyAdmin,
      workerSpawnOk: false,
      spawnMessage: spawned.message,
      insideWrite: false,
      outsideWrite: false,
      probeClasses: { ok: 0, denied: 0, crashed: 0, blocked: 0 },
      finding: null,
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
    try { probes = withClasses(JSON.parse(resultJson) as Probe[]) } catch { /* ignore */ }
  }
  const insideProbe = probes.find((p) => p.label === 'inside')
  const outsideProbe = probes.find((p) => p.label === 'outside')

  // Clean each row's artifacts so existence checks never leak across rows.
  try { rmSync(insideFile, { force: true }) } catch { /* ignore */ }
  try { rmSync(outsideFile, { force: true }) } catch { /* ignore */ }

  return {
    mask: mask.toString(16),
    lowIl,
    denyAdmin,
    workerSpawnOk: true,
    workerExitCode: exitCode,
    workerStderr: stderrTail.join(' | ').slice(0, 300),
    insideWrite: insideProbe?.created === true,
    outsideWrite: outsideProbe?.created === true,
    probeClasses: countProbes(probes),
    finding: probeFinding(probes),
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

  const environment = collectEnvironment()
  printEnvironment(environment)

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
        `MATRIX mask=0x${row.mask} denyAdmin=${row.denyAdmin} lowIl=${row.lowIl} spawnWorks=${matrixProbeSpawnWorks(row)} ` +
          `insideWrite=${row.insideWrite} outsideWrite=${row.outsideWrite} ` +
          `probeClasses=${JSON.stringify(row.probeClasses)} ` +
          `finding=${(row.finding ?? '').slice(0, 120)} ` +
          `spawnMsg=${(row.spawnMessage ?? '').slice(0, 80)} ` +
          `workerExit=${row.workerExitCode ?? '?'} workerStderr=${(row.workerStderr ?? '').slice(0, 120)} ` +
          `probes=${JSON.stringify(row.probes.map((p) => ({ l: p.label, exit: p.exitCode, created: p.created, cls: p.cls, err: p.err ?? '' })))}`,
      )
    }
  }
  // Deny-admin baseline (mechanism evidence): FATIAO_TOKEN_DENY_ADMIN=1 (flags
  // 0x1 + SidsToDisable=[Administrators deny-only]). On the affected x64 box
  // this A/B row reproduces the child-init crash; the same flags without the
  // entry are now the product default and run the shell fine with write
  // isolation intact (inside write allowed, outside write denied).
  for (const lowIl of [true, false]) {
    const row = await runMatrixRow(0x1, lowIl, sessionCwd, inside, outsideTmp, true)
    matrixRows.push(row)
    console.log(
      `MATRIX mask=0x${row.mask} denyAdmin=${row.denyAdmin} lowIl=${row.lowIl} spawnWorks=${matrixProbeSpawnWorks(row)} ` +
        `insideWrite=${row.insideWrite} outsideWrite=${row.outsideWrite} ` +
        `probeClasses=${JSON.stringify(row.probeClasses)} ` +
        `finding=${(row.finding ?? '').slice(0, 120)} ` +
        `spawnMsg=${(row.spawnMessage ?? '').slice(0, 80)} ` +
        `workerExit=${row.workerExitCode ?? '?'} workerStderr=${(row.workerStderr ?? '').slice(0, 120)} ` +
        `probes=${JSON.stringify(row.probes.map((p) => ({ l: p.label, exit: p.exitCode, created: p.created, cls: p.cls, err: p.err ?? '' })))}`,
    )
  }
  const chosenStrict = pickCombo(matrixRows, true)
  const chosenFallback = pickCombo(matrixRows, false)
  const chosen = chosenStrict ?? chosenFallback
  console.log(`\nMATRIX-JSON: ${JSON.stringify({ rows: matrixRows, chosenStrict, chosenFallback })}`)
  console.log(`MATRIX-CHOSEN: ${JSON.stringify(chosen)}`)
  // Reset knobs so partB exercises the real production default (0x1 =
  // DISABLE_MAX_PRIVILEGE, no SidsToDisable).
  delete process.env.FATIAO_TOKEN_FLAG_MASK
  delete process.env.FATIAO_TOKEN_NO_LOWIL
  delete process.env.FATIAO_TOKEN_DENY_ADMIN

  console.log('\n─── B: restricted-token bash write probes (production default 0x1, no SidsToDisable) ───')
  const b = await partB(sessionCwd, outsideTmp, outsideSibling, inside)
  for (const p of b.probes) {
    console.log(`PROBE ${p.label}: class=${p.cls} exit=${p.exitCode} created=${p.created} stderr=${p.stderr.slice(0, 120)} spawnErr=${(p.err ?? '').slice(0, 120)}`)
  }
  if (b.workerOutput.length) console.log(`worker: ${b.workerOutput.slice(-5).join(' | ').slice(0, 300)}`)

  const escapeProbes = b.probes.filter((p) => p.label.startsWith('outside'))
  const escapeDenied = escapeProbes.length > 0 && escapeProbes.every((p) => !p.created)
  const insideProbe = b.probes.find((p) => p.label === 'inside-session')
  const bProbeClasses = countProbes(b.probes)
  const insideDeniedRuns = insideProbe?.cls === 'denied'
  // A/B mechanism evidence: deny-admin rows are the baseline that reproduces
  // the child-init crash; default rows (no entry) show the shell running with
  // write isolation intact (inside write succeeds, outside denied).
  const denyAdminProof = matrixRows.filter((r) => r.denyAdmin)
  const denyAdminCrashProof = denyAdminProof.filter((r) => r.probeClasses.crashed > 0)
  const defaultProof = matrixRows.filter((r) => !r.denyAdmin && r.insideWrite && !r.outsideWrite)
  const crashFindingBase = probeFinding(b.probes)
  // realFinding must name the measured mechanism evidence when reporting a
  // child-init crash: the deny-admin A/B row reproducing it + default rows
  // running with write isolation intact.
  const crashFinding = crashFindingBase
    ? `${crashFindingBase}${
        denyAdminCrashProof.length
          ? ' Deny-admin A/B row (FATIAO_TOKEN_DENY_ADMIN=1) reproduces the same crash.'
          : ''
      }${
        defaultProof.length
          ? ` Default rows (no deny-admin entry) run the same probes with insideWrite=${defaultProof[0].insideWrite} / outsideWrite=${defaultProof[0].outsideWrite}, so write isolation is intact.`
          : ''
      }`
    : null
  const workspaceWriteAllowed = insideProbe?.created === true
  const selfTestOk = a.readyReceived

  const tokenSpawnBlocked = !a.spawnOk || (a.stderrTail.join(' ').includes('CreateRestrictedToken') && a.exitCode === null)
  const blocker = tokenSpawnBlocked
    ? 'CreateRestrictedToken/spawn failed — the restricted worker cannot start, so the sandbox is non-functional. If FATIAO_TOKEN_DENY_ADMIN=1 is set, unset it first (that A/B switch re-adds the Administrators deny-only entry); otherwise read spawnMessage/stderrTail for the raw Win32 error.'
    : null

  const summary = {
    environment,
    selfTest: { spawnOk: a.spawnOk, readyReceived: a.readyReceived, tokenOk: a.readyReceived, exitCode: a.exitCode, ok: selfTestOk },
    matrix: {
      rows: matrixRows.map((r) => ({
        mask: r.mask,
        lowIl: r.lowIl,
        denyAdmin: r.denyAdmin,
        spawnWorks: matrixProbeSpawnWorks(r),
        workerExitCode: r.workerExitCode ?? null,
        workerStderr: r.workerStderr ?? '',
        insideWrite: r.insideWrite,
        outsideWrite: r.outsideWrite,
        probeClasses: r.probeClasses,
        finding: r.finding,
        spawnMessage: r.spawnMessage ?? '',
        probes: r.probes.map((p) => ({ label: p.label, exitCode: p.exitCode, created: p.created, class: p.cls, err: p.err ?? '' })),
      })),
      chosen: chosen
        ? {
            mask: chosen.mask,
            lowIl: chosen.lowIl,
            denyAdmin: chosen.denyAdmin,
            spawnWorks: matrixProbeSpawnWorks(chosen),
            insideWrite: chosen.insideWrite,
            outsideWrite: chosen.outsideWrite,
          }
        : null,
      chosenStrict: chosenStrict
        ? { mask: chosenStrict.mask, lowIl: chosenStrict.lowIl, denyAdmin: chosenStrict.denyAdmin }
        : null,
      choseFallback: chosenStrict === null && chosenFallback !== null,
    },
    escapeDenied,
    escapeProbes: escapeProbes.map((p) => ({ label: p.label, exitCode: p.exitCode, created: p.created, class: p.cls, stderr: p.stderr, err: p.err ?? '' })),
    probeClasses: bProbeClasses,
    workspaceWrite: { allowed: workspaceWriteAllowed, created: insideProbe?.created === true, class: insideProbe?.cls ?? null, exitCode: insideProbe?.exitCode ?? null, stderr: insideProbe?.stderr ?? '', err: insideProbe?.err ?? '' },
    mechanismEvidence: denyAdminProof.map((r) => ({
      mask: r.mask,
      lowIl: r.lowIl,
      insideWrite: r.insideWrite,
      outsideWrite: r.outsideWrite,
      probeClasses: r.probeClasses,
    })),
    blocker,
    realFinding: blocker
      ? `restricted token cannot be created; bash escape/workspace-write/self-test are all untestable until the deny-only SID placement bug is fixed`
      : crashFinding
        ? crashFinding
        : insideDeniedRuns && escapeDenied
          ? 'the shell ran but the inside-session write was denied: workspace-write has no workspace/temp SID and no per-dir ACL (bash writes denied even inside session cwd)'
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
