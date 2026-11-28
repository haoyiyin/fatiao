#!/usr/bin/env node
/**
 * bots/cliWorktree selfcheck — run:
 *   node --import tsx apps/desktop/src/main/bots/cliWorktree.selfcheck.mjs
 *
 * WHY (issue #256): two external CLI group participants pointed at one checkout
 * edit each other's files mid-turn, so every participant gets its own
 * `git worktree` — and a plain directory (no git) falls back to a FIFO mutex.
 * The dangerous half is teardown: a worktree holding uncommitted changes or
 * commits ahead of its base MUST be preserved and reported, never deleted.
 *
 * Negative controls (mutation, run by the parent from a copy):
 *   · drop the `dirty || unmerged` guard in `teardownCliWorktree`
 *     → "[c] dirty … preserved" and "[d] unmerged … preserved" RED;
 *   · make `withWorkdirMutex` fire `fn()` immediately (no queue)
 *     → "[e] mutex strictly serializes" RED;
 *   · drop the `.then(ok, err)` settled-safe tail
 *     → "[e] a rejected turn releases the queue" RED.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const cliWorktree = await import('./cliWorktree.ts')

let passed = 0
let failed = 0
const failures = []

async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed++
    failures.push(name)
    console.log(`  FAIL ${name}\n       ${error instanceof Error ? error.message : error}`)
  }
}

const root = mkdtempSync(join(realpathSync(tmpdir()), 'fatiao-cli-worktree-'))

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

/** A real repo with one commit; `git worktree add` needs a HEAD to branch from. */
function makeRepo(name) {
  const dir = join(root, name)
  execFileSync('git', ['init', '-q', dir], { encoding: 'utf8' })
  git(dir, 'config', 'user.name', 'Fatiao Selfcheck')
  git(dir, 'config', 'user.email', 'selfcheck@fatiao.invalid')
  git(dir, 'config', 'commit.gpgsign', 'false')
  writeFileSync(join(dir, 'README.md'), '# fixture\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  return { dir, head: git(dir, 'rev-parse', 'HEAD') }
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

try {
  const dataRoot = join(root, 'data')
  const repo = makeRepo('repo')

  // ── [a] two participants, one repo, distinct worktrees ────────────────────
  let first
  let second
  await check('[a] two participants get distinct worktrees and branches', async () => {
    first = await cliWorktree.provisionCliWorkdir({
      dataRoot,
      groupId: 'grp-1',
      participantId: 'claude',
      workdir: repo.dir,
    })
    second = await cliWorktree.provisionCliWorkdir({
      dataRoot,
      groupId: 'grp-1',
      participantId: 'gemini',
      workdir: repo.dir,
    })

    for (const res of [first, second]) {
      assert.equal(res.mode, 'worktree')
      assert.equal(res.baseCommit, repo.head)
      assert.equal(realpathSync(res.repoRoot), realpathSync(repo.dir))
      assert.ok(existsSync(res.worktreePath), `worktree missing: ${res.worktreePath}`)
      assert.ok(res.branch.startsWith('fatiao/group-'), `unexpected branch: ${res.branch}`)
      assert.equal(res.effectiveWorkdir, res.worktreePath)
    }
    assert.notEqual(first.worktreePath, second.worktreePath)
    assert.notEqual(first.branch, second.branch)

    // Independent edits: each worktree sees only its own file.
    writeFileSync(join(first.worktreePath, 'from-claude.txt'), 'claude\n')
    writeFileSync(join(second.worktreePath, 'from-gemini.txt'), 'gemini\n')
    assert.ok(existsSync(join(first.worktreePath, 'from-claude.txt')))
    assert.ok(!existsSync(join(first.worktreePath, 'from-gemini.txt')), 'worktrees share files')
    assert.ok(existsSync(join(second.worktreePath, 'from-gemini.txt')))
    assert.ok(!existsSync(join(second.worktreePath, 'from-claude.txt')), 'worktrees share files')
    assert.ok(!existsSync(join(repo.dir, 'from-claude.txt')), 'edit leaked into the source checkout')
  })

  // ── [b] clean worktree is removed ─────────────────────────────────────────
  await check('[b] a clean worktree is removed', async () => {
    const fresh = await cliWorktree.provisionCliWorkdir({
      dataRoot,
      groupId: 'grp-1',
      participantId: 'clean',
      workdir: repo.dir,
    })
    const res = await cliWorktree.teardownCliWorktree({
      worktreePath: fresh.worktreePath,
      repoRoot: fresh.repoRoot,
      branch: fresh.branch,
      baseCommit: fresh.baseCommit,
    })
    assert.equal(res.removed, true)
    assert.equal(res.preserved, false)
    assert.equal(res.path, fresh.worktreePath)
    assert.ok(!existsSync(fresh.worktreePath), 'clean worktree still on disk')
  })

  // ── [c] dirty worktree is preserved ───────────────────────────────────────
  await check('[c] a dirty worktree is preserved, never deleted', async () => {
    const dirtyFile = join(second.worktreePath, 'from-gemini.txt')
    assert.ok(existsSync(dirtyFile))
    const res = await cliWorktree.teardownCliWorktree({
      worktreePath: second.worktreePath,
      repoRoot: second.repoRoot,
      branch: second.branch,
      baseCommit: second.baseCommit,
    })
    assert.equal(res.removed, false)
    assert.equal(res.preserved, true)
    assert.equal(res.reason, 'dirty')
    assert.ok(existsSync(second.worktreePath), 'dirty worktree was deleted')
    assert.equal(readFileSync(dirtyFile, 'utf8'), 'gemini\n')
  })

  // ── [d] clean status but 1 commit ahead of base ⇒ preserved ───────────────
  await check('[d] an unmerged commit is preserved', async () => {
    const res = await cliWorktree.provisionCliWorkdir({
      dataRoot,
      groupId: 'grp-1',
      participantId: 'codex',
      workdir: repo.dir,
    })
    writeFileSync(join(res.worktreePath, 'work.txt'), 'work\n')
    git(res.worktreePath, 'add', '-A')
    git(res.worktreePath, 'commit', '-q', '-m', 'participant work')
    assert.equal(git(res.worktreePath, 'status', '--porcelain'), '')

    const out = await cliWorktree.teardownCliWorktree({
      worktreePath: res.worktreePath,
      repoRoot: res.repoRoot,
      branch: res.branch,
      baseCommit: res.baseCommit,
    })
    assert.equal(out.removed, false)
    assert.equal(out.preserved, true)
    assert.equal(out.reason, 'unmerged')
    assert.ok(existsSync(res.worktreePath), 'unmerged worktree was deleted')
    assert.equal(readFileSync(join(res.worktreePath, 'work.txt'), 'utf8'), 'work\n')
  })

  // ── [e] non-git workdir ⇒ mutex boundary ──────────────────────────────────
  await check('[e] a non-git workdir returns mutex mode with a notice', async () => {
    const plain = join(root, 'plain-dir')
    mkdirSync(plain, { recursive: true })
    const res = await cliWorktree.provisionCliWorkdir({
      dataRoot,
      groupId: 'grp-2',
      participantId: 'claude',
      workdir: plain,
    })
    assert.equal(res.mode, 'mutex')
    assert.equal(res.effectiveWorkdir, resolve(plain))
    assert.equal(res.notice, cliWorktree.NON_GIT_NOTICE)
    assert.equal(res.worktreePath, undefined)
    assert.match(res.notice, /serialized with a directory mutex/)
  })

  // ── [e] mutex strictly serializes + releases on rejection ─────────────────
  await check('[e] the workdir mutex strictly serializes overlapping turns', async () => {
    const dir = join(root, 'mutex-dir')
    const events = []
    let active = 0
    let maxActive = 0

    const task = (name) =>
      cliWorktree.withWorkdirMutex(dir, async () => {
        active++
        maxActive = Math.max(maxActive, active)
        events.push(`start:${name}`)
        await sleep(25)
        events.push(`end:${name}`)
        active--
        return name
      })

    const running = task('a')
    assert.equal(cliWorktree.isWorkdirLocked(dir), true, 'lock not visible while a turn is queued')
    const results = await Promise.all([running, task('b'), task('c')])
    assert.deepEqual(results, ['a', 'b', 'c'])
    assert.equal(maxActive, 1, `overlap detected (maxActive=${maxActive})`)
    assert.deepEqual(events, ['start:a', 'end:a', 'start:b', 'end:b', 'start:c', 'end:c'])
    assert.equal(cliWorktree.isWorkdirLocked(dir), false, 'lock leaked after the queue drained')
  })

  await check('[e] a rejected turn releases the queue', async () => {
    const dir = join(root, 'mutex-error-dir')
    await assert.rejects(
      cliWorktree.withWorkdirMutex(dir, async () => {
        throw new Error('boom')
      }),
      /boom/,
    )
    assert.equal(cliWorktree.isWorkdirLocked(dir), false, 'rejection poisoned the queue')
    const after = await cliWorktree.withWorkdirMutex(dir, async () => 'next-ran')
    assert.equal(after, 'next-ran')
  })

  // ── [e] bad workdir fails closed ─────────────────────────────────────────
  await check('[e] a missing workdir is rejected before any git call', async () => {
    const missing = join(root, 'does-not-exist')
    await assert.rejects(
      cliWorktree.provisionCliWorkdir({ dataRoot, groupId: 'g', participantId: 'p', workdir: missing }),
      /not an existing directory/,
    )
    assert.equal(existsSync(join(dataRoot, 'groups', 'g')), false, 'rejected input still created dirs')
  })
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log(`failed: ${failures.join(' | ')}`)
  process.exit(1)
}
