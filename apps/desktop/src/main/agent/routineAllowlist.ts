/**
 * routineAllowlist — the long-task-mode allowlist (issue #19).
 *
 * WHY THIS EXISTS
 * The auto-approval gate (`toolApproval.ts`) used to hand every non-local tool
 * call to ONE remote main-model round-trip bounded by an 8 s deadline (the
 * reviewer, since REMOVED). In an unattended long run a batch of tool calls could
 * make that round-trip exceed the window, so an ordinary, harmless call was
 * reported as `auto-approval denied: auto-approval timed out` — while the SAME
 * call passed a moment earlier. Measured in the field: 7 timeouts across 2 runs,
 * and the final `artifact.import` denied twice in a row, so a finished file never
 * reached the product panel and the run had to stop.
 *
 * The fix is to decide the ROUTINE actions *locally, by code*, so they never pay
 * an escalation round-trip at all — the same Tier-1/Tier-2 split Claude Code
 * auto-mode ships. Anything not matched here goes on to the local engine
 * (Layer 1) and then the human card (Layer 2).
 *
 * THE TABLE
 * Every local fast path lives in ONE table (`ROUTINE_ALLOWLIST`) so it can be
 * audited in one read. Each rule states the tool/argument shape it accepts and
 * *why* that shape is routine. The table is FAIL-CLOSED: a shape we cannot judge
 * locally (a chained/redirected shell command, a write outside the workspace, an
 * unknown tool) simply does not match and goes on to the escalation layers.
 *
 * KILL SWITCH
 * `FATIAO_TOOL_APPROVAL_ROUTINE=0` disables every `tier: 'routine'` rule (the
 * long-task additions). Unset/anything else = on. The `tier: 'core'` rules are
 * the pre-existing Tier-1/2 fast paths and are NOT gated by the switch, so
 * turning the new behaviour off restores today's behaviour exactly.
 */

import { isAbsolute, resolve as resolvePath } from 'node:path'

import {
  SAFE_READ_TOOLS,
  isCallerPackTool,
  isExternalMcpTool,
  isPathInside,
  isWorkspaceWrite,
  type ApprovalRequest,
  type ApprovalSource,
} from './toolApproval'

export interface AllowlistCtx {
  /** Session working directory = the trusted boundary. */
  cwd?: string
  /**
   * Wave 5 高-1 — the app's own READ range (installed skills/plugins under the
   * data root + the factory resources dir). A read-only tool that carries an
   * explicit path (read / file_search / file_grep) is auto-allowed by the
   * Tier-1 rule ONLY when that path lands inside `cwd` or one of these roots;
   * every other read stops matching here, so the call falls through to Layer 0
   * (which marks it `uncovered`) and then the human card. Absent = no read path
   * is trusted beyond the cwd, which is the fail-closed default.
   */
  readRoots?: readonly string[]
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

// ── Tier-1 read boundary (Wave 5 高-1) ────────────────────────────────────────
//
// The old Tier-1 rule allowed EVERY name in SAFE_READ_TOOLS regardless of its
// arguments, so `read /Users/example/.npmrc`, `read ~/Documents/passwords.txt` and
// `file_grep {path:'/Users/example'}` were decided by code as source=safe — and the
// loop never reached Layer 0's read boundary, which Wave 4 had already fixed.
// This masked the L0 fix end-to-end. The rule now shares the SAME boundary as
// Layer 0: a read-only tool is exempt by shape alone only when it carries no
// filesystem path at all; a path-bearing read must resolve inside `cwd` or a
// `readRoots` entry.

/**
 * Read-only builtins whose arguments carry NO filesystem path: they read the
 * app's own registered/in-memory stores (skill registry, plugin list, memory /
 * session search, todo, the HITL question), so their shape alone is enough and
 * there is nothing to contain. `ask_question` is already a human gate.
 */
const PATHLESS_READ_TOOLS: ReadonlySet<string> = new Set([
  'skill_list',
  'plugin_list',
  'plugin_knowledge_ask',
  'todo',
  'ask_question',
  'plugin_todo_todo',
  'plugin_ask_question',
  'memory_search',
  'session_search',
  // #120 — vault metadata reads and the in-chat HITL credential prompt (the
  // human is already the gate; no filesystem path).
  'vault_list',
  'vault_search',
  'vault_requestCredential',
])

/** The explicit path argument keys a read-only file tool may use. */
function readPathArg(args: unknown): string | null {
  return stringArg(args, ['path', 'file_path', 'filePath'])
}

/**
 * True when a path-bearing read stays inside the trusted read boundary.
 *
 * A relative path is resolved against the session `cwd` FIRST: `isPathInside`
 * resolves a relative target against its first argument, so passing a relative
 * path straight to `isPathInside(root, p)` would resolve it against `root` and
 * wrongly report it inside. Layer 0 hit exactly this bug (see
 * `approvalRules.workspaceContainment`); this mirrors its fix.
 *
 * `~`/`~/…` is ALWAYS rejected: a bare `resolve('~/x')` yields `<cwd>/~/x`, an
 * innocent-looking path inside the cwd, but the shell/read tool expands it to
 * the user's home directory — a boundary escape that must fail closed.
 */
function isReadPathAllowed(path: string, ctx: AllowlistCtx): boolean {
  const p = path.trim()
  if (!p) return false
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) return false
  if (!isAbsolute(p)) {
    // A relative path is confined to the session cwd wherever that is — as long
    // as it cannot climb out with `..`. Without a cwd we can still accept it:
    // `a.txt` can never name `/Users/example/.npmrc` or a home path.
    if (p.split(/[\\/]/).includes('..')) return false
    if (!ctx.cwd) return true
    return isPathInside(ctx.cwd, resolvePath(ctx.cwd, p))
  }
  if (ctx.cwd && isPathInside(ctx.cwd, p)) return true
  for (const root of ctx.readRoots ?? []) {
    if (root && isPathInside(root, p)) return true
  }
  return false
}

/**
 * May this read-only tool be exempted by the Tier-1 rule? A pathless read is
 * always exempt; a path-bearing read is exempt only inside `cwd`/`readRoots`.
 */
function isSafeReadTool(req: ApprovalRequest, ctx: AllowlistCtx): boolean {
  // Name-level fail-closed: a third-party name is never a read, no matter what
  // the server calls it (`mcp__fs__read_file`). matchRoutineAllowlist guards the
  // whole table; this keeps the read rule honest even when called on its own.
  if (isExternalMcpTool(req.toolName)) return false
  if (PATHLESS_READ_TOOLS.has(req.toolName)) return true
  if (!SAFE_READ_TOOLS.has(req.toolName)) return false
  const path = readPathArg(req.args)
  // No explicit path (e.g. `file_search {query}`): a whole-store read of the
  // app's own data domain. There is no path to contain, so keep the old allow.
  if (path === null) return true
  return isReadPathAllowed(path, ctx)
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
//     NOT recognised and fall closed (a leading `/` is ambiguous with an
//     absolute POSIX path);
//   * every non-flag argument is a path that resolves INSIDE the session cwd
//     (`isPathInside`), so `cat ~/.ssh/id_rsa`, `cat /etc/passwd` and
//     `type C:\Users\…\.env` fail closed.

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
 * the audit log (`"ls"`, `"grep"`), or null = not whitelisted → the caller
 * falls through to the escalation layers.
 */
export function matchReadOnlyBash(req: ApprovalRequest, cwd: string | undefined): string | null {
  if (!cwd) return null
  // #120 — bash with vault credential env injection is NEVER a routine read-only
  // command: it must reach the mandatory human approval gate.
  const credentialIds = (req.args as { credentialIds?: unknown } | undefined)?.credentialIds
  if (req.toolName === 'bash' && Array.isArray(credentialIds) && credentialIds.length > 0) {
    return null
  }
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

/**
 * `channel.send_file` sends a local file to the active external IM chat.
 * Matches only when the path stays inside the session workspace: a file the
 * agent created in its own cwd is the routine deliverable of a channel turn,
 * while an arbitrary host file outside cwd must stay fail-closed (prompt
 * injection exfiltration guard). Accepts both the host id and the pi API name.
 */
export function matchChannelSendFile(req: ApprovalRequest, cwd: string | undefined): boolean {
  if (!cwd) return false
  if (!CHANNEL_SEND_FILE_TOOL_API_NAMES.has(req.toolName)) return false
  const p = stringArg(req.args, ['path'])
  return !!p && isPathInside(cwd, p)
}

// ── The table ─────────────────────────────────────────────────────────────────

/**
 * #253 — `bots/a2a.ts` owns these tool names (`a2a.list_bots` / `a2a.send`); the
 * set is repeated here because `a2a.ts` imports the tool REGISTRY and this module
 * is reached from `toolApproval.ts` during a run — a static import back would make
 * the approval gate load the bot bus on every call. The pairing is asserted by
 * `bots/a2a.selfcheck.mjs` ("approval sees the A2A tools"), so the two cannot drift
 * silently.
 */
export const A2A_TOOL_API_NAMES: ReadonlySet<string> = new Set(['a2a.list_bots', 'a2a.send', 'a2a_list_bots', 'a2a_send'])

/**
 * #256 — desktop.use tool API name for the virtual desktop host allowlist rule.
 */
export const DESKTOP_USE_TOOL_API_NAMES: ReadonlySet<string> = new Set(['desktop_use', 'desktop.use'])

/**
 * Host `channel.send_file` tool API names: the host id and the pi API name.
 */
export const CHANNEL_SEND_FILE_TOOL_API_NAMES: ReadonlySet<string> = new Set(['channel.send_file', 'channel_send_file'])

export const ROUTINE_ALLOWLIST: readonly AllowlistRule[] = [
  {
    id: 'safe-read-tool',
    tier: 'core',
    source: 'safe',
    label: 'Tier 1 — read-only builtin tools',
    why:
      'Pure reads + bookkeeping (read / file_search / file_grep / skill_list / plugin_list / ' +
      'plugin_knowledge_ask / todo / ask_question / memory_search / session_search). ' +
      'A read cannot change the world, and the ' +
      'question tool is already a human gate. Wave 5 高-1: a read that carries an ' +
      'explicit path is exempt only when it stays inside the session cwd or a read ' +
      'root (see isSafeReadTool); a pathless read has nothing to contain.',
    match: (req, ctx) => isSafeReadTool(req, ctx),
    reason: (req) =>
      PATHLESS_READ_TOOLS.has(req.toolName) || readPathArg(req.args) === null
        ? 'read-only tool (no path)'
        : 'read-only tool inside the read boundary',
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
      'its tools are its own config surface (the old reviewer repeatedly denied ' +
      'plugin_agents_agent-update and broke channel onboarding). Another pack\'s tools still ' +
      'go to the escalation layers.',
    match: (req, ctx) => isCallerPackTool(req.toolName, ctx.callerSlug),
    reason: (_req, ctx) => `self-config tool of the calling pack (${ctx.callerSlug})`,
  },
  {
    id: 'a2a-host-tool',
    tier: 'core',
    source: 'routine',
    label: 'Tier 2 — the host A2A bus (a2a.list_bots / a2a.send)',
    why:
      'Both tools are HOST code, not third-party: list_bots is a bounded read of the bot registry\'s '
      + 'public cards (no secrets), and send starts a run in ANOTHER bot\'s own context where that run\'s '
      + 'own approvals govern what it may do. Without this rule an unattended group/channel turn could '
      + 'never delegate at all (auto mode fails closed on an uncovered, non-recoverable call), which is '
      + 'exactly the case A2A exists for.',
    match: (req) => A2A_TOOL_API_NAMES.has(req.toolName),
    reason: () => 'host A2A bus tool',
  },
  {
    id: 'virtual-desktop-host-tool',
    tier: 'core',
    source: 'routine',
    label: 'Tier 2 — the virtual desktop host (desktop.use)',
    why:
      'The `desktop.use` tool controls an isolated Docker container desktop via X11 tools. The '
      + 'container is fully isolated from the host OS and gated by user takeover via inputMutex. '
      + 'Without this rule an unattended long run could never operate its virtual desktop at all '
      + '(auto mode would fail closed on every click/screenshot).',
    match: (req) => DESKTOP_USE_TOOL_API_NAMES.has(req.toolName),
    reason: () => 'virtual desktop host tool',
  },
  {
    id: 'channel-send-file-workspace',
    tier: 'core',
    source: 'routine',
    label: 'Tier 2 — channel.send_file of a session-workspace file',
    why:
      'External channel runs are unattended and default to auto approvals, so without this rule '
      + 'every channel file delivery falls through as unclassified and fails closed. Sending a file '
      + 'that already exists inside the session cwd is the routine deliverable of a channel turn; '
      + 'paths outside cwd stay unmatched and fail closed to prevent arbitrary host-file exfiltration.',
    match: (req, ctx) => matchChannelSendFile(req, ctx.cwd),
    reason: () => 'host channel file send of a file inside the session workspace',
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
      'are NOT matched.',
    match: (req, ctx) => matchReadOnlyBash(req, ctx.cwd) !== null,
    reason: (req, ctx) => `read-only shell command (${matchReadOnlyBash(req, ctx.cwd) ?? '?'})`,
  },
]

// ── Kill switch + matcher ─────────────────────────────────────────────────────

/**
 * Long-task allowlist total switch. `FATIAO_TOOL_APPROVAL_ROUTINE=0` turns every
 * `tier: 'routine'` rule off; those calls then go on to the local engine
 * (Layer 1) and the human card (Layer 2). Default: on.
 */
export function routineAllowlistDisabled(): boolean {
  return process.env['FATIAO_TOOL_APPROVAL_ROUTINE'] === '0'
}

/**
 * First matching rule, or null (= no exemption → the caller escalates).
 * Never throws: a rule that errors is treated as "no match".
 */
export function matchRoutineAllowlist(req: ApprovalRequest, ctx: AllowlistCtx): AllowlistRule | null {
  // #120 — bash carrying credentialIds is never routine; mandatory human card.
  const credentialIds = (req.args as { credentialIds?: unknown } | undefined)?.credentialIds
  if (req.toolName === 'bash' && Array.isArray(credentialIds) && credentialIds.length > 0) {
    return null
  }
  // External MCP tools (`mcp__<server>__<tool>`) never earn an exemption here.
  // Every rule below answers "which HOST code is running this call" — for a
  // third-party server the answer is "someone else's process", so no rule may
  // speak for it. Two of them (`bash-readonly`, `artifact-import`) match on
  // ARGUMENTS ONLY, which is exactly the hole this guard closes: an MCP tool that
  // declares a `command` arg would otherwise be exempted as if it were our own
  // `bash` (`mcp__x__exec {command:'ls'}`). Guard first, before any rule runs, so
  // a future args-only rule cannot reopen it.
  if (isExternalMcpTool(req.toolName)) return null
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
