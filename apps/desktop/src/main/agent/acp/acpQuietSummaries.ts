/**
 * acpQuietSummaries.ts — rewrite `agy`'s shared protobuf summaries state so a
 * newly launched ACP session does not automatically resume/corrupt other active
 * or suspended Fatiao sessions in `jetbox_summaries_proto.pb`.
 *
 * Pure Node module (no electron imports): safe to bundle into agentWorker.js.
 */
import { randomBytes } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const ACP_SUMMARIES_FILENAME = 'jetbox_summaries_proto.pb';

export type QuietSummariesFilterOptions = {
  /**
   * When provided, ONLY non-idle entries whose conversation ID is in this set
   * are removed (prevents touching unrelated user CLI sessions when sharing
   * the default user home directory). When omitted, ALL non-idle entries are removed.
   */
  onlySessionIds?: ReadonlySet<string>;
};

export type QuietSummariesResult = {
  state: Buffer;
  dropped: string[];
};

type WireType = 0 | 1 | 2 | 5;

type ParsedField = {
  fieldNumber: number;
  wireType: WireType;
  valueStart: number;
  valueEnd: number;
  end: number;
  raw: Buffer;
  payload?: Buffer;
  varint?: bigint;
};

type SummaryValues = {
  status: bigint;
  notFullyIdle: bigint;
  backgroundTaskCount: bigint;
  hasRunningSubagents: bigint;
};

const EMPTY_SUMMARY: SummaryValues = {
  status: 0n,
  notFullyIdle: 0n,
  backgroundTaskCount: 0n,
  hasRunningSubagents: 0n
};

function readVarint(buf: Uint8Array, start: number): { value: bigint; next: number } | null {
  let value = 0n;
  let shift = 0n;
  let pos = start;
  for (let i = 0; i < 10; i++) {
    if (pos >= buf.length) return null;
    const byte = buf[pos++]!;
    // A valid unsigned 64-bit varint uses at most 10 bytes and the 10th byte
    // can only contribute the top bit.
    if (i === 9 && byte > 1) return null;
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, next: pos };
    shift += 7n;
  }
  return null;
}

function readField(buf: Buffer, start: number): ParsedField | null {
  if (start >= buf.length) return null;
  const tag = readVarint(buf, start);
  if (!tag) return null;
  const wire = Number(tag.value & 7n);
  if (wire !== 0 && wire !== 1 && wire !== 2 && wire !== 5) return null;
  const fieldNumberBig = tag.value >> 3n;
  if (fieldNumberBig < 1n || fieldNumberBig > 0x1fffffffn) return null;
  const fieldNumber = Number(fieldNumberBig);
  const wireType = wire as WireType;
  const valueStart = tag.next;
  let valueEnd: number;
  let payload: Buffer | undefined;
  let varint: bigint | undefined;

  if (wireType === 0) {
    const v = readVarint(buf, valueStart);
    if (!v) return null;
    varint = v.value;
    valueEnd = v.next;
  } else if (wireType === 1) {
    if (valueStart + 8 > buf.length) return null;
    valueEnd = valueStart + 8;
  } else if (wireType === 2) {
    const len = readVarint(buf, valueStart);
    if (!len) return null;
    if (len.value > BigInt(buf.length - len.next)) return null;
    const length = Number(len.value);
    valueEnd = len.next + length;
    payload = buf.subarray(len.next, valueEnd);
  } else {
    if (valueStart + 4 > buf.length) return null;
    valueEnd = valueStart + 4;
  }

  return {
    fieldNumber,
    wireType,
    valueStart,
    valueEnd,
    end: valueEnd,
    raw: buf.subarray(start, valueEnd),
    payload,
    varint
  };
}

function parseSummary(payload: Buffer): SummaryValues | null {
  let status = 0n;
  let notFullyIdle = 0n;
  let backgroundTaskCount = 0n;
  let hasRunningSubagents = 0n;
  let pos = 0;
  while (pos < payload.length) {
    const field = readField(payload, pos);
    if (!field) return null;
    pos = field.end;
    if (field.fieldNumber === 5) {
      if (field.wireType !== 0) return null;
      status = field.varint ?? 0n;
    } else if (field.fieldNumber === 21) {
      if (field.wireType !== 0) return null;
      notFullyIdle = field.varint ?? 0n;
    } else if (field.fieldNumber === 29) {
      if (field.wireType !== 0) return null;
      backgroundTaskCount = field.varint ?? 0n;
    } else if (field.fieldNumber === 30) {
      if (field.wireType !== 0) return null;
      hasRunningSubagents = field.varint ?? 0n;
    }
  }
  return { status, notFullyIdle, backgroundTaskCount, hasRunningSubagents };
}

function isNonIdle(summary: SummaryValues): boolean {
  return (
    (summary.status !== 0n && summary.status !== 1n) ||
    summary.notFullyIdle !== 0n ||
    summary.backgroundTaskCount !== 0n ||
    summary.hasRunningSubagents !== 0n
  );
}

function parseSummaryMapEntry(payload: Buffer): { key: string | null; summary: SummaryValues } | null {
  let key: string | null = null;
  let summary = EMPTY_SUMMARY;
  let pos = 0;
  while (pos < payload.length) {
    const field = readField(payload, pos);
    if (!field) return null;
    pos = field.end;
    if (field.fieldNumber === 1) {
      if (field.wireType !== 2) return null;
      key = field.payload!.toString('utf8');
    } else if (field.fieldNumber === 2) {
      if (field.wireType !== 2) return null;
      const parsed = parseSummary(field.payload!);
      if (!parsed) return null;
      summary = parsed;
    }
  }
  return { key, summary };
}

function parseMapEntryKey(payload: Buffer): { key: string | null } | null {
  let key: string | null = null;
  let pos = 0;
  while (pos < payload.length) {
    const field = readField(payload, pos);
    if (!field) return null;
    pos = field.end;
    if (field.fieldNumber === 1) {
      if (field.wireType !== 2) return null;
      key = field.payload!.toString('utf8');
    }
  }
  return { key };
}

function toBuffer(buf: Uint8Array): Buffer {
  if (Buffer.isBuffer(buf)) return buf;
  return Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
}

export function quietAcpSummariesState(
  buf: Uint8Array,
  opts?: QuietSummariesFilterOptions
): QuietSummariesResult | null {
  const input = toBuffer(buf);
  const fields: ParsedField[] = [];
  let pos = 0;
  while (pos < input.length) {
    const field = readField(input, pos);
    if (!field) return null;
    fields.push(field);
    pos = field.end;
  }

  const only = opts?.onlySessionIds;
  const droppedSet = new Set<string>();
  const droppedOrder: string[] = [];
  const keyedFields: Array<{ field: ParsedField; key: string | null }> = [];

  for (const field of fields) {
    if (field.fieldNumber === 1) {
      if (field.wireType !== 2 || !field.payload) return null;
      const entry = parseSummaryMapEntry(field.payload);
      if (!entry) return null;
      keyedFields.push({ field, key: entry.key });
      if (
        entry.key !== null &&
        isNonIdle(entry.summary) &&
        (!only || only.has(entry.key))
      ) {
        if (!droppedSet.has(entry.key)) droppedOrder.push(entry.key);
        droppedSet.add(entry.key);
      }
    } else if (field.fieldNumber === 2) {
      if (field.wireType !== 2 || !field.payload) return null;
      const entry = parseMapEntryKey(field.payload);
      if (!entry) return null;
      keyedFields.push({ field, key: entry.key });
    } else {
      keyedFields.push({ field, key: null });
    }
  }

  if (droppedSet.size === 0) return null;

  const kept: Buffer[] = [];
  for (const item of keyedFields) {
    if (
      (item.field.fieldNumber === 1 || item.field.fieldNumber === 2) &&
      item.key !== null &&
      droppedSet.has(item.key)
    ) {
      continue;
    }
    kept.push(item.field.raw);
  }

  return { state: Buffer.concat(kept), dropped: droppedOrder };
}

export async function quietAcpSummariesFile(
  agyDataDir: string | null | undefined,
  opts?: QuietSummariesFilterOptions
): Promise<{ modified: boolean; dropped: string[] }> {
  const noop = (): { modified: boolean; dropped: string[] } => ({ modified: false, dropped: [] });
  if (typeof agyDataDir !== 'string' || agyDataDir.length === 0) return noop();

  const filePath = join(agyDataDir, ACP_SUMMARIES_FILENAME);
  try {
    const stat = lstatSync(filePath);
    // lstat never follows a symlink; reject symlinks, directories, etc.
    if (stat.isSymbolicLink() || !stat.isFile()) return noop();
    const buf = readFileSync(filePath);
    const result = quietAcpSummariesState(buf, opts);
    if (!result) return noop();

    const tempPath = join(
      dirname(filePath),
      `.${ACP_SUMMARIES_FILENAME}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
    );
    try {
      writeFileSync(tempPath, result.state, { mode: 0o600, flag: 'wx' });
      renameSync(tempPath, filePath);
    } catch {
      try {
        unlinkSync(tempPath);
      } catch {
        // Best-effort cleanup; the original file is untouched on failure.
      }
      return noop();
    }
    return { modified: true, dropped: result.dropped };
  } catch {
    return noop();
  }
}
