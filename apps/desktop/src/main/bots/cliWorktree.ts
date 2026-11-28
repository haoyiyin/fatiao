// bots/cliWorktree.ts — per-turn isolation for external CLI group participants (#256).
//
// An external CLI (claude/gemini/codex…) is a *filesystem* participant: two of
// them pointed at the same checkout edit each other's files mid-turn. Two
// isolation modes, chosen by what the workdir actually is:
//
//   · `worktree` — the workdir is inside a git repo, so every participant gets
//     its own `git worktree` off HEAD. Distinct directories ⇒ distinct edits.
//   · `mutex` — a plain directory cannot be branched, so concurrent turns are
//     serialized in-process (`withWorkdirMutex`) instead. Slower, never wrong.
//
// Teardown is where data dies, so it is deliberately timid: a worktree with
// uncommitted changes or commits ahead of its base is PRESERVED and reported,
// never `rm -rf`'d. Branch deletion is `-d` only (git itself refuses unmerged).
//
// ELECTRON-FREE (node stdlib only) so `cliWorktree.selfcheck.mjs` drives the
// real code against real temp repos.

import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export type CliIsolationMode = 'worktree' | 'mutex'

export interface ProvisionWorktreeInput {
  dataRoot: string
  groupId: string
  participantId: string
  workdir: string
}

export interface ProvisionWorktreeResult {
  mode: CliIsolationMode
  effectiveWorkdir: string
  repoRoot?: string
  worktreePath?: string
  branch?: string
  baseCommit?: string
  notice?: string
}

export interface TeardownWorktreeInput {
  worktreePath: string
  repoRoot: string
  branch?: string
  baseCommit?: string
}

export interface TeardownWorktreeResult {
  removed: boolean
  preserved: boolean
  reason?: 'dirty' | 'unmerged' | 'missing' | 'error'
  path: string
  detail?: string
}

export const NON_GIT_NOTICE =
  'Non-git directory: concurrent CLI turns are serialized with a directory mutex.'

/** Porcelain output quoted into `detail` is bounded; it is a report, not a log. */
const DETAIL_MAX_CHARS = 500

interface GitResult {
  ok: boolean
  stdout: string
  stderr: string
}

function git(args: string[], cwd: string): Promise<GitResult> {
  return new Promise((done) => {
    execFile(
      'git',
      args,
      { cwd, windowsHide: true, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        done({
          ok: !err,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
        })
      },
    )
  })
}

function clip(text: string): string {
  const oneLine = text.trim().replace(/\s+/g, ' ')
  return oneLine.length > DETAIL_MAX_CHARS ? `${oneLine.slice(0, DETAIL_MAX_CHARS)}…` : oneLine
}

/** One path segment: no separators, no dots, no `..`, bounded length. */
function safeSegment(value: string, maxChars: number): string {
  const cleaned = value.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^[._]+/, '_')
  const bounded = (cleaned.length > 0 ? cleaned : 'x').slice(0, maxChars)
  return bounded.length > 0 ? bounded : 'x'
}

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 8)
}

export async function detectGitRepoRoot(workdir: string): Promise<string | null> {
  const res = await git(['rev-parse', '--show-toplevel'], workdir)
  if (!res.ok) return null
  const root = res.stdout.trim()
  return root.length > 0 ? root : null
}

/** True when `path` exists and is a directory (any stat failure = false). */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

export async function provisionCliWorkdir(input: ProvisionWorktreeInput): Promise<ProvisionWorktreeResult> {
  if (!isDirectory(input.workdir)) {
    throw new Error(`CLI participant workdir is not an existing directory: ${input.workdir}`)
  }

  const resolvedWorkdir = resolve(input.workdir)
  const repoRoot = await detectGitRepoRoot(resolvedWorkdir)

  if (!repoRoot) {
    return { mode: 'mutex', effectiveWorkdir: resolvedWorkdir, notice: NON_GIT_NOTICE }
  }

  const groupId = safeSegment(input.groupId, 32)
  const participantId = safeSegment(input.participantId, 32)
  const worktreePath = join(resolve(input.dataRoot), 'groups', groupId, 'worktrees', participantId)
  const branch = `fatiao/group-${shortHash(input.groupId)}-${shortHash(input.participantId)}-${randomBytes(2).toString('hex')}`

  const head = await git(['rev-parse', 'HEAD'], repoRoot)
  if (!head.ok || head.stdout.trim().length === 0) {
    throw new Error(`cannot resolve HEAD in ${repoRoot}: ${clip(head.stderr) || 'git rev-parse failed'}`)
  }
  const baseCommit = head.stdout.trim()

  mkdirSync(dirname(worktreePath), { recursive: true })
  const added = await git(['worktree', 'add', '-b', branch, worktreePath, 'HEAD'], repoRoot)
  if (!added.ok) {
    throw new Error(`git worktree add failed for ${worktreePath}: ${clip(added.stderr) || 'git failed'}`)
  }

  return { mode: 'worktree', effectiveWorkdir: worktreePath, repoRoot, worktreePath, branch, baseCommit }
}

export async function inspectWorktreeSafety(
  input: TeardownWorktreeInput,
): Promise<{ dirty: boolean; unmerged: boolean; detail?: string }> {
  const status = await git(['status', '--porcelain'], input.worktreePath)
  const dirty = status.ok ? status.stdout.trim().length > 0 : true
  const details: string[] = []
  if (dirty) details.push(`porcelain: ${clip(status.stdout) || clip(status.stderr) || 'unreadable'}`)

  let unmerged: boolean
  const base = input.baseCommit?.trim()
  if (base && base.length > 0) {
    const counted = await git(['rev-list', '--count', `${base}..HEAD`], input.worktreePath)
    const count = Number.parseInt(counted.stdout.trim(), 10)
    if (counted.ok && Number.isFinite(count)) {
      unmerged = count > 0
      if (unmerged) details.push(`ahead of ${base.slice(0, 12)}: ${count} commit(s)`)
    } else {
      // Cannot prove it is merged ⇒ treat it as unmerged and keep it.
      unmerged = true
      details.push(`unmerged check failed: ${clip(counted.stderr) || 'git rev-list failed'}`)
    }
  } else {
    const local = await git(['log', '--branches', '--not', '--remotes', '--oneline'], input.worktreePath)
    if (local.ok) {
      unmerged = local.stdout.trim().length > 0
      if (unmerged) details.push(`commits not on any remote: ${clip(local.stdout)}`)
    } else {
      unmerged = true
      details.push(`unmerged check failed: ${clip(local.stderr) || 'no baseCommit and git log failed'}`)
    }
  }

  return { dirty, unmerged, detail: details.length > 0 ? details.join('; ') : undefined }
}

export async function teardownCliWorktree(input: TeardownWorktreeInput): Promise<TeardownWorktreeResult> {
  const path = input.worktreePath
  if (!existsSync(path)) return { removed: false, preserved: false, reason: 'missing', path }

  const safety = await inspectWorktreeSafety(input)
  if (safety.dirty || safety.unmerged) {
    return {
      removed: false,
      preserved: true,
      reason: safety.dirty ? 'dirty' : 'unmerged',
      path,
      detail: safety.detail,
    }
  }

  const removed = await git(['worktree', 'remove', path], input.repoRoot)
  if (!removed.ok) {
    return {
      removed: false,
      preserved: true,
      reason: 'error',
      path,
      detail: clip(removed.stderr) || 'git worktree remove failed',
    }
  }

  // Best effort, `-d` only: git itself refuses to drop an unmerged branch.
  if (input.branch && input.branch.trim().length > 0) {
    await git(['branch', '-d', input.branch], input.repoRoot)
  }

  return { removed: true, preserved: false, path }
}

// ---- per-workdir FIFO mutex -------------------------------------------------
//
// Keyed by resolved path. The map holds a SETTLED-SAFE tail per key, so a
// rejected task releases the queue for the next waiter instead of poisoning it.

const workdirMutexTails = new Map<string, Promise<void>>()

export function isWorkdirLocked(workdir: string): boolean {
  return workdirMutexTails.has(resolve(workdir))
}

export function withWorkdirMutex<T>(workdir: string, fn: () => Promise<T>): Promise<T> {
  const key = resolve(workdir)
  const prior = workdirMutexTails.get(key) ?? Promise.resolve()
  const run = prior.then(() => fn())
  const tail: Promise<void> = run.then(
    () => undefined,
    () => undefined,
  )
  workdirMutexTails.set(key, tail)
  return run.finally(() => {
    if (workdirMutexTails.get(key) === tail) workdirMutexTails.delete(key)
  })
}
