#!/usr/bin/env node
/**
 * acpSparePool.selfcheck — warm spare ACP pool and idle donor selector gate.
 *
 * Run: node --import tsx apps/desktop/src/main/agent/acp/acpSparePool.selfcheck.mjs
 *
 * Why this gate exists: spare `agy acp` processes are child processes with
 * scratch directories. A race that leaks a late-resolving spare, hands the
 * same spare to two callers, or reuses a stale launch key is a real process
 * leak / cross-session contamination bug. This selfcheck pins every pool
 * invariant and the idle donor selection policy.
 */
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  ACP_SPARE_ENV_KEYS,
  DEFAULT_ACP_MAX_SPARES,
  DEFAULT_ACP_REUSE_IDLE_MS,
  HARD_CAP_ACP_MAX_SPARES,
  computeAcpLaunchKey,
  createAcpSparePool,
  isAcpSpareEnabled,
  selectIdleDonorCandidate
} from './acpSparePool.ts';

let assertions = 0;
function ok(cond, msg) {
  assertions += 1;
  assert.ok(cond, msg);
}
function eq(actual, expected, msg) {
  assertions += 1;
  assert.strictEqual(actual, expected, msg);
}
function deepEq(actual, expected, msg) {
  assertions += 1;
  assert.deepEqual(actual, expected, msg);
}
function neq(actual, expected, msg) {
  assertions += 1;
  assert.notStrictEqual(actual, expected, msg);
}

const unhandled = [];
process.on('unhandledRejection', (reason) => {
  unhandled.push(reason);
});

function makeClient() {
  let closed = false;
  let closeCalls = 0;
  return {
    get isClosed() {
      return closed;
    },
    get closeCalls() {
      return closeCalls;
    },
    markClosed() {
      closed = true;
    },
    async close() {
      closeCalls += 1;
      closed = true;
    }
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// ---------------------------------------------------------------------------
// 1. Env gate
// ---------------------------------------------------------------------------
deepEq([...ACP_SPARE_ENV_KEYS], ['FATIAO_ACP_SPARE', 'AGY_BRIDGE_SPARE']);
eq(isAcpSpareEnabled({}), true, 'unset env enables spares');
eq(isAcpSpareEnabled({ FATIAO_ACP_SPARE: '1' }), true, '1 enables spares');
eq(isAcpSpareEnabled({ FATIAO_ACP_SPARE: 'true' }), true, 'true enables spares');
eq(isAcpSpareEnabled({ AGY_BRIDGE_SPARE: 'yes' }), true, 'non-falsy value enables spares');
for (const value of ['0', 'false', 'off', 'no', 'disabled', ' OFF ', ' False ']) {
  eq(isAcpSpareEnabled({ FATIAO_ACP_SPARE: value }), false, `FATIAO_ACP_SPARE=${value} disables`);
}
eq(isAcpSpareEnabled({ AGY_BRIDGE_SPARE: '0' }), false, 'AGY_BRIDGE_SPARE=0 disables');
eq(
  isAcpSpareEnabled({ FATIAO_ACP_SPARE: '1', AGY_BRIDGE_SPARE: 'no' }),
  false,
  'any falsy key disables'
);

// ---------------------------------------------------------------------------
// 2. Launch key computation
// ---------------------------------------------------------------------------
const baseInput = {
  binaryPath: '/opt/agy/bin/agy',
  binaryMtimeMs: 123456,
  geminiDir: '/tmp/gemini-dir',
  includeDefaultCustomizations: true,
  envFingerprint: 'env-a'
};
const baseKey = computeAcpLaunchKey(baseInput);
ok(/^[0-9a-f]{64}$/.test(baseKey), 'launch key is a 64-char sha256 hex digest');
eq(computeAcpLaunchKey({ ...baseInput }), baseKey, 'launch key is deterministic');
neq(
  computeAcpLaunchKey({ ...baseInput, binaryPath: '/opt/agy/bin/agy2' }),
  baseKey,
  'binary path changes launch key'
);
neq(
  computeAcpLaunchKey({ ...baseInput, binaryMtimeMs: 123457 }),
  baseKey,
  'binary mtime changes launch key'
);
neq(
  computeAcpLaunchKey({ ...baseInput, geminiDir: '/tmp/gemini-dir-2' }),
  baseKey,
  'gemini dir changes launch key'
);
neq(
  computeAcpLaunchKey({ ...baseInput, includeDefaultCustomizations: false }),
  baseKey,
  'includeDefaultCustomizations changes launch key'
);
neq(
  computeAcpLaunchKey({ ...baseInput, envFingerprint: 'env-b' }),
  baseKey,
  'env fingerprint changes launch key'
);
eq(
  computeAcpLaunchKey({ binaryPath: '/bin/agy' }),
  computeAcpLaunchKey({ binaryPath: '/bin/agy', binaryMtimeMs: 0, geminiDir: '', includeDefaultCustomizations: false, envFingerprint: '' }),
  'defaults are stable'
);

// ---------------------------------------------------------------------------
// 3. Warm spare pool
// ---------------------------------------------------------------------------
{
  // maxSpares: 0 disables warming completely
  let calls = 0;
  const pool = createAcpSparePool({ maxSpares: 0 });
  await pool.warm('k', async () => {
    calls += 1;
    return { client: makeClient(), initResult: null, cwd: '/tmp/zero' };
  });
  eq(calls, 0, 'maxSpares 0 never invokes factory');
  eq(pool.size(), 0);
  eq(pool.has('k'), false);
  eq(await pool.take('k'), null);
  eq(pool.stats().maxSpares, 0);
  await pool.disposeAll();
}

{
  // maxSpares clamping
  const pDefault = createAcpSparePool();
  eq(pDefault.stats().maxSpares, DEFAULT_ACP_MAX_SPARES);
  const pCap = createAcpSparePool({ maxSpares: 99 });
  eq(pCap.stats().maxSpares, HARD_CAP_ACP_MAX_SPARES);
  const pZero = createAcpSparePool({ maxSpares: -3 });
  eq(pZero.stats().maxSpares, 0);
  const pFloor = createAcpSparePool({ maxSpares: 1.9 });
  eq(pFloor.stats().maxSpares, 1);
  await pDefault.disposeAll();
  await pCap.disposeAll();
  await pZero.disposeAll();
  await pFloor.disposeAll();
}

{
  // Warm -> take returns ready handle once; second take returns null
  const pool = createAcpSparePool({ maxSpares: 1 });
  const client = makeClient();
  await pool.warm('k', async () => ({ client, initResult: { n: 1 }, cwd: '/tmp/one' }));
  eq(pool.size(), 1);
  eq(pool.has('k'), true);
  eq(pool.stats().count, 1);
  eq(pool.stats().readyCount, 1);
  const handle = await pool.take('k');
  ok(handle !== null, 'take returns a handle');
  eq(handle.client, client);
  deepEq(handle.initResult, { n: 1 });
  eq(handle.cwd, '/tmp/one');
  eq(handle.launchKey, 'k');
  eq(typeof handle.createdAt, 'number');
  eq(await pool.take('k'), null, 'second take returns null');
  eq(pool.size(), 0);
  await pool.disposeAll();
}

{
  // Concurrent take while warming: exactly one caller gets the handle
  const pool = createAcpSparePool({ maxSpares: 1 });
  const d = deferred();
  const warmP = pool.warm('k', () => d.promise);
  eq(pool.has('k'), true, 'slot registered synchronously before factory resolves');
  const p1 = pool.take('k');
  const p2 = pool.take('k');
  const client = makeClient();
  d.resolve({ client, initResult: 'init', cwd: '/tmp/race' });
  const [r1, r2] = await Promise.all([p1, p2]);
  eq([r1, r2].filter(Boolean).length, 1, 'exactly one concurrent take wins');
  eq((r1 ?? r2).client, client);
  await warmP;
  await pool.disposeAll();
}

{
  // Concurrent warm deduplicates to a single factory invocation
  const pool = createAcpSparePool({ maxSpares: 1 });
  const d = deferred();
  let calls = 0;
  const w1 = pool.warm('k', () => {
    calls += 1;
    return d.promise;
  });
  const w2 = pool.warm('k', () => {
    calls += 1;
    return d.promise;
  });
  eq(calls, 1, 'concurrent warm dedupes immediately');
  eq(pool.size(), 1);
  const client = makeClient();
  d.resolve({ client, initResult: 'init', cwd: '/tmp/dedupe' });
  await Promise.all([w1, w2]);
  eq(calls, 1);
  eq(pool.size(), 1);
  await pool.disposeAll();
}

{
  // canWarm false prevents spawning a spare
  const pool = createAcpSparePool({ maxSpares: 1 });
  let calls = 0;
  await pool.warm(
    'k',
    async () => {
      calls += 1;
      return { client: makeClient(), initResult: null, cwd: '/tmp/no' };
    },
    { canWarm: () => false }
  );
  eq(calls, 0, 'canWarm false prevents factory invocation');
  eq(pool.size(), 0);
  eq(pool.has('k'), false);
  await pool.disposeAll();
}

{
  // Exceeding maxSpares evicts and closes the oldest spare + cleans dir
  const cleanupDirs = [];
  const pool = createAcpSparePool({
    maxSpares: 1,
    onCleanupDir: (cwd) => {
      cleanupDirs.push(cwd);
    }
  });
  const c1 = makeClient();
  const c2 = makeClient();
  await pool.warm('k1', async () => ({ client: c1, initResult: 1, cwd: '/tmp/cap1' }));
  await pool.warm('k2', async () => ({ client: c2, initResult: 2, cwd: '/tmp/cap2' }));
  eq(c1.isClosed, true, 'evicted oldest client closed');
  eq(c2.isClosed, false, 'new spare stays open');
  eq(pool.has('k1'), false);
  eq(pool.has('k2'), true);
  eq(pool.size(), 1);
  ok(cleanupDirs.includes('/tmp/cap1'), 'evicted dir cleaned');
  await pool.disposeAll();
  eq(c2.isClosed, true, 'disposeAll closes remaining spare');
  ok(cleanupDirs.includes('/tmp/cap2'), 'disposeAll cleans remaining dir');
}

{
  // evictOldest picks the smallest createdAt
  const cleanupDirs = [];
  let now = 100;
  const pool = createAcpSparePool({
    maxSpares: 2,
    now: () => now,
    onCleanupDir: (cwd) => {
      cleanupDirs.push(cwd);
    }
  });
  const c1 = makeClient();
  const c2 = makeClient();
  await pool.warm('a', async () => ({ client: c1, initResult: 1, cwd: '/tmp/a' }));
  now = 200;
  await pool.warm('b', async () => ({ client: c2, initResult: 2, cwd: '/tmp/b' }));
  eq(await pool.evictOldest(), true);
  eq(c1.isClosed, true, 'oldest spare closed');
  eq(c2.isClosed, false, 'newer spare kept');
  eq(pool.has('a'), false);
  eq(pool.has('b'), true);
  ok(cleanupDirs.includes('/tmp/a'));
  await pool.disposeAll();
  eq(c2.isClosed, true);
  ok(cleanupDirs.includes('/tmp/b'));
}

{
  // canWarm is re-checked after capacity eviction before spawning
  const cleanupDirs = [];
  const pool = createAcpSparePool({
    maxSpares: 1,
    onCleanupDir: (cwd) => {
      cleanupDirs.push(cwd);
    }
  });
  const c1 = makeClient();
  await pool.warm('old', async () => ({ client: c1, initResult: 'old', cwd: '/tmp/old' }));
  let calls = 0;
  let canWarmCalls = 0;
  await pool.warm(
    'new',
    async () => {
      calls += 1;
      return { client: makeClient(), initResult: 'new', cwd: '/tmp/new' };
    },
    {
      canWarm: () => {
        canWarmCalls += 1;
        return canWarmCalls === 1;
      }
    }
  );
  eq(calls, 0, 'canWarm re-check prevents spawn after eviction');
  eq(pool.has('new'), false);
  eq(pool.has('old'), false, 'old slot evicted before re-check');
  eq(c1.isClosed, true);
  ok(cleanupDirs.includes('/tmp/old'));
  await pool.disposeAll();
}

{
  // Failed factory cleans up slot cleanly without unhandled rejection, retry works
  const pool = createAcpSparePool({ maxSpares: 1 });
  let calls = 0;
  await pool.warm('k', async () => {
    calls += 1;
    throw new Error('factory boom');
  });
  eq(calls, 1);
  eq(pool.size(), 0, 'failed factory removes slot');
  eq(pool.has('k'), false);
  eq(pool.stats().readyCount, 0);
  void pool.warm('k-bg', async () => {
    throw new Error('background boom');
  });
  await sleep(10);
  eq(pool.size(), 0);
  const client = makeClient();
  await pool.warm('k', async () => {
    calls += 1;
    return { client, initResult: 'ok', cwd: '/tmp/retry' };
  });
  eq(calls, 2, 'later warm retries after failure');
  const handle = await pool.take('k');
  ok(handle !== null && handle.client === client, 'retry spare is usable');
  await pool.disposeAll();
}

{
  // take discards a spare whose client.isClosed became true and cleans dir
  const cleanupDirs = [];
  const pool = createAcpSparePool({
    maxSpares: 1,
    onCleanupDir: (cwd) => {
      cleanupDirs.push(cwd);
    }
  });
  const client = makeClient();
  await pool.warm('k', async () => ({ client, initResult: 'x', cwd: '/tmp/closed' }));
  client.markClosed();
  eq(await pool.take('k'), null, 'closed spare is discarded');
  eq(client.closeCalls, 1, 'closed spare is closed');
  ok(cleanupDirs.includes('/tmp/closed'), 'closed spare dir cleaned');
  await pool.disposeAll();
}

{
  // evictIdle evicts expired & closed spares while keeping fresh ones
  const cleanupDirs = [];
  let now = 1000;
  const pool = createAcpSparePool({
    maxSpares: 2,
    now: () => now,
    onCleanupDir: (cwd) => {
      cleanupDirs.push(cwd);
    }
  });
  const c1 = makeClient();
  const c2 = makeClient();
  await pool.warm('k1', async () => ({ client: c1, initResult: 1, cwd: '/tmp/idle1' }));
  now = 2000;
  await pool.warm('k2', async () => ({ client: c2, initResult: 2, cwd: '/tmp/idle2' }));
  now = 3000;
  eq(await pool.evictIdle(1500), 1, 'evicts expired spare only');
  eq(c1.isClosed, true);
  eq(pool.has('k1'), false);
  eq(pool.has('k2'), true, 'fresh spare kept');
  ok(cleanupDirs.includes('/tmp/idle1'));
  c2.markClosed();
  now = 3001;
  eq(await pool.evictIdle(999999), 1, 'evicts closed spare even when fresh');
  eq(pool.has('k2'), false);
  eq(c2.closeCalls, 1);
  ok(cleanupDirs.includes('/tmp/idle2'));
  await pool.disposeAll();
}

{
  // disposeAll while a spare is STILL initializing closes late client + cleans dir
  const cleanupDirs = [];
  const pool = createAcpSparePool({
    maxSpares: 1,
    onCleanupDir: (cwd) => {
      cleanupDirs.push(cwd);
    }
  });
  const d = deferred();
  const warmP = pool.warm('k', () => d.promise);
  eq(pool.size(), 1);
  eq(pool.has('k'), true);
  await Promise.race([
    pool.disposeAll(),
    sleep(100).then(() => {
      throw new Error('disposeAll hung on in-flight spare');
    })
  ]);
  eq(pool.size(), 0);
  const client = makeClient();
  d.resolve({ client, initResult: 'late', cwd: '/tmp/late-dispose' });
  await warmP;
  await sleep(0);
  eq(client.isClosed, true, 'late-resolving client closed after disposeAll');
  eq(client.closeCalls, 1);
  ok(cleanupDirs.includes('/tmp/late-dispose'), 'late-resolving dir cleaned after disposeAll');
  eq(await pool.take('k'), null);
  let calls = 0;
  await pool.warm('after', async () => {
    calls += 1;
    return { client: makeClient(), initResult: 'x', cwd: '/tmp/after' };
  });
  eq(calls, 0, 'disposed pool refuses new warm');
  eq(pool.size(), 0);
}

{
  // evictOldest while a spare is STILL initializing closes late client + cleans dir
  const cleanupDirs = [];
  const pool = createAcpSparePool({
    maxSpares: 1,
    onCleanupDir: (cwd) => {
      cleanupDirs.push(cwd);
    }
  });
  const d = deferred();
  const warmP = pool.warm('k', () => d.promise);
  eq(pool.size(), 1);
  const evicted = await Promise.race([
    pool.evictOldest(),
    sleep(100).then(() => {
      throw new Error('evictOldest hung on in-flight spare');
    })
  ]);
  eq(evicted, true);
  eq(pool.size(), 0);
  const client = makeClient();
  d.resolve({ client, initResult: 'late', cwd: '/tmp/late-evict' });
  await warmP;
  await sleep(0);
  eq(client.isClosed, true, 'late-resolving client closed after evictOldest');
  eq(client.closeCalls, 1);
  ok(cleanupDirs.includes('/tmp/late-evict'), 'late-resolving dir cleaned after evictOldest');
  eq(await pool.evictOldest(), false, 'evictOldest on empty pool returns false');
  eq(await pool.take('k'), null);
}

// ---------------------------------------------------------------------------
// 4. Idle donor candidate selector
// ---------------------------------------------------------------------------
{
  const entries = new Map([
    ['a', { launchKey: 'L1', eligible: true, lastUsedAt: 100 }],
    ['b', { launchKey: 'L1', eligible: true, lastUsedAt: 50 }],
    ['c', { launchKey: 'L2', eligible: true, lastUsedAt: 10 }],
    ['d', { launchKey: 'L1', eligible: false, lastUsedAt: 1 }]
  ]);
  const baseOpts = {
    targetLaunchKey: 'L1',
    getLaunchKey: (entry) => entry.launchKey,
    isEligible: (entry) => entry.eligible,
    getLastUsedAt: (entry) => entry.lastUsedAt,
    nowMs: 1000,
    minIdleMs: 100,
    requireIdleThreshold: true
  };
  const picked = selectIdleDonorCandidate(entries, baseOpts);
  ok(picked !== null, 'picks eligible donor');
  eq(picked.key, 'b', 'picks oldest eligible matching launch key');
  eq(picked.entry, entries.get('b'));
  eq(
    selectIdleDonorCandidate(entries, { ...baseOpts, nowMs: 120 }),
    null,
    'enforces minIdleMs when requireIdleThreshold is true'
  );
  const noThreshold = selectIdleDonorCandidate(entries, {
    ...baseOpts,
    nowMs: 120,
    requireIdleThreshold: false
  });
  ok(noThreshold !== null, 'ignores idle threshold when false');
  eq(noThreshold.key, 'b');

  const defaultThresholdEntries = new Map([
    ['x', { launchKey: 'L1', eligible: true, lastUsedAt: 0 }]
  ]);
  eq(
    selectIdleDonorCandidate(defaultThresholdEntries, {
      targetLaunchKey: 'L1',
      getLaunchKey: (entry) => entry.launchKey,
      isEligible: (entry) => entry.eligible,
      getLastUsedAt: (entry) => entry.lastUsedAt,
      nowMs: DEFAULT_ACP_REUSE_IDLE_MS - 1,
      requireIdleThreshold: true
    }),
    null,
    'default minIdleMs boundary below'
  );
  const atDefault = selectIdleDonorCandidate(defaultThresholdEntries, {
    targetLaunchKey: 'L1',
    getLaunchKey: (entry) => entry.launchKey,
    isEligible: (entry) => entry.eligible,
    getLastUsedAt: (entry) => entry.lastUsedAt,
    nowMs: DEFAULT_ACP_REUSE_IDLE_MS,
    requireIdleThreshold: true
  });
  ok(atDefault !== null && atDefault.key === 'x', 'default minIdleMs boundary at');

  const tieEntries = new Map([
    ['first', { launchKey: 'L1', eligible: true, lastUsedAt: 10 }],
    ['second', { launchKey: 'L1', eligible: true, lastUsedAt: 10 }]
  ]);
  const tie = selectIdleDonorCandidate(tieEntries, {
    targetLaunchKey: 'L1',
    getLaunchKey: (entry) => entry.launchKey,
    isEligible: (entry) => entry.eligible,
    getLastUsedAt: (entry) => entry.lastUsedAt,
    nowMs: 100000,
    requireIdleThreshold: false
  });
  ok(tie !== null && tie.key === 'first', 'deterministic tie picks first entry');
  eq(selectIdleDonorCandidate([], baseOpts), null, 'empty entries returns null');
}

await sleep(20);
eq(unhandled.length, 0, 'no unhandled rejections');
console.log(`acpSparePool.selfcheck: ${assertions} assertions passed`);
