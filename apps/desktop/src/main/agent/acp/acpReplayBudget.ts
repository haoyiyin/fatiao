/**
 * acpReplayBudget.ts — pure ACP replay budgeting, tail-preserving history
 * selection, and multi-prompt seed chunking.
 *
 * No electron imports: this module is transitively bundled into
 * agentWorker.js and imported directly by selfchecks under tsx.
 */
import { buildAcpPromptBlocks, type AcpPromptBlock } from './acpPromptContent.js';

export const DEFAULT_ACP_SINGLE_PROMPT_MAX_BYTES = 112 * 1024;
export const DEFAULT_ACP_REPLAY_MAX_BYTES = 2 * 1024 * 1024;
export const DEFAULT_ACP_HISTORY_BLOCK_CLIP_BYTES = 12 * 1024;
export const ACP_SEED_MIN_AGENT_VERSION = '1.5.17';
export const ACP_SEED_CONTINUES_MARKER = '\n[This message continues in the next one.]';
export const ACP_SEED_CONTINUED_MARKER = '[Continued from the previous message.]\n';
export const ACP_HISTORY_OMITTED_NOTE =
  '[... earlier conversation history omitted to fit the prompt budget ...]';
export const ACP_HISTORY_OPENING_DONE_NOTE =
  'The opening request above belongs to an earlier turn that is already complete. Focus on the latest messages in <current_turn>.';

export type AcpReplayStats = {
  messagesBefore: number;
  messagesAfter: number;
  bytesBefore: number;
  bytesAfter: number;
  clippedMessages: number;
  omittedMessages: number;
  headClipped: boolean;
  turnClipped: boolean;
  promptClipped: boolean;
};

export type BuildStructuredReplayOptions = {
  systemText?: string;
  includeSystemText?: boolean;
  prefixParts?: string[];
  supportsImages?: boolean;
  transformText?: (text: string) => string;
  maxTotalBytes?: number;
  blockClipBytes?: number;
};

export type BuildStructuredReplayResult = {
  blocks: AcpPromptBlock[];
  stats: AcpReplayStats;
};

export type SplitSeedPromptsResult = {
  seeds: AcpPromptBlock[][];
  finalPrompt: AcpPromptBlock[];
};

export function supportsAcpSeedReplay(agentVersion: string | undefined | null): boolean {
  if (typeof agentVersion !== 'string') return false;
  const trimmed = agentVersion.trim();
  if (!trimmed) return false;
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(trimmed);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) {
    return false;
  }
  if (major > 1) return true;
  if (major < 1) return false;
  if (minor > 5) return true;
  if (minor < 5) return false;
  return patch >= 17;
}

export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

export function promptBlocksTextBytes(blocks: readonly AcpPromptBlock[]): number {
  let total = 0;
  for (const block of blocks) {
    if (block.type === 'text') total += utf8ByteLength(block.text);
  }
  return total;
}

export function textPrefixWithinBytes(text: string, maxBytes: number): string {
  const limit = Math.floor(maxBytes);
  if (limit <= 0 || !text) return '';
  if (utf8ByteLength(text) <= limit) return text;

  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (utf8ByteLength(text.slice(0, mid)) <= limit) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }

  let end = low;
  if (end > 0) {
    const lastCode = text.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      end -= 1;
    }
  }
  if (end <= 0) return '';

  const lastNewline = text.lastIndexOf('\n', end - 1);
  if (lastNewline >= 0 && lastNewline + 1 >= Math.floor((end * 3) / 4)) {
    return text.slice(0, lastNewline + 1);
  }
  return text.slice(0, end);
}

function textSuffixWithinBytes(text: string, maxBytes: number): string {
  const limit = Math.floor(maxBytes);
  if (limit <= 0 || !text) return '';
  if (utf8ByteLength(text) <= limit) return text;

  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (utf8ByteLength(text.slice(mid)) <= limit) {
      high = mid;
    } else {
      low = mid + 1;
    }
  }

  let start = low;
  if (start < text.length) {
    const firstCode = text.charCodeAt(start);
    if (firstCode >= 0xdc00 && firstCode <= 0xdfff) {
      start += 1;
    }
  }
  return text.slice(start);
}

export function clipTextMiddleBytes(text: string, maxBytes: number, marker?: string): string {
  const limit = Math.floor(maxBytes);
  if (limit <= 0) return '';
  const total = utf8ByteLength(text);
  if (total <= limit) return text;

  const initialMarker =
    marker !== undefined ? marker : `\n[... omitted ${total} bytes ...]\n`;
  const initialMarkerBytes = utf8ByteLength(initialMarker);
  if (limit <= initialMarkerBytes + 32) {
    return textPrefixWithinBytes(text, limit);
  }

  const available = limit - initialMarkerBytes;
  const headBudget = Math.floor(available * 0.6);
  const tailBudget = available - headBudget;
  const head = textPrefixWithinBytes(text, headBudget);
  const tail = textSuffixWithinBytes(text, tailBudget);
  const omitted = Math.max(0, total - utf8ByteLength(head) - utf8ByteLength(tail));
  const finalMarker =
    marker !== undefined ? marker : `\n[... omitted ${omitted} bytes ...]\n`;
  const result = `${head}${finalMarker}${tail}`;
  if (utf8ByteLength(result) <= limit) return result;
  return textPrefixWithinBytes(result, limit);
}

export function splitTrailingCurrentTurn(messages: readonly any[]): {
  history: any[];
  current: any[];
} {
  const list = Array.isArray(messages) ? messages : [];
  if (list.length === 0) return { history: [], current: [] };

  const last = list[list.length - 1];
  const lastRole = typeof last?.role === 'string' ? last.role : '';
  let currentStart = list.length - 1;

  if (lastRole === 'tool') {
    let index = list.length - 1;
    while (index >= 0 && list[index]?.role === 'tool') index -= 1;
    const previous = index >= 0 ? list[index] : null;
    if (
      previous?.role === 'assistant' &&
      Array.isArray(previous?.tool_calls) &&
      previous.tool_calls.length > 0
    ) {
      currentStart = index;
    } else {
      currentStart = index + 1;
    }
  } else if (lastRole === 'assistant') {
    currentStart = list.length - 1;
  } else {
    let index = list.length - 1;
    while (index >= 0) {
      const role = list[index]?.role;
      if (role === 'assistant' || role === 'tool') break;
      index -= 1;
    }
    currentStart = index + 1;
  }

  if (currentStart <= 0) {
    return { history: [], current: [...list] };
  }
  return {
    history: list.slice(0, currentStart),
    current: list.slice(currentStart)
  };
}

function cloneBlock(block: AcpPromptBlock): AcpPromptBlock {
  if (block.type === 'text') return { type: 'text', text: block.text };
  return { type: 'image', mimeType: block.mimeType, data: block.data };
}

function cloneBlocks(blocks: readonly AcpPromptBlock[]): AcpPromptBlock[] {
  return blocks.map(cloneBlock);
}

function coalesceBlocks(blocks: readonly AcpPromptBlock[]): AcpPromptBlock[] {
  const out: AcpPromptBlock[] = [];
  for (const block of blocks) {
    if (block.type === 'text') {
      if (block.text.length === 0) continue;
      const last = out[out.length - 1];
      if (last && last.type === 'text') {
        last.text += block.text;
      } else {
        out.push({ type: 'text', text: block.text });
      }
    } else {
      out.push(cloneBlock(block));
    }
  }
  return out;
}

function clipBlocksToBudget(
  blocks: readonly AcpPromptBlock[],
  maxBytes: number
): AcpPromptBlock[] {
  const limit = Math.max(0, Math.floor(maxBytes));
  const total = promptBlocksTextBytes(blocks);
  if (total <= limit) return cloneBlocks(blocks);

  const out: AcpPromptBlock[] = [];
  if (limit <= 0) {
    for (const block of blocks) {
      if (block.type === 'image') out.push(cloneBlock(block));
      else out.push({ type: 'text', text: '' });
    }
    return out;
  }

  for (const block of blocks) {
    if (block.type === 'image') {
      out.push(cloneBlock(block));
      continue;
    }
    const bytes = utf8ByteLength(block.text);
    if (bytes === 0) {
      out.push({ type: 'text', text: '' });
      continue;
    }
    const share = Math.floor((limit * bytes) / total);
    if (bytes <= share) {
      out.push({ type: 'text', text: block.text });
    } else {
      out.push({ type: 'text', text: clipTextMiddleBytes(block.text, share) });
    }
  }
  return out;
}

type HistoryEntry = {
  index: number;
  role: string;
  blocks: AcpPromptBlock[];
  bytes: number;
  clipped: boolean;
};

type StructuredItem =
  | { kind: 'blocks'; blocks: AcpPromptBlock[] }
  | { kind: 'text'; text: string };

const HISTORY_OPEN = '<conversation_history>\n';
const HISTORY_CLOSE = '\n</conversation_history>\n\n';
const TURN_OPEN = '<current_turn>\n';
const TURN_CLOSE = '\n</current_turn>';

function assembleStructuredBlocks(
  headText: string,
  items: readonly StructuredItem[],
  currentBlocks: readonly AcpPromptBlock[]
): AcpPromptBlock[] {
  const raw: AcpPromptBlock[] = [];
  if (headText.length > 0) {
    raw.push({ type: 'text', text: `${headText}\n\n` });
  }
  raw.push({ type: 'text', text: HISTORY_OPEN });
  for (let i = 0; i < items.length; i += 1) {
    if (i > 0) raw.push({ type: 'text', text: '\n\n' });
    const item = items[i];
    if (item.kind === 'text') {
      raw.push({ type: 'text', text: item.text });
    } else {
      for (const block of item.blocks) raw.push(cloneBlock(block));
    }
  }
  raw.push({ type: 'text', text: HISTORY_CLOSE });
  raw.push({ type: 'text', text: TURN_OPEN });
  for (const block of currentBlocks) raw.push(cloneBlock(block));
  raw.push({ type: 'text', text: TURN_CLOSE });
  return coalesceBlocks(raw);
}

function clipEntryToLimit(entry: HistoryEntry, limit: number): HistoryEntry {
  const safeLimit = Math.max(0, Math.floor(limit));
  if (entry.bytes <= safeLimit) return entry;
  const blocks = clipBlocksToBudget(entry.blocks, safeLimit);
  return {
    ...entry,
    blocks,
    bytes: promptBlocksTextBytes(blocks),
    clipped: true
  };
}

function historySelectionCost(
  entries: readonly HistoryEntry[],
  kept: ReadonlySet<number>,
  noteBytes: number,
  openingDoneBytes: number,
  byteOverride?: { index: number; bytes: number }
): number {
  const count = entries.length;
  if (count === 0) return 0;
  const sorted = [...kept].sort((a, b) => a - b);
  const bytesFor = (index: number): number =>
    byteOverride && byteOverride.index === index
      ? byteOverride.bytes
      : entries[index].bytes;

  let itemCount = 0;
  let contentBytes = 0;
  if (sorted.length === 0) {
    contentBytes += noteBytes;
    itemCount = 1;
  } else {
    let cursor = 0;
    for (const index of sorted) {
      if (index > cursor) {
        contentBytes += noteBytes;
        itemCount += 1;
      }
      contentBytes += bytesFor(index);
      itemCount += 1;
      cursor = index + 1;
    }
    if (cursor < count) {
      contentBytes += noteBytes;
      itemCount += 1;
    }
    if (kept.has(0) && kept.size < count) {
      contentBytes += openingDoneBytes;
      itemCount += 1;
    }
  }
  return contentBytes + Math.max(0, itemCount - 1) * 2;
}

export function buildStructuredAcpReplay(
  messages: any[],
  opts?: BuildStructuredReplayOptions
): BuildStructuredReplayResult {
  const inputMessages = Array.isArray(messages) ? messages : [];
  const maxTotalBytes = Math.max(
    1024,
    Math.floor(opts?.maxTotalBytes ?? DEFAULT_ACP_REPLAY_MAX_BYTES)
  );
  const blockClipBytes = Math.max(
    1024,
    Math.floor(opts?.blockClipBytes ?? DEFAULT_ACP_HISTORY_BLOCK_CLIP_BYTES)
  );
  const supportsImages = opts?.supportsImages !== false;
  const transformText = opts?.transformText;

  const parts: string[] = [];
  for (const part of opts?.prefixParts ?? []) {
    if (typeof part === 'string' && part.length > 0) parts.push(part);
  }
  if (
    opts?.includeSystemText !== false &&
    typeof opts?.systemText === 'string' &&
    opts.systemText.length > 0
  ) {
    parts.push(
      `<external_system_instructions>\n${opts.systemText}\n</external_system_instructions>`
    );
  }
  const headText = parts.join('\n\n');

  const { history, current } = splitTrailingCurrentTurn(inputMessages);

  // -------------------------------------------------------------------------
  // Backward-compatible single-turn path: never add structured wrappers when
  // there is no history to replay.
  // -------------------------------------------------------------------------
  if (history.length === 0) {
    let originalBlocks = buildAcpPromptBlocks(current, {
      supportsImages,
      prefixText: headText,
      transformText
    });
    if (originalBlocks.length === 0) {
      originalBlocks = [{ type: 'text', text: '' }];
    }
    const bytesBefore = promptBlocksTextBytes(originalBlocks);
    if (bytesBefore <= maxTotalBytes) {
      return {
        blocks: originalBlocks,
        stats: {
          messagesBefore: inputMessages.length,
          messagesAfter: inputMessages.length,
          bytesBefore,
          bytesAfter: bytesBefore,
          clippedMessages: 0,
          omittedMessages: 0,
          headClipped: false,
          turnClipped: false,
          promptClipped: false
        }
      };
    }

    const renderedHead =
      headText.length > 0
        ? transformText
          ? transformText(headText)
          : headText
        : '';
    let finalHead = renderedHead;
    let currentBlocks = buildAcpPromptBlocks(current, {
      supportsImages,
      transformText
    });
    if (currentBlocks.length === 0 && finalHead.length === 0) {
      currentBlocks = [{ type: 'text', text: '' }];
    }

    const hasSeparator = finalHead.length > 0 && currentBlocks.length > 0;
    const separatorBytes = hasSeparator ? 2 : 0;
    const budget = Math.max(0, maxTotalBytes - separatorBytes);
    const desiredHead = utf8ByteLength(finalHead);
    const desiredCurrent = promptBlocksTextBytes(currentBlocks);
    let headClipped = false;
    let turnClipped = false;

    if (desiredHead + desiredCurrent > budget) {
      const minHead = Math.floor(budget * 0.25);
      const maxCurrent = budget - Math.min(desiredHead, minHead);
      const currentBudget = Math.min(desiredCurrent, maxCurrent);
      const headBudget = budget - currentBudget;

      if (desiredHead > headBudget) {
        const clipped = clipTextMiddleBytes(finalHead, headBudget);
        if (clipped !== finalHead) headClipped = true;
        finalHead = clipped;
      }
      if (desiredCurrent > currentBudget) {
        currentBlocks = clipBlocksToBudget(currentBlocks, currentBudget);
        turnClipped = true;
      }
    }

    const raw: AcpPromptBlock[] = [];
    if (finalHead.length > 0) {
      raw.push({ type: 'text', text: finalHead });
      if (currentBlocks.length > 0) raw.push({ type: 'text', text: '\n\n' });
    }
    for (const block of currentBlocks) raw.push(cloneBlock(block));
    let finalBlocks = coalesceBlocks(raw);
    if (finalBlocks.length === 0) {
      finalBlocks = [{ type: 'text', text: '' }];
    }
    if (promptBlocksTextBytes(finalBlocks) > maxTotalBytes) {
      finalBlocks = clipBlocksToBudget(finalBlocks, maxTotalBytes);
      if (finalBlocks.length === 0) {
        finalBlocks = [{ type: 'text', text: '' }];
      }
    }
    const bytesAfter = promptBlocksTextBytes(finalBlocks);
    return {
      blocks: finalBlocks,
      stats: {
        messagesBefore: inputMessages.length,
        messagesAfter: inputMessages.length,
        bytesBefore,
        bytesAfter,
        clippedMessages: turnClipped ? Math.max(1, current.length) : 0,
        omittedMessages: 0,
        headClipped,
        turnClipped,
        promptClipped:
          headClipped ||
          turnClipped ||
          bytesAfter < bytesBefore ||
          bytesBefore > maxTotalBytes
      }
    };
  }

  // -------------------------------------------------------------------------
  // Multi-turn structured replay path.
  // -------------------------------------------------------------------------
  const renderedHead =
    headText.length > 0
      ? transformText
        ? transformText(headText)
        : headText
      : '';

  const rawCurrentBlocks = buildAcpPromptBlocks(current, {
    supportsImages,
    transformText
  });

  const rawEntries: HistoryEntry[] = history.map((msg, index) => {
    const blocks = buildAcpPromptBlocks([msg], {
      supportsImages,
      transformText
    });
    return {
      index,
      role: typeof msg?.role === 'string' ? msg.role : 'user',
      blocks,
      bytes: promptBlocksTextBytes(blocks),
      clipped: false
    };
  });

  const bytesBefore = promptBlocksTextBytes(
    assembleStructuredBlocks(
      renderedHead,
      rawEntries.map((entry) => ({ kind: 'blocks' as const, blocks: entry.blocks })),
      rawCurrentBlocks
    )
  );

  const frameBytes =
    utf8ByteLength(HISTORY_OPEN) +
    utf8ByteLength(HISTORY_CLOSE) +
    utf8ByteLength(TURN_OPEN) +
    utf8ByteLength(TURN_CLOSE) +
    (renderedHead.length > 0 ? 2 : 0);
  const available = Math.max(0, maxTotalBytes - frameBytes);

  let headOut = renderedHead;
  let headBytes = utf8ByteLength(headOut);
  let currentOut = cloneBlocks(rawCurrentBlocks);
  let currentBytes = promptBlocksTextBytes(currentOut);
  let headClipped = false;
  let turnClipped = false;

  // First protect current (at least half of available room if it needs it),
  // then clip head to the remainder.
  if (headBytes + currentBytes > available) {
    const currentAllowance = Math.max(
      available - headBytes,
      Math.floor(available / 2)
    );
    if (currentBytes > currentAllowance) {
      currentOut = clipBlocksToBudget(currentOut, currentAllowance);
      currentBytes = promptBlocksTextBytes(currentOut);
      turnClipped = true;
    }
    const headAllowance = Math.max(0, available - currentBytes);
    if (headBytes > headAllowance) {
      const clippedHead = clipTextMiddleBytes(headOut, headAllowance);
      if (clippedHead !== headOut) headClipped = true;
      headOut = clippedHead;
      headBytes = utf8ByteLength(headOut);
    }
  }

  const working: HistoryEntry[] = rawEntries.map((entry) => ({
    ...entry,
    blocks: cloneBlocks(entry.blocks)
  }));
  const rawHistoryBytes =
    rawEntries.reduce((sum, entry) => sum + entry.bytes, 0) +
    Math.max(0, rawEntries.length - 1) * 2;

  let room = maxTotalBytes - frameBytes - headBytes - currentBytes;
  const historyWant = Math.min(
    rawHistoryBytes,
    Math.floor(available * 0.25)
  );
  if (room < historyWant) {
    const minHead = Math.floor(available * 0.25);
    const minCurrent = Math.floor(available * 0.5);
    let excess = historyWant - room;

    if (excess > 0 && headBytes > minHead) {
      const reducible = headBytes - minHead;
      const cut = Math.min(excess, reducible);
      if (cut > 0) {
        const target = Math.max(minHead, headBytes - cut);
        const clippedHead = clipTextMiddleBytes(headOut, target);
        const newHeadBytes = utf8ByteLength(clippedHead);
        if (newHeadBytes < headBytes) {
          headOut = clippedHead;
          room += headBytes - newHeadBytes;
          headBytes = newHeadBytes;
          headClipped = true;
        }
      }
    }

    excess = historyWant - room;
    if (excess > 0 && currentBytes > minCurrent) {
      const reducible = currentBytes - minCurrent;
      const cut = Math.min(excess, reducible);
      if (cut > 0) {
        const target = Math.max(minCurrent, currentBytes - cut);
        const clippedCurrent = clipBlocksToBudget(currentOut, target);
        const newCurrentBytes = promptBlocksTextBytes(clippedCurrent);
        if (newCurrentBytes < currentBytes) {
          currentOut = clippedCurrent;
          room += currentBytes - newCurrentBytes;
          currentBytes = newCurrentBytes;
          turnClipped = true;
        }
      }
    }
  }
  room = maxTotalBytes - frameBytes - headBytes - currentBytes;

  const noteBytes = utf8ByteLength(ACP_HISTORY_OMITTED_NOTE);
  const openingDoneBytes = utf8ByteLength(ACP_HISTORY_OPENING_DONE_NOTE);
  const totalHistoryTextBytes = (entries: readonly HistoryEntry[]): number =>
    entries.reduce((sum, entry) => sum + entry.bytes, 0) +
    Math.max(0, entries.length - 1) * 2;

  let items: StructuredItem[] = [];
  let keptIndices = new Set<number>();
  let omittedMessages = 0;

  if (rawHistoryBytes <= room) {
    // Step 1: everything fits untouched.
    items = working.map((entry) => ({ kind: 'blocks', blocks: entry.blocks }));
    keptIndices = new Set(working.map((entry) => entry.index));
  } else {
    // Step 2: clip oversized history messages first (tools before others).
    const blockLimit = Math.max(blockClipBytes, Math.floor(room / 3));
    for (let i = 0; i < working.length; i += 1) {
      if (working[i].role === 'tool' && working[i].bytes > blockLimit) {
        working[i] = clipEntryToLimit(working[i], blockLimit);
      }
    }
    if (totalHistoryTextBytes(working) > room) {
      for (let i = 0; i < working.length; i += 1) {
        if (working[i].role !== 'tool' && working[i].bytes > blockLimit) {
          working[i] = clipEntryToLimit(working[i], blockLimit);
        }
      }
    }

    if (totalHistoryTextBytes(working) <= room) {
      items = working.map((entry) => ({ kind: 'blocks', blocks: entry.blocks }));
      keptIndices = new Set(working.map((entry) => entry.index));
    } else {
      // Step 3: tail-preserving selection.
      const maxBytesForNewEntry = (index: number): number => {
        const next = new Set(keptIndices);
        next.add(index);
        const overhead = historySelectionCost(
          working,
          next,
          noteBytes,
          openingDoneBytes,
          { index, bytes: 0 }
        );
        return room - overhead;
      };

      const addIndex = (index: number, limit: number): boolean => {
        const safeLimit = Math.max(0, Math.floor(limit));
        const candidate = clipEntryToLimit(working[index], safeLimit);
        const next = new Set(keptIndices);
        next.add(index);
        const cost = historySelectionCost(
          working,
          next,
          noteBytes,
          openingDoneBytes,
          { index, bytes: candidate.bytes }
        );
        if (cost > room) return false;
        working[index] = candidate;
        keptIndices = next;
        return true;
      };

      // a. Opening anchor (index 0), capped to 4096 bytes.
      if (working.length > 0) {
        const maxForOpening = maxBytesForNewEntry(0);
        if (maxForOpening >= 0) {
          addIndex(0, Math.min(4096, maxForOpening));
        }
      }

      // b. Up to four most recent user messages in history, capped at
      //    4096 bytes each and 16 KiB total pin reserve.
      const pinCandidates: number[] = [];
      for (let i = working.length - 1; i >= 0 && pinCandidates.length < 4; i -= 1) {
        if (working[i].role === 'user' && !keptIndices.has(i)) {
          pinCandidates.push(i);
        }
      }
      let pinReserveUsed = 0;
      for (const index of pinCandidates) {
        const pinRoom = Math.min(4096, 16 * 1024 - pinReserveUsed);
        if (pinRoom <= 0) break;
        const maxForEntry = maxBytesForNewEntry(index);
        if (maxForEntry < 0) continue;
        const limit = Math.min(pinRoom, maxForEntry);
        if (addIndex(index, limit)) {
          pinReserveUsed += working[index].bytes;
        }
      }

      // c. Fill backwards from the newest message into all remaining room.
      for (let index = working.length - 1; index >= 0; index -= 1) {
        if (keptIndices.has(index)) continue;
        const maxForEntry = maxBytesForNewEntry(index);
        if (maxForEntry < 0) continue;
        if (working[index].bytes === 0) {
          addIndex(index, 0);
          continue;
        }
        if (maxForEntry <= 0) continue;
        addIndex(index, maxForEntry);
      }

      const keptSorted = [...keptIndices].sort((a, b) => a - b);
      if (keptSorted.length === 0) {
        items.push({ kind: 'text', text: ACP_HISTORY_OMITTED_NOTE });
      } else {
        let cursor = 0;
        for (const index of keptSorted) {
          if (index > cursor) {
            items.push({ kind: 'text', text: ACP_HISTORY_OMITTED_NOTE });
          }
          items.push({ kind: 'blocks', blocks: working[index].blocks });
          cursor = index + 1;
        }
        if (cursor < working.length) {
          items.push({ kind: 'text', text: ACP_HISTORY_OMITTED_NOTE });
        }
        if (keptIndices.has(0) && keptIndices.size < working.length) {
          items.push({ kind: 'text', text: ACP_HISTORY_OPENING_DONE_NOTE });
        }
      }
      omittedMessages = working.length - keptIndices.size;
    }
  }

  let finalBlocks = assembleStructuredBlocks(headOut, items, currentOut);
  let hardTrimmed = false;
  if (promptBlocksTextBytes(finalBlocks) > maxTotalBytes) {
    finalBlocks = clipBlocksToBudget(finalBlocks, maxTotalBytes);
    if (finalBlocks.length === 0) {
      finalBlocks = [{ type: 'text', text: '' }];
    }
    hardTrimmed = true;
  }

  const bytesAfter = promptBlocksTextBytes(finalBlocks);
  let clippedKeptMessages = 0;
  for (const index of keptIndices) {
    if (working[index]?.clipped) clippedKeptMessages += 1;
  }
  const clippedMessages =
    clippedKeptMessages + (turnClipped ? Math.max(1, current.length) : 0);

  return {
    blocks: finalBlocks,
    stats: {
      messagesBefore: inputMessages.length,
      messagesAfter: keptIndices.size + current.length,
      bytesBefore,
      bytesAfter,
      clippedMessages,
      omittedMessages,
      headClipped,
      turnClipped,
      promptClipped:
        headClipped ||
        turnClipped ||
        hardTrimmed ||
        clippedMessages > 0 ||
        omittedMessages > 0 ||
        bytesAfter < bytesBefore
    }
  };
}

export function splitPromptBlocksForSeeding(
  blocks: readonly AcpPromptBlock[],
  maxChunkBytes?: number
): SplitSeedPromptsResult {
  const limit = Math.max(
    1024,
    Math.floor(maxChunkBytes ?? DEFAULT_ACP_SINGLE_PROMPT_MAX_BYTES)
  );
  if (promptBlocksTextBytes(blocks) <= limit) {
    return {
      seeds: [],
      finalPrompt: blocks.map(cloneBlock)
    };
  }

  const continuesBytes = utf8ByteLength(ACP_SEED_CONTINUES_MARKER);
  const continuedBytes = utf8ByteLength(ACP_SEED_CONTINUED_MARKER);
  const room = Math.max(256, limit - continuesBytes - continuedBytes);

  const chunks: AcpPromptBlock[][] = [];
  let used = 0;

  const pushNewChunk = (): AcpPromptBlock[] => {
    const chunk: AcpPromptBlock[] = [];
    chunks.push(chunk);
    used = 0;
    return chunk;
  };

  const currentChunk = (): AcpPromptBlock[] => {
    if (chunks.length === 0) return pushNewChunk();
    return chunks[chunks.length - 1];
  };

  for (const block of blocks) {
    if (block.type !== 'text') {
      currentChunk().push(cloneBlock(block));
      continue;
    }

    let rest = block.text;
    while (rest.length > 0) {
      let chunk = currentChunk();
      let piece = textPrefixWithinBytes(rest, room - used);
      if (used > 0 && piece.length < rest.length) {
        chunk = pushNewChunk();
        piece = textPrefixWithinBytes(rest, room);
      }
      if (piece.length === 0) {
        const codePoint = rest.codePointAt(0);
        piece = codePoint !== undefined ? String.fromCodePoint(codePoint) : rest.slice(0, 1);
      }
      const last = chunk[chunk.length - 1];
      if (last && last.type === 'text') {
        last.text += piece;
      } else {
        chunk.push({ type: 'text', text: piece });
      }
      used += utf8ByteLength(piece);
      rest = rest.slice(piece.length);
      if (rest.length > 0) {
        pushNewChunk();
      }
    }
  }

  if (chunks.length === 0) chunks.push([]);

  const decorated = chunks.map((chunk, index) => {
    const copy = cloneBlocks(chunk);
    if (index > 0) {
      const first = copy[0];
      if (first && first.type === 'text') {
        first.text = ACP_SEED_CONTINUED_MARKER + first.text;
      } else {
        copy.unshift({ type: 'text', text: ACP_SEED_CONTINUED_MARKER });
      }
    }
    if (index < chunks.length - 1) {
      const last = copy[copy.length - 1];
      if (last && last.type === 'text') {
        last.text += ACP_SEED_CONTINUES_MARKER;
      } else {
        copy.push({ type: 'text', text: ACP_SEED_CONTINUES_MARKER });
      }
    }
    let coalesced = coalesceBlocks(copy);
    if (promptBlocksTextBytes(coalesced) > limit) {
      coalesced = clipBlocksToBudget(coalesced, limit);
    }
    return coalesced;
  });

  return {
    seeds: decorated.slice(0, -1),
    finalPrompt: decorated[decorated.length - 1] ?? []
  };
}
