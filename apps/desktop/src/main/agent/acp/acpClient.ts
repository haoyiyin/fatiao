/**
 * acpClient.ts — single isolated `agy acp` JSON-RPC 2.0 stdio client.
 *
 * One client owns exactly one `agy acp --stdio --disable-telemetry` child
 * process (never `--dangerously-skip-permissions`). Wire format is
 * line-delimited JSON-RPC 2.0 on stdout/stdin; non-JSON glog noise on stdout
 * is ignored. The child environment is an allowlist (OS/proxy essentials plus
 * `AGY_*`) so host secrets (API keys, FATIAO_* state) never reach `agy`.
 *
 * Permission policy (hard security invariant): server-to-client
 * `session/request_permission` requests are allowed ONLY for tool calls that
 * belong to our ephemeral MCP server (`fatiao_client_tools__*`). Every other
 * tool (agy built-in shell/file tools) is rejected, so `agy` can never run
 * host commands outside Fatiao's sandbox.
 *
 * No electron imports: this module is transitively bundled into agentWorker.js.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { ACP_MCP_SERVER_NAME } from './acpMcpBridge.js';
import {
  allocateAgyTempDir,
  isProcessAlive,
  removeAgyTempDir,
  sweepStaleAgyTempDirs
} from './acpRuntimeDirs.js';

export type AcpSessionUpdateHandler = (params: any) => void;

export type AcpStdioClientOptions = {
  env?: Record<string, string>;
  spawnFn?: typeof spawn;
  killTreeFn?: (pid: number) => Promise<void>;
  argsOverride?: string[];
  allowedMcpServerName?: string;
  /** When false (default), pass `--include-default-customizations=false` to agy. */
  includeDefaultCustomizations?: boolean;
  logFilePath?: string;
  /** When non-empty, append `--gemini-dir <dir>` to the default args. */
  geminiDir?: string;
  /** Isolate TMPDIR/TEMP/TMP per child process (default true). */
  isolateTempDir?: boolean;
  tempDirBase?: string;
  onPermissionDenied?: (toolCall: any) => void;
  isExtraToolCallAllowed?: (toolCall: any) => boolean;
  onSessionUpdate?: AcpSessionUpdateHandler;
};

const ENV_ALLOWLIST: readonly string[] = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'all_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'TMPDIR',
  'TERM',
  'COLORTERM',
  'USER',
  'LOGNAME'
];

export const AGY_DISABLE_AUTO_UPDATE_ENV = 'AGY_CLI_DISABLE_AUTO_UPDATE';
export const AGY_AUTO_COMPACT_OVERRIDE_ENV = 'AGY_CLI_AUTO_COMPACT_OVERRIDE';

/**
 * Default-disable the `agy` background self-updater unless the caller/host
 * explicitly provides a non-empty override (e.g. `false`).
 */
export function withAgyAutoUpdateDisabled(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const explicit = baseEnv[AGY_DISABLE_AUTO_UPDATE_ENV];
  if (typeof explicit === 'string' && explicit.trim().length > 0) return baseEnv;
  return { ...baseEnv, [AGY_DISABLE_AUTO_UPDATE_ENV]: 'true' };
}

/** Keys that must never cross into the isolated child, even via AGY_* matching. */
const ENV_DENYLIST: ReadonlySet<string> = new Set([
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY'
]);

/**
 * Build the environment for an isolated `agy acp` child: only OS/proxy/agy
 * essentials plus any `AGY_*` key. Host secrets and FATIAO_* state are dropped.
 */
export function buildIsolatedAcpEnv(baseEnv?: NodeJS.ProcessEnv): Record<string, string> {
  const source: NodeJS.ProcessEnv = baseEnv ?? process.env;
  const env: Record<string, string> = {};
  const copy = (key: string): void => {
    if (ENV_DENYLIST.has(key)) return;
    const value = source[key];
    if (typeof value === 'string' && value.length > 0) env[key] = value;
  };
  for (const key of ENV_ALLOWLIST) copy(key);
  for (const key of Object.keys(source)) {
    if (key.startsWith('AGY_')) copy(key);
  }
  const disableAutoUpdate = env[AGY_DISABLE_AUTO_UPDATE_ENV];
  if (typeof disableAutoUpdate !== 'string' || disableAutoUpdate.trim().length === 0) {
    env[AGY_DISABLE_AUTO_UPDATE_ENV] = 'true';
  }
  const autoCompactKey = Object.keys(source).find(
    (k) => k.toUpperCase() === AGY_AUTO_COMPACT_OVERRIDE_ENV
  );
  if (autoCompactKey === undefined) {
    env[AGY_AUTO_COMPACT_OVERRIDE_ENV] = '100%';
  } else {
    const value = source[autoCompactKey];
    if (typeof value === 'string' && value.trim().length > 0) {
      env[AGY_AUTO_COMPACT_OVERRIDE_ENV] = value;
    } else {
      delete env[AGY_AUTO_COMPACT_OVERRIDE_ENV];
      if (autoCompactKey !== AGY_AUTO_COMPACT_OVERRIDE_ENV) delete env[autoCompactKey];
    }
  }
  return env;
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

function delayRef(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Kill a whole process tree. Windows: `taskkill /T /F /PID <pid>`.
 * POSIX: SIGTERM to the process group (children are spawned detached), a 2s
 * grace period, then SIGKILL. Safe to call on an already-dead pid.
 */
export async function killProcessTree(pid: number): Promise<void> {
  if (!pid || !Number.isFinite(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      try {
        const proc = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], {
          windowsHide: true,
          stdio: 'ignore'
        });
        proc.once('error', () => resolve());
        proc.once('exit', () => resolve());
      } catch {
        resolve();
      }
    });
    return;
  }

  const signalTree = (signal: NodeJS.Signals): void => {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Not a group leader (or already gone): fall through to the pid itself.
    }
    try {
      process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  };

  if (!isProcessAlive(pid)) return;
  signalTree('SIGTERM');
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return;
    await delay(100);
  }
  signalTree('SIGKILL');
  for (let i = 0; i < 10 && isProcessAlive(pid); i += 1) {
    await delay(100);
  }
}

const sweptTempBases = new Set<string>();
const STDERR_TAIL_MAX_CHARS = 8192;

function ensureTempSweepOnce(baseTmpDir?: string): void {
  const key = baseTmpDir ?? '';
  if (sweptTempBases.has(key)) return;
  sweptTempBases.add(key);
  void sweepStaleAgyTempDirs(baseTmpDir).catch(() => {});
}

type PendingRequest = {
  resolve: (value: any) => void;
  reject: (reason?: unknown) => void;
  timeoutId: ReturnType<typeof setTimeout> | null;
  onAbort: (() => void) | null;
  signal: AbortSignal | undefined;
  method: string;
};

export class AcpStdioClient {
  /** Pid of the owned child process (undefined until spawn succeeds). */
  readonly pid: number | undefined;

  /** Resolves once the child has exited (or immediately if it never started). */
  readonly exited: Promise<void>;

  /** Path of the spawned `agy` binary. */
  readonly binaryPath: string;

  /** Path to the ACP log file passed via `--log-file`, when configured. */
  readonly logFilePath: string | undefined;

  /** Gateway-free gemini dir passed via `--gemini-dir`, when configured. */
  readonly geminiDir: string | undefined;

  private readonly proc: ChildProcess;
  private readonly killTreeFn: (pid: number) => Promise<void>;
  private readonly allowedMcpServerName: string;
  private onPermissionDenied:
    | ((toolCall: any) => void)
    | undefined;
  private allowedToolNames = new Set<string>();
  private extraToolCallAllowed: ((toolCall: any) => boolean) | null = null;

  private pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private closed = false;
  private buffer = '';
  private closePromise: Promise<void> | null = null;
  private stderrTail = '';
  private isolatedTempDir: string | null = null;
  private tempDirRemovals = new Set<Promise<void>>();

  /** Current session/update sink. Assigned by the pool per turn. */
  onSessionUpdate: AcpSessionUpdateHandler;

  constructor(binaryPath: string, cwd: string, opts: AcpStdioClientOptions = {}) {
    const spawnFn = opts.spawnFn ?? spawn;
    this.killTreeFn = opts.killTreeFn ?? killProcessTree;
    this.allowedMcpServerName = opts.allowedMcpServerName ?? ACP_MCP_SERVER_NAME;
    this.onPermissionDenied = opts.onPermissionDenied;
    this.extraToolCallAllowed =
      typeof opts.isExtraToolCallAllowed === 'function' ? opts.isExtraToolCallAllowed : null;
    this.onSessionUpdate = opts.onSessionUpdate ?? ((): void => {});

    const defaultArgs =
      opts.includeDefaultCustomizations === true
        ? ['acp', '--stdio', '--disable-telemetry']
        : ['acp', '--stdio', '--disable-telemetry', '--include-default-customizations=false'];
    if (typeof opts.logFilePath === 'string' && opts.logFilePath.trim().length > 0) {
      defaultArgs.push('--log-file', opts.logFilePath.trim());
    }
    if (typeof opts.geminiDir === 'string' && opts.geminiDir.trim().length > 0) {
      defaultArgs.push('--gemini-dir', opts.geminiDir.trim());
    }
    const baseChildEnv = opts.env ? withAgyAutoUpdateDisabled(opts.env) : buildIsolatedAcpEnv();
    let childEnv: NodeJS.ProcessEnv = baseChildEnv;
    if (opts.isolateTempDir !== false) {
      ensureTempSweepOnce(opts.tempDirBase);
      const isolatedDir = allocateAgyTempDir(opts.tempDirBase);
      if (isolatedDir) {
        this.isolatedTempDir = isolatedDir;
        childEnv = {
          ...baseChildEnv,
          TMPDIR: isolatedDir,
          TEMP: isolatedDir,
          TMP: isolatedDir
        };
      }
    }
    this.binaryPath = binaryPath;
    this.logFilePath =
      typeof opts.logFilePath === 'string' && opts.logFilePath.trim().length > 0
        ? opts.logFilePath.trim()
        : undefined;
    this.geminiDir =
      typeof opts.geminiDir === 'string' && opts.geminiDir.trim().length > 0
        ? opts.geminiDir.trim()
        : undefined;
    this.proc = spawnFn(binaryPath, opts.argsOverride ?? defaultArgs, {
      cwd,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32'
    });
    this.pid = this.proc.pid;

    this.exited = new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null || this.proc.signalCode !== null) {
        resolve();
        return;
      }
      this.proc.once('exit', () => resolve());
      this.proc.once('error', () => resolve());
    });

    this.proc.stdout?.on('data', (chunk: Buffer) => this.handleStdout(chunk));
    this.proc.stderr?.on('data', (chunk: Buffer) => {
      // Drain glog noise so the pipe never blocks the child; retain a bounded tail.
      const text = chunk.toString('utf8');
      this.stderrTail += text;
      if (this.stderrTail.length > STDERR_TAIL_MAX_CHARS) {
        this.stderrTail = this.stderrTail.slice(-STDERR_TAIL_MAX_CHARS);
      }
    });
    const markDead = (): void => {
      this.closed = true;
      const dir = this.takeIsolatedTempDir();
      if (dir) this.scheduleTempDirRemoval(dir);
      this.settleAllPending(new Error('ACP process exited'));
    };
    this.proc.on('exit', markDead);
    this.proc.on('error', markDead);
    this.proc.stdin?.on('error', () => {
      // stdin broke; pending requests settle via exit/timeout.
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Most recent ~8 KiB of stderr text emitted by the child (glog diagnostics). */
  getRecentStderr(): string {
    return this.stderrTail;
  }

  private takeIsolatedTempDir(): string | null {
    const dir = this.isolatedTempDir;
    this.isolatedTempDir = null;
    return dir;
  }

  private scheduleTempDirRemoval(dir: string): Promise<void> {
    const removal = removeAgyTempDir(dir).catch(() => {});
    this.tempDirRemovals.add(removal);
    void removal.finally(() => {
      this.tempDirRemovals.delete(removal);
    });
    return removal;
  }

  /** Rebind the denied-built-in observer (used when adopting a reused process). */
  setOnPermissionDenied(fn: ((toolCall: any) => void) | undefined): void {
    this.onPermissionDenied = typeof fn === 'function' ? fn : undefined;
  }

  /** Replace the allowlist of client tool names accepted via wrapped call_mcp_tool. */
  setAllowedToolNames(names: Iterable<string>): void {
    const next = new Set<string>();
    for (const name of names) {
      if (typeof name !== 'string') continue;
      const trimmed = name.trim();
      if (trimmed.length > 0) next.add(trimmed);
    }
    this.allowedToolNames = next;
  }

  /**
   * Narrowly-scoped extra allowance evaluated in the permission gate for
   * non-MCP tool calls (e.g. own-session spilled-output reads). Pass `null`
   * to restore deny-all-builtins behaviour.
   */
  setExtraToolCallAllowed(fn: ((toolCall: any) => boolean) | null): void {
    this.extraToolCallAllowed = typeof fn === 'function' ? fn : null;
  }

  private handleStdout(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8');
    let idx = this.buffer.indexOf('\n');
    while (idx >= 0) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, '');
      this.buffer = this.buffer.slice(idx + 1);
      if (line.trim().length > 0) {
        try {
          this.handleRpcMessage(JSON.parse(line) as any);
        } catch {
          // Non-JSON / glog lines on stdout are ignored, never fatal.
        }
      }
      idx = this.buffer.indexOf('\n');
    }
  }

  private handleRpcMessage(msg: any): void {
    if (!msg || typeof msg !== 'object') return;
    const hasMethod = typeof msg.method === 'string' && msg.method.length > 0;
    if (hasMethod && msg.id !== undefined && msg.id !== null) {
      this.handleServerRequest(msg);
      return;
    }
    if (hasMethod) {
      if (msg.method === 'session/update') {
        try {
          this.onSessionUpdate(msg.params);
        } catch {
          // A broken sink must not kill the reader loop.
        }
      }
      return;
    }
    if (msg.id !== undefined && msg.id !== null) {
      this.handleResponse(msg);
    }
  }

  private handleResponse(msg: any): void {
    const pending = this.pending.get(msg.id);
    if (!pending) return;
    this.pending.delete(msg.id);
    this.clearPendingTimers(pending);
    if (msg.error && typeof msg.error === 'object') {
      const err = new Error(`RPC error ${msg.error.code}: ${msg.error.message ?? 'unknown error'}`);
      (err as any).code = msg.error.code;
      pending.reject(err);
    } else {
      pending.resolve(msg.result);
    }
  }

  private handleServerRequest(msg: any): void {
    if (msg.method === 'session/request_permission') {
      this.writeLine({ jsonrpc: '2.0', id: msg.id, result: this.permissionResponse(msg.params) });
      return;
    }
    this.writeLine({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: 'Method not found' }
    });
  }

  /**
   * Permission gate: allow ONLY fatiao MCP tools; deny everything else
   * (agy built-in shell/file tools) so the host is never touched.
   */
  private permissionResponse(params: any): any {
    const toolCall = (params && typeof params === 'object' ? params.toolCall : undefined) ?? {};
    const options: any[] = Array.isArray(params?.options) ? params.options : [];
    const isAllowedTool = (opt: any): boolean => {
      if (!opt || typeof opt !== 'object') return false;
      if (opt.kind === 'allow_once' || opt.kind === 'allow_always') return true;
      const id = String(opt.optionId ?? opt.id ?? '').toLowerCase();
      return id.includes('allow');
    };
    const isDenyOption = (opt: any): boolean => {
      if (!opt || typeof opt !== 'object') return false;
      if (opt.kind === 'reject_once' || opt.kind === 'reject_always') return true;
      const id = String(opt.optionId ?? opt.id ?? '').toLowerCase();
      return id.includes('reject') || id.includes('deny');
    };
    const optionIdOf = (opt: any): string | undefined => {
      const v = opt?.optionId ?? opt?.id;
      return typeof v === 'string' && v.length > 0 ? v : undefined;
    };

    const prefix = `${this.allowedMcpServerName}__`;
    const eagerPrefix = `mcp_${this.allowedMcpServerName}_`;
    const isMcpCandidate = (v: string): boolean =>
      v.startsWith(eagerPrefix) ||
      v.startsWith(prefix) ||
      v === this.allowedMcpServerName ||
      v.startsWith(`${this.allowedMcpServerName}/`) ||
      v.startsWith(`${this.allowedMcpServerName}:`);

    const candidates: string[] = [];
    const rawName = toolCall?.name;
    if (typeof rawName === 'string' && rawName.length > 0) {
      // Never fall back to a spoofable title/kind when the tool name is present.
      candidates.push(rawName);
    } else {
      for (const key of ['title', 'kind'] as const) {
        const v = toolCall?.[key];
        if (typeof v === 'string' && v.length > 0) candidates.push(v);
      }
    }
    const isMcpTool =
      candidates.some(isMcpCandidate) ||
      this.isWrappedMcpToolAllowed(toolCall, prefix, eagerPrefix);
    let isExtraAllowed = false;
    if (!isMcpTool && this.extraToolCallAllowed) {
      try {
        isExtraAllowed = Boolean(this.extraToolCallAllowed(toolCall));
      } catch {
        isExtraAllowed = false;
      }
    }

    if (isMcpTool || isExtraAllowed) {
      const allow = options.find(isAllowedTool);
      const optionId = optionIdOf(allow);
      if (optionId !== undefined) {
        return { outcome: { outcome: 'selected', optionId } };
      }
      return { outcome: { outcome: 'cancelled' } };
    }

    try {
      this.onPermissionDenied?.(toolCall);
    } catch {
      // Observer must never break the permission response.
    }
    const deny = options.find(isDenyOption);
    const denyId = optionIdOf(deny);
    if (denyId !== undefined) {
      return { outcome: { outcome: 'selected', optionId: denyId } };
    }
    return { outcome: { outcome: 'cancelled' } };
  }

  /**
   * agy >= 1.6.1 wraps MCP calls in a generic `call_mcp_tool` toolCall whose
   * structured `args`/`rawInput` identify the target server and tool. Only
   * accept an exact structured match for our MCP server, and reject if either
   * payload points elsewhere (no substring/title heuristics).
   */
  private isWrappedMcpToolAllowed(toolCall: any, prefix: string, eagerPrefix: string): boolean {
    if (!toolCall || typeof toolCall !== 'object' || toolCall.name !== 'call_mcp_tool') {
      return false;
    }
    const isPlainObject = (v: unknown): v is Record<string, any> => {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
      const proto = Object.getPrototypeOf(v);
      return proto === Object.prototype || proto === null;
    };
    const payloads = [toolCall.args, toolCall.rawInput].filter(isPlainObject);
    if (payloads.length === 0) return false;
    let anyAllowed = false;
    for (const payload of payloads) {
      const serverName = payload.ServerName ?? payload.serverName ?? payload.server_name;
      const toolName = payload.ToolName ?? payload.toolName ?? payload.tool_name;
      const specifiesTarget = serverName !== undefined || toolName !== undefined;
      const allowed =
        serverName === this.allowedMcpServerName &&
        typeof toolName === 'string' &&
        toolName.length > 0 &&
        (toolName.startsWith(prefix) ||
          toolName.startsWith(eagerPrefix) ||
          this.allowedToolNames.has(toolName));
      if (specifiesTarget && !allowed) return false;
      if (allowed) anyAllowed = true;
    }
    return anyAllowed;
  }

  private clearPendingTimers(pending: PendingRequest): void {
    if (pending.timeoutId) clearTimeout(pending.timeoutId);
    pending.timeoutId = null;
    if (pending.signal && pending.onAbort) {
      pending.signal.removeEventListener('abort', pending.onAbort);
    }
    pending.onAbort = null;
  }

  private settleAllPending(error: Error): void {
    if (this.pending.size === 0) return;
    const all = [...this.pending.values()];
    this.pending.clear();
    for (const pending of all) {
      this.clearPendingTimers(pending);
      pending.reject(error);
    }
  }

  private writeLine(value: unknown): void {
    const stdin = this.proc.stdin;
    if (this.closed || !stdin || stdin.destroyed || stdin.writableEnded) {
      throw new Error('ACP client is closed');
    }
    stdin.write(`${JSON.stringify(value)}\n`);
  }

  request(
    method: string,
    params: any,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {}
  ): Promise<any> {
    if (this.closed) {
      return Promise.reject(new Error('ACP client is closed'));
    }
    const signal = opts.signal;
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new Error('Aborted'));
    }
    const timeoutMs = opts.timeoutMs ?? 120_000;
    const id = this.nextId++;
    return new Promise<any>((resolve, reject) => {
      const pending: PendingRequest = {
        resolve,
        reject,
        timeoutId: null,
        onAbort: null,
        signal,
        method
      };
      if (timeoutMs > 0) {
        pending.timeoutId = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          this.clearPendingTimers(pending);
          reject(new Error(`Request timeout after ${timeoutMs}ms: ${method}`));
        }, timeoutMs);
      }
      if (signal) {
        pending.onAbort = (): void => {
          if (!this.pending.delete(id)) return;
          this.clearPendingTimers(pending);
          if (method === 'session/prompt') {
            // Aborting a prompt must stop the agent turn server-side too.
            const sessionId = params && typeof params === 'object' ? params.sessionId : undefined;
            try {
              this.writeLine({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
            } catch {
              // Process already gone; the abort rejection still settles this caller.
            }
          }
          reject(signal.reason ?? new Error('Aborted'));
        };
        signal.addEventListener('abort', pending.onAbort, { once: true });
      }
      this.pending.set(id, pending);
      try {
        this.writeLine({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        this.pending.delete(id);
        this.clearPendingTimers(pending);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params: any): void {
    this.writeLine({ jsonrpc: '2.0', method, params });
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = (async (): Promise<void> => {
      this.closed = true;
      this.settleAllPending(new Error('ACP client closed'));
      try {
        this.proc.stdin?.end();
      } catch {
        // Already ended.
      }
      const alreadyGone = this.proc.exitCode !== null || this.proc.signalCode !== null;
      if (!alreadyGone) {
        await Promise.race([this.exited, delayRef(2000)]);
      }
      if (this.proc.exitCode === null && this.proc.signalCode === null && this.pid) {
        await this.killTreeFn(this.pid).catch(() => {});
        await Promise.race([this.exited, delayRef(1000)]);
      }
      this.settleAllPending(new Error('ACP client closed'));
      const dir = this.takeIsolatedTempDir();
      if (dir) this.scheduleTempDirRemoval(dir);
      if (this.tempDirRemovals.size > 0) {
        await Promise.all([...this.tempDirRemovals]).catch(() => {});
      }
    })();
    return this.closePromise;
  }
}
