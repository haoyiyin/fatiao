/**
 * acpStepUsage.ts — read-only decoder for `agy`'s per-generation SQLite usage
 * store (`<agyDataDir>/conversations/<sessionId>.db`).
 *
 * Pure Node module (no electron imports): suitable for the sandbox worker and
 * standalone selfchecks. Reads are strictly read-only and WAL-safe: when the
 * database is checkpointed (WAL header bytes set, but no live `-wal`/`-shm`/
 * `-journal` sidecars), it is opened through SQLite's `immutable=1` URI so a
 * probe can never create sidecar files or fail on platforms that refuse opening
 * a checkpointed WAL database without one.
 */
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export type AcpStepUsageRecord = {
  idx: number;
  input: number;
  output: number;
  write: number;
  read: number;
  thinking: number;
  context?: number;
};

export type AcpUsageCursor = {
  source: 'gen_metadata' | 'steps' | null;
  idx: number;
  generationIdx?: number;
};

export type AcpUsageDeltaBatch = {
  source: 'gen_metadata' | 'steps';
  steps: AcpStepUsageRecord[];
  pending?: boolean;
};

export type AcpSummedStepUsage = {
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  thinking: number;
};

type SqliteModule = typeof import('node:sqlite');
type SqliteDatabase = import('node:sqlite').DatabaseSync;

declare const require: NodeRequire | undefined;

let sqliteLoadAttempted = false;
let cachedSqlite: SqliteModule | null = null;

function loadSqlite(): SqliteModule | null {
  if (sqliteLoadAttempted) return cachedSqlite;
  sqliteLoadAttempted = true;
  const sqliteId = 'node:sqlite';
  const candidates: Array<() => unknown> = [];
  if (typeof import.meta?.url === 'string' && import.meta.url.startsWith('file:')) {
    candidates.push(() => createRequire(import.meta.url)(sqliteId));
  }
  candidates.push(() => createRequire(pathToFileURL(join(process.cwd(), 'package.json')).href)(sqliteId));
  if (typeof require === 'function') {
    candidates.push(() => require(sqliteId));
  }
  for (const load of candidates) {
    try {
      const mod = load() as SqliteModule | undefined;
      if (mod && typeof mod.DatabaseSync === 'function') {
        cachedSqlite = mod;
        return cachedSqlite;
      }
    } catch {
      // try next loader candidate
    }
  }
  cachedSqlite = null;
  return null;
}

const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function isUsablePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    !value.includes('\0')
  );
}

export function resolveAcpSessionDbPath(
  agyDataDir: string | null | undefined,
  sessionId: string | null | undefined
): string | null {
  if (!isUsablePath(agyDataDir) || !isAbsolute(agyDataDir)) return null;
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) return null;
  return join(agyDataDir, 'conversations', `${sessionId}.db`);
}

// ---------------------------------------------------------------------------
// Minimal protobuf wire decoder
// ---------------------------------------------------------------------------

type WireField = {
  field: number;
  wire: number;
  varint?: bigint;
  bytes?: Uint8Array;
};

type VarintResult = { value: bigint; next: number };

function readVarint(data: Uint8Array, offset: number): VarintResult | null {
  let value = 0n;
  let shift = 0n;
  let pos = offset;
  for (let i = 0; i < 10; i++) {
    if (pos >= data.length) return null;
    const byte = data[pos++];
    if (i === 9 && byte > 1) return null;
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value, next: pos };
    }
    shift += 7n;
  }
  return null;
}

function parseMessage(data: Uint8Array): WireField[] | null {
  const fields: WireField[] = [];
  let pos = 0;
  while (pos < data.length) {
    const tag = readVarint(data, pos);
    if (!tag) return null;
    pos = tag.next;
    const fieldBig = tag.value >> 3n;
    const wire = Number(tag.value & 7n);
    if (fieldBig < 1n || fieldBig > 0x1fffffffn) return null;
    const field = Number(fieldBig);

    if (wire === 0) {
      const v = readVarint(data, pos);
      if (!v) return null;
      pos = v.next;
      fields.push({ field, wire, varint: v.value });
    } else if (wire === 1) {
      if (pos + 8 > data.length) return null;
      pos += 8;
      fields.push({ field, wire });
    } else if (wire === 2) {
      const len = readVarint(data, pos);
      if (!len) return null;
      pos = len.next;
      if (len.value > BigInt(data.length - pos)) return null;
      const end = pos + Number(len.value);
      fields.push({ field, wire, bytes: data.subarray(pos, end) });
      pos = end;
    } else if (wire === 5) {
      if (pos + 4 > data.length) return null;
      pos += 4;
      fields.push({ field, wire });
    } else {
      // Groups and invalid wire types are not part of the agy usage schema.
      return null;
    }
  }
  return fields;
}

function asBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return null;
}

type UsageCounts = {
  input: number;
  output: number;
  write: number;
  read: number;
  thinking: number;
};

function toSafeCount(v: bigint | undefined): number | null {
  const b = v ?? 0n;
  if (b < 0n || b > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(b);
}

function decodeUsageMessage(bytes: Uint8Array): UsageCounts | null {
  const fields = parseMessage(bytes);
  if (!fields) return null;
  const counts: UsageCounts = { input: 0, output: 0, write: 0, read: 0, thinking: 0 };
  for (const f of fields) {
    if (f.field !== 2 && f.field !== 3 && f.field !== 4 && f.field !== 5 && f.field !== 9) {
      continue;
    }
    if (f.wire !== 0) return null;
    const value = toSafeCount(f.varint);
    if (value === null) return null;
    if (f.field === 2) counts.input = value;
    else if (f.field === 3) counts.output = value;
    else if (f.field === 4) counts.write = value;
    else if (f.field === 5) counts.read = value;
    else counts.thinking = value;
  }
  return counts;
}

export function decodeAcpStepUsage(
  metadata: Uint8Array
): Omit<AcpStepUsageRecord, 'idx' | 'context'> | null {
  if (!(metadata instanceof Uint8Array)) return null;
  const fields = parseMessage(metadata);
  if (!fields) return null;
  let usageBytes: Uint8Array | undefined;
  for (const f of fields) {
    if (f.field !== 9) continue;
    if (f.wire !== 2) return null;
    usageBytes = f.bytes;
  }
  if (!usageBytes) return null;
  const usage = decodeUsageMessage(usageBytes);
  if (!usage) return null;
  return {
    input: usage.input,
    output: usage.output,
    write: usage.write,
    read: usage.read,
    thinking: usage.thinking
  };
}

function decodeContextFromChat(chatFields: readonly WireField[]): number | undefined | null {
  let level9: Uint8Array | undefined;
  for (const f of chatFields) {
    if (f.field !== 9) continue;
    if (f.wire !== 2) return null;
    level9 = f.bytes;
  }
  if (!level9) return undefined;
  const level9Fields = parseMessage(level9);
  if (!level9Fields) return null;
  let level10: Uint8Array | undefined;
  for (const f of level9Fields) {
    if (f.field !== 10) continue;
    if (f.wire !== 2) return null;
    level10 = f.bytes;
  }
  if (!level10) return undefined;
  const level10Fields = parseMessage(level10);
  if (!level10Fields) return null;
  let context: number | undefined;
  for (const f of level10Fields) {
    if (f.field !== 1) continue;
    if (f.wire !== 0) return null;
    const value = toSafeCount(f.varint);
    if (value === null) return null;
    context = value;
  }
  return context;
}

export function decodeAcpGenerationUsage(
  data: Uint8Array
): Omit<AcpStepUsageRecord, 'idx'> | null {
  if (!(data instanceof Uint8Array)) return null;
  const top = parseMessage(data);
  if (!top) return null;
  let chatBytes: Uint8Array | undefined;
  for (const f of top) {
    if (f.field !== 1) continue;
    if (f.wire !== 2) return null;
    chatBytes = f.bytes;
  }
  if (!chatBytes) return null;
  const chat = parseMessage(chatBytes);
  if (!chat) return null;

  let usageBytes: Uint8Array | undefined;
  for (const f of chat) {
    if (f.field !== 4) continue;
    if (f.wire !== 2) return null;
    usageBytes = f.bytes;
  }
  const context = decodeContextFromChat(chat);
  if (context === null) return null;

  let usage: UsageCounts | null = null;
  if (usageBytes) {
    usage = decodeUsageMessage(usageBytes);
    if (!usage) return null;
  }
  if (!usage && context === undefined) return null;

  const counts: UsageCounts = usage ?? { input: 0, output: 0, write: 0, read: 0, thinking: 0 };
  const result: Omit<AcpStepUsageRecord, 'idx'> = {
    input: counts.input,
    output: counts.output,
    write: counts.write,
    read: counts.read,
    thinking: counts.thinking
  };
  if (context !== undefined) result.context = context;
  return result;
}

// ---------------------------------------------------------------------------
// Read-only SQLite access
// ---------------------------------------------------------------------------

type FileState = 'file' | 'missing' | 'invalid';

function inspectFile(resolvedPath: string): FileState {
  try {
    const st = statSync(resolvedPath);
    return st.isFile() ? 'file' : 'invalid';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === 'ENOENT' ? 'missing' : 'invalid';
  }
}

function hasAnySidecars(resolvedPath: string): boolean {
  return (
    existsSync(`${resolvedPath}-wal`) ||
    existsSync(`${resolvedPath}-shm`) ||
    existsSync(`${resolvedPath}-journal`)
  );
}

function isCheckpointedWalDb(resolvedPath: string): boolean {
  let fd: number | null = null;
  try {
    fd = openSync(resolvedPath, 'r');
    const header = Buffer.alloc(20);
    const n = readSync(fd, header, 0, 20, 0);
    return n >= 20 && header[18] === 2 && header[19] === 2;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function hasLiveWal(resolvedPath: string): boolean {
  return existsSync(`${resolvedPath}-wal`);
}

function immutableFileUri(resolvedPath: string): string {
  // pathToFileURL handles POSIX paths, Windows drive paths and UNC paths
  // (`file://server/share/...`) with proper percent-encoding.
  return `${pathToFileURL(resolvedPath).href}?immutable=1`;
}

function openLiveReadonly(sqlite: SqliteModule, resolvedPath: string): SqliteDatabase {
  return new sqlite.DatabaseSync(resolvedPath, { readOnly: true, timeout: 0 });
}

function runLiveReadonly<T>(
  sqlite: SqliteModule,
  resolvedPath: string,
  fn: (db: SqliteDatabase) => T
): T {
  const db = openLiveReadonly(sqlite, resolvedPath);
  try {
    return fn(db);
  } finally {
    try {
      db.close();
    } catch {
      // ignore close errors
    }
  }
}

function runWithReadonlyDb<T>(
  sqlite: SqliteModule,
  resolvedPath: string,
  fn: (db: SqliteDatabase) => T
): T {
  const useImmutable = isCheckpointedWalDb(resolvedPath) && !hasAnySidecars(resolvedPath);
  if (!useImmutable) return runLiveReadonly(sqlite, resolvedPath, fn);

  let db: SqliteDatabase | null = null;
  try {
    db = new sqlite.DatabaseSync(immutableFileUri(resolvedPath), {
      readOnly: true,
      timeout: 0
    });
    const result = fn(db);
    if (hasLiveWal(resolvedPath)) {
      try {
        db.close();
      } catch {
        // ignore
      }
      db = null;
      return runLiveReadonly(sqlite, resolvedPath, fn);
    }
    return result;
  } catch (err) {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore
      }
      db = null;
    }
    if (hasLiveWal(resolvedPath)) {
      return runLiveReadonly(sqlite, resolvedPath, fn);
    }
    throw err;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }
}

function tableSet(db: SqliteDatabase): Set<string> {
  const rows = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('gen_metadata', 'steps')"
    )
    .all() as Array<Record<string, unknown>>;
  const tables = new Set<string>();
  for (const row of rows) {
    if (typeof row.name === 'string') tables.add(row.name.toLowerCase());
  }
  return tables;
}

function rowIdx(value: unknown): number | null {
  const n = typeof value === 'bigint' ? Number(value) : typeof value === 'number' ? value : NaN;
  return Number.isFinite(n) ? n : null;
}

function usageTotal(usage: Omit<AcpStepUsageRecord, 'idx'> | UsageCounts): number {
  return usage.input + usage.output + usage.write + usage.read + usage.thinking;
}

function readCursorFromDb(db: SqliteDatabase): AcpUsageCursor {
  const tables = tableSet(db);
  if (tables.has('gen_metadata')) {
    const rows = db
      .prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC')
      .all() as Array<Record<string, unknown>>;
    let maxRawIdx = -1;
    let maxBilledIdx = -1;
    for (const row of rows) {
      const idx = rowIdx(row.idx);
      if (idx === null) continue;
      if (idx > maxRawIdx) maxRawIdx = idx;
      const bytes = asBytes(row.data);
      if (!bytes) continue;
      const decoded = decodeAcpGenerationUsage(bytes);
      if (!decoded) continue;
      if (usageTotal(decoded) > 0 && idx > maxBilledIdx) maxBilledIdx = idx;
    }
    return {
      source: 'gen_metadata',
      idx: maxBilledIdx,
      generationIdx: maxRawIdx
    };
  }
  if (tables.has('steps')) {
    const rows = db
      .prepare('SELECT idx FROM steps WHERE step_type = 15 AND status = 3 ORDER BY idx ASC')
      .all() as Array<Record<string, unknown>>;
    let maxCompletedIdx = -1;
    for (const row of rows) {
      const idx = rowIdx(row.idx);
      if (idx !== null && idx > maxCompletedIdx) maxCompletedIdx = idx;
    }
    return {
      source: 'steps',
      idx: maxCompletedIdx
    };
  }
  return { source: null, idx: -1, generationIdx: -1 };
}

function readAfterFromDb(db: SqliteDatabase, cursor: AcpUsageCursor): AcpUsageDeltaBatch | null {
  const cursorSource = cursor?.source;
  if (
    cursorSource !== null &&
    cursorSource !== undefined &&
    cursorSource !== 'gen_metadata' &&
    cursorSource !== 'steps'
  ) {
    return null;
  }
  const tables = tableSet(db);
  let source: 'gen_metadata' | 'steps';
  if (cursorSource === 'gen_metadata' || cursorSource === 'steps') {
    if (!tables.has(cursorSource)) return null;
    source = cursorSource;
  } else if (tables.has('gen_metadata')) {
    source = 'gen_metadata';
  } else if (tables.has('steps')) {
    source = 'steps';
  } else {
    return null;
  }

  const afterIdx =
    typeof cursor?.idx === 'number' && Number.isFinite(cursor.idx) ? cursor.idx : -1;

  if (source === 'gen_metadata') {
    const baselineGenIdx =
      typeof cursor?.generationIdx === 'number' && Number.isFinite(cursor.generationIdx)
        ? cursor.generationIdx
        : -1;
    const rows = db
      .prepare('SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx ASC')
      .all(afterIdx) as Array<Record<string, unknown>>;
    const steps: AcpStepUsageRecord[] = [];
    let pending = false;
    for (const row of rows) {
      const idx = rowIdx(row.idx);
      if (idx === null) continue;
      const bytes = asBytes(row.data);
      if (!bytes) continue;
      const decoded = decodeAcpGenerationUsage(bytes);
      if (!decoded) continue;
      if (usageTotal(decoded) > 0) {
        const record: AcpStepUsageRecord = {
          idx,
          input: decoded.input,
          output: decoded.output,
          write: decoded.write,
          read: decoded.read,
          thinking: decoded.thinking
        };
        if (decoded.context !== undefined) record.context = decoded.context;
        steps.push(record);
        pending = false;
      } else {
        // A pre-send context-only / zero-usage row is a pending or failed
        // generation, not a completed billed call.
        if (idx <= baselineGenIdx) continue;
        pending = true;
      }
    }
    return pending ? { source, steps, pending: true } : { source, steps };
  }

  const rows = db
    .prepare(
      'SELECT idx, metadata FROM steps WHERE idx > ? AND step_type = 15 AND status = 3 ORDER BY idx ASC'
    )
    .all(afterIdx) as Array<Record<string, unknown>>;
  const steps: AcpStepUsageRecord[] = [];
  for (const row of rows) {
    const idx = rowIdx(row.idx);
    if (idx === null) continue;
    const bytes = asBytes(row.metadata);
    if (!bytes) continue;
    const usage = decodeAcpStepUsage(bytes);
    if (!usage) continue;
    steps.push({
      idx,
      input: usage.input,
      output: usage.output,
      write: usage.write,
      read: usage.read,
      thinking: usage.thinking
    });
  }
  return { source, steps };
}

export function readAcpUsageCursor(dbPath: string): AcpUsageCursor | null {
  if (!isUsablePath(dbPath)) return null;
  const sqlite = loadSqlite();
  if (!sqlite) return null;
  const resolvedPath = resolve(dbPath);
  const state = inspectFile(resolvedPath);
  if (state === 'missing') return { source: null, idx: -1, generationIdx: -1 };
  if (state !== 'file') return null;
  try {
    return runWithReadonlyDb(sqlite, resolvedPath, readCursorFromDb);
  } catch {
    return null;
  }
}

export function readAcpUsageAfter(
  dbPath: string,
  cursor: AcpUsageCursor
): AcpUsageDeltaBatch | null {
  if (!isUsablePath(dbPath)) return null;
  if (!cursor || typeof cursor !== 'object') return null;
  const sqlite = loadSqlite();
  if (!sqlite) return null;
  const resolvedPath = resolve(dbPath);
  const state = inspectFile(resolvedPath);
  if (state !== 'file') return null;
  try {
    return runWithReadonlyDb(sqlite, resolvedPath, (db) => readAfterFromDb(db, cursor));
  } catch {
    return null;
  }
}

function safeCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
}

export function sumAcpStepUsage(steps: readonly AcpStepUsageRecord[]): AcpSummedStepUsage {
  let uncachedInput = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let output = 0;
  let thinking = 0;
  for (const step of steps) {
    uncachedInput += safeCount(step.input);
    cacheRead += safeCount(step.read);
    cacheWrite += safeCount(step.write);
    output += safeCount(step.output);
    thinking += safeCount(step.thinking);
  }
  return { uncachedInput, cacheRead, cacheWrite, output, thinking };
}
