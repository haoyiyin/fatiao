/**
 * Pure ACP session-family slot routing helpers.
 *
 * A logical ACP session family is rooted at a `baseKey` and may own sibling fork
 * slots named `${baseKey}#fork:<id>`. This module decides which slot an incoming
 * turn should use (reuse, serialize, or fork) and which parked idle session is
 * safe to resume, without depending on Electron or any live process state.
 */
import { randomBytes } from 'node:crypto';

export const ACP_FORK_KEY_MARKER = '#fork:';

export type AcpFamilySlotSnapshot = {
  /** Exact key in the session map (`baseKey` or `${baseKey}#fork:<id>`). */
  key: string;
  /** Logical family base key before any `#fork:<id>` suffix. */
  baseKey: string;
  origin: 'local' | 'sharing';
  /** True while a turn is actively running/queued on this slot or the slot is still being created. */
  busy: boolean;
  /** True while the slot is still in the async creation phase (no live entry yet). */
  creating?: boolean;
  /** True when the slot has an unsettled suspended tool-call turn (`activeTurn !== null`). */
  hasSuspendedTurn: boolean;
  /**
   * Effective message digests representing this slot's current branch:
   * - If busy/creating: the digests of the active or queued turn (in-flight digests), falling back to committed digests.
   * - If idle or suspended: the slot's committed `sentMessageDigests`.
   */
  effectiveDigests: readonly string[];
  /** True once the slot has established (or in-flight) config metadata for comparison. */
  hasConfig: boolean;
  systemDigest?: string;
  toolsDigest?: string;
  model?: string;
  effort?: string;
  lastUsed: number;
};

export type AcpIncomingTurnSnapshot = {
  baseKey: string;
  origin: 'local' | 'sharing';
  ephemeral: boolean;
  digests: readonly string[];
  systemDigest: string;
  toolsDigest: string;
  model: string;
  effort?: string;
  /** Non-empty when the incoming request ends in one or more `role: 'tool'` messages. */
  trailingToolCallIds?: readonly string[];
  /** Allow matching slots/parked entries whose toolsDigest changed (live MCP catalog updates). */
  allowLiveToolsChange?: boolean;
};

export type AcpSlotRoutingReason =
  | 'ephemeral'
  | 'new_primary'
  | 'warm_continuation'
  | 'serialize_continuation'
  | 'reuse_idle_family_slot'
  | 'concurrent_busy_fork'
  | 'suspended_branch_fork'
  | 'supersede_abandoned_suspended';

export type AcpSlotRoutingDecision =
  | {
      action: 'use_slot';
      key: string;
      reason: Exclude<AcpSlotRoutingReason, 'concurrent_busy_fork' | 'suspended_branch_fork'>;
    }
  | {
      action: 'fork_slot';
      baseKey: string;
      reason: 'concurrent_busy_fork' | 'suspended_branch_fork';
    };

export type AcpParkedResumeSnapshot = {
  key: string;
  baseKey: string;
  origin: 'local' | 'sharing';
  sentMessageDigests: readonly string[];
  currentSystemDigest: string;
  currentToolsDigest: string;
  parkedAt: number;
};

export function baseKeyOfAcpSlot(slotKey: string): string {
  const idx = slotKey.indexOf(ACP_FORK_KEY_MARKER);
  if (idx > 0) return slotKey.slice(0, idx);
  return slotKey;
}

export function isSiblingAcpSlot(slotKey: string, baseKey: string): boolean {
  return slotKey.startsWith(`${baseKey}${ACP_FORK_KEY_MARKER}`);
}

export function isInAcpSlotFamily(slotKey: string, baseKey: string): boolean {
  return slotKey === baseKey || isSiblingAcpSlot(slotKey, baseKey);
}

export function makeSiblingAcpSlotKey(baseKey: string, suffix?: string): string {
  const root = baseKeyOfAcpSlot(baseKey);
  const trimmed = suffix?.trim();
  const token = trimmed && trimmed.length > 0 ? trimmed : randomBytes(4).toString('hex');
  return `${root}${ACP_FORK_KEY_MARKER}${token}`;
}

export function isDigestPrefix(prefix: readonly string[], full: readonly string[]): boolean {
  if (prefix.length > full.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] !== full[i]) return false;
  }
  return true;
}

export function commonDigestPrefixLength(a: readonly string[], b: readonly string[]): number {
  const len = Math.min(a.length, b.length);
  let n = 0;
  while (n < len && a[n] === b[n]) n++;
  return n;
}

export function slotConfigMatches(
  slot: AcpFamilySlotSnapshot,
  incoming: AcpIncomingTurnSnapshot,
): boolean {
  if (!slot.hasConfig) return true;
  return (
    slot.systemDigest === incoming.systemDigest &&
    (incoming.allowLiveToolsChange === true || slot.toolsDigest === incoming.toolsDigest) &&
    slot.model === incoming.model &&
    (slot.effort ?? undefined) === (incoming.effort ?? undefined)
  );
}

function isWarmContinuation(
  slot: AcpFamilySlotSnapshot,
  incoming: AcpIncomingTurnSnapshot,
): boolean {
  return (
    slotConfigMatches(slot, incoming) &&
    slot.effectiveDigests.length > 0 &&
    isDigestPrefix(slot.effectiveDigests, incoming.digests)
  );
}

function comparePreferredSlot(
  a: AcpFamilySlotSnapshot,
  b: AcpFamilySlotSnapshot,
  incomingBaseKey: string,
  incomingToolsDigest?: string,
): number {
  const byLength = b.effectiveDigests.length - a.effectiveDigests.length;
  if (byLength !== 0) return byLength;
  if (incomingToolsDigest !== undefined) {
    const aTools = a.toolsDigest === incomingToolsDigest ? 0 : 1;
    const bTools = b.toolsDigest === incomingToolsDigest ? 0 : 1;
    if (aTools !== bTools) return aTools - bTools;
  }
  const aPrimary = a.key === incomingBaseKey ? 0 : 1;
  const bPrimary = b.key === incomingBaseKey ? 0 : 1;
  if (aPrimary !== bPrimary) return aPrimary - bPrimary;
  const byLastUsed = b.lastUsed - a.lastUsed;
  if (byLastUsed !== 0) return byLastUsed;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

function compareIdleSlotForReuse(a: AcpFamilySlotSnapshot, b: AcpFamilySlotSnapshot): number {
  const byLastUsed = a.lastUsed - b.lastUsed;
  if (byLastUsed !== 0) return byLastUsed;
  const aSibling = isSiblingAcpSlot(a.key, a.baseKey) ? 0 : 1;
  const bSibling = isSiblingAcpSlot(b.key, b.baseKey) ? 0 : 1;
  if (aSibling !== bSibling) return aSibling - bSibling;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

export function resolveAcpFamilySlot(
  familySlots: readonly AcpFamilySlotSnapshot[],
  incoming: AcpIncomingTurnSnapshot,
): AcpSlotRoutingDecision {
  if (incoming.ephemeral) {
    return { action: 'use_slot', key: incoming.baseKey, reason: 'ephemeral' };
  }

  const family = familySlots.filter(
    (s) => s.origin === incoming.origin && s.baseKey === incoming.baseKey,
  );

  if (family.length === 0) {
    return { action: 'use_slot', key: incoming.baseKey, reason: 'new_primary' };
  }

  // Rule 2: idle warm continuation — resume the most advanced matching branch.
  const idleWarm = family.filter(
    (s) => !s.busy && !s.hasSuspendedTurn && isWarmContinuation(s, incoming),
  );
  if (idleWarm.length > 0) {
    const best = [...idleWarm].sort((a, b) =>
      comparePreferredSlot(a, b, incoming.baseKey, incoming.toolsDigest),
    )[0];
    return { action: 'use_slot', key: best.key, reason: 'warm_continuation' };
  }

  // Rule 3: busy/creating continuation — serialize on the same branch, never fork.
  const busyWarm = family.filter(
    (s) =>
      s.busy &&
      (isWarmContinuation(s, incoming) ||
        (s.effectiveDigests.length === 0 && slotConfigMatches(s, incoming))),
  );
  if (busyWarm.length > 0) {
    const best = [...busyWarm].sort((a, b) =>
      comparePreferredSlot(a, b, incoming.baseKey, incoming.toolsDigest),
    )[0];
    return { action: 'use_slot', key: best.key, reason: 'serialize_continuation' };
  }

  // Rule 4: an idle slot exists — reuse it in place (LRU keeps recent branches alive).
  const idle = family.filter((s) => !s.busy && !s.hasSuspendedTurn);
  if (idle.length > 0) {
    const chosen = [...idle].sort(compareIdleSlotForReuse)[0];
    return { action: 'use_slot', key: chosen.key, reason: 'reuse_idle_family_slot' };
  }

  // Rule 5: every slot is busy or suspended, and none matched as a continuation.
  const anyBusy = family.some((s) => s.busy);
  if (anyBusy) {
    return { action: 'fork_slot', baseKey: incoming.baseKey, reason: 'concurrent_busy_fork' };
  }

  const hasSharedPrefix = family.some(
    (s) => commonDigestPrefixLength(s.effectiveDigests, incoming.digests) >= 1,
  );
  const hasTrailingToolResults = (incoming.trailingToolCallIds?.length ?? 0) > 0;

  if (hasSharedPrefix || hasTrailingToolResults) {
    return { action: 'fork_slot', baseKey: incoming.baseKey, reason: 'suspended_branch_fork' };
  }

  // Abandoned single-branch suspended turn: supersede primary (or oldest slot).
  const primary = family.find((s) => s.key === incoming.baseKey);
  const chosen =
    primary ??
    [...family].sort((a, b) => {
      const byLastUsed = a.lastUsed - b.lastUsed;
      if (byLastUsed !== 0) return byLastUsed;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    })[0];
  return { action: 'use_slot', key: chosen.key, reason: 'supersede_abandoned_suspended' };
}

export function selectParkedResumeCandidate(
  parkedList: readonly AcpParkedResumeSnapshot[],
  incoming: Pick<
    AcpIncomingTurnSnapshot,
    | 'baseKey'
    | 'origin'
    | 'digests'
    | 'systemDigest'
    | 'toolsDigest'
    | 'allowLiveToolsChange'
  >,
  nowMs: number,
  resumeTtlMs: number,
): string | null {
  if (resumeTtlMs <= 0) return null;

  const candidates = parkedList.filter(
    (p) =>
      p.origin === incoming.origin &&
      p.baseKey === incoming.baseKey &&
      nowMs - p.parkedAt <= resumeTtlMs &&
      p.currentSystemDigest === incoming.systemDigest &&
      (incoming.allowLiveToolsChange === true ||
        p.currentToolsDigest === incoming.toolsDigest) &&
      isDigestPrefix(p.sentMessageDigests, incoming.digests),
  );
  if (candidates.length === 0) return null;

  const sorted = [...candidates].sort((a, b) => {
    const byLength = b.sentMessageDigests.length - a.sentMessageDigests.length;
    if (byLength !== 0) return byLength;
    const aTools = a.currentToolsDigest === incoming.toolsDigest ? 0 : 1;
    const bTools = b.currentToolsDigest === incoming.toolsDigest ? 0 : 1;
    if (aTools !== bTools) return aTools - bTools;
    const aPrimary = a.key === incoming.baseKey ? 0 : 1;
    const bPrimary = b.key === incoming.baseKey ? 0 : 1;
    if (aPrimary !== bPrimary) return aPrimary - bPrimary;
    const byParkedAt = b.parkedAt - a.parkedAt;
    if (byParkedAt !== 0) return byParkedAt;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
  return sorted[0].key;
}
