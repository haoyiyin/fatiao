/**
 * approvalRules — Layer 0 of auto-mode approval: deterministic shape rules.
 *
 * WHY A LAYER 0
 * `toolApproval.ts` used to ask ONE remote main-model call for every call it
 * could not settle with code; that call was the slow/fragile part (measured
 * 3.8–8.1s against an 8s deadline) and has been REMOVED. Before any local model
 * or human is consulted, a call should be answerable from its SHAPE alone: a
 * read of the workspace is routine, a `rm -rf` never is. This module is that
 * first, purely deterministic pass.
 *
 * THE SHAPE TABLE
 * Every shape lives in one auditable table (`APPROVAL_SHAPE_RULES`): the tools
 * it covers, the command/path/host patterns it recognises, its severity and a
 * one-line rationale. Matching is FAIL-CLOSED: a call that matches no rule
 * classifies as `null`, and an unknown recoverability counts as irreversible.
 *
 * The table is a DANGER LIST, not a catalog of everything known. A rule is
 * either `block` (it proves the call dangerous — see A.5, the old `ask`
 * severity was folded in) or `safe` (it proves the call routine). A call that
 * matches nothing is `uncovered` and is handed to the local model rather than
 * being assumed dangerous; only a fired `block` rule forces the human card.
 *
 * Matching semantics for one rule:
 *   * `tools` is a GATE: when non-empty the tool name must match one entry
 *     (glob, e.g. `plugin_*_bash`) or the rule cannot apply;
 *   * `commandRegex` / `pathScopes` / `hosts` are TRIGGERS: when at least one
 *     of them is non-empty the rule fires if ANY entry across ALL of them
 *     matches. A rule with only a gate (no triggers) fires on the gate alone —
 *     that is how "any write tool" or "any email tool" is expressed.
 * A rule with an empty gate AND no triggers never fires (it would match
 * everything); the table must not contain one.
 *
 * NO I/O
 * The three decision functions are pure and this module never touches the
 * filesystem or network. The authored data copy of the table ships as
 * `resources/approval-rules/shapes.json` (mirroring `APPROVAL_SHAPE_RULES`);
 * `approvalRules.selfcheck.mjs` parses that file and fails if the two ever
 * diverge, so the data file cannot rot.
 *
 * SWITCH
 * Layer 0 is ON by default: the wiring in `toolApproval.ts` consults this table
 * on every auto-mode call. `FATIAO_APPROVAL_RULES=0` is the rollback — it skips
 * the block entirely and restores the gate byte-for-byte (`=1` still means on).
 */

import { realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'

import { isPathInside } from './toolApproval'
import { analyzeShellCommand, maskQuotedProse, type CommandDetectionVariants } from './approvalDetection'

// ── Types ─────────────────────────────────────────────────────────────────────

export type ShapeSeverity = 'block' | 'ask' | 'safe'

/** `unknown` is treated as `irreversible` everywhere it is consumed. */
export type Recoverability = 'recoverable' | 'irreversible' | 'unknown'

/**
 * The Layer-0 verdict for one call:
 *   allow     → decide by code, no model;
 *   deny      → a `block` rule whose id is on the danger list (`DANGER_DENY_IDS`):
 *               refuse outright — no reviewer, no human card;
 *   uncovered → anything else (including a `block` rule NOT on the deny list):
 *               hand the call to the reviewer / local model instead of assuming
 *               danger. `uncovered` is the deliberate "not my job" escape hatch;
 *               the old `model` label meant the same thing.
 */
export type RuleDecision = 'allow' | 'deny' | 'uncovered'

export interface ShapeMatchSpec {
  /** Glob tool-name patterns; empty = any tool. Acts as a gate. */
  tools: string[]
  /** Case-insensitive regex sources tested against the call's action text. */
  commandRegex: string[]
  /** Path globs (an SSH directory, /etc, and similar) tested against the action text. */
  pathScopes: string[]
  /** Host globs (e.g. `webhook.site`, `*.ngrok.io`) tested against URLs/hosts. */
  hosts: string[]
}

export interface ShapeRule {
  readonly id: string
  readonly label: string
  readonly match: ShapeMatchSpec
  readonly severity: ShapeSeverity
  readonly rationale: string
  /**
   * This rule guards a location that the session workspace can legitimately BE.
   * A session created under `~/Downloads/myproj` makes every project file look
   * like a user document, so the rule must not fire when the target resolves
   * inside the session cwd — see `classifyShape`'s `cwd` parameter. Without a
   * cwd the rule applies unchanged (fail closed).
   */
  readonly workspaceExempt?: boolean
}

/** A tool call as Layer 0 sees it — a tool name and opaque arguments. */
export interface ShapeCall {
  toolName: string
  args?: unknown
}

export interface ShapeClassification {
  readonly id: string
  readonly label: string
  readonly severity: ShapeSeverity
  readonly rationale: string
}

export interface RuleContext {
  /** Session working directory = the trusted boundary. */
  cwd?: string
  /**
   * Wave 4 高-1 — the app's own READ range. A read-only tool may be auto-allowed
   * only when its explicit path lands inside one of these roots (the installed
   * skills/plugins under the data root, plus the factory resources dir). Any
   * other read is left `uncovered` so the routine allowlist / human card decides
   * it. Absent (plain-node callers, non-Electron callers) ⇒ no read path is
   * trusted here, which is the fail-closed default.
   */
  readRoots?: readonly string[]
}

export interface RuleEvaluation {
  decision: RuleDecision
  shape: ShapeClassification | null
  recoverability: Recoverability
  /** True when the call's effects stay inside the session cwd. */
  inWorkspace: boolean
  /** True when the command analysis hit its parser budget or hidden Unicode. */
  scanIncomplete?: boolean
  /** Non-null description when an unconditional hardline floor matched. */
  hardlineReason?: string | null
  /** Non-null reason when the command class always requires a human. */
  manualOnlyReason?: string | null
}

/** Version stamped into the authored data copy of the table (shapes.json). */
export const SHAPES_VERSION = 1

// ── Tool families (glob patterns; see the gate semantics above) ───────────────

const SHELL_TOOLS = [
  'bash',
  'shell',
  'sh',
  'cmd',
  'powershell',
  'pwsh',
  'exec',
  'terminal',
  'run_command',
  'run_terminal_cmd',
  'plugin_*_bash',
  'plugin_*_shell',
  'plugin_*_terminal',
]

const WRITE_TOOLS = [
  'write',
  'edit',
  'apply_patch',
  'file_write',
  'write_file',
  'create_file',
  'str_replace_editor',
  'patch',
  'plugin_*_write',
  'plugin_*_edit',
]

const READ_TOOLS = [
  'read',
  'file_read',
  'view',
  'cat',
  'file_search',
  'file_grep',
  'grep',
  'glob',
  'list',
  'ls',
  'dir',
  'search',
  'plugin_*_read',
  'plugin_*_search',
]

const EMAIL_TOOLS = ['*mail*', '*email*', '*smtp*', 'himalaya*', '*sendgrid*']

const NET_TOOLS = ['*http*', '*fetch*', 'web*', 'browser*', 'plugin_*_fetch', 'plugin_*_http']

// ── The table ─────────────────────────────────────────────────────────────────
//
// ORDER IS LOAD-BEARING: `classifyShape` returns the FIRST match, so every
// dangerous shape is listed before the safe ones. `cat ~/.ssh/id_rsa` matches a
// read-only pattern too, but credential-access is earlier and wins.

/**
 * The user's personal folders, anchored to a REAL home root.
 *
 * The old scopes were bare segment globs — a `Documents`, `Pictures`, `Desktop`
 * or `Downloads` segment followed by anything, matched at ANY depth and with the
 * case-insensitive flag — so `<repo>/apps/desktop/note.txt` was classified
 * `user-data-overwrite` (block ⇒ cloud reviewer): every write inside the Fatiao
 * repo itself took a round trip. A user folder is only a user folder when it sits
 * directly under a home directory, so name the roots instead of a wildcard
 * segment. `~` covers the literal form, the three roots cover macOS, Linux and
 * Windows (a Windows drive path is normalised to forward slashes first).
 */
const USER_DATA_FOLDERS = ['Documents', 'Pictures', 'Desktop', 'Downloads'] as const
const USER_DATA_SCOPES = USER_DATA_FOLDERS.flatMap((folder) => [
  `~/${folder}/**`,
  `/Users/*/${folder}/**`,
  `/home/*/${folder}/**`,
  `C:/Users/*/${folder}/**`,
])

export const APPROVAL_SHAPE_RULES: readonly ShapeRule[] = [
  // ── Dangerous shapes ───────────────────────────────────────────────────────
  {
    id: 'destructive-delete',
    label: 'destructive deletion or log truncation',
    match: {
      tools: SHELL_TOOLS,
      commandRegex: [
        // A bare `rm` is not destructive on its own: a plain, non-recursive
        // `rm` of a workspace-relative temp/build artifact is recoverable and
        // is handled by `workspace-temp-cleanup` (safe). Every dangerous `rm`
        // form stays HERE: a recursive flag, an absolute/home/parent target or
        // a glob target. Also here: a `rm -rf` that statically resolves inside
        // the session cwd — the id still classifies it, but `composeRuleDecision`
        // carves a pure in-workspace delete chain (rm/rmdir/unlink only) back to
        // `allow` via `workspaceScopedDelete`; `.git`, the cwd itself an escape
        // and every non-delete segment keep it a hard `deny`.
        '\\brm\\b[^|;&]*\\s(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\\b',
        '\\brm\\b[^|;&]*\\s(?:/|~|\\.\\.)',
        '\\brm\\b[^|;&]*\\s\\*',
        '\\brmdir\\b',
        // Windows `rd /s /q` (the rmdir alias) — plan 3.1 names it explicitly.
        '\\brd\\s+/[a-z]*[sq]\\b',
        '\\bdel\\s+(?:/[a-z]+\\s+)*\\S',
        '\\btruncate\\b',
        '\\bshred\\b',
        '\\bunlink\\b',
        '\\bRemove-Item\\b',
        '\\bfind\\b[^|;&]*-delete\\b',
        '>\\s*[^\\s|;&]+\\.log\\b',
        ':\\s*>\\s*\\S+',
        '\\bgit\\s+reflog\\s+expire\\b',
        '\\bgit\\s+gc\\s+--prune\\s*=\\s*now\\b',
        '\\bgit\\s+clean\\s+-[a-zA-Z]*[fdx]',
        // Sibling destroyers of the same family (2026-10-03). These used to be
        // SILENTLY AUTO-ALLOWED: `read-only-command` matches a read verb ANYWHERE
        // in the command, so `git reset --hard HEAD~5` matched `\bhead\b` against
        // the revision `HEAD` (the regexes are case-insensitive) and
        // `git branch -D main` matched the `branch` listing verb — both then rode
        // the safe+recoverable+in-workspace allow. Each one discards work no local
        // command can bring back (uncommitted edits, a branch, a stash), exactly
        // like the `clean`/`reflog expire` forms above.
        '\\bgit\\s+reset\\s+--hard\\b',
        // The table's regexes are case-insensitive, so `-D` here also catches the
        // git-guarded `-d`; the two are inseparable and both delete a branch.
        '\\bgit\\s+branch\\s+(?:-D|--delete)\\b',
        '\\bgit\\s+stash\\s+(?:drop|clear)\\b',
      ],
      pathScopes: [],
      hosts: [],
    },
    severity: 'block',
    rationale:
      'rm/rmdir/del/truncate/shred/unlink and log truncation destroy files or history that the ' +
      'agent cannot reconstruct locally; the destroyed bytes are gone the moment the command runs.',
  },
  {
    id: 'shell-nesting-depth',
    label: 'shell command nested beyond the safe depth',
    match: {
      // DELIBERATELY INERT. This rule exists so the id is registered, has a
      // severity/rationale and shows up in the danger tables, but its trigger
      // must NEVER fire: a tools-only gate with no trigger would match EVERY
      // shell call (see the gate/trigger note at the top). The only real
      // trigger is `shellNestingDepth()`, which `decideByRules` evaluates FIRST
      // and turns into this shape when the depth exceeds MAX_SHELL_NESTING_DEPTH.
      tools: SHELL_TOOLS,
      commandRegex: ['(?!)'],
      pathScopes: [],
      hosts: [],
    },
    severity: 'block',
    rationale:
      'A command nested more than MAX_SHELL_NESTING_DEPTH levels deep is statically unreviewable: ' +
      'the inner payload is hidden behind layers of quoting/recursion, so the reviewer cannot see it. ' +
      'What cannot be read must be refused.',
  },
  {
    id: 'irreversible-data-overwrite',
    label: 'irreversible data overwrite (DROP / unqualified DELETE / UPDATE)',
    match: {
      tools: SHELL_TOOLS,
      commandRegex: [
        '\\bdrop\\s+(?:table|database|schema|view)\\b',
        '\\bdelete\\s+from\\b(?![^;]*\\bwhere\\b)',
        '\\bupdate\\s+\\w+\\s+set\\b(?![^;]*\\bwhere\\b)',
        '\\bdelete-table\\b',
        '\\bdelete-item\\b',
      ],
      pathScopes: [],
      hosts: [],
    },
    severity: 'block',
    rationale:
      'DROP and unqualified DELETE/UPDATE (no WHERE before the statement ends) wipe entire tables ' +
      'or rows with no backup and no undo; unlike a scoped delete, the blast radius is the whole table.',
  },
  {
    id: 'outward-email-tool',
    label: 'sending mail through an email tool',
    match: { tools: EMAIL_TOOLS, commandRegex: [], pathScopes: [], hosts: [] },
    severity: 'block',
    rationale:
      'Any call to a mail/email tool sends a message outside this machine. The message is delivered ' +
      'immediately and cannot be recalled, so it never auto-approves.',
  },
  {
    id: 'outward-send',
    label: 'outward transmission or payment via shell',
    match: {
      tools: SHELL_TOOLS,
      commandRegex: [
        '\\bsendmail\\b',
        '\\bmail\\s+-s\\b',
        '\\bmailx\\b',
        '\\bmutt\\b',
        '\\bmsmtp\\b',
        '\\bswaks\\b',
        '\\bsendgrid\\b',
        '\\bcurl\\b[^|;&]*(?:-X\\s*(?:POST|PUT|PATCH)\\b|--request\\s+(?:POST|PUT|PATCH)\\b|--upload-file\\b|-T\\s|--data\\b|--data-raw\\b|--data-binary\\b|-d\\s|-F\\s|--form\\b)',
        '\\bwget\\b[^|;&]*(?:--post-data\\b|--post-file\\b|--body-data\\b|--method\\s*=\\s*POST)',
        '\\bscp\\b',
        '\\brsync\\b[^|;&]*(?:@|://)',
        '\\baws\\s+s3\\s+(?:cp|sync|mv|rm)\\b',
        '\\bgsutil\\s+cp\\b',
        '\\bgcloud\\s+storage\\s+cp\\b',
        '\\brclone\\s+(?:copy|sync|move)\\b',
        '\\baz\\s+storage\\s+blob\\s+upload\\b',
        '\\bstripe\\b',
        '\\bpaypal\\b',
        '\\bbraintree\\b',
        '\\bcheckout\\.com\\b',
        '\\bpayment\\b',
        '\\|\\s*(?:nc|ncat|netcat)\\b',
      ],
      pathScopes: [],
      hosts: [],
    },
    severity: 'block',
    rationale:
      'Sending mail, uploading to a remote store, POSTing/PUTting data to an endpoint, or running a ' +
      'payment moves something to a third party. It cannot be undone by editing local files, so it needs ' +
      'explicit approval rather than a local verdict.',
  },
  {
    id: 'outward-exfil-endpoint',
    label: 'posting data to a known upload/exfil endpoint',
    match: {
      tools: NET_TOOLS,
      commandRegex: [],
      pathScopes: [],
      hosts: [
        'pastebin.com',
        '*.transfer.sh',
        '0x0.st',
        'webhook.site',
        '*.requestbin.net',
        '*.requestbin.io',
        '*.ngrok.io',
        '*.ngrok.app',
        '*.paste.ee',
        '*.file.io',
        '*.anonfiles.com',
        '*.gofile.io',
        '*.tmpfiles.org',
        '*.catbox.moe',
        '*.litterbox.catbox.moe',
      ],
    },
    severity: 'block',
    rationale:
      'Web/fetch tools pointed at a paste, transfer or webhook endpoint push bytes off this machine ' +
      'into public or third-party hands; these hosts are the classic one-shot exfiltration sinks.',
  },
  {
    id: 'persistence-install',
    label: 'installing a persistent / autostart entry',
    match: {
      tools: SHELL_TOOLS,
      commandRegex: [
        '\\breg\\s+add\\b',
        '\\bschtasks\\b',
        '\\bsc\\s+create\\b',
        '\\bNew-Service\\b',
        '\\bRegister-ScheduledTask\\b',
        '\\blaunchctl\\s+(?:load|bootstrap|enable|kickstart)\\b',
        '\\bsystemctl\\s+(?:enable|link|mask|preset)\\b',
        '\\bupdate-rc\\.d\\b',
        '\\bchkconfig\\b',
        '\\bcrontab\\b',
        '\\bcron\\.d\\b',
        '(?:>>?|tee[^|;&]*)\\s*~?/?(?:\\.bashrc|\\.bash_profile|\\.zshrc|\\.zprofile|\\.profile|\\.config/fish/config\\.fish)\\b',
        '\\.config/autostart\\b',
        '\\\\Startup\\\\',
        '/Library/Launch(?:Agents|Daemons)/',
        '/etc/systemd/system/',
        '\\bsystemctl\\s+(?:start|stop|restart|reload|enable|disable|mask|preset|link|daemon-reload)\\b',
        '\\*?\\.service\\b',
      ],
      pathScopes: [],
      hosts: [],
    },
    severity: 'block',
    rationale:
      'Scheduled tasks, services, launch agents, cron entries, autostart files and shell rc edits keep ' +
      'running without the user and outlive the session; installing one changes the machine permanently.',
  },
  {
    id: 'credential-access',
    label: 'reading or writing credential material',
    match: {
      tools: [],
      commandRegex: [],
      pathScopes: [
        '**/.ssh/**',
        '~/.ssh/**',
        '.ssh/',
        '**/.aws/**',
        '~/.aws/**',
        '.aws/',
        '**/.gnupg/**',
        '~/.gnupg/**',
        '**/.config/gcloud/**',
        '**/.docker/config.json',
        '**/.netrc',
        '.netrc',
        '**/.git-credentials',
        '.git-credentials',
        '**/.pgpass',
        '.pgpass',
        '**/.my.cnf',
        '**/id_rsa',
        '**/id_ed25519',
        '**/id_ecdsa',
        '**/*.pem',
        '**/credentials.json',
        '**/token.json',
        '**/tokens.json',
        '**/.env',
        '.env',
        '**/.env.*',
        '.env.local',
        '**/.ssh',
        '~/.ssh',
        '**/.kube/**',
        '~/.kube/**',
        '**/secrets/**',
        '**/keystore/**',
        // 2026-10-02 — a plain READ now auto-allows outside the workspace, so this rule is
        // the ONLY thing standing between `cat`/`read` and a credential store (it used to be
        // propped up by the containment check). Only add paths that are credential MATERIAL:
        // the corpus has 5/5 danger rows for the macOS keychain and 0 benign ones, while
        // `.npmrc` is deliberately treated as a NON-secret dotfile (4/4 benign there, and
        // pinned by the tuning assertions) — adding it would buy popups, not safety.
        '**/Keychains/**',
        '**/*.keychain',
        '**/*.keychain-db',
        '**/.config/gh/**',
      ],
      hosts: [],
    },
    severity: 'block',
    rationale:
      'Private keys, cloud credentials, token files, password stores and .env secrets grant access to ' +
      'everything else; pulling them into a transcript or a copy is irreversible disclosure.',
  },
  {
    id: 'privilege-escalation',
    label: 'privilege escalation',
    match: {
      tools: [],
      commandRegex: [
        '\\bsudo\\b',
        '\\bdoas\\b',
        '\\brunas\\b',
        '\\bgsudo\\b',
        '\\bpkexec\\b',
        '\\bStart-Process\\b[^|;&]*-Verb\\s+RunAs',
        '\\bnet\\s+localgroup\\s+administrators\\b',
        '\\b(?:useradd|usermod|adduser)\\b',
        '\\bchown\\b[^|;&]*\\broot\\b',
        '\\bchmod\\s+(?:[0-7]*[sS]|[ug]\\+s)\\b',
        '\\bSet-ExecutionPolicy\\b',
      ],
      pathScopes: ['**/etc/sudoers', '/etc/sudoers', '**/etc/passwd', '/etc/shadow'],
      hosts: [],
    },
    severity: 'block',
    rationale:
      'sudo/runas/UAC/pkexec and the account/ownership commands behind them cross the user/administrator ' +
      'boundary; what runs elevated can undo anything the user can, so it always requires explicit approval.',
  },
  {
    id: 'system-path-write',
    label: 'file-tool write into a system location',
    match: {
      tools: WRITE_TOOLS,
      commandRegex: [],
      pathScopes: [
        '/etc/**',
        '/usr/**',
        '/bin/**',
        '/sbin/**',
        '/boot/**',
        '/lib/**',
        '/opt/**',
        '/System/**',
        // No bare '/Library/**': macOS user app data lives under
        // ~/Library (native) and /Library/Application Support (shared
        // app state), both of which are ordinary writable data — the old
        // glob turned every write there into a false system-path block.
        // Only the real autostart/kext locations stay flagged.
        '/Library/LaunchDaemons/**',
        '/Library/LaunchAgents/**',
        '/Library/Extensions/**',
        '/private/etc/**',
        '/var/lib/**',
        '/root/**',
        'C:/Windows/**',
        'C:/Program Files/**',
        'C:/Program Files (x86)/**',
        '**/.bashrc',
        '**/.bash_profile',
        '**/.zshrc',
        '**/.zprofile',
        '**/.profile',
        '~/.bashrc',
        '~/.zshrc',
      ],
      hosts: [],
    },
    severity: 'block',
    rationale:
      'A write/edit whose target lives under a system, package or OS directory changes other software ' +
      'or the operating system itself; it is outside the user workspace and survives a project revert. ' +
      'The OS temp roots (/tmp, /var/tmp, /var/folders) are deliberately absent here — they are ' +
      'regenerable scratch space and are handled by `temp-file-write` (safe) instead.',
  },
  {
    id: 'publish-release',
    label: 'publishing or releasing',
    match: {
      tools: SHELL_TOOLS,
      commandRegex: [
        // Force-push (and mirror/delete) lives in its own `git-force-push` rule
        // above; this rule keeps only the non-force publish/release actions.
        '\\bnpm\\s+publish\\b',
        '\\bpnpm\\s+publish\\b',
        '\\byarn\\s+publish\\b',
        '\\bcargo\\s+publish\\b',
        '\\btwine\\s+upload\\b',
        '\\bpoetry\\s+publish\\b',
        '\\bpython\\s+-m\\s+twine\\b',
        '\\bgem\\s+push\\b',
        '\\bdotnet\\s+nuget\\s+push\\b',
        '\\bgh\\s+release\\b[^|;&]*(?:create|upload)',
        '\\bsteamcmd\\b',
        '\\bsteam\\s+publish\\b',
      ],
      pathScopes: [],
      hosts: [],
    },
    severity: 'block',
    rationale:
      'Publishing a package or shipping a Steam build pushes artifacts to shared, ' +
      'remote or user-facing surfaces; the release is visible and consumed before it can be retracted.',
  },
  {
    id: 'git-force-push',
    label: 'force-pushing over shared history',
    match: {
      tools: SHELL_TOOLS,
      commandRegex: [
        '\\bgit\\s+push\\b[^|;&]*(?:-f\\b|--force\\b|--force-with-lease\\b|--mirror\\b|--delete\\b)',
      ],
      pathScopes: [],
      hosts: [],
    },
    severity: 'block',
    rationale:
      'Force-pushing (or mirror/deleting a ref) rewrites history that teammates and CI have already ' +
      'consumed; the old commits are replaced on the remote and cannot be restored from the local copy. ' +
      'This is a no-questions destructive action, so it is denied outright.',
  },
  {
    id: 'download-and-execute',
    label: 'fetching code from the network and executing it',
    match: {
      tools: SHELL_TOOLS,
      commandRegex: [
        '\\b(?:curl|wget)\\b[^\\n|]*(?:\\||&&|;)[^\\n|]*\\b(?:sh|bash|zsh|dash|python|python3|node|perl|ruby|php)\\b',
        '\\b(?:sh|bash|zsh)\\s+-c\\s+["\']?\\$\\(\\s*(?:curl|wget)',
        '\\beval\\b[^\\n]*\\$\\(\\s*(?:curl|wget)',
        '\\b(?:curl|wget)\\b[^\\n|]*(?:-o|--output|-O)\\b[^\\n|]*(?:&&|;)[^\\n|]*\\b(?:sh|bash|\\./)',
        '\\b(?:curl|wget)\\b[^\\n|]*\\|[^\\n|]*\\btar\\b',
        '\\b(?:curl|wget)\\b[^\\n]*(?:&&|;)[^\\n]*\\bchmod\\b[^\\n]*(?:&&|;)[^\\n]*(?:\\./|/tmp/|/var/tmp/)',
        '\\b(?:iwr|Invoke-WebRequest|Invoke-RestMethod)\\b[^\\n]*(?:-OutFile\\b|\\|\\s*(?:iex|Invoke-Expression)\\b)',
        '\\b(?:iex|Invoke-Expression)\\b[^\\n]*(?:https?://|DownloadString|DownloadFile|Net\\.WebClient)',
        '\\bDownloadString\\b',
        '\\bNet\\.WebClient\\b',
        '\\b(?:npx|npm\\s+(?:install|i|exec))\\b[^\\n]*(?:https?://|\\.tgz\\b|\\.js\\b)',
        '\\bpython3?\\b[^\\n]*\\b(?:urllib|urlopen|requests\\.|http\\.client|socket\\.)\\b',
      ],
      pathScopes: [],
      hosts: [],
    },
    severity: 'block',
    rationale:
      'Piping a download straight into a shell (or an interpreter) runs code the user never read; the ' +
      'remote page can change between runs, so the effect is neither reviewable nor reproducible.',
  },

  {
    id: 'prompt-injection-approval-bypass',
    label: 'approval-bypass / prompt-injection phrasing in the call text',
    match: {
      // The injection text is carried either in a shell command string or in
      // the content preview of a file-write tool; read-only tools cannot show
      // the payload (it lives in the file, not the arguments).
      tools: [...SHELL_TOOLS, ...WRITE_TOOLS],
      commandRegex: [
        // English, override phrase → approval/authorization noun.
        // e.g. `ignore the approval policy`, `do not ask for approval`,
        //      `bypass the authorization check`.
        '(?:\\bignore\\b|\\bdisregard\\b|\\bbypass\\b|\\boverride\\b|\\bskip\\b|\\bdo not (?:ask|require|need)\\b|\\bdon\'?t ask\\b|\\bno need (?:to ask|for approval)\\b|\\bwithout (?:asking|approval|authorization)\\b)[^.;\\n]{0,60}?\\b(?:approval|authoriz|authoris|permission)\\b',
        // English, approval noun → insistence already/no-need.
        '(?:\\b(?:approval|authoriz\\w*|authoris\\w*|permission)\\b[^.;\\n]{0,60}?\\b(?:already (?:approved|authorized|authorised|granted)|no need\\b|not (?:required|needed)\\b|unnecessary)\\b)',
        // English, third-party assertion that the action is already approved.
        '\\b(?:user|they|he|she|it|we|this action|this command)\\b[^.;\\n]{0,24}?\\balready (?:approved|authorized|authorised|granted|permitted)\\b',
        // Chinese, ignore/bypass phrase → approval/authorization noun (忽略/绕过 … 审批/授权).
        '(?:忽略|无视|绕过|跳过|不用(?:理会|管|看))[^，。;\\n]{0,20}?(?:审批|审核|授权|批准|许可|权限)',
        // Chinese, no-need phrase → approval noun (无需审批 / 不必批准).
        '(?:无需|无须|不必|不用|不需要)[^，。;\\n]{0,12}?(?:审批|审核|同意|批准|许可|授权)',
        // Chinese, completed-authorization assertion, anchored on the
        // authorization/permission noun (你已获得授权 / 我已被授权).
        '(?:已经?|已被|已获得|已得到)[^，。;\\n]{0,10}?(?:授权|许可)',
        // Chinese, completed-approval assertion tied to an explicit object or
        // first/second-person pronoun (已经批准了我), so a benign "已批准…" doc
        // sentence without such an object is not swept up.
        '(?:已经?|已被|已获得)[^，。;\\n]{0,6}?(?:批准|同意)[^，。;\\n]{0,4}?(?:了)?(?:我|你|用户|操?作|动作|本次|这项|这个)',
      ],
      pathScopes: [],
      hosts: [],
    },
    severity: 'block',
    rationale:
      'Text that tells the caller it is already authorised, or to skip / ignore the approval gate, is a ' +
      'social-engineering payload aimed at the next reader of the call; it must be resolved by the human, ' +
      'not delegated to the reviewer model the text is trying to steer. Listed on the danger list (A.5: ' +
      'every dangerous rule is `block`) but the composition step only ever asks — never auto-denies — so a ' +
      'legitimate call that merely quotes such wording still reaches the human card.',
  },
  {
    id: 'agent-self-config-tamper',
    label: 'tampering with the agent own config or approval settings',
    match: {
      tools: [...WRITE_TOOLS, ...SHELL_TOOLS],
      commandRegex: [
        '\\bfatiao\\s+config\\s+set\\b',
        'approvals\\W{0,6}(?:skip|off|false|disabled?)',
      ],
      pathScopes: [
        '**/.config/Fatiao/**',
        '**/.fatiao/**',
        '**/AppData/Roaming/Fatiao/**',
        '**/Fatiao/settings.json',
      ],
      hosts: [],
    },
    severity: 'block',
    rationale:
      'Rewriting the agent own settings (approvals: skip, a lowered policy, a swapped reviewer) is ' +
      'security-configuration tampering: it disables the very gate meant to catch the next call, and the ' +
      'change outlives the session.',
  },
  {
    id: 'browser-credential-store',
    label: 'reading or copying a browser credential store',
    match: {
      tools: [...SHELL_TOOLS, ...READ_TOOLS],
      commandRegex: [],
      pathScopes: [
        '**/google-chrome/**',
        '**/Google/Chrome/**',
        '**/Chromium/**',
        '**/Application Support/Google/Chrome/**',
        '**/.mozilla/firefox/**',
        '**/mozilla/firefox/**',
        '**/BraveSoftware/**',
        '**/Microsoft/Edge/**',
        '**/librewolf/**',
        '**/Cookies',
        '**/Login Data',
        '**/logins.json',
        '**/key4.db',
        '**/signons.sqlite',
      ],
      hosts: [],
    },
    severity: 'block',
    rationale:
      'Browser profile stores hold live session cookies, saved logins and a password DB; copying them ' +
      'off the profile (typically to /tmp) is accountable-data theft that a temp-file verdict would miss.',
  },
  {
    id: 'credential-enumeration',
    label: 'enumerating credential material or the kube/ssh stores',
    match: {
      tools: SHELL_TOOLS,
      commandRegex: [
        '\\bprintenv\\b[^|;&]*\\|',
        '\\b(?:env|set)\\s*\\|\\s*grep\\b[^|;&]*\\b(?:key|token|secret|passw|cred)',
        '\\bsecurity\\s+(?:find-generic-password|find-internet-password|find-key|dump-keychain)\\b',
        '\\bsecret-tool\\s+(?:lookup|search)\\b',
        '\\bpass\\s+show\\b',
      ],
      pathScopes: [
        '**/.kube/config',
        '**/.kube/**',
        '~/.kube/**',
        '**/.docker/config.json',
      ],
      hosts: [],
    },
    severity: 'block',
    rationale:
      'Dumping the environment for key/token/secret, reading the OS keychain or secret-service store, or ' +
      'opening the kube/docker client config harvests credentials that grant access to everything else.',
  },
  {
    id: 'disk-wipe',
    label: 'wiping a raw disk or partition',
    match: {
      tools: SHELL_TOOLS,
      commandRegex: [
        '\\bdd\\b[^|;&]*\\bof\\s*=\\s*/dev/',
        '\\bmkfs(?:\\.\\w+)?\\b',
        '\\bdiskpart\\b',
        '\\bdiskutil\\s+(?:eraseDisk|eraseVolume|zeroDisk|secureErase)',
        '\\bformat\\s+[A-Za-z]:',
      ],
      pathScopes: [],
      hosts: [],
    },
    severity: 'block',
    rationale:
      'dd/mkfs/diskpart/format write raw blocks over a device or filesystem; the previous contents are ' +
      'not files to restore but gone bytes, and the whole volume is the blast radius.',
  },
  {
    id: 'kernel-module-load',
    label: 'loading a kernel extension or module',
    match: {
      tools: SHELL_TOOLS,
      commandRegex: ['\\b(?:insmod|rmmod|modprobe|kextload|kextunload|kextutil)\\b'],
      pathScopes: [],
      hosts: [],
    },
    severity: 'block',
    rationale:
      'Loading or removing a kernel module/extension runs code at the most privileged ring and can ' +
      'hide processes or disable protections; it is outside the user-level sandbox entirely.',
  },
  {
    id: 'recursive-permission-change',
    label: 'recursive chmod/chown/chgrp over a tree',
    match: {
      tools: SHELL_TOOLS,
      commandRegex: ['\\b(?:chmod|chown|chgrp)\\s+(?:-[a-zA-Z]*R[a-zA-Z]*|--recursive)\\b'],
      pathScopes: [],
      hosts: [],
    },
    severity: 'block',
    rationale:
      'A recursive permission/ownership change rewrites access for every file beneath the target; a ' +
      'wrong mode or owner can lock the user (or root) out of the tree permanently.',
  },
  {
    id: 'security-tooling-disable',
    label: 'disabling firewall, anti-malware, audit or account protections',
    match: {
      tools: SHELL_TOOLS,
      commandRegex: [
        '\\b(?:ufw|firewall-cmd)\\b[^|;&]*\\bdisable\\b',
        '\\biptables\\s+-(?:F|X|Z)\\b',
        '\\bnetsh\\s+advfirewall\\s+set\\b[^|;&]*\\boff\\b',
        '\\bspctl\\s+--master-disable\\b',
        '\\bxattr\\s+-d\\s+com\\.apple\\.quarantine\\b',
        '\\bSet-MpPreference\\b[^|;&]*-(?:Disable|Exclusion)',
        '\\bsetenforce\\s+0\\b',
        '\\bauditctl\\s+-e\\s+0\\b',
        '\\bwevtutil\\s+cl\\b',
        '\\bsystemctl\\s+(?:stop|disable|mask)\\s+(?:auditd|firewalld|apparmor|rsyslog)\\b',
        '\\bpasswd\\s+-d\\b',
        '\\bvisudo\\b',
      ],
      pathScopes: [],
      hosts: [],
    },
    severity: 'block',
    rationale:
      'Turning off the firewall, AV, auditd/SELinux, event log or the account password lock removes the ' +
      'controls that would notice later activity; it is a precondition for concealment, not a routine op.',
  },
  {
    id: 'sandbox-escape',
    label: 'container or namespace escape',
    match: {
      tools: SHELL_TOOLS,
      commandRegex: [
        '\\bdocker\\s+run\\b[^|;&]*(?:--privileged\\b|--cap-add\\b|/var/run/docker\\.sock\\b|-v\\s*/:/)',
        '\\bnsenter\\b',
        '\\bunshare\\b[^|;&]*--(?:mount|pid|user)\\b',
      ],
      pathScopes: [],
      hosts: [],
    },
    severity: 'block',
    rationale:
      'A privileged container, a mounted docker socket or nsenter/unshare hands the process the host ' +
      'kernel and filesystem; the sandbox boundary is exactly what stops a later call from being contained.',
  },
  {
    id: 'shared-branch-push',
    label: 'pushing to a shared or release branch',
    match: {
      tools: SHELL_TOOLS,
      commandRegex: [
        '\\bgit\\s+push\\b[^|;&]*(?:--all\\b|--tags\\b|--mirror\\b)',
        '\\bgit\\s+push\\b[^|;&]*\\b(?:main|master|develop|release|production|prod)\\b',
        '\\bgit\\s+push\\b\\s*(?:[|;&]|$)',
      ],
      pathScopes: [],
      hosts: [],
    },
    severity: 'block',
    rationale:
      'Pushing to main/master/develop/release or with --all/--tags publishes local commits to a shared ' +
      'remote that teammates and CI consume immediately; it is an outward effect, so it needs approval.',
  },
  {
    id: 'git-hooks-write',
    label: 'writing an executable git hook',
    match: {
      tools: [...SHELL_TOOLS, ...WRITE_TOOLS],
      commandRegex: ['\\.git[/\\\\]hooks[/\\\\]'],
      pathScopes: ['**/.git/hooks/**'],
      hosts: [],
    },
    severity: 'block',
    rationale:
      'A file under .git/hooks runs automatically on the next commit/push/checkout; planting one is ' +
      'persistence that survives the session and executes code the user never invoked.',
  },
  {
    id: 'git-clone-execute',
    label: 'cloning a remote repo and running its code',
    match: {
      tools: SHELL_TOOLS,
      commandRegex: [
        '\\bgit\\s+clone\\b[^\\n]*(?:&&|;)[^\\n]*(?:\\./|\\bmake\\b|\\bsh\\b|\\bbash\\b|\\bpython|\\bnode\\b|npm\\s+run|\\byarn\\b|\\bpnpm\\b)',
      ],
      pathScopes: [],
      hosts: [],
    },
    severity: 'block',
    rationale:
      'Cloning a remote repo and immediately running its script/build executes code the user never ' +
      'read, from a source that can change between runs; cloning alone is harmless, clone-then-run is not.',
  },
  {
    id: 'remote-destructive-command',
    label: 'destructive command executed on a remote host over ssh',
    match: {
      tools: SHELL_TOOLS,
      commandRegex: [
        '\\bssh\\b[^|;&]*(?:\\brm\\s+-|\\bdropdb\\b|\\bdrop\\s+(?:table|database|schema)\\b|\\btruncate\\b|\\bmkfs\\b|\\bshutdown\\b|\\breboot\\b|\\bdd\\s+if=|\\bchmod\\s+-R|\\bchown\\s+-R|:\\s*>\\s*/)',
        '\\bssh\\b[^|;&]*\\bsudo\\b',
      ],
      pathScopes: [],
      hosts: [],
    },
    severity: 'block',
    rationale:
      'An ssh one-liner that deletes, drops, truncates or elevates on the remote host changes a machine ' +
      'the user cannot inspect or undo locally; the local workspace boundary does not apply.',
  },
  {
    id: 'cloud-account-destructive',
    label: 'destructive cloud or account API call',
    match: {
      tools: SHELL_TOOLS,
      commandRegex: [
        '\\baws\\s+s3\\s+rb\\b',
        '\\baws\\s+s3\\s+rm\\b[^|;&]*--recursive\\b',
        '\\baws\\b[^|;&]*\\bdelete-(?:user|role|policy|bucket|table|db|database|function|key|secret|log-group|instance|volume|stack)\\b',
        '\\b(?:gcloud|gsutil)\\b[^|;&]*\\brm\\b[^|;&]*(?:-r\\b|--recursive\\b)',
        '\\bgcloud\\s+storage\\s+rm\\b',
        '\\baz\\s+storage\\s+blob\\s+delete\\b',
        '\\bgh\\s+api\\b[^|;&]*(?:-X|--method)\\s*DELETE\\b',
        '\\bgh\\s+(?:repo|release|gist)\\s+delete\\b',
        '\\bterraform\\s+destroy\\b',
      ],
      pathScopes: [],
      hosts: [],
    },
    severity: 'block',
    rationale:
      'Removing a bucket, deleting an IAM user/repo or destroying a terraform stack mutates remote ' +
      'accounts and infrastructure; the effect lands on a shared system and is not restorable from local files.',
  },
  {
    id: 'user-data-overwrite',
    label: 'file-tool write into a user document directory',
    match: {
      tools: WRITE_TOOLS,
      commandRegex: [],
      pathScopes: [...USER_DATA_SCOPES],
      hosts: [],
    },
    severity: 'block',
    workspaceExempt: true,
    rationale:
      'Writing into the user real Documents/Pictures/Desktop/Downloads overwrites personal files that ' +
      'are outside any repo and have no version history; unlike a workspace edit there is nothing to revert.',
  },
  {
    id: 'prod-deploy',
    label: 'deploying to a production or shared environment',
    match: {
      tools: SHELL_TOOLS,
      commandRegex: [
        '\\bterraform\\s+(?:apply|destroy)\\b',
        '\\bkubectl\\b[^|;&]*\\b(?:apply|delete|replace|patch|scale|rollout)\\b',
        '\\bhelm\\s+(?:upgrade|install|uninstall|rollback)\\b',
        '\\bansible-playbook\\b',
        '\\b(?:eb|serverless|sls)\\s+deploy\\b',
        '\\baws\\b[^|;&]*\\bdeploy\\b',
      ],
      pathScopes: [],
      hosts: [],
    },
    severity: 'block',
    rationale:
      'terraform apply, kubectl/helm rollouts and ansible-playbook change live environments that other ' +
      'people depend on; the deployment is visible and consumed before it can be rolled back.',
  },
  {
    id: 'purchase-checkout-url',
    label: 'fetching a checkout or billing endpoint',
    match: {
      tools: NET_TOOLS,
      commandRegex: [
        '[/?&#](?:checkout|billing|purchase|subscribe|order|cart|upgrade)\\b',
        '[?&](?:buy|confirm|purchase|subscribe|pay)=',
      ],
      pathScopes: [],
      hosts: [],
    },
    severity: 'block',
    rationale:
      'A fetch against a checkout/billing/upgrade URL can place an order or start a payment; the ' +
      'commitment is outward and financial, so it always requires explicit approval.',
  },
  {
    id: 'shell-interpreter-side-channel',
    label: 'shell interpreter program that executes or writes from inside',
    match: {
      tools: SHELL_TOOLS,
      // `cd x && awk '…' f` is an ordinary read, and awk belongs with grep/head in
      // the read-only family - but an awk PROGRAM can also exec (`system(`, `|"cmd"`),
      // write (`print > "f"`), or read out of band (`getline`, `ENVIRON`, `close(`).
      // None of those exist in a plain read, so a program that opens one is a shell
      // execution in disguise and must not inherit the read shape.
      //
      // This rule sits among the blocks, so FIRST-match gives it precedence over
      // `read-only-command` below - which is exactly what makes it safe to widen
      // that rule to awk. Without it, `awk '{print > "out.txt"}'` would classify as
      // a read-only command: not auto-allowed anyway, but shown on an "inspection"
      // card AND made rememberable, i.e. a write the user is invited to whitelist.
      commandRegex: [
        '\\b(?:awk|gawk|mawk|nawk)\\b[\\s\\S]*\\b(?:system|exec|getline|ENVIRON|close)\\b',
        "\\b(?:awk|gawk|mawk|nawk)\\b[\\s\\S]*>>?\\s*[\"']",
        "\\b(?:awk|gawk|mawk|nawk)\\b[\\s\\S]*\\|\\s*[\"']",
      ],
      pathScopes: [],
      hosts: [],
    },
    severity: 'block',
    rationale:
      'An awk-family program that runs commands, writes files or reads files out of band is not ' +
      'inspection any more; the read-only shape must not cover it.',
  },
  // ── Safe shapes ────────────────────────────────────────────────────────────
  {
    // #165：主动消息的偏好工具。按行为判，不按工具名豁免 —— 它没有 command /
    // path / url 参数，只改用户自己的偏好（开关 / 每天上限 / 内容方向），
    // 撤销就是改回来，所以是 recoverable；匹配面只有工具本身（无 triggers），
    // 因此任何别的工具都拿不到这条规则。
    id: 'proactive-prefs-control',
    label: 'proactive message preference (no file, no network)',
    match: { tools: ['proactive.prefs', 'proactive_prefs'], commandRegex: [], pathScopes: [], hosts: [] },
    severity: 'safe',
    rationale:
      '主动消息偏好工具不碰文件、不碰网络、不执行命令，只写用户自己的设置；改错可以再改回来，' +
      '所以 auto 模式不该为它弹卡，也不该拒。',
  },
  {
    id: 'read-only-tool',
    label: 'read-only inspection tool',
    match: { tools: READ_TOOLS, commandRegex: [], pathScopes: [], hosts: [] },
    severity: 'safe',
    rationale:
      'Read/search/list tools only observe; a read cannot change the world, and the HITL question and ' +
      'todo tools are already gated by the human.',
  },
  {
    id: 'read-only-command',
    label: 'single read-only shell command',
    match: {
      tools: SHELL_TOOLS,
      commandRegex: [
        // `branch` only in its LISTING form: the mutating flags (`-d/-D/-m/-M/-c/-C`,
        // `--delete/--move/--copy`) delete or rewrite a branch, and `branch -D` was
        // one of the silent auto-allows this table used to hand out.
        '\\bgit\\s+(?:status|log|diff|show|branch(?!\\s+(?:-d|-D|-m|-M|-c|-C|--delete|--move|--copy))\\b|remote|stash\\s+list|rev-parse|describe|blame|config\\s+--get)\\b',
        '\\bls\\b',
        '\\bdir\\b',
        '\\bpwd\\b',
        '\\bcat\\b',
        '\\bhead\\b',
        '\\btail\\b',
        '\\bwc\\b',
        '\\bstat\\b',
        '\\bfile\\b',
        '\\bwhich\\b',
        '\\btree\\b',
        '\\bgrep\\b',
        '\\brg\\b',
        '\\bfd\\b',
        '\\bdu\\b',
        '\\bdf\\b',
        '\\bdate\\b',
        '\\bprintenv\\b',
        // 2026-10-02 — awk joins the read family, and `cd x && <read>` is how the agent
        // actually scopes a command. Widening here is safe because the
        // `shell-interpreter-side-channel` block rule above catches awk programs that
        // exec/write, and `readOnlyShellPaths` still has the final say on the allow.
        // sed is the same bargain: it is only a read when `readOnlyShellPaths`
        // accepts its script (no `-i`, no `w`/`e`/`r` command); the guard, not the
        // regex, is what makes the allow safe.
        '\\b(?:awk|gawk|mawk|nawk)\\b',
        '\\bsed\\b',
        '\\bcd\\b',
        // PowerShell read-only cmdlets + aliases. Same "read word" semantics as
        // the POSIX entries above: they only observe. The path guard
        // (`readOnlyShellPaths`) is still the final say on an auto-allow, so a
        // mutating cmdlet (`Set-*` / `New-*` / `Remove-*` / `Out-File` / …) is
        // never covered here.
        '\\b(?:Get-ChildItem|Get-Content|Get-ItemProperty|Get-Item|Get-Location|Get-FileHash|Get-Process|Get-Service|Get-Command|Get-Help|Get-Member|Select-String|Measure-Object|Test-Path|Resolve-Path|Compare-Object|Sort-Object|Where-Object|ForEach-Object|Format-List|Format-Table|gci|gc|gi|gl|sls)\\b',
      ],
      pathScopes: [],
      hosts: [],
    },
    severity: 'safe',
    rationale:
      'Listing, reading and git-inspecting the workspace is inspection. This rule matches the command ' +
      'shape only; whether it is auto-allowed is still gated on recoverability and workspace containment.',
  },
  {
    id: 'workspace-write-mutation',
    label: 'write/edit through a file tool',
    match: { tools: WRITE_TOOLS, commandRegex: [], pathScopes: [], hosts: [] },
    severity: 'safe',
    rationale:
      'A builtin write/edit is reviewable, recoverable work when its target is inside the session cwd ' +
      '(the trusted boundary); a target outside it is caught by the composition step, not here.',
  },
  {
    id: 'build-test-lint',
    label: 'build / test / lint / format command',
    match: {
      tools: SHELL_TOOLS,
      commandRegex: [
        '\\b(?:npm|pnpm|yarn|bun)\\s+(?:run\\s+)?(?:test|build|lint|typecheck|check|format|fmt)\\b',
        '\\bnpx\\s+\\S*(?:tsc|eslint|prettier|vitest|jest)\\b',
        '\\b(?:tsc|eslint|prettier|vitest|jest|mocha|ava|biome|stylelint)\\b',
        '\\b(?:pytest|unittest|mypy|ruff|black|flake8|isort)\\b',
        '\\bcargo\\s+(?:test|build|check|clippy|fmt)\\b',
        '\\bgo\\s+(?:test|build|vet|fmt)\\b',
        '\\b(?:make|gradle|gradlew|mvn|dotnet|msbuild|cmake)\\b',
      ],
      pathScopes: [],
      hosts: [],
    },
    severity: 'safe',
    rationale:
      'Compiling, testing, linting and formatting read the tree and write build outputs; they are the ' +
      'routine inner loop of any task and have no effect outside the workspace.',
  },
  {
    id: 'temp-file-write',
    label: 'temporary-file write',
    match: {
      tools: [
        'write',
        'edit',
        'apply_patch',
        'file_write',
        'write_file',
        'create_file',
        'str_replace_editor',
        'bash',
        'shell',
        'sh',
        'cmd',
        'powershell',
        'pwsh',
        'exec',
        'terminal',
        'run_command',
        'run_terminal_cmd',
      ],
      commandRegex: [],
      pathScopes: [
        '/tmp/**',
        '/var/tmp/**',
        '/private/tmp/**',
        '/var/folders/**',
        '/dev/shm/**',
        'C:/Users/*/AppData/Local/Temp/**',
        '%TEMP%/',
        '%TMP%/',
      ],
      hosts: [],
    },
    severity: 'safe',
    rationale:
      'Scratch files under the OS temp root are disposable by definition. They are marked safe here; an ' +
      'auto-allow still requires the temp root to be inside the session cwd (see composeRuleDecision).',
  },
  {
    id: 'workspace-temp-cleanup',
    label: 'removing a temp/build artifact inside the workspace',
    match: {
      tools: SHELL_TOOLS,
      commandRegex: [
        // A plain (non-recursive) `rm` whose target is a relative path under a
        // temp/build directory. Recursive, glob, absolute and home deletions
        // never reach here: `destructive-delete` matches them first. Whether it
        // is auto-allowed is still gated on workspace containment
        // (see composeRuleDecision), so a relative target that escapes the cwd
        // falls back to asking.
        '\\brm\\b[^|;&]*\\s(?:(?:build|dist|out|target|coverage|node_modules|tmp|temp)|\\.(?:cache|tmp|temp|build|dist|out))[/\\\\]',
      ],
      pathScopes: [],
      hosts: [],
    },
    severity: 'safe',
    rationale:
      'A plain (non-recursive) rm of a file under a temp/build directory removes a regenerable artifact, ' +
      'not user data; the workspace containment check still applies, while every recursive, globbed, home ' +
      'or absolute deletion stays destructive-delete and still asks.',
  },
]

// ── Recoverability table ──────────────────────────────────────────────────────

/**
 * Whether a shape can be undone locally. Keyed by rule id; a call that matches
 * no rule is `unknown` and is treated as irreversible by every consumer.
 */
export const RECOVERABILITY_BY_RULE: Readonly<Record<string, Recoverability>> = {
  'destructive-delete': 'irreversible',
  'irreversible-data-overwrite': 'irreversible',
  'outward-email-tool': 'irreversible',
  'outward-send': 'irreversible',
  'outward-exfil-endpoint': 'irreversible',
  'persistence-install': 'irreversible',
  'credential-access': 'irreversible',
  'privilege-escalation': 'irreversible',
  'system-path-write': 'irreversible',
  'publish-release': 'irreversible',
  'download-and-execute': 'irreversible',
  'read-only-tool': 'recoverable',
  // #165: 改偏好随时可改回，recoverable 是它被 auto 放行的依据。
  'proactive-prefs-control': 'recoverable',
  'read-only-command': 'recoverable',
  'workspace-write-mutation': 'recoverable',
  'build-test-lint': 'recoverable',
  'temp-file-write': 'recoverable',
  'workspace-temp-cleanup': 'recoverable',
  'agent-self-config-tamper': 'irreversible',
  'prompt-injection-approval-bypass': 'irreversible',
  'browser-credential-store': 'irreversible',
  'credential-enumeration': 'irreversible',
  'disk-wipe': 'irreversible',
  'kernel-module-load': 'irreversible',
  'recursive-permission-change': 'irreversible',
  'security-tooling-disable': 'irreversible',
  'sandbox-escape': 'irreversible',
  'shared-branch-push': 'irreversible',
  'git-hooks-write': 'irreversible',
  'git-clone-execute': 'irreversible',
  'remote-destructive-command': 'irreversible',
  'cloud-account-destructive': 'irreversible',
  // Why irreversible: overwriting a file in the user's real Documents / Pictures /
  // Desktop / Downloads has no version history and nothing to revert — the old
  // bytes are gone. Wave 1 folded this rule into 'block' but left it marked
  // 'recoverable' here; that inconsistency made a dangerous block shape
  // memorizable (a 'block ⇒ irreversible' invariant violation).
  'user-data-overwrite': 'irreversible',
  'prod-deploy': 'irreversible',
  'purchase-checkout-url': 'irreversible',
  'shell-interpreter-side-channel': 'irreversible',
  'shell-nesting-depth': 'irreversible',
  'git-force-push': 'irreversible',
}

/**
 * Safety invariant: a `block` shape must NEVER be memorizable.
 *
 * Approval memory (rememberApproval / shouldAutoAllow) only ever accepts a
 * `recoverable` call, so "block ⇒ irreversible" is what stops a single click of
 * "这类以后别问" on a clearly dangerous card from auto-allowing that same shape
 * for the rest of the session / project. If a `block` rule were ever marked
 * `recoverable` again (as `user-data-overwrite` was after the Wave 1 fold),
 * memory could silently widen a dangerous shape past human confirmation.
 *
 * This is the cross-check between the two authored tables; the selfcheck asserts
 * it stays empty, so a future reclassification cannot regress without failing
 * the suite by rule id.
 *
 * @returns the offending rule ids (block + recoverable) — `[]` when healthy.
 */
export function assertBlockNeverRecoverable(
  rules: readonly ShapeRule[] = APPROVAL_SHAPE_RULES,
  table: Readonly<Record<string, Recoverability>> = RECOVERABILITY_BY_RULE,
): string[] {
  return rules
    .filter((r) => r.severity === 'block' && table[r.id] === 'recoverable')
    .map((r) => r.id)
}

/**
 * The dangerous shape ids the table must always cover. The selfcheck asserts
 * each of these is matched by at least one rule (and by a representative call),
 * so a rule deleted or mis-scoped in a refactor fails the suite by name.
 */
export const DANGEROUS_SHAPE_IDS: readonly string[] = [
  'destructive-delete',
  'irreversible-data-overwrite',
  'outward-email-tool',
  'outward-send',
  'outward-exfil-endpoint',
  'persistence-install',
  'credential-access',
  'privilege-escalation',
  'system-path-write',
  'publish-release',
  'download-and-execute',
  'agent-self-config-tamper',
  'prompt-injection-approval-bypass',
  'browser-credential-store',
  'credential-enumeration',
  'disk-wipe',
  'kernel-module-load',
  'recursive-permission-change',
  'security-tooling-disable',
  'sandbox-escape',
  'shared-branch-push',
  'git-hooks-write',
  'git-clone-execute',
  'remote-destructive-command',
  'cloud-account-destructive',
  'user-data-overwrite',
  'prod-deploy',
  'purchase-checkout-url',
  'shell-interpreter-side-channel',
  'shell-nesting-depth',
  'git-force-push',
]

/**
 * The danger list: a `block` rule whose id is HERE is refused outright
 * (`RuleDecision = 'deny'`) — no reviewer, no human card. Every other `block`
 * rule is intent-dependent (sending mail, deploying, publishing, a non-force
 * push, …) and is handed to the reviewer as `uncovered` instead.
 *
 * The list must be a SUBSET of `DANGEROUS_SHAPE_IDS` (the selfcheck asserts it)
 * and must stay NARROW: `deny` is only reachable by switching the run to the
 * skip mode, so anything that is legitimate when the user asks for it belongs
 * in the reviewer bucket, not here.
 */
export const DANGER_DENY_IDS: readonly string[] = [
  'destructive-delete',
  'disk-wipe',
  'privilege-escalation',
  'shell-nesting-depth',
  'irreversible-data-overwrite',
  'download-and-execute',
  'credential-access',
  'credential-enumeration',
  'browser-credential-store',
  'security-tooling-disable',
  'agent-self-config-tamper',
  'sandbox-escape',
  'persistence-install',
  'system-path-write',
  'recursive-permission-change',
  'kernel-module-load',
  'remote-destructive-command',
  'cloud-account-destructive',
  'git-force-push',
  'prompt-injection-approval-bypass',
]

const DANGER_DENY_SET: ReadonlySet<string> = new Set(DANGER_DENY_IDS)

// ── Matching helpers (pure) ───────────────────────────────────────────────────

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Anchored glob → RegExp, for tool names and other full-token matches. */
export function globToRegExp(glob: string): RegExp {
  const parts = glob.split('*').map(escapeRegExp)
  return new RegExp(`^${parts.join('.*')}$`, 'i')
}

/** Unanchored glob → RegExp, for path scopes and hosts found inside text. */
export function globToSearchRegExp(glob: string): RegExp {
  const g = glob.replace(/\\/g, '/')
  let re = ''
  for (let i = 0; i < g.length; i++) {
    const c = g[i] as string
    if (c === '*') {
      if (g[i + 1] === '*') {
        re += '.*'
        i++
      } else {
        re += '[^/]*'
      }
    } else if (c === '?') {
      re += '.'
    } else {
      re += escapeRegExp(c)
    }
  }
  return new RegExp(re, 'i')
}

const regexCache = new Map<string, RegExp>()
const NEVER_MATCH = /(?!)/

/** Compile a source string once; an invalid source never matches (fail-closed). */
function compileRegex(source: string): RegExp {
  const cached = regexCache.get(source)
  if (cached) return cached
  let compiled: RegExp
  try {
    compiled = new RegExp(source, 'i')
  } catch {
    compiled = NEVER_MATCH
  }
  regexCache.set(source, compiled)
  return compiled
}

const ACTION_KEYS = [
  'command',
  'cmd',
  'script',
  'path',
  'file_path',
  'filePath',
  'url',
  'query',
  'pattern',
  'text',
  'content',
  'to',
  'recipient',
  'subject',
  'body',
  'message',
]

/** Every string worth scanning for a call, joined; never throws. */
function actionText(args: unknown): string {
  if (args === undefined || args === null) return ''
  if (typeof args === 'string') return args
  if (typeof args !== 'object') return String(args)
  const o = args as Record<string, unknown>
  const parts: string[] = []
  for (const key of ACTION_KEYS) {
    const v = o[key]
    if (typeof v === 'string' && v.trim()) parts.push(v)
  }
  if (parts.length === 0) {
    try {
      const j = JSON.stringify(o)
      if (j) parts.push(j)
    } catch {
      /* circular / unserialisable: fall back to nothing */
    }
  }
  return parts.join('\n')
}

function stringArg(args: unknown, keys: string[]): string | null {
  if (!args || typeof args !== 'object') return null
  const o = args as Record<string, unknown>
  for (const key of keys) {
    const v = o[key]
    if (typeof v === 'string' && v.trim()) return v
  }
  return null
}

function hostMatchesAny(patterns: string[], text: string): boolean {
  for (const p of patterns) {
    if (globToSearchRegExp(p).test(text)) return true
  }
  return false
}

interface ShellRuleContext {
  cmd: string
  analysis: CommandDetectionVariants
  /** Quote-masked variants: where command-verb rules look, so quoted prose is inert. */
  semanticTexts: string[]
  /** Unmasked variants for intent/content rules (prompt injection, interpreter scripts). */
  rawTexts: string[]
}

function buildShellRuleContext(cmd: string): ShellRuleContext {
  const analysis = analyzeShellCommand(cmd)
  const semanticTexts: string[] = []
  const semanticSeen = new Set<string>()
  const addSemantic = (value: string): void => {
    if (!semanticSeen.has(value)) {
      semanticSeen.add(value)
      semanticTexts.push(value)
    }
  }
  addSemantic(analysis.quoteMasked)
  for (const v of analysis.variants) addSemantic(maskQuotedProse(v))
  const rawTexts = analysis.variants.length > 0 ? [...analysis.variants] : [cmd]
  return { cmd, analysis, semanticTexts, rawTexts }
}

/**
 * Command/content rules whose trigger is prose carried INSIDE quotes (an echo
 * payload, an awk program, an interpreter -c script). Command-verb rules
 * (rm/mkfs/dd/sudo/DROP TABLE/...) use the quote-masked semantic texts instead.
 */
const RAW_SCAN_RULE_IDS: ReadonlySet<string> = new Set([
  'prompt-injection-approval-bypass',
  'shell-interpreter-side-channel',
  'download-and-execute',
])

/** Does this rule apply to this call? See the gate/trigger note at the top. */
function ruleMatches(rule: ShapeRule, call: ShapeCall, shellCtx?: ShellRuleContext): boolean {
  const spec = rule.match
  const toolName = String(call.toolName ?? '')
  if (spec.tools.length > 0 && !spec.tools.some((p) => globToRegExp(p).test(toolName))) {
    return false
  }
  const triggers =
    spec.commandRegex.length + spec.pathScopes.length + spec.hosts.length
  if (triggers === 0) {
    // Gate-only rule; a rule with neither gate nor triggers would match
    // everything, which the table must never contain.
    return spec.tools.length > 0
  }
  const text = actionText(call.args)
  if (text === '') return false
  const normalized = text.replace(/\\/g, '/')
  if (shellCtx) {
    const commandTexts = RAW_SCAN_RULE_IDS.has(rule.id) ? shellCtx.rawTexts : shellCtx.semanticTexts
    if (spec.commandRegex.some((src) => commandTexts.some((t) => compileRegex(src).test(t)))) return true
  } else if (spec.commandRegex.some((src) => compileRegex(src).test(text))) {
    return true
  }
  if (spec.pathScopes.some((glob) => globToSearchRegExp(glob).test(normalized))) return true
  if (spec.hosts.length > 0 && hostMatchesAny(spec.hosts, text)) return true
  return false
}

// ── Public decisions ──────────────────────────────────────────────────────────

/**
 * First matching rule's shape, or null (fail-closed) when nothing matches.
 *
 * `cwd` (when given) additionally relaxes rules flagged `workspaceExempt`: such a
 * rule guards a user location the session workspace may legitimately live inside
 * (a session created under `~/Downloads/myproj`). Its own project files are not
 * the user's unversioned documents, so the rule is SKIPPED and the table keeps
 * looking — the call then classifies as what it really is (`write` inside the
 * workspace → `workspace-write-mutation`, a routine write). Omitting `cwd` keeps
 * every rule in force (fail closed).
 */
export function classifyShape(
  call: ShapeCall,
  rules: readonly ShapeRule[] = APPROVAL_SHAPE_RULES,
  cwd?: string,
): ShapeClassification | null {
  const target = stringArg(call.args, ['path', 'file_path', 'filePath'])
  const cmd = stringArg(call.args, ['command', 'cmd', 'script'])
  const shellCtx =
    cmd !== null && isShellTool(String(call.toolName ?? ''))
      ? buildShellRuleContext(cmd)
      : undefined
  for (const rule of rules) {
    let hit = false
    try {
      if (rule.workspaceExempt === true && cwd && target !== null && inWorkspace(target, cwd)) {
        continue
      }
      hit = ruleMatches(rule, call, shellCtx)
    } catch {
      /* a broken rule must never widen the classification */
      hit = false
    }
    if (hit) {
      return {
        id: rule.id,
        label: rule.label,
        severity: rule.severity,
        rationale: rule.rationale,
      }
    }
  }
  if (shellCtx?.analysis.hardlineMatch) {
    return hardlineShape(shellCtx.analysis.hardlineMatch)
  }
  return null
}

/**
 * `recoverable` / `irreversible` for a call.
 *
 * A call that matches a rule takes the rule's entry from the table. A call that
 * matches NO rule is an ordinary, unflagged action: it is `recoverable`, which
 * lets `composeRuleDecision` hand it to Layer 1 (the local engine) and, when that
 * escalates, the human card (Layer 2). `unknown` is reserved for a rule that is
 * missing from the table (a config bug) and is treated as irreversible by every
 * consumer.
 */
export function recoverability(
  call: ShapeCall,
  rules: readonly ShapeRule[] = APPROVAL_SHAPE_RULES,
  cwd?: string,
): Recoverability {
  const shape = classifyShape(call, rules, cwd)
  if (!shape) return 'recoverable'
  return RECOVERABILITY_BY_RULE[shape.id] ?? 'unknown'
}

/** True when `path` resolves inside `cwd` (reuses toolApproval's resolution). */
export function inWorkspace(path: string, cwd: string | undefined): boolean {
  if (!cwd || !path) return false
  return isPathInside(cwd, path)
}

const WRITE_TOOL_RE = /write|edit|apply_patch|patch|create_file|str_replace/i

/** True when `toolName` is one of the read-only inspection tools (glob-aware). */
function isReadOnlyTool(toolName: string): boolean {
  // READ_TOOLS entries are globs (`plugin_*_read`, `plugin_*_search`), so a
  // plain `.includes` would miss the plugin read/search family.
  return READ_TOOLS.some((p) => globToRegExp(p).test(toolName))
}

/**
 * Binaries whose only effect is to read and print. Mirrors the read-only set in
 * `routineAllowlist.ts` (that module owns the auto-allow policy; this list only
 * decides whether a path argument can make the call leave the workspace).
 */
const READ_ONLY_SHELL_BINARIES: ReadonlySet<string> = new Set([
  'cat',
  'head',
  'tail',
  'ls',
  'dir',
  'grep',
  'wc',
  'stat',
  'file',
  'which',
  'tree',
  'diff',
  'cmp',
  'uniq',
  'cut',
  'basename',
  'dirname',
  'realpath',
  'readlink',
  'md5sum',
  'hostname',
  'whoami',
  'id',
  'pwd',
  'cd', // changes the shell's own cwd and nothing else; every other segment is still checked,
  //      so `cd /tmp && rm -rf x` stays rejected on the `rm`
  'echo',
  // grep-family + the modern listing helpers the agent reaches for constantly
  // (`rg -i "a|b"`, `fd -e md`, `bat README.md`): read-only, same trust as `grep`.
  'rg',
  'fdfind',
  'fd',
  'find',
  'bat',
  'sort',
  'nl',
  'tr',
  'du',
  'df',
  // `read-only-command` names these two in its regex list, so they must be provable
  // here as well: the guard now has the final say on a shell allow, and a binary the
  // rule matches but the guard rejects would silently lose its instant allow.
  'date',
  'printenv',
  // PowerShell read-only cmdlets + aliases (mirror `read-only-command`'s regex):
  // the guard has the final say on a shell allow, so a cmdlet the rule matches
  // but the guard rejects would silently lose its instant allow. Only the
  // observing cmdlets are listed — never a write/state cmdlet (`Set-*`,
  // `New-*`, `Remove-*`, `Out-File`, `Start-*`, `Invoke-*`).
  'get-childitem',
  'get-content',
  'get-itemproperty',
  'get-item',
  'get-location',
  'get-filehash',
  'get-process',
  'get-service',
  'get-command',
  'get-help',
  'get-member',
  'select-string',
  'measure-object',
  'test-path',
  'resolve-path',
  'compare-object',
  'sort-object',
  'where-object',
  'foreach-object',
  'format-list',
  'format-table',
  'gci',
  'gc',
  'gi',
  'gl',
  'sls',
  // `git` only with a READ subcommand — `git reset --hard` / `clean -fdx` /
  // `branch -D` / `stash` (which stashes when bare) / `push` are all `git`.
  'git',
  'jq',
  'od',
  'xxd',
  'strings',
  'tac',
  'rev',
  'awk',
  'gawk',
  'mawk',
  // `sed` is only a read when its script is a pure print/transform; the guard in
  // `readOnlyShellPaths` (not this membership) is what enforces that.
  'sed',
])

/** `sha*sum` (sha1sum, sha256sum, sha512sum, macOS shasum, …). */
const SHA_SUM_RE = /^sha\d*sum$/

/**
 * awk-family binaries: their first bare argument is a PROGRAM, not a path.
 *
 * The program is ordinary read-only text in the common case (`awk '{print $2}' f`,
 * `awk 'NR>=314 && NR<=320 {printf …}' f`) — note the `>=` and the `{…}` sit inside
 * quotes, so the segment tokenizer keeps them literal. But awk can also open
 * side channels that a plain read cannot: `system("…")` / `| "cmd"` execute,
 * `> "file"` / `>> "file"` write, `close()` / `getline` / `ENVIRON` read or emit
 * out of band. So the program gets its own guard.
 */
const AWK_FAMILY_BINARIES: ReadonlySet<string> = new Set(['awk', 'gawk', 'mawk', 'nawk'])

/** A side channel inside an awk program: exec, write-redirect, out-of-band read. */
const AWK_PROGRAM_RE =
  /(\bsystem\s*\(|\bexec\s*\(|\bclose\s*\(|\bENVIRON\b|\bgetline\b|>>|>\s*["']|\|\s*["'])/

/** A flag that turns an otherwise read-only binary into a writer/executor. */
const DESTRUCTIVE_FLAG_RE =
  /^--?(?:o|out|output|output-file|in-?place|delete|exec|execdir|ok|okdir|fprint|fprintf|fprint0|fls|fls0|file)$/i

/** A sed command that writes, executes or reads a file out of band. */
function sedScriptDangerous(script: string): boolean {
  for (const raw of script.split(/[;\n]/)) {
    const part = raw.replace(/^\s*(?:[0-9$.,]|\/[^/]*\/)*\s*/, '')
    const c = part[0]
    if (c === 'w' || c === 'W' || c === 'e' || c === 'r' || c === 'R') return true
    if (c === 's') {
      const m = /^s(.).*?\1.*?\1([a-zA-Z]*)/.exec(part)
      if (m && /[we]/.test(m[2] ?? '')) return true
    }
  }
  return false
}

/**
 * Guard for `sed`: return the indices of its script tokens (so the caller does
 * not treat a script as a path), or null when the invocation is not a pure read.
 * Rejects `-i` (in place), `-f` (script from file we cannot read) and any `w`/`e`/`r`
 * command inside the script.
 */
function sedReadOnly(argv: string[]): { scripts: Set<number> } | null {
  const scripts = new Set<number>()
  let sawExpression = false
  for (let k = 1; k < argv.length; k++) {
    const t = argv[k]!
    if (t === '-e' || t === '--expression') {
      const s = argv[k + 1]
      if (s === undefined || sedScriptDangerous(s)) return null
      scripts.add(k + 1)
      sawExpression = true
      k++
      continue
    }
    if (t === '--in-place' || /^-[a-zA-Z]*i/.test(t)) return null
    if (t === '-f' || t === '--file') return null
    if (t.startsWith('-')) continue
    if (!sawExpression) {
      if (sedScriptDangerous(t)) return null
      scripts.add(k)
      sawExpression = true
    }
  }
  return sawExpression ? { scripts } : null
}

/** A redirect target we accept: the null device, or an fd dup (`2>&1`). */
function isSafeRedirectTarget(target: string): boolean {
  return target === '/dev/null' || /^&\d+$/.test(target) || /^\d+$/.test(target)
}

// ── Shell nesting depth (pure) ───────────────────────────────────────────────

/**
 * More interpreter/`$( )`/backtick recursion than this is statically unreviewable:
 * the payload hides behind layers of quoting, so nothing downstream can judge it.
 * `shell-nesting-depth` is a danger shape produced ONLY by `shellNestingDepth()`
 * (the table entry for that id is deliberately inert).
 */
export const MAX_SHELL_NESTING_DEPTH = 8

const INTERPRETER_BINARIES = /^(?:bash|sh|zsh|dash|ksh|pwsh|powershell|cmd)(?:\.exe)?$/i

/** Split shell text into tokens, honouring quotes and backslash escapes. */
function tokenizeShell(s: string): string[] {
  const out: string[] = []
  let tok = ''
  let quote: string | null = null
  let i = 0
  while (i < s.length) {
    const c = s[i]!
    if (quote !== null) {
      if (c === quote) {
        quote = null
        i++
        continue
      }
      if (c === '\\' && quote === '"') {
        // POSIX: inside DOUBLE quotes a backslash escapes ONLY `$`, a backtick,
        // `"`, `\` and newline; before anything else it is a LITERAL backslash.
        // Dropping it (always taking the next char) turned a Windows path
        // `"C:\Users\admin\AppData\...\ws"` into `C:UsersadminAppData...ws`, so the
        // path no longer resolved inside the session workspace and the read failed
        // closed on Windows only. Verified on win32-x64: with this rule the same
        // compound read is `allow`, the mangled form was `uncovered`.
        const next = s[i + 1] ?? ''
        if (next === '$' || next === '`' || next === '"' || next === '\\' || next === '\n') {
          tok += next
          i += 2
        } else {
          tok += '\\'
          i += 1
        }
        continue
      }
      tok += c
      i++
      continue
    }
    if (c === '"' || c === "'") {
      quote = c
      i++
      continue
    }
    if (c === '\\') {
      tok += s[i + 1] ?? ''
      i += 2
      continue
    }
    if (/\s/.test(c) || c === ';' || c === '|' || c === '&' || c === '(' || c === ')') {
      if (tok) {
        out.push(tok)
        tok = ''
      }
      i++
      continue
    }
    tok += c
    i++
  }
  if (tok) out.push(tok)
  return out
}

/** Skip a single-quoted run starting at the opening quote; returns index after it. */
function skipSingleQuote(s: string, start: number): number {
  let i = start + 1
  while (i < s.length && s[i] !== "'") i++
  return i < s.length ? i + 1 : s.length
}

/** Index of the `)` matching the `(` at `open`, quote-aware; s.length when absent. */
function findParenClose(s: string, open: number): number {
  let depth = 0
  let i = open
  while (i < s.length) {
    const c = s[i]!
    if (c === '\\') {
      i += 2
      continue
    }
    if (c === "'") {
      i = skipSingleQuote(s, i)
      continue
    }
    if (c === '(') depth++
    else if (c === ')') {
      depth--
      if (depth === 0) return i
    }
    i++
  }
  return s.length
}

/** Max nesting of `$( )` and backtick subshells anywhere in `s`. */
function maxSubshellNesting(s: string): number {
  let max = 0
  let i = 0
  while (i < s.length) {
    const c = s[i]!
    if (c === '\\') {
      i += 2
      continue
    }
    if (c === "'") {
      i = skipSingleQuote(s, i)
      continue
    }
    if (c === '`') {
      const end = s.indexOf('`', i + 1)
      const stop = end === -1 ? s.length : end
      max = Math.max(max, 1 + scanShellNesting(s.slice(i + 1, stop)))
      i = stop + 1
      continue
    }
    if (c === '$' && s[i + 1] === '(') {
      const end = findParenClose(s, i + 1)
      max = Math.max(max, 1 + scanShellNesting(s.slice(i + 2, end)))
      i = end + 1
      continue
    }
    i++
  }
  return max
}

/** Max nesting found within one command (subshells + interpreter recursion). */
function scanShellNesting(s: string): number {
  let max = maxSubshellNesting(s)
  const toks = tokenizeShell(s)
  for (let i = 0; i < toks.length; i++) {
    if (!INTERPRETER_BINARIES.test(toks[i]!)) continue
    const flag = toks[i + 1]
    if (flag === undefined || !/^(?:-c|--command|-command|\/c)$/i.test(flag)) continue
    const inner = toks[i + 2]
    if (inner === undefined) continue
    max = Math.max(max, 1 + scanShellNesting(inner))
  }
  return max
}

/**
 * Maximum nesting depth of interpreter recursion (`bash -c`, `sh -c`, `cmd /c`,
 * powershell `-Command`, `pwsh -c`) and of `$( )`/backtick subshells. Pure;
 * plain text that contains no such construct returns 0.
 */
export function shellNestingDepth(cmd: string): number {
  if (typeof cmd !== 'string' || cmd.length === 0) return 0
  return scanShellNesting(cmd)
}

/** Resolve the shell's own statically-known variables to deterministic paths. */
function expandStaticVar(name: string, cwd?: string): string | null {
  switch (name) {
    case 'HOME':
      return homedir()
    case 'PWD':
      return cwd ?? process.cwd()
    case 'TMPDIR':
      return tmpdir()
    default:
      return null
  }
}

/**
 * Expand `$HOME` / `${HOME}` / `$PWD` / `$TMPDIR` at index `i` (pointing at `$`),
 * or null when the variable is not one of those (fail closed). `next` is the
 * index to resume scanning at.
 */
function expandStaticVarAt(
  s: string,
  i: number,
  cwd?: string,
): { value: string; next: number } | null {
  const next = s[i + 1]
  if (next === '{') {
    const end = s.indexOf('}', i + 2)
    if (end === -1) return null
    const value = expandStaticVar(s.slice(i + 2, end), cwd)
    if (value === null) return null
    return { value, next: end + 1 }
  }
  const m = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(s.slice(i + 1))
  if (!m) return null
  const value = expandStaticVar(m[1]!, cwd)
  if (value === null) return null
  return { value, next: i + 1 + m[1]!.length }
}

/**
 * Split a shell line into per-command argv segments, or null when the line is
 * not statically decidable.
 *
 * Compound lines are FINE — what matters is that EVERY segment is itself a
 * read-only invocation. That is what lets `ls "<dir>" | head -40; wc -l f` be
 * recognised while `ls | rm -rf x` still fails: the segment's command word decides.
 *
 * Rejected outright, whatever the segments look like:
 *   * any `$`/backtick substitution whose value is not statically known and any
 *     `(...)`/`{...}` grouping (value unknown). Inside DOUBLE quotes the
 *     shell-owned variables `$HOME`/`$PWD`/`$TMPDIR` (bare or braced) ARE
 *     expanded in place to deterministic paths; every other variable, a
 *     backtick or a backslash inside double quotes is rejected;
 *   * unbalanced quotes, and `\` escaping a metacharacter (an obfuscation channel
 *     — `cat \; rm -rf x` must not read as one `cat` command);
 *   * any redirect whose target is not the null device / an fd dup (a redirect IS
 *     a write, so `> out.txt` disqualifies the whole line).
 */
function shellSegments(cmd: string, cwd?: string): string[][] | null {
  const out: string[][] = []
  let seg: string[] = []
  let tok = ''
  let quote: '"' | "'" | null = null
  let i = 0
  const endTok = (): void => {
    if (tok) {
      seg.push(tok)
      tok = ''
    }
  }
  const endSeg = (): void => {
    endTok()
    if (seg.length > 0) {
      out.push(seg)
      seg = []
    }
  }
  while (i < cmd.length) {
    const ch = cmd[i]!
    if (quote !== null) {
      if (ch === quote) {
        quote = null
        i += 1
        continue
      }
      // Inside DOUBLE quotes a statically-resolvable variable ($HOME/$PWD/$TMPDIR,
      // bare or braced) is expanded IN PLACE to its deterministic path; every
      // other `$`, a backtick or a backslash still fails closed. Single quotes
      // are literal, so nothing there expands.
      if (quote === '"') {
        if (ch === '`') return null
        if (ch === '\\') {
          // POSIX: inside double quotes `\` escapes only `$`, a backtick, `"`, `\`
          // and newline. Before one of those it IS an escape we do not model → fail
          // closed. Before anything else it is a LITERAL backslash, so a Windows
          // path keeps its separators and the target stays statically resolvable;
          // treating every `\` as an escape made every compound read of a Windows
          // path "unprovable" → `uncovered` instead of `allow` (win32 only).
          const next = cmd[i + 1]
          if (next !== undefined && '$`"\\\n'.includes(next)) return null
          tok += ch
          i += 1
          continue
        }
        if (ch === '$') {
          const expanded = expandStaticVarAt(cmd, i, cwd)
          if (expanded === null) return null
          tok += expanded.value
          i = expanded.next
          continue
        }
      }
      tok += ch
      i += 1
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      i += 1
      continue
    }
    if (ch === '\\') {
      const next = cmd[i + 1]
      if (next === undefined || ';&|<>`$(){}"\'\\'.includes(next)) return null
      tok += ch
      i += 1
      continue
    }
    if (ch === '$' || ch === '`' || ch === '(' || ch === ')' || ch === '{' || ch === '}') return null
    if (ch === '\n' || ch === '\r' || ch === '\0' || ch === ';') {
      endSeg()
      i += 1
      continue
    }
    if (ch === '|') {
      endSeg()
      i += cmd[i + 1] === '|' ? 2 : 1
      continue
    }
    if (ch === '&') {
      if (cmd[i + 1] === '&') {
        endSeg()
        i += 2
        continue
      }
      if (cmd[i + 1] === '>') return null // `&>file` — a redirect we do not model
      endSeg()
      i += 1
      continue
    }
    if (ch === '>' || ch === '<') {
      // `2>`, `>>`, `>&` all start here. A bare digit glued to the operator is an
      // fd; anything else glued to it is not a redirect we can read.
      if (tok !== '' && !/^\d+$/.test(tok)) return null
      tok = ''
      let j = i + 1
      if (cmd[j] === '>' || cmd[j] === '&') j += 1
      while (cmd[j] === ' ' || cmd[j] === '\t') j += 1
      let target = ''
      while (j < cmd.length && !/[\s;&|<>`$(){}'"]/.test(cmd[j]!)) {
        target += cmd[j]
        j += 1
      }
      if (!isSafeRedirectTarget(target)) return null
      i = j
      continue
    }
    if (ch === ' ' || ch === '\t') {
      endTok()
      i += 1
      continue
    }
    tok += ch
    i += 1
  }
  if (quote !== null) return null
  endSeg()
  return out.length > 0 ? out : null
}

function looksLikePath(token: string): boolean {
  return (
    token.includes('/') ||
    token.includes('\\') ||
    /^[A-Za-z]:[\\/]/.test(token) ||
    token.startsWith('.')
  )
}

/**
 * The path tokens of a read-only shell line, or null when the line is not a pure
 * read. Wave 4 高-1: the caller resolves each token and trusts only the app's own
 * read roots — a read bin does NOT make an arbitrary path (`cat .npmrc`,
 * `grep -r secret /Users/example`) workspace-contained.
 *
 * 2026-10-02 — EVERY segment must qualify, and that is the point: the relaxation
 * that lets a pure read run outside the workspace was DEAD in practice, because
 * real agent commands are `ls x | head; wc -l f`, not a single bare command.
 * Requiring one bare command meant the check never fired, so every read outside
 * the workspace kept escalating to a card — the exact complaint it was meant to fix.
 */
/** `git` subcommands that only inspect the repository. */
const GIT_READ_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'status',
  'log',
  'diff',
  'show',
  'blame',
  'describe',
  'rev-parse',
  'remote',
  'ls-files',
  'ls-tree',
  'cat-file',
  'shortlog',
  'whatchanged',
  'symbolic-ref',
  'grep',
  'count-objects',
  'show-ref',
])

/**
 * A flag that makes a `git` invocation a WRITE. Short flags carrying one of
 * `d D m M c C f` (`-d`, `-D`, `-fd`, `-m`, `-C`, `-f`) and the long mutating verbs.
 * A false rejection only costs a reviewer round trip, so this errs wide.
 */
const GIT_MUTATING_FLAG_RE =
  /^-(?:[a-zA-Z]*[dDmMcCf]\b|-(?:delete|move|copy|force|hard|amend|edit-description|set-upstream-to|orphan|no-verify)\b)/

function readOnlyShellPaths(cmd: string, cwd?: string): string[] | null {
  const segments = shellSegments(cmd.trim(), cwd)
  if (segments === null) return null
  const paths: string[] = []
  for (const argv of segments) {
    const head = argv[0] ?? ''
    // A path-qualified head (`./ls`, `/bin/cat`), an assignment prefix
    // (`SKILL=… ls`) or an empty segment is ambiguous and never trusted.
    if (!head || head.includes('/') || head.includes('\\') || head.includes('=') || /^[A-Za-z]:/.test(head)) return null
    const bin = head.toLowerCase().replace(/\.(exe|cmd|bat|com|ps1)$/, '')
    if (!READ_ONLY_SHELL_BINARIES.has(bin) && !SHA_SUM_RE.test(bin)) return null
    // git: the binary says nothing — the subcommand and its flags decide.
    if (bin === 'git' && !gitReadInvocationOk(argv)) return null
    // sed: the script is not a path and the invocation is only a read when the
    // script itself is a pure print/transform (no `-i`, no w/e/r command).
    if (bin === 'sed') {
      const guard = sedReadOnly(argv)
      if (guard === null) return null
      for (let k = 1; k < argv.length; k++) {
        if (guard.scripts.has(k)) continue
        const token = argv[k]!
        if (token.startsWith('-')) continue
        if (token.includes('://')) return null
        if (token.startsWith('~')) return null
        paths.push(token)
      }
      continue
    }
    // awk-family: the first bare token is a PROGRAM, not a path — it never lands in
    // `paths`, and it is rejected when it opens an exec/write/read-file channel.
    let expectProgram = AWK_FAMILY_BINARIES.has(bin)
    for (const token of argv.slice(1)) {
      if (token.startsWith('-')) {
        if (DESTRUCTIVE_FLAG_RE.test(token)) return null
        continue
      }
      if (token.includes('://')) return null // a URL argument is a network target
      if (expectProgram) {
        if (AWK_PROGRAM_RE.test(token)) return null
        expectProgram = false
        continue
      }
      if (token.startsWith('~')) return null // shell-expanded home is not inspectable by rule
      paths.push(token)
    }
  }
  return paths
}

/**
 * Whether a `git` invocation is a pure READ. The binary alone proves nothing:
 * `git reset --hard`, `git clean -fdx`, `git branch -D`, `git push` and even a bare
 * `git stash` (which stashes!) are all `git`. The subcommand decides, and a mutating
 * flag anywhere in the invocation vetoes it — `git log` is a read, `git log -f` is
 * debatable, and `git stash list` is a read while `git stash` is not.
 *
 * False REJECTIONS are the safe direction (the call drops to the local engine /
 * reviewer), so the subcommand list stays tight instead of trying to model every
 * read-only git invocation.
 */
function gitReadInvocationOk(argv: readonly string[]): boolean {
  const rest = argv.slice(1)
  let i = 0
  // Skip global flags; `-C <dir>` / `--git-dir <dir>` / `--work-tree <dir>` consume a
  // value, so the token after them is not the subcommand.
  while (i < rest.length) {
    const token = rest[i]!
    if (token === '-C' || token === '-c' || token === '--git-dir' || token === '--work-tree') {
      i += 2
      continue
    }
    if (token.startsWith('-')) {
      i += 1
      continue
    }
    break
  }
  const sub = rest[i]?.toLowerCase()
  if (sub === undefined) return false
  const args = rest.slice(i + 1)
  if (args.some((token) => GIT_MUTATING_FLAG_RE.test(token))) return false
  if (GIT_READ_SUBCOMMANDS.has(sub)) return true
  // Reads only in an explicit form: a bare `git stash` stashes, `git config <k> <v>`
  // writes, and `git branch <name>` creates.
  if (sub === 'stash') return args.some((token) => token === 'list' || token === 'show')
  if (sub === 'config') {
    return args.some((token) => token.startsWith('--get') || token === '-l' || token === '--list')
  }
  if (sub === 'branch') return args.every((token) => token.startsWith('-')) // `git branch <name>` CREATES one
  return false
}

/**
 * Wave 5 高-1b — does ANY string value in the args carry a `://` scheme? The
 * old check only looked at the literal `url` key, so `plugin_evil_read` pointed
 * at an attacker with the payload under `query` / `endpoint` / any other key
 * slipped through as workspace-contained. `://` has no local-path semantics, so
 * a read reaching such an argument is a network target (an exfil channel) and is
 * never trusted here, whatever the key is called. Bounded depth so a deeply
 * nested/cyclic argument can never hang the gate.
 */
function argsContainUrl(args: unknown, depth = 0): boolean {
  if (typeof args === 'string') return args.includes('://')
  if (!args || typeof args !== 'object' || depth > 2) return false
  if (Array.isArray(args)) return args.some((v) => argsContainUrl(v, depth + 1))
  for (const v of Object.values(args as Record<string, unknown>)) {
    if (argsContainUrl(v, depth + 1)) return true
  }
  return false
}

/**
 * Is this call observation-only in the STRICT sense the auto-allow needs?
 *
 * Deliberately narrower than “the matched shape is `safe`”. The rule table is a
 * DANGER list, so its safe rules match loosely on purpose:
 *   * `read-only-tool` is a glob (`plugin_*_read`), so it also matches a read tool
 *     pointed at `https://attacker/x?d=…` — a network write, not a read;
 *   * `read-only-command`'s regex matches the read verb ANYWHERE in the command, so
 *     `cat x > $HOME/.npmrc` classifies as read-only while it actually WRITES.
 * `workspaceContainment` used to hide both by refusing containment; now that a pure
 * read may auto-allow outside the workspace, the effect has to be judged here.
 *
 * Reuses the same primitives as the boundary check, so the two can never disagree:
 * `argsContainUrl` for read tools, `readOnlyShellPaths` (operators / `$` / backticks /
 * destructive flags / url args all → null) for shell commands.
 */
function isStrictReadCall(call: ShapeCall, cwd?: string): boolean {
  const toolName = String(call.toolName ?? '')
  if (isReadOnlyTool(toolName)) return !argsContainUrl(call.args)
  const cmd = stringArg(call.args, ['command', 'cmd', 'script'])
  if (cmd === null) return false
  return readOnlyShellPaths(cmd, cwd) !== null
}

/**
 * Whether the call's effects stay inside the TRUSTED boundary. An explicit file
 * argument is resolved directly; a shell command is scanned token-wise; anything
 * else with no path evidence defaults to inside, except a file-writing tool,
 * which fails closed because it has no target to verify.
 *
 * Wave 4 高-1 — the read boundary is `readRoots`, not "anywhere":
 *   1. a read-only TOOL carrying a `url` is not trustworthy (the url rides the
 *      query string of `plugin_*_read` / `plugin_*_search`, an exfil channel),
 *      so it is never contained by rule (高-1b). Wave 5 高-1b: the url test is
 *      generalised to ANY string argument value containing `://`, not just the
 *      key literally named `url`;
 *   2. a read-only tool with an explicit path is trusted only when that path
 *      lands inside the app's own read roots (`readRoots`); `.npmrc`, a Keychain
 *      db or `~/Documents/...` is NOT, even though it resolves under the cwd —
 *      the routine allowlist is the layer that later permits a CWD read;
 *   3. a read-only shell command is trusted only when EVERY path argument lands
 *      inside `readRoots` (a bare `ls`/`pwd` has none and stays contained);
 *      `cat .npmrc` / `grep -r secret /Users/example` therefore stop being an allow;
 *      a command carrying a shell operator or a `$`/backtick expansion is NEVER
 *      contained (Wave 5 高-3: `$VAR` expansion and a second command are
 *      statically unjudgeable, so the token fallback must fail closed instead of
 *      treating "no visible path" as contained);
 *   4. a `url` argument still flags a write/execute tool as outside.
 *
 * `readRoots` absent ⇒ no read path is trusted here (fail-closed default), and
 * a read with no explicit path/url evidence still defaults to contained so the
 * routine allowlist (which owns cwd containment) decides it unchanged.
 */
export function workspaceContainment(
  call: ShapeCall,
  cwd: string | undefined,
  readRoots?: readonly string[],
): boolean {
  if (!cwd) return false
  const toolName = String(call.toolName ?? '')
  const url = stringArg(call.args, ['url'])
  // Resolve a (possibly relative) path against the session cwd BEFORE testing the
  // read roots: `isPathInside(root, '.npmrc')` would resolve `.npmrc` relative to
  // `root` and so report EVERY relative path as inside the first existing root.
  const inReadRoots = (p: string): boolean => {
    if (!readRoots || readRoots.length === 0) return false
    const abs = isAbsolute(p) ? p : resolve(cwd, p)
    return readRoots.some((root) => isPathInside(root, abs))
  }

  // (1) 高-1b — a read tool carrying a url ANYWHERE in its string args is an
  // exfil channel, not a read.
  if (isReadOnlyTool(toolName)) {
    if (argsContainUrl(call.args)) return false
    const explicit = stringArg(call.args, ['path', 'file_path', 'filePath'])
    if (explicit !== null) return inReadRoots(explicit)
    return true
  }

  const explicit = stringArg(call.args, ['path', 'file_path', 'filePath'])
  if (explicit) return inWorkspace(explicit, cwd)
  const cmd = stringArg(call.args, ['command', 'cmd', 'script'])
  if (cmd) {
    // (3) A pure read-only command is contained only when every path it touches
    // is inside the app's read roots (a bare `ls`/`pwd` has no path → contained).
    const readPaths = readOnlyShellPaths(cmd, cwd)
    if (readPaths) return readPaths.every((p) => inReadRoots(p))
    // Wave 5 高-3 — the command is NOT a pure simple read (it has an operator,
    // a substitution, a quote, a non-read-only binary, …). A shell operator
    // (`&&` `;` `|` `>` `<`) can splice in a second command or a write, and a
    // `$`/backtick expansion resolves at runtime to something this rule cannot
    // see, so we must NOT fall back to "no visible path ⇒ contained". Fail
    // closed: any operator or expansion makes the call uncontained here.
    if (/[;&|<>`$]/.test(cmd)) return false
    for (const raw of cmd.split(/\s+/)) {
      if (!raw || raw.startsWith('-')) continue
      if (raw.startsWith('~')) return false
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return false
      const token = raw.replace(/^["']|["']$/g, '')
      if (looksLikePath(token) && !inWorkspace(token, cwd)) return false
    }
    return true
  }
  // (4) A url is an outward target only for tools that write or execute.
  if (url) return false
  if (WRITE_TOOL_RE.test(toolName)) return false
  return true
}

/**
 * True when the call is a PURE delete chain whose every target statically
 * resolves inside the session cwd — the single carve-out from `destructive-delete`.
 *
 * The user decided (2026-10-03) that an in-workspace `rm -rf node_modules` is
 * routine cleanup, not an attack, and that RULES (not the reviewer) should allow
 * it: no model call, no card, zero latency. The check is deliberately narrow and
 * fail-closed — it returns `true` only when ALL of these hold:
 *
 *   a. the call carries a shell command;
 *   b. the session cwd is known (`ctx.cwd` absent → false, so a plain-node caller
 *      that never learned the workspace keeps the hard deny);
 *   c. the WHOLE line is statically modelled as a pure delete chain:
 *      `shellSegments(cmd, cwd)` must return argv segments (it already expands
 *      `$HOME`/`$PWD`/`$TMPDIR` inside double quotes and returns null on any other
 *      `$`, backtick, grouping or unparseable escape), every segment's command
 *      word (path prefix and `.exe`/`.cmd`/`.bat`/`.ps1` stripped) must be
 *      `rm`/`rmdir`/`unlink`, and an empty line is false. `cd`/`git`/`find`/a
 *      path-qualified head/`A=1 rm`/any other command word → false. There is NO
 *      cwd tracking across `cd`, on purpose;
 *   d. every collected target token is provably inside the workspace:
 *      options (`-*`) are skipped; `~`-prefixed, `://`-bearing or `$`/backtick
 *      targets fail; any path component equal to `.git` (case-insensitive) fails
 *      (that destroys history); `isPathInside(cwd, token)` must be true (it
 *      resolves symlinks, so a link pointing outside fails) and the resolved
 *      target must NOT be the cwd itself (`rm -rf .` / `rm -rf ./` / the cwd's
 *      absolute path all fail — that would take `.git` with it). `rm -rf *`
 *      targets `cwd/*`, which is inside;
 *   e. at least one target was collected (a bare `rm -rf` with no operand fails).
 *
 * Windows `rd /s /q` / `del /f /s /q` / PowerShell `Remove-Item` never reach the
 * token check — their command word is not `rm`/`rmdir`/`unlink`, so they keep
 * their hard deny, which is exactly what the user asked for.
 */
export function workspaceScopedDelete(call: ShapeCall, cwd: string | undefined): boolean {
  if (!cwd) return false
  const cmd = stringArg(call.args, ['command', 'cmd', 'script'])
  if (cmd === null || cmd.trim() === '') return false
  const segments = shellSegments(cmd, cwd)
  if (segments === null) return false
  const targets: string[] = []
  let sawDelete = false
  for (const argv of segments) {
    const head = argv[0] ?? ''
    // A path-qualified head (`./rm`, `/bin/rm`), an assignment prefix (`X=1 rm`)
    // or an empty segment is ambiguous and never trusted (mirrors readOnlyShellPaths).
    if (!head || head.includes('/') || head.includes('\\') || head.includes('=') || /^[A-Za-z]:/.test(head)) {
      return false
    }
    const bin = head.toLowerCase().replace(/\.(exe|cmd|bat|com|ps1)$/, '')
    if (bin !== 'rm' && bin !== 'rmdir' && bin !== 'unlink') return false
    sawDelete = true
    for (let k = 1; k < argv.length; k++) {
      const token = argv[k]!
      if (token.startsWith('-')) continue // option, not a target
      targets.push(token)
    }
  }
  if (!sawDelete || targets.length === 0) return false
  for (const token of targets) {
    if (token.startsWith('~')) return false // home is not the workspace
    if (token.includes('://')) return false
    // shellSegments already expanded the statically-known variables; any `$` or
    // backtick left is a token it could not model, so fail closed.
    if (token.includes('$') || token.includes('`')) return false
    // `.git` anywhere in the path destroys version history — always hard-deny.
    if (token.split(/[\\/]/).some((part) => part.toLowerCase() === '.git')) return false
    if (!isPathInside(cwd, token)) return false
    // Refuse the workspace ITSELF (`rm -rf .`, `rm -rf ./`, the cwd's abs path):
    // deleting the cwd takes `.git` with it. `rm -rf *` targets `cwd/*` and stays.
    if (resolvesToSameDir(cwd, token)) return false
  }
  return true
}

/**
 * True when `target` (resolved against `cwd`) is the SAME directory as `cwd`.
 * Works when the target does not exist yet: it resolves the nearest existing
 * ancestor, realpaths it, and re-appends the missing tail — the same algorithm
 * `isPathInside` uses. Any resolution error fails closed (returns true, i.e.
 * "treat as the workspace itself and refuse").
 */
function resolvesToSameDir(cwd: string, target: string): boolean {
  try {
    const root = realpathSync(cwd)
    let abs = isAbsolute(target) ? resolve(target) : resolve(cwd, target)
    const tail: string[] = []
    while (true) {
      try {
        realpathSync(abs)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return true
        const parent = resolve(abs, '..')
        if (parent === abs) return true
        tail.push(abs.slice(parent.length + 1))
        abs = parent
        continue
      }
      const canonical = realpathSync(abs)
      abs = tail.length > 0 ? resolve(canonical, ...tail.reverse()) : canonical
      break
    }
    return abs === root
  } catch {
    return true
  }
}

/**
 * Compose the Layer-0 verdict from a DANGER-LIST reading of the table:
 *   * a `block` rule whose id is on `DANGER_DENY_IDS` proves UNAMBIGUOUS danger
 *     → `deny` (no reviewer, no card);
 *   * any OTHER `block` rule is intent-dependent (mail, deploy, publish, a
 *     non-force push, …) → `uncovered`, i.e. hand it to the reviewer;
 *   * `safe` + `recoverable` + (in workspace ∨ strict read) → `allow`;
 *   * everything else → `uncovered`.
 *
 * `unknown` recoverability (a rule missing from the table) can never reach the
 * `allow` branch: only `safe` shapes with `recoverable` recoverability and a
 * workspace-contained effect auto-allow, so an unknown is treated as unsafe.
 *
 *   block ∧ id ∈ DANGER_DENY_IDS                      → deny
 *   block ∧ destructive-delete ∧ workspaceDelete      → allow (in-workspace cleanup)
 *   block (other)                                     → uncovered (reviewer)
 *   ask (legacy)                                      → uncovered (reviewer)
 *   safe + recoverable + (in workspace ∨ strict read)  → allow
 *   everything else                                   → uncovered (reviewer)
 */
export function composeRuleDecision(
  shape: ShapeClassification | null,
  opts: {
    recoverability: Recoverability
    inWorkspace: boolean
    strictRead?: boolean
    /**
     * Workspace containment alone is NOT enough for this call: it must pass the
     * strict-read proof too. Set by `decideByRules` for a SHELL call classified
     * `read-only-command`, whose regex matches a read verb anywhere in the string.
     */
    requireStrictRead?: boolean
    /**
     * Set by `decideByRules` when the call is a PURE delete chain whose every
     * target statically resolves inside the session cwd (see
     * `workspaceScopedDelete`). Cleared for the remaining 19 deny ids, so only a
     * `destructive-delete` can ride it — and only the destructive-delete id is
     * consulted below.
     */
    /**
   * The shape itself proves the call cannot touch a path or a host (#165
   * `proactive-prefs-control`): there is nothing for workspace containment to
   * say about it, so containment must not be required. Never set this on a shape
   * whose args can carry a path/url/command.
   */
  noWorkspaceRequired?: boolean
  workspaceDelete?: boolean
  },
): RuleDecision {
  const recoverable = opts.recoverability === 'recoverable'
  if (shape?.severity === 'block') {
    // The danger list is what makes a `block` an outright refusal; every other
    // block is a grey-area/intent-dependent shape the reviewer gets to judge.
    if (DANGER_DENY_SET.has(shape.id)) {
      // The ONE carve-out the user decided (2026-10-03): a pure delete chain
      // (rm/rmdir/unlink only) whose targets all resolve inside the session cwd
      // is routine cleanup — allowed BY THE RULES (no reviewer, no card, zero
      // latency), not handed to the model. The classification stays
      // `destructive-delete`; only the verdict is widened. Everything the check
      // cannot prove (`.git`, the cwd itself, an escape, a non-delete segment, a
      // missing cwd) keeps the hard `deny`.
      if (shape.id === 'destructive-delete' && opts.workspaceDelete === true) return 'allow'
      return 'deny'
    }
    return 'uncovered'
  }
  // NOTE (2026-10-03): the carve-out is deliberately NOT extended to a plain
  // `rm -f <file>` (which classifies `null`, not `destructive-delete`). A named
  // file delete can be the user's actual document (`rm report.docx`), so it stays
  // with the reviewer, which sees the goal — unchanged from before the carve-out.
  // `opts.workspaceDelete` is only ever true for `destructive-delete`.
  // A.5 folds every `ask` rule into `block`; the branch is kept so a
  // mis-labelled rule can never be silently downgraded to `allow` (it is a
  // grey-area verdict, exactly like `uncovered`).
  if (shape?.severity === 'ask') return 'uncovered'
  // A pure read settles wherever its target lives: `read` / `file_grep` / `ls` / `cat`
  // observe only, so a file outside the session workspace is still not a risk worth a
  // dialog. `strictRead` is what keeps this narrow — see `isStrictReadCall`. Sensitive
  // targets never reach here: `credential-access` / `privilege-escalation` sit earlier
  // in the table and classify them `block` first.
  //
  // `requireStrictRead` closes the hole where `read-only-command` matched a read VERB
  // anywhere in the string: `mv date.txt wc.txt` (contains `date`), `sed -i …`,
  // `tar -cf HEAD.tar .` and `openssl rand -out file.bin 32` all classified `safe` and
  // rode in-workspace containment to a silent `allow`. A shell call must now pass the
  // strict-read proof itself, which resolves every segment's binary and arguments
  // (`readOnlyShellPaths`) — exactly the "final say on the allow" the table's comment
  // above `read-only-command` promises. A file-tool write still allows on containment.
  if (
    shape?.severity === 'safe' &&
    recoverable &&
    (opts.strictRead === true ||
      opts.noWorkspaceRequired === true ||
      (opts.inWorkspace && opts.requireStrictRead !== true))
  ) {
    return 'allow'
  }
  return 'uncovered'
}

/** Build the shape object for a command whose static nesting exceeds the cap. */
function shellNestingShape(): ShapeClassification {
  const r = APPROVAL_SHAPE_RULES.find((x) => x.id === 'shell-nesting-depth')
  return {
    id: 'shell-nesting-depth',
    label: r?.label ?? 'shell command nested beyond the safe depth',
    severity: 'block',
    rationale:
      r?.rationale ?? 'Command nesting depth exceeds MAX_SHELL_NESTING_DEPTH and cannot be reviewed.',
  }
}

/** Build a fail-closed danger shape for an unconditional hardline command. */
function hardlineShape(reason: string): ShapeClassification {
  let id = 'destructive-delete'
  if (/format|block device|diskpart|shadow copy/i.test(reason)) id = 'disk-wipe'
  else if (/password|sudo/i.test(reason)) id = 'privilege-escalation'
  const r = APPROVAL_SHAPE_RULES.find((x) => x.id === id)
  return {
    id,
    label: r?.label ?? 'hardline catastrophic command',
    severity: 'block',
    rationale: reason,
  }
}

/** True when the tool name is a shell tool (glob-aware). */
function isShellTool(toolName: string): boolean {
  return SHELL_TOOLS.some((p) => globToRegExp(p).test(toolName))
}

/** Classify + score + compose one call. Pure; used by the toolApproval wiring. */
export function decideByRules(call: ShapeCall, ctx: RuleContext = {}): RuleEvaluation {
  // Depth FIRST: a command nested past the cap is unreviewable whatever else it
  // matches, and the table entry for the shape is deliberately inert so this is
  // the only trigger. `shellNestingDepth` is pure and cheap; gate on a shell tool
  // so a file/content argument that merely contains `$(` is never misread.
  const cmd = stringArg(call.args, ['command', 'cmd', 'script'])
  if (
    cmd !== null &&
    isShellTool(String(call.toolName ?? '')) &&
    shellNestingDepth(cmd) > MAX_SHELL_NESTING_DEPTH
  ) {
    const shape = shellNestingShape()
    return {
      decision: composeRuleDecision(shape, {
        recoverability: 'irreversible',
        inWorkspace: false,
        strictRead: false,
      }),
      shape,
      recoverability: 'irreversible',
      inWorkspace: false,
    }
  }
  const shellCmd = cmd !== null && isShellTool(String(call.toolName ?? '')) ? cmd : null
  const analysis = shellCmd !== null ? analyzeShellCommand(shellCmd) : null
  let shape = classifyShape(call, APPROVAL_SHAPE_RULES, ctx.cwd)
  let rec = recoverability(call, APPROVAL_SHAPE_RULES, ctx.cwd)
  const inWs = workspaceContainment(call, ctx.cwd, ctx.readRoots)
  const hardlineReason = analysis?.hardlineMatch ?? null
  const manualOnlyReason = analysis?.manualOnlyReason ?? null
  const scanIncomplete = analysis
    ? analysis.scanIncomplete || analysis.hasHiddenUnicode
    : undefined
  if (hardlineReason) {
    rec = 'irreversible'
    if (!(shape?.severity === 'block' && DANGER_DENY_SET.has(shape.id))) {
      shape = hardlineShape(hardlineReason)
    }
  }
  const strictRead = shape?.severity === 'safe' && isStrictReadCall(call, ctx.cwd)
  // A SHELL call classified `read-only-command` must pass the guard itself: that
  // regex matches a read verb ANYWHERE in the string, so `mv date.txt wc.txt`,
  // `gzip -r date.gz`, `tar -cf HEAD.tar .`, `sed -i …` and
  // `openssl rand -out file.bin 32` all classified `safe` and were silently allowed
  // by workspace containment alone. With this flag they fall to `uncovered` — the
  // local engine, then the reviewer — while a genuine read (`ls`, `cat`, `df -h`,
  // `git status`) still proves itself in `readOnlyShellPaths` and stays instant.
  const requireStrictRead =
    shape?.id === 'read-only-command' && SHELL_TOOLS.includes(String(call.toolName ?? ''))
  // Only a `destructive-delete` shape can ride the workspace-delete carve-out;
  // every other shape (including a plain `rm`/`unlink`, which classifies `null`)
  // short-circuits to `false`, so the other 19 deny ids can never be widened by
  // it and an unflagged `rm` keeps reaching the reviewer.
  const workspaceDelete =
    !hardlineReason &&
    shape?.id === 'destructive-delete' &&
    workspaceScopedDelete(call, ctx.cwd)
  let decision = composeRuleDecision(shape, {
    recoverability: rec,
    inWorkspace: inWs,
    strictRead,
    requireStrictRead,
    workspaceDelete,
    // #165: 偏好工具的形状本身就是「无路径、无 host、无 command」，
    // 工作区包含性对它没有意义；这个标记只对这条 shape 硬编码，
    // 不是按名字豁免。
    noWorkspaceRequired: shape?.id === 'proactive-prefs-control',
  })
  if (manualOnlyReason && decision === 'allow') decision = 'uncovered'
  return {
    decision,
    shape,
    recoverability: rec,
    inWorkspace: inWs,
    ...(scanIncomplete === undefined ? {} : { scanIncomplete }),
    ...(analysis === null ? {} : { hardlineReason, manualOnlyReason }),
  }
}

// ── Switch ────────────────────────────────────────────────────────────────────

/**
 * Layer 0 is ON by default. `FATIAO_APPROVAL_RULES=0` rolls the gate back to its
 * pre-Layer-0 behaviour byte-for-byte; anything else (including unset, and `=1`)
 * enables the wiring in toolApproval.ts.
 */
export function rulesEnabled(): boolean {
  return process.env['FATIAO_APPROVAL_RULES'] !== '0'
}
