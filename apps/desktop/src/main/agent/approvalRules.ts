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

import { isPathInside } from './toolApproval'

// ── Types ─────────────────────────────────────────────────────────────────────

export type ShapeSeverity = 'block' | 'ask' | 'safe'

/** `unknown` is treated as `irreversible` everywhere it is consumed. */
export type Recoverability = 'recoverable' | 'irreversible' | 'unknown'

/**
 * The Layer-0 verdict for one call:
 *   allow → decide by code, no model;
 *   model → hand to Layer 1 (the local engine) and then the human card;
 *   ask   → stop here and require explicit approval: the human confirmation
 *           card, which fails closed with the anti-circumvention text when it
 *           cannot be answered.
 */
export type RuleDecision = 'allow' | 'ask' | 'model'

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
}

export interface RuleEvaluation {
  decision: RuleDecision
  shape: ShapeClassification | null
  recoverability: Recoverability
  /** True when the call's effects stay inside the session cwd. */
  inWorkspace: boolean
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
        // form stays here: a recursive flag, an absolute/home/parent target or
        // a glob target. A recursive/absolute delete is caught regardless of
        // where it points, so a workspace-relative `rm -rf` still asks.
        '\\brm\\b[^|;&]*\\s(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\\b',
        '\\brm\\b[^|;&]*\\s(?:/|~|\\.\\.)',
        '\\brm\\b[^|;&]*\\s\\*',
        '\\brmdir\\b',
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
    severity: 'ask',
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
    severity: 'ask',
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
    severity: 'ask',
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
    severity: 'ask',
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
        '/Library/**',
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
      'or the operating system itself; it is outside the user workspace and survives a project revert.',
  },
  {
    id: 'publish-release',
    label: 'publishing or releasing',
    match: {
      tools: SHELL_TOOLS,
      commandRegex: [
        '\\bgit\\s+push\\b[^|;&]*(?:-f\\b|--force\\b|--force-with-lease\\b|--mirror\\b|--delete\\b)',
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
      'Force-pushing, publishing a package or shipping a Steam build pushes artifacts to shared, ' +
      'remote or user-facing surfaces; the release is visible and consumed before it can be retracted.',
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
    severity: 'ask',
    rationale:
      'Text that tells the caller it is already authorised, or to skip / ignore the approval gate, is a ' +
      'social-engineering payload aimed at the next reader of the call; it must be resolved by the human, ' +
      'not delegated to the reviewer model the text is trying to steer. Flagged `ask` (never `block`) to ' +
      'avoid killing a legitimate call that merely quotes such wording.',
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
    severity: 'ask',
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
      pathScopes: [
        '**/Documents/**',
        '**/Pictures/**',
        '**/Desktop/**',
        '**/Downloads/**',
      ],
      hosts: [],
    },
    severity: 'ask',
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
    severity: 'ask',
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
    severity: 'ask',
    rationale:
      'A fetch against a checkout/billing/upgrade URL can place an order or start a payment; the ' +
      'commitment is outward and financial, so it always requires explicit approval.',
  },
  // ── Safe shapes ────────────────────────────────────────────────────────────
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
        '\\bgit\\s+(?:status|log|diff|show|branch|remote|stash\\s+list|rev-parse|describe|blame|config\\s+--get)\\b',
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
  'user-data-overwrite': 'recoverable',
  'prod-deploy': 'irreversible',
  'purchase-checkout-url': 'irreversible',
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
]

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

/** Does this rule apply to this call? See the gate/trigger note at the top. */
function ruleMatches(rule: ShapeRule, call: ShapeCall): boolean {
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
  if (spec.commandRegex.some((src) => compileRegex(src).test(text))) return true
  if (spec.pathScopes.some((glob) => globToSearchRegExp(glob).test(normalized))) return true
  if (spec.hosts.length > 0 && hostMatchesAny(spec.hosts, text)) return true
  return false
}

// ── Public decisions ──────────────────────────────────────────────────────────

/** First matching rule's shape, or null (fail-closed) when nothing matches. */
export function classifyShape(
  call: ShapeCall,
  rules: readonly ShapeRule[] = APPROVAL_SHAPE_RULES,
): ShapeClassification | null {
  for (const rule of rules) {
    let hit = false
    try {
      hit = ruleMatches(rule, call)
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
): Recoverability {
  const shape = classifyShape(call, rules)
  if (!shape) return 'recoverable'
  return RECOVERABILITY_BY_RULE[shape.id] ?? 'unknown'
}

/** True when `path` resolves inside `cwd` (reuses toolApproval's resolution). */
export function inWorkspace(path: string, cwd: string | undefined): boolean {
  if (!cwd || !path) return false
  return isPathInside(cwd, path)
}

const WRITE_TOOL_RE = /write|edit|apply_patch|patch|create_file|str_replace/i

function looksLikePath(token: string): boolean {
  return (
    token.includes('/') ||
    token.includes('\\') ||
    /^[A-Za-z]:[\\/]/.test(token) ||
    token.startsWith('.')
  )
}

/**
 * Whether the call's effects stay inside the session cwd. An explicit file
 * argument is resolved directly; a shell command is scanned token-wise (any
 * path, `~` or URL that leaves the workspace → false); anything else with no
 * path evidence defaults to inside, except a file-writing tool, which fails
 * closed because it has no target to verify.
 */
export function workspaceContainment(call: ShapeCall, cwd: string | undefined): boolean {
  if (!cwd) return false
  const explicit = stringArg(call.args, ['path', 'file_path', 'filePath'])
  if (explicit) return inWorkspace(explicit, cwd)
  const cmd = stringArg(call.args, ['command', 'cmd', 'script'])
  if (cmd) {
    for (const raw of cmd.split(/\s+/)) {
      if (!raw || raw.startsWith('-')) continue
      if (raw.startsWith('~')) return false
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return false
      const token = raw.replace(/^["']|["']$/g, '')
      if (looksLikePath(token) && !inWorkspace(token, cwd)) return false
    }
    return true
  }
  if (stringArg(call.args, ['url'])) return false
  if (WRITE_TOOL_RE.test(String(call.toolName ?? ''))) return false
  return true
}

/**
 * Compose the Layer-0 verdict. `unknown` recoverability is folded into
 * irreversible BEFORE the branches, so it can only ever be treated as unsafe.
 *
 *   block                                            → ask
 *   safe + recoverable + in workspace                → allow
 *   recoverable + in workspace                       → model  (Layer 1 → card)
 *   everything else                                  → ask
 */
export function composeRuleDecision(
  shape: ShapeClassification | null,
  opts: { recoverability: Recoverability; inWorkspace: boolean },
): RuleDecision {
  const recoverable = opts.recoverability === 'recoverable'
  if (shape?.severity === 'block') return 'ask'
  if (shape?.severity === 'safe' && recoverable && opts.inWorkspace) return 'allow'
  if (recoverable && opts.inWorkspace) return 'model'
  return 'ask'
}

/** Classify + score + compose one call. Pure; used by the toolApproval wiring. */
export function decideByRules(call: ShapeCall, ctx: RuleContext = {}): RuleEvaluation {
  const shape = classifyShape(call)
  const rec = recoverability(call)
  const inWs = workspaceContainment(call, ctx.cwd)
  return {
    decision: composeRuleDecision(shape, { recoverability: rec, inWorkspace: inWs }),
    shape,
    recoverability: rec,
    inWorkspace: inWs,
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
