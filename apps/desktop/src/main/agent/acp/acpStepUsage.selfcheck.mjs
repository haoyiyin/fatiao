#!/usr/bin/env node
/**
 * acpStepUsage.selfcheck — gate for the read-only `agy` per-generation usage
 * SQLite reader.
 *
 * Why: during suspended multi-tool ACP turns the ACP prompt result does not
 * carry final usage yet; reading `conversations/<id>.db` must decode exact
 * protobuf usage, ignore pre-send pending rows, fall back to legacy `steps`,
 * pin one table per turn, and never create WAL sidecars while probing.
 *
 * Run: node --import ./node_modules/tsx/dist/loader.mjs apps/desktop/src/main/agent/acp/acpStepUsage.selfcheck.mjs
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  decodeAcpGenerationUsage,
  decodeAcpStepUsage,
  readAcpUsageAfter,
  readAcpUsageCursor,
  resolveAcpSessionDbPath,
  sumAcpStepUsage
} from './acpStepUsage.ts';

let assertions = 0;
function check(condition, message) {
  assertions++;
  assert.ok(condition, message);
}
function eq(actual, expected, message) {
  assertions++;
  assert.deepEqual(actual, expected, message);
}

// ---------------------------------------------------------------------------
// Protobuf encoding helpers (wire format used by agy)
// ---------------------------------------------------------------------------
function encodeVarint(value) {
  let v = BigInt(value);
  const out = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}
function fieldVarint(field, value) {
  return Buffer.concat([encodeVarint((field << 3) | 0), encodeVarint(value)]);
}
function fieldBytes(field, bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(buf.length), buf]);
}
function usageMessage({ input = 0, output = 0, write = 0, read = 0, thinking = 0 }) {
  const parts = [];
  if (input) parts.push(fieldVarint(2, input));
  if (output) parts.push(fieldVarint(3, output));
  if (write) parts.push(fieldVarint(4, write));
  if (read) parts.push(fieldVarint(5, read));
  if (thinking) parts.push(fieldVarint(9, thinking));
  return Buffer.concat(parts);
}
function stepMetadata(u) {
  return fieldBytes(9, usageMessage(u));
}
function contextMessage(context) {
  // Field 9 -> field 10 -> field 1 (varint context).
  const inner = fieldVarint(1, context);
  return fieldBytes(10, inner);
}
const NEG_ONE_VARINT = Buffer.from([
  0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01
]);
function contextMessageWithParentIdx(context) {
  // Real agy 1.6.1 sends `chat.field9.field2 = -1` (10-byte two's-complement
  // varint = 18446744073709551615n) alongside field10.field1 context.
  return Buffer.concat([
    Buffer.concat([encodeVarint((2 << 3) | 0), NEG_ONE_VARINT]),
    fieldBytes(10, fieldVarint(1, context))
  ]);
}
function generationMessage(u, context, siblingNegOne = false) {
  const chatParts = [];
  if (u) chatParts.push(fieldBytes(4, usageMessage(u)));
  if (context !== undefined) {
    chatParts.push(
      fieldBytes(
        9,
        siblingNegOne ? contextMessageWithParentIdx(context) : contextMessage(context)
      )
    );
  }
  return fieldBytes(1, Buffer.concat(chatParts));
}

const tmpRoot = mkdtempSync(join(tmpdir(), 'fatiao-acp-step-usage-'));
try {
  // -------------------------------------------------------------------------
  // 1. resolveAcpSessionDbPath validation
  // -------------------------------------------------------------------------
  const agyDir = join(tmpRoot, 'agy');
  eq(
    resolveAcpSessionDbPath(agyDir, 'abc_123-XYZ'),
    join(agyDir, 'conversations', 'abc_123-XYZ.db'),
    'valid path resolves under conversations/'
  );
  eq(resolveAcpSessionDbPath(agyDir, '../evil'), null, 'path traversal sessionId rejected');
  eq(resolveAcpSessionDbPath(agyDir, 'bad/id'), null, 'slash sessionId rejected');
  eq(resolveAcpSessionDbPath(agyDir, ''), null, 'empty sessionId rejected');
  eq(resolveAcpSessionDbPath(agyDir, 'a'.repeat(129)), null, 'overlong sessionId rejected');
  eq(resolveAcpSessionDbPath('relative/dir', 'abc'), null, 'relative agyDataDir rejected');
  eq(resolveAcpSessionDbPath('', 'abc'), null, 'empty agyDataDir rejected');
  eq(resolveAcpSessionDbPath(`${agyDir}\0evil`, 'abc'), null, 'NUL agyDataDir rejected');
  eq(resolveAcpSessionDbPath(null, 'abc'), null, 'null agyDataDir rejected');
  eq(resolveAcpSessionDbPath(undefined, 'abc'), null, 'undefined agyDataDir rejected');

  // -------------------------------------------------------------------------
  // 2. Pure protobuf decoders
  // -------------------------------------------------------------------------
  const sampleUsage = { input: 101, output: 22, write: 33, read: 44, thinking: 9 };
  eq(
    decodeAcpStepUsage(stepMetadata(sampleUsage)),
    sampleUsage,
    'decodeAcpStepUsage decodes metadata field 9 usage'
  );
  eq(
    decodeAcpGenerationUsage(generationMessage(sampleUsage, 777)),
    { ...sampleUsage, context: 777 },
    'decodeAcpGenerationUsage decodes usage + context path 1/4 and 1/9/10/1'
  );
  eq(
    decodeAcpGenerationUsage(generationMessage(sampleUsage, 888, true)),
    { ...sampleUsage, context: 888 },
    'decodeAcpGenerationUsage accepts 64-bit -1 sibling varint in field9.field2'
  );
  const pendingDecoded = decodeAcpGenerationUsage(generationMessage(null, 500));
  eq(
    pendingDecoded,
    { input: 0, output: 0, write: 0, read: 0, thinking: 0, context: 500 },
    'context-only generation decodes to zero counts + context'
  );
  eq(decodeAcpStepUsage(new Uint8Array([0xff, 0xff, 0xff])), null, 'corrupt step metadata -> null');
  eq(
    decodeAcpGenerationUsage(new Uint8Array([0x0a, 0x7f, 0x01])),
    null,
    'truncated generation protobuf -> null'
  );
  eq(decodeAcpGenerationUsage(new Uint8Array(0)), null, 'empty generation protobuf -> null');
  eq(decodeAcpStepUsage(Buffer.from([0x12, 0x02, 0x08, 0x05])), null, 'missing field 9 -> null');

  // -------------------------------------------------------------------------
  // 3. gen_metadata DB: pending row, billed row, incremental cursors, pinning
  // -------------------------------------------------------------------------
  const genDbPath = join(tmpRoot, 'gen.db');
  let db = new DatabaseSync(genDbPath);
  db.exec(
    'CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);' +
      'CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);'
  );
  const cursorEmpty = readAcpUsageCursor(genDbPath);
  eq(cursorEmpty.source, 'gen_metadata', 'prefers gen_metadata when both tables exist');
  eq(cursorEmpty.idx, -1, 'empty gen_metadata cursor idx is -1');
  eq(cursorEmpty.generationIdx, -1, 'empty gen_metadata generationIdx is -1');

  // Pre-send pending row only.
  db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
    0,
    generationMessage(null, 1000)
  );
  const pendingBatch = readAcpUsageAfter(genDbPath, cursorEmpty);
  eq(pendingBatch, { source: 'gen_metadata', steps: [], pending: true }, 'pending row is not billed');

  // Cursor taken after pending row should ignore that already-seen pending row.
  const cursorAfterPending = readAcpUsageCursor(genDbPath);
  eq(cursorAfterPending.source, 'gen_metadata', 'pending cursor source');
  eq(cursorAfterPending.idx, -1, 'pending row does not advance completed usage idx');
  eq(cursorAfterPending.generationIdx, 0, 'pending row advances generation high-water');
  eq(
    readAcpUsageAfter(genDbPath, cursorAfterPending),
    { source: 'gen_metadata', steps: [] },
    'cursor snapshot ignores pre-existing pending row'
  );

  // Billed row after pending row.
  db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
    1,
    generationMessage({ input: 10, output: 20, write: 3, read: 4, thinking: 5 }, 1111)
  );
  // Insert a conflicting steps row to prove one-table pinning (no double count).
  db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(
    1,
    15,
    3,
    stepMetadata({ input: 999, output: 999, write: 999, read: 999, thinking: 999 })
  );
  const batchFromStart = readAcpUsageAfter(genDbPath, cursorEmpty);
  eq(
    batchFromStart,
    {
      source: 'gen_metadata',
      steps: [
        { idx: 1, input: 10, output: 20, write: 3, read: 4, thinking: 5, context: 1111 }
      ]
    },
    'pending row skipped; billed row decoded with context; steps table ignored'
  );
  eq(
    readAcpUsageAfter(genDbPath, cursorAfterPending),
    {
      source: 'gen_metadata',
      steps: [
        { idx: 1, input: 10, output: 20, write: 3, read: 4, thinking: 5, context: 1111 }
      ]
    },
    'incremental read after pending sees billed row'
  );

  // Multi-step incremental cursor reads.
  const cursorAfterFirst = readAcpUsageCursor(genDbPath);
  eq(cursorAfterFirst.source, 'gen_metadata', 'cursor stays on gen_metadata');
  eq(cursorAfterFirst.idx, 1, 'cursor idx at first billed generation');
  eq(cursorAfterFirst.generationIdx, 1, 'cursor generationIdx at latest gen row');
  db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
    2,
    generationMessage({ input: 7, output: 8, write: 0, read: 9, thinking: 1 })
  );
  const batchIncremental = readAcpUsageAfter(genDbPath, cursorAfterFirst);
  eq(
    batchIncremental,
    {
      source: 'gen_metadata',
      steps: [{ idx: 2, input: 7, output: 8, write: 0, read: 9, thinking: 1 }]
    },
    'incremental read returns only rows after cursor'
  );
  // All-zero usage row is pending/failed, not billed.
  db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
    3,
    generationMessage({ input: 0, output: 0, write: 0, read: 0, thinking: 0 })
  );
  eq(
    readAcpUsageAfter(genDbPath, { source: 'gen_metadata', idx: 2, generationIdx: 2 }),
    { source: 'gen_metadata', steps: [], pending: true },
    'all-zero usage row is pending, not billed'
  );
  db.close();

  // -------------------------------------------------------------------------
  // 3b. Real agy 1.6.1 row: chat.field9.field2 = -1 (64-bit varint) alongside
  // valid field10.field1 context and chat.field4 usage must decode and bill.
  // -------------------------------------------------------------------------
  const negOneDbPath = join(tmpRoot, 'neg-one.db');
  db = new DatabaseSync(negOneDbPath);
  db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);');
  db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
    0,
    generationMessage(
      { input: 1000, output: 100, write: 0, read: 500, thinking: 40 },
      1500,
      true
    )
  );
  db.close();
  eq(
    readAcpUsageCursor(negOneDbPath),
    { source: 'gen_metadata', idx: 0, generationIdx: 0 },
    'cursor reads real agy row with -1 sibling varint'
  );
  eq(
    readAcpUsageAfter(negOneDbPath, { source: null, idx: -1, generationIdx: -1 }),
    {
      source: 'gen_metadata',
      steps: [
        { idx: 0, input: 1000, output: 100, write: 0, read: 500, thinking: 40, context: 1500 }
      ]
    },
    'readAcpUsageAfter decodes real agy row with -1 sibling varint and context'
  );

  // -------------------------------------------------------------------------
  // 4. steps-only legacy DB (step_type=15, status=3 only)
  // -------------------------------------------------------------------------
  const stepsDbPath = join(tmpRoot, 'steps.db');
  db = new DatabaseSync(stepsDbPath);
  db.exec(
    'CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);'
  );
  const insertStep = db.prepare(
    'INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)'
  );
  insertStep.run(0, 15, 3, stepMetadata({ input: 1, output: 2, write: 3, read: 4, thinking: 5 }));
  insertStep.run(1, 15, 3, stepMetadata({ input: 6, output: 7, write: 8, read: 9, thinking: 10 }));
  insertStep.run(2, 15, 1, stepMetadata({ input: 100, output: 100, write: 0, read: 0, thinking: 0 }));
  insertStep.run(3, 7, 3, stepMetadata({ input: 200, output: 200, write: 0, read: 0, thinking: 0 }));
  insertStep.run(4, 15, 3, new Uint8Array([0xff, 0x00])); // corrupt completed step
  const stepsCursor = readAcpUsageCursor(stepsDbPath);
  eq(
    stepsCursor,
    { source: 'steps', idx: 4 },
    'steps fallback cursor selects latest completed model step'
  );
  const stepsBatch = readAcpUsageAfter(stepsDbPath, {
    source: 'steps',
    idx: -1,
    generationIdx: -1
  });
  eq(
    stepsBatch,
    {
      source: 'steps',
      steps: [
        { idx: 0, input: 1, output: 2, write: 3, read: 4, thinking: 5 },
        { idx: 1, input: 6, output: 7, write: 8, read: 9, thinking: 10 }
      ]
    },
    'steps fallback ignores unfinished, non-model and corrupt rows'
  );
  eq(
    readAcpUsageAfter(stepsDbPath, { source: 'steps', idx: 1, generationIdx: -1 }),
    { source: 'steps', steps: [] },
    'legacy cursor emits no old steps'
  );
  db.close();

  // -------------------------------------------------------------------------
  // 5. WAL-mode DB after checkpoint must read without creating sidecars
  // -------------------------------------------------------------------------
  const walDbPath = join(tmpRoot, 'wal-checkpointed.db');
  db = new DatabaseSync(walDbPath);
  db.exec(
    'PRAGMA journal_mode = WAL;' +
      'CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);'
  );
  db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
    0,
    generationMessage({ input: 42, output: 11, write: 0, read: 2, thinking: 3 }, 321)
  );
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } catch {
    // ignore
  }
  const walCursorExpected = readAcpUsageCursor(walDbPath);
  void walCursorExpected;
  db.close();
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (existsSync(walDbPath + suffix)) unlinkSync(walDbPath + suffix);
  }
  const header = readFileSync(walDbPath);
  check(
    header.length >= 20 && header[18] === 2 && header[19] === 2,
    'test fixture is a checkpointed WAL database (header bytes 18/19 = 2)'
  );
  const walCursor = readAcpUsageCursor(walDbPath);
  eq(walCursor.source, 'gen_metadata', 'checkpointed WAL cursor reads via immutable URI');
  const walBatch = readAcpUsageAfter(walDbPath, { source: 'gen_metadata', idx: -1 });
  eq(
    walBatch,
    {
      source: 'gen_metadata',
      steps: [
        { idx: 0, input: 42, output: 11, write: 0, read: 2, thinking: 3, context: 321 }
      ]
    },
    'checkpointed WAL usage decodes without live sidecars'
  );
  check(!existsSync(`${walDbPath}-wal`), 'read leaves zero -wal sidecar behind');
  check(!existsSync(`${walDbPath}-shm`), 'read leaves zero -shm sidecar behind');
  check(!existsSync(`${walDbPath}-journal`), 'read leaves zero -journal sidecar behind');

  // -------------------------------------------------------------------------
  // 6. Missing / corrupt DBs and sumAcpStepUsage
  // -------------------------------------------------------------------------
  const missingPath = join(tmpRoot, 'missing.db');
  eq(
    readAcpUsageCursor(missingPath),
    { source: null, idx: -1, generationIdx: -1 },
    'missing DB returns sentinel cursor'
  );
  eq(readAcpUsageAfter(missingPath, { source: null, idx: -1, generationIdx: -1 }), null, 'missing DB delta is null');
  const corruptPath = join(tmpRoot, 'corrupt.db');
  writeFileSync(corruptPath, 'not a sqlite database');
  eq(readAcpUsageCursor(corruptPath), null, 'corrupt DB returns null without throwing');
  eq(
    readAcpUsageAfter(corruptPath, { source: null, idx: -1, generationIdx: -1 }),
    null,
    'corrupt DB delta returns null without throwing'
  );
  eq(readAcpUsageCursor(''), null, 'empty path returns null');
  eq(readAcpUsageCursor(null), null, 'null path returns null without throwing');

  eq(
    sumAcpStepUsage([
      { idx: 0, input: 10, output: 2, write: 3, read: 4, thinking: 5 },
      { idx: 1, input: 1, output: 20, write: 0, read: 40, thinking: 50 }
    ]),
    { uncachedInput: 11, cacheRead: 44, cacheWrite: 3, output: 22, thinking: 55 },
    'sumAcpStepUsage aggregates exact counters'
  );
  eq(
    sumAcpStepUsage([]),
    { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, thinking: 0 },
    'sumAcpStepUsage empty'
  );

  console.log(`acpStepUsage.selfcheck: ${assertions} assertions passed`);
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
