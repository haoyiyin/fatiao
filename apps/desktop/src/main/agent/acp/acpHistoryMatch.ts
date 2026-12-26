/**
 * acpHistoryMatch.ts — pure helpers for warm ACP session history comparison,
 * volatile system-prompt stripping, and compaction-fold anti-loop guarding.
 *
 * No electron imports: this module is safe to bundle into the sandbox worker
 * and to drive from plain-node selfchecks.
 */

export const DEFAULT_FOLD_SHRUNK_FLOOR_TOKENS = 65_536;

export type AcpHistoryMessageSummary = {
  role: string;
  text: string;
  digest: string;
  toolCallIds?: readonly string[];
  toolCallNames?: readonly string[];
  toolCallId?: string;
};

export type AcpHistoryMatchKind = 'exact' | 'tolerant' | 'compacted_fold' | null;

export type AcpHistoryMatchResult = {
  kind: AcpHistoryMatchKind;
  /** Number of leading messages in `incoming` already covered by the existing session. */
  matchedCount: number;
  reason?: string;
};

export type CompactionFoldReuseInput = {
  /** Current retained context size in the live ACP session (e.g. latest prompt_tokens). */
  sessionContextTokens: number;
  /** Model context window limit in tokens (e.g. 1_048_576 or 200_000). */
  modelWindowTokens: number;
  /** Estimated tokens of the incoming compacted transcript. */
  foldedTranscriptTokens: number;
  /** Turn sequence number when a fold was previously reused on this session, if any. */
  lastFoldReusedAtTurn?: number | null;
  /** Current turn sequence number on this session. */
  currentTurnSeq: number;
  /** Floor below which a small session is cheap to keep despite shrinking (default 65_536). */
  shrunkFloorTokens?: number;
};

export type CompactionFoldReuseDecision = {
  allowReuse: boolean;
  reason: 'ok' | 'fold_overfull' | 'fold_looping' | 'fold_shrunk';
};

// ── volatile text stripping ─────────────────────────────────────────────────

const CLOCK_LINE_PATTERNS: readonly RegExp[] = [
  /^[ \t]*Current date(?:\s+and\s+time)?:[^\n]*(?:\n|$)/gim,
  /^[ \t]*Today['’]s date is[^\n]*(?:\n|$)/gim,
  /^[ \t]*The current date is[^\n]*(?:\n|$)/gim,
  /^[ \t]*Conversation started:[^\n]*(?:\n|$)/gim,
  /^[ \t]*The current local time is:?[^\n]*(?:\n|$)/gim
];

const BILLING_LINE_PATTERN = /^[ \t]*x-anthropic-billing-header:[^\n]*(?:\n|$)/gim;
const MODEL_BANNER_LINE_PATTERN =
  /^[ \t]*You are powered by the model\b[^\n]*(?:\n|$)/gim;
const CUTOFF_LINE_PATTERN = /^[ \t]*Assistant knowledge cutoff is\b[^\n]*(?:\n|$)/gim;

function normalizeRepeatedBlankLines(text: string): string {
  return text.replace(/\r?\n[ \t]*(?:\r?\n[ \t]*){2,}/g, '\n\n');
}

function stripClockLines(text: string): string {
  let out = text;
  for (const pattern of CLOCK_LINE_PATTERNS) {
    // Reset state: the regexes are module-level /g objects.
    pattern.lastIndex = 0;
    out = out.replace(pattern, '');
  }
  return out;
}

export function stripVolatileAcpSystemText(text: string): string {
  if (!text) return text;
  let out = text;
  // Reset /g regex state before each replace.
  BILLING_LINE_PATTERN.lastIndex = 0;
  out = out.replace(BILLING_LINE_PATTERN, '');
  out = stripClockLines(out);
  MODEL_BANNER_LINE_PATTERN.lastIndex = 0;
  out = out.replace(MODEL_BANNER_LINE_PATTERN, '');
  CUTOFF_LINE_PATTERN.lastIndex = 0;
  out = out.replace(CUTOFF_LINE_PATTERN, '');
  return normalizeRepeatedBlankLines(out);
}

// ── closed-tag scanning (linear indexOf, no backtracking regexes) ───────────

function processClosedTags(
  text: string,
  openTag: string,
  closeTag: string,
  transformInner: (inner: string) => string
): string {
  if (!text) return text;
  let out = '';
  let pos = 0;
  while (pos < text.length) {
    const openIdx = text.indexOf(openTag, pos);
    if (openIdx < 0) {
      out += text.slice(pos);
      break;
    }
    const closeIdx = text.indexOf(closeTag, openIdx + openTag.length);
    if (closeIdx < 0) {
      // Unclosed opening tag: leave the remainder untouched and stop. This
      // keeps the scan strictly linear even on malformed input.
      out += text.slice(pos);
      break;
    }
    out += text.slice(pos, openIdx);
    out += transformInner(text.slice(openIdx + openTag.length, closeIdx));
    pos = closeIdx + closeTag.length;
  }
  return out;
}

const SYSTEM_REMINDER_OPEN = '<system-reminder>';
const SYSTEM_REMINDER_CLOSE = '</system-reminder>';
const SYSTEM_MESSAGE_OPEN = '<system_message>';
const SYSTEM_MESSAGE_CLOSE = '</system_message>';

export function stripVolatileReminderClockLines(text: string): string {
  if (!text) return text;
  return processClosedTags(
    text,
    SYSTEM_REMINDER_OPEN,
    SYSTEM_REMINDER_CLOSE,
    (inner) => `${SYSTEM_REMINDER_OPEN}${stripClockLines(inner)}${SYSTEM_REMINDER_CLOSE}`
  );
}

function stripClosedSystemReminders(text: string): string {
  if (!text) return text;
  let out = processClosedTags(text, SYSTEM_REMINDER_OPEN, SYSTEM_REMINDER_CLOSE, () => '');
  out = processClosedTags(out, SYSTEM_MESSAGE_OPEN, SYSTEM_MESSAGE_CLOSE, () => '');
  return out;
}

function hasClosedSystemReminder(text: string): boolean {
  if (!text) return false;
  const openA = text.indexOf(SYSTEM_REMINDER_OPEN);
  if (openA >= 0 && text.indexOf(SYSTEM_REMINDER_CLOSE, openA + SYSTEM_REMINDER_OPEN.length) >= 0) {
    return true;
  }
  const openB = text.indexOf(SYSTEM_MESSAGE_OPEN);
  return (
    openB >= 0 &&
    text.indexOf(SYSTEM_MESSAGE_CLOSE, openB + SYSTEM_MESSAGE_OPEN.length) >= 0
  );
}

// ── compaction summary detection ────────────────────────────────────────────

const COMPACTION_SUMMARY_MARKERS: readonly string[] = [
  '[context compaction',
  'another language model started to solve this problem',
  'summary of earlier conversation',
  '<compaction_summary>',
  'the conversation history before this point was compacted into the following summary:'
];

export function isCompactionSummaryMessage(
  msg: Pick<AcpHistoryMessageSummary, 'role' | 'text'>
): boolean {
  const text = typeof msg?.text === 'string' ? msg.text.trim() : '';
  if (!text) return false;
  const lower = text.toLowerCase();
  return COMPACTION_SUMMARY_MARKERS.some((marker) => lower.includes(marker));
}

// ── OpenAI -> history summary ───────────────────────────────────────────────

function flattenOpenAIContent(content: unknown): string {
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
  if (content && typeof content === 'object' && typeof (content as any).text === 'string') {
    return (content as any).text;
  }
  return '';
}

export function summarizeOpenAIMessageForHistory(
  msg: any,
  digest: string
): AcpHistoryMessageSummary {
  const role = typeof msg?.role === 'string' ? msg.role : '';
  const text = flattenOpenAIContent(msg?.content);
  const out: AcpHistoryMessageSummary = { role, text, digest };

  if (role === 'assistant' && Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0) {
    const toolCallIds: string[] = [];
    const toolCallNames: string[] = [];
    for (const call of msg.tool_calls) {
      const id = typeof call?.id === 'string' ? call.id : '';
      const name =
        typeof call?.function?.name === 'string'
          ? call.function.name
          : typeof call?.name === 'string'
            ? call.name
            : '';
      toolCallIds.push(id);
      toolCallNames.push(name);
    }
    out.toolCallIds = toolCallIds;
    out.toolCallNames = toolCallNames;
  }

  if (role === 'tool' && typeof msg?.tool_call_id === 'string') {
    out.toolCallId = msg.tool_call_id;
  }

  return out;
}

// ── tolerant element matching ───────────────────────────────────────────────

function sameStringSequence(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

const COLLAPSE_MARKER_RE =
  /truncated|omitted|collapsed|chars omitted|lines omitted|output too large/i;

function isMarkerOnlyReplacement(text: string): boolean {
  const t = text.trim();
  if (!t || !COLLAPSE_MARKER_RE.test(t)) return false;
  const residual = t
    .replace(/\[[^\]]*\]/g, (m) => (COLLAPSE_MARKER_RE.test(m) ? '' : m))
    .replace(/<[^>]*>/g, (m) => (COLLAPSE_MARKER_RE.test(m) ? '' : m))
    .replace(/\([^)]*\)/g, (m) => (COLLAPSE_MARKER_RE.test(m) ? '' : m))
    .replace(COLLAPSE_MARKER_RE, '')
    .replace(
      /\b(?:chars?|characters?|lines?|bytes?|tokens?|output|too|large|omitted|truncated|collapsed|more|content|of|and|approx|about|up|to|first|last|remaining|the|was|were|is)\b/gi,
      ''
    )
    .replace(/[\s\d.,;:!?\-_/\\|…·*~+'"`]+/g, '');
  return residual.length === 0;
}

function leadingContentCandidates(rawBefore: string): string[] {
  const candidates: string[] = [];
  let current = rawBefore.trimEnd();
  if (current.length > 0) candidates.push(current);
  // Peel trailing marker decorations ("[... 1000 ", "... 20 lines ") so the
  // actual retained content before the marker is compared with the start of
  // the original tool output.
  for (let step = 0; step < 4; step++) {
    const next = current
      .replace(/[\s\d\[({<.…*_/\-]+$/u, '')
      .replace(
        /\b(?:chars?|characters?|lines?|bytes?|tokens?|more|approx|about|output|content|of|and|the|was|were|is)\b\s*$/i,
        ''
      )
      .trimEnd();
    if (next === current) break;
    if (next.length > 0) candidates.push(next);
    current = next;
  }
  return candidates;
}

function collapsedToolOutputMatches(expectedText: string, incomingText: string): boolean {
  if (incomingText.length >= expectedText.length) return false;

  const markerIdx = incomingText.search(COLLAPSE_MARKER_RE);
  if (markerIdx >= 0) {
    if (isMarkerOnlyReplacement(incomingText)) return true;
    const rawBefore = incomingText.slice(0, markerIdx);
    for (const candidate of leadingContentCandidates(rawBefore)) {
      if (expectedText.startsWith(candidate)) return true;
    }
  }

  if (
    incomingText.length >= 64 &&
    expectedText.startsWith(incomingText.slice(0, 64))
  ) {
    return true;
  }

  return false;
}

function ephemeralReminderMatch(expectedText: string, incomingText: string): boolean {
  const anyReminder = hasClosedSystemReminder(expectedText) || hasClosedSystemReminder(incomingText);
  if (!anyReminder) return false;

  const expectedWithout = stripClosedSystemReminders(expectedText).trim();
  const incomingWithout = stripClosedSystemReminders(incomingText).trim();
  if (expectedWithout === incomingWithout) return true;

  const expectedClockStripped = stripVolatileReminderClockLines(expectedText).trim();
  const incomingClockStripped = stripVolatileReminderClockLines(incomingText).trim();
  return expectedClockStripped === incomingClockStripped;
}

type ElementTolerance = { ok: true; reason: string } | { ok: false };

function matchElementTolerantly(
  expected: AcpHistoryMessageSummary,
  incoming: AcpHistoryMessageSummary
): ElementTolerance {
  if (expected.digest === incoming.digest) {
    return { ok: true, reason: 'digest' };
  }
  if (expected.role !== incoming.role) return { ok: false };

  if (expected.role === 'assistant') {
    const expectedIds = expected.toolCallIds;
    const incomingIds = incoming.toolCallIds;
    if (
      expectedIds &&
      incomingIds &&
      expectedIds.length > 0 &&
      expectedIds.length === incomingIds.length &&
      sameStringSequence(expectedIds, incomingIds) &&
      sameStringSequence(expected.toolCallNames, incoming.toolCallNames) &&
      expected.text.trim() === incoming.text.trim()
    ) {
      return { ok: true, reason: 'canonical_tool_calls' };
    }
  }

  if (expected.role === 'tool') {
    if (
      typeof expected.toolCallId === 'string' &&
      expected.toolCallId.length > 0 &&
      expected.toolCallId === incoming.toolCallId &&
      collapsedToolOutputMatches(expected.text, incoming.text)
    ) {
      return { ok: true, reason: 'collapsed_tool_output' };
    }
  }

  if (
    expected.role === 'user' ||
    expected.role === 'system' ||
    expected.role === 'developer'
  ) {
    if (ephemeralReminderMatch(expected.text, incoming.text)) {
      return { ok: true, reason: 'ephemeral_reminder' };
    }
  }

  if (expected.role === 'system' || expected.role === 'developer') {
    if (
      stripVolatileAcpSystemText(expected.text).trim() ===
      stripVolatileAcpSystemText(incoming.text).trim()
    ) {
      return { ok: true, reason: 'volatile_system_text' };
    }
  }

  return { ok: false };
}

function findFreshCompactionSummaryIndex(
  expected: readonly AcpHistoryMessageSummary[],
  incoming: readonly AcpHistoryMessageSummary[]
): number {
  let lastFresh = -1;
  for (let i = 0; i < incoming.length; i++) {
    const msg = incoming[i];
    if (!isCompactionSummaryMessage(msg)) continue;
    const summaryText = (msg.text ?? '').trim();
    const alreadyPresent = expected.some(
      (e) => (e.text ?? '').trim() === summaryText || e.digest === msg.digest
    );
    if (!alreadyPresent) lastFresh = i;
  }
  return lastFresh;
}

// ── history prefix matching ─────────────────────────────────────────────────

export function matchAcpHistoryPrefix(
  expected: readonly AcpHistoryMessageSummary[],
  incoming: readonly AcpHistoryMessageSummary[]
): AcpHistoryMatchResult {
  if (expected.length === 0) {
    return { kind: 'exact', matchedCount: 0 };
  }

  // Pass 1 — exact digest prefix.
  if (expected.length <= incoming.length) {
    let allExact = true;
    for (let i = 0; i < expected.length; i++) {
      if (expected[i].digest !== incoming[i].digest) {
        allExact = false;
        break;
      }
    }
    if (allExact) {
      return { kind: 'exact', matchedCount: expected.length };
    }
  }

  // Pass 2 — tolerant prefix: roles must line up at every index and every
  // mismatch must be one of the explicit benign client-mutation tolerances.
  if (expected.length <= incoming.length) {
    let rolesAlign = true;
    for (let i = 0; i < expected.length; i++) {
      if (expected[i].role !== incoming[i].role) {
        rolesAlign = false;
        break;
      }
    }
    if (rolesAlign) {
      let allMatched = true;
      let usedTolerance = false;
      const reasons: string[] = [];
      for (let i = 0; i < expected.length; i++) {
        if (expected[i].digest === incoming[i].digest) continue;
        const result = matchElementTolerantly(expected[i], incoming[i]);
        if (!result.ok) {
          allMatched = false;
          break;
        }
        usedTolerance = true;
        if (!reasons.includes(result.reason)) reasons.push(result.reason);
      }
      if (allMatched && usedTolerance) {
        return {
          kind: 'tolerant',
          matchedCount: expected.length,
          reason: reasons.join(',')
        };
      }
    }
  }

  // Pass 3 — fresh client compaction summary followed by a retained tail of
  // the old history. Only a genuinely fresh summary qualifies.
  const lastSummaryIdx = findFreshCompactionSummaryIndex(expected, incoming);
  if (lastSummaryIdx >= 0) {
    const tailStart = lastSummaryIdx + 1;
    const maxTail = Math.min(expected.length, incoming.length - tailStart);
    for (let tailLen = maxTail; tailLen >= 1; tailLen--) {
      let matches = true;
      for (let k = 0; k < tailLen; k++) {
        const expectedMsg = expected[expected.length - tailLen + k];
        const incomingMsg = incoming[tailStart + k];
        if (expectedMsg.digest === incomingMsg.digest) continue;
        const result = matchElementTolerantly(expectedMsg, incomingMsg);
        if (!result.ok) {
          matches = false;
          break;
        }
      }
      if (matches) {
        return {
          kind: 'compacted_fold',
          matchedCount: tailStart + tailLen,
          reason: 'client_compaction_fold'
        };
      }
    }
  }

  return { kind: null, matchedCount: 0 };
}

// ── common prefix + fresh compaction helpers ────────────────────────────────

export type AcpCommonPrefixResult = {
  commonCount: number;
  kind: 'exact' | 'tolerant' | null;
  reasons: string[];
};

export function findAcpCommonHistoryPrefix(
  expected: readonly AcpHistoryMessageSummary[],
  incoming: readonly AcpHistoryMessageSummary[],
  maxLen?: number
): AcpCommonPrefixResult {
  const limit = Math.min(
    expected.length,
    incoming.length,
    typeof maxLen === 'number' && Number.isFinite(maxLen)
      ? Math.max(0, Math.floor(maxLen))
      : Infinity
  );
  let usedTolerance = false;
  const reasons: string[] = [];
  let i = 0;
  for (; i < limit; i++) {
    if (expected[i].digest === incoming[i].digest) continue;
    const result = matchElementTolerantly(expected[i], incoming[i]);
    if (!result.ok) break;
    usedTolerance = true;
    if (!reasons.includes(result.reason)) reasons.push(result.reason);
  }
  const kind: 'exact' | 'tolerant' | null =
    i === 0 ? null : usedTolerance ? 'tolerant' : 'exact';
  return { commonCount: i, kind, reasons };
}

export function hasFreshCompactionSummary(
  expected: readonly AcpHistoryMessageSummary[],
  incoming: readonly AcpHistoryMessageSummary[]
): boolean {
  return findFreshCompactionSummaryIndex(expected, incoming) >= 0;
}

// ── compaction fold anti-loop guard ─────────────────────────────────────────

export function evaluateCompactionFoldReuse(
  input: CompactionFoldReuseInput
): CompactionFoldReuseDecision {
  const floor = input.shrunkFloorTokens ?? DEFAULT_FOLD_SHRUNK_FLOOR_TOKENS;

  if (
    input.modelWindowTokens > 0 &&
    input.sessionContextTokens * 2 >= input.modelWindowTokens
  ) {
    return { allowReuse: false, reason: 'fold_overfull' };
  }

  if (
    input.lastFoldReusedAtTurn != null &&
    input.currentTurnSeq - input.lastFoldReusedAtTurn <= 2
  ) {
    return { allowReuse: false, reason: 'fold_looping' };
  }

  if (
    input.sessionContextTokens >= floor &&
    input.foldedTranscriptTokens * 2 < input.sessionContextTokens
  ) {
    return { allowReuse: false, reason: 'fold_shrunk' };
  }

  return { allowReuse: true, reason: 'ok' };
}
