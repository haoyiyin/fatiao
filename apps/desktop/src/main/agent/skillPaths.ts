/**
 * Per-run skill set for the programmatic agent entry (agent-bot host port,
 * plan 2026-09-29 §3).
 *
 * `undefined` = the caller expressed no preference → the ENABLED set of the
 * run's own bot (#250: `botId`, defaulting to `default` — a custom bot's empty
 * skills dir resolves to `[]`, it never inherits the default bot's skills). An
 * EXPLICIT empty array = "this run has no skills" (fail-closed: an agent whose
 * own skill dir is empty and that does not reuse the fatiao set must NOT
 * silently inherit the global set).
 *
 * Every requested entry must be an existing directory INSIDE dataRoot after
 * realpath — this jail is what keeps a pack from smuggling arbitrary host
 * directories (or files) into pi's skill loader. Any violation fails closed
 * with an error naming the offending path.
 */
import { realpathSync, statSync } from 'fs'
import { isAbsolute, relative } from 'path'
import { resolveEnabledSkillPaths } from '../skillsStore'

export type RunSkillPathsResult = {
  ok: boolean
  paths: string[]
  /** Present only when ok === false. */
  error?: string
}

function fail(index: number, raw: unknown, reason: string): RunSkillPathsResult {
  return { ok: false, paths: [], error: `skillPaths[${index}] ${reason}: ${String(raw)}` }
}

export function resolveRunSkillPaths(args: {
  dataRoot: string
  requested?: string[]
  /** #250 — the run's bot. Omitted = `default` (legacy layout). */
  botId?: string
}): RunSkillPathsResult {
  const { dataRoot, requested, botId } = args
  // Runtime junk from a pack (host.call payloads are not schema-validated).
  if (requested !== undefined && !Array.isArray(requested)) {
    return { ok: false, paths: [], error: 'skillPaths must be an array of absolute paths' }
  }
  if (requested === undefined) {
    return { ok: true, paths: resolveEnabledSkillPaths(dataRoot, botId) }
  }
  if (requested.length === 0) {
    return { ok: true, paths: [] }
  }

  let realRoot: string
  try {
    realRoot = realpathSync(dataRoot)
  } catch {
    return { ok: false, paths: [], error: `skillPaths dataRoot does not exist: ${dataRoot}` }
  }

  const paths: string[] = []
  for (let i = 0; i < requested.length; i++) {
    const raw = requested[i]
    if (typeof raw !== 'string' || raw.trim() === '') return fail(i, raw, 'must be a non-empty string')
    if (!isAbsolute(raw)) return fail(i, raw, 'must be an absolute path')
    let real: string
    try {
      real = realpathSync(raw)
    } catch {
      return fail(i, raw, 'does not exist')
    }
    // `..` traversal, absolute escapes and symlink escapes all collapse into
    // this containment test: realpath already resolved every symlink.
    const rel = relative(realRoot, real)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      return fail(i, raw, `escapes dataRoot (${realRoot})`)
    }
    let isDir = false
    try {
      isDir = statSync(real).isDirectory()
    } catch {
      return fail(i, raw, 'does not exist')
    }
    if (!isDir) return fail(i, raw, 'is not a directory')
    paths.push(real)
  }
  return { ok: true, paths }
}
