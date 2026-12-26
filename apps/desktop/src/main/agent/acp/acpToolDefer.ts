/**
 * acpToolDefer.ts — pure state machine for client tool calls that outlive
 * `agy`'s fixed 180-second MCP `tools/call` deadline.
 *
 * When a long-running client tool does not finish before the deadline, the
 * bridge answers the MCP call with a non-error "still running" notice and
 * coalesces identical repeat polling calls from the model onto the original
 * in-flight execution (instead of starting the tool twice). A late client
 * result is either delivered to a waiting poller or injected through a
 * follow-up prompt when the model already ended its turn.
 *
 * No electron imports: this module is bundled into agentWorker.js.
 */

export const DEFAULT_ACP_MCP_CALL_DEADLINE_MS = 150_000;
export const DEFAULT_ACP_SELF_POLL_LIMIT = 8;
export const DEFAULT_ACP_SELF_POLL_IDLE_TIMEOUT_MS = 20 * 60 * 1000;

export const ACP_SELF_POLL_GAVE_UP_NOTE =
  'ACP bridge: gave up waiting for this tool because the client did not return a result in time; stop this turn.';

export type AcpDeferredToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

export type AcpDeferredCallRecord = {
  callId: string;
  bridgeCallId: string;
  toolName: string;
  argsKey: string;
  deferred: boolean;
  stillRunningCount: number;
  lateDelivered: boolean;
  result?: AcpDeferredToolResult;
  waiterBridgeCallIds: string[];
};

export type AcpDeferredRepeatDecision =
  | { action: 'none' }
  | { action: 'deliver_now'; callId: string; result: AcpDeferredToolResult }
  | { action: 'cap_exceeded'; callId: string; reason: 'poll_limit' | 'idle_timeout'; message: string }
  | { action: 'wait'; callId: string };

export type AcpDeferredCallTrackerOptions = {
  selfPollLimit?: number;
  selfPollIdleTimeoutMs?: number;
};

function canonicalizeValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null) return null;
  const kind = typeof value;
  if (kind === 'undefined') return undefined;
  if (kind === 'bigint') return `${String(value)}n`;
  if (kind !== 'object') {
    if (kind === 'number' && !Number.isFinite(value)) return String(value);
    if (kind === 'function' || kind === 'symbol') return String(value);
    return value;
  }

  const objectValue = value as object;
  if (seen.has(objectValue)) return '[Circular]';
  seen.add(objectValue);
  try {
    if (Array.isArray(objectValue)) {
      return objectValue.map((item) => {
        const canonical = canonicalizeValue(item, seen);
        return canonical === undefined ? null : canonical;
      });
    }
    const record = objectValue as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      const canonical = canonicalizeValue(record[key], seen);
      if (canonical !== undefined) out[key] = canonical;
    }
    return out;
  } finally {
    seen.delete(objectValue);
  }
}

export function canonicalToolArgsKey(args: unknown): string {
  try {
    const canonical = canonicalizeValue(args, new WeakSet<object>());
    if (canonical === undefined) return 'undefined';
    const serialized = JSON.stringify(canonical);
    return serialized === undefined ? 'undefined' : serialized;
  } catch {
    try {
      return JSON.stringify(String(args));
    } catch {
      return '"[unserializable]"';
    }
  }
}

export function buildAcpStillRunningMessage(toolName: string): string {
  return `${toolName} is still running in the client; no result yet. To keep waiting, call ${toolName} again with exactly the same arguments. That waits for this run and does not start it twice.`;
}

export function buildAcpLateToolResultsPrompt(
  items: ReadonlyArray<{
    callId: string;
    toolName: string;
    result: AcpDeferredToolResult;
  }>
): string {
  const blocks = items.map((item) => {
    const content = Array.isArray(item.result?.content) ? item.result.content : [];
    const text = content
      .filter(
        (part): part is { type: 'text'; text: string } =>
          Boolean(part) &&
          typeof part === 'object' &&
          (part as any).type === 'text' &&
          typeof (part as any).text === 'string'
      )
      .map((part) => part.text)
      .join('');
    const errorMarker = item.result?.isError ? ' [error]' : '';
    return `Tool ${item.toolName} (callId: ${item.callId})${errorMarker} returned:\n${text}`;
  });

  const lines: string[] = ['Late tool result(s) arrived from the client:', ''];
  blocks.forEach((block, index) => {
    if (index > 0) lines.push('');
    lines.push(block);
  });
  lines.push('', 'Continue from the tool result(s) above and complete the user request.');
  return lines.join('\n');
}

export type AcpDeferredCallTracker = {
  registerCall(input: {
    callId: string;
    bridgeCallId: string;
    toolName: string;
    args: unknown;
  }): AcpDeferredCallRecord;
  markDeferred(callId: string): {
    callId: string;
    bridgeCallId: string;
    stillRunningCount: number;
    message: string;
  } | null;
  matchRepeatCall(input: {
    bridgeCallId: string;
    toolName: string;
    args: unknown;
    now?: number;
    lastClientActivityAt: number;
  }): AcpDeferredRepeatDecision;
  expireWaiter(bridgeCallId: string): {
    callId: string;
    stillRunningCount: number;
    message: string;
  } | null;
  removeWaiter(bridgeCallId: string): void;
  deliverClientResult(
    callId: string,
    result: AcpDeferredToolResult
  ): {
    wasDeferred: boolean;
    alreadyDelivered: boolean;
    waiterBridgeCallIds: string[];
  };
  /** Returns deferred calls whose client result has NOT yet been delivered to agy (either awaiting client result or holding an undelivered result). */
  getUndeliveredDeferredCalls(): AcpDeferredCallRecord[];
  /** Returns deferred calls that ALREADY have a client result ready to inject via follow-up prompt, and marks them lateDelivered = true. */
  takeReadyLateResults(): Array<{
    callId: string;
    toolName: string;
    result: AcpDeferredToolResult;
  }>;
  hasPendingDeferredCalls(): boolean;
  getCall(callId: string): AcpDeferredCallRecord | undefined;
  clear(): void;
};

export function createAcpDeferredCallTracker(
  opts?: AcpDeferredCallTrackerOptions
): AcpDeferredCallTracker {
  const selfPollLimit = opts?.selfPollLimit ?? DEFAULT_ACP_SELF_POLL_LIMIT;
  const selfPollIdleTimeoutMs =
    opts?.selfPollIdleTimeoutMs ?? DEFAULT_ACP_SELF_POLL_IDLE_TIMEOUT_MS;

  const calls = new Map<string, AcpDeferredCallRecord>();
  const bridgeCallToCallId = new Map<string, string>();

  const releaseWaiterBridgeIds = (call: AcpDeferredCallRecord): void => {
    for (const waiterBridgeCallId of call.waiterBridgeCallIds) {
      if (bridgeCallToCallId.get(waiterBridgeCallId) === call.callId) {
        bridgeCallToCallId.delete(waiterBridgeCallId);
      }
    }
  };

  return {
    registerCall(input) {
      const record: AcpDeferredCallRecord = {
        callId: input.callId,
        bridgeCallId: input.bridgeCallId,
        toolName: input.toolName,
        argsKey: canonicalToolArgsKey(input.args),
        deferred: false,
        stillRunningCount: 0,
        lateDelivered: false,
        waiterBridgeCallIds: []
      };
      calls.set(record.callId, record);
      bridgeCallToCallId.set(record.bridgeCallId, record.callId);
      return record;
    },

    markDeferred(callId) {
      const call = calls.get(callId);
      if (!call || call.deferred || call.result !== undefined) return null;
      call.deferred = true;
      call.stillRunningCount = 1;
      return {
        callId: call.callId,
        bridgeCallId: call.bridgeCallId,
        stillRunningCount: call.stillRunningCount,
        message: buildAcpStillRunningMessage(call.toolName)
      };
    },

    matchRepeatCall(input) {
      const argsKey = canonicalToolArgsKey(input.args);
      const now = input.now ?? Date.now();
      let matched: AcpDeferredCallRecord | undefined;
      for (const call of calls.values()) {
        if (
          call.deferred &&
          !call.lateDelivered &&
          call.toolName === input.toolName &&
          call.argsKey === argsKey
        ) {
          matched = call;
          break;
        }
      }
      if (!matched) return { action: 'none' };

      if (matched.result !== undefined) {
        matched.lateDelivered = true;
        releaseWaiterBridgeIds(matched);
        matched.waiterBridgeCallIds = [];
        return { action: 'deliver_now', callId: matched.callId, result: matched.result };
      }

      if (matched.stillRunningCount >= selfPollLimit) {
        return {
          action: 'cap_exceeded',
          callId: matched.callId,
          reason: 'poll_limit',
          message: ACP_SELF_POLL_GAVE_UP_NOTE
        };
      }

      if (now - input.lastClientActivityAt >= selfPollIdleTimeoutMs) {
        return {
          action: 'cap_exceeded',
          callId: matched.callId,
          reason: 'idle_timeout',
          message: ACP_SELF_POLL_GAVE_UP_NOTE
        };
      }

      if (!matched.waiterBridgeCallIds.includes(input.bridgeCallId)) {
        matched.waiterBridgeCallIds.push(input.bridgeCallId);
      }
      bridgeCallToCallId.set(input.bridgeCallId, matched.callId);
      return { action: 'wait', callId: matched.callId };
    },

    expireWaiter(bridgeCallId) {
      const mappedCallId = bridgeCallToCallId.get(bridgeCallId);
      const candidates = mappedCallId
        ? [calls.get(mappedCallId)].filter(
            (call): call is AcpDeferredCallRecord => call !== undefined
          )
        : [...calls.values()];
      for (const call of candidates) {
        if (
          !call.deferred ||
          call.lateDelivered ||
          call.result !== undefined ||
          !call.waiterBridgeCallIds.includes(bridgeCallId)
        ) {
          continue;
        }
        call.waiterBridgeCallIds = call.waiterBridgeCallIds.filter(
          (id) => id !== bridgeCallId
        );
        if (bridgeCallToCallId.get(bridgeCallId) === call.callId) {
          bridgeCallToCallId.delete(bridgeCallId);
        }
        call.stillRunningCount += 1;
        return {
          callId: call.callId,
          stillRunningCount: call.stillRunningCount,
          message: buildAcpStillRunningMessage(call.toolName)
        };
      }
      if (
        bridgeCallToCallId.get(bridgeCallId) !== undefined &&
        !calls.get(bridgeCallToCallId.get(bridgeCallId) as string)?.waiterBridgeCallIds.includes(
          bridgeCallId
        )
      ) {
        bridgeCallToCallId.delete(bridgeCallId);
      }
      return null;
    },

    removeWaiter(bridgeCallId) {
      const mappedCallId = bridgeCallToCallId.get(bridgeCallId);
      const candidates = mappedCallId
        ? [calls.get(mappedCallId)].filter(
            (call): call is AcpDeferredCallRecord => call !== undefined
          )
        : [...calls.values()];
      for (const call of candidates) {
        if (!call.waiterBridgeCallIds.includes(bridgeCallId)) continue;
        call.waiterBridgeCallIds = call.waiterBridgeCallIds.filter(
          (id) => id !== bridgeCallId
        );
        if (bridgeCallToCallId.get(bridgeCallId) === call.callId) {
          bridgeCallToCallId.delete(bridgeCallId);
        }
      }
    },

    deliverClientResult(callId, result) {
      const call = calls.get(callId);
      if (!call) {
        return { wasDeferred: false, alreadyDelivered: false, waiterBridgeCallIds: [] };
      }
      if (call.result !== undefined) {
        return {
          wasDeferred: call.deferred,
          alreadyDelivered: call.lateDelivered,
          waiterBridgeCallIds: []
        };
      }
      call.result = result;
      if (!call.deferred) {
        return { wasDeferred: false, alreadyDelivered: false, waiterBridgeCallIds: [] };
      }
      const waiters = [...call.waiterBridgeCallIds];
      releaseWaiterBridgeIds(call);
      call.waiterBridgeCallIds = [];
      if (waiters.length > 0) call.lateDelivered = true;
      return { wasDeferred: true, alreadyDelivered: false, waiterBridgeCallIds: waiters };
    },

    getUndeliveredDeferredCalls() {
      return [...calls.values()].filter((call) => call.deferred && !call.lateDelivered);
    },

    takeReadyLateResults() {
      const ready: Array<{
        callId: string;
        toolName: string;
        result: AcpDeferredToolResult;
      }> = [];
      for (const call of calls.values()) {
        if (call.deferred && !call.lateDelivered && call.result !== undefined) {
          call.lateDelivered = true;
          releaseWaiterBridgeIds(call);
          call.waiterBridgeCallIds = [];
          ready.push({ callId: call.callId, toolName: call.toolName, result: call.result });
        }
      }
      return ready;
    },

    hasPendingDeferredCalls() {
      for (const call of calls.values()) {
        if (call.deferred && !call.lateDelivered) return true;
      }
      return false;
    },

    getCall(callId) {
      return calls.get(callId);
    },

    clear() {
      calls.clear();
      bridgeCallToCallId.clear();
    }
  };
}
