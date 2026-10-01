/**
 * routineAllowlist — the long-task-mode allowlist (issue #19).
 *
 * WHY THIS EXISTS
 * The auto-approval reviewer (`toolApproval.ts`) decides every non-local tool
 * call with ONE model round-trip bounded by `APPROVAL_TIMEOUT_MS` (8 s). In an
 * unattended long run a batch of tool calls can make that round-trip exceed the
 * window, so an ordinary, harmless call is reported as
 * `auto-approval denied: auto-approval timed out` — while the SAME call passed a
 * moment earlier. Measured in the field: 7 timeouts across 2 runs, and the final
 * `artifact.import` denied twice in a row, so a finished file never reached the
 * product panel and the run had to stop.
 *
 * The fix is NOT to widen the window and NOT to soften the timeout=deny
 * semantics (both untouched). It is to decide the ROUTINE actions *locally, by
 * code*, so they never enter the model gate and never consume the 8 s window —
 * the same Tier-1/Tier-2 split Claude Code auto-mode ships. Anything that is not
 * matched here takes the ORIGINAL path byte-for-byte.
 *
 * THE TABLE
 * Every local fast path lives in ONE table (`ROUTINE_ALLOWLIST`) so it can be
 * audited in one read. Each rule states the tool/argument shape it accepts and
 * *why* that shape is routine. The table is FAIL-CLOSED: a shape we cannot judge
 * locally (a chained/redirected shell command, a write outside the workspace, an
 * unknown tool) simply does not match and goes to the reviewer.
 *
 * KILL SWITCH
 * `FATIAO_TOOL_APPROVAL_ROUTINE=0` disables every `tier: 'routine'` rule (the
 * long-task additions). Unset/anything else = on. The `tier: 'core'` rules are
 * the pre-existing Tier-1/2 fast paths and are NOT gated by the switch, so
 * turning the new behaviour off restores today's behaviour exactly.
 */

import {
  SAFE_READ_TOOLS,
  isCallerPackTool,
  isPathInside,
  isWorkspaceWrite,
  type ApprovalRequest,
  type ApprovalSource,
} from './toolApproval'

export interface AllowlistCtx {
  /** Session working directory = the trusted boundary. */
  cwd?: string
  /** Slug of the pack that started this run (pack self-config rule). */
  callerSlug?: string
}

export interface AllowlistRule {
  /** Stable id — written to the diag log on every exempt call. */
  id: string
  /**
   * 'core'    = pre-existing Tier-1/2 fast paths (always on).
   * 'routine' = long-task-mode additions (gated by the kill switch).
   */
  tier: 'core' | 'routine'
  /** ApprovalDecision.source returned when this rule matches. */
  source: ApprovalSource
  /** One-line human label for the auditable table. */
  label: string
  /** Why this shape is routine and needs no human/model approver. */
  why: string
  match: (req: ApprovalRequest, ctx: AllowlistCtx) => boolean
  reason: (req: ApprovalRequest, ctx: AllowlistCtx) => string
}

// ── shared arg helpers ────────────────────────────────────────────────────────

function stringArg(args: unknown, keys: string[]): string | null {
  if (!args || typeof args !== 'object') return null
  const o = args as Record<string, unknown>
  for (const key of keys) {
    const v = o[key]
    if (typeof v === 'string' && v.trim()) return v
  }
  return null
}

// ── bash read-only judgement ──────────────────────────────────────────────────
//
// A shell command is whitelisted ONLY when it is a single simple command:
//   * no shell operators / redirection / substitution / quoting / newlines
//     (`;` `&` `|` `<` `>` backtick `$` `(` `)` `{` `}` `"` `'` CR LF NUL) —
//     any of these can chain a second command or write a file, so they are never
//     exempt;
//   * the executable is a BARE name (no `/`, `\` or drive prefix), so `./ls` or
//     `C:\tmp\ls.exe` — a script the agent could have dropped in the workspace —
//     can never masquerade as a read-only binary;
//   * the executable is on the read-only binary list below, and every flag is
//     non-destructive (no `-o/--output`, `-i`, `-delete`, `-exec`, `-fprint`, …).
//     Only `-`-prefixed flags are recognised; Windows `/b`-style switches are
//     NOT recognised and fall closed to the reviewer (a leading `/` is
//     ambiguous with an absolute POSIX path);
//   * every non-flag argument is a path that resolves INSIDE the session cwd
//     (`isPathInside`), so `cat ~/.ssh/id_rsa`, `cat /etc/passwd` and
//     `type C:\Users\…\.env` fail closed and still go to the reviewer.
//
// The one extra: the first-party bundled fatiao-slides `deck.py` may be run by a
// bare python/node with a read-only subcommand, and only when its path is pinned
// to the bundled `…/fatiao-slides/…` skill directory (an app-shipped script, not
// agent-authored code).

/** Single-command only: reject every operator/redirect/substitution/quote char. */
const SHELL_OPERATORS = /[;&|<>`$(){}"'\r\n\0]/

/** Binaries with no side effect on the world beyond reading/writing stdout. */
const READ_ONLY_BINARIES: ReadonlySet<string> = new Set([
  'ls',
  'dir',
  'pwd',
  'cat',
  'type',
  'head',
  'tail',
  'wc',
  'file',
  'stat',
  'which',
  'where',
  'echo',
  'grep',
  'diff',
  'cmp',
  'uniq',
  'cut',
  'basename',
  'dirname',
  'realpath',
  'readlink',
  'md5sum',
  'sha1sum',
  'sha256sum',
  'hostname',
  'whoami',
  'id',
  'tree',
])

/** Flags that make an otherwise read-only binary write/execute. */
const DESTRUCTIVE_FLAG =
  /^--?(?:o|out|output|output-file|in-?place|delete|exec|execdir|ok|okdir|fprint|fprint0|fls|file)$/i

/** Bare interpreters allowed to run the pinned bundled script below. */
const SCRIPT_RUNNERS: ReadonlySet<string> = new Set(['python', 'python3', 'py', 'node'])

/** Bundled, app-shipped scripts whose read-only subcommands may run unreviewed. */
const READ_ONLY_SCRIPT_BASENAMES: ReadonlySet<string> = new Set(['deck.py'])

/** Subcommands verified read-only for the scripts above. */
const READ_ONLY_SCRIPT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'lint',
  'doctor',
  'check',
  'stats',
  'validate',
  'list',
  'info',
  'show',
  '--help',
  '-h',
  '--version',
])

/** Pin the script to the bundled fatiao-slides skill dir (never agent-authored). */
const BUNDLED_SCRIPT_PATH = /\/fatiao-slides\//

function bareBinaryName(token: string): string {
  return token.toLowerCase().replace(/\.(exe|cmd|bat|com|ps1)$/, '')
}

/** `/bin/ls`, `./ls`, `dir\ls`, `C:\x\ls.exe` all carry a path — never a bare name. */
function hasPathSeparator(token: string): boolean {
  return token.includes('/') || token.includes('\\') || /^[A-Za-z]:/.test(token)
}

/** Every flag is non-destructive and every non-flag argument stays inside cwd. */
function argsStayInCwd(tokens: string[], cwd: string): boolean {
  for (const token of tokens) {
    if (token.startsWith('-')) {
      if (DESTRUCTIVE_FLAG.test(token)) return false
      continue
    }
    if (token.startsWith('~')) return false // shell-expanded home = outside the workspace
    if (token.includes('://')) return false // URLs / network targets
    if (!isPathInside(cwd, token)) return false // absolute/relative escape
  }
  return true
}

/**
 * Match a single read-only shell command. Returns a short form descriptor for
 * the audit log (`"ls"`, `"grep"`, `"deck.py lint"`), or null = not whitelisted
 * → the caller falls through to the reviewer.
 */
export function matchReadOnlyBash(req: ApprovalRequest, cwd: string | undefined): string | null {
  if (!cwd) return null
  const raw = stringArg(req.args, ['command'])
  if (!raw) return null
  const cmd = raw.trim()
  if (!cmd) return null
  if (SHELL_OPERATORS.test(cmd)) return null
  const argv = cmd.split(/\s+/)
  const head = argv[0]
  if (!head || hasPathSeparator(head)) return null
  const bin = bareBinaryName(head)

  if (READ_ONLY_BINARIES.has(bin)) {
    return argsStayInCwd(argv.slice(1), cwd) ? bin : null
  }

  if (SCRIPT_RUNNERS.has(bin)) {
    const script = argv[1]
    const sub = argv[2]
    if (!script || !sub) return null
    const norm = script.replace(/\\/g, '/')
    const base = norm.slice(norm.lastIndexOf('/') + 1).toLowerCase()
    if (!READ_ONLY_SCRIPT_BASENAMES.has(base)) return null
    if (!BUNDLED_SCRIPT_PATH.test(norm)) return null
    const subLc = sub.toLowerCase()
    if (!READ_ONLY_SCRIPT_SUBCOMMANDS.has(subLc)) return null
    return argsStayInCwd(argv.slice(3), cwd) ? `${base} ${subLc}` : null
  }

  return null
}

/**
 * `artifact.import` posts a card for a file that ALREADY exists in the session
 * cwd. The tool re-checks containment/existence/non-empty itself; we only add
 * the local containment check so a path outside the workspace still goes to the
 * reviewer. Accepts both the host id (`artifact.import`) and the pi API name
 * (`artifact_import`).
 */
export function matchArtifactImport(req: ApprovalRequest, cwd: string | undefined): boolean {
  if (!cwd) return false
  if (req.toolName !== 'artifact.import' && req.toolName !== 'artifact_import') return false
  const p = stringArg(req.args, ['path'])
  return !!p && isPathInside(cwd, p)
}

// ── The table ─────────────────────────────────────────────────────────────────

export const ROUTINE_ALLOWLIST: readonly AllowlistRule[] = [
  {
    id: 'safe-read-tool',
    tier: 'core',
    source: 'safe',
    label: 'Tier 1 — read-only builtin tools',
    why:
      'Pure reads + bookkeeping (read / file_search / file_grep / skill_list / plugin_list / ' +
      'plugin_knowledge_ask / todo / ask_question / memory_search / session_search / ' +
      'harness_list / harness_get). A read cannot change the world, and the ' +
      'question tool is already a human gate.',
    match: (req) => SAFE_READ_TOOLS.has(req.toolName),
    reason: () => 'read-only tool',
  },
  {
    id: 'workspace-write',
    tier: 'core',
    source: 'in-workspace',
    label: 'Tier 2 — write/edit inside the session cwd',
    why:
      'The session working directory is the trusted boundary (Claude auto-mode Tier 2). A write ' +
      'that resolves inside it is reviewable, recoverable work the user already scoped; symlinks ' +
      'are resolved so an escape still fails closed.',
    match: (req, ctx) => isWorkspaceWrite(req, ctx.cwd),
    reason: () => 'write inside the workspace',
  },
  {
    id: 'pack-self-config',
    tier: 'core',
    source: 'pack-self',
    label: "Tier 2 — the calling pack's own tools",
    why:
      'A run a pack started may call THAT pack\'s own tools: the pack is the trusted caller and ' +
      'its tools are its own config surface (the reviewer repeatedly denied ' +
      'plugin_agent-bot_agent-update and broke channel onboarding). Another pack\'s tools still ' +
      'get a verdict.',
    match: (req, ctx) => isCallerPackTool(req.toolName, ctx.callerSlug),
    reason: (_req, ctx) => `self-config tool of the calling pack (${ctx.callerSlug})`,
  },
  {
    id: 'artifact-import',
    tier: 'routine',
    source: 'routine',
    label: 'Long-task — artifact.import of a session-cwd file',
    why:
      'Posts a card for a file that ALREADY EXISTS inside the session cwd (the tool itself ' +
      're-checks containment, existence and non-empty). It creates nothing and touches nothing ' +
      'outside the workspace; posting the finished deliverable is the routine last step of a long ' +
      'run (issue #19: this exact call was denied twice and the delivery was lost).',
    match: (req, ctx) => matchArtifactImport(req, ctx.cwd),
    reason: () => 'artifact import of a file inside the session workspace',
  },
  {
    id: 'bash-readonly',
    tier: 'routine',
    source: 'routine',
    label: 'Long-task — single read-only shell command',
    why:
      'One simple command, no shell operators, a listed read-only executable, and every path ' +
      'argument inside the session cwd (see matchReadOnlyBash). Listing/reading/grepping the ' +
      'workspace is routine inspection; chains, redirects, writes, network and out-of-cwd paths ' +
      'are NOT matched and still go to the reviewer.',
    match: (req, ctx) => matchReadOnlyBash(req, ctx.cwd) !== null,
    reason: (req, ctx) => `read-only shell command (${matchReadOnlyBash(req, ctx.cwd) ?? '?'})`,
  },
]

// ── Kill switch + matcher ─────────────────────────────────────────────────────

/**
 * Long-task allowlist total switch. `FATIAO_TOOL_APPROVAL_ROUTINE=0` turns every
 * `tier: 'routine'` rule off; those calls then take the original approval path
 * (window, cache, budget, deny text all unchanged). Default: on.
 */
export function routineAllowlistDisabled(): boolean {
  return process.env['FATIAO_TOOL_APPROVAL_ROUTINE'] === '0'
}

/**
 * First matching rule, or null (= fail-closed → the caller runs the reviewer).
 * Never throws: a rule that errors is treated as "no match".
 */
export function matchRoutineAllowlist(req: ApprovalRequest, ctx: AllowlistCtx): AllowlistRule | null {
  const routineOff = routineAllowlistDisabled()
  for (const rule of ROUTINE_ALLOWLIST) {
    if (rule.tier === 'routine' && routineOff) continue
    try {
      if (rule.match(req, ctx)) return rule
    } catch {
      /* fail closed: a broken rule must never widen the allowlist */
    }
  }
  return null
}
