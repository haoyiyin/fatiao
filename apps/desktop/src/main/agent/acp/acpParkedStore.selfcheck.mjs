#!/usr/bin/env node
/**
 * acpParkedStore.selfcheck — gate for atomic, lockfile-protected parked ACP
 * session persistence.
 *
 * Why: warm/suspended ACP sessions must survive process restarts and deploys;
 * concurrent writers must merge instead of clobbering, expired/invalid/corrupt
 * data must be dropped cleanly, and a crashed writer's lockfile must be
 * recoverable without losing unrelated parked sessions.
 *
 * Run: node --import ./node_modules/tsx/dist/loader.mjs apps/desktop/src/main/agent/acp/acpParkedStore.selfcheck.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ACP_PARKED_SESSIONS_FILENAME,
  loadParkedSessionsFromDisk,
  persistParkedSessionsToDisk
} from './acpParkedStore.ts';

let assertions = 0;
function check(condition, message) {
  assertions++;
  assert.ok(condition, message);
}
function eq(actual, expected, message) {
  assertions++;
  assert.deepEqual(actual, expected, message);
}

const NOW = 1_700_000_000_000;
const HOUR = 60 * 60 * 1000;

function makeEntry(key, overrides = {}) {
  return {
    key,
    baseKey: overrides.baseKey ?? `base:${key}`,
    acpSessionId: overrides.acpSessionId ?? `sess-${key}`,
    cwd: overrides.cwd ?? `/tmp/acp/${key}`,
    origin: overrides.origin ?? 'local',
    sentMessageDigests: overrides.sentMessageDigests ?? [`d-${key}-1`, `d-${key}-2`],
    currentSystemDigest: overrides.currentSystemDigest ?? 'sys-digest',
    currentToolsDigest: overrides.currentToolsDigest ?? 'tools-digest',
    parkedAt: overrides.parkedAt ?? NOW,
    ...(overrides.inProgress !== undefined ? { inProgress: overrides.inProgress } : {}),
    ...(overrides.holderPid !== undefined ? { holderPid: overrides.holderPid } : {}),
    ...(overrides.rebase !== undefined ? { rebase: overrides.rebase } : {}),
    ...(overrides.rebaseBeyond !== undefined ? { rebaseBeyond: overrides.rebaseBeyond } : {}),
    ...(overrides.rebaseRequestDigest !== undefined
      ? { rebaseRequestDigest: overrides.rebaseRequestDigest }
      : {}),
    ...(overrides.rebaseRequestCount !== undefined
      ? { rebaseRequestCount: overrides.rebaseRequestCount }
      : {}),
    ...(overrides.orchestratorMode !== undefined
      ? { orchestratorMode: overrides.orchestratorMode }
      : {}),
    ...(overrides.mediaMode !== undefined ? { mediaMode: overrides.mediaMode } : {})
  };
}

function upsertMap(entries) {
  return new Map(entries.map((entry) => [entry.key, entry]));
}

const tmpRoot = mkdtempSync(join(tmpdir(), 'fatiao-acp-parked-'));
try {
  eq(ACP_PARKED_SESSIONS_FILENAME, 'acp-parked-sessions.json', 'filename constant');

  // -------------------------------------------------------------------------
  // 1. Round-trip save + load (including inProgress and file mode/atomic tmp)
  // -------------------------------------------------------------------------
  const fileA = join(tmpRoot, 'roundtrip', ACP_PARKED_SESSIONS_FILENAME);
  const entryLocal = makeEntry('k-local', {
    origin: 'local',
    sentMessageDigests: ['a', 'b'],
    inProgress: true
  });
  const entrySharing = makeEntry('k-sharing', {
    origin: 'sharing',
    sentMessageDigests: [],
    currentSystemDigest: '',
    currentToolsDigest: '',
    parkedAt: NOW + 1000,
    inProgress: false
  });
  check(
    persistParkedSessionsToDisk(
      fileA,
      { upserts: upsertMap([entryLocal, entrySharing]) },
      { now: NOW + 2000 }
    ),
    'initial persist succeeds'
  );
  check(existsSync(fileA), 'main file exists after persist');
  check(!existsSync(`${fileA}.lock`), 'lock file removed after persist');
  const dirEntries = readdirSync(join(tmpRoot, 'roundtrip'));
  check(!dirEntries.some((name) => name.endsWith('.tmp')), 'no leftover .tmp files');
  if (process.platform !== 'win32') {
    const mode = statSync(fileA).mode & 0o777;
    eq(mode, 0o600, 'persisted JSON is mode 0600');
  }
  const loaded = loadParkedSessionsFromDisk(fileA, { now: NOW + 2000 });
  eq(loaded.size, 2, 'round-trip loads both entries');
  eq(loaded.get('k-local'), entryLocal, 'local entry with inProgress=true preserved');
  eq(loaded.get('k-sharing'), entrySharing, 'sharing entry with inProgress=false preserved');
  const rawJson = JSON.parse(readFileSync(fileA, 'utf8'));
  check(
    Array.isArray(rawJson.sessions) || Array.isArray(rawJson),
    'persisted file is valid JSON containing sessions'
  );

  // -------------------------------------------------------------------------
  // 2. TTL expiry pruning (load and persist-side validation)
  // -------------------------------------------------------------------------
  const fileTtl = join(tmpRoot, 'ttl.json');
  const oldEntry = makeEntry('old', { parkedAt: NOW - 2 * HOUR });
  const freshEntry = makeEntry('fresh', { parkedAt: NOW - 10 * 60 * 1000 });
  check(
    persistParkedSessionsToDisk(
      fileTtl,
      { upserts: upsertMap([oldEntry, freshEntry]) },
      { now: NOW, ttlMs: 6 * HOUR }
    ),
    'ttl fixture saved'
  );
  const prunedNow = loadParkedSessionsFromDisk(fileTtl, { now: NOW, ttlMs: 1 * HOUR });
  eq([...prunedNow.keys()], ['fresh'], 'TTL pruning keeps only fresh entry');
  eq(
    loadParkedSessionsFromDisk(fileTtl, { now: NOW, ttlMs: 0 }).size,
    0,
    'ttlMs=0 yields empty map'
  );
  eq(
    loadParkedSessionsFromDisk(fileTtl, { now: NOW, ttlMs: -5 }).size,
    0,
    'negative ttlMs yields empty map'
  );
  // Persist drops an expired upsert while keeping a still-valid existing entry.
  const fileTtl2 = join(tmpRoot, 'ttl2.json');
  persistParkedSessionsToDisk(
    fileTtl2,
    { upserts: upsertMap([makeEntry('keep', { parkedAt: NOW })]) },
    { now: NOW, ttlMs: HOUR }
  );
  persistParkedSessionsToDisk(
    fileTtl2,
    { upserts: upsertMap([makeEntry('expired', { parkedAt: NOW - 2 * HOUR })]) },
    { now: NOW, ttlMs: HOUR }
  );
  eq(
    [...loadParkedSessionsFromDisk(fileTtl2, { now: NOW, ttlMs: HOUR }).keys()],
    ['keep'],
    'persist ignores expired upsert and preserves valid existing'
  );

  // -------------------------------------------------------------------------
  // 3. maxEntries cap keeps newest entries (persist + load)
  // -------------------------------------------------------------------------
  const fileCap = join(tmpRoot, 'cap.json');
  const capEntries = [1, 2, 3, 4, 5].map((n) =>
    makeEntry(`cap-${n}`, { parkedAt: NOW + n * 1000 })
  );
  check(
    persistParkedSessionsToDisk(
      fileCap,
      { upserts: upsertMap(capEntries) },
      { now: NOW + 10_000, maxEntries: 3 }
    ),
    'cap fixture persisted'
  );
  const capped = loadParkedSessionsFromDisk(fileCap, { now: NOW + 10_000, maxEntries: 3 });
  eq([...capped.keys()], ['cap-3', 'cap-4', 'cap-5'], 'maxEntries keeps newest 3 entries');
  eq(
    loadParkedSessionsFromDisk(fileCap, { now: NOW + 10_000, maxEntries: 1 }).size,
    1,
    'load maxEntries override caps loaded map'
  );

  // -------------------------------------------------------------------------
  // 4. Concurrent merge preserving unrelated keys + newer/equal parkedAt wins
  // -------------------------------------------------------------------------
  const fileMerge = join(tmpRoot, 'merge.json');
  const writerA = makeEntry('writer-a', { parkedAt: NOW + 500 });
  const writerB = makeEntry('writer-b', { parkedAt: NOW + 600 });
  check(
    persistParkedSessionsToDisk(
      fileMerge,
      { upserts: upsertMap([writerA]) },
      { now: NOW + 1000 }
    ),
    'writer A save'
  );
  // Writer B only knows about its own update; must merge with A on disk.
  check(
    persistParkedSessionsToDisk(
      fileMerge,
      { upserts: upsertMap([writerB]) },
      { now: NOW + 1000 }
    ),
    'writer B save'
  );
  let merged = loadParkedSessionsFromDisk(fileMerge, { now: NOW + 1000 });
  check(merged.has('writer-a') && merged.has('writer-b'), 'concurrent merge preserves both keys');
  eq([...merged.keys()], ['writer-a', 'writer-b'], 'entries sorted by parkedAt ascending');

  // Older upsert must not replace newer existing; equal/greater replaces.
  const newerExisting = makeEntry('same-key', {
    parkedAt: NOW + 5000,
    sentMessageDigests: ['newer']
  });
  persistParkedSessionsToDisk(
    fileMerge,
    { upserts: upsertMap([newerExisting]) },
    { now: NOW + 6000 }
  );
  persistParkedSessionsToDisk(
    fileMerge,
    {
      upserts: upsertMap([
        makeEntry('same-key', { parkedAt: NOW + 4000, sentMessageDigests: ['older'] })
      ])
    },
    { now: NOW + 6000 }
  );
  merged = loadParkedSessionsFromDisk(fileMerge, { now: NOW + 6000 });
  eq(
    merged.get('same-key').sentMessageDigests,
    ['newer'],
    'older upsert does not overwrite newer entry'
  );
  persistParkedSessionsToDisk(
    fileMerge,
    {
      upserts: upsertMap([
        makeEntry('same-key', { parkedAt: NOW + 5000, sentMessageDigests: ['equal-new'] })
      ])
    },
    { now: NOW + 6000 }
  );
  merged = loadParkedSessionsFromDisk(fileMerge, { now: NOW + 6000 });
  eq(
    merged.get('same-key').sentMessageDigests,
    ['equal-new'],
    'equal parkedAt upsert replaces existing'
  );

  // -------------------------------------------------------------------------
  // 5. Delete tombstone removes previously saved key
  // -------------------------------------------------------------------------
  const fileDelete = join(tmpRoot, 'delete.json');
  persistParkedSessionsToDisk(
    fileDelete,
    { upserts: upsertMap([makeEntry('del-a'), makeEntry('del-b')]) },
    { now: NOW + 1000 }
  );
  check(
    persistParkedSessionsToDisk(
      fileDelete,
      { deletes: new Set(['del-a', 'not-there']) },
      { now: NOW + 1000 }
    ),
    'delete patch persists'
  );
  const afterDelete = loadParkedSessionsFromDisk(fileDelete, { now: NOW + 1000 });
  check(!afterDelete.has('del-a'), 'tombstoned key removed');
  check(afterDelete.has('del-b'), 'unrelated key survives delete');
  // Delete + upsert same key in one patch: delete applies first, upsert wins.
  persistParkedSessionsToDisk(
    fileDelete,
    {
      deletes: new Set(['del-b']),
      upserts: upsertMap([makeEntry('del-b', { sentMessageDigests: ['reborn'] })])
    },
    { now: NOW + 1000 }
  );
  const reborn = loadParkedSessionsFromDisk(fileDelete, { now: NOW + 1000 });
  eq(reborn.get('del-b').sentMessageDigests, ['reborn'], 'delete then upsert wins');

  // -------------------------------------------------------------------------
  // 6. Corrupt JSON / invalid entries resilience
  // -------------------------------------------------------------------------
  const fileCorrupt = join(tmpRoot, 'corrupt.json');
  writeFileSync(fileCorrupt, '{ definitely not valid json');
  eq(loadParkedSessionsFromDisk(fileCorrupt).size, 0, 'corrupt JSON loads empty without throwing');
  check(
    persistParkedSessionsToDisk(
      fileCorrupt,
      { upserts: upsertMap([makeEntry('recovered')]) },
      { now: NOW + 1000 }
    ),
    'persist overwrites corrupt JSON cleanly'
  );
  eq(
    [...loadParkedSessionsFromDisk(fileCorrupt, { now: NOW + 1000 }).keys()],
    ['recovered'],
    'recovered entry loads after corrupt overwrite'
  );
  eq(
    loadParkedSessionsFromDisk(join(tmpRoot, 'does-not-exist.json')).size,
    0,
    'ENOENT loads empty without throwing'
  );

  const fileInvalid = join(tmpRoot, 'invalid.json');
  const validEntry = makeEntry('valid', { parkedAt: NOW });
  const invalidArray = [
    validEntry,
    null,
    { ...makeEntry('bad-origin'), origin: 'remote' },
    { ...makeEntry('bad-key'), key: '' },
    { ...makeEntry('bad-digests'), sentMessageDigests: ['ok', 123] },
    { ...makeEntry('bad-nan'), parkedAt: Number.NaN },
    { ...makeEntry('bad-inprogress'), inProgress: 'yes' },
    { ...makeEntry('expired-entry'), parkedAt: NOW - 99 * HOUR }
  ];
  // Also verify loader accepts plain-array JSON shape.
  writeFileSync(fileInvalid, JSON.stringify(invalidArray));
  const validOnly = loadParkedSessionsFromDisk(fileInvalid, { now: NOW, ttlMs: 6 * HOUR });
  eq([...validOnly.keys()], ['valid'], 'invalid and expired entries are dropped cleanly');
  eq(
    [...loadParkedSessionsFromDisk(fileInvalid, { now: NOW, ttlMs: 0 }).keys()],
    [],
    'ttlMs<=0 yields empty even with valid file'
  );

  // -------------------------------------------------------------------------
  // 7. Stale dead-PID lockfile recovery + live-lock failure + old-age recovery
  // -------------------------------------------------------------------------
  const fileLock = join(tmpRoot, 'lock.json');
  const deadPidProc = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
    encoding: 'utf8'
  });
  const deadPid = Number(deadPidProc.stdout);
  check(Number.isInteger(deadPid) && deadPid > 0, 'captured a dead child pid');
  const deadLockPath = `${fileLock}.lock`;
  writeFileSync(deadLockPath, JSON.stringify({ pid: deadPid }), { mode: 0o600 });
  check(
    persistParkedSessionsToDisk(
      fileLock,
      { upserts: upsertMap([makeEntry('after-dead-lock')]) },
      { now: NOW + 1000 }
    ),
    'stale dead-PID lock is recovered'
  );
  check(!existsSync(deadLockPath), 'recovered lock is released');
  eq(
    [...loadParkedSessionsFromDisk(fileLock, { now: NOW + 1000 }).keys()],
    ['after-dead-lock'],
    'persist succeeded after dead-PID lock recovery'
  );

  // A live owner's fresh lock must cause failure (never steal a live lock),
  // and the live owner's lockfile must remain in place.
  const liveLockPath = `${fileLock}.lock`;
  writeFileSync(liveLockPath, JSON.stringify({ pid: process.pid }), { mode: 0o600 });
  const startedAt = Date.now();
  check(
    !persistParkedSessionsToDisk(
      fileLock,
      { upserts: upsertMap([makeEntry('blocked')]) },
      { now: NOW + 1000 }
    ),
    'live fresh lock blocks persist and returns false'
  );
  check(Date.now() - startedAt >= 150, 'live lock retries before failing');
  check(existsSync(liveLockPath), 'live owner lock is not removed by failed persist');
  unlinkSync(liveLockPath);

  // An old lock (even with an alive PID) is recovered by age.
  writeFileSync(liveLockPath, JSON.stringify({ pid: process.pid }), { mode: 0o600 });
  const old = new Date(Date.now() - 10_000);
  utimesSync(liveLockPath, old, old);
  check(
    persistParkedSessionsToDisk(
      fileLock,
      { upserts: upsertMap([makeEntry('after-old-lock')]) },
      { now: NOW + 1000 }
    ),
    'old stale lock is recovered'
  );
  check(!existsSync(liveLockPath), 'old recovered lock removed');
  const afterOldLock = loadParkedSessionsFromDisk(fileLock, { now: NOW + 1000 });
  check(afterOldLock.has('after-dead-lock') && afterOldLock.has('after-old-lock'), 'unrelated entries survive lock recovery');

  // Invalid path / unwritable target returns false, never throws.
  eq(persistParkedSessionsToDisk('', {}, { now: NOW }), false, 'empty path returns false');
  eq(
    persistParkedSessionsToDisk(join(tmpRoot, 'a\0b.json'), {}, { now: NOW }),
    false,
    'NUL path returns false'
  );

    // -------------------------------------------------------------------------
  // 8. Optional rebase/holder/mode field round-trip + strict validation
  // -------------------------------------------------------------------------
  {
    const fileOpt = join(tmpRoot, 'optional.json');
    const fullEntry = makeEntry('k-full', {
      sentMessageDigests: ['d1', 'd2'],
      holderPid: 4321,
      rebase: true,
      rebaseBeyond: true,
      rebaseRequestDigest: 'a'.repeat(64),
      rebaseRequestCount: 3,
      orchestratorMode: true,
      mediaMode: false
    });
    const legacyEntry = makeEntry('k-legacy', { sentMessageDigests: ['d1'] });
    check(
      persistParkedSessionsToDisk(
        fileOpt,
        { upserts: upsertMap([fullEntry, legacyEntry]) },
        { now: NOW + 1000 }
      ),
      'optional-field entries persist'
    );
    const loadedOpt = loadParkedSessionsFromDisk(fileOpt, { now: NOW + 1000 });
    eq(loadedOpt.get('k-full'), fullEntry, 'all optional fields round-trip intact');
    eq(loadedOpt.get('k-legacy'), legacyEntry, 'legacy entry round-trips unchanged');
    check(
      !('holderPid' in loadedOpt.get('k-legacy')) &&
        !('rebase' in loadedOpt.get('k-legacy')) &&
        !('orchestratorMode' in loadedOpt.get('k-legacy')),
      'normalize does not inject undefined optional keys for legacy entries'
    );

    const invalidOptional = [
      { ...makeEntry('bad-pid-zero'), holderPid: 0 },
      { ...makeEntry('bad-pid-neg'), holderPid: -1 },
      { ...makeEntry('bad-pid-frac'), holderPid: 1.5 },
      { ...makeEntry('bad-pid-str'), holderPid: '123' },
      { ...makeEntry('bad-pid-unsafe'), holderPid: Number.MAX_SAFE_INTEGER + 1 },
      { ...makeEntry('bad-rebase'), rebase: 'yes' },
      { ...makeEntry('bad-rebase-beyond'), rebaseBeyond: 1 },
      { ...makeEntry('bad-digest-empty'), rebaseRequestDigest: '' },
      { ...makeEntry('bad-digest-num'), rebaseRequestDigest: 42 },
      {
        ...makeEntry('bad-count-low', { sentMessageDigests: ['a', 'b'] }),
        rebaseRequestCount: 1
      },
      { ...makeEntry('bad-count-frac'), rebaseRequestCount: 2.5 },
      { ...makeEntry('bad-count-str'), rebaseRequestCount: '2' },
      { ...makeEntry('bad-orch'), orchestratorMode: 'plan' },
      { ...makeEntry('bad-media'), mediaMode: null }
    ];
    const fileOptInvalid = join(tmpRoot, 'optional-invalid.json');
    writeFileSync(
      fileOptInvalid,
      JSON.stringify([
        makeEntry('ok-legacy'),
        makeEntry('ok-full', {
          sentMessageDigests: ['x'],
          holderPid: 1,
          rebase: false,
          rebaseBeyond: false,
          rebaseRequestDigest: 'digest',
          rebaseRequestCount: 1,
          orchestratorMode: false,
          mediaMode: true
        }),
        ...invalidOptional
      ])
    );
    const validOpt = loadParkedSessionsFromDisk(fileOptInvalid, { now: NOW + 1000 });
    eq(
      [...validOpt.keys()],
      ['ok-legacy', 'ok-full'],
      'invalid optional fields are rejected while valid/legacy entries keep loading'
    );
  }

console.log(`acpParkedStore.selfcheck: ${assertions} assertions passed`);
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
