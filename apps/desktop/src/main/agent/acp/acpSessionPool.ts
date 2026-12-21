/**
 * acpSessionPool.ts — multi-session isolated Antigravity (`agy acp`) pool and
 * OpenAI `/chat/completions` bridge.
 *
 * Each Fatiao session key owns a dedicated `agy acp` subprocess, scratch cwd
 * and loopback MCP bridge; different keys run fully in parallel, same key
 * serializes through a tail-chained per-session mutex. Requests are synced to
 * the isolated ACP session by message digests: an unchanged history prefix
 * sends only the appended messages, otherwise the ACP session is reopened and
 * the full history is replayed. Streaming emits OpenAI SSE chunks
 * (`reasoning_content` for thoughts, `content` for messages, `tool_calls`
 * when the agent calls a client tool via the MCP bridge — which also fires
 * `session/cancel` to stop the isolated turn immediately).
 *
 * No electron imports: transitively bundled into agentWorker.js.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { AcpStdioClient, buildIsolatedAcpEnv, killProcessTree } from './acpClient.js';
import {
  ACP_MCP_SERVER_NAME,
  startAcpMcpBridge,
  type AcpMcpBridgeHandle,
  type CapturedToolCall,
  type OpenAIToolDef
} from './acpMcpBridge.js';

export type AcpPoolOptions = {
  dataRoot: string;
  resolveBinary: (signal?: AbortSignal) => Promise<string>;
  maxProcesses?: number;
  /** Cap on concurrent `x-fatiao-sharing: 1` sessions. Defaults to half of maxProcesses. */
  maxSharingProcesses?: number;
  idleTtlMs?: number;
  spawnFn?: typeof import('node:child_process').spawn;
  killTreeFn?: (pid: number) => Promise<void>;
  argsOverride?: string[];
  /** Test seam: observe raw session/update params. Not part of the pool contract. */
  onUpdate?: (params: any) => void;
};

export type AcpSessionKey = { key: string; ephemeral: boolean };

const SESSION_HEADER_PRIORITY = [
  'x-fatiao-session-id',
  'x-session-id',
  'session-id',
  'session_id'
] as const;

function headerValue(headers: Record<string, string>, name: string): string {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() === wanted && typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return '';
}

/**
 * Resolve the pooling identity for a request. Explicit session headers win;
 * `prompt_cache_key` maps to a stable-but-evictable ("ephemeral") key;
 * otherwise a fresh ephemeral key is minted per request.
 */
export function extractFatiaoSessionKey(
  headers: Record<string, string>,
  body?: Record<string, unknown>
): AcpSessionKey {
  // Sharing (P2P) traffic is always isolated on a fresh ephemeral key: it
  // must never collide with, reuse, or evict a local desktop session.
  if (headerValue(headers, 'x-fatiao-sharing') === '1') {
    return { key: `sharing:${randomUUID()}`, ephemeral: true };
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
  /** ACP protocol session id returned by `session/new` (agy >= 1.6.1). */
  acpSessionId?: string;
  /** Origin of the request that created this entry. */
  origin: 'local' | 'sharing';
  currentModel?: string;
  currentToolsDigest?: string;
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
  disposeAll(): Promise<void>;
  stats(): { activeSessions: number; busySessions: number };
  sessions: Map<string, PoolEntry>;
}

type PoolExhaustedError = Error & { code: 'E_ACP_POOL_EXHAUSTED' };

function poolExhausted(): PoolExhaustedError {
  const err = new Error('E_ACP_POOL_EXHAUSTED') as PoolExhaustedError;
  err.code = 'E_ACP_POOL_EXHAUSTED';
  return err;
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

function digestMessage(msg: any): string {
  const role = typeof msg?.role === 'string' ? msg.role : '';
  const name = typeof msg?.name === 'string' ? msg.name : '';
  const toolCallId = typeof msg?.tool_call_id === 'string' ? msg.tool_call_id : '';
  const toolCalls = msg?.tool_calls ? JSON.stringify(msg.tool_calls) : '';
  return sha256Hex(JSON.stringify({ role, name, toolCallId, toolCalls, content: messageToText(msg) }));
}

function digestTools(tools: unknown): string {
  return sha256Hex(JSON.stringify(tools ?? []));
}

function isPrefix(prefix: readonly string[], full: readonly string[]): boolean {
  if (prefix.length > full.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (prefix[i] !== full[i]) return false;
  }
  return true;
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

function usageFromPromptResult(result: any): Record<string, number> | null {
  if (!result || typeof result !== 'object') return null;
  const candidates = [
    result._meta?.['antigravity']?.turnUsage,
    result._meta?.turnUsage,
    result.usage,
    result._meta?.usage
  ];
  for (const candidate of candidates) {
    if (candidate && typeof candidate === 'object') {
      const promptTokens =
        num(candidate.prompt_tokens) ?? num(candidate.inputTokens) ?? num(candidate.promptTokens) ?? 0;
      const completionTokens =
        num(candidate.completion_tokens) ??
        num(candidate.outputTokens) ??
        num(candidate.completionTokens) ??
        0;
      const total = num(candidate.total_tokens) ?? promptTokens + completionTokens;
      return {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: total
      };
    }
  }
  return null;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

type TurnOutcome = {
  reasoning: string;
  content: string;
  toolCalls: CapturedToolCall[];
  usage: Record<string, number> | null;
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
 * hidden ~11.5k agent scaffolding as input tokens and may report raw hidden
 * output tokens; both are bounded by what the caller actually sent/received
 * (and the requested max_tokens cap) so sharing fairness/quota checks stay
 * caller-based and cancelled turns still report non-zero usage.
 */
function normalizeSharingUsage(args: {
  promptText: string;
  tools?: OpenAIToolDef[];
  body?: any;
  outcome: TurnOutcome;
}): Record<string, number> | null {
  const { promptText, tools, body, outcome } = args;
  const hasRealOutput =
    Boolean(outcome.content) ||
    Boolean(outcome.reasoning) ||
    outcome.toolCalls.length > 0 ||
    outcome.usage !== null;
  if (!hasRealOutput) return null;

  const callerInputText =
    promptText + (tools && tools.length > 0 ? `\n${JSON.stringify(tools)}` : '');
  const estInput = Math.max(1, estimateCallerTokens(callerInputText));

  const deliveredOutputText =
    outcome.reasoning +
    outcome.content +
    (outcome.toolCalls.length > 0 ? JSON.stringify(outcome.toolCalls) : '');
  const estOutput =
    deliveredOutputText.length > 0 ? estimateCallerTokens(deliveredOutputText) : 0;

  const rawMaxTokens = num(body?.max_completion_tokens) ?? num(body?.max_tokens);
  const maxOutputCap =
    rawMaxTokens !== undefined && rawMaxTokens > 0 ? Math.floor(rawMaxTokens) : undefined;

  const promptTokens =
    outcome.usage && outcome.usage.prompt_tokens > 0
      ? Math.min(outcome.usage.prompt_tokens, estInput)
      : estInput;

  let rawOut =
    (outcome.usage?.completion_tokens ?? 0) > 0
      ? outcome.usage!.completion_tokens
      : estOutput;
  if (maxOutputCap !== undefined) rawOut = Math.min(rawOut, maxOutputCap);
  const completionTokens = Math.max(rawOut, deliveredOutputText.length > 0 ? 1 : 0);

  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens
  };
}

export function createAcpSessionPool(opts: AcpPoolOptions): AcpSessionPool {
  const {
    dataRoot,
    resolveBinary,
    maxProcesses = 6,
    maxSharingProcesses,
    idleTtlMs = 10 * 60 * 1000,
    spawnFn = nodeSpawn as any,
    killTreeFn = killProcessTree,
    argsOverride,
    onUpdate
  } = opts;
  const sharingLimit = Math.min(
    maxProcesses,
    Math.max(1, Math.floor(maxSharingProcesses ?? maxProcesses / 2))
  );

  const sessions = new Map<string, PoolEntry>();
  /** In-flight first-creations per key: dedupes concurrent first turns for a
   *  brand-new key, which otherwise could double-spawn processes/bridges
   *  (the entry only enters `sessions` after the async spawn completes). */
  const creating = new Map<string, Promise<PoolEntry>>();
  /** Creations that have passed the serialized capacity gate (capacityTurn)
   *  and are not yet present in `sessions`, tagged with their origin. */
  const admittedCreating = new Map<string, 'local' | 'sharing'>();

  const scratchDirFor = (key: string): string =>
    join(dataRoot, 'acp-workspaces', sha256Hex(key).slice(0, 24));

  const disposeEntry = async (key: string, entry: PoolEntry): Promise<void> => {
    if (entry.disposePromise) {
      await entry.disposePromise;
      return;
    }
    entry.disposePromise = (async (): Promise<void> => {
      entry.turnHandler = null;
      if (sessions.get(key) === entry) sessions.delete(key);
      // Wait for an in-flight turn to unwind before tearing the entry down.
      try {
        await entry.tail;
      } catch {
        // Tail never rejects by construction; belt and braces.
      }
      await entry.client.close().catch(() => {});
      await entry.bridge.close().catch(() => {});
      await rm(entry.cwd, { recursive: true, force: true }).catch(() => {});
    })();
    await entry.disposePromise;
  };

  const disposeSession = async (sessionId: string): Promise<void> => {
    const entry = sessions.get(sessionId);
    if (!entry) return;
    await disposeEntry(sessionId, entry);
  };

  const sweepIdle = (): void => {
    const now = Date.now();
    for (const [key, entry] of [...sessions]) {
      if (entry.client.isClosed) {
        void disposeEntry(key, entry).catch(() => {});
        continue;
      }
      if (!entry.busy && now - entry.lastUsed > idleTtlMs) {
        void disposeEntry(key, entry).catch(() => {});
      }
    }
  };
  const sweepTimer = setInterval(sweepIdle, Math.max(1000, Math.floor(idleTtlMs / 2)));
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
    let lruKey: string | undefined;
    let lruUsedAt = Number.POSITIVE_INFINITY;
    for (const [key, entry] of sessions) {
      if (entry.busy) continue;
      if (origin && entry.origin !== origin) continue;
      if (entry.lastUsed < lruUsedAt) {
        lruUsedAt = entry.lastUsed;
        lruKey = key;
      }
    }
    if (lruKey === undefined) return false;
    await disposeSession(lruKey);
    return true;
  };

  const createSession = async (key: string, origin: 'local' | 'sharing'): Promise<PoolEntry> => {
    const cwd = scratchDirFor(key);
    await mkdir(cwd, { recursive: true, mode: 0o700 });
    await chmod(cwd, 0o700).catch(() => {});
    const binaryPath = await resolveBinary();
    const bridge = await startAcpMcpBridge();

    const entry: PoolEntry = {
      client: undefined as unknown as AcpStdioClient,
      bridge,
      cwd,
      lastUsed: Date.now(),
      busy: false,
      sentMessageDigests: [],
      origin,
      turnHandler: null,
      tail: Promise.resolve(),
      disposePromise: null
    };
    const client = new AcpStdioClient(binaryPath, cwd, {
      env: buildIsolatedAcpEnv(),
      spawnFn: spawnFn as typeof nodeSpawn,
      killTreeFn,
      argsOverride,
      onSessionUpdate: (params: any) => {
        try {
          onUpdate?.(params);
        } catch {
          // Observer must never break routing.
        }
        entry.turnHandler?.(params);
      }
    });
    entry.client = client;
    sessions.set(key, entry);
    return entry;
  };

  const getOrCreateSession = async (key: string, origin: 'local' | 'sharing'): Promise<PoolEntry> => {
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
    const turn = capacityTurn();
    let resolvePending!: (entry: PoolEntry) => void;
    let rejectPending!: (reason?: unknown) => void;
    const pending = new Promise<PoolEntry>((resolve, reject) => {
      resolvePending = resolve;
      rejectPending = reject;
    });
    // Reserve before awaiting the capacity turn so later cold starts count it.
    creating.set(key, pending);
    void (async () => {
      const release = await turn;
      try {
        if (origin === 'sharing') {
          while (
            activeOrCreatingByOrigin('sharing') >= sharingLimit ||
            activeOrCreating() >= maxProcesses
          ) {
            // Sharing may only reclaim idle sharing slots; it must NEVER
            // evict a local desktop session or exceed maxSharingProcesses.
            const evicted = await evictOneIdle('sharing');
            if (!evicted) throw poolExhausted();
          }
        } else {
          while (activeOrCreating() >= maxProcesses) {
            // Local requests prefer evicting idle sharing entries first, then
            // fall back to LRU idle local entries.
            if (await evictOneIdle('sharing')) continue;
            if (!(await evictOneIdle('local'))) throw poolExhausted();
          }
        }
        admittedCreating.set(key, origin);
      } catch (err) {
        if (creating.get(key) === pending) creating.delete(key);
        release();
        rejectPending(err);
        return;
      }
      release();
      try {
        const entry = await createSession(key, origin);
        resolvePending(entry);
      } catch (err) {
        if (creating.get(key) === pending) creating.delete(key);
        rejectPending(err);
      } finally {
        admittedCreating.delete(key);
      }
    })();
    try {
      return await pending;
    } finally {
      if (creating.get(key) === pending) creating.delete(key);
    }
  };

  /** Open a fresh ACP session on the entry's process (best-effort close first). */
  const openAcpSession = async (
    entry: PoolEntry,
    opts2: { model?: string; tools?: OpenAIToolDef[]; signal: AbortSignal }
  ): Promise<void> => {
    if (entry.acpSessionId) {
      const previousSessionId = entry.acpSessionId;
      await entry.client
        .request('session/close', { sessionId: previousSessionId }, { timeoutMs: 3000 })
        .catch(() => {});
      entry.acpSessionId = undefined;
    }
    entry.sentMessageDigests = [];
    entry.currentModel = undefined;
    const mcpServers =
      opts2.tools && opts2.tools.length > 0
        ? [
            {
              name: ACP_MCP_SERVER_NAME,
              url: entry.bridge.url,
              headers: { Authorization: `Bearer ${entry.bridge.bearer}` }
            }
          ]
        : [];
    const res: any = await entry.client.request(
      'session/new',
      { cwd: entry.cwd, mcpServers },
      { signal: opts2.signal, timeoutMs: 30_000 }
    );
    entry.acpSessionId =
      typeof res?.sessionId === 'string' && res.sessionId.trim()
        ? res.sessionId.trim()
        : undefined;
    if (opts2.model && opts2.model !== entry.currentModel) {
      await entry.client
        .request(
          'session/set_model',
          {
            ...(entry.acpSessionId ? { sessionId: entry.acpSessionId } : {}),
            modelId: opts2.model
          },
          { signal: opts2.signal, timeoutMs: 10_000 }
        )
        .catch(() => {});
      entry.currentModel = opts2.model;
    }
  };

  const runTurn = async (
    entry: PoolEntry,
    args: {
      promptText: string;
      signal: AbortSignal;
      onReasoning?: (text: string) => void;
      onContent?: (text: string) => void;
      onToolCall?: (tc: CapturedToolCall) => void;
    }
  ): Promise<TurnOutcome> => {
    const outcome: TurnOutcome = {
      reasoning: '',
      content: '',
      toolCalls: [],
      usage: null,
      cancelled: false
    };
    let sawToolCall = false;
    let resolveDone: (() => void) | null = null;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const finish = (): void => {
      if (resolveDone) {
        const r = resolveDone;
        resolveDone = null;
        r();
      }
    };

    const normalizeToolCall = (tc: CapturedToolCall): CapturedToolCall => {
      const prefix = `${ACP_MCP_SERVER_NAME}__`;
      return tc.name.startsWith(prefix) ? { ...tc, name: tc.name.slice(prefix.length) } : tc;
    };
    entry.bridge.beginTurn((tc) => {
      const normalized = normalizeToolCall(tc);
      outcome.toolCalls.push(normalized);
      if (!sawToolCall) {
        sawToolCall = true;
        args.onToolCall?.(normalized);
        // Stop the isolated agent immediately; the client tool result arrives
        // as OpenAI messages on the next turn.
        try {
          entry.client.notify(
            'session/cancel',
            entry.acpSessionId ? { sessionId: entry.acpSessionId } : {}
          );
        } catch {
          // Process died while capturing the tool call; the turn outcome below
          // carries the failure if the prompt also rejects.
        }
        finish();
      }
    });

    entry.turnHandler = (params: any) => {
      const update = params && typeof params === 'object' ? (params.update ?? params) : params;
      const updateType = typeof params?.update?.sessionUpdate === 'string'
        ? params.update.sessionUpdate
        : typeof params?.sessionUpdate === 'string'
          ? params.sessionUpdate
          : typeof update?.sessionUpdate === 'string'
            ? update.sessionUpdate
            : '';
      const text = textFromChunk(params);
      if (updateType === 'usage_update') {
        const u = usageFromPromptResult(update) ?? usageFromPromptResult(params);
        if (u) outcome.usage = u;
      } else if (updateType === 'agent_thought_chunk' || updateType === 'agent_thought') {
        outcome.reasoning += text;
        if (text) args.onReasoning?.(text);
      } else if (
        updateType === 'agent_message_chunk' ||
        updateType === 'agent_message' ||
        updateType === 'agent_message_text'
      ) {
        outcome.content += text;
        if (text) args.onContent?.(text);
      } else if (updateType === 'tool_call' || updateType === 'tool_call_update') {
        // Tool progress from agy built-ins is deliberately not surfaced: only
        // client tools (via the MCP bridge) may produce tool_calls deltas.
      }
    };

    const promptPromise = entry.client.request(
      'session/prompt',
      {
        ...(entry.acpSessionId ? { sessionId: entry.acpSessionId } : {}),
        prompt: [{ type: 'text', text: args.promptText }]
      },
      { signal: args.signal, timeoutMs: 0 }
    );
    promptPromise.then(
      (result: any) => {
        const u = usageFromPromptResult(result);
        if (u) outcome.usage = u;
        finish();
      },
      (error: unknown) => {
        if (args.signal.aborted) outcome.cancelled = true;
        else if (!sawToolCall) {
          outcome.error = error instanceof Error ? error : new Error(String(error));
        }
        finish();
      }
    );
    const onAbort = (): void => {
      outcome.cancelled = true;
      try {
        entry.client.notify(
          'session/cancel',
          entry.acpSessionId ? { sessionId: entry.acpSessionId } : {}
        );
      } catch {
        // Process died while aborting; nothing left to cancel.
      }
      finish();
    };
    args.signal.addEventListener('abort', onAbort, { once: true });

    try {
      await done;
    } finally {
      args.signal.removeEventListener('abort', onAbort);
      if (entry.turnHandler) entry.turnHandler = null;
      if (sawToolCall) {
        // Let the cancelled prompt settle so its updates cannot leak into the
        // next turn on this entry.
        await Promise.race([
          promptPromise.catch(() => undefined),
          new Promise<void>((r) => {
            const t = setTimeout(r, 3000);
            t.unref();
          })
        ]);
      }
      // Drain any just-captured calls that raced the await above.
      for (const tc of entry.bridge.takeCapturedToolCalls()) {
        if (!outcome.toolCalls.some((existing) => existing.id === tc.id)) {
          outcome.toolCalls.push(normalizeToolCall(tc));
        }
      }
    }
    return outcome;
  };

  const jsonError = (status: number, code: string, message: string): Response =>
    new Response(JSON.stringify({ error: { message, type: 'invalid_request_error', code } }), {
      status,
      headers: { 'content-type': 'application/json' }
    });

  const promptErrorResponse = (error: Error): Response => {
    const message = (error.message || String(error)).slice(0, 400);
    const lower = message.toLowerCase();
    const rpcCode = (error as { code?: unknown }).code;
    let status = 502;
    let code = 'E_ACP_UPSTREAM_ERROR';
    if (
      rpcCode === 'E_OAUTH_EXPIRED' ||
      /\b401\b|unauthor|authentication|auth required|not logged in|please sign in|login required|credential expired/.test(lower)
    ) {
      status = 401;
      code = 'E_ACP_AUTH_REQUIRED';
    } else if (/\b429\b|rate.?limit|too many requests|quota exceeded|resource_exhausted/.test(lower)) {
      status = 429;
      code = 'E_ACP_RATE_LIMITED';
    } else if (/process exited|client is closed|acp client closed|broken pipe|epipe|enoent|not running/.test(lower)) {
      status = 503;
      code = 'E_ACP_UNAVAILABLE';
    }
    return jsonError(status, code, message);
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
    const model = typeof body?.model === 'string' && body.model.length > 0 ? body.model : 'antigravity';
    const tools: OpenAIToolDef[] | undefined = Array.isArray(body?.tools) ? body.tools : undefined;
    const wantsStream = body?.stream !== false;
    const includeUsage = body?.stream_options?.include_usage === true;
    const isSharing = headerValue(req.headers, 'x-fatiao-sharing') === '1';
    const origin: 'local' | 'sharing' = isSharing ? 'sharing' : 'local';
    const { key, ephemeral } = extractFatiaoSessionKey(req.headers, body);

    let entry: PoolEntry;
    try {
      entry = await getOrCreateSession(key, origin);
    } catch (err) {
      if ((err as PoolExhaustedError)?.code === 'E_ACP_POOL_EXHAUSTED') {
        return jsonError(503, 'E_ACP_POOL_EXHAUSTED', 'ACP session pool exhausted: all sessions are busy');
      }
      throw err;
    }

    // Tail-chained per-session mutex: chain onto the previous turn, then mark
    // busy only once this turn actually starts (identity-checked cleanup).
    let releaseTurn: (() => void) | null = null;
    const previousTail = entry.tail;
    const myTail = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    entry.tail = previousTail.then(() => myTail);

    const run = async (): Promise<Response> => {
      entry.busy = true;
      entry.lastUsed = Date.now();
      const turnAbort = new AbortController();
      const onCtxAbort = (): void => turnAbort.abort(ctx.signal.reason);
      if (ctx.signal.aborted) turnAbort.abort(ctx.signal.reason);
      ctx.signal.addEventListener('abort', onCtxAbort, { once: true });

      // Idempotent cleanup: exactly one of the many exit paths (fast-path,
      // non-streaming, live streaming completion, pre-first-chunk error,
      // consumer cancel) actually releases the per-session mutex and disposes
      // an ephemeral entry. Never run before the turn has actually unwound.
      let cleaned = false;
      const cleanup = async (): Promise<void> => {
        if (cleaned) return;
        cleaned = true;
        ctx.signal.removeEventListener('abort', onCtxAbort);
        entry.busy = false;
        entry.lastUsed = Date.now();
        releaseTurn?.();
        if (ephemeral) {
          await disposeEntry(key, entry);
        }
      };

      const completionId = `chatcmpl-${randomUUID()}`;
      const created = Math.floor(Date.now() / 1000);

      // Streams a single turn in real time. Resolves as soon as the first
      // text/reasoning delta is committed, or when the turn settles before any
      // delta arrived (tool-call-only / empty / error). Pre-first-chunk errors
      // surface as a real HTTP JSON error response so upstream failover still
      // works; post-commit errors close the stream without faking `[DONE]`.
      const streamTurn = (promptText: string, digests: string[]): Promise<Response> => {
        const encoder = new TextEncoder();
        let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
        let resolved = false;
        let resolveResponse!: (response: Response) => void;
        const responsePromise = new Promise<Response>((resolve) => {
          resolveResponse = resolve;
        });
        const readable = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
          },
          cancel() {
            // Consumer hung up: cancel the isolated ACP turn immediately so
            // the mutex/ephemeral entry unwind via the normal completion path.
            try {
              turnAbort.abort(new Error('Stream cancelled by consumer'));
            } catch {
              // Already aborted; the turn is unwinding.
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
        const onReasoning = (text: string): void => {
          if (!text) return;
          sseChunk({ reasoning_content: text }, null);
          commit();
        };
        const onContent = (text: string): void => {
          if (!text) return;
          sseChunk({ content: text }, null);
          commit();
        };

        void runTurn(entry, { promptText, signal: turnAbort.signal, onReasoning, onContent })
          .then(async (outcome) => {
            if (outcome.error) {
              await cleanup();
              if (!resolved) {
                resolved = true;
                resolveResponse(promptErrorResponse(outcome.error));
                return;
              }
              // Mid-stream error: close without a fake finish_reason/[DONE] so
              // the caller and relayProtocol detect an incomplete stream.
              try {
                streamController?.close();
              } catch {
                // Already closed/cancelled by the consumer.
              }
              return;
            }
            if (!outcome.cancelled) entry.sentMessageDigests = digests;
            if (isSharing) {
              outcome.usage = normalizeSharingUsage({ promptText, tools, body, outcome });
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
            send('data: [DONE]\n\n');
            // Cleanup BEFORE closing so an ephemeral entry is fully removed and
            // disposed by the time the consumer reaches EOF.
            await cleanup();
            try {
              streamController?.close();
            } catch {
              // Already closed/cancelled by the consumer.
            }
            commit();
          })
          .catch(async (err: unknown) => {
            await cleanup().catch(() => {});
            if (!resolved) {
              resolved = true;
              resolveResponse(
                promptErrorResponse(err instanceof Error ? err : new Error(String(err)))
              );
              return;
            }
            try {
              streamController?.close();
            } catch {
              // Already closed/cancelled by the consumer.
            }
          });

        return responsePromise;
      };

      const runPrompt = async (promptText: string, digests: string[]): Promise<Response> => {
        if (!wantsStream) {
          const outcome = await runTurn(entry, { promptText, signal: turnAbort.signal });
          if (outcome.error) {
            await cleanup();
            return promptErrorResponse(outcome.error);
          }
          if (!outcome.cancelled) entry.sentMessageDigests = digests;
          if (isSharing) {
            outcome.usage = normalizeSharingUsage({ promptText, tools, body, outcome });
          }
          const response = respond(outcome, model, false, includeUsage);
          await cleanup();
          return response;
        }
        return streamTurn(promptText, digests);
      };

      try {
        const digests = messages.map(digestMessage);
        const toolsDigest = digestTools(tools);
        const toolsChanged = entry.currentToolsDigest !== toolsDigest;
        const modelChanged = entry.currentModel !== model;
        const prefixMatches = isPrefix(entry.sentMessageDigests, digests);

        if (!prefixMatches || toolsChanged || modelChanged) {
          // agy >= 1.6.1 queries MCP tools/list synchronously during
          // session/new; tools must be registered on the bridge BEFORE the
          // session is opened or the agent caches an empty tool list.
          entry.bridge.setTools(tools ?? []);
          await openAcpSession(entry, { model, tools, signal: turnAbort.signal });
          entry.currentToolsDigest = toolsDigest;
          const historyText = buildPromptText(messages);
          const hasToolHistory = messages.some(
            (m) =>
              m?.role === 'tool' ||
              (m?.role === 'assistant' && Array.isArray(m?.tool_calls) && m.tool_calls.length > 0)
          );
          const instructions: string[] = [];
          if (tools && tools.length > 0) instructions.push(TOOL_USAGE_INSTRUCTION);
          if (hasToolHistory) instructions.push(TOOL_HISTORY_REPLAY_INSTRUCTION);
          const promptText =
            instructions.length > 0
              ? `${instructions.join('\n\n')}\n\n${historyText}`
              : historyText;
          return await runPrompt(promptText, digests);
        }

        entry.bridge.setTools(tools ?? []);
        const newMessages = messages.slice(entry.sentMessageDigests.length);
        const promptText =
          newMessages.length > 0 ? buildPromptText(newMessages) : '';
        if (newMessages.length === 0 || promptText.trim().length === 0) {
          const response = respond(
            { reasoning: '', content: '', toolCalls: [], usage: null, cancelled: false },
            model,
            wantsStream,
            includeUsage
          );
          await cleanup();
          return response;
        }
        return await runPrompt(promptText, digests);
      } catch (err) {
        await cleanup().catch(() => {});
        throw err;
      }
    };

    const respond = (
      outcome: TurnOutcome,
      respModel: string,
      stream: boolean,
      withUsage: boolean
    ): Response => {
      const completionId = `chatcmpl-${randomUUID()}`;
      const created = Math.floor(Date.now() / 1000);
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

    await previousTail;
    return run();
  };

  return {
    handleChatCompletions,
    disposeSession,
    disposeSessions: async (sessionIds: readonly string[]) => {
      await Promise.all(sessionIds.map((id) => disposeSession(id)));
    },
    disposeAll: async () => {
      clearInterval(sweepTimer);
      await Promise.all([...sessions.keys()].map((id) => disposeSession(id)));
    },
    stats: () => ({
      activeSessions: sessions.size,
      busySessions: [...sessions.values()].filter((e) => e.busy).length
    }),
    sessions
  };
}
