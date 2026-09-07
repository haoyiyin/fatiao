import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, appendFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createJiti } from 'jiti'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)

const root = mkdtempSync(join(tmpdir(), 'fatiao-c2-'))
process.env['FATIAO_DATA_ROOT'] = root
process.env['FATIAO_IMPORT_ASYNC'] = '1'
process.env['FATIAO_TOOL_CANCEL'] = '1'

const { setArtifactDataRoot } = await jiti.import('./src/main/artifact/store.ts')
const { setSessionsDataRoot } = await jiti.import('./src/main/session/store.ts')
setArtifactDataRoot(root)
setSessionsDataRoot(root)

const sid = 'sess_c2_' + Date.now().toString(36)
const cwd = join(root, 'sessions', '20260907', '120000')
mkdirSync(cwd, { recursive: true })
mkdirSync(join(root, 'sessions'), { recursive: true })
writeFileSync(join(root, 'sessions', 'index.json'), JSON.stringify({
  version: 1,
  items: [{ sessionId: sid, relativeDir: '20260907/120000', createdDate: '20260907', folderName: '120000', createdAt: Date.now() }],
}))

const { withAgentSessionId, withAgentRunId } = await jiti.import('./src/main/agent/runContext.ts')
const { registerArtifactImportTools } = await jiti.import('./src/main/tools/artifactImportTools.ts')
const { invokeTool } = await jiti.import('./src/main/tools/registry.ts')
const { onImportJobDone, getImportJob, cancelImportJob, __resetImportJobsForTest } = await jiti.import('./src/main/agent/sandbox/importJobRegistry.ts')
registerArtifactImportTools()

async function invokeArtifactImport(args, runId = 'run_' + Math.random().toString(36).slice(2)) {
  return withAgentSessionId(sid, () => withAgentRunId(runId, () => invokeTool('artifact.import', args, { runId })))
}

function waitForJob(jobId, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('job timeout')), timeoutMs)
    const off = onImportJobDone((e) => {
      if (e.jobId === jobId) { clearTimeout(t); off(); resolve(e) }
    })
    // if already done
    const j = getImportJob(jobId)
    if (j && j.status !== 'running') { clearTimeout(t); off(); resolve({ jobId, status: j.status, artifactId: j.result?.id }) }
  })
}

function readDiag() {
  try {
    const candidates = [join(root, 'logs', 'agent-diag.jsonl'), join(root, 'agent', 'diag.jsonl')]
    for (const p of candidates) {
      if (existsSync(p)) return readFileSync(p, 'utf8')
    }
    return ''
  } catch { return '' }
}

// prepare files
const f1 = join(cwd, 'hello.md')
writeFileSync(f1, '# hello world')

// 1) async=true immediate return
console.log('[1] async immediate return <100ms')
let t0 = Date.now()
let r1 = await invokeArtifactImport({ path: 'hello.md', async: true })
let dt = Date.now() - t0
console.log('  dt', dt, 'result', JSON.stringify(r1).slice(0, 300))
assert.ok(r1.ok, 'async should ok')
assert.ok(r1.value.accepted === true, 'accepted true')
assert.ok(typeof r1.value.jobId === 'string' && r1.value.jobId.length > 8, 'jobId')
assert.ok(dt < 500, 'should be fast (<500ms) dt=' + dt)
const jobId1 = r1.value.jobId
console.log('  PASS 1')

// 2) job done callback with artifactId
console.log('[2] job done callback')
const e2 = await waitForJob(jobId1, 8000)
console.log('  event', e2)
assert.equal(e2.status, 'done')
assert.ok(e2.artifactId, 'artifactId')
console.log('  PASS 2')

// 3) cancel job
console.log('[3] cancel job')
__resetImportJobsForTest()
// create a hanging job by importing a large fake that we can cancel quickly - use direct registry with an abortable import
// simplest: create a job that sleeps via office path; instead test cancelImportJob directly on a registry job
const { createAndRunImportJob } = await jiti.import('./src/main/agent/sandbox/importJobRegistry.ts')
// make a file that takes some time: mock by creating a job that would import but we cancel immediately
const fCancel = join(cwd, 'cancel.md')
writeFileSync(fCancel, '# cancel me ' + 'x'.repeat(5000))
const relCancel = 'cancel.md'
const absCancel = join(cwd, relCancel)
let cancelDone = null
const off3 = onImportJobDone((e) => { cancelDone = e })
const jobId3 = createAndRunImportJob({ callId: 'call_cancel_test', sessionId: sid, absPath: absCancel, sessionCwd: cwd, dataRoot: root, relPath: relCancel })
assert.ok(jobId3)
const okCancel = cancelImportJob(jobId3)
assert.ok(okCancel, 'cancel should return true')
await new Promise(r => setTimeout(r, 400))
// P1-1: terminal jobs are cleaned up after emit
const j3 = getImportJob(jobId3)
assert.equal(j3, undefined, 'cancelled job should be cleaned up (P1-1)')
assert.ok(cancelDone && cancelDone.status === 'cancelled' && cancelDone.jobId === jobId3, 'cancel event emitted')
off3()
console.log('  PASS 3')

// 4) FATIAO_IMPORT_ASYNC=0 degrades to sync
console.log('[4] FATIAO_IMPORT_ASYNC=0 degrades')
process.env['FATIAO_IMPORT_ASYNC'] = '0'
const f4 = join(cwd, 'sync.md')
writeFileSync(f4, '# sync file')
let r4 = await invokeArtifactImport({ path: 'sync.md', async: true })
console.log('  r4', JSON.stringify(r4).slice(0, 300))
assert.ok(r4.ok, 'should still ok')
assert.ok(!r4.value.accepted, 'should not be async accepted')
assert.ok(r4.value.id, 'should have artifact id (sync)')
process.env['FATIAO_IMPORT_ASYNC'] = '1'
console.log('  PASS 4')

// 5) same file sync+async dedup -> only one card (importIndex)
console.log('[5] dedup same file sync+async -> one card')
__resetImportJobsForTest()
const f5 = join(cwd, 'dedup.md')
writeFileSync(f5, '# dedup')
let r5a = await invokeArtifactImport({ path: 'dedup.md' }) // sync
assert.ok(r5a.ok && r5a.value.id, 'sync should create card')
const idA = r5a.value.id
// async same file
let r5b = await invokeArtifactImport({ path: 'dedup.md', async: true })
assert.ok(r5b.ok && r5b.value.jobId, 'async jobId')
const e5 = await waitForJob(r5b.value.jobId, 5000)
assert.ok(e5.artifactId, 'async artifactId')
// should be same id (dedup via importIndex -> update, not duplicate)
assert.equal(e5.artifactId, idA, 'dedup: artifactId should be same as sync')
console.log('  PASS 5 id', idA)

// 6) diag queued/done/cancelled
console.log('[6] diag records')
const diag = readDiag()
assert.ok(diag.includes('import_job_queued'), 'queued diag')
assert.ok(diag.includes('import_job_done'), 'done diag')
assert.ok(diag.includes('import_job_cancelled'), 'cancelled diag')
console.log('  PASS 6')

// 7) P1-1 job done 后 jobs map 已清除
console.log('[7] P1-1 done job cleaned up')
{
  __resetImportJobsForTest()
  const f7 = join(cwd, 'cleanup.md')
  writeFileSync(f7, '# cleanup')
  const jobId7 = createAndRunImportJob({ callId: 'call_cleanup_7', sessionId: sid, absPath: f7, sessionCwd: cwd, dataRoot: root, relPath: 'cleanup.md' })
  const e7 = await waitForJob(jobId7, 5000)
  assert.equal(e7.status, 'done')
  await new Promise(r => setTimeout(r, 100))
  assert.equal(getImportJob(jobId7), undefined, 'done job must be deleted from map (P1-1)')
  const { listImportJobs, getJobIdByCallId } = await jiti.import('./src/main/agent/sandbox/importJobRegistry.ts')
  assert.equal(getJobIdByCallId('call_cleanup_7'), undefined, 'callId map cleared')
  assert.ok(!listImportJobs().some(j => j.id === jobId7), 'listImportJobs must not contain done job')
  console.log('  PASS 7')
}

// 8) P1-2 cancel 后不再二次终态事件
console.log('[8] P1-2 cancel emits exactly once, no second terminal')
{
  __resetImportJobsForTest()
  const f8 = join(cwd, 'cancel_once.md')
  writeFileSync(f8, '# cancel_once ' + 'y'.repeat(5000))
  const events = []
  const off8 = onImportJobDone((e) => events.push(e))
  const jobId8 = createAndRunImportJob({ callId: 'call_cancel_once', sessionId: sid, absPath: f8, sessionCwd: cwd, dataRoot: root, relPath: 'cancel_once.md' })
  cancelImportJob(jobId8)
  await new Promise(r => setTimeout(r, 600))
  const forJob = events.filter(e => e.jobId === jobId8)
  assert.equal(forJob.length, 1, `cancel must emit exactly one terminal, got ${forJob.length}: ${JSON.stringify(forJob)}`)
  assert.equal(forJob[0].status, 'cancelled')
  off8()
  console.log('  PASS 8')
}

// 9) P2-a concurrent async jobs distinct callIds
console.log('[9] P2-a concurrent callIds not clobbered')
{
  __resetImportJobsForTest()
  const a = join(cwd, 'conc_a.md'); writeFileSync(a, '# a')
  const b = join(cwd, 'conc_b.md'); writeFileSync(b, '# b')
  const seen = new Map()
  const off9 = onImportJobDone((e) => seen.set(e.jobId, e))
  const rA = await invokeArtifactImport({ path: 'conc_a.md', async: true }, 'run_conc_A')
  const rB = await invokeArtifactImport({ path: 'conc_b.md', async: true }, 'run_conc_B')
  assert.ok(rA.value.jobId !== rB.value.jobId, 'two jobs different ids')
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('job timeout 9')), 5000)
    const iv = setInterval(() => {
      if (seen.has(rA.value.jobId) && seen.has(rB.value.jobId)) { clearTimeout(t); clearInterval(iv); off9(); resolve() }
    }, 30)
  })
  assert.equal(seen.get(rA.value.jobId).status, 'done')
  assert.equal(seen.get(rB.value.jobId).status, 'done')
  console.log('  PASS 9')
}

console.log('ALL PASS')
