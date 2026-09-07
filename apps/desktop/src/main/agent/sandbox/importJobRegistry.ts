import { randomUUID } from 'crypto'
import { statSync } from 'fs'
import { resolve } from 'path'
import { appendDiag } from '../agentDiag'

export const IMPORT_ASYNC_AUTO_THRESHOLD = 10 * 1024 * 1024

export type ImportJobStatus = 'running' | 'done' | 'error' | 'cancelled'

export type ImportJob = {
  id: string
  callId: string
  sessionId: string
  controller: AbortController
  status: ImportJobStatus
  result?: unknown
  error?: string
  startedAt: number
  finishedAt?: number
  relPath?: string
  absPath?: string
}

export type ImportJobDoneEvent = {
  jobId: string
  status: ImportJobStatus
  artifactId?: string
  error?: string
  sessionId: string
  callId: string
}

const jobs = new Map<string, ImportJob>()
const callIdToJobId = new Map<string, string>()
const listeners = new Set<(e: ImportJobDoneEvent) => void>()

function isAsyncEnabled(): boolean {
  return process.env['FATIAO_IMPORT_ASYNC'] !== '0'
}

export function isImportAsyncEnabled(): boolean {
  return isAsyncEnabled()
}

export function shouldAutoAsync(absPath: string): boolean {
  try {
    const st = statSync(absPath)
    return st.size > IMPORT_ASYNC_AUTO_THRESHOLD
  } catch {
    return false
  }
}

function diag(dataRoot: string, entry: Record<string, unknown>): void {
  try {
    if (dataRoot) appendDiag(dataRoot, entry)
  } catch { /* fail-open */ }
}

export function onImportJobDone(fn: (e: ImportJobDoneEvent) => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export function offImportJobDone(fn: (e: ImportJobDoneEvent) => void): void {
  listeners.delete(fn)
}

function emitDone(e: ImportJobDoneEvent): void {
  for (const fn of [...listeners]) {
    try { fn(e) } catch { /* fail-open */ }
  }
}

function cleanupJob(job: ImportJob): void {
  jobs.delete(job.id)
  if (job.callId) callIdToJobId.delete(job.callId)
}

export function getImportJob(jobId: string): ImportJob | undefined {
  return jobs.get(jobId)
}

export function getJobIdByCallId(callId: string): string | undefined {
  return callIdToJobId.get(callId)
}

export function listImportJobs(): ImportJob[] {
  return [...jobs.values()]
}

export function cancelImportJob(jobIdOrCallId: string): boolean {
  // accept either jobId or callId
  let job = jobs.get(jobIdOrCallId)
  if (!job) {
    const mapped = callIdToJobId.get(jobIdOrCallId)
    if (mapped) job = jobs.get(mapped)
  }
  if (!job) return false
  if (job.status !== 'running') return false
  try { job.controller.abort() } catch { /* ignore */ }
  // status will be set to cancelled by the runner's catch; set eagerly as fallback
  // runner will overwrite if needed; keep running→cancelled transition visible immediately
  job.status = 'cancelled'
  job.finishedAt = Date.now()
  const dr = process.env['FATIAO_DATA_ROOT'] ?? ''
  diag(dr, { phase: 'artifact.import', event: 'import_job_cancelled', jobId: job.id.slice(0, 8), callId: job.callId.slice(0, 8), sessionId: job.sessionId })
  emitDone({ jobId: job.id, status: 'cancelled', sessionId: job.sessionId, callId: job.callId })
  cleanupJob(job)
  return true
}

export function findRunningJob(sessionId: string, relPath: string): ImportJob | undefined {
  for (const j of jobs.values()) {
    if (j.status === 'running' && j.sessionId === sessionId && j.relPath === relPath) return j
  }
  return undefined
}

export type CreateJobOpts = {
  callId: string
  sessionId: string
  absPath: string
  sessionCwd: string
  preferFile?: boolean
  dataRoot: string
  relPath?: string
}

export function createAndRunImportJob(opts: CreateJobOpts): string {
  const relPath = opts.relPath ?? opts.absPath
  // dedup running job for same file
  const existing = findRunningJob(opts.sessionId, relPath)
  if (existing) return existing.id

  const id = randomUUID()
  const controller = new AbortController()
  const job: ImportJob = {
    id,
    callId: opts.callId,
    sessionId: opts.sessionId,
    controller,
    status: 'running',
    startedAt: Date.now(),
    relPath,
    absPath: opts.absPath,
  }
  jobs.set(id, job)
  if (opts.callId) callIdToJobId.set(opts.callId, id)

  diag(opts.dataRoot, { phase: 'artifact.import', event: 'import_job_queued', jobId: id.slice(0, 8), callId: opts.callId.slice(0, 8), sessionId: opts.sessionId, relPath: relPath.slice(0, 120), preferFile: !!opts.preferFile })

  // background execution — never blocks caller
  void (async () => {
    const t0 = Date.now()
    try {
      controller.signal.throwIfAborted?.()
      const { importSessionCwdFile } = await import('../../artifact/tools')
      controller.signal.throwIfAborted?.()
      const meta = await importSessionCwdFile({
        absPath: opts.absPath,
        sessionCwd: opts.sessionCwd,
        sessionId: opts.sessionId,
        signal: controller.signal,
        preferFile: !!opts.preferFile,
        callId: opts.callId,
      })
      if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError')
      const ms = Date.now() - t0
      if (!meta) {
        if (job.status !== 'running') return
        job.status = 'error'
        job.error = 'import returned null (jail/skip)'
        job.finishedAt = Date.now()
        diag(opts.dataRoot, { phase: 'artifact.import', event: 'import_job_error', jobId: id.slice(0, 8), callId: opts.callId.slice(0, 8), ms, error: job.error })
        emitDone({ jobId: id, status: 'error', error: job.error, sessionId: opts.sessionId, callId: opts.callId })
        cleanupJob(job)
        return
      }
      if (job.status !== 'running') return
      job.status = 'done'
      job.result = meta
      job.finishedAt = Date.now()
      diag(opts.dataRoot, { phase: 'artifact.import', event: 'import_job_done', jobId: id.slice(0, 8), callId: opts.callId.slice(0, 8), sessionId: opts.sessionId, artifactId: (meta as { id?: string }).id, ms })
      emitDone({ jobId: id, status: 'done', artifactId: (meta as { id?: string }).id, sessionId: opts.sessionId, callId: opts.callId })
      cleanupJob(job)
    } catch (e) {
      const isAbort = (e as DOMException)?.name === 'AbortError' || (e as Error)?.message === 'Aborted' || controller.signal.aborted
      const ms = Date.now() - t0
      if (isAbort) {
        // already set to cancelled by cancelImportJob; ensure state
        if (job.status !== 'cancelled') {
          job.status = 'cancelled'
          job.finishedAt = Date.now()
          diag(opts.dataRoot, { phase: 'artifact.import', event: 'import_job_cancelled', jobId: id.slice(0, 8), callId: opts.callId.slice(0, 8), ms })
          emitDone({ jobId: id, status: 'cancelled', sessionId: opts.sessionId, callId: opts.callId })
          cleanupJob(job)
        }
        return
      }
      if (job.status !== 'running') return
      job.status = 'error'
      job.error = e instanceof Error ? e.message.slice(0, 500) : String(e).slice(0, 500)
      job.finishedAt = Date.now()
      diag(opts.dataRoot, { phase: 'artifact.import', event: 'import_job_error', jobId: id.slice(0, 8), callId: opts.callId.slice(0, 8), ms, error: job.error })
      emitDone({ jobId: id, status: 'error', error: job.error, sessionId: opts.sessionId, callId: opts.callId })
      cleanupJob(job)
    }
  })()

  return id
}

export function __resetImportJobsForTest(): void {
  for (const j of jobs.values()) {
    try { j.controller.abort() } catch {}
  }
  jobs.clear()
  callIdToJobId.clear()
  listeners.clear()
}
