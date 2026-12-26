/**
 * acpRebase.ts — pure planning and prompt helpers for tail-incremental
 * `parkRebase` of parked ACP sessions.
 *
 * No electron imports: this module is safe to bundle into the sandbox worker
 * and to drive from plain-node selfchecks.
 */
import { createHash } from 'node:crypto';
import {
  findAcpCommonHistoryPrefix,
  hasFreshCompactionSummary,
  type AcpHistoryMessageSummary
} from './acpHistoryMatch.js';
import type { PersistedParkedSession } from './acpParkedStore.js';
import { isProcessAlive } from './acpRuntimeDirs.js';

export const DEFAULT_REBASE_TAIL_MAX_BYTES = 64 * 1024;
export const DEFAULT_REBASE_HOLDER_WAIT_MS = 6_000;
export const DEFAULT_REBASE_HOLDER_POLL_MS = 50;

export function computeRebaseRequestDigest(digests: readonly string[]): string {
  return createHash('sha256').update(digests.join('\n')).digest('hex');
}

export function isRebaseTailTooBig(
  messages: readonly any[],
  commonCount: number,
  historyEndIndex: number,
  maxTailBytes = DEFAULT_REBASE_TAIL_MAX_BYTES
): boolean {
  const start = Math.max(0, Math.floor(commonCount));
  const end = Math.max(start, Math.floor(historyEndIndex));
  const tail = messages.slice(start, end);
  if (tail.length === 0) return false;
  const tailBytes = Buffer.byteLength(JSON.stringify(tail), 'utf8');
  const totalBytes = Buffer.byteLength(JSON.stringify(messages), 'utf8');
  return tailBytes > maxTailBytes || tailBytes * 2 > totalBytes;
}

export type PlanAcpRebaseInput = {
  resumable: boolean;
  hasSentFirstTurn: boolean;
  systemDigestsMatch: boolean;
  modeCompatible: boolean;
  hasUnmarkedToolResults: boolean;
  expectedSummaries: readonly AcpHistoryMessageSummary[];
  incomingSummaries: readonly AcpHistoryMessageSummary[];
  incomingMessages: readonly any[];
  /** Index in incomingMessages where the current turn begins (messages[0..historyEndIndex) is prior history). */
  historyEndIndex: number;
  /** Whether reusing across a fresh client compaction fold is allowed (false blocks rebase on fresh fold). */
  compactionFoldAllowed?: boolean;
  minCommonMessages?: number; // default 1
  maxTailBytes?: number; // default DEFAULT_REBASE_TAIL_MAX_BYTES
};

export type AcpRebasePlan = {
  commonCount: number;
  beyond: boolean;
  matchKind: 'exact' | 'tolerant';
  reasons: string[];
  sharedDigests: string[];
  requestDigest: string;
  requestCount: number;
};

export function planAcpRebase(input: PlanAcpRebaseInput): AcpRebasePlan | null {
  if (
    !input.resumable ||
    !input.hasSentFirstTurn ||
    !input.systemDigestsMatch ||
    !input.modeCompatible ||
    input.hasUnmarkedToolResults
  ) {
    return null;
  }
  if (input.expectedSummaries.length === 0 || input.incomingSummaries.length < 2) {
    return null;
  }
  const prefix = findAcpCommonHistoryPrefix(
    input.expectedSummaries,
    input.incomingSummaries,
    input.incomingSummaries.length - 1
  );
  const minCommon = Math.max(1, Math.floor(input.minCommonMessages ?? 1));
  if (prefix.commonCount < minCommon || !prefix.kind) return null;
  const hasNonSystemShared = input.incomingSummaries
    .slice(0, prefix.commonCount)
    .some((s) => s.role !== 'system' && s.role !== 'developer');
  if (!hasNonSystemShared) return null;
  if (
    hasFreshCompactionSummary(input.expectedSummaries, input.incomingSummaries) &&
    input.compactionFoldAllowed !== true
  ) {
    return null;
  }
  if (
    isRebaseTailTooBig(
      input.incomingMessages,
      prefix.commonCount,
      input.historyEndIndex,
      input.maxTailBytes
    )
  ) {
    return null;
  }
  const beyond = prefix.commonCount < input.expectedSummaries.length;
  const sharedDigests = input.incomingSummaries
    .slice(0, prefix.commonCount)
    .map((s) => s.digest);
  const requestCount = input.incomingSummaries.length;
  const requestDigest = computeRebaseRequestDigest(
    input.incomingSummaries.map((s) => s.digest)
  );
  return {
    commonCount: prefix.commonCount,
    beyond,
    matchKind: prefix.kind,
    reasons: prefix.reasons,
    sharedDigests,
    requestDigest,
    requestCount
  };
}

export function matchesParkedRebaseRequest(
  parked: PersistedParkedSession,
  incomingDigests: readonly string[]
): boolean {
  if (parked.rebase !== true) return false;
  const count = parked.sentMessageDigests.length;
  if (count < 1 || count >= incomingDigests.length) return false;
  if (
    typeof parked.rebaseRequestCount !== 'number' ||
    !Number.isSafeInteger(parked.rebaseRequestCount) ||
    parked.rebaseRequestCount < count ||
    parked.rebaseRequestCount > incomingDigests.length
  ) {
    return false;
  }
  if (
    typeof parked.rebaseRequestDigest !== 'string' ||
    parked.rebaseRequestDigest.length === 0
  ) {
    return false;
  }
  return (
    parked.rebaseRequestDigest ===
    computeRebaseRequestDigest(incomingDigests.slice(0, parked.rebaseRequestCount))
  );
}

function summarizeToolCall(tc: any): string {
  const name =
    typeof tc?.function?.name === 'string'
      ? tc.function.name
      : typeof tc?.name === 'string'
        ? tc.name
        : '';
  const rawArgs = tc?.function?.arguments ?? tc?.arguments ?? tc?.args ?? '';
  let args: string;
  if (typeof rawArgs === 'string') {
    args = rawArgs;
  } else if (rawArgs === undefined || rawArgs === null) {
    args = '';
  } else {
    try {
      args = JSON.stringify(rawArgs);
    } catch {
      args = String(rawArgs);
    }
  }
  args = args.replace(/\s+/g, ' ').trim();
  if (args.length > 80) args = `${args.slice(0, 80)}...`;
  const label = name || 'tool';
  return args ? `${label} ${args}` : label;
}

function extractVisibleText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (
        part &&
        typeof part === 'object' &&
        (part as any).type === 'text' &&
        typeof (part as any).text === 'string'
      ) {
        parts.push((part as any).text);
      }
    }
    return parts.join(' ');
  }
  return '';
}

export function buildRebaseAnchorDescription(sharedMessages: readonly any[]): string {
  const last = sharedMessages[sharedMessages.length - 1];

  if (last?.role === 'tool') {
    for (let i = sharedMessages.length - 2; i >= 0; i--) {
      const candidate = sharedMessages[i];
      if (!Array.isArray(candidate?.tool_calls)) continue;
      for (const tc of candidate.tool_calls) {
        if (tc && tc.id === last.tool_call_id) {
          return `the result of your ${summarizeToolCall(tc)} call`;
        }
      }
    }
    return 'the tool result the client kept last';
  }

  if (
    last?.role === 'assistant' &&
    Array.isArray(last.tool_calls) &&
    last.tool_calls.length > 0
  ) {
    const calls = last.tool_calls.map(summarizeToolCall).join(', ');
    return `your ${calls} call${last.tool_calls.length > 1 ? 's' : ''}`;
  }

  const text = extractVisibleText(last?.content).replace(/\s+/g, ' ').trim();
  if (text.length > 0) {
    const words = text.length > 80 ? `${text.slice(0, 80)}...` : text;
    const subject = last?.role === 'assistant' ? 'your message' : "the user's message";
    return `${subject} that begins "${words}"`;
  }
  return last?.role === 'assistant'
    ? 'your last message the client kept'
    : "the user's last message the client kept";
}

export function buildRebasedPromptPrefix(opts: {
  sharedMessages: readonly any[];
  beyond: boolean;
  hasTailHistory: boolean;
}): string {
  if (opts.beyond === true) {
    const anchor = buildRebaseAnchorDescription(opts.sharedMessages);
    const lead = `Everything in this session after ${anchor} is not in the client's conversation (the user interrupted or rewrote it); treat it as never done.`;
    return opts.hasTailHistory
      ? `${lead} The conversation goes on from there as the client has it:`
      : `${lead} The conversation goes on from there:`;
  }
  return opts.hasTailHistory
    ? 'The conversation since then goes on as the client has it:'
    : '';
}

export async function waitForRebaseHolderGone(opts: {
  acpSessionId: string;
  holderPid?: number;
  stoppingPromises?: ReadonlyMap<string, Promise<void>>;
  waitMs?: number;
  pollMs?: number;
  isAlive?: (pid: number) => boolean;
  sleep?: (ms: number) => Promise<void>;
}): Promise<boolean> {
  let left = Math.max(0, opts.waitMs ?? DEFAULT_REBASE_HOLDER_WAIT_MS);

  const stopping = opts.stoppingPromises?.get(opts.acpSessionId);
  if (stopping) {
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), left);
    });
    const outcome = await Promise.race([
      stopping.then(
        () => 'done' as const,
        () => 'done' as const
      ),
      timeoutPromise
    ]);
    if (timer !== null) clearTimeout(timer);
    const elapsed = Math.max(0, Date.now() - started);
    left = Math.max(0, left - elapsed);
    if (outcome === 'timeout') return false;
  }

  if (
    typeof opts.holderPid === 'number' &&
    Number.isSafeInteger(opts.holderPid) &&
    opts.holderPid > 0
  ) {
    const holderPid = opts.holderPid;
    const aliveFn = opts.isAlive ?? isProcessAlive;
    const pollMs = Math.max(5, opts.pollMs ?? DEFAULT_REBASE_HOLDER_POLL_MS);
    const sleepFn =
      opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    while (aliveFn(holderPid)) {
      if (left <= 0) return false;
      const step = Math.min(pollMs, left);
      await sleepFn(step);
      left -= step;
    }
  }

  return true;
}
