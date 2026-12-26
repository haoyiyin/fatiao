/**
 * acpSessionPool.ts — multi-session isolated Antigravity (`agy acp`) pool and
 * OpenAI `/chat/completions` bridge.
 *
 * Each Fatiao session key owns a dedicated `agy acp` subprocess, scratch cwd
 * and loopback MCP bridge; different keys run fully in parallel, same key
 * serializes through a tail-chained per-session mutex. Requests are synced to
 * the isolated ACP session by message digests: an unchanged history prefix
 * sends only the appended messages, otherwise the ACP session is reopened and
 * the full history is replayed. Tool-enabled turns keep one long-lived
 * `session/prompt` open and suspend it across HTTP tool rounds, resolving the
 * held MCP calls when the client sends `role: 'tool'` results back.
 *
 * No electron imports: transitively bundled into agentWorker.js.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { chmod, mkdir, open as openFile, readFile, readdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { AcpStdioClient, buildIsolatedAcpEnv, killProcessTree } from './acpClient.js';
import {
  ACP_MCP_SERVER_NAME,
  startAcpMcpBridge,
  type AcpMcpBridgeHandle,
  type CapturedToolCall,
  type OpenAIToolDef
} from './acpMcpBridge.js';
import {
  buildAcpMcpStdioServerConfig,
  writeAcpMcpStdioRelayScript
} from './acpMcpStdioRelay.js';
import {
  ACP_EMPTY_REPLY_PROMPT,
  ACP_TOOL_OFF_PROMPT,
  classifyAcpLogLine,
  createAcpRetryBannerStripper,
  detectAgyWarningBanner,
  extractRequestedReasoningEffort,
  extractVerificationUrl,
  inferAcpModelLimits,
  isCatalogDegraded,
  isRenewalStalledDetail,
  mightBeLeadingWarningBanner,
  parseAgyResetSeconds,
  resolveModelConfigSelection,
  resolveThoughtLevelValue,
  type AcpBannerError,
  type AcpConfigOption,
  type AcpRetryBannerStripper
} from './acpErrorBanner.js';
import {
  isAppGatewayEnabled,
  prepareGatewayFreeGeminiDir
} from './acpRuntimeDirs.js';
import {
  DEFAULT_ACP_SLASH_COMMANDS,
  createAcpSlashRestoreStream,
  defuseAcpSlashCommands,
  restoreAcpSlashCommands
} from './acpSlashCommands.js';
import {
  DEFAULT_ACP_PROMPT_MEDIA_LIMIT_BYTES,
  DEFAULT_ACP_PROMPT_MEDIA_SHARE,
  MAX_ACP_TURN_STAGED_MEDIA_BYTES,
  buildAcpPromptBlocks,
  detectAcpMediaLimitError,
  detectAcpUndecodableImageError,
  extractMessageImages,
  fitAcpPromptMedia,
  isGeminiMediaModel,
  leaveOutUndecodableImages,
  messagesHaveStageableMedia,
  stageAcpMessageMedia,
  type AcpPromptBlock
} from './acpPromptContent.js';
import { normalizeAcpSystemPromptText, normalizeAcpUserPromptText } from './acpPromptNormalize.js';
import { resolveSpilledOutputToolCall } from './acpSpilledOutput.js';
import { quietAcpSummariesFile } from './acpQuietSummaries.js';
import {
  DEFAULT_ACP_MCP_CALL_DEADLINE_MS,
  DEFAULT_ACP_SELF_POLL_IDLE_TIMEOUT_MS,
  DEFAULT_ACP_SELF_POLL_LIMIT,
  buildAcpLateToolResultsPrompt,
  createAcpDeferredCallTracker,
  type AcpDeferredCallTracker
} from './acpToolDefer.js';
import {
  ACP_ATTACHMENTS_SUBDIR,
  isAcpOrchestratorModel,
  isAcpPlanModeToolCall,
  isSessionAttachmentReadAllowed,
  resolveAgyDataDir,
  writeAcpWorkspaceFiles
} from './acpWorkspace.js';
import {
  DEFAULT_ACP_HISTORY_TTL_MS,
  pruneMadeAcpSessions,
  readMadeAcpSessionIds,
  recordMadeAcpSession
} from './acpHistoryGc.js';
import {
  DEFAULT_ACP_REPLAY_MAX_BYTES,
  DEFAULT_ACP_SINGLE_PROMPT_MAX_BYTES,
  buildStructuredAcpReplay,
  clipTextMiddleBytes,
  promptBlocksTextBytes,
  splitPromptBlocksForSeeding,
  supportsAcpSeedReplay
} from './acpReplayBudget.js';
import {
  baseKeyOfAcpSlot,
  isInAcpSlotFamily,
  makeSiblingAcpSlotKey,
  resolveAcpFamilySlot,
  selectParkedResumeCandidate,
  type AcpFamilySlotSnapshot,
  type AcpParkedResumeSnapshot
} from './acpSessionRouting.js';
import {
  evaluateCompactionFoldReuse,
  hasFreshCompactionSummary,
  matchAcpHistoryPrefix,
  stripVolatileAcpSystemText,
  summarizeOpenAIMessageForHistory,
  type AcpHistoryMessageSummary
} from './acpHistoryMatch.js';
import {
  ACP_PARKED_SESSIONS_FILENAME,
  loadParkedSessionsFromDisk,
  persistParkedSessionsToDisk,
  type PersistedParkedSession
} from './acpParkedStore.js';
import {
  DEFAULT_ACP_REUSE_IDLE_MS,
  computeAcpLaunchKey,
  createAcpSparePool,
  isAcpSpareEnabled,
  selectIdleDonorCandidate
} from './acpSparePool.js';
import {
  DEFAULT_REBASE_HOLDER_WAIT_MS,
  DEFAULT_REBASE_TAIL_MAX_BYTES,
  buildRebasedPromptPrefix,
  matchesParkedRebaseRequest,
  planAcpRebase,
  waitForRebaseHolderGone
} from './acpRebase.js';
import {
  readAcpUsageAfter,
  readAcpUsageCursor,
  resolveAcpSessionDbPath,
  sumAcpStepUsage,
  type AcpUsageCursor
} from './acpStepUsage.js';

export const ACP_TOOL_CATALOG_REFRESH_PROMPT =
  'The available tool catalog has been updated with the latest tool definitions. Continue from the tool results above and complete the user request.';

export type AcpPoolOptions = {
  dataRoot: string;
  resolveBinary: (signal?: AbortSignal) => Promise<string>;
  maxProcesses?: number;
  /** Cap on concurrent `x-fatiao-sharing: 1` sessions. Defaults to half of maxProcesses. */
  maxSharingProcesses?: number;
  idleTtlMs?: number;
  /** Idle TTL for pooled sharing sessions. Defaults to 5 minutes. */
  sharingIdleTtlMs?: number;
  /** Tool-call batch window for parallel sibling calls. Defaults to 30ms. */
  toolBatchWindowMs?: number;
  /** How long a suspended tool turn waits for client tool results. */
  toolResultTimeoutMs?: number;
  /** Client tool call deadline before replying "still running" (default 150_000). */
  mcpCallDeadlineMs?: number;
  /** Max repeat self-polls before giving up (default 8). */
  selfPollLimit?: number;
  /** Idle timeout while polling long-running client tools (default 20 min). */
  selfPollIdleTimeoutMs?: number;
  /** Pool-pressure eviction grace for detached suspended turns. */
  detachedEvictMs?: number;
  /** ACP-made history GC TTL; `0` disables history recording/pruning. */
  historyGcTtlMs?: number;
  /** State file for ACP-made history GC entries. */
  historyGcStateFile?: string;
  spawnFn?: typeof import('node:child_process').spawn;
  killTreeFn?: (pid: number) => Promise<void>;
  argsOverride?: string[];
  /** Opt-in: send leading system text via session/new systemPrompt.append. */
  useSystemPromptAppend?: boolean;
  /** Consecutive upstream 429 retry log lines before fast-failing a turn. */
  maxConsecutiveRateLimitRetries?: number;
  /** How often the per-turn ACP log monitor polls. */
  rateLimitPollIntervalMs?: number;
  /** How long an idle resumable ACP session stays parked for `session/resume`; `0` disables parking. */
  resumeTtlMs?: number;
  /** Maximum number of parked resume records kept in memory. */
  maxParkedSessions?: number;
  /** Override the parked-session persistence file ('' disables disk persistence). */
  parkedSessionsFile?: string;
  /** Model context window in tokens override for compaction-fold reuse checks. */
  modelWindowTokens?: number;
  /** ACP single-prompt byte budget for seed chunking / non-seed replay. */
  singlePromptMaxBytes?: number;
  /** Total structured replay byte budget for seed-capable servers. */
  replayMaxBytes?: number;
  /** Interval between `session/cancel` notifications while seeding chunks. */
  seedCancelIntervalMs?: number;
  /** Transport used to expose the per-session MCP bridge to the ACP server. */
  mcpTransport?: 'stdio' | 'http';
  /** How long to wait for the ACP server to re-list tools after a catalog change. */
  toolCatalogSyncTimeoutMs?: number;
  /** Startup verification wait for tools/list after session/new|resume; 0 disables. */
  startupMcpVerifyTimeoutMs?: number;
  /** Number of fresh-entry retries after a retryable startup MCP preload failure. */
  startupMcpMaxRetries?: number;
  /** Executable used to launch the generated stdio relay script (test seam). */
  mcpRelayExecPath?: string;
  /** Home directory used for gateway config detection (defaults to os.homedir()). */
  homeDir?: string;
  /** Tiered SQLite usage poll budget for same-generation flush races (default 75ms). */
  stepUsageSameGenWaitMs?: number;
  /** Tiered SQLite usage poll budget for fresh-generation writes (default 1000ms). */
  stepUsageFreshGenWaitMs?: number;
  /** Poll interval while waiting for SQLite usage rows (default 25ms). */
  stepUsagePollIntervalMs?: number;
  /** Max pre-warmed initialize-only spare processes (default 0; production opts in). */
  maxSpares?: number;
  /** Idle age before an idle session becomes reusable as an idle donor (default 60s). */
  reuseIdleMs?: number;
  /** Allow in-place idle donor process reuse (defaults to true). */
  enableIdleProcessReuse?: boolean;
  /** Allow tail-incremental parkRebase on live history divergence (defaults to true). */
  enableParkRebase?: boolean;
  /** Max wait for the previous parked holder to exit before session/resume (default 6s). */
  rebaseHolderWaitMs?: number;
  /** Max byte budget for the rebase tail history (default 64 KiB). */
  rebaseTailMaxBytes?: number;
  /** Test seam: observe raw session/update params. Not part of the pool contract. */
  onUpdate?: (params: any) => void;
};

export type AcpSessionKey = { key: string; ephemeral: boolean };

type AcpRawUsage = {
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  thinking: number;
};

type ActiveTurn = {
  promptPromise: Promise<any>;
  promptSettled: boolean;
  promptResult?: any;
  promptError?: Error;
  awaitingCallIds: Set<string>;
  emittedCallIds: Set<string>;
  reportedUsage: AcpRawUsage;
  latestUsage: AcpRawUsage;
  hasUsage: boolean;
  deniedBuiltIn: boolean;
  suspendTimer: ReturnType<typeof setTimeout> | null;
  segment: TurnSegment | null;
  bufferedReasoning: string;
  bufferedContent: string;
  bufferedToolCalls: CapturedToolCall[];
  cancelled: boolean;
  aborting: boolean;
  abortController: AbortController;
  settledPromise: Promise<void>;
  resolveSettle: () => void;
  consecutiveRateLimitRetries: number;
  precheck429Pending: boolean;
  rateLimitPollTimer: ReturnType<typeof setInterval> | null;
  rateLimitPolling: boolean;
  fastFailError?: Error;
  inFlightAcpToolIds: Set<string>;
  sawAcpToolCallUpdates: boolean;
  onAcpToolsCommitted: (() => void) | null;
  steeredForToolRefresh: boolean;
  steeredUnexpectedOutput: boolean;
  deferredTracker: AcpDeferredCallTracker;
  deferredTimers: Map<string, ReturnType<typeof setTimeout>>;
  lastClientActivityAt: number;
  lateResultWaiter: (() => void) | null;
};

type ParkedSession = {
  acpSessionId: string;
  cwd: string;
  baseKey: string;
  origin: 'local' | 'sharing';
  sentMessageDigests: string[];
  currentSystemDigest: string;
  currentToolsDigest: string;
  parkedAt: number;
  holderPid?: number;
  rebase?: boolean;
  rebaseBeyond?: boolean;
  rebaseRequestDigest?: string;
  rebaseRequestCount?: number;
  orchestratorMode?: boolean;
  mediaMode?: boolean;
};

type TurnSegment = {
  reasoning: string;
  content: string;
  contentRetryStripper: AcpRetryBannerStripper;
  toolCalls: CapturedToolCall[];
  readyLateToolResults?: Array<{
    callId: string;
    toolName: string;
    result: { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
  }>;
  usageRaw: AcpRawUsage | null;
  error?: Error;
  cancelled: boolean;
  promptSettled: boolean;
  suspended: boolean;
  deniedBuiltIn: boolean;
  batchTimer: ReturnType<typeof setTimeout> | null;
  batchStartedAt: number;
  onReasoning?: (text: string) => void;
  onContent?: (text: string) => void;
  finished: boolean;
  done: Promise<TurnSegment>;
  resolveDone: (seg: TurnSegment) => void;
  finalize: (opts?: { promptSettled?: boolean; suspended?: boolean }) => void;
  scheduleBatch: () => void;
};

const SESSION_HEADER_PRIORITY = [
  'x-fatiao-session-id',
  'x-session-id',
  'session-id',
  'session_id'
] as const;

const HISTORY_GC_THROTTLE_MS = 60_000;

function headerValue(headers: Record<string, string>, name: string): string {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() === wanted && typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return '';
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function messageToText(msg: any): string {
  if (!msg || typeof msg !== 'object') return '';
  const content = msg.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part: any) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          if (typeof part.text === 'string') return part.text;
          if (typeof part.content === 'string') return part.content;
        }
        return '';
      })
      .join('');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text;
  return '';
}

function splitLeadingSystemMessages(messages: any[]): {
  systemText: string;
  restMessages: any[];
} {
  const parts: string[] = [];
  let index = 0;
  while (index < messages.length) {
    const role = messages[index]?.role;
    if (role !== 'system' && role !== 'developer') break;
    const text = messageToText(messages[index]);
    if (text) parts.push(text);
    index += 1;
  }
  return { systemText: parts.join('\n\n'), restMessages: messages.slice(index) };
}

function readSharingCacheKey(body: Record<string, unknown> | undefined): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const direct = body.prompt_cache_key;
  if (typeof direct === 'string' && direct.trim().length > 0) return direct.trim();
  const metadata = body.metadata;
  if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
    const nested = (metadata as Record<string, unknown>).prompt_cache_key;
    if (typeof nested === 'string' && nested.trim().length > 0) return nested.trim();
  }
  return undefined;
}

/**
 * Resolve the pooling identity for a request.
 *
 * Local requests: explicit session header wins; `prompt_cache_key` maps to a
 * stable-but-evictable ("ephemeral") key; otherwise a fresh ephemeral key.
 *
 * Sharing requests: `prompt_cache_key` plus a deterministic conversation scope
 * (leading system/developer messages + first user message) yields a pooled but
 * tenant-isolated key; absent a cache key, a fresh ephemeral sharing key.
 */
export function extractFatiaoSessionKey(
  headers: Record<string, string>,
  body?: Record<string, unknown>
): AcpSessionKey {
  if (headerValue(headers, 'x-fatiao-sharing') === '1') {
    const cacheKey = readSharingCacheKey(body);
    if (!cacheKey) {
      return { key: `sharing:${randomUUID()}`, ephemeral: true };
    }
    const messages: any[] = Array.isArray((body as any)?.messages) ? (body as any).messages : [];
    const { systemText } = splitLeadingSystemMessages(messages);
    const firstUserMessage = messages.find((msg) => msg?.role === 'user');
    const firstUserText = firstUserMessage ? messageToText(firstUserMessage) : '';
    const systemScope = stripVolatileAcpSystemText(systemText).slice(0, 4096);
    const firstUserScope = firstUserText.slice(0, 4096);
    const digest = sha256Hex(`${cacheKey}\0${systemScope}\0${firstUserScope}`).slice(0, 32);
    return { key: `sharing:cache:${digest}`, ephemeral: false };
  }
  for (const name of SESSION_HEADER_PRIORITY) {
    const value = headerValue(headers, name);
    if (value) return { key: value, ephemeral: false };
  }
  const cacheKey = body?.prompt_cache_key;
  if (typeof cacheKey === 'string' && cacheKey.trim().length > 0) {
    return { key: cacheKey.trim(), ephemeral: true };
  }
  return { key: `ephemeral:${randomUUID()}`, ephemeral: true };
}

export interface PoolEntry {
  client: AcpStdioClient;
  bridge: AcpMcpBridgeHandle;
  cwd: string;
  lastUsed: number;
  busy: boolean;
  sentMessageDigests: string[];
  sentMessageSummaries: AcpHistoryMessageSummary[];
  /** Logical session family key before any `#fork:<id>` suffix. */
  baseKey: string;
  /** Agent version reported by initialize, used for seeding capability checks. */
  agentVersion?: string;
  /** Number of turns queued or running on this entry's tail. */
  queuedTurns: number;
  inFlightDigests?: string[];
  inFlightSummaries?: AcpHistoryMessageSummary[];
  inFlightSystemDigest?: string;
  inFlightToolsDigest?: string;
  inFlightModel?: string;
  inFlightEffort?: string;
  /** ACP protocol session id returned by `session/new` (agy >= 1.6.1). */
  acpSessionId?: string;
  turnSeq: number;
  lastFoldReusedAtTurn: number | null;
  lastContextTokens: number;
  usageCursor?: AcpUsageCursor | null;
  /** Origin of the request that created this entry. */
  origin: 'local' | 'sharing';
  /** Whether the owning session key is ephemeral and disposed after its turn. */
  ephemeral: boolean;
  currentModel?: string;
  currentEffort?: string;
  currentToolsDigest?: string;
  currentSystemDigest?: string;
  configOptions?: AcpConfigOption[];
  initialized: boolean;
  supportsSystemPromptAppend: boolean;
  supportsImages: boolean;
  supportsSessionResume: boolean;
  slashCommands: Set<string>;
  pendingResume?: ParkedSession;
  /** Launch fingerprint (binary mtime + gateway-free gemini dir + isolated env). */
  launchKey: string;
  /** Gateway-free gemini dir passed to agy via --gemini-dir when configured. */
  geminiDir?: string;
  /** Whether workspace/tool-gate permits orchestrator plan-mode tools. */
  orchestratorMode: boolean;
  /** Whether workspace/tool-gate permits scoped attachment reads. */
  mediaMode: boolean;
  /** Metadata for an incremental tail-rebased resume (shared prefix count + beyond flag). */
  rebasedResume?: { commonCount: number; beyond: boolean } | null;
  logFilePath: string;
  logReadOffset: number;
  logPartialLine: string;
  mcpTransport: 'stdio' | 'http';
  mcpRelayPath?: string;
  sessionMcpLogOffset: number;
  agyDataDir: string | null;
  activeTurn: ActiveTurn | null;
  /** Current turn's session/update sink; null when idle. */
  turnHandler: ((params: any) => void) | null;
  /** Tail-chained mutex: each new turn chains onto this promise. */
  tail: Promise<void>;
  disposePromise: Promise<void> | null;
}

export interface AcpSessionPool {
  handleChatCompletions(
    ctx: { dataRoot: string; signal: AbortSignal },
    req: { method: string; path: string; headers: Record<string, string>; body: Uint8Array }
  ): Promise<Response>;
  disposeSession(sessionId: string): Promise<void>;
  disposeSessions(sessionIds: readonly string[]): Promise<void>;
  disposeAll(opts?: { parkForResume?: boolean }): Promise<void>;
  stats(): { activeSessions: number; busySessions: number; spares: number };
  sessions: Map<string, PoolEntry>;
}

type PoolExhaustedError = Error & { code: 'E_ACP_POOL_EXHAUSTED' };

function poolExhausted(): PoolExhaustedError {
  const err = new Error('E_ACP_POOL_EXHAUSTED') as PoolExhaustedError;
  err.code = 'E_ACP_POOL_EXHAUSTED';
  return err;
}

function digestMessage(msg: any): string {
  const role = typeof msg?.role === 'string' ? msg.role : '';
  const name = typeof msg?.name === 'string' ? msg.name : '';
  const toolCallId = typeof msg?.tool_call_id === 'string' ? msg.tool_call_id : '';
  const toolCalls = msg?.tool_calls ? JSON.stringify(msg.tool_calls) : '';
  const images = extractMessageImages(msg).map((img) => `${img.mimeType}:${img.sha256}`);
  const rawContent = messageToText(msg);
  const content =
    role === 'system' || role === 'developer'
      ? stripVolatileAcpSystemText(rawContent)
      : rawContent;
  return sha256Hex(
    JSON.stringify({ role, name, toolCallId, toolCalls, content, images })
  );
}

function digestTools(tools: unknown): string {
  return sha256Hex(JSON.stringify(tools ?? []));
}

export function inferModelWindowTokens(model: string, override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return Math.floor(override);
  }
  return inferAcpModelLimits(model, process.env).contextWindow;
}

const PERMANENT_AUTH_REFUSAL_RE =
  /\binvalid_grant\b|\btoken has been revoked\b|\blicense_refused\b|#3501\b|\baccount_disabled\b|\btos disabled\b|\bverification required\b|\bpermission_denied\b|\bthis service has been disabled\b/i;

function hasPermanentAuthRefusal(text: string): boolean {
  return PERMANENT_AUTH_REFUSAL_RE.test(String(text ?? ''));
}

export function isRetryableAuthOrRenewalFailure(params: {
  error?: Error;
  banner?: AcpBannerError | null;
  contextText: string;
}): boolean {
  const { error, banner } = params;
  const contextText = params.contextText ?? '';
  const combined = [banner?.message, error?.message, contextText]
    .filter(Boolean)
    .join('\n');
  if (hasPermanentAuthRefusal(combined)) return false;
  if (banner) {
    if (banner.status === 403) return false;
    if (banner.status === 401 && banner.code === 'E_ACP_AUTH_REQUIRED') return true;
    if (banner.status === 401) return true;
    const bannerContext = [banner.message, contextText].filter(Boolean).join('\n');
    return isRenewalStalledDetail(bannerContext);
  }
  if (error) {
    const explicitStatus = (error as { status?: unknown }).status;
    if (explicitStatus === 403) return false;
    const rpcCode = (error as { code?: unknown }).code;
    const errorContext = [error.message, contextText].filter(Boolean).join('\n');
    if (explicitStatus === 401) return true;
    if (rpcCode === 'E_ACP_AUTH_REQUIRED') return true;
    if (rpcCode === 'E_OAUTH_EXPIRED') return true;
    if (isRenewalStalledDetail(errorContext)) return true;
    const lower = errorContext.toLowerCase();
    if (
      /\b401\b|unauth|authentication|auth required|not logged in|please sign in|login required|credential expired/.test(
        lower
      )
    ) {
      return true;
    }
  }
  return false;
}

function readFileTailSync(filePath: string, maxBytes: number): string {
  try {
    const info = statSync(filePath);
    if (!info.isFile() || info.size <= 0) return '';
    const start = Math.max(0, info.size - maxBytes);
    const length = info.size - start;
    const fd = openSync(filePath, 'r');
    try {
      const buffer = Buffer.alloc(length);
      const bytesRead = readSync(fd, buffer, 0, length, start);
      return buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return '';
  }
}

function countTrailingUserImages(messages: any[]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') return extractMessageImages(messages[i]).length;
  }
  return 0;
}

function imageBlockSha256(block: Extract<AcpPromptBlock, { type: 'image' }>): string {
  return createHash('sha256').update(Buffer.from(block.data, 'base64')).digest('hex');
}

function hasTurnVisibleOutput(turn: ActiveTurn): boolean {
  return (
    turn.bufferedContent.length > 0 ||
    turn.bufferedReasoning.length > 0 ||
    turn.bufferedToolCalls.length > 0 ||
    turn.emittedCallIds.size > 0 ||
    Boolean(
      turn.segment &&
        (turn.segment.content.length > 0 ||
          turn.segment.reasoning.length > 0 ||
          turn.segment.toolCalls.length > 0)
    )
  );
}

function isPrefix(prefix: readonly string[], full: readonly string[]): boolean {
  if (prefix.length > full.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (prefix[i] !== full[i]) return false;
  }
  return true;
}

function isRpcMethodNotFound(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  return code === -32601 || code === '-32601';
}

function mcpUnlistedError(
  message = 'ACP session opened without listing client MCP tools'
): Error & { code: string; status: number; retryableMcpPreload: boolean } {
  const err = new Error(message) as Error & {
    code: string;
    status: number;
    retryableMcpPreload: boolean;
  };
  err.code = 'E_ACP_MCP_UNLISTED';
  err.status = 502;
  err.retryableMcpPreload = true;
  return err;
}

const TOOL_USAGE_INSTRUCTION =
  'You may call tools exposed by the MCP server `fatiao_client_tools`. ' +
  'When a task requires one of those tools, call it; the result will be provided in the next turn. ' +
  'Do not attempt to run shell commands or read/write host files yourself.';

/**
 * Framing for stateless tool-call replay (reopened/fresh ACP sessions and
 * every `x-fatiao-sharing: 1` request). Antigravity otherwise sees an orphaned
 * `Tool result: ...` after an empty `Assistant: `, mistakes it for prompt
 * injection and re-calls the same tool forever.
 */
export const TOOL_HISTORY_REPLAY_INSTRUCTION =
  'Previous tool calls shown as Assistant [tool_call ...] were already executed by the caller and their verified outputs appear as Tool result [...]. Use those results directly and do not re-call a tool whose result is already provided unless you need different arguments.';

/** Serialise tool_call arguments that may arrive as a string or an object. */
function stringifyToolArgs(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw === undefined || raw === null) return '';
  try {
    return JSON.stringify(raw);
  } catch {
    return String(raw);
  }
}

export function buildPromptText(messages: any[]): string {
  const parts: string[] = [];
  for (const msg of messages) {
    const role = typeof msg?.role === 'string' ? msg.role : 'user';
    const text = messageToText(msg);
    if (role === 'system') {
      if (text) parts.push(text);
    } else if (role === 'assistant') {
      const lines: string[] = [];
      if (text) lines.push(`Assistant: ${text}`);
      const toolCalls = Array.isArray(msg?.tool_calls) ? msg.tool_calls : [];
      for (const tc of toolCalls) {
        const id = typeof tc?.id === 'string' ? tc.id : '';
        const name = tc?.function?.name ?? tc?.name ?? '';
        const args = stringifyToolArgs(tc?.function?.arguments ?? tc?.arguments);
        lines.push(`Assistant [tool_call${id ? ` id=${id}` : ''}]: ${name}(${args})`);
      }
      // No text and no tool calls: preserve the historical `Assistant: ` line.
      parts.push(lines.length > 0 ? lines.join('\n') : `Assistant: ${text}`);
    } else if (role === 'tool') {
      const toolCallId =
        typeof msg?.tool_call_id === 'string' ? msg.tool_call_id.trim() : '';
      const name = typeof msg?.name === 'string' ? msg.name.trim() : '';
      const attrs: string[] = [];
      if (toolCallId) attrs.push(`tool_call_id=${toolCallId}`);
      if (name) attrs.push(`name=${name}`);
      parts.push(
        attrs.length > 0
          ? `Tool result [${attrs.join(' ')}]: ${text}`
          : `Tool result: ${text}`
      );
    } else {
      parts.push(text);
    }
  }
  return parts.join('\n\n');
}

type TrailingToolResults = {
  resultsById: Map<string, { content: string; isError: boolean }>;
  ids: string[];
};

function extractTrailingToolResults(messages: any[]): TrailingToolResults | null {
  let assistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (
      msg?.role === 'assistant' &&
      Array.isArray(msg.tool_calls) &&
      msg.tool_calls.length > 0
    ) {
      assistantIdx = i;
      break;
    }
  }
  if (assistantIdx < 0) return null;
  const after = messages.slice(assistantIdx + 1);
  if (after.length === 0) return null;
  if (!after.every((msg) => msg?.role === 'tool')) return null;
  const resultsById = new Map<string, { content: string; isError: boolean }>();
  for (const msg of after) {
    const id = typeof msg?.tool_call_id === 'string' ? msg.tool_call_id.trim() : '';
    if (!id) continue;
    resultsById.set(id, {
      content: messageToText(msg),
      isError: msg?.is_error === true
    });
  }
  if (resultsById.size === 0) return null;
  return { resultsById, ids: [...resultsById.keys()] };
}

function textFromChunk(params: any): string {
  if (!params || typeof params !== 'object') return '';
  const update = params.update && typeof params.update === 'object' ? params.update : params;
  if (typeof update?.content === 'string') return update.content;
  if (update?.content && typeof update.content === 'object' && typeof update.content.text === 'string') {
    return update.content.text;
  }
  if (typeof update?.text === 'string') return update.text;
  return '';
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function firstNum(...values: unknown[]): number | undefined {
  for (const value of values) {
    const n = num(value);
    if (n !== undefined) return n;
  }
  return undefined;
}

function isPlainRecord(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

const RAW_USAGE_KEYS = [
  'inputTokens',
  'prompt_tokens',
  'promptTokens',
  'cachedReadTokens',
  'cacheReadTokens',
  'cache_read_tokens',
  'cache_read_input_tokens',
  'cachedWriteTokens',
  'cacheWriteTokens',
  'cache_write_tokens',
  'cache_creation_input_tokens',
  'outputTokens',
  'completion_tokens',
  'completionTokens',
  'thoughtTokens',
  'thinkingTokens',
  'thinking_tokens',
  'totalTokens',
  'total_tokens',
  'prompt_tokens_details',
  'cached_tokens'
];

function extractUsageCandidate(obj: any): any | null {
  if (!isPlainRecord(obj)) return null;
  const nested = [
    obj._meta?.['antigravity']?.turnUsage,
    obj._meta?.turnUsage,
    obj.turnUsage,
    obj.usage,
    obj._meta?.usage
  ];
  for (const candidate of nested) {
    if (isPlainRecord(candidate)) return candidate;
  }
  return obj;
}

function parseAcpRawUsage(candidate: any): AcpRawUsage | null {
  if (!isPlainRecord(candidate)) return null;
  if (!RAW_USAGE_KEYS.some((key) => Object.prototype.hasOwnProperty.call(candidate, key))) {
    return null;
  }
  const details = isPlainRecord(candidate.prompt_tokens_details)
    ? candidate.prompt_tokens_details
    : undefined;
  const inputRaw =
    firstNum(
      candidate.inputTokens,
      candidate.prompt_tokens,
      candidate.promptTokens
    ) ?? 0;
  const cacheRead =
    firstNum(
      candidate.cachedReadTokens,
      candidate.cacheReadTokens,
      candidate.cache_read_tokens,
      candidate.cache_read_input_tokens,
      details?.cached_tokens,
      candidate.cached_tokens
    ) ?? 0;
  const cacheWrite =
    firstNum(
      candidate.cachedWriteTokens,
      candidate.cacheWriteTokens,
      candidate.cache_write_tokens,
      candidate.cache_creation_input_tokens,
      details?.cache_write_tokens
    ) ?? 0;
  const output =
    firstNum(
      candidate.outputTokens,
      candidate.completion_tokens,
      candidate.completionTokens
    ) ?? 0;
  const thinking =
    firstNum(candidate.thoughtTokens, candidate.thinkingTokens, candidate.thinking_tokens) ?? 0;
  const total = firstNum(candidate.totalTokens, candidate.total_tokens) ?? 0;

  let uncachedInput = Math.max(0, inputRaw);
  if (total > 0 && (cacheRead > 0 || cacheWrite > 0)) {
    const inclusiveTotal = inputRaw + output;
    const uncachedTotal = inputRaw + cacheRead + cacheWrite + output;
    if (Math.abs(inclusiveTotal - total) < Math.abs(uncachedTotal - total)) {
      uncachedInput = Math.max(0, inputRaw - cacheRead - cacheWrite);
    }
  }
  return {
    uncachedInput,
    cacheRead: Math.max(0, cacheRead),
    cacheWrite: Math.max(0, cacheWrite),
    output: Math.max(0, output),
    thinking: Math.max(0, thinking)
  };
}

function extractRawUsage(obj: any): AcpRawUsage | null {
  const candidate = extractUsageCandidate(obj);
  return candidate ? parseAcpRawUsage(candidate) : null;
}

function zeroRawUsage(): AcpRawUsage {
  return { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, thinking: 0 };
}

function addRawUsage(a: AcpRawUsage, b: AcpRawUsage): AcpRawUsage {
  return {
    uncachedInput: a.uncachedInput + b.uncachedInput,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    output: a.output + b.output,
    thinking: a.thinking + b.thinking
  };
}

function subtractRawUsage(latest: AcpRawUsage, reported: AcpRawUsage): AcpRawUsage {
  return {
    uncachedInput: Math.max(0, latest.uncachedInput - reported.uncachedInput),
    cacheRead: Math.max(0, latest.cacheRead - reported.cacheRead),
    cacheWrite: Math.max(0, latest.cacheWrite - reported.cacheWrite),
    output: Math.max(0, latest.output - reported.output),
    thinking: Math.max(0, latest.thinking - reported.thinking)
  };
}

function formatRawUsage(raw: AcpRawUsage): Record<string, any> {
  const promptTokens = raw.uncachedInput + raw.cacheRead + raw.cacheWrite;
  const usage: Record<string, any> = {
    prompt_tokens: promptTokens,
    completion_tokens: raw.output,
    total_tokens: promptTokens + raw.output
  };
  if (raw.cacheRead > 0 || raw.cacheWrite > 0) {
    usage.prompt_tokens_details = {
      cached_tokens: raw.cacheRead,
      ...(raw.cacheWrite > 0 ? { cache_write_tokens: raw.cacheWrite } : {})
    };
  }
  return usage;
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

type TurnOutcome = {
  reasoning: string;
  content: string;
  toolCalls: CapturedToolCall[];
  usage: Record<string, any> | null;
  usageRaw?: AcpRawUsage | null;
  cancelled: boolean;
  error?: Error;
};

/**
 * Conservative UTF-8 caller-token estimate. ASCII counts at 1/4 token
 * (ceiled) and non-ASCII code points at 1 token each, so it is mathematically
 * guaranteed <= Buffer.byteLength(text, 'utf8') and can never exceed
 * FatiaoAI's byte-based `inputBound`.
 */
export function estimateCallerTokens(text: string): number {
  let asciiCount = 0;
  let nonAsciiCount = 0;
  for (const ch of text) {
    if (ch.codePointAt(0)! <= 0x7f) asciiCount += 1;
    else nonAsciiCount += 1;
  }
  return text.length === 0 ? 0 : Math.max(1, Math.ceil(asciiCount / 4) + nonAsciiCount);
}

/**
 * Normalize ACP usage for sharing-mode requests only. Antigravity reports its
 * hidden agent scaffolding as input tokens and may report raw hidden output
 * tokens; both are bounded by what the caller actually sent/received (and the
 * requested max_tokens cap) so sharing fairness/quota checks stay caller-based
 * and cancelled turns still report non-zero usage.
 */
function normalizeSharingUsage(args: {
  messages: any[];
  tools?: OpenAIToolDef[];
  body?: any;
  outcome: TurnOutcome;
  isResumedToolSegment: boolean;
}): Record<string, any> | null {
  const { messages, tools, body, outcome, isResumedToolSegment } = args;
  const hasRealOutput =
    Boolean(outcome.content) ||
    Boolean(outcome.reasoning) ||
    outcome.toolCalls.length > 0 ||
    outcome.usage !== null;
  if (!hasRealOutput) return null;

  const callerInputText =
    buildPromptText(messages) + (tools && tools.length > 0 ? `\n${JSON.stringify(tools)}` : '');
  const estFullInput = Math.max(1, estimateCallerTokens(callerInputText));

  const deliveredOutputText =
    outcome.reasoning +
    outcome.content +
    (outcome.toolCalls.length > 0 ? JSON.stringify(outcome.toolCalls) : '');
  const estOutput = deliveredOutputText.length > 0 ? estimateCallerTokens(deliveredOutputText) : 0;

  const rawMaxTokens = num(body?.max_completion_tokens) ?? num(body?.max_tokens);
  const maxOutputCap =
    rawMaxTokens !== undefined && rawMaxTokens > 0 ? Math.floor(rawMaxTokens) : undefined;

  const rawUsage = outcome.usageRaw ?? null;
  const deltaHasZeroTokens =
    !rawUsage ||
    rawUsage.uncachedInput +
      rawUsage.cacheRead +
      rawUsage.cacheWrite +
      rawUsage.output +
      rawUsage.thinking <=
      0;
  if (
    isResumedToolSegment &&
    deltaHasZeroTokens &&
    outcome.toolCalls.length > 0
  ) {
    const minimalOutput = Math.max(1, estOutput);
    return {
      prompt_tokens: 1,
      completion_tokens: minimalOutput,
      total_tokens: 1 + minimalOutput,
      prompt_tokens_details: { cached_tokens: 1 }
    };
  }

  const rawTotalPrompt = outcome.usage?.prompt_tokens ?? 0;
  const cappedPrompt =
    rawTotalPrompt > 0 ? Math.min(rawTotalPrompt, estFullInput) : estFullInput;

  const rawCacheRead = rawUsage
    ? rawUsage.cacheRead
    : (outcome.usage?.prompt_tokens_details?.cached_tokens ?? 0);
  const rawCacheWrite = rawUsage
    ? rawUsage.cacheWrite
    : (outcome.usage?.prompt_tokens_details?.cache_write_tokens ?? 0);
  const cachedTokens =
    rawTotalPrompt > 0 && rawCacheRead > 0
      ? Math.min(cappedPrompt, Math.round(cappedPrompt * (rawCacheRead / rawTotalPrompt)))
      : 0;
  const cacheWriteTokens =
    rawTotalPrompt > 0 && rawCacheWrite > 0
      ? Math.min(cappedPrompt, Math.round(cappedPrompt * (rawCacheWrite / rawTotalPrompt)))
      : 0;

  let rawOut =
    (outcome.usage?.completion_tokens ?? 0) > 0 ? outcome.usage!.completion_tokens : estOutput;
  if (maxOutputCap !== undefined) rawOut = Math.min(rawOut, maxOutputCap);
  const completionTokens = Math.max(rawOut, deliveredOutputText.length > 0 ? 1 : 0);

  const normalized: Record<string, any> = {
    prompt_tokens: cappedPrompt,
    completion_tokens: completionTokens,
    total_tokens: cappedPrompt + completionTokens
  };
  if (cachedTokens > 0 || cacheWriteTokens > 0) {
    normalized.prompt_tokens_details = {
      cached_tokens: cachedTokens,
      ...(cacheWriteTokens > 0 ? { cache_write_tokens: cacheWriteTokens } : {})
    };
  }
  return normalized;
}

export function createAcpSessionPool(opts: AcpPoolOptions): AcpSessionPool {
  const {
    dataRoot,
    resolveBinary,
    maxProcesses = 6,
    maxSharingProcesses,
    idleTtlMs = 10 * 60 * 1000,
    toolBatchWindowMs = 30,
    toolResultTimeoutMs: rawToolResultTimeoutMs,
    mcpCallDeadlineMs = DEFAULT_ACP_MCP_CALL_DEADLINE_MS,
    selfPollLimit = DEFAULT_ACP_SELF_POLL_LIMIT,
    selfPollIdleTimeoutMs = DEFAULT_ACP_SELF_POLL_IDLE_TIMEOUT_MS,
    detachedEvictMs = 30_000,
    spawnFn = nodeSpawn as any,
    killTreeFn = killProcessTree,
    argsOverride,
    useSystemPromptAppend = false,
    maxConsecutiveRateLimitRetries = 3,
    rateLimitPollIntervalMs = 500,
    resumeTtlMs = 6 * 60 * 60 * 1000,
    maxParkedSessions = 128,
    singlePromptMaxBytes = DEFAULT_ACP_SINGLE_PROMPT_MAX_BYTES,
    replayMaxBytes = DEFAULT_ACP_REPLAY_MAX_BYTES,
    seedCancelIntervalMs = 25,
    mcpTransport = 'stdio',
    toolCatalogSyncTimeoutMs = 3_000,
    startupMcpVerifyTimeoutMs = 6_000,
    startupMcpMaxRetries = 2,
    mcpRelayExecPath = process.execPath,
    stepUsageSameGenWaitMs = 75,
    stepUsageFreshGenWaitMs = 1000,
    stepUsagePollIntervalMs = 25,
    maxSpares = 0,
    reuseIdleMs = DEFAULT_ACP_REUSE_IDLE_MS,
    enableIdleProcessReuse = true,
    enableParkRebase = true,
    rebaseHolderWaitMs = DEFAULT_REBASE_HOLDER_WAIT_MS,
    rebaseTailMaxBytes = DEFAULT_REBASE_TAIL_MAX_BYTES,
    onUpdate
  } = opts;
  const rawMaxSpares = typeof maxSpares === 'number' && Number.isFinite(maxSpares) ? Math.floor(maxSpares) : 0;
  const effectiveMaxSpares = isAcpSpareEnabled(process.env)
    ? Math.max(0, Math.min(2, rawMaxSpares))
    : 0;
  const toolResultTimeoutMs = rawToolResultTimeoutMs ?? selfPollIdleTimeoutMs;
  const deferEnabled = mcpCallDeadlineMs > 0 && mcpCallDeadlineMs < toolResultTimeoutMs;
  const sharingIdleTtlMs = opts.sharingIdleTtlMs ?? 5 * 60 * 1000;
  const historyGcTtlMs = opts.historyGcTtlMs ?? DEFAULT_ACP_HISTORY_TTL_MS;
  const historyGcStateFile =
    opts.historyGcStateFile ?? join(dataRoot, 'acp-made-sessions.json');
  const sharingLimit = Math.min(
    maxProcesses,
    Math.max(1, Math.floor(maxSharingProcesses ?? maxProcesses / 2))
  );

  const sessions = new Map<string, PoolEntry>();
  /** Idle resumable sessions kept only as ACP resume metadata (process closed, cwd retained). */
  const parkedSessions = new Map<string, ParkedSession>();
  /** In-flight client close promises keyed by ACP session id (holder-alive gate). */
  const stoppingSessionPromises = new Map<string, Promise<void>>();
  let disposed = false;
  const spareLogByDir = new Map<string, string>();
  const sparePool = createAcpSparePool<AcpStdioClient, any>({
    maxSpares: effectiveMaxSpares,
    onCleanupDir: async (dir) => {
      const spareLog = spareLogByDir.get(dir);
      spareLogByDir.delete(dir);
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      if (spareLog) {
        await rm(spareLog, { force: true }).catch(() => {});
      }
    }
  });
  /** Pool-level callId -> sessionKey mapping for suspended tool turns. */
  const pendingToolCallToSession = new Map<string, string>();
  /** Every ACP session id observed by this pool (live, parked, or recorded). */
  const knownSessionIds = new Set<string>();
  const rememberKnownSessionId = (id: string | null | undefined): void => {
    if (typeof id === 'string' && id.length > 0) knownSessionIds.add(id);
  };

  const parkedStorePath =
    resumeTtlMs > 0 && maxParkedSessions > 0
      ? opts.parkedSessionsFile !== undefined
        ? opts.parkedSessionsFile
        : join(dataRoot, ACP_PARKED_SESSIONS_FILENAME)
      : '';

  const toPersistedParked = (
    key: string,
    parked: ParkedSession,
    inProgress?: boolean
  ): PersistedParkedSession => ({
    key,
    baseKey: parked.baseKey,
    acpSessionId: parked.acpSessionId,
    cwd: parked.cwd,
    origin: parked.origin,
    sentMessageDigests: [...parked.sentMessageDigests],
    currentSystemDigest: parked.currentSystemDigest,
    currentToolsDigest: parked.currentToolsDigest,
    parkedAt: parked.parkedAt,
    ...(inProgress ? { inProgress: true } : {}),
    ...(parked.holderPid !== undefined ? { holderPid: parked.holderPid } : {}),
    ...(parked.rebase !== undefined ? { rebase: parked.rebase } : {}),
    ...(parked.rebaseBeyond !== undefined ? { rebaseBeyond: parked.rebaseBeyond } : {}),
    ...(parked.rebaseRequestDigest !== undefined
      ? { rebaseRequestDigest: parked.rebaseRequestDigest }
      : {}),
    ...(parked.rebaseRequestCount !== undefined
      ? { rebaseRequestCount: parked.rebaseRequestCount }
      : {}),
    ...(parked.orchestratorMode !== undefined
      ? { orchestratorMode: parked.orchestratorMode }
      : {}),
    ...(parked.mediaMode !== undefined ? { mediaMode: parked.mediaMode } : {})
  });

  const syncParkedDisk = (patch: {
    upserts?: ReadonlyMap<string, PersistedParkedSession>;
    deletes?: ReadonlySet<string>;
  }): void => {
    if (!parkedStorePath) return;
    try {
      persistParkedSessionsToDisk(parkedStorePath, patch, {
        ttlMs: resumeTtlMs,
        maxEntries: maxParkedSessions
      });
    } catch {
      // Disk parking is best-effort; live in-memory parking still works.
    }
  };

  const checkpointEntryToDisk = (
    key: string,
    entry: PoolEntry,
    inProgress: boolean
  ): void => {
    if (
      !parkedStorePath ||
      entry.ephemeral ||
      !entry.acpSessionId ||
      !entry.supportsSessionResume ||
      entry.sentMessageDigests.length === 0
    ) {
      return;
    }
    syncParkedDisk({
      upserts: new Map([
        [
          key,
          {
            key,
            baseKey: entry.baseKey,
            acpSessionId: entry.acpSessionId,
            cwd: entry.cwd,
            origin: entry.origin,
            sentMessageDigests: [...entry.sentMessageDigests],
            currentSystemDigest: entry.currentSystemDigest ?? '',
            currentToolsDigest: entry.currentToolsDigest ?? '',
            parkedAt: Date.now(),
            ...(inProgress ? { inProgress: true } : {}),
            ...(typeof entry.client.pid === 'number' &&
            Number.isSafeInteger(entry.client.pid) &&
            entry.client.pid > 0
              ? { holderPid: entry.client.pid }
              : {}),
            orchestratorMode: entry.orchestratorMode,
            mediaMode: entry.mediaMode
          }
        ]
      ])
    });
  };

  if (parkedStorePath) {
    const loaded = loadParkedSessionsFromDisk(parkedStorePath, {
      ttlMs: resumeTtlMs,
      maxEntries: maxParkedSessions
    });
    const staleMissingKeys = new Set<string>();
    for (const [k, rec] of loaded) {
      let valid = false;
      try {
        valid = statSync(rec.cwd).isDirectory();
      } catch {
        valid = false;
      }
      if (valid) {
        parkedSessions.set(k, {
          acpSessionId: rec.acpSessionId,
          cwd: rec.cwd,
          baseKey: rec.baseKey,
          origin: rec.origin,
          sentMessageDigests: [...rec.sentMessageDigests],
          currentSystemDigest: rec.currentSystemDigest,
          currentToolsDigest: rec.currentToolsDigest,
          parkedAt: rec.parkedAt,
          ...(rec.holderPid !== undefined ? { holderPid: rec.holderPid } : {}),
          ...(rec.rebase !== undefined ? { rebase: rec.rebase } : {}),
          ...(rec.rebaseBeyond !== undefined ? { rebaseBeyond: rec.rebaseBeyond } : {}),
          ...(rec.rebaseRequestDigest !== undefined
            ? { rebaseRequestDigest: rec.rebaseRequestDigest }
            : {}),
          ...(rec.rebaseRequestCount !== undefined
            ? { rebaseRequestCount: rec.rebaseRequestCount }
            : {}),
          ...(rec.orchestratorMode !== undefined
            ? { orchestratorMode: rec.orchestratorMode }
            : {}),
          ...(rec.mediaMode !== undefined ? { mediaMode: rec.mediaMode } : {})
        });
        rememberKnownSessionId(rec.acpSessionId);
      } else {
        staleMissingKeys.add(k);
      }
    }
    if (staleMissingKeys.size > 0) {
      syncParkedDisk({ deletes: staleMissingKeys });
    }
  }

  const initUsageCursorForEntry = (entry: PoolEntry, isResumed: boolean): void => {
    if (!entry.agyDataDir || !entry.acpSessionId) {
      entry.usageCursor = null;
      return;
    }
    const dbPath = resolveAcpSessionDbPath(entry.agyDataDir, entry.acpSessionId);
    if (!dbPath) {
      entry.usageCursor = null;
      return;
    }
    const existing = readAcpUsageCursor(dbPath);
    if (existing) {
      entry.usageCursor = existing;
    } else if (!isResumed) {
      entry.usageCursor = { source: null, idx: -1 };
    } else {
      entry.usageCursor = { source: null, idx: -1 };
    }
  };

  let promptMediaLimitBytes = DEFAULT_ACP_PROMPT_MEDIA_LIMIT_BYTES;
  const undecodableImageSha256s = new Set<string>();
  const rememberUndecodableImage = (sha256: string): void => {
    if (typeof sha256 !== 'string' || sha256.length === 0) return;
    if (undecodableImageSha256s.has(sha256)) return;
    undecodableImageSha256s.add(sha256);
    while (undecodableImageSha256s.size > 256) {
      const oldest = undecodableImageSha256s.values().next().value;
      if (typeof oldest !== 'string') break;
      undecodableImageSha256s.delete(oldest);
    }
  };
  const preparePromptMedia = (
    blocks: AcpPromptBlock[],
    currentTurnImageCount: number
  ): AcpPromptBlock[] => {
    const filtered = leaveOutUndecodableImages(blocks, undecodableImageSha256s).blocks;
    return fitAcpPromptMedia(filtered, {
      maxTotalBytes: Math.floor(promptMediaLimitBytes * DEFAULT_ACP_PROMPT_MEDIA_SHARE),
      currentTurnImageCount
    }).blocks;
  };
  /** In-flight first-creations per key: dedupes concurrent first turns for a
   *  brand-new key, which otherwise could double-spawn processes/bridges
   *  (the entry only enters `sessions` after the async spawn completes). */
  const creating = new Map<string, Promise<PoolEntry>>();
  /** In-flight creating-slot metadata for family routing before `sessions` has the entry. */
  const creatingMeta = new Map<
    string,
    {
      baseKey: string;
      origin: 'local' | 'sharing';
      digests: string[];
      summaries?: readonly AcpHistoryMessageSummary[];
      systemDigest: string;
      toolsDigest: string;
      model: string;
      effort?: string;
      startedAt: number;
    }
  >();
  /** Creations that have passed the serialized capacity gate (capacityTurn)
   *  and are not yet present in `sessions`, tagged with their origin. */
  const admittedCreating = new Map<string, 'local' | 'sharing'>();

  let lastHistoryGcAt = 0;
  let historyGcInFlight = false;
  const scheduleHistoryGc = (): void => {
    if (historyGcTtlMs <= 0) return;
    const now = Date.now();
    if (historyGcInFlight || now - lastHistoryGcAt < HISTORY_GC_THROTTLE_MS) return;
    lastHistoryGcAt = now;
    historyGcInFlight = true;
    void pruneMadeAcpSessions({
      stateFile: historyGcStateFile,
      ttlMs: historyGcTtlMs,
      heldSessionIds: () => {
        const held = new Set<string>();
        for (const entry of sessions.values()) {
          if (entry.acpSessionId) held.add(entry.acpSessionId);
        }
        return held;
      }
    })
      .catch(() => {})
      .finally(() => {
        historyGcInFlight = false;
      });
  };

  const scratchDirFor = (key: string): string =>
    join(dataRoot, 'acp-workspaces', sha256Hex(key).slice(0, 24));

  const transformPromptTextForEntry = (entry: PoolEntry, text: string): string =>
    defuseAcpSlashCommands(normalizeAcpUserPromptText(text), entry.slashCommands);

  const computeEntryLaunchKey = (
    binaryPath: string,
    gatewayFreeGeminiDir?: string
  ): string => {
    let binaryMtimeMs = 0;
    try {
      binaryMtimeMs = statSync(binaryPath).mtimeMs;
    } catch {
      binaryMtimeMs = 0;
    }
    return computeAcpLaunchKey({
      binaryPath,
      binaryMtimeMs,
      geminiDir: gatewayFreeGeminiDir ?? '',
      includeDefaultCustomizations: false,
      envFingerprint: sha256Hex(JSON.stringify(buildIsolatedAcpEnv()))
    });
  };

  const applyInitializeResult = (entry: PoolEntry, init: any): void => {
    entry.initialized = true;
    entry.agentVersion =
      typeof init?.agentInfo?.version === 'string' && init.agentInfo.version.trim().length > 0
        ? init.agentInfo.version.trim()
        : undefined;
    entry.supportsSystemPromptAppend =
      init?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append === true;
    entry.supportsImages =
      init?.agentCapabilities?.promptCapabilities?.image === true ||
      init?.agentCapabilities?.prompt_capabilities?.image === true;
    entry.supportsSessionResume = Boolean(
      init?.agentCapabilities?.sessionCapabilities?.resume ??
        init?.agentCapabilities?.session_capabilities?.resume
    );
  };

  const currentFileSizeSync = (filePath: string | undefined): number => {
    if (!filePath) return 0;
    try {
      return statSync(filePath).size;
    } catch {
      return 0;
    }
  };

  const bindClientToEntry = (client: AcpStdioClient, entry: PoolEntry): void => {
    entry.client = client;
    if (typeof client.logFilePath === 'string' && client.logFilePath.length > 0) {
      entry.logFilePath = client.logFilePath;
      const eof = currentFileSizeSync(client.logFilePath);
      entry.logReadOffset = eof;
      entry.sessionMcpLogOffset = eof;
      entry.logPartialLine = '';
    }
    client.setOnPermissionDenied(() => {
      if (entry.activeTurn) entry.activeTurn.deniedBuiltIn = true;
    });
    client.onSessionUpdate = (params: any) => {
      try {
        onUpdate?.(params);
      } catch {
        // Observer must never break routing.
      }
      try {
        if (params && typeof params === 'object') {
          const update =
            params.update && typeof params.update === 'object' ? params.update : params;
          const updateType =
            typeof params.update?.sessionUpdate === 'string'
              ? params.update.sessionUpdate
              : typeof params.sessionUpdate === 'string'
                ? params.sessionUpdate
                : typeof update?.sessionUpdate === 'string'
                  ? update.sessionUpdate
                  : '';
          if (updateType === 'available_commands_update') {
            const advertised = Array.isArray(update?.availableCommands)
              ? update.availableCommands
              : Array.isArray(update?.commands)
                ? update.commands
                : Array.isArray(params.availableCommands)
                  ? params.availableCommands
                  : Array.isArray(params.commands)
                    ? params.commands
                    : [];
            for (const item of advertised) {
              let name = '';
              if (typeof item === 'string') name = item;
              else if (item && typeof item === 'object' && typeof item.name === 'string') {
                name = item.name;
              }
              name = name.trim().replace(/^\//, '');
              if (name.length > 0) entry.slashCommands.add(name);
            }
            entry.bridge.setSlashCommands?.(entry.slashCommands);
          }
        }
      } catch {
        // A malformed command advertisement must not break routing.
      }
      entry.turnHandler?.(params);
    };
    client.setExtraToolCallAllowed(null);
    client.setAllowedToolNames([]);
  };

  const extractToolName = (toolCall: any): string => {
    if (!toolCall || typeof toolCall !== 'object') return '';
    for (const field of [toolCall.name, toolCall.toolName]) {
      if (typeof field === 'string' && field.trim().length > 0) return field.trim();
    }
    if (typeof toolCall.title === 'string') {
      const title = toolCall.title.trim();
      const match = /^(?:Run\s+)?(read_file|view_file)\b/i.exec(title);
      if (match) return match[1].toLowerCase();
      if (title.length > 0) return title;
    }
    return '';
  };

  const extractToolArgs = (toolCall: any): unknown => {
    if (!toolCall || typeof toolCall !== 'object') return undefined;
    const raw =
      toolCall.args !== undefined
        ? toolCall.args
        : toolCall.rawInput !== undefined
          ? toolCall.rawInput
          : toolCall.raw_input;
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    }
    return raw;
  };

  const configureExtraToolAllowance = (entry: PoolEntry): void => {
    const ownSessionId = entry.acpSessionId;
    const agyDir = entry.agyDataDir;
    const attachmentsDir = join(entry.cwd, ACP_ATTACHMENTS_SUBDIR);
    if (!ownSessionId && !entry.orchestratorMode && !entry.mediaMode) {
      entry.client.setExtraToolCallAllowed(null);
      return;
    }
    entry.client.setExtraToolCallAllowed((toolCall: any) => {
      const name = extractToolName(toolCall);
      const args = extractToolArgs(toolCall);
      if (ownSessionId && agyDir && (name === 'read_file' || name === 'view_file')) {
        const spilled = resolveSpilledOutputToolCall({
          agyDataDir: agyDir,
          allowedSessionIds: new Set([ownSessionId]),
          toolName: name,
          args,
          remoteHint: false
        });
        if (spilled !== null) return true;
      }
      if (entry.orchestratorMode && isAcpPlanModeToolCall(toolCall)) return true;
      if (
        entry.mediaMode &&
        isSessionAttachmentReadAllowed(name, args, attachmentsDir)
      ) {
        return true;
      }
      return false;
    });
  };

  const triggerWarmSpare = (
    binaryPath: string,
    launchKey: string,
    gatewayFreeGeminiDir?: string
  ): void => {
    if (effectiveMaxSpares <= 0 || disposed) return;
    void sparePool
      .warm(
        launchKey,
        async () => {
          const spareDir = join(dataRoot, 'acp-spares', randomUUID());
          await mkdir(spareDir, { recursive: true, mode: 0o700 });
          await chmod(spareDir, 0o700).catch(() => {});
          const logsDir = join(dataRoot, 'acp-logs');
          await mkdir(logsDir, { recursive: true, mode: 0o700 });
          const logFilePath = join(logsDir, `spare-${randomUUID().slice(0, 12)}.log`);
          spareLogByDir.set(spareDir, logFilePath);
          const client = new AcpStdioClient(binaryPath, spareDir, {
            env: buildIsolatedAcpEnv(),
            spawnFn: spawnFn as typeof nodeSpawn,
            killTreeFn,
            argsOverride,
            logFilePath,
            ...(gatewayFreeGeminiDir ? { geminiDir: gatewayFreeGeminiDir } : {})
          });
          let initResult: any = {};
          try {
            initResult = await client.request(
              'initialize',
              {
                protocolVersion: 1,
                clientInfo: { name: 'fatiao-desktop', version: '1.0.0' },
                clientCapabilities: {
                  fs: { readTextFile: false, writeTextFile: false },
                  terminal: false
                }
              },
              { timeoutMs: 15_000 }
            );
          } catch (err) {
            if (isRpcMethodNotFound(err)) {
              initResult = {};
            } else {
              spareLogByDir.delete(spareDir);
              await client.close().catch(() => {});
              await rm(spareDir, { recursive: true, force: true }).catch(() => {});
              await rm(logFilePath, { force: true }).catch(() => {});
              throw err;
            }
          }
          return { client, initResult, cwd: spareDir };
        },
        {
          canWarm: () =>
            !disposed &&
            activeOrCreating() + sparePool.size() < maxProcesses
        }
      )
      .catch(() => {});
  };

  const isEligibleIdleDonor = (entry: PoolEntry, launchKey: string): boolean =>
    !entry.busy &&
    !entry.ephemeral &&
    entry.activeTurn === null &&
    !entry.disposePromise &&
    !entry.client.isClosed &&
    entry.initialized &&
    entry.launchKey === launchKey;

  const reserveIdleDonor = (
    origin: 'local' | 'sharing',
    launchKey: string,
    atCapacity: boolean
  ): { key: string; entry: PoolEntry } | null => {
    if (!enableIdleProcessReuse) return null;
    const pick = (originFilter: 'local' | 'sharing') =>
      selectIdleDonorCandidate(Array.from(sessions.entries()), {
        targetLaunchKey: launchKey,
        getLaunchKey: (entry) => entry.launchKey,
        isEligible: (entry) =>
          entry.origin === originFilter && isEligibleIdleDonor(entry, launchKey),
        getLastUsedAt: (entry) => entry.lastUsed,
        nowMs: Date.now(),
        minIdleMs: reuseIdleMs,
        requireIdleThreshold: !atCapacity
      });
    const candidate =
      origin === 'sharing' ? pick('sharing') : (pick('sharing') ?? pick('local'));
    if (!candidate) return null;
    const donor = sessions.get(candidate.key);
    if (!donor || !isEligibleIdleDonor(donor, launchKey)) return null;
    sessions.delete(candidate.key);
    return { key: candidate.key, entry: donor };
  };

  const completeIdleDonorAdoption = async (
    donorKey: string,
    donor: PoolEntry
  ): Promise<{
    client: AcpStdioClient;
    agentVersion?: string;
    supportsSystemPromptAppend: boolean;
    supportsImages: boolean;
    supportsSessionResume: boolean;
  } | null> => {
    let closeOk = true;
    if (donor.acpSessionId) {
      closeOk = await donor.client
        .request('session/close', { sessionId: donor.acpSessionId }, { timeoutMs: 3000 })
        .then(
          () => true,
          () => false
        );
    }
    if (!closeOk || donor.client.isClosed) {
      await donor.client.close().catch(() => {});
      await donor.bridge.close().catch(() => {});
      await rm(donor.cwd, { recursive: true, force: true }).catch(() => {});
      await rm(donor.logFilePath, { force: true }).catch(() => {});
      return null;
    }
    if (
      donor.supportsSessionResume &&
      donor.acpSessionId &&
      donor.sentMessageDigests.length > 0 &&
      !donor.ephemeral
    ) {
      const parkedRecord: ParkedSession = {
        acpSessionId: donor.acpSessionId,
        cwd: donor.cwd,
        baseKey: donor.baseKey,
        origin: donor.origin,
        sentMessageDigests: [...donor.sentMessageDigests],
        currentSystemDigest: donor.currentSystemDigest ?? '',
        currentToolsDigest: donor.currentToolsDigest ?? '',
        parkedAt: Date.now(),
        orchestratorMode: donor.orchestratorMode,
        mediaMode: donor.mediaMode
      };
      const deletes = new Set<string>();
      const upserts = new Map<string, PersistedParkedSession>();
      const prior = parkedSessions.get(donorKey);
      if (prior) {
        parkedSessions.delete(donorKey);
        deletes.add(donorKey);
        if (prior.cwd !== donor.cwd) {
          await rm(prior.cwd, { recursive: true, force: true }).catch(() => {});
        }
      }
      while (parkedSessions.size >= maxParkedSessions) {
        let oldestKey: string | undefined;
        let oldestAt = Number.POSITIVE_INFINITY;
        for (const [parkedKey, parked] of parkedSessions) {
          if (parked.parkedAt < oldestAt) {
            oldestAt = parked.parkedAt;
            oldestKey = parkedKey;
          }
        }
        if (oldestKey === undefined) break;
        const evicted = parkedSessions.get(oldestKey);
        parkedSessions.delete(oldestKey);
        deletes.add(oldestKey);
        if (evicted) {
          await rm(evicted.cwd, { recursive: true, force: true }).catch(() => {});
        }
      }
      parkedSessions.set(donorKey, parkedRecord);
      upserts.set(donorKey, toPersistedParked(donorKey, parkedRecord));
      syncParkedDisk({ upserts, deletes });
    } else {
      await rm(donor.cwd, { recursive: true, force: true }).catch(() => {});
    }
    await donor.bridge.close().catch(() => {});
    return {
      client: donor.client,
      agentVersion: donor.agentVersion,
      supportsSystemPromptAppend: donor.supportsSystemPromptAppend,
      supportsImages: donor.supportsImages,
      supportsSessionResume: donor.supportsSessionResume
    };
  };

  const makeActiveTurn = (): ActiveTurn => {
    let resolveSettle!: () => void;
    const settledPromise = new Promise<void>((resolve) => {
      resolveSettle = resolve;
    });
    return {
      promptPromise: Promise.resolve(),
      promptSettled: false,
      awaitingCallIds: new Set(),
      emittedCallIds: new Set(),
      reportedUsage: zeroRawUsage(),
      latestUsage: zeroRawUsage(),
      hasUsage: false,
      deniedBuiltIn: false,
      suspendTimer: null,
      segment: null,
      bufferedReasoning: '',
      bufferedContent: '',
      bufferedToolCalls: [],
      cancelled: false,
      aborting: false,
      abortController: new AbortController(),
      settledPromise,
      resolveSettle,
      consecutiveRateLimitRetries: 0,
      precheck429Pending: false,
      rateLimitPollTimer: null,
      rateLimitPolling: false,
      inFlightAcpToolIds: new Set<string>(),
      sawAcpToolCallUpdates: false,
      onAcpToolsCommitted: null,
      steeredForToolRefresh: false,
      steeredUnexpectedOutput: false,
      deferredTracker: createAcpDeferredCallTracker({ selfPollLimit, selfPollIdleTimeoutMs }),
      deferredTimers: new Map(),
      lastClientActivityAt: Date.now(),
      lateResultWaiter: null
    };
  };

  const stopRateLimitMonitor = (turn: ActiveTurn): void => {
    if (turn.rateLimitPollTimer) {
      clearInterval(turn.rateLimitPollTimer);
      turn.rateLimitPollTimer = null;
    }
  };

  const abortActiveTurn = async (
    entry: PoolEntry,
    reason: string,
    abortOpts?: { error?: Error }
  ): Promise<void> => {
    const turn = entry.activeTurn;
    if (!turn) return;
    turn.aborting = true;
    stopRateLimitMonitor(turn);
    for (const timer of turn.deferredTimers.values()) clearTimeout(timer);
    turn.deferredTimers.clear();
    turn.lateResultWaiter = null;
    turn.deferredTracker.clear();
    if (turn.suspendTimer) {
      clearTimeout(turn.suspendTimer);
      turn.suspendTimer = null;
    }
    for (const id of turn.emittedCallIds) {
      pendingToolCallToSession.delete(id);
    }
    try {
      entry.bridge.rejectAllPendingToolCalls(reason);
    } catch {
      // Bridge already closed.
    }
    try {
      entry.client.notify(
        'session/cancel',
        entry.acpSessionId ? { sessionId: entry.acpSessionId } : {}
      );
    } catch {
      // Process died while aborting; nothing left to cancel.
    }
    if (abortOpts?.error) {
      turn.fastFailError = abortOpts.error;
      turn.promptError = abortOpts.error;
      turn.cancelled = false;
      if (!turn.abortController.signal.aborted) {
        turn.abortController.abort(abortOpts.error);
      }
    } else {
      turn.cancelled = true;
      // Give the agent a brief chance to honor session/cancel and settle the
      // prompt cleanly (e.g. flushing a rejected MCP tool result through the
      // stdio relay) before aborting the client request locally.
      if (!turn.promptSettled) {
        await Promise.race([
          turn.settledPromise.then(() => 'settled' as const),
          delay(100).then(() => 'timeout' as const)
        ]);
      }
      if (!turn.promptSettled && !turn.abortController.signal.aborted) {
        turn.abortController.abort(new Error(reason));
      }
    }
    let settledInTime = turn.promptSettled;
    if (!turn.promptSettled) {
      const outcome = await Promise.race([
        turn.settledPromise.then(() => 'settled' as const),
        delay(2000).then(() => 'timeout' as const)
      ]);
      settledInTime = outcome === 'settled';
    }
    if (!turn.promptSettled) {
      turn.promptSettled = true;
      if (!turn.fastFailError) turn.cancelled = true;
      turn.resolveSettle();
    }
    if (turn.segment) {
      turn.segment.finalize({ promptSettled: true });
    }
    for (const id of turn.emittedCallIds) {
      pendingToolCallToSession.delete(id);
    }
    if (!settledInTime || turn.promptError) {
      entry.acpSessionId = undefined;
      entry.client.setExtraToolCallAllowed(null);
    }
    if (entry.activeTurn === turn) entry.activeTurn = null;
  };

  const startRateLimitMonitor = (entry: PoolEntry, turn: ActiveTurn): void => {
    if (!entry.logFilePath) return;
    try {
      entry.logReadOffset = statSync(entry.logFilePath).size;
    } catch {
      entry.logReadOffset = 0;
    }
    entry.logPartialLine = '';
    const intervalMs = Math.max(20, rateLimitPollIntervalMs);
    turn.rateLimitPollTimer = setInterval(() => {
      if (turn.rateLimitPolling) return;
      if (
        entry.activeTurn !== turn ||
        turn.promptSettled ||
        turn.aborting ||
        !turn.segment
      ) {
        return;
      }
      turn.rateLimitPolling = true;
      void (async () => {
        try {
          let st: ReturnType<typeof statSync>;
          try {
            st = statSync(entry.logFilePath);
          } catch {
            return;
          }
          if (st.size < entry.logReadOffset) {
            entry.logReadOffset = 0;
            entry.logPartialLine = '';
          }
          if (st.size <= entry.logReadOffset) return;
          let handle: Awaited<ReturnType<typeof openFile>>;
          try {
            handle = await openFile(entry.logFilePath, 'r');
          } catch {
            return;
          }
          try {
            const length = Math.min(256 * 1024, st.size - entry.logReadOffset);
            if (length <= 0) return;
            const buf = Buffer.alloc(length);
            const { bytesRead } = await handle.read(buf, 0, length, entry.logReadOffset);
            if (bytesRead <= 0) return;
            if (entry.activeTurn !== turn || turn.promptSettled || turn.aborting) return;
            entry.logReadOffset += bytesRead;
            const combined =
              entry.logPartialLine + buf.subarray(0, bytesRead).toString('utf8');
            const lines = combined.split(/\r?\n/);
            entry.logPartialLine = lines.pop() ?? '';
            let stopProcessing = false;
            for (const line of lines) {
              if (stopProcessing) break;
              if (entry.activeTurn !== turn || turn.promptSettled || turn.aborting) break;
              const sig = classifyAcpLogLine(line);
              if (!sig) continue;
              if (sig.kind === 'content_safety_400') {
                stopRateLimitMonitor(turn);
                const err = new Error(
                  `Upstream request blocked by content safety filters: ${sig.detail.slice(0, 240)}`
                ) as Error & { code?: string; status?: number };
                err.code = 'E_ACP_CONTENT_FILTER';
                err.status = 400;
                stopProcessing = true;
                void abortActiveTurn(entry, err.message, { error: err });
                break;
              }
              if (sig.kind === 'no_capacity_503') {
                if (!hasTurnVisibleOutput(turn)) {
                  stopRateLimitMonitor(turn);
                  const err = new Error(
                    `Upstream model capacity exhausted (HTTP 503): ${sig.detail.slice(0, 240)}`
                  ) as Error & { code?: string; status?: number };
                  err.code = 'E_ACP_OVERLOADED';
                  err.status = 503;
                  stopProcessing = true;
                  void abortActiveTurn(entry, err.message, { error: err });
                  break;
                }
                continue;
              }
              if (sig.kind === 'precheck_429') {
                turn.precheck429Pending = true;
                continue;
              }
              if (sig.kind === 'precheck_fallback') {
                if (turn.precheck429Pending) {
                  turn.precheck429Pending = false;
                  stopRateLimitMonitor(turn);
                  const err = new Error(
                    'Upstream safety pre-check rate-limited (HTTP 429 RESOURCE_EXHAUSTED)'
                  ) as Error & { code?: string; status?: number };
                  err.code = 'E_ACP_RATE_LIMITED';
                  err.status = 429;
                  stopProcessing = true;
                  void abortActiveTurn(entry, err.message, { error: err });
                  break;
                }
                continue;
              }
              if (sig.kind === 'rate_limit_retry') {
                turn.consecutiveRateLimitRetries += 1;
                if (
                  maxConsecutiveRateLimitRetries > 0 &&
                  turn.consecutiveRateLimitRetries >= maxConsecutiveRateLimitRetries
                ) {
                  stopRateLimitMonitor(turn);
                  const err = new Error(
                    `Upstream rate-limited (HTTP 429 RESOURCE_EXHAUSTED) after ${turn.consecutiveRateLimitRetries} consecutive retry attempts`
                  ) as Error & { code?: string; status?: number };
                  err.code = 'E_ACP_RATE_LIMITED';
                  err.status = 429;
                  stopProcessing = true;
                  void abortActiveTurn(entry, err.message, { error: err });
                  break;
                }
              }
            }
          } finally {
            await handle.close().catch(() => {});
          }
        } catch {
          // Monitor failures must never break the active turn.
        } finally {
          turn.rateLimitPolling = false;
        }
      })();
    }, intervalMs);
    turn.rateLimitPollTimer.unref?.();
  };

  const disposeEntry = async (
    key: string,
    entry: PoolEntry,
    disposeOpts?: {
      skipTailWait?: boolean;
      parkForResume?: boolean;
      parkActiveTurn?: boolean;
      customParkedRecord?: ParkedSession;
    }
  ): Promise<void> => {
    if (entry.disposePromise) {
      await entry.disposePromise;
      return;
    }
    const customParked = disposeOpts?.customParkedRecord;
    const shouldPark =
      customParked !== undefined ||
      (disposeOpts?.parkForResume === true &&
        resumeTtlMs > 0 &&
        maxParkedSessions > 0 &&
        !entry.ephemeral &&
        Boolean(entry.acpSessionId) &&
        entry.supportsSessionResume &&
        entry.sentMessageDigests.length > 0 &&
        (disposeOpts?.parkActiveTurn === true || !entry.activeTurn));
    const hadActiveTurn = Boolean(entry.activeTurn);
    entry.disposePromise = (async (): Promise<void> => {
      entry.turnHandler = null;
      if (sessions.get(key) === entry) sessions.delete(key);
      await abortActiveTurn(entry, 'ACP session disposed');
      if (!disposeOpts?.skipTailWait) {
        // Wait for an in-flight turn to unwind before tearing the entry down.
        try {
          await entry.tail;
        } catch {
          // Tail never rejects by construction; belt and braces.
        }
      }
      try {
        entry.bridge.rejectAllPendingToolCalls('ACP session disposed');
      } catch {
        // Best effort.
      }
      const closingSid = entry.acpSessionId;
      const holderPid = entry.client.pid;
      const closePromise = entry.client
        .close()
        .catch(() => {})
        .then(() => entry.client.exited.catch(() => {}));
      if (closingSid) {
        stoppingSessionPromises.set(closingSid, closePromise);
        void closePromise.finally(() => {
          if (stoppingSessionPromises.get(closingSid) === closePromise) {
            stoppingSessionPromises.delete(closingSid);
          }
        });
      }
      await closePromise;
      await entry.bridge.close().catch(() => {});
      if (shouldPark && (customParked || entry.acpSessionId)) {
        const upserts = new Map<string, PersistedParkedSession>();
        const deletes = new Set<string>();
        const prior = parkedSessions.get(key);
        if (prior) {
          parkedSessions.delete(key);
          deletes.add(key);
          if (prior.cwd !== entry.cwd) {
            await rm(prior.cwd, { recursive: true, force: true }).catch(() => {});
          }
        }
        while (parkedSessions.size >= maxParkedSessions) {
          let oldestKey: string | undefined;
          let oldestAt = Number.POSITIVE_INFINITY;
          for (const [parkedKey, parked] of parkedSessions) {
            if (parked.parkedAt < oldestAt) {
              oldestAt = parked.parkedAt;
              oldestKey = parkedKey;
            }
          }
          if (oldestKey === undefined) break;
          const evicted = parkedSessions.get(oldestKey);
          parkedSessions.delete(oldestKey);
          deletes.add(oldestKey);
          if (evicted) {
            await rm(evicted.cwd, { recursive: true, force: true }).catch(() => {});
          }
        }
        const parkedRecord: ParkedSession = customParked
          ? { ...customParked, sentMessageDigests: [...customParked.sentMessageDigests] }
          : {
              acpSessionId: entry.acpSessionId!,
              cwd: entry.cwd,
              baseKey: entry.baseKey,
              origin: entry.origin,
              sentMessageDigests: [...entry.sentMessageDigests],
              currentSystemDigest: entry.currentSystemDigest ?? '',
              currentToolsDigest: entry.currentToolsDigest ?? '',
              parkedAt: Date.now(),
              ...(typeof holderPid === 'number' &&
              Number.isSafeInteger(holderPid) &&
              holderPid > 0
                ? { holderPid }
                : {}),
              orchestratorMode: entry.orchestratorMode,
              mediaMode: entry.mediaMode
            };
        parkedSessions.set(key, parkedRecord);
        upserts.set(key, toPersistedParked(key, parkedRecord, hadActiveTurn));
        syncParkedDisk({ upserts, deletes });
        // Keep the workspace directory on disk so `agy` can reuse its prompt cache on resume.
        await rm(entry.logFilePath, { force: true }).catch(() => {});
      } else {
        syncParkedDisk({ deletes: new Set([key]) });
        await rm(entry.cwd, { recursive: true, force: true }).catch(() => {});
        await rm(entry.logFilePath, { force: true }).catch(() => {});
      }
    })();
    await entry.disposePromise;
  };

  const disposeSession = async (sessionId: string): Promise<void> => {
    const familyKeys: string[] = [];
    for (const k of sessions.keys()) {
      if (isInAcpSlotFamily(k, sessionId)) familyKeys.push(k);
    }
    for (const k of familyKeys) {
      const entry = sessions.get(k);
      if (entry) await disposeEntry(k, entry);
    }
    const deletedParkedKeys = new Set<string>();
    for (const k of [...parkedSessions.keys()]) {
      if (!isInAcpSlotFamily(k, sessionId)) continue;
      const parked = parkedSessions.get(k);
      parkedSessions.delete(k);
      deletedParkedKeys.add(k);
      if (parked) {
        await rm(parked.cwd, { recursive: true, force: true }).catch(() => {});
      }
    }
    if (deletedParkedKeys.size > 0) {
      syncParkedDisk({ deletes: deletedParkedKeys });
    }
  };

  const sweepIdle = (): void => {
    const now = Date.now();
    void sparePool.evictIdle(idleTtlMs).catch(() => {});
    for (const [key, entry] of [...sessions]) {
      if (entry.client.isClosed) {
        void disposeEntry(key, entry).catch(() => {});
        continue;
      }
      if (entry.busy || entry.activeTurn !== null) continue;
      const ttl = entry.origin === 'sharing' ? sharingIdleTtlMs : idleTtlMs;
      if (now - entry.lastUsed > ttl) {
        void disposeEntry(key, entry, { parkForResume: true }).catch(() => {});
      }
    }
    const expiredParkedKeys = new Set<string>();
    for (const [key, parked] of [...parkedSessions]) {
      if (now - parked.parkedAt > resumeTtlMs) {
        parkedSessions.delete(key);
        expiredParkedKeys.add(key);
        void rm(parked.cwd, { recursive: true, force: true }).catch(() => {});
      }
    }
    if (expiredParkedKeys.size > 0) {
      syncParkedDisk({ deletes: expiredParkedKeys });
    }
  };
  const sweepIntervalMs = Math.max(
    25,
    Math.min(1000, Math.floor(Math.min(idleTtlMs, sharingIdleTtlMs) / 2))
  );
  const sweepTimer = setInterval(sweepIdle, sweepIntervalMs);
  sweepTimer.unref();

  /** Serializes admission decisions so concurrent cold starts reserve slots. */
  let capacityTail: Promise<void> = Promise.resolve();
  const capacityTurn = (): Promise<() => void> => {
    const prev = capacityTail;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    capacityTail = prev.then(() => gate);
    return prev.then(() => release);
  };

  /** Total pooled sessions plus admitted-but-not-yet-pooled creations. */
  const activeOrCreating = (): number => {
    let n = sessions.size;
    for (const key of admittedCreating.keys()) {
      if (!sessions.has(key)) n += 1;
    }
    return n;
  };

  /** Sessions + admitted-creating entries that belong to one origin. */
  const activeOrCreatingByOrigin = (origin: 'local' | 'sharing'): number => {
    let n = 0;
    for (const entry of sessions.values()) {
      if (entry.origin === origin) n += 1;
    }
    for (const [key, admittedOrigin] of admittedCreating) {
      if (admittedOrigin === origin && !sessions.has(key)) n += 1;
    }
    return n;
  };

  const evictOneIdle = async (origin?: 'local' | 'sharing'): Promise<boolean> => {
    const now = Date.now();
    let idleKey: string | undefined;
    let idleUsedAt = Number.POSITIVE_INFINITY;
    let detachedKey: string | undefined;
    let detachedUsedAt = Number.POSITIVE_INFINITY;
    for (const [key, entry] of sessions) {
      if (entry.busy) continue;
      if (origin && entry.origin !== origin) continue;
      if (entry.activeTurn === null) {
        if (entry.lastUsed < idleUsedAt) {
          idleUsedAt = entry.lastUsed;
          idleKey = key;
        }
      } else if (now - entry.lastUsed >= detachedEvictMs) {
        if (entry.lastUsed < detachedUsedAt) {
          detachedUsedAt = entry.lastUsed;
          detachedKey = key;
        }
      }
    }
    const lruKey = idleKey ?? detachedKey;
    if (lruKey === undefined) return false;
    const evictedEntry = sessions.get(lruKey);
    if (!evictedEntry) return false;
    await disposeEntry(lruKey, evictedEntry, {
      parkForResume: evictedEntry.activeTurn === null
    });
    return true;
  };

  const prepareSpawnContext = async (): Promise<{
    effectiveHomeDir: string;
    isolatedEnv: Record<string, string>;
    agyDataDir: string | null;
    geminiDir?: string;
    gatewayFreeGeminiDir: string | null;
    binaryPath: string;
    launchKey: string;
  }> => {
    const effectiveHomeDir = opts.homeDir ?? homedir();
    const isolatedEnv = buildIsolatedAcpEnv();
    const agyDataDir = resolveAgyDataDir(isolatedEnv);
    const geminiDir = agyDataDir ? dirname(agyDataDir) : undefined;
    let gatewayFreeGeminiDir: string | null = null;
    if (isAppGatewayEnabled(effectiveHomeDir)) {
      gatewayFreeGeminiDir = prepareGatewayFreeGeminiDir(
        join(effectiveHomeDir, '.gemini'),
        dataRoot
      );
    }
    const binaryPath = await resolveBinary();
    const launchKey = computeEntryLaunchKey(binaryPath, gatewayFreeGeminiDir ?? undefined);
    return {
      effectiveHomeDir,
      isolatedEnv,
      agyDataDir,
      ...(geminiDir ? { geminiDir } : {}),
      gatewayFreeGeminiDir,
      binaryPath,
      launchKey
    };
  };

  const createSession = async (
    key: string,
    origin: 'local' | 'sharing',
    ephemeral: boolean,
    reuseCwd?: string,
    resumeFrom?: ParkedSession,
    createOpts?: {
      orchestratorMode?: boolean;
      mediaMode?: boolean;
      skipReuse?: boolean;
      spawnCtx?: Awaited<ReturnType<typeof prepareSpawnContext>>;
      reservedDonor?: { key: string; entry: PoolEntry } | null;
    }
  ): Promise<PoolEntry> => {
    const cwd = reuseCwd ?? scratchDirFor(key);
    await mkdir(cwd, { recursive: true, mode: 0o700 });
    await chmod(cwd, 0o700).catch(() => {});
    const acpLogsDir = join(dataRoot, 'acp-logs');
    await mkdir(acpLogsDir, { recursive: true, mode: 0o700 });
    const logFilePath = join(
      acpLogsDir,
      `${sha256Hex(key).slice(0, 24)}-${randomUUID().slice(0, 8)}.log`
    );
    const effectiveHomeDir = createOpts?.spawnCtx?.effectiveHomeDir ?? opts.homeDir ?? homedir();
    const isolatedEnv = createOpts?.spawnCtx?.isolatedEnv ?? buildIsolatedAcpEnv();
    const agyDataDir = createOpts?.spawnCtx
      ? createOpts.spawnCtx.agyDataDir
      : resolveAgyDataDir(isolatedEnv);
    const geminiDir = createOpts?.spawnCtx
      ? createOpts.spawnCtx.geminiDir
      : agyDataDir
        ? dirname(agyDataDir)
        : undefined;
    let gatewayFreeGeminiDir: string | null = createOpts?.spawnCtx
      ? createOpts.spawnCtx.gatewayFreeGeminiDir
      : null;
    if (!createOpts?.spawnCtx && isAppGatewayEnabled(effectiveHomeDir)) {
      gatewayFreeGeminiDir = prepareGatewayFreeGeminiDir(
        join(effectiveHomeDir, '.gemini'),
        dataRoot
      );
    }
    const orchestratorMode = createOpts?.orchestratorMode === true;
    const mediaMode = createOpts?.mediaMode === true;
    const workspaceResult = await writeAcpWorkspaceFiles(cwd, {
      serverName: ACP_MCP_SERVER_NAME,
      geminiDir: gatewayFreeGeminiDir ?? geminiDir,
      orchestrator: orchestratorMode,
      mediaAttachments: mediaMode
    });
    const mcpRelayPath =
      mcpTransport === 'stdio' ? await writeAcpMcpStdioRelayScript(cwd) : undefined;
    const binaryPath =
      createOpts?.spawnCtx?.binaryPath ?? (await resolveBinary());
    const launchKey =
      createOpts?.spawnCtx?.launchKey ??
      computeEntryLaunchKey(binaryPath, gatewayFreeGeminiDir ?? undefined);
    const bridge = await startAcpMcpBridge();

    const entry: PoolEntry = {
      client: undefined as unknown as AcpStdioClient,
      bridge,
      cwd,
      lastUsed: Date.now(),
      busy: false,
      sentMessageDigests: [],
      sentMessageSummaries: [],
      baseKey: baseKeyOfAcpSlot(key),
      queuedTurns: 0,
      turnSeq: 0,
      lastFoldReusedAtTurn: null,
      lastContextTokens: 0,
      usageCursor: null,
      origin,
      ephemeral,
      initialized: false,
      supportsSystemPromptAppend: false,
      supportsImages: false,
      supportsSessionResume: false,
      slashCommands: new Set<string>(DEFAULT_ACP_SLASH_COMMANDS),
      pendingResume: resumeFrom,
      launchKey,
      ...(gatewayFreeGeminiDir ? { geminiDir: gatewayFreeGeminiDir } : {}),
      orchestratorMode,
      mediaMode,
      rebasedResume:
        resumeFrom?.rebase === true
          ? {
              commonCount: resumeFrom.sentMessageDigests.length,
              beyond: resumeFrom.rebaseBeyond === true
            }
          : null,
      logFilePath,
      logReadOffset: 0,
      logPartialLine: '',
      mcpTransport,
      ...(mcpRelayPath ? { mcpRelayPath } : {}),
      sessionMcpLogOffset: 0,
      agyDataDir,
      activeTurn: null,
      turnHandler: null,
      tail: Promise.resolve(),
      disposePromise: null
    };
    const trackedIds = new Set<string>(knownSessionIds);
    for (const existing of sessions.values()) {
      if (existing.acpSessionId) trackedIds.add(existing.acpSessionId);
    }
    for (const parked of parkedSessions.values()) {
      if (parked.acpSessionId) trackedIds.add(parked.acpSessionId);
    }
    const recordedIds = await readMadeAcpSessionIds(dataRoot).catch(() => new Set<string>());
    for (const id of recordedIds) trackedIds.add(id);
    if (agyDataDir && trackedIds.size > 0) {
      await quietAcpSummariesFile(agyDataDir, { onlySessionIds: trackedIds }).catch(() => {});
    }

    let adopted:
      | {
          kind: 'donor';
          client: AcpStdioClient;
          agentVersion?: string;
          supportsSystemPromptAppend: boolean;
          supportsImages: boolean;
          supportsSessionResume: boolean;
        }
      | { kind: 'spare'; client: AcpStdioClient; initResult: any; cwd: string }
      | null = null;
    const skipReuse = createOpts?.skipReuse === true;
    if (
      !skipReuse &&
      !resumeFrom &&
      enableIdleProcessReuse &&
      createOpts?.reservedDonor
    ) {
      const donorResult = await completeIdleDonorAdoption(
        createOpts.reservedDonor.key,
        createOpts.reservedDonor.entry
      );
      if (donorResult) {
        adopted = { kind: 'donor', ...donorResult };
      }
    }
    if (!adopted && !skipReuse) {
      let spare = await sparePool.take(launchKey).catch(() => null);
      if (spare && resumeFrom?.holderPid && spare.client.pid === resumeFrom.holderPid) {
        const spareLog = spareLogByDir.get(spare.cwd);
        spareLogByDir.delete(spare.cwd);
        await spare.client.close().catch(() => {});
        await rm(spare.cwd, { recursive: true, force: true }).catch(() => {});
        if (spareLog) await rm(spareLog, { force: true }).catch(() => {});
        spare = null;
      }
      if (spare) {
        adopted = {
          kind: 'spare',
          client: spare.client,
          initResult: spare.initResult,
          cwd: spare.cwd
        };
      }
    }
    if (adopted) {
      if (adopted.kind === 'spare') {
        applyInitializeResult(entry, adopted.initResult);
      } else {
        entry.initialized = true;
        entry.agentVersion = adopted.agentVersion;
        entry.supportsSystemPromptAppend = adopted.supportsSystemPromptAppend;
        entry.supportsImages = adopted.supportsImages;
        entry.supportsSessionResume = adopted.supportsSessionResume;
      }
      bindClientToEntry(adopted.client, entry);
      if (adopted.kind === 'spare') {
        spareLogByDir.delete(adopted.cwd);
        await rm(adopted.cwd, { recursive: true, force: true }).catch(() => {});
      }
    } else {
      const client = new AcpStdioClient(binaryPath, cwd, {
        env: { ...isolatedEnv, ...(workspaceResult.hooksEnv ?? {}) },
        spawnFn: spawnFn as typeof nodeSpawn,
        killTreeFn,
        argsOverride,
        logFilePath,
        ...(gatewayFreeGeminiDir ? { geminiDir: gatewayFreeGeminiDir } : {})
      });
      bindClientToEntry(client, entry);
    }
    sessions.set(key, entry);
    return entry;
  };

  const getOrCreateSession = async (
    key: string,
    origin: 'local' | 'sharing',
    ephemeral: boolean,
    resumeProbe?: {
      digests: string[];
      systemDigest: string;
      toolsDigest: string;
      allowLiveToolsChange?: boolean;
      skipParkedResume?: boolean;
      orchestratorMode?: boolean;
      mediaMode?: boolean;
      skipReuse?: boolean;
    },
    inFlightMeta?: {
      baseKey: string;
      origin: 'local' | 'sharing';
      digests: string[];
      summaries?: readonly AcpHistoryMessageSummary[];
      systemDigest: string;
      toolsDigest: string;
      model: string;
      effort?: string;
    }
  ): Promise<PoolEntry> => {
    const existing = sessions.get(key);
    if (existing) {
      if (existing.client.isClosed) {
        await disposeEntry(key, existing);
      } else {
        existing.lastUsed = Date.now();
        return existing;
      }
    }
    const inflight = creating.get(key);
    if (inflight) return inflight;

    let resumeFrom: ParkedSession | undefined;
    let reuseCwd: string | undefined;
    let resumeParkedKey: string | undefined;
    const parkedList: AcpParkedResumeSnapshot[] = [];
    let matchedKey: string | null = null;
    if (resumeProbe && !resumeProbe.skipParkedResume) {
      const nowMs = Date.now();
      const targetBaseKey = baseKeyOfAcpSlot(key);
      let bestRebase: { key: string; parkedAt: number } | null = null;
      for (const [parkedKey, parked] of parkedSessions) {
        if (
          Boolean(parked.orchestratorMode) !== Boolean(resumeProbe.orchestratorMode) ||
          Boolean(parked.mediaMode) !== Boolean(resumeProbe.mediaMode)
        ) {
          continue;
        }
        if (parked.rebase === true) {
          if (
            parked.baseKey === targetBaseKey &&
            parked.origin === origin &&
            nowMs - parked.parkedAt <= resumeTtlMs &&
            parked.currentSystemDigest === resumeProbe.systemDigest &&
            (resumeProbe.allowLiveToolsChange === true ||
              parked.currentToolsDigest === resumeProbe.toolsDigest) &&
            matchesParkedRebaseRequest({ ...parked, key: parkedKey }, resumeProbe.digests)
          ) {
            if (!bestRebase || parked.parkedAt > bestRebase.parkedAt) {
              bestRebase = { key: parkedKey, parkedAt: parked.parkedAt };
            }
          }
          continue;
        }
        parkedList.push({
          key: parkedKey,
          baseKey: parked.baseKey,
          origin: parked.origin,
          sentMessageDigests: parked.sentMessageDigests,
          currentSystemDigest: parked.currentSystemDigest,
          currentToolsDigest: parked.currentToolsDigest,
          parkedAt: parked.parkedAt
        });
      }
      if (bestRebase) {
        matchedKey = bestRebase.key;
      } else {
        matchedKey = selectParkedResumeCandidate(
          parkedList,
          {
            baseKey: targetBaseKey,
            origin,
            digests: resumeProbe.digests,
            systemDigest: resumeProbe.systemDigest,
            toolsDigest: resumeProbe.toolsDigest,
            allowLiveToolsChange: resumeProbe.allowLiveToolsChange
          },
          nowMs,
          resumeTtlMs
        );
      }
    }
    if (matchedKey) {
      const matched = parkedSessions.get(matchedKey);
      if (matched) {
        parkedSessions.delete(matchedKey);
        syncParkedDisk({ deletes: new Set([matchedKey]) });
        let valid = false;
        try {
          valid = statSync(matched.cwd).isDirectory();
        } catch {
          valid = false;
        }
        if (valid) {
          resumeFrom = matched;
          reuseCwd = matched.cwd;
          resumeParkedKey = matchedKey;
        } else {
          await rm(matched.cwd, { recursive: true, force: true }).catch(() => {});
        }
      }
    } else {
      const stale = parkedSessions.get(key);
      if (stale) {
        parkedSessions.delete(key);
        syncParkedDisk({ deletes: new Set([key]) });
        await rm(stale.cwd, { recursive: true, force: true }).catch(() => {});
      }
    }

    const turn = capacityTurn();
    let resolvePending!: (entry: PoolEntry) => void;
    let rejectPending!: (reason?: unknown) => void;
    const pending = new Promise<PoolEntry>((resolve, reject) => {
      resolvePending = resolve;
      rejectPending = reject;
    });
    // Reserve before awaiting the capacity turn so later cold starts count it.
    creating.set(key, pending);
    if (inFlightMeta) {
      creatingMeta.set(key, { ...inFlightMeta, startedAt: Date.now() });
    }
    const clearCreating = (): void => {
      if (creating.get(key) === pending) {
        creating.delete(key);
        creatingMeta.delete(key);
      }
    };
    void (async () => {
      const release = await turn;
      let spawnCtx: Awaited<ReturnType<typeof prepareSpawnContext>> | undefined;
      let reservedDonor: { key: string; entry: PoolEntry } | null = null;
      const restoreReservedDonor = (): void => {
        if (!reservedDonor) return;
        const donor = reservedDonor.entry;
        if (
          !sessions.has(reservedDonor.key) &&
          !donor.disposePromise &&
          !donor.client.isClosed
        ) {
          sessions.set(reservedDonor.key, donor);
        }
        reservedDonor = null;
      };
      try {
        spawnCtx = await prepareSpawnContext();
        const skipReuse = resumeProbe?.skipReuse === true;
        const preAtCapacity =
          origin === 'sharing'
            ? activeOrCreatingByOrigin('sharing') >= sharingLimit ||
              activeOrCreating() >= maxProcesses
            : activeOrCreating() >= maxProcesses;
        if (!skipReuse && !resumeFrom && enableIdleProcessReuse) {
          reservedDonor = reserveIdleDonor(origin, spawnCtx.launchKey, preAtCapacity);
        }
        if (origin === 'sharing') {
          while (
            activeOrCreatingByOrigin('sharing') >= sharingLimit ||
            activeOrCreating() >= maxProcesses
          ) {
            // Sharing may only reclaim idle sharing slots; it must NEVER
            // evict a local desktop session or exceed maxSharingProcesses.
            if (
              activeOrCreating() >= maxProcesses &&
              admittedCreating.size === 0 &&
              sparePool.size() > 0 &&
              (await sparePool.evictOldest())
            ) {
              continue;
            }
            const evicted = await evictOneIdle('sharing');
            if (!evicted) throw poolExhausted();
          }
        } else {
          while (activeOrCreating() >= maxProcesses) {
            // Local requests prefer evicting idle sharing entries first, then
            // fall back to LRU idle local entries.
            if (admittedCreating.size === 0 && sparePool.size() > 0 && (await sparePool.evictOldest())) continue;
            if (await evictOneIdle('sharing')) continue;
            if (!(await evictOneIdle('local'))) throw poolExhausted();
          }
        }
        admittedCreating.set(key, origin);
      } catch (err) {
        restoreReservedDonor();
        if (resumeFrom) {
          // Admission failed before the parked session was consumed: put it
          // back so the parked session and its workspace directory survive a
          // transient capacity shortage instead of being lost or leaked.
          const restoreKey = resumeParkedKey ?? key;
          parkedSessions.set(restoreKey, resumeFrom);
          syncParkedDisk({
            upserts: new Map([[restoreKey, toPersistedParked(restoreKey, resumeFrom)]])
          });
          resumeFrom = undefined;
          reuseCwd = undefined;
        }
        clearCreating();
        release();
        rejectPending(err);
        return;
      }
      release();
      try {
        const entry = await createSession(key, origin, ephemeral, reuseCwd, resumeFrom, {
          orchestratorMode: resumeProbe?.orchestratorMode === true,
          mediaMode: resumeProbe?.mediaMode === true,
          skipReuse: resumeProbe?.skipReuse === true,
          spawnCtx,
          reservedDonor
        });
        reservedDonor = null;
        resolvePending(entry);
      } catch (err) {
        restoreReservedDonor();
        if (resumeFrom) {
          void rm(resumeFrom.cwd, { recursive: true, force: true }).catch(() => {});
        }
        clearCreating();
        rejectPending(err);
      } finally {
        admittedCreating.delete(key);
      }
    })();
    try {
      return await pending;
    } finally {
      clearCreating();
    }
  };

  /** Open a fresh ACP session on the entry's process (best-effort close first). */
  const openAcpSession = async (
    key: string,
    entry: PoolEntry,
    opts2: {
      model?: string;
      effort?: string;
      tools?: OpenAIToolDef[];
      systemText: string;
      signal: AbortSignal;
    }
  ): Promise<{
    resumed: boolean;
    rebaseFrom?: { commonCount: number; beyond: boolean } | null;
  }> => {
    const resumeFrom = entry.pendingResume;
    entry.pendingResume = undefined;
    const rebasedResumeMeta =
      resumeFrom && resumeFrom.rebase === true
        ? entry.rebasedResume ?? {
            commonCount: resumeFrom.sentMessageDigests.length,
            beyond: resumeFrom.rebaseBeyond === true
          }
        : null;
    entry.rebasedResume = null;
    if (entry.acpSessionId) {
      const previousSessionId = entry.acpSessionId;
      await entry.client
        .request('session/close', { sessionId: previousSessionId }, { timeoutMs: 3000 })
        .catch(() => {});
    }
    entry.acpSessionId = undefined;
    entry.usageCursor = null;
    entry.client.setExtraToolCallAllowed(null);
    entry.sentMessageDigests = [];
    entry.sentMessageSummaries = [];
    entry.turnSeq = 0;
    entry.lastFoldReusedAtTurn = null;
    entry.lastContextTokens = 0;
    entry.currentModel = undefined;
    entry.currentEffort = undefined;
    entry.currentSystemDigest = undefined;
    entry.currentToolsDigest = undefined;
    entry.configOptions = undefined;

    entry.bridge.setTools(opts2.tools ?? []);
    entry.bridge.setSlashCommands?.(entry.slashCommands);
    entry.client.setAllowedToolNames(entry.bridge.getRegisteredToolNames());

    if (!entry.initialized) {
      try {
        const init: any = await entry.client.request(
          'initialize',
          {
            protocolVersion: 1,
            clientInfo: { name: 'fatiao-desktop', version: '1.0.0' },
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false
            }
          },
          { signal: opts2.signal, timeoutMs: 15_000 }
        );
        applyInitializeResult(entry, init);
      } catch (err) {
        if (isRpcMethodNotFound(err)) {
          applyInitializeResult(entry, undefined);
        } else {
          throw err;
        }
      }
    }

    const mcpServers: any[] = [];
    if (entry.mcpTransport === 'stdio') {
      if (entry.mcpRelayPath) {
        mcpServers.push(
          buildAcpMcpStdioServerConfig({
            serverName: ACP_MCP_SERVER_NAME,
            relayPath: entry.mcpRelayPath,
            mcpUrl: entry.bridge.url,
            eventsUrl: entry.bridge.eventsUrl,
            bearer: entry.bridge.bearer,
            execPath: mcpRelayExecPath
          })
        );
      }
    } else if (opts2.tools && opts2.tools.length > 0) {
      mcpServers.push({
        name: ACP_MCP_SERVER_NAME,
        url: entry.bridge.url,
        headers: { Authorization: `Bearer ${entry.bridge.bearer}` }
      });
    }
    const appendedSystemMeta = (): Record<string, unknown> => {
      if (
        useSystemPromptAppend &&
        entry.supportsSystemPromptAppend &&
        opts2.systemText.length > 0
      ) {
        return {
          _meta: {
            antigravity: {
              systemPrompt: {
                append: defuseAcpSlashCommands(opts2.systemText, entry.slashCommands)
              }
            }
          }
        };
      }
      return {};
    };

    const applyConfig = async (force: boolean): Promise<void> => {
      try {
        if (opts2.model) {
          let configured = false;
          const sel = resolveModelConfigSelection(
            entry.configOptions,
            opts2.model,
            opts2.effort
          );
          if (sel) {
            try {
              const modelOption = (entry.configOptions ?? []).find(
                (option) => option.id === sel.modelConfigId || option.category === 'model'
              );
              if (force || modelOption?.currentValue !== sel.modelValue) {
                const updated: any = await entry.client.request(
                  'session/set_config_option',
                  {
                    ...(entry.acpSessionId ? { sessionId: entry.acpSessionId } : {}),
                    configId: sel.modelConfigId,
                    value: sel.modelValue
                  },
                  { signal: opts2.signal, timeoutMs: 10_000 }
                );
                const nextOptions = Array.isArray(updated?.configOptions)
                  ? updated.configOptions
                  : entry.configOptions;
                const matched = Array.isArray(nextOptions)
                  ? nextOptions.some(
                      (option: AcpConfigOption) =>
                        (option.id === sel.modelConfigId || option.category === 'model') &&
                        option.currentValue === sel.modelValue
                    )
                  : false;
                if (!matched) {
                  throw new Error(`Failed to apply model config ${sel.modelValue}`);
                }
                entry.configOptions = nextOptions as AcpConfigOption[];
              }
              const thought = resolveThoughtLevelValue(
                entry.configOptions,
                sel.desiredEffort
              );
              if (thought) {
                const thoughtOption = (entry.configOptions ?? []).find(
                  (option) =>
                    option.id === thought.thoughtConfigId || option.category === 'thought_level'
                );
                if (force || thoughtOption?.currentValue !== thought.thoughtValue) {
                  const updated: any = await entry.client.request(
                    'session/set_config_option',
                    {
                      ...(entry.acpSessionId ? { sessionId: entry.acpSessionId } : {}),
                      configId: thought.thoughtConfigId,
                      value: thought.thoughtValue
                    },
                    { signal: opts2.signal, timeoutMs: 10_000 }
                  );
                  const nextOptions = Array.isArray(updated?.configOptions)
                    ? updated.configOptions
                    : entry.configOptions;
                  const matched = Array.isArray(nextOptions)
                    ? nextOptions.some(
                        (option: AcpConfigOption) =>
                          (option.id === thought.thoughtConfigId ||
                            option.category === 'thought_level') &&
                          option.currentValue === thought.thoughtValue
                      )
                    : false;
                  if (!matched) {
                    throw new Error(`Failed to apply thought level ${thought.thoughtValue}`);
                  }
                  entry.configOptions = nextOptions as AcpConfigOption[];
                }
              }
              configured = true;
            } catch (err) {
              if (!isRpcMethodNotFound(err)) throw err;
            }
          }
          if (!configured) {
            try {
              await entry.client.request(
                'session/set_model',
                {
                  ...(entry.acpSessionId ? { sessionId: entry.acpSessionId } : {}),
                  modelId: opts2.model
                },
                { signal: opts2.signal, timeoutMs: 10_000 }
              );
            } catch (err) {
              if (!isRpcMethodNotFound(err)) throw err;
            }
          }
        }
      } catch (err) {
        await disposeEntry(key, entry, { skipTailWait: true }).catch(() => {});
        throw err;
      }
      entry.currentModel = opts2.model;
      entry.currentEffort = opts2.effort;
    };

    const recordMcpLogOffset = (): void => {
      try {
        entry.sessionMcpLogOffset = statSync(entry.logFilePath).size;
      } catch {
        entry.sessionMcpLogOffset = 0;
      }
    };

    const verifyStartupMcpPreload = async (): Promise<void> => {
      if (
        entry.mcpTransport !== 'stdio' ||
        !opts2.tools ||
        opts2.tools.length === 0 ||
        startupMcpVerifyTimeoutMs <= 0
      ) {
        return;
      }
      const targetRev = entry.bridge.getToolsRevision();
      const listed = await entry.bridge.waitForToolsListSync(
        targetRev,
        startupMcpVerifyTimeoutMs
      );
      let preloadFailed = false;
      try {
        const raw = await readFile(entry.logFilePath);
        if (raw.length > entry.sessionMcpLogOffset) {
          const chunk = raw.subarray(entry.sessionMcpLogOffset).toString('utf8');
          preloadFailed =
            chunk.includes("Failed to preload the session's MCP servers") ||
            chunk.includes('Failed to preload the ide-tools MCP server');
        }
      } catch {
        // Missing or unreadable logs carry no preload failure signal.
      }
      if (!listed || preloadFailed) {
        const err = mcpUnlistedError(
          preloadFailed
            ? 'ACP session failed to preload client MCP servers'
            : 'ACP session did not list client MCP tools during startup'
        );
        await disposeEntry(key, entry, { skipTailWait: true }).catch(() => {});
        throw err;
      }
    };

    if (resumeFrom && entry.supportsSessionResume) {
      let holderGone = true;
      if (
        (typeof resumeFrom.holderPid === 'number' &&
          Number.isSafeInteger(resumeFrom.holderPid) &&
          resumeFrom.holderPid > 0) ||
        stoppingSessionPromises.has(resumeFrom.acpSessionId)
      ) {
        holderGone = await waitForRebaseHolderGone({
          acpSessionId: resumeFrom.acpSessionId,
          holderPid: resumeFrom.holderPid,
          stoppingPromises: stoppingSessionPromises,
          waitMs: rebaseHolderWaitMs
        });
      }
      if (holderGone) {
        const resumeParams: Record<string, unknown> = {
          sessionId: resumeFrom.acpSessionId,
          cwd: entry.cwd,
          mcpServers,
          ...appendedSystemMeta()
        };
        try {
          recordMcpLogOffset();
          const resumedRes: any = await entry.client.request('session/resume', resumeParams, {
            signal: opts2.signal,
            timeoutMs: 30_000
          });
          if (!isCatalogDegraded(resumedRes)) {
            entry.acpSessionId =
              typeof resumedRes?.sessionId === 'string' && resumedRes.sessionId.trim()
                ? resumedRes.sessionId.trim()
                : resumeFrom.acpSessionId;
            entry.configOptions = Array.isArray(resumedRes?.configOptions)
              ? resumedRes.configOptions
              : undefined;
            entry.sentMessageDigests = [...resumeFrom.sentMessageDigests];
            entry.currentSystemDigest = resumeFrom.currentSystemDigest;
            entry.currentToolsDigest = resumeFrom.currentToolsDigest;
            rememberKnownSessionId(entry.acpSessionId);
            configureExtraToolAllowance(entry);
            initUsageCursorForEntry(entry, true);
            await applyConfig(true);
            await verifyStartupMcpPreload();
            triggerWarmSpare(entry.client.binaryPath, entry.launchKey, entry.geminiDir);
            return { resumed: true, rebaseFrom: rebasedResumeMeta };
          }
        } catch (err) {
          if ((err as { retryableMcpPreload?: boolean })?.retryableMcpPreload) throw err;
          // Resume failed; fall through to a fresh session/new with full replay.
        }
      }
      entry.acpSessionId = undefined;
      entry.usageCursor = null;
      entry.client.setExtraToolCallAllowed(null);
      entry.configOptions = undefined;
      entry.sentMessageDigests = [];
      entry.sentMessageSummaries = [];
      entry.turnSeq = 0;
      entry.lastFoldReusedAtTurn = null;
      entry.lastContextTokens = 0;
      entry.currentSystemDigest = undefined;
      entry.currentToolsDigest = undefined;
    }

    const newSessionParams: Record<string, unknown> = {
      cwd: entry.cwd,
      mcpServers,
      ...appendedSystemMeta()
    };
    recordMcpLogOffset();
    const res: any = await entry.client.request('session/new', newSessionParams, {
      signal: opts2.signal,
      timeoutMs: 30_000
    });
    entry.acpSessionId =
      typeof res?.sessionId === 'string' && res.sessionId.trim()
        ? res.sessionId.trim()
        : undefined;
    entry.configOptions = Array.isArray(res?.configOptions) ? res.configOptions : undefined;
    rememberKnownSessionId(entry.acpSessionId);
    configureExtraToolAllowance(entry);
    initUsageCursorForEntry(entry, false);

    if (entry.acpSessionId && entry.agyDataDir && historyGcTtlMs > 0) {
      const sessionId = entry.acpSessionId;
      const agyDataDir = entry.agyDataDir;
      void recordMadeAcpSession(historyGcStateFile, sessionId, agyDataDir)
        .catch(() => {})
        .then(() => {
          scheduleHistoryGc();
        });
    }

    if (isCatalogDegraded(res)) {
      await disposeEntry(key, entry, { skipTailWait: true }).catch(() => {});
      throw new Error('ACP session opened with degraded empty model catalog');
    }

    await applyConfig(false);
    await verifyStartupMcpPreload();
    triggerWarmSpare(entry.client.binaryPath, entry.launchKey, entry.geminiDir);
    return { resumed: false };
  };

  const makeSegment = (
    entry: PoolEntry,
    key: string,
    turn: ActiveTurn,
    handlers?: {
      onReasoning?: (text: string) => void;
      onContent?: (text: string) => void;
    }
  ): TurnSegment => {
    let resolveDone!: (seg: TurnSegment) => void;
    const done = new Promise<TurnSegment>((resolve) => {
      resolveDone = resolve;
    });
    const seg: TurnSegment = {
      reasoning: '',
      content: '',
      contentRetryStripper: createAcpRetryBannerStripper(),
      toolCalls: [],
      usageRaw: null,
      cancelled: false,
      promptSettled: false,
      suspended: false,
      deniedBuiltIn: false,
      batchTimer: null,
      batchStartedAt: 0,
      onReasoning: handlers?.onReasoning,
      onContent: handlers?.onContent,
      finished: false,
      done,
      resolveDone,
      finalize: () => {},
      scheduleBatch: () => {}
    };
    const maxWindow = Math.max(120, toolBatchWindowMs * 4);
    const scheduleBatch = (): void => {
      if (seg.finished) return;
      if (seg.batchTimer) clearTimeout(seg.batchTimer);
      const elapsed = Date.now() - seg.batchStartedAt;
      const remaining = Math.max(0, maxWindow - elapsed);
      const delayMs = Math.min(toolBatchWindowMs, remaining);
      seg.batchTimer = setTimeout(() => {
        seg.batchTimer = null;
        if (seg.finished) return;
        seg.finalize({ suspended: true });
      }, delayMs);
      seg.batchTimer.unref?.();
    };
    seg.scheduleBatch = scheduleBatch;
    seg.finalize = (finalizeOpts?: { promptSettled?: boolean; suspended?: boolean }): void => {
      if (seg.finished) return;
      seg.finished = true;
      if (seg.batchTimer) {
        clearTimeout(seg.batchTimer);
        seg.batchTimer = null;
      }
      if (turn.segment === seg) turn.segment = null;
      if (finalizeOpts?.promptSettled) {
        seg.promptSettled = true;
        if (turn.promptError) seg.error = turn.promptError;
        if (turn.cancelled) seg.cancelled = true;
      } else if (finalizeOpts?.suspended) {
        seg.suspended = true;
      }
      seg.deniedBuiltIn = turn.deniedBuiltIn;
      if (turn.hasUsage) {
        seg.usageRaw = subtractRawUsage(turn.latestUsage, turn.reportedUsage);
        turn.reportedUsage = { ...turn.latestUsage };
      } else {
        seg.usageRaw = null;
      }
      if (finalizeOpts?.suspended && !turn.promptSettled) {
        if (turn.suspendTimer) clearTimeout(turn.suspendTimer);
        turn.suspendTimer = setTimeout(() => {
          turn.suspendTimer = null;
          if (entry.activeTurn !== turn) return;
          void (async () => {
            await abortActiveTurn(entry, 'Tool result timeout');
            if (entry.ephemeral) {
              await disposeEntry(key, entry).catch(() => {});
            }
          })();
        }, toolResultTimeoutMs);
        turn.suspendTimer.unref?.();
      }
      const contentTail = seg.contentRetryStripper.flush();
      if (contentTail) seg.content += contentTail;
      seg.resolveDone(seg);
    };
    return seg;
  };

  const attachSegment = (turn: ActiveTurn, seg: TurnSegment): void => {
    turn.consecutiveRateLimitRetries = 0;
    turn.precheck429Pending = false;
    if (turn.suspendTimer) {
      clearTimeout(turn.suspendTimer);
      turn.suspendTimer = null;
    }
    turn.segment = seg;
    if (turn.bufferedReasoning) {
      const text = turn.bufferedReasoning;
      turn.bufferedReasoning = '';
      seg.reasoning += text;
      try {
        seg.onReasoning?.(text);
      } catch {
        // Consumer stream failure must not break the ACP reader loop.
      }
    }
    if (turn.bufferedContent) {
      const text = turn.bufferedContent;
      turn.bufferedContent = '';
      const stripped = seg.contentRetryStripper.push(text);
      if (stripped) seg.content += stripped;
      try {
        seg.onContent?.(text);
      } catch {
        // Consumer stream failure must not break the ACP reader loop.
      }
    }
    if (turn.bufferedToolCalls.length > 0) {
      const calls = turn.bufferedToolCalls;
      turn.bufferedToolCalls = [];
      if (seg.toolCalls.length === 0) seg.batchStartedAt = Date.now();
      for (const tc of calls) seg.toolCalls.push(tc);
      seg.scheduleBatch();
    }
  };

  const normalizeToolName = (tc: CapturedToolCall): CapturedToolCall => {
    const legacyPrefix = `${ACP_MCP_SERVER_NAME}__`;
    const eagerPrefix = `mcp_${ACP_MCP_SERVER_NAME}_`;
    if (tc.name.startsWith(legacyPrefix)) {
      return { ...tc, name: tc.name.slice(legacyPrefix.length) };
    }
    if (tc.name.startsWith(eagerPrefix)) {
      return { ...tc, name: tc.name.slice(eagerPrefix.length) };
    }
    return tc;
  };

  const handleBridgeToolCall = (
    entry: PoolEntry,
    key: string,
    turn: ActiveTurn,
    tc: CapturedToolCall
  ): void => {
    if (entry.activeTurn !== turn) return;
    if (turn.steeredForToolRefresh) {
      turn.steeredUnexpectedOutput = true;
      try {
        entry.bridge.rejectToolCall(tc.id, 'Tool catalog refresh in progress', {
          asToolError: true
        });
      } catch {
        // Bridge already closed.
      }
      return;
    }
    turn.consecutiveRateLimitRetries = 0;
    turn.precheck429Pending = false;
    const normalized = normalizeToolName(tc);
    const toolArgs: unknown =
      (tc as any).args !== undefined
        ? (tc as any).args
        : (() => {
            try {
              return JSON.parse(tc.argumentsJson);
            } catch {
              return tc.argumentsJson;
            }
          })();
    if (entry.agyDataDir && entry.acpSessionId) {
      const spilled = resolveSpilledOutputToolCall({
        agyDataDir: entry.agyDataDir,
        allowedSessionIds: new Set([entry.acpSessionId]),
        toolName: normalized.name,
        args: toolArgs,
        remoteHint: entry.origin === 'sharing'
      });
      if (spilled) {
        entry.bridge.resolveToolCall(tc.id, {
          content: [{ type: 'text', text: transformPromptTextForEntry(entry, spilled.text) }],
          ...(spilled.isError ? { isError: true } : {})
        });
        return;
      }
    }
    if (deferEnabled) {
      const repeat = turn.deferredTracker.matchRepeatCall({
        bridgeCallId: tc.id,
        toolName: normalized.name,
        args: toolArgs,
        lastClientActivityAt: turn.lastClientActivityAt
      });
      if (repeat.action === 'deliver_now') {
        entry.bridge.resolveToolCall(tc.id, repeat.result);
        return;
      }
      if (repeat.action === 'cap_exceeded') {
        entry.bridge.resolveToolCall(tc.id, {
          content: [{ type: 'text', text: repeat.message }],
          isError: true
        });
        void abortActiveTurn(entry, repeat.message);
        return;
      }
      if (repeat.action === 'wait') {
        const timer = setTimeout(() => {
          turn.deferredTimers.delete(tc.id);
          if (entry.activeTurn !== turn) return;
          const expired = turn.deferredTracker.expireWaiter(tc.id);
          if (expired) {
            entry.bridge.resolveToolCall(tc.id, {
              content: [{ type: 'text', text: expired.message }],
              isError: false
            });
          }
        }, mcpCallDeadlineMs);
        timer.unref?.();
        turn.deferredTimers.set(tc.id, timer);
        return;
      }
      turn.deferredTracker.registerCall({
        callId: normalized.id,
        bridgeCallId: tc.id,
        toolName: normalized.name,
        args: toolArgs
      });
      const deferTimer = setTimeout(() => {
        turn.deferredTimers.delete(normalized.id);
        if (entry.activeTurn !== turn || turn.promptSettled) return;
        const def = turn.deferredTracker.markDeferred(normalized.id);
        if (def) {
          entry.bridge.resolveToolCall(def.bridgeCallId, {
            content: [{ type: 'text', text: def.message }],
            isError: false
          });
        }
      }, mcpCallDeadlineMs);
      deferTimer.unref?.();
      turn.deferredTimers.set(normalized.id, deferTimer);
    }
    turn.awaitingCallIds.add(normalized.id);
    turn.emittedCallIds.add(normalized.id);
    pendingToolCallToSession.set(normalized.id, key);
    if (turn.segment) {
      const seg = turn.segment;
      if (seg.toolCalls.length === 0) seg.batchStartedAt = Date.now();
      seg.toolCalls.push(normalized);
      seg.scheduleBatch();
    } else {
      turn.bufferedToolCalls.push(normalized);
    }
  };

  const handleSessionUpdate = (
    entry: PoolEntry,
    turn: ActiveTurn,
    params: any
  ): void => {
    if (entry.activeTurn !== turn) return;
    const update = params && typeof params === 'object' ? (params.update ?? params) : params;
    const updateType =
      typeof params?.update?.sessionUpdate === 'string'
        ? params.update.sessionUpdate
        : typeof params?.sessionUpdate === 'string'
          ? params.sessionUpdate
          : typeof update?.sessionUpdate === 'string'
            ? update.sessionUpdate
            : '';
    if (updateType === 'tool_call' || updateType === 'tool_call_update') {
      const rawToolCallId =
        update?.toolCallId ??
        update?.toolCall?.toolCallId ??
        params?.toolCallId ??
        params?.toolCall?.toolCallId;
      const toolCallId =
        typeof rawToolCallId === 'string' ? rawToolCallId.trim() : '';
      if (toolCallId) {
        if (updateType === 'tool_call') {
          turn.sawAcpToolCallUpdates = true;
          turn.inFlightAcpToolIds.add(toolCallId);
        } else {
          const rawStatus = update?.status ?? params?.status ?? update?.toolCall?.status;
          turn.sawAcpToolCallUpdates = true;
          if (rawStatus === 'completed' || rawStatus === 'failed') {
            turn.inFlightAcpToolIds.delete(toolCallId);
            if (turn.inFlightAcpToolIds.size === 0 && turn.onAcpToolsCommitted) {
              const onCommitted = turn.onAcpToolsCommitted;
              turn.onAcpToolsCommitted = null;
              try {
                onCommitted();
              } catch {
                // Commit observers must never break the update loop.
              }
            }
          } else {
            turn.inFlightAcpToolIds.add(toolCallId);
          }
        }
      }
    }
    if (updateType === 'usage_update') {
      const raw = extractRawUsage(update) ?? extractRawUsage(params);
      if (raw) {
        turn.latestUsage = raw;
        turn.hasUsage = true;
      }
      return;
    }
    const text = textFromChunk(params);
    if (turn.steeredForToolRefresh) {
      if (
        text.length > 0 &&
        (updateType === 'agent_message_chunk' ||
          updateType === 'agent_message' ||
          updateType === 'agent_message_text')
      ) {
        turn.steeredUnexpectedOutput = true;
      }
      return;
    }
    if (
      updateType === 'agent_thought_chunk' ||
      updateType === 'agent_thought'
    ) {
      if (!text) return;
      turn.consecutiveRateLimitRetries = 0;
      turn.precheck429Pending = false;
      if (turn.segment) {
        const seg = turn.segment;
        seg.reasoning += text;
        try {
          seg.onReasoning?.(text);
        } catch {
          // Stream failure must not break the ACP reader loop.
        }
      } else {
        turn.bufferedReasoning += text;
      }
    } else if (
      updateType === 'agent_message_chunk' ||
      updateType === 'agent_message' ||
      updateType === 'agent_message_text'
    ) {
      if (!text) return;
      turn.consecutiveRateLimitRetries = 0;
      turn.precheck429Pending = false;
      if (turn.segment) {
        const seg = turn.segment;
        const stripped = seg.contentRetryStripper.push(text);
        if (stripped) seg.content += stripped;
        try {
          seg.onContent?.(text);
        } catch {
          // Stream failure must not break the ACP reader loop.
        }
      } else {
        turn.bufferedContent += text;
      }
    }
  };

  const cleanupDetachedTurn = (entry: PoolEntry, key: string, turn: ActiveTurn): void => {
    if (turn.suspendTimer) {
      clearTimeout(turn.suspendTimer);
      turn.suspendTimer = null;
    }
    if (entry.ephemeral && !turn.aborting) {
      void disposeEntry(key, entry, { skipTailWait: true }).catch(() => {});
    }
  };

  const settlePrompt = (
    entry: PoolEntry,
    key: string,
    turn: ActiveTurn,
    result: any
  ): void => {
    if (turn.promptSettled) return;
    stopRateLimitMonitor(turn);
    const raw = extractRawUsage(result);
    if (raw) {
      turn.latestUsage = raw;
      turn.hasUsage = true;
    }
    turn.promptResult = result;
    turn.promptSettled = true;
    const seg = turn.segment;
    const keepDeferredTurn =
      entry.activeTurn === turn &&
      turn.deferredTracker.hasPendingDeferredCalls() &&
      turn.awaitingCallIds.size > 0 &&
      !seg;
    if (keepDeferredTurn) {
      if (!turn.suspendTimer) {
        turn.suspendTimer = setTimeout(() => {
          turn.suspendTimer = null;
          if (entry.activeTurn !== turn) return;
          void (async () => {
            await abortActiveTurn(entry, 'Tool result timeout');
            if (entry.ephemeral) {
              await disposeEntry(key, entry).catch(() => {});
            }
          })();
        }, toolResultTimeoutMs);
        turn.suspendTimer.unref?.();
      }
      turn.resolveSettle();
      return;
    }
    if (turn.suspendTimer) {
      clearTimeout(turn.suspendTimer);
      turn.suspendTimer = null;
    }
    for (const timer of turn.deferredTimers.values()) clearTimeout(timer);
    turn.deferredTimers.clear();
    turn.lateResultWaiter = null;
    const readyLate = turn.deferredTracker.takeReadyLateResults();
    if (seg && readyLate.length > 0) {
      seg.readyLateToolResults = readyLate;
    }
    turn.deferredTracker.clear();
    turn.resolveSettle();
    if (entry.activeTurn === turn) {
      if (seg) seg.finalize({ promptSettled: true });
      else cleanupDetachedTurn(entry, key, turn);
      entry.activeTurn = null;
    } else if (seg) {
      seg.finalize({ promptSettled: true });
    }
    for (const id of turn.emittedCallIds) {
      pendingToolCallToSession.delete(id);
    }
    if (turn.awaitingCallIds.size > 0) {
      try {
        entry.bridge.rejectAllPendingToolCalls('ACP turn ended');
      } catch {
        // Bridge already closed.
      }
      if (entry.ephemeral && !seg && !turn.aborting) {
        void disposeEntry(key, entry, { skipTailWait: true }).catch(() => {});
      }
    }
  };

  const rejectPrompt = (
    entry: PoolEntry,
    key: string,
    turn: ActiveTurn,
    error: unknown
  ): void => {
    if (turn.promptSettled) return;
    stopRateLimitMonitor(turn);
    if (turn.fastFailError) {
      turn.promptError = turn.fastFailError;
      turn.cancelled = false;
    } else if (turn.abortController.signal.aborted) {
      turn.cancelled = true;
    } else {
      turn.promptError = error instanceof Error ? error : new Error(String(error));
    }
    turn.promptSettled = true;
    if (turn.suspendTimer) {
      clearTimeout(turn.suspendTimer);
      turn.suspendTimer = null;
    }
    for (const timer of turn.deferredTimers.values()) clearTimeout(timer);
    turn.deferredTimers.clear();
    turn.lateResultWaiter = null;
    turn.deferredTracker.clear();
    turn.resolveSettle();
    const seg = turn.segment;
    if (entry.activeTurn === turn) {
      if (seg) seg.finalize({ promptSettled: true });
      else cleanupDetachedTurn(entry, key, turn);
      entry.activeTurn = null;
    } else if (seg) {
      seg.finalize({ promptSettled: true });
    }
    for (const id of turn.emittedCallIds) {
      pendingToolCallToSession.delete(id);
    }
    if (turn.awaitingCallIds.size > 0) {
      try {
        entry.bridge.rejectAllPendingToolCalls('ACP turn ended');
      } catch {
        // Bridge already closed.
      }
      if (entry.ephemeral && !seg && !turn.aborting) {
        void disposeEntry(key, entry, { skipTailWait: true }).catch(() => {});
      }
    }
  };

  const launchTurnPrompt = (
    entry: PoolEntry,
    key: string,
    turn: ActiveTurn,
    promptBlocks: AcpPromptBlock[],
    tools: OpenAIToolDef[] | undefined
  ): void => {
    entry.activeTurn = turn;
    entry.turnHandler = (params: any) => handleSessionUpdate(entry, turn, params);
    entry.bridge.beginTurn(
      (tc) => handleBridgeToolCall(entry, key, turn, tc),
      { suspend: Boolean(tools && tools.length > 0) }
    );
    startRateLimitMonitor(entry, turn);
    const promptPromise = entry.client.request(
      'session/prompt',
      {
        ...(entry.acpSessionId ? { sessionId: entry.acpSessionId } : {}),
        prompt: promptBlocks
      },
      { signal: turn.abortController.signal, timeoutMs: 30 * 60 * 1000 }
    );
    turn.promptPromise = promptPromise;
    promptPromise
      .then(
        (result: any) => {
          settlePrompt(entry, key, turn, result);
        },
        (error: unknown) => {
          rejectPrompt(entry, key, turn, error);
        }
      )
      .catch(() => {
        // Handlers above never throw; guarantee no unhandled rejection.
      });
  };

  const jsonError = (
    status: number,
    code: string,
    message: string,
    meta?: { actionUrl?: string; retryAfterSeconds?: number; quotaScope?: string }
  ): Response => {
    let resolvedStatus = status;
    let type = 'invalid_request_error';
    if (code === 'E_ACP_CONTENT_FILTER') {
      resolvedStatus = 400;
      type = 'content_filter';
    } else if (code === 'E_ACP_OVERLOADED') {
      resolvedStatus = 503;
      type = 'overloaded_error';
    } else if (code === 'E_ACP_RATE_LIMITED') {
      resolvedStatus = 429;
      type = 'rate_limit_error';
    } else if (code === 'E_ACP_AUTH_REQUIRED') {
      resolvedStatus = status === 403 ? 403 : 401;
      type = 'authentication_error';
    } else if (code === 'E_ACP_UNAVAILABLE') {
      resolvedStatus = 503;
      type = 'server_error';
    }
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (
      typeof meta?.retryAfterSeconds === 'number' &&
      Number.isFinite(meta.retryAfterSeconds) &&
      meta.retryAfterSeconds > 0
    ) {
      headers['Retry-After'] = String(Math.ceil(meta.retryAfterSeconds));
    }
    const errorBody: Record<string, unknown> = { message, type, code };
    if (meta?.actionUrl !== undefined) errorBody.actionUrl = meta.actionUrl;
    if (meta?.retryAfterSeconds !== undefined) {
      errorBody.retryAfterSeconds = meta.retryAfterSeconds;
    }
    if (meta?.quotaScope !== undefined) errorBody.quotaScope = meta.quotaScope;
    return new Response(JSON.stringify({ error: errorBody }), {
      status: resolvedStatus,
      headers
    });
  };

  const readErrorContextTail = (entry: PoolEntry | undefined): string => {
    if (!entry) return '';
    const stderr = entry.client?.getRecentStderr?.() ?? '';
    const logTail = entry.logFilePath ? readFileTailSync(entry.logFilePath, 4096) : '';
    return [stderr, logTail].filter(Boolean).join('\n');
  };

  const bannerErrorResponse = (banner: AcpBannerError, bannerContext: string): Response => {
    let status = banner.status;
    let code = banner.code;
    if (banner.status === 401 && isRenewalStalledDetail(bannerContext)) {
      status = 503;
      code = 'E_ACP_UNAVAILABLE';
    }
    return jsonError(status, code, banner.message, {
      actionUrl: banner.actionUrl ?? extractVerificationUrl(bannerContext),
      retryAfterSeconds: banner.retryAfterSeconds ?? parseAgyResetSeconds(bannerContext),
      quotaScope: banner.quotaScope
    });
  };

  const promptErrorResponse = (error: Error, contextText = ''): Response => {
    const message = (error.message || String(error)).slice(0, 400);
    const combined = [error.message, contextText].filter(Boolean).join('\n');
    const lower = combined.toLowerCase();
    const rpcCode = (error as { code?: unknown }).code;
    const explicitStatus = (error as { status?: unknown }).status;
    const renewalStalled =
      explicitStatus !== 403 &&
      !hasPermanentAuthRefusal(combined) &&
      isRenewalStalledDetail(combined);
    let status = 502;
    let code = 'E_ACP_UPSTREAM_ERROR';
    if (rpcCode === 'E_ACP_MCP_UNLISTED') {
      status = 502;
      code = 'E_ACP_MCP_UNLISTED';
    } else if (rpcCode === 'E_ACP_CONTENT_FILTER') {
      status = 400;
      code = 'E_ACP_CONTENT_FILTER';
    } else if (renewalStalled) {
      status = 503;
      code = 'E_ACP_UNAVAILABLE';
    } else if (
      explicitStatus !== 401 &&
      /verification required|permission_denied|this service has been disabled|license_refused|account_disabled|tos disabled/i.test(
        combined
      )
    ) {
      status = 403;
      code = 'E_ACP_AUTH_REQUIRED';
    } else if (rpcCode === 'E_ACP_OVERLOADED') {
      status = 503;
      code = 'E_ACP_OVERLOADED';
    } else if (rpcCode === 'E_ACP_RATE_LIMITED') {
      status = 429;
      code = 'E_ACP_RATE_LIMITED';
    } else if (rpcCode === 'E_ACP_AUTH_REQUIRED') {
      status = explicitStatus === 403 ? 403 : 401;
      code = 'E_ACP_AUTH_REQUIRED';
    } else if (explicitStatus === 400 && rpcCode !== 'E_ACP_CONTENT_FILTER') {
      status = 400;
      code = 'E_ACP_UPSTREAM_ERROR';
    } else if (explicitStatus === 503) {
      status = 503;
      code = 'E_ACP_OVERLOADED';
    } else if (explicitStatus === 429) {
      status = 429;
      code = 'E_ACP_RATE_LIMITED';
    } else if (explicitStatus === 401 || explicitStatus === 403) {
      status = explicitStatus;
      code = 'E_ACP_AUTH_REQUIRED';
    } else if (
      rpcCode === 'E_OAUTH_EXPIRED' ||
      /\b401\b|unauth|authentication|auth required|not logged in|please sign in|login required|credential expired/.test(lower)
    ) {
      status = 401;
      code = 'E_ACP_AUTH_REQUIRED';
    } else if (/\b429\b|rate.?limit|too many requests|quota exceeded|resource_exhausted/.test(lower)) {
      status = 429;
      code = 'E_ACP_RATE_LIMITED';
    } else if (/content safety filter|blocked by content safety/.test(lower)) {
      status = 400;
      code = 'E_ACP_CONTENT_FILTER';
    } else if (/\b400\b/.test(lower)) {
      status = 400;
      code = 'E_ACP_UPSTREAM_ERROR';
    } else if (/\b503\b|no capacity available|model capacity exhausted|high traffic/.test(lower)) {
      status = 503;
      code = 'E_ACP_OVERLOADED';
    } else if (/process exited|client is closed|acp client closed|broken pipe|epipe|enoent|not running/.test(lower)) {
      status = 503;
      code = 'E_ACP_UNAVAILABLE';
    }
    const actionUrl =
      (error as { actionUrl?: string }).actionUrl ?? extractVerificationUrl(combined);
    const retryAfterSeconds =
      (error as { retryAfterSeconds?: number }).retryAfterSeconds ??
      parseAgyResetSeconds(combined);
    const quotaScope = (error as { quotaScope?: string }).quotaScope;
    return jsonError(status, code, message, {
      actionUrl,
      retryAfterSeconds,
      quotaScope
    });
  };

  const buildFamilySlots = (
    baseKey: string,
    origin: 'local' | 'sharing'
  ): AcpFamilySlotSnapshot[] => {
    const slots: AcpFamilySlotSnapshot[] = [];
    const seenKeys = new Set<string>();
    for (const [slotKey, entry] of sessions) {
      if (entry.origin !== origin) continue;
      if (entry.baseKey !== baseKey) continue;
      if (entry.client.isClosed) continue;
      if (entry.disposePromise) continue;
      seenKeys.add(slotKey);
      const isBusy = entry.busy || entry.queuedTurns > 0;
      const effectiveDigests =
        isBusy && entry.inFlightDigests ? entry.inFlightDigests : entry.sentMessageDigests;
      const effectiveSummaries =
        isBusy && entry.inFlightSummaries
          ? entry.inFlightSummaries
          : entry.sentMessageSummaries;
      const hasConfig =
        Boolean(entry.acpSessionId) ||
        Boolean(isBusy && entry.inFlightSystemDigest !== undefined);
      const systemDigest =
        isBusy && entry.inFlightSystemDigest !== undefined
          ? entry.inFlightSystemDigest
          : entry.currentSystemDigest;
      const toolsDigest =
        isBusy && entry.inFlightToolsDigest !== undefined
          ? entry.inFlightToolsDigest
          : entry.currentToolsDigest;
      const model =
        isBusy && entry.inFlightModel !== undefined ? entry.inFlightModel : entry.currentModel;
      const effort =
        isBusy && entry.inFlightEffort !== undefined ? entry.inFlightEffort : entry.currentEffort;
      const hasSuspendedTurn =
        entry.activeTurn !== null &&
        (!entry.activeTurn.promptSettled ||
          entry.activeTurn.deferredTracker.hasPendingDeferredCalls());
      slots.push({
        key: slotKey,
        baseKey,
        origin,
        busy: isBusy,
        hasSuspendedTurn,
        effectiveDigests,
        effectiveSummaries,
        hasConfig,
        systemDigest,
        toolsDigest,
        model,
        effort,
        lastUsed: entry.lastUsed
      });
    }
    for (const [metaKey, meta] of creatingMeta) {
      if (seenKeys.has(metaKey)) continue;
      if (meta.origin !== origin || meta.baseKey !== baseKey) continue;
      slots.push({
        key: metaKey,
        baseKey,
        origin,
        busy: true,
        creating: true,
        hasSuspendedTurn: false,
        effectiveDigests: meta.digests,
        effectiveSummaries: meta.summaries,
        hasConfig: true,
        systemDigest: meta.systemDigest,
        toolsDigest: meta.toolsDigest,
        model: meta.model,
        effort: meta.effort,
        lastUsed: meta.startedAt
      });
    }
    return slots;
  };

  const handleChatCompletions: AcpSessionPool['handleChatCompletions'] = async (ctx, req) => {
    const rawBody = new TextDecoder().decode(req.body);
    let body: any;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return jsonError(400, 'E_ACP_INVALID_JSON', 'Request body is not valid JSON');
    }
    const messages: any[] = Array.isArray(body?.messages) ? body.messages : [];
    const model =
      typeof body?.model === 'string' && body.model.length > 0 ? body.model : 'antigravity';
    const tools: OpenAIToolDef[] | undefined = Array.isArray(body?.tools) ? body.tools : undefined;
    const wantsStream = body?.stream !== false;
    const includeUsage = body?.stream_options?.include_usage === true;
    const isSharing = headerValue(req.headers, 'x-fatiao-sharing') === '1';
    const origin: 'local' | 'sharing' = isSharing ? 'sharing' : 'local';
    const requestedEffort = extractRequestedReasoningEffort(body);
    const extracted = extractFatiaoSessionKey(req.headers, body);
    const baseKey = extracted.key;
    let key = extracted.key;
    let ephemeral = extracted.ephemeral;
    const trailingForLookup = extractTrailingToolResults(messages);
    const digests = messages.map(digestMessage);
    const messageSummaries = messages.map((msg, idx) =>
      summarizeOpenAIMessageForHistory(msg, digests[idx])
    );
    const { systemText, restMessages } = splitLeadingSystemMessages(messages);
    const normalizedSystemText = normalizeAcpSystemPromptText(systemText);
    const systemDigest = sha256Hex(stripVolatileAcpSystemText(systemText));
    const toolsDigest = digestTools(tools);
    const allowLiveToolsChange = mcpTransport === 'stdio';
    const wantOrchestrator = isAcpOrchestratorModel(model);
    const requestHasStageableMedia =
      isGeminiMediaModel(model) && messagesHaveStageableMedia(messages);

    const executeRequest = async (
      authRetried: boolean,
      skipParkedResume: boolean
    ): Promise<Response> => {
    key = extracted.key;
    ephemeral = extracted.ephemeral;
    let routedEntry: PoolEntry | undefined;
    if (trailingForLookup) {
      for (const callId of trailingForLookup.ids) {
        const targetKey = pendingToolCallToSession.get(callId);
        if (!targetKey) continue;
        const candidate = sessions.get(targetKey);
        if (
          candidate &&
          candidate.origin === origin &&
          !candidate.client.isClosed &&
          candidate.activeTurn &&
          (!candidate.activeTurn.promptSettled ||
            candidate.activeTurn.deferredTracker.hasPendingDeferredCalls()) &&
          candidate.activeTurn.awaitingCallIds.size > 0
        ) {
          routedEntry = candidate;
          key = targetKey;
          ephemeral = candidate.ephemeral;
          break;
        }
      }
    }

    let entry: PoolEntry;
    if (routedEntry) {
      entry = routedEntry;
    } else {
      const decision = resolveAcpFamilySlot(buildFamilySlots(baseKey, origin), {
        baseKey,
        origin,
        ephemeral,
        digests,
        summaries: messageSummaries,
        systemDigest,
        toolsDigest,
        model,
        effort: requestedEffort,
        trailingToolCallIds: trailingForLookup?.ids,
        allowLiveToolsChange
      });
      if (decision.action === 'use_slot') {
        key = decision.key;
      } else {
        let forkKey = makeSiblingAcpSlotKey(baseKey);
        while (sessions.has(forkKey) || creating.has(forkKey)) {
          forkKey = makeSiblingAcpSlotKey(baseKey);
        }
        key = forkKey;
        ephemeral = false;
      }
      const inFlightMeta = {
        baseKey,
        origin,
        digests,
        summaries: messageSummaries,
        systemDigest,
        toolsDigest,
        model,
        effort: requestedEffort
      };
      try {
        entry = await getOrCreateSession(
          key,
          origin,
          ephemeral,
          {
            digests,
            systemDigest,
            toolsDigest,
            allowLiveToolsChange,
            skipParkedResume,
            orchestratorMode: wantOrchestrator,
            mediaMode: requestHasStageableMedia,
            skipReuse: authRetried || skipParkedResume
          },
          inFlightMeta
        );
      } catch (err) {
        if ((err as PoolExhaustedError)?.code === 'E_ACP_POOL_EXHAUSTED') {
          return jsonError(
            503,
            'E_ACP_POOL_EXHAUSTED',
            'ACP session pool exhausted: all sessions are busy'
          );
        }
        throw err;
      }
      ephemeral = entry.ephemeral;
    }

    // Tail-chained per-session mutex: chain onto the previous turn, then mark
    // busy only once this turn actually starts (identity-checked cleanup).
    let releaseTurn: (() => void) | null = null;
    const previousTail = entry.tail;
    const myTail = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    entry.tail = previousTail.then(() => myTail);
    entry.queuedTurns += 1;
    entry.inFlightDigests = digests;
    entry.inFlightSummaries = messageSummaries;
    entry.inFlightSystemDigest = systemDigest;
    entry.inFlightToolsDigest = toolsDigest;
    entry.inFlightModel = model;
    entry.inFlightEffort = requestedEffort;

    const run = async (): Promise<Response> => {
      entry.busy = true;
      entry.lastUsed = Date.now();
      let cleaned = false;
      const onCtxAbort = (): void => {
        if (!cleaned && entry.activeTurn && entry.activeTurn.segment) {
          void abortActiveTurn(entry, 'Request aborted by client');
        }
      };
      if (ctx.signal.aborted) onCtxAbort();
      else ctx.signal.addEventListener('abort', onCtxAbort, { once: true });

      // Idempotent cleanup: exactly one exit path releases the per-session
      // mutex and disposes an ephemeral entry. Never run before the turn has
      // actually unwound.
      const cleanup = async (cleanupOpts?: { keepSuspended?: boolean }): Promise<void> => {
        if (cleaned) return;
        cleaned = true;
        ctx.signal.removeEventListener('abort', onCtxAbort);
        entry.busy = false;
        entry.lastUsed = Date.now();
        entry.queuedTurns = Math.max(0, entry.queuedTurns - 1);
        if (entry.queuedTurns === 0) {
          entry.inFlightDigests = undefined;
          entry.inFlightSummaries = undefined;
          entry.inFlightSystemDigest = undefined;
          entry.inFlightToolsDigest = undefined;
          entry.inFlightModel = undefined;
          entry.inFlightEffort = undefined;
        }
        releaseTurn?.();
        if (entry.ephemeral && !cleanupOpts?.keepSuspended) {
          await disposeEntry(key, entry, { skipTailWait: true }).catch(() => {});
        }
      };

      const retryAuthFailure = async (failure: {
        error?: Error;
        banner?: AcpBannerError | null;
        contextText: string;
      }): Promise<Response | null> => {
        if (authRetried || ctx.signal.aborted) return null;
        if (!isRetryableAuthOrRenewalFailure(failure)) return null;
        const failingEntry = entry;
        const failingKey = key;
        await disposeEntry(failingKey, failingEntry, {
          skipTailWait: true,
          parkForResume: false
        }).catch(() => {});
        await cleanup().catch(() => {});
        return executeRequest(true, true);
      };

      const completionId = `chatcmpl-${randomUUID()}`;
      const created = Math.floor(Date.now() / 1000);

      const systemChanged = entry.currentSystemDigest !== systemDigest;
      const toolsChanged = entry.currentToolsDigest !== toolsDigest;
      const modelChanged = entry.currentModel !== model;
      const effortChanged = entry.currentEffort !== requestedEffort;
      const rawHistoryMatch = isPrefix(entry.sentMessageDigests, digests)
        ? { kind: 'exact' as const, matchedCount: entry.sentMessageDigests.length }
        : entry.sentMessageSummaries.length > 0
          ? matchAcpHistoryPrefix(entry.sentMessageSummaries, messageSummaries)
          : { kind: null, matchedCount: 0 };
      let usedCompactionFoldReuse = false;
      let prefixMatches = false;
      let deltaSliceStart = entry.sentMessageDigests.length;
      if (rawHistoryMatch.kind === 'exact' || rawHistoryMatch.kind === 'tolerant') {
        prefixMatches = true;
        deltaSliceStart = rawHistoryMatch.matchedCount;
      } else if (rawHistoryMatch.kind === 'compacted_fold') {
        const foldDecision = evaluateCompactionFoldReuse({
          sessionContextTokens: entry.lastContextTokens,
          modelWindowTokens: inferModelWindowTokens(model, opts.modelWindowTokens),
          foldedTranscriptTokens: estimateCallerTokens(buildPromptText(messages)),
          currentTurnSeq: entry.turnSeq + 1,
          lastFoldReusedAtTurn: entry.lastFoldReusedAtTurn
        });
        if (foldDecision.allowReuse) {
          prefixMatches = true;
          deltaSliceStart = rawHistoryMatch.matchedCount;
          usedCompactionFoldReuse = true;
        }
      }

      type DriverResult = {
        outcome: TurnOutcome;
        banner?: AcpBannerError | null;
        emptyError?: boolean;
        isResumedToolSegment: boolean;
      };

      const driver = async (handlers?: {
        onReasoning?: (text: string) => void;
        onContent?: (text: string) => void;
        onSegmentDone?: () => void;
      }): Promise<DriverResult> => {
        const aggregate: TurnOutcome = {
          reasoning: '',
          content: '',
          toolCalls: [],
          usage: null,
          usageRaw: null,
          cancelled: false
        };
        let usageRawSum: AcpRawUsage | null = null;
        let turnUsageStartCursor: AcpUsageCursor | null = entry.usageCursor
          ? { ...entry.usageCursor }
          : null;
        let firstResumed = false;
        let continuationAttempted = false;
        let lastSentBlocks: AcpPromptBlock[] | null = null;
        let lastCurrentTurnImageCount = 0;
        let mediaRetryAttempted = false;
        let hadUnmarkedToolResults = false;
        let stagedMessages: any[] = messages;
        let modeTransitioned = false;

        const wantMediaForEntry = Boolean(entry.mediaMode || requestHasStageableMedia);
        if (
          entry.orchestratorMode !== wantOrchestrator ||
          entry.mediaMode !== wantMediaForEntry
        ) {
          await writeAcpWorkspaceFiles(entry.cwd, {
            serverName: ACP_MCP_SERVER_NAME,
            geminiDir:
              entry.geminiDir ??
              (entry.agyDataDir ? dirname(entry.agyDataDir) : undefined),
            orchestrator: wantOrchestrator,
            mediaAttachments: wantMediaForEntry
          });
          entry.orchestratorMode = wantOrchestrator;
          entry.mediaMode = wantMediaForEntry;
          modeTransitioned = true;
          if (entry.activeTurn) {
            await abortActiveTurn(entry, 'ACP session mode changed');
          }
        }
        if (isGeminiMediaModel(model) && requestHasStageableMedia) {
          const attachmentsDir = join(entry.cwd, ACP_ATTACHMENTS_SUBDIR);
          let remainingTurnBytes = MAX_ACP_TURN_STAGED_MEDIA_BYTES;
          const staged = [...messages];
          for (let i = messages.length - 1; i >= 0; i -= 1) {
            const msg = messages[i];
            if (!msg || typeof msg !== 'object') continue;
            const stagedResult = stageAcpMessageMedia(msg, {
              attachmentsDir,
              remainingTurnBytes
            });
            if (stagedResult.stagedFiles.length > 0 || stagedResult.omittedCount > 0) {
              staged[i] = stagedResult.message;
              remainingTurnBytes = Math.max(
                0,
                remainingTurnBytes - stagedResult.bytesStaged
              );
            }
          }
          stagedMessages = staged;
        }
        const restStagedMessages = splitLeadingSystemMessages(stagedMessages).restMessages;
        let currentTurnStartIndex = 0;
        if (stagedMessages.length > 0) {
          let idx = stagedMessages.length - 1;
          if (stagedMessages[idx]?.role === 'tool') {
            while (idx > 0 && stagedMessages[idx - 1]?.role === 'tool') idx -= 1;
          }
          currentTurnStartIndex = idx;
        }

        const appendSegment = (seg: TurnSegment): void => {
          aggregate.reasoning += seg.reasoning;
          aggregate.content += seg.content;
          for (const tc of seg.toolCalls) {
            if (!aggregate.toolCalls.some((existing) => existing.id === tc.id)) {
              aggregate.toolCalls.push(tc);
            }
          }
          if (seg.error && !seg.cancelled) aggregate.error = seg.error;
          if (seg.cancelled) aggregate.cancelled = true;
          if (seg.usageRaw) {
            usageRawSum = usageRawSum
              ? addRawUsage(usageRawSum, seg.usageRaw)
              : { ...seg.usageRaw };
          }
        };

        const transformPromptText = (text: string): string =>
          transformPromptTextForEntry(entry, text);
        const deliverAnsweredToolResults = (
          active: ActiveTurn,
          answeredIds: string[],
          trailingTools: TrailingToolResults
        ): { anyDeferred: boolean } => {
          let anyDeferred = false;
          for (const id of answeredIds) {
            const existingTimer = active.deferredTimers.get(id);
            if (existingTimer) {
              clearTimeout(existingTimer);
              active.deferredTimers.delete(id);
            }
            const res = trailingTools.resultsById.get(id)!;
            const mcpResult = {
              content: [{ type: 'text' as const, text: transformPromptText(res.content) }],
              ...(res.isError ? { isError: true } : {})
            };
            const delivery = active.deferredTracker.deliverClientResult(id, mcpResult);
            if (!delivery.wasDeferred) {
              entry.bridge.resolveToolCall(id, mcpResult);
            } else {
              anyDeferred = true;
              for (const waiterBridgeCallId of delivery.waiterBridgeCallIds) {
                const waiterTimer = active.deferredTimers.get(waiterBridgeCallId);
                if (waiterTimer) {
                  clearTimeout(waiterTimer);
                  active.deferredTimers.delete(waiterBridgeCallId);
                }
                entry.bridge.resolveToolCall(waiterBridgeCallId, mcpResult);
              }
              if (active.lateResultWaiter) {
                const lateWaiter = active.lateResultWaiter;
                active.lateResultWaiter = null;
                try {
                  lateWaiter();
                } catch {
                  // Late-result waiter failure must not break tool delivery.
                }
              }
            }
          }
          return { anyDeferred };
        };

        const startFreshSegment = (promptBlocks: AcpPromptBlock[]): TurnSegment => {
          const turn = makeActiveTurn();
          const seg = makeSegment(entry, key, turn, handlers);
          attachSegment(turn, seg);
          launchTurnPrompt(entry, key, turn, promptBlocks, tools);
          return seg;
        };

        const seedPromptChunks = async (
          target: PoolEntry,
          seeds: readonly AcpPromptBlock[][],
          signal: AbortSignal
        ): Promise<void> => {
          if (seeds.length === 0) return;
          const previousHandler = target.turnHandler;
          target.turnHandler = null;
          let sentAnySeed = false;
          try {
            try {
              for (const seedBlocks of seeds) {
                if (signal.aborted) {
                  throw signal.reason instanceof Error
                    ? signal.reason
                    : new Error('ACP seed aborted');
                }
                if (target.client.isClosed) {
                  throw new Error('ACP client closed during seeding');
                }
                let cancelSent = false;
                const timer = setInterval(() => {
                  cancelSent = true;
                  try {
                    target.client.notify(
                      'session/cancel',
                      target.acpSessionId ? { sessionId: target.acpSessionId } : {}
                    );
                  } catch {
                    // Process died while cancelling; the request error surfaces below.
                  }
                }, seedCancelIntervalMs);
                timer.unref?.();
                try {
                  sentAnySeed = true;
                  await target.client.request(
                    'session/prompt',
                    {
                      ...(target.acpSessionId ? { sessionId: target.acpSessionId } : {}),
                      prompt: seedBlocks
                    },
                    { signal, timeoutMs: 30_000 }
                  );
                } catch (err) {
                  if (signal.aborted) throw err;
                  const errMsg = err instanceof Error ? err.message : String(err);
                  if (cancelSent && /cancel/i.test(errMsg)) {
                    // Cleanly cancelled seed chunk; continue to the next one.
                  } else {
                    throw err;
                  }
                } finally {
                  clearInterval(timer);
                }
              }
            } catch (err) {
              if (sentAnySeed) {
                const poisonedSessionId = target.acpSessionId;
                target.acpSessionId = undefined;
                target.client.setExtraToolCallAllowed(null);
                target.sentMessageDigests = [];
                if (poisonedSessionId && !target.client.isClosed) {
                  await target.client
                    .request('session/close', { sessionId: poisonedSessionId }, { timeoutMs: 3000 })
                    .catch(() => {});
                }
              }
              throw err;
            }
          } finally {
            target.turnHandler = previousHandler;
          }
        };

        const sendPromptWithChunking = async (
          blocks: AcpPromptBlock[],
          currentTurnImageCount = 0
        ): Promise<TurnSegment> => {
          lastSentBlocks = blocks;
          lastCurrentTurnImageCount = currentTurnImageCount;
          const totalBytes = promptBlocksTextBytes(blocks);
          if (totalBytes <= singlePromptMaxBytes) {
            return startFreshSegment(blocks);
          }
          if (supportsAcpSeedReplay(entry.agentVersion)) {
            const split = splitPromptBlocksForSeeding(blocks, singlePromptMaxBytes);
            if (split.seeds.length > 0) {
              await seedPromptChunks(entry, split.seeds, ctx.signal);
            }
            return startFreshSegment(split.finalPrompt);
          }
          const limit = Math.max(0, Math.floor(singlePromptMaxBytes));
          const out: AcpPromptBlock[] = [];
          for (const block of blocks) {
            if (block.type !== 'text') {
              out.push({ type: 'image', mimeType: block.mimeType, data: block.data });
              continue;
            }
            const blockBytes = promptBlocksTextBytes([block]);
            if (blockBytes === 0) {
              out.push({ type: 'text', text: '' });
              continue;
            }
            const share = Math.floor((limit * blockBytes) / totalBytes);
            out.push({
              type: 'text',
              text: blockBytes <= share ? block.text : clipTextMiddleBytes(block.text, share)
            });
          }
          return startFreshSegment(out);
        };

        const emptyOutcomeResult = (): DriverResult => ({
          outcome: {
            reasoning: '',
            content: '',
            toolCalls: [],
            usage: null,
            usageRaw: null,
            cancelled: false
          },
          isResumedToolSegment: false
        });

        const buildDeltaPromptBlocks = (startIndex?: number): {
          empty: boolean;
          blocks: AcpPromptBlock[];
          currentTurnImageCount: number;
        } => {
          let newMessages = stagedMessages.slice(startIndex ?? deltaSliceStart);
          if (
            newMessages.length >= 2 &&
            newMessages[0]?.role === 'assistant' &&
            !(
              Array.isArray(newMessages[0]?.tool_calls) &&
              newMessages[0].tool_calls.length > 0
            )
          ) {
            newMessages = newMessages.slice(1);
          }
          const currentTurnImageCount = countTrailingUserImages(newMessages);
          const rawBlocks = buildAcpPromptBlocks(newMessages, {
            supportsImages: entry.supportsImages,
            transformText: transformPromptText
          });
          const promptBlocks = preparePromptMedia(rawBlocks, currentTurnImageCount);
          const empty =
            newMessages.length === 0 ||
            promptBlocks.length === 0 ||
            promptBlocks.every(
              (block) => block.type === 'text' && block.text.trim().length === 0
            );
          return { empty, blocks: promptBlocks, currentTurnImageCount };
        };

        let firstSegment: TurnSegment | null = null;
        let forceReopen = modeTransitioned;

        if (entry.activeTurn) {
          const active = entry.activeTurn;
          const trailingTools = trailingForLookup;
          const canResumeCore =
            (!active.promptSettled || active.deferredTracker.hasPendingDeferredCalls()) &&
            !entry.client.isClosed &&
            trailingTools !== null &&
            active.awaitingCallIds.size > 0 &&
            [...active.awaitingCallIds].every((id) => trailingTools.resultsById.has(id)) &&
            prefixMatches &&
            !modelChanged &&
            !systemChanged &&
            !effortChanged;
          if (canResumeCore && trailingTools && !toolsChanged) {
            firstResumed = true;
            if (active.suspendTimer) {
              clearTimeout(active.suspendTimer);
              active.suspendTimer = null;
            }
            active.lastClientActivityAt = Date.now();
            const answeredIds: string[] = [];
            for (const id of [...active.awaitingCallIds]) {
              if (!trailingTools.resultsById.has(id)) continue;
              answeredIds.push(id);
              active.awaitingCallIds.delete(id);
              pendingToolCallToSession.delete(id);
            }
            active.deniedBuiltIn = false;
            const wasPromptSettled = active.promptSettled;
            if (!wasPromptSettled) {
              const seg = makeSegment(entry, key, active, handlers);
              attachSegment(active, seg);
              firstSegment = seg;
            }
            const { anyDeferred } = deliverAnsweredToolResults(
              active,
              answeredIds,
              trailingTools
            );
            if (wasPromptSettled) {
              const ready =
                !entry.client.isClosed && Boolean(entry.acpSessionId)
                  ? active.deferredTracker.takeReadyLateResults()
                  : [];
              if (entry.activeTurn === active) {
                if (active.suspendTimer) {
                  clearTimeout(active.suspendTimer);
                  active.suspendTimer = null;
                }
                for (const timer of active.deferredTimers.values()) clearTimeout(timer);
                active.deferredTimers.clear();
                active.lateResultWaiter = null;
                active.deferredTracker.clear();
                entry.activeTurn = null;
              }
              if (ready.length > 0) {
                lastSentBlocks = null;
                lastCurrentTurnImageCount = 0;
                firstSegment = startFreshSegment([
                  { type: 'text', text: buildAcpLateToolResultsPrompt(ready) }
                ]);
              } else if (anyDeferred) {
                firstSegment = null;
              }
            }
          } else if (
            canResumeCore &&
            trailingTools &&
            toolsChanged &&
            entry.mcpTransport === 'stdio' &&
            entry.bridge.hasEventSubscribers()
          ) {
            if (active.suspendTimer) {
              clearTimeout(active.suspendTimer);
              active.suspendTimer = null;
            }
            active.lastClientActivityAt = Date.now();
            active.steeredForToolRefresh = true;
            active.steeredUnexpectedOutput = false;
            active.deniedBuiltIn = false;
            const answeredIds: string[] = [];
            for (const id of [...active.awaitingCallIds]) {
              if (!trailingTools.resultsById.has(id)) continue;
              answeredIds.push(id);
              active.awaitingCallIds.delete(id);
              pendingToolCallToSession.delete(id);
            }
            let commitWaiter: Promise<'committed' | 'settled' | 'timeout'> | null = null;
            if (active.sawAcpToolCallUpdates && active.inFlightAcpToolIds.size > 0) {
              const committedPromise = new Promise<'committed'>((resolve) => {
                active.onAcpToolsCommitted = () => resolve('committed');
              });
              commitWaiter = Promise.race([
                committedPromise,
                active.settledPromise.then(() => 'settled' as const),
                delay(3000).then(() => 'timeout' as const)
              ]);
            }
            deliverAnsweredToolResults(active, answeredIds, trailingTools);
            if (commitWaiter) {
              await commitWaiter;
              active.onAcpToolsCommitted = null;
            } else {
              await Promise.race([active.settledPromise, delay(40)]);
            }
            const committedCleanly =
              !(active.sawAcpToolCallUpdates && active.inFlightAcpToolIds.size > 0) &&
              !ctx.signal.aborted;
            if (committedCleanly && !active.promptSettled) {
              try {
                entry.client.notify(
                  'session/cancel',
                  entry.acpSessionId ? { sessionId: entry.acpSessionId } : {}
                );
              } catch {
                // Process died; boundary checks below fail safely.
              }
              await Promise.race([
                active.settledPromise.then(() => 'settled' as const),
                delay(5000).then(() => 'timeout' as const)
              ]);
            }
            const steerSettled =
              active.promptSettled &&
              !active.promptError &&
              !active.steeredUnexpectedOutput &&
              !entry.client.isClosed &&
              Boolean(entry.acpSessionId) &&
              active.promptResult?.stopReason === 'cancelled';
            if (committedCleanly && steerSettled) {
              entry.bridge.setTools(tools ?? []);
              const targetRev = entry.bridge.getToolsRevision();
              const synced = await entry.bridge.waitForToolsListSync(
                targetRev,
                toolCatalogSyncTimeoutMs
              );
              if (synced) {
                entry.client.setAllowedToolNames(entry.bridge.getRegisteredToolNames());
                entry.currentToolsDigest = toolsDigest;
                lastSentBlocks = null;
                lastCurrentTurnImageCount = 0;
                firstSegment = startFreshSegment([
                  { type: 'text', text: ACP_TOOL_CATALOG_REFRESH_PROMPT }
                ]);
              } else {
                hadUnmarkedToolResults = true;
                forceReopen = true;
              }
            } else {
              if (entry.activeTurn === active) {
                await abortActiveTurn(entry, 'Tool catalog steer fallback');
              }
              hadUnmarkedToolResults = true;
              forceReopen = true;
            }
          } else {
            await abortActiveTurn(entry, 'Tool turn superseded by diverged client request');
            forceReopen = true;
          }
        }

        const coldOpenWithPreloadRetry = async (): Promise<{
          resumed: boolean;
          rebaseFrom?: { commonCount: number; beyond: boolean } | null;
        }> => {
          let retries = 0;
          for (;;) {
            entry.bridge.setTools(tools ?? []);
            entry.client.setAllowedToolNames(entry.bridge.getRegisteredToolNames());
            try {
              return await openAcpSession(key, entry, {
                model,
                effort: requestedEffort,
                tools,
                systemText: normalizedSystemText,
                signal: ctx.signal
              });
            } catch (err) {
              const retryable = Boolean(
                (err as { retryableMcpPreload?: boolean })?.retryableMcpPreload
              );
              if (!retryable || retries >= startupMcpMaxRetries || ctx.signal.aborted) {
                throw err;
              }
              retries += 1;
              const oldEntry = entry;
              const fresh = await getOrCreateSession(
                key,
                origin,
                ephemeral,
                {
                  digests,
                  systemDigest,
                  toolsDigest,
                  allowLiveToolsChange,
                  skipParkedResume,
                  orchestratorMode: wantOrchestrator,
                  mediaMode: Boolean(entry.mediaMode || requestHasStageableMedia),
                  skipReuse: true
                },
                {
                  baseKey,
                  origin,
                  digests,
                  summaries: messageSummaries,
                  systemDigest,
                  toolsDigest,
                  model,
                  effort: requestedEffort
                }
              );
              fresh.tail = oldEntry.tail;
              fresh.busy = oldEntry.busy;
              fresh.queuedTurns = oldEntry.queuedTurns;
              fresh.inFlightDigests = oldEntry.inFlightDigests;
              fresh.inFlightSummaries = oldEntry.inFlightSummaries;
              fresh.inFlightSystemDigest = oldEntry.inFlightSystemDigest;
              fresh.inFlightToolsDigest = oldEntry.inFlightToolsDigest;
              fresh.inFlightModel = oldEntry.inFlightModel;
              fresh.inFlightEffort = oldEntry.inFlightEffort;
              fresh.lastUsed = oldEntry.lastUsed;
              entry = fresh;
            }
          }
        };

        if (!firstSegment) {
          let handledWarm = false;
          const canWarmBase =
            !forceReopen &&
            !entry.activeTurn &&
            Boolean(entry.acpSessionId) &&
            prefixMatches &&
            !modelChanged &&
            !systemChanged &&
            !effortChanged;
          if (canWarmBase && !toolsChanged) {
            entry.bridge.setTools(tools ?? []);
            entry.client.setAllowedToolNames(entry.bridge.getRegisteredToolNames());
            const deltaPrompt = buildDeltaPromptBlocks();
            if (deltaPrompt.empty) {
              return emptyOutcomeResult();
            }
            firstSegment = await sendPromptWithChunking(
              deltaPrompt.blocks,
              deltaPrompt.currentTurnImageCount
            );
            handledWarm = true;
          } else if (
            canWarmBase &&
            toolsChanged &&
            entry.mcpTransport === 'stdio' &&
            entry.bridge.hasEventSubscribers()
          ) {
            entry.bridge.setTools(tools ?? []);
            const targetRev = entry.bridge.getToolsRevision();
            const synced = await entry.bridge.waitForToolsListSync(
              targetRev,
              toolCatalogSyncTimeoutMs
            );
            if (synced) {
              entry.client.setAllowedToolNames(entry.bridge.getRegisteredToolNames());
              entry.currentToolsDigest = toolsDigest;
              const deltaPrompt = buildDeltaPromptBlocks();
              if (deltaPrompt.empty) {
                return emptyOutcomeResult();
              }
              firstSegment = await sendPromptWithChunking(
                deltaPrompt.blocks,
                deltaPrompt.currentTurnImageCount
              );
              handledWarm = true;
            }
          }
          if (!handledWarm) {
            let plannedRebase: { commonCount: number; beyond: boolean } | null = null;
            if (
              enableParkRebase &&
              !forceReopen &&
              !skipParkedResume &&
              !entry.pendingResume &&
              Boolean(entry.acpSessionId) &&
              entry.supportsSessionResume &&
              !entry.ephemeral &&
              !entry.client.isClosed
            ) {
              const modeCompatible =
                entry.orchestratorMode === wantOrchestrator &&
                entry.mediaMode === wantMediaForEntry;
              let foldReuseAllowed: boolean | undefined;
              if (
                hasFreshCompactionSummary(entry.sentMessageSummaries, messageSummaries)
              ) {
                const foldDecision = evaluateCompactionFoldReuse({
                  sessionContextTokens: entry.lastContextTokens,
                  modelWindowTokens: inferModelWindowTokens(model, opts.modelWindowTokens),
                  foldedTranscriptTokens: estimateCallerTokens(buildPromptText(messages)),
                  currentTurnSeq: entry.turnSeq + 1,
                  lastFoldReusedAtTurn: entry.lastFoldReusedAtTurn
                });
                foldReuseAllowed = foldDecision.allowReuse;
              }
              const plan = planAcpRebase({
                resumable: entry.supportsSessionResume,
                hasSentFirstTurn: entry.sentMessageDigests.length > 0,
                systemDigestsMatch: !systemChanged,
                modeCompatible,
                hasUnmarkedToolResults: hadUnmarkedToolResults,
                expectedSummaries: entry.sentMessageSummaries,
                incomingSummaries: messageSummaries,
                incomingMessages: stagedMessages,
                historyEndIndex: currentTurnStartIndex,
                compactionFoldAllowed: foldReuseAllowed,
                maxTailBytes: rebaseTailMaxBytes
              });
              if (plan) {
                const oldEntry = entry;
                const rebaseParked: ParkedSession = {
                  acpSessionId: oldEntry.acpSessionId!,
                  cwd: oldEntry.cwd,
                  baseKey: oldEntry.baseKey,
                  origin: oldEntry.origin,
                  sentMessageDigests: [...plan.sharedDigests],
                  currentSystemDigest: systemDigest,
                  currentToolsDigest: toolsDigest,
                  parkedAt: Date.now(),
                  ...(typeof oldEntry.client.pid === 'number' &&
                  Number.isSafeInteger(oldEntry.client.pid) &&
                  oldEntry.client.pid > 0
                    ? { holderPid: oldEntry.client.pid }
                    : {}),
                  rebase: true,
                  rebaseBeyond: plan.beyond,
                  rebaseRequestDigest: plan.requestDigest,
                  rebaseRequestCount: plan.requestCount,
                  orchestratorMode: oldEntry.orchestratorMode,
                  mediaMode: oldEntry.mediaMode
                };
                await disposeEntry(key, oldEntry, {
                  skipTailWait: true,
                  parkForResume: true,
                  customParkedRecord: rebaseParked
                }).catch(() => {});
                const fresh = await getOrCreateSession(
                  key,
                  origin,
                  ephemeral,
                  {
                    digests,
                    systemDigest,
                    toolsDigest,
                    allowLiveToolsChange,
                    skipParkedResume: false,
                    orchestratorMode: wantOrchestrator,
                    mediaMode: wantMediaForEntry,
                    skipReuse: false
                  },
                  {
                    baseKey,
                    origin,
                    digests,
                    summaries: messageSummaries,
                    systemDigest,
                    toolsDigest,
                    model,
                    effort: requestedEffort
                  }
                );
                fresh.tail = oldEntry.tail;
                fresh.busy = oldEntry.busy;
                fresh.queuedTurns = oldEntry.queuedTurns;
                fresh.inFlightDigests = oldEntry.inFlightDigests;
                fresh.inFlightSummaries = oldEntry.inFlightSummaries;
                fresh.inFlightSystemDigest = oldEntry.inFlightSystemDigest;
                fresh.inFlightToolsDigest = oldEntry.inFlightToolsDigest;
                fresh.inFlightModel = oldEntry.inFlightModel;
                fresh.inFlightEffort = oldEntry.inFlightEffort;
                fresh.lastUsed = oldEntry.lastUsed;
                entry = fresh;
                plannedRebase = {
                  commonCount: plan.commonCount,
                  beyond: plan.beyond
                };
              }
            }
            const openResult = await coldOpenWithPreloadRetry();
            turnUsageStartCursor = entry.usageCursor ? { ...entry.usageCursor } : null;
            entry.currentToolsDigest = toolsDigest;
            entry.currentSystemDigest = systemDigest;
            if (openResult.resumed) {
              const rebaseInfo = openResult.rebaseFrom ?? plannedRebase;
              if (rebaseInfo) {
                const commonCount = Math.max(
                  0,
                  Math.min(stagedMessages.length, rebaseInfo.commonCount)
                );
                const tailHistory = stagedMessages.slice(
                  commonCount,
                  Math.max(commonCount, currentTurnStartIndex)
                );
                const rebasedPrefix = buildRebasedPromptPrefix({
                  sharedMessages: stagedMessages.slice(0, commonCount),
                  beyond: rebaseInfo.beyond,
                  hasTailHistory: tailHistory.length > 0
                });
                let promptBlocks: AcpPromptBlock[];
                let imageCount = countTrailingUserImages(
                  stagedMessages.slice(commonCount)
                );
                if (tailHistory.length > 0) {
                  const canSeed = supportsAcpSeedReplay(entry.agentVersion);
                  const effectiveReplayMaxBytes = canSeed
                    ? Math.max(singlePromptMaxBytes, replayMaxBytes)
                    : singlePromptMaxBytes;
                  const replay = buildStructuredAcpReplay(
                    stagedMessages.slice(commonCount),
                    {
                      includeSystemText: false,
                      prefixParts: rebasedPrefix ? [rebasedPrefix] : [],
                      supportsImages: entry.supportsImages,
                      transformText: transformPromptText,
                      maxTotalBytes: effectiveReplayMaxBytes
                    }
                  );
                  const prepared = preparePromptMedia(replay.blocks, imageCount);
                  promptBlocks =
                    prepared.length > 0
                      ? prepared
                      : [{ type: 'text' as const, text: rebasedPrefix }];
                } else {
                  const currentSlice = stagedMessages.slice(commonCount);
                  const rawBlocks = buildAcpPromptBlocks(currentSlice, {
                    supportsImages: entry.supportsImages,
                    transformText: transformPromptText
                  });
                  const prepared = preparePromptMedia(rawBlocks, imageCount);
                  promptBlocks = [...prepared];
                  if (rebasedPrefix) {
                    promptBlocks.unshift({ type: 'text', text: `${rebasedPrefix}

` });
                  }
                  if (
                    promptBlocks.length === 0 ||
                    promptBlocks.every(
                      (block) =>
                        block.type === 'text' && block.text.trim().length === 0
                    )
                  ) {
                    return emptyOutcomeResult();
                  }
                }
                firstSegment = await sendPromptWithChunking(promptBlocks, imageCount);
              } else {
                const deltaPrompt = buildDeltaPromptBlocks(entry.sentMessageDigests.length);
                if (deltaPrompt.empty) {
                  return emptyOutcomeResult();
                }
                firstSegment = await sendPromptWithChunking(
                  deltaPrompt.blocks,
                  deltaPrompt.currentTurnImageCount
                );
              }
            } else {
              const shouldAppendSystemPrompt =
                useSystemPromptAppend && entry.supportsSystemPromptAppend;
              const hasToolHistory = stagedMessages.some(
                (m) =>
                  m?.role === 'tool' ||
                  (m?.role === 'assistant' &&
                    Array.isArray(m?.tool_calls) &&
                    m.tool_calls.length > 0)
              );
              const prefixParts: string[] = [];
              if (tools && tools.length > 0 && !entry.supportsSystemPromptAppend) {
                prefixParts.push(TOOL_USAGE_INSTRUCTION);
              }
              if (hasToolHistory) prefixParts.push(TOOL_HISTORY_REPLAY_INSTRUCTION);
              const canSeed = supportsAcpSeedReplay(entry.agentVersion);
              const effectiveReplayMaxBytes = canSeed
                ? Math.max(singlePromptMaxBytes, replayMaxBytes)
                : singlePromptMaxBytes;
              const replay = buildStructuredAcpReplay(
                systemText.length > 0 ? restStagedMessages : stagedMessages,
                {
                  systemText: normalizedSystemText,
                  includeSystemText:
                    !shouldAppendSystemPrompt && normalizedSystemText.length > 0,
                  prefixParts,
                  supportsImages: entry.supportsImages,
                  transformText: transformPromptText,
                  maxTotalBytes: effectiveReplayMaxBytes
                }
              );
              const trailingUserImageCount = countTrailingUserImages(stagedMessages);
              const preparedReplayBlocks = preparePromptMedia(
                replay.blocks,
                trailingUserImageCount
              );
              const promptBlocks =
                preparedReplayBlocks.length > 0
                  ? preparedReplayBlocks
                  : [{ type: 'text' as const, text: '' }];
              firstSegment = await sendPromptWithChunking(
                promptBlocks,
                trailingUserImageCount
              );
            }
          }
        }

        if (!firstSegment) {
          throw new Error('ACP turn segment was not started');
        }
        let seg: TurnSegment = firstSegment;
        while (true) {
          seg = await seg.done;
          try {
            handlers?.onSegmentDone?.();
          } catch {
            // Stream flush hooks must not break driver continuation.
          }
          if (
            seg.error &&
            !seg.cancelled &&
            !mediaRetryAttempted &&
            !entry.client.isClosed &&
            Boolean(entry.acpSessionId) &&
            lastSentBlocks !== null &&
            aggregate.reasoning.length === 0 &&
            aggregate.content.length === 0 &&
            aggregate.toolCalls.length === 0 &&
            seg.reasoning.length === 0 &&
            seg.content.length === 0 &&
            seg.toolCalls.length === 0
          ) {
            const sentBlocks: AcpPromptBlock[] = lastSentBlocks;
            const errorMessage = seg.error.message || String(seg.error);
            const mediaLimit = detectAcpMediaLimitError(errorMessage);
            const badImage = detectAcpUndecodableImageError(errorMessage);
            if (mediaLimit || badImage) {
              if (mediaLimit) {
                promptMediaLimitBytes = Math.min(
                  promptMediaLimitBytes,
                  mediaLimit.limitBytes
                );
              }
              if (badImage) {
                const indexed =
                  badImage.promptIndex !== undefined
                    ? sentBlocks[badImage.promptIndex]
                    : undefined;
                if (indexed && indexed.type === 'image') {
                  rememberUndecodableImage(imageBlockSha256(indexed));
                } else {
                  for (const block of sentBlocks) {
                    if (block.type === 'image') {
                      rememberUndecodableImage(imageBlockSha256(block));
                    }
                  }
                }
              }
              mediaRetryAttempted = true;
              const retryBlocks = preparePromptMedia(
                sentBlocks,
                lastCurrentTurnImageCount
              );
              seg = await sendPromptWithChunking(
                retryBlocks,
                lastCurrentTurnImageCount
              );
              continue;
            }
          }
          appendSegment(seg);
          if (aggregate.error) {
            break;
          }
          if (seg.toolCalls.length > 0) {
            // Suspended tool batch (or turn ended with tool calls).
            break;
          }
          if (
            seg.readyLateToolResults &&
            seg.readyLateToolResults.length > 0 &&
            !aggregate.cancelled &&
            !entry.client.isClosed &&
            Boolean(entry.acpSessionId)
          ) {
            lastSentBlocks = null;
            lastCurrentTurnImageCount = 0;
            seg = startFreshSegment([
              { type: 'text', text: buildAcpLateToolResultsPrompt(seg.readyLateToolResults) }
            ]);
            continue;
          }
          if (!seg.promptSettled) {
            break;
          }
          const banner = detectAgyWarningBanner(aggregate.content);
          if (banner) {
            return {
              outcome: aggregate,
              banner,
              isResumedToolSegment: firstResumed
            };
          }
          const emptyCondition =
            aggregate.content.trim().length === 0 &&
            aggregate.toolCalls.length === 0 &&
            !aggregate.cancelled &&
            !aggregate.error &&
            !entry.client.isClosed &&
            Boolean(entry.acpSessionId);
          if (emptyCondition) {
            if (!continuationAttempted) {
              continuationAttempted = true;
              const continuationPrompt = seg.deniedBuiltIn
                ? ACP_TOOL_OFF_PROMPT
                : ACP_EMPTY_REPLY_PROMPT;
              lastSentBlocks = null;
              lastCurrentTurnImageCount = 0;
              seg = startFreshSegment([{ type: 'text', text: continuationPrompt }]);
              continue;
            }
            return {
              outcome: aggregate,
              emptyError: true,
              isResumedToolSegment: firstResumed
            };
          }
          break;
        }

        let sqliteUpdatedContext = false;
        if (!aggregate.error && entry.agyDataDir && entry.acpSessionId) {
          const dbPath = resolveAcpSessionDbPath(entry.agyDataDir, entry.acpSessionId);
          if (dbPath) {
            const dbExists = existsSync(dbPath);
            if (dbExists) {
              const startCursor: AcpUsageCursor = turnUsageStartCursor ?? {
                source: null,
                idx: -1
              };
              let batch = readAcpUsageAfter(dbPath, startCursor);
              if ((!batch || batch.pending || batch.steps.length === 0) && !aggregate.cancelled) {
                let budgetMs: number;
                if (startCursor.source === 'gen_metadata' && batch?.pending !== true) {
                  budgetMs = stepUsageSameGenWaitMs;
                } else if (
                  firstResumed &&
                  aggregate.toolCalls.length > 0 &&
                  !batch?.pending
                ) {
                  budgetMs = stepUsageSameGenWaitMs;
                } else {
                  budgetMs = stepUsageFreshGenWaitMs;
                }
                const pollIntervalMs = Math.max(1, stepUsagePollIntervalMs);
                const deadline = Date.now() + Math.max(0, budgetMs);
                while (!ctx.signal.aborted && Date.now() < deadline) {
                  if (batch && !batch.pending && batch.steps.length > 0) break;
                  const remaining = deadline - Date.now();
                  if (remaining <= 0) break;
                  await new Promise((resolve) =>
                    setTimeout(resolve, Math.min(pollIntervalMs, remaining))
                  );
                  if (ctx.signal.aborted) break;
                  batch = readAcpUsageAfter(dbPath, startCursor);
                }
              }
              if (batch && batch.steps.length > 0) {
                const summed = sumAcpStepUsage(batch.steps);
                const lastStep = batch.steps[batch.steps.length - 1];
                entry.usageCursor =
                  batch.source === 'gen_metadata'
                    ? {
                        source: batch.source,
                        idx: lastStep.idx,
                        generationIdx: Math.max(
                          lastStep.idx,
                          turnUsageStartCursor?.generationIdx ?? -1
                        )
                      }
                    : { source: batch.source, idx: lastStep.idx };
                let lastContext = 0;
                for (const step of batch.steps) {
                  if (typeof step.context === 'number' && step.context > 0) {
                    lastContext = step.context;
                  }
                }
                if (lastContext > 0) {
                  entry.lastContextTokens = lastContext;
                  sqliteUpdatedContext = true;
                } else {
                  const fallbackContext = lastStep.input + lastStep.read + lastStep.write;
                  if (fallbackContext > 0) {
                    entry.lastContextTokens = fallbackContext;
                    sqliteUpdatedContext = true;
                  }
                }
                if (
                  summed.uncachedInput +
                    summed.cacheRead +
                    summed.cacheWrite +
                    summed.output +
                    summed.thinking >
                  0
                ) {
                  usageRawSum = summed;
                }
              } else if (aggregate.cancelled) {
                const refreshed = readAcpUsageCursor(dbPath);
                if (refreshed) entry.usageCursor = refreshed;
              }
            }
          }
        }
        aggregate.usageRaw = usageRawSum;
        aggregate.usage = usageRawSum ? formatRawUsage(usageRawSum) : null;
        if (
          !sqliteUpdatedContext &&
          aggregate.usage &&
          typeof aggregate.usage.prompt_tokens === 'number' &&
          aggregate.usage.prompt_tokens > 0
        ) {
          entry.lastContextTokens = aggregate.usage.prompt_tokens;
        }
        if (aggregate.content) {
          aggregate.content = restoreAcpSlashCommands(aggregate.content, entry.slashCommands);
        }
        if (aggregate.reasoning) {
          aggregate.reasoning = restoreAcpSlashCommands(aggregate.reasoning, entry.slashCommands);
        }
        return {
          outcome: aggregate,
          isResumedToolSegment: firstResumed
        };
      };

      const respond = (
        outcome: TurnOutcome,
        respModel: string,
        stream: boolean,
        withUsage: boolean
      ): Response => {
        if (stream) {
          const encoder = new TextEncoder();
          let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
          const send = (chunk: string): void => {
            try {
              streamController?.enqueue(encoder.encode(chunk));
            } catch {
              // Consumer gone; the turn outcome has already been collected.
            }
          };
          const sseChunk = (delta: Record<string, unknown>, finishReason: string | null): void => {
            send(
              `data: ${JSON.stringify({
                id: completionId,
                object: 'chat.completion.chunk',
                created,
                model: respModel,
                choices: [{ index: 0, delta, finish_reason: finishReason }]
              })}\n\n`
            );
          };
          const readable = new ReadableStream<Uint8Array>({
            start(controller) {
              streamController = controller;
              if (outcome.reasoning) sseChunk({ reasoning_content: outcome.reasoning }, null);
              if (outcome.content) sseChunk({ content: outcome.content }, null);
              if (outcome.toolCalls.length > 0) {
                sseChunk(
                  {
                    tool_calls: outcome.toolCalls.map((tc, index) => ({
                      index,
                      id: tc.id,
                      type: 'function',
                      function: { name: tc.name, arguments: tc.argumentsJson }
                    }))
                  },
                  'tool_calls'
                );
              } else {
                sseChunk({}, 'stop');
              }
              if (withUsage && outcome.usage) {
                send(
                  `data: ${JSON.stringify({
                    id: completionId,
                    object: 'chat.completion.chunk',
                    created,
                    model: respModel,
                    choices: [],
                    usage: outcome.usage
                  })}\n\n`
                );
              }
              send('data: [DONE]\n\n');
              try {
                controller.close();
              } catch {
                // Already closed by the consumer.
              }
            }
          });
          return new Response(readable, {
            headers: {
              'content-type': 'text/event-stream; charset=utf-8',
              'cache-control': 'no-cache',
              connection: 'keep-alive'
            }
          });
        }

        const message: Record<string, unknown> = {
          role: 'assistant',
          content: outcome.content
        };
        if (outcome.reasoning) message.reasoning_content = outcome.reasoning;
        if (outcome.toolCalls.length > 0) {
          message.tool_calls = outcome.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: tc.argumentsJson }
          }));
        }
        return new Response(
          JSON.stringify({
            id: completionId,
            object: 'chat.completion',
            created,
            model: respModel,
            choices: [
              {
                index: 0,
                message,
                finish_reason: outcome.toolCalls.length > 0 ? 'tool_calls' : 'stop'
              }
            ],
            usage: outcome.usage ?? {
              prompt_tokens: 0,
              completion_tokens: 0,
              total_tokens: 0
            }
          }),
          { headers: { 'content-type': 'application/json' } }
        );
      };

      const streamTurn = (): Promise<Response> => {
        const encoder = new TextEncoder();
        let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
        let resolved = false;
        let streamFinished = false;
        let resolveResponse!: (response: Response) => void;
        const responsePromise = new Promise<Response>((resolve) => {
          resolveResponse = resolve;
        });
        const readable = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
          },
          cancel() {
            if (!streamFinished && entry.activeTurn && entry.activeTurn.segment) {
              void abortActiveTurn(entry, 'Stream cancelled by consumer');
            }
          }
        });
        const send = (chunk: string): void => {
          try {
            streamController?.enqueue(encoder.encode(chunk));
          } catch {
            // Consumer gone; the turn outcome is still collected below.
          }
        };
        const sseChunk = (delta: Record<string, unknown>, finishReason: string | null): void => {
          send(
            `data: ${JSON.stringify({
              id: completionId,
              object: 'chat.completion.chunk',
              created,
              model,
              choices: [{ index: 0, delta, finish_reason: finishReason }]
            })}\n\n`
          );
        };
        const commit = (): void => {
          if (resolved) return;
          resolved = true;
          resolveResponse(
            new Response(readable, {
              headers: {
                'content-type': 'text/event-stream; charset=utf-8',
                'cache-control': 'no-cache',
                connection: 'keep-alive'
              }
            })
          );
        };
        const closeUnfinished = (): void => {
          try {
            streamController?.close();
          } catch {
            // Already closed/cancelled by the consumer.
          }
        };

        let pendingContentPrefix = '';
        let contentReleased = false;
        const reasoningRestorer = createAcpSlashRestoreStream(() => entry.slashCommands);
        const contentRestorer = createAcpSlashRestoreStream(() => entry.slashCommands);
        const contentRetryStripper = createAcpRetryBannerStripper();
        const pushStrippedContent = (text: string): void => {
          if (!text) return;
          if (contentReleased) {
            sseChunk({ content: text }, null);
            commit();
            return;
          }
          pendingContentPrefix += text;
          if (mightBeLeadingWarningBanner(pendingContentPrefix)) return;
          flushPendingContent();
        };
        const flushPendingContent = (): void => {
          if (contentReleased) return;
          contentReleased = true;
          if (pendingContentPrefix) {
            const text = pendingContentPrefix;
            pendingContentPrefix = '';
            sseChunk({ content: text }, null);
            commit();
          }
        };
        const onReasoning = (text: string): void => {
          const restored = reasoningRestorer.push(text);
          if (restored) {
            sseChunk({ reasoning_content: restored }, null);
            commit();
          }
        };
        const onContent = (text: string): void => {
          const restored = contentRestorer.push(text);
          if (!restored) return;
          pushStrippedContent(contentRetryStripper.push(restored));
        };

        void driver({
          onReasoning,
          onContent,
          onSegmentDone: () => {
            pushStrippedContent(contentRetryStripper.flush());
          }
        })
          .then(async (result) => {
            const outcome = result.outcome;
            if (outcome.error) {
              streamFinished = true;
              const contextTail = readErrorContextTail(entry);
              if (!resolved) {
                const retryResponse = await retryAuthFailure({
                  error: outcome.error,
                  contextText: contextTail
                });
                if (retryResponse) {
                  resolved = true;
                  closeUnfinished();
                  resolveResponse(retryResponse);
                  return;
                }
              }
              await cleanup();
              if (!resolved) {
                resolved = true;
                resolveResponse(promptErrorResponse(outcome.error, contextTail));
                return;
              }
              closeUnfinished();
              return;
            }
            if (result.banner) {
              streamFinished = true;
              const contextTail = readErrorContextTail(entry);
              const bannerContext = [result.banner.message, contextTail]
                .filter(Boolean)
                .join('\n');
              if (!resolved) {
                const retryResponse = await retryAuthFailure({
                  banner: result.banner,
                  contextText: contextTail
                });
                if (retryResponse) {
                  resolved = true;
                  closeUnfinished();
                  resolveResponse(retryResponse);
                  return;
                }
              }
              await disposeEntry(key, entry, { skipTailWait: true }).catch(() => {});
              await cleanup();
              if (!resolved) {
                resolved = true;
                resolveResponse(bannerErrorResponse(result.banner, bannerContext));
                return;
              }
              closeUnfinished();
              return;
            }
            if (result.emptyError) {
              streamFinished = true;
              await cleanup();
              if (!resolved) {
                resolved = true;
                resolveResponse(
                  jsonError(
                    502,
                    'E_ACP_UPSTREAM_ERROR',
                    'Empty response from Antigravity after continuation'
                  )
                );
                return;
              }
              closeUnfinished();
              return;
            }
            const tailReasoning = reasoningRestorer.flush();
            if (tailReasoning) {
              sseChunk({ reasoning_content: tailReasoning }, null);
              commit();
            }
            const tailContent = contentRestorer.flush();
            if (tailContent) {
              pushStrippedContent(contentRetryStripper.push(tailContent));
            }
            pushStrippedContent(contentRetryStripper.flush());
            if (!contentReleased && pendingContentPrefix) {
              flushPendingContent();
            }
            if (!outcome.cancelled) {
              entry.sentMessageDigests = digests;
              entry.sentMessageSummaries = messageSummaries;
              entry.turnSeq += 1;
              if (usedCompactionFoldReuse) entry.lastFoldReusedAtTurn = entry.turnSeq;
              checkpointEntryToDisk(
                key,
                entry,
                Boolean(entry.activeTurn && entry.activeTurn.awaitingCallIds.size > 0)
              );
            }
            if (isSharing) {
              outcome.usage = normalizeSharingUsage({
                messages,
                tools,
                body,
                outcome,
                isResumedToolSegment: result.isResumedToolSegment
              });
            }
            if (outcome.toolCalls.length > 0) {
              sseChunk(
                {
                  tool_calls: outcome.toolCalls.map((tc, index) => ({
                    index,
                    id: tc.id,
                    type: 'function',
                    function: { name: tc.name, arguments: tc.argumentsJson }
                  }))
                },
                'tool_calls'
              );
            } else {
              sseChunk({}, 'stop');
            }
            if (includeUsage && outcome.usage) {
              send(
                `data: ${JSON.stringify({
                  id: completionId,
                  object: 'chat.completion.chunk',
                  created,
                  model,
                  choices: [],
                  usage: outcome.usage
                })}\n\n`
              );
            }
            streamFinished = true;
            send('data: [DONE]\n\n');
            const keepSuspended = Boolean(
              entry.ephemeral &&
                outcome.toolCalls.length > 0 &&
                entry.activeTurn &&
                entry.activeTurn.awaitingCallIds.size > 0
            );
            await cleanup({ keepSuspended });
            try {
              streamController?.close();
            } catch {
              // Already closed/cancelled by the consumer.
            }
            commit();
          })
          .catch(async (err: unknown) => {
            streamFinished = true;
            const contextTail = readErrorContextTail(entry);
            const errorObj = err instanceof Error ? err : new Error(String(err));
            if (!resolved) {
              const retryResponse = await retryAuthFailure({
                error: errorObj,
                contextText: contextTail
              });
              if (retryResponse) {
                resolved = true;
                closeUnfinished();
                resolveResponse(retryResponse);
                return;
              }
            }
            await cleanup().catch(() => {});
            if (!resolved) {
              resolved = true;
              resolveResponse(promptErrorResponse(errorObj, contextTail));
              return;
            }
            closeUnfinished();
          });

        return responsePromise;
      };

      const runNonStream = async (): Promise<Response> => {
        try {
          const result = await driver();
          const outcome = result.outcome;
          if (outcome.error) {
            const contextTail = readErrorContextTail(entry);
            const retryResponse = await retryAuthFailure({
              error: outcome.error,
              contextText: contextTail
            });
            if (retryResponse) return retryResponse;
            await cleanup();
            return promptErrorResponse(outcome.error, contextTail);
          }
          if (result.banner) {
            const contextTail = readErrorContextTail(entry);
            const retryResponse = await retryAuthFailure({
              banner: result.banner,
              contextText: contextTail
            });
            if (retryResponse) return retryResponse;
            const bannerContext = [result.banner.message, contextTail]
              .filter(Boolean)
              .join('\n');
            await disposeEntry(key, entry, { skipTailWait: true }).catch(() => {});
            await cleanup();
            return bannerErrorResponse(result.banner, bannerContext);
          }
          if (result.emptyError) {
            await cleanup();
            return jsonError(
              502,
              'E_ACP_UPSTREAM_ERROR',
              'Empty response from Antigravity after continuation'
            );
          }
          if (!outcome.cancelled) {
            entry.sentMessageDigests = digests;
            entry.sentMessageSummaries = messageSummaries;
            entry.turnSeq += 1;
            if (usedCompactionFoldReuse) entry.lastFoldReusedAtTurn = entry.turnSeq;
            checkpointEntryToDisk(
              key,
              entry,
              Boolean(entry.activeTurn && entry.activeTurn.awaitingCallIds.size > 0)
            );
          }
          if (isSharing) {
            outcome.usage = normalizeSharingUsage({
              messages,
              tools,
              body,
              outcome,
              isResumedToolSegment: result.isResumedToolSegment
            });
          }
          const response = respond(outcome, model, false, includeUsage);
          const keepSuspended = Boolean(
            entry.ephemeral &&
              outcome.toolCalls.length > 0 &&
              entry.activeTurn &&
              entry.activeTurn.awaitingCallIds.size > 0
          );
          await cleanup({ keepSuspended });
          return response;
        } catch (err) {
          const contextTail = readErrorContextTail(entry);
          const errorObj = err instanceof Error ? err : new Error(String(err));
          const retryResponse = await retryAuthFailure({
            error: errorObj,
            contextText: contextTail
          });
          if (retryResponse) return retryResponse;
          await cleanup().catch(() => {});
          return promptErrorResponse(errorObj, contextTail);
        }
      };

      try {
        return wantsStream ? streamTurn() : await runNonStream();
      } catch (err) {
        const contextTail = readErrorContextTail(entry);
        const errorObj = err instanceof Error ? err : new Error(String(err));
        const retryResponse = await retryAuthFailure({
          error: errorObj,
          contextText: contextTail
        });
        if (retryResponse) return retryResponse;
        await cleanup().catch(() => {});
        return promptErrorResponse(errorObj, contextTail);
      }
    };

    await previousTail;
    return run();
    };
    return executeRequest(false, false);
  };

  return {
    handleChatCompletions,
    disposeSession,
    disposeSessions: async (sessionIds: readonly string[]) => {
      await Promise.all(sessionIds.map((id) => disposeSession(id)));
    },
    disposeAll: async (disposeAllOpts?: { parkForResume?: boolean }) => {
      disposed = true;
      clearInterval(sweepTimer);
      await sparePool.disposeAll().catch(() => {});
      try {
        const sparesRoot = join(dataRoot, 'acp-spares');
        const entries = await readdir(sparesRoot);
        if (entries.length === 0) {
          await rm(sparesRoot, { recursive: true, force: true }).catch(() => {});
        }
      } catch {
        // Missing or non-empty spare root is left untouched.
      }
      if (disposeAllOpts?.parkForResume === true) {
        await Promise.all(
          [...sessions.entries()].map(([k, e]) =>
            disposeEntry(k, e, { parkForResume: true, parkActiveTurn: true })
          )
        );
        return;
      }
      const ids = new Set<string>([...sessions.keys(), ...parkedSessions.keys()]);
      await Promise.all([...ids].map((id) => disposeSession(id)));
    },
    stats: () => ({
      activeSessions: sessions.size,
      busySessions: [...sessions.values()].filter((e) => e.busy).length,
      spares: sparePool.stats().count
    }),
    sessions
  };
}
