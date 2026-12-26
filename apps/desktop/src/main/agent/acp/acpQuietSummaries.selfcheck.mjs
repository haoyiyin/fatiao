#!/usr/bin/env node
/**
 * acpQuietSummaries.selfcheck — gate for protobuf-preserving removal of
 * non-idle conversation summaries from agy's shared
 * `jetbox_summaries_proto.pb` state file.
 *
 * Why: a newly launched `agy` process must not auto-resume other active or
 * suspended Fatiao sessions sharing the user's default state file; the rewrite
 * must preserve idle sessions and unknown protobuf fields byte-for-byte, and
 * must fail closed on corrupt files or symlinked state paths.
 *
 * Run: node --import ./node_modules/tsx/dist/loader.mjs apps/desktop/src/main/agent/acp/acpQuietSummaries.selfcheck.mjs
 */
import assert from 'node:assert/strict';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ACP_SUMMARIES_FILENAME,
  quietAcpSummariesFile,
  quietAcpSummariesState
} from './acpQuietSummaries.ts';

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
// Minimal protobuf encoder helpers
// ---------------------------------------------------------------------------
function varint(value) {
  let v = BigInt(value);
  const bytes = [];
  while (v > 0x7fn) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

function fieldVarint(num, value) {
  return Buffer.concat([varint((BigInt(num) << 3n) | 0n), varint(value)]);
}

function fieldFixed64(num, bytes8) {
  assert.equal(bytes8.length, 8);
  return Buffer.concat([varint((BigInt(num) << 3n) | 1n), bytes8]);
}

function fieldLen(num, payload) {
  const p = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  return Buffer.concat([varint((BigInt(num) << 3n) | 2n), varint(p.length), p]);
}

function fieldFixed32(num, bytes4) {
  assert.equal(bytes4.length, 4);
  return Buffer.concat([varint((BigInt(num) << 3n) | 5n), bytes4]);
}

function summaryMessage(fields = {}) {
  const parts = [];
  if (fields.status !== undefined) parts.push(fieldVarint(5, fields.status));
  if (fields.not_fully_idle !== undefined) parts.push(fieldVarint(21, fields.not_fully_idle));
  if (fields.background_task_count !== undefined) {
    parts.push(fieldVarint(29, fields.background_task_count));
  }
  if (fields.has_running_subagents !== undefined) {
    parts.push(fieldVarint(30, fields.has_running_subagents));
  }
  if (fields.extra) parts.push(fields.extra);
  return Buffer.concat(parts);
}

function summaryEntry(key, fields) {
  const parts = [fieldLen(1, Buffer.from(key, 'utf8'))];
  const summary = summaryMessage(fields);
  if (summary.length > 0) parts.push(fieldLen(2, summary));
  if (fields?.entryExtra) parts.push(fields.entryExtra);
  return Buffer.concat(parts);
}

function fileModTimeEntry(key, value = 123456789) {
  return Buffer.concat([
    fieldLen(1, Buffer.from(key, 'utf8')),
    fieldVarint(2, value)
  ]);
}

function buildStateBuffer(spec) {
  // spec: array of { kind: 'summary'|'time'|'raw', key?, fields?, value?, raw? }
  const chunks = [];
  for (const item of spec) {
    if (item.kind === 'summary') {
      chunks.push(fieldLen(1, summaryEntry(item.key, item.fields ?? {})));
    } else if (item.kind === 'time') {
      chunks.push(fieldLen(2, fileModTimeEntry(item.key, item.value ?? 1)));
    } else if (item.kind === 'raw') {
      chunks.push(item.raw);
    }
  }
  return Buffer.concat(chunks);
}

// ---------------------------------------------------------------------------
// 1. Full filter: non-idle variants are dropped from fields 1 and 2
// ---------------------------------------------------------------------------
const unknownFields = [
  fieldVarint(15, 123),
  fieldFixed64(16, Buffer.from('1122334455667788', 'hex')),
  fieldLen(17, Buffer.from('raw-unknown-payload', 'utf8')),
  fieldFixed32(18, Buffer.from('aabbccdd', 'hex'))
];

const entriesSpec = [
  { key: 'idle_zero', fields: { status: 0 } },
  { key: 'idle_one', fields: { status: 1 } },
  { key: 'running', fields: { status: 2 } },
  { key: 'canceling', fields: { status: 3 } },
  { key: 'busy', fields: { status: 4 } },
  { key: 'not_fully_idle', fields: { status: 1, not_fully_idle: 1 } },
  { key: 'background', fields: { status: 0, background_task_count: 2 } },
  { key: 'subagents', fields: { status: 1, has_running_subagents: 1 } },
  {
    key: 'idle_with_unknown',
    fields: {
      status: 1,
      extra: fieldLen(9, Buffer.from('summary-extra', 'utf8')),
      entryExtra: fieldVarint(7, 99)
    }
  }
];

const spec = [];
for (const raw of unknownFields) spec.push({ kind: 'raw', raw });
for (const entry of entriesSpec) spec.push({ kind: 'summary', key: entry.key, fields: entry.fields });
for (const entry of entriesSpec) spec.push({ kind: 'time', key: entry.key, value: 500 + entry.key.length });
spec.push({ kind: 'time', key: 'idle_zero_extra_time', value: 777 });
const input = buildStateBuffer(spec);

const droppedKeys = [
  'running',
  'canceling',
  'busy',
  'not_fully_idle',
  'background',
  'subagents'
];

const keptSpec = [
  ...unknownFields.map((raw) => ({ kind: 'raw', raw })),
  ...entriesSpec
    .filter((entry) => !droppedKeys.includes(entry.key))
    .map((entry) => ({ kind: 'summary', key: entry.key, fields: entry.fields })),
  ...entriesSpec
    .filter((entry) => !droppedKeys.includes(entry.key))
    .map((entry) => ({ kind: 'time', key: entry.key, value: 500 + entry.key.length })),
  { kind: 'time', key: 'idle_zero_extra_time', value: 777 }
];

const resultAll = quietAcpSummariesState(input);
check(resultAll !== null, 'non-idle state returns a rewrite result');
eq(resultAll.dropped.slice().sort(), droppedKeys.slice().sort(), 'all non-idle IDs are reported');
eq(
  resultAll.state,
  buildStateBuffer(keptSpec),
  'idle entries, idle file_mod_times, and unknown fields survive byte-for-byte'
);
check(
  !resultAll.state.includes(Buffer.from('running')),
  'dropped summary key is absent from rewritten state'
);

// ---------------------------------------------------------------------------
// 2. onlySessionIds narrows removal strictly to owned conversations
// ---------------------------------------------------------------------------
const onlyResult = quietAcpSummariesState(input, {
  onlySessionIds: new Set(['running', 'background'])
});
check(onlyResult !== null, 'onlySessionIds with matching non-idle returns a result');
eq(onlyResult.dropped.slice().sort(), ['background', 'running'], 'only owned IDs are dropped');
const onlyKeptSpec = [
  ...unknownFields.map((raw) => ({ kind: 'raw', raw })),
  ...entriesSpec
    .filter((entry) => entry.key !== 'running' && entry.key !== 'background')
    .map((entry) => ({ kind: 'summary', key: entry.key, fields: entry.fields })),
  ...entriesSpec
    .filter((entry) => entry.key !== 'running' && entry.key !== 'background')
    .map((entry) => ({ kind: 'time', key: entry.key, value: 500 + entry.key.length })),
  { kind: 'time', key: 'idle_zero_extra_time', value: 777 }
];
eq(
  onlyResult.state,
  buildStateBuffer(onlyKeptSpec),
  'unowned non-idle entries remain byte-for-byte untouched'
);

const unrelatedOnly = quietAcpSummariesState(input, {
  onlySessionIds: new Set(['some_other_session'])
});
eq(unrelatedOnly, null, 'onlySessionIds with no matching non-idle returns null');

// ---------------------------------------------------------------------------
// 3. All-idle state returns null (no unnecessary disk write)
// ---------------------------------------------------------------------------
const allIdleInput = buildStateBuffer([
  { kind: 'summary', key: 'a', fields: { status: 0 } },
  { kind: 'summary', key: 'b', fields: { status: 1 } },
  { kind: 'time', key: 'a', value: 1 },
  { kind: 'time', key: 'b', value: 2 }
]);
eq(quietAcpSummariesState(allIdleInput), null, 'all-idle input returns null');

// ---------------------------------------------------------------------------
// 4. Corrupt/truncated protobuf inputs return null without throwing
// ---------------------------------------------------------------------------
const corruptCases = [
  ['truncated length-delimited payload', Buffer.concat([varint((1 << 3) | 2), varint(50), Buffer.from([1, 2, 3])])],
  ['invalid wire type 6', Buffer.from([(1 << 3) | 6, 0])],
  ['truncated tag', Buffer.from([0x80])],
  ['overlong varint (>10 bytes)', Buffer.concat([varint((15 << 3) | 0), Buffer.alloc(11, 0x80)])],
  ['truncated fixed64', Buffer.concat([varint((16 << 3) | 1), Buffer.from([1, 2, 3])])],
  ['truncated fixed32', Buffer.concat([varint((18 << 3) | 5), Buffer.from([1, 2])])],
  [
    'bad nested summary wire',
    fieldLen(1, Buffer.concat([fieldLen(1, Buffer.from('bad')), fieldLen(2, Buffer.from([(5 << 3) | 2, 0]))]))
  ]
];
for (const [label, bad] of corruptCases) {
  let value;
  let threw = false;
  try {
    value = quietAcpSummariesState(bad);
  } catch {
    threw = true;
  }
  check(!threw, `corrupt input (${label}) does not throw`);
  eq(value, null, `corrupt input (${label}) returns null`);
}

// ---------------------------------------------------------------------------
// 5. File wrapper: atomic rewrite, mode 0600, all-idle no mtime change
// ---------------------------------------------------------------------------
const root = mkdtempSync(join(tmpdir(), 'fatiao-quiet-summaries-'));
try {
  const filePath = join(root, ACP_SUMMARIES_FILENAME);

  eq(
    await quietAcpSummariesFile(root),
    { modified: false, dropped: [] },
    'missing state file is a no-op'
  );
  eq(
    await quietAcpSummariesFile(join(root, 'does-not-exist')),
    { modified: false, dropped: [] },
    'missing directory is a no-op'
  );
  eq(
    await quietAcpSummariesFile(null),
    { modified: false, dropped: [] },
    'null directory is a no-op'
  );

  writeFileSync(filePath, allIdleInput, { mode: 0o600 });
  const oldTime = new Date(1700000000000);
  utimesSync(filePath, oldTime, oldTime);
  const mtimeBefore = lstatSync(filePath).mtimeMs;
  eq(
    await quietAcpSummariesFile(root),
    { modified: false, dropped: [] },
    'all-idle file reports unmodified'
  );
  const mtimeAfter = lstatSync(filePath).mtimeMs;
  check(mtimeAfter === mtimeBefore, 'all-idle file mtime is preserved');
  eq(readFileSync(filePath), allIdleInput, 'all-idle file content is preserved');

  writeFileSync(filePath, input, { mode: 0o600 });
  const fileResult = await quietAcpSummariesFile(root, {
    onlySessionIds: new Set(['running'])
  });
  eq(fileResult, { modified: true, dropped: ['running'] }, 'file rewrite reports dropped session');
  eq(
    readFileSync(filePath),
    quietAcpSummariesState(input, { onlySessionIds: new Set(['running']) }).state,
    'file rewrite writes the filtered state bytes'
  );
  const fileMode = lstatSync(filePath).mode & 0o777;
  eq(fileMode, 0o600, 'rewritten state file keeps mode 0600');

  writeFileSync(filePath, Buffer.from([0xff, 0x80, 0x01]), { mode: 0o600 });
  eq(
    await quietAcpSummariesFile(root),
    { modified: false, dropped: [] },
    'corrupt state file is left untouched (no-op result)'
  );
  eq(
    readFileSync(filePath),
    Buffer.from([0xff, 0x80, 0x01]),
    'corrupt state file bytes are not overwritten'
  );

  // Symlinked state file must never be followed or modified.
  const realTarget = join(root, 'real-target.pb');
  writeFileSync(realTarget, input, { mode: 0o600 });
  // Put a symlinked file in a separate real directory.
  const stateDir = join(root, 'state-dir');
  mkdirSync(stateDir);
  symlinkSync(realTarget, join(stateDir, ACP_SUMMARIES_FILENAME));
  eq(
    await quietAcpSummariesFile(stateDir),
    { modified: false, dropped: [] },
    'symlinked state file is rejected'
  );
  eq(readFileSync(realTarget), input, 'symlink target bytes are untouched');
  check(
    lstatSync(join(stateDir, ACP_SUMMARIES_FILENAME)).isSymbolicLink(),
    'symlinked state path remains a symlink'
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(`acpQuietSummaries selfcheck passed (${assertions} assertions)`);
