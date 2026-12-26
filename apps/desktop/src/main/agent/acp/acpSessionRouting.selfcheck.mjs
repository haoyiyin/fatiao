#!/usr/bin/env node
/**
 * acpSessionRouting.selfcheck — pure ACP family slot routing and parked resume
 * selection gate.
 *
 * Run: node --import tsx apps/desktop/src/main/agent/acp/acpSessionRouting.selfcheck.mjs
 *
 * Verifies key and digest helpers, every slot-routing rule (ephemeral, new
 * primary, warm continuation, same-branch serialization, idle reuse, concurrent
 * fork, suspended branch fork vs abandoned supersede) and parked-resume
 * selection, without spawning any process or touching disk.
 */
import assert from 'node:assert/strict';
import {
  ACP_FORK_KEY_MARKER,
  baseKeyOfAcpSlot,
  isSiblingAcpSlot,
  isInAcpSlotFamily,
  makeSiblingAcpSlotKey,
  isDigestPrefix,
  commonDigestPrefixLength,
  slotConfigMatches,
  resolveAcpFamilySlot,
  selectParkedResumeCandidate,
} from './acpSessionRouting.ts';

let checks = 0;
function check(condition, message) {
  checks++;
  assert.ok(condition, message);
}
function eq(actual, expected, message) {
  checks++;
  assert.deepEqual(actual, expected, message);
}

const BASE = 'sharing:cache:abc123';
const BASE_KEY = BASE;

const SYSTEM = 'sys-digest';
const TOOLS = 'tools-digest';
const MODEL = 'model-a';

function incoming(overrides = {}) {
  return {
    baseKey: BASE_KEY,
    origin: 'sharing',
    ephemeral: false,
    digests: ['d0', 'd1'],
    systemDigest: SYSTEM,
    toolsDigest: TOOLS,
    model: MODEL,
    ...overrides,
  };
}

function slot(overrides = {}) {
  return {
    key: BASE_KEY,
    baseKey: BASE_KEY,
    origin: 'sharing',
    busy: false,
    hasSuspendedTurn: false,
    effectiveDigests: [],
    hasConfig: false,
    lastUsed: 1000,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. Key helpers
// ---------------------------------------------------------------------------
check(ACP_FORK_KEY_MARKER === '#fork:', 'fork marker constant');
eq(baseKeyOfAcpSlot(BASE), BASE, 'baseKeyOfAcpSlot passes through base');
eq(baseKeyOfAcpSlot(`${BASE}#fork:deadbeef`), BASE, 'baseKeyOfAcpSlot strips fork');
eq(baseKeyOfAcpSlot(`${BASE}#fork:x#fork:y`), BASE, 'baseKeyOfAcpSlot strips at first marker');
eq(baseKeyOfAcpSlot('#fork:orphan'), '#fork:orphan', 'leading marker is not stripped');

check(isSiblingAcpSlot(`${BASE}#fork:a`, BASE), 'sibling detected');
check(!isSiblingAcpSlot(BASE, BASE), 'primary is not sibling');
check(!isSiblingAcpSlot(`${BASE}x`, BASE), 'prefix without marker is not sibling');
check(!isSiblingAcpSlot(`${BASE}#forkx:a`, BASE), 'partial marker is not sibling');

check(isInAcpSlotFamily(BASE, BASE), 'primary is in family');
check(isInAcpSlotFamily(`${BASE}#fork:a`, BASE), 'sibling is in family');
check(!isInAcpSlotFamily('sharing:cache:other', BASE), 'other key not in family');

const randomFork = makeSiblingAcpSlotKey(BASE);
check(randomFork.startsWith(`${BASE}#fork:`), 'random sibling keeps base prefix');
check(randomFork.length > `${BASE}#fork:`.length, 'random sibling has suffix');
check(
  isSiblingAcpSlot(randomFork, BASE) && baseKeyOfAcpSlot(randomFork) === BASE,
  'random sibling roundtrips',
);
eq(makeSiblingAcpSlotKey(BASE, 'custom-1'), `${BASE}#fork:custom-1`, 'custom suffix');
eq(makeSiblingAcpSlotKey(BASE, '  spaced  '), `${BASE}#fork:spaced`, 'suffix is trimmed');
check(
  isSiblingAcpSlot(makeSiblingAcpSlotKey(BASE, '   '), BASE),
  'blank suffix falls back to random',
);
eq(
  makeSiblingAcpSlotKey(`${BASE}#fork:already`, 'next'),
  `${BASE}#fork:next`,
  'forking a forked key normalizes to root (idempotent family)',
);
check(
  isSiblingAcpSlot(makeSiblingAcpSlotKey(`${BASE}#fork:already`), BASE),
  'fork of fork remains sibling of original base',
);

// ---------------------------------------------------------------------------
// 2. Digest helpers
// ---------------------------------------------------------------------------
check(isDigestPrefix([], ['d0']), 'empty prefix always matches');
check(isDigestPrefix(['d0', 'd1'], ['d0', 'd1', 'd2']), 'prefix match');
check(isDigestPrefix(['d0', 'd1'], ['d0', 'd1']), 'equal digests are prefix');
check(!isDigestPrefix(['d0', 'd1'], ['d0']), 'prefix longer than full fails');
check(!isDigestPrefix(['d0', 'x'], ['d0', 'd1']), 'divergent digest fails');
check(!isDigestPrefix(['x'], ['d0']), 'first digest mismatch fails');

eq(commonDigestPrefixLength(['d0', 'd1', 'd2'], ['d0', 'd1', 'd9']), 2, 'common prefix length');
eq(commonDigestPrefixLength([], ['d0']), 0, 'empty common prefix');
eq(commonDigestPrefixLength(['d0'], ['d0', 'd1']), 1, 'shorter side bounds common prefix');
eq(commonDigestPrefixLength(['a', 'b'], ['a', 'b']), 2, 'identical common prefix');

// ---------------------------------------------------------------------------
// slotConfigMatches
// ---------------------------------------------------------------------------
check(slotConfigMatches(slot({ hasConfig: false }), incoming()), 'unconfigured slot matches');
check(
  slotConfigMatches(
    slot({
      hasConfig: true,
      systemDigest: SYSTEM,
      toolsDigest: TOOLS,
      model: MODEL,
    }),
    incoming(),
  ),
  'matching config',
);
check(
  !slotConfigMatches(
    slot({
      hasConfig: true,
      systemDigest: 'other-sys',
      toolsDigest: TOOLS,
      model: MODEL,
    }),
    incoming(),
  ),
  'system digest mismatch',
);
check(
  !slotConfigMatches(
    slot({
      hasConfig: true,
      systemDigest: SYSTEM,
      toolsDigest: 'other-tools',
      model: MODEL,
    }),
    incoming(),
  ),
  'tools digest mismatch',
);
check(
  !slotConfigMatches(
    slot({
      hasConfig: true,
      systemDigest: SYSTEM,
      toolsDigest: TOOLS,
      model: 'model-b',
    }),
    incoming(),
  ),
  'model mismatch',
);
check(
  slotConfigMatches(
    slot({
      hasConfig: true,
      systemDigest: SYSTEM,
      toolsDigest: TOOLS,
      model: MODEL,
    }),
    incoming({ effort: undefined }),
  ),
  'undefined effort matches absent effort',
);
check(
  !slotConfigMatches(
    slot({
      hasConfig: true,
      systemDigest: SYSTEM,
      toolsDigest: TOOLS,
      model: MODEL,
      effort: 'high',
    }),
    incoming({ effort: 'low' }),
  ),
  'effort mismatch',
);

// ---------------------------------------------------------------------------
// 3. resolveAcpFamilySlot
// ---------------------------------------------------------------------------
// Ephemeral always wins even when a warm busy slot exists.
eq(
  resolveAcpFamilySlot(
    [
      slot({
        busy: true,
        hasConfig: true,
        systemDigest: SYSTEM,
        toolsDigest: TOOLS,
        model: MODEL,
        effectiveDigests: ['d0', 'd1'],
      }),
    ],
    incoming({ ephemeral: true }),
  ),
  { action: 'use_slot', key: BASE_KEY, reason: 'ephemeral' },
  'ephemeral bypasses family',
);

// Empty family.
eq(
  resolveAcpFamilySlot([], incoming()),
  { action: 'use_slot', key: BASE_KEY, reason: 'new_primary' },
  'empty family creates primary',
);

// Same-branch concurrent continuation on busy primary never forks.
eq(
  resolveAcpFamilySlot(
    [
      slot({
        busy: true,
        hasConfig: true,
        systemDigest: SYSTEM,
        toolsDigest: TOOLS,
        model: MODEL,
        effectiveDigests: ['d0', 'd1'],
      }),
    ],
    incoming({ digests: ['d0', 'd1', 'd2'] }),
  ),
  { action: 'use_slot', key: BASE_KEY, reason: 'serialize_continuation' },
  'busy primary warm continuation serializes',
);

// Creating slot with no effective digests still serializes matching config.
eq(
  resolveAcpFamilySlot(
    [
      slot({
        busy: true,
        creating: true,
        hasConfig: true,
        systemDigest: SYSTEM,
        toolsDigest: TOOLS,
        model: MODEL,
        effectiveDigests: [],
      }),
    ],
    incoming({ digests: ['d0', 'd1'] }),
  ),
  { action: 'use_slot', key: BASE_KEY, reason: 'serialize_continuation' },
  'creating slot with matching config serializes',
);

// Concurrent divergent request while primary is busy forks.
eq(
  resolveAcpFamilySlot(
    [
      slot({
        busy: true,
        hasConfig: true,
        systemDigest: SYSTEM,
        toolsDigest: TOOLS,
        model: MODEL,
        effectiveDigests: ['d0', 'd1', 'd2'],
      }),
    ],
    incoming({ digests: ['d0', 'd1', 'd9'] }),
  ),
  { action: 'fork_slot', baseKey: BASE_KEY, reason: 'concurrent_busy_fork' },
  'busy primary divergent trailing message forks',
);

eq(
  resolveAcpFamilySlot(
    [
      slot({
        busy: true,
        hasConfig: true,
        systemDigest: SYSTEM,
        toolsDigest: TOOLS,
        model: MODEL,
        effectiveDigests: ['d0', 'd1'],
      }),
    ],
    incoming({ digests: ['d0', 'd1'], model: 'model-b' }),
  ),
  { action: 'fork_slot', baseKey: BASE_KEY, reason: 'concurrent_busy_fork' },
  'busy primary model mismatch forks',
);

eq(
  resolveAcpFamilySlot(
    [
      slot({
        busy: true,
        hasConfig: true,
        systemDigest: SYSTEM,
        toolsDigest: 'other-tools',
        model: MODEL,
        effectiveDigests: ['d0', 'd1'],
      }),
    ],
    incoming({ digests: ['d0', 'd1'], toolsDigest: TOOLS }),
  ),
  { action: 'fork_slot', baseKey: BASE_KEY, reason: 'concurrent_busy_fork' },
  'busy primary toolsDigest mismatch forks',
);

eq(
  resolveAcpFamilySlot(
    [
      slot({
        busy: true,
        hasConfig: true,
        systemDigest: SYSTEM,
        toolsDigest: TOOLS,
        model: MODEL,
        effort: 'high',
        effectiveDigests: ['d0', 'd1'],
      }),
    ],
    incoming({ digests: ['d0', 'd1'], effort: 'low' }),
  ),
  { action: 'fork_slot', baseKey: BASE_KEY, reason: 'concurrent_busy_fork' },
  'busy primary effort mismatch forks',
);

// Two live branches idle: warm continuations route to their own branch.
const branchA = slot({
  key: BASE_KEY,
  hasConfig: true,
  systemDigest: SYSTEM,
  toolsDigest: TOOLS,
  model: MODEL,
  effectiveDigests: ['d0', 'd1', 'd2'],
  lastUsed: 2000,
});
const branchB = slot({
  key: `${BASE_KEY}#fork:b`,
  hasConfig: true,
  systemDigest: SYSTEM,
  toolsDigest: TOOLS,
  model: MODEL,
  effectiveDigests: ['d0', 'd1', 'd9'],
  lastUsed: 1500,
});
eq(
  resolveAcpFamilySlot([branchA, branchB], incoming({ digests: ['d0', 'd1', 'd2', 'd3'] })),
  { action: 'use_slot', key: BASE_KEY, reason: 'warm_continuation' },
  'branch A continues on primary',
);
eq(
  resolveAcpFamilySlot([branchA, branchB], incoming({ digests: ['d0', 'd1', 'd9', 'd10'] })),
  { action: 'use_slot', key: `${BASE_KEY}#fork:b`, reason: 'warm_continuation' },
  'branch B continues on sibling',
);

// Longer matching prefix wins over shorter prefix even when shorter is primary.
const shortPrimary = slot({
  key: BASE_KEY,
  hasConfig: true,
  systemDigest: SYSTEM,
  toolsDigest: TOOLS,
  model: MODEL,
  effectiveDigests: ['d0', 'd1'],
  lastUsed: 5000,
});
const longSibling = slot({
  key: `${BASE_KEY}#fork:long`,
  hasConfig: true,
  systemDigest: SYSTEM,
  toolsDigest: TOOLS,
  model: MODEL,
  effectiveDigests: ['d0', 'd1', 'd2', 'd3'],
  lastUsed: 1000,
});
eq(
  resolveAcpFamilySlot(
    [shortPrimary, longSibling],
    incoming({ digests: ['d0', 'd1', 'd2', 'd3', 'd4'] }),
  ),
  { action: 'use_slot', key: `${BASE_KEY}#fork:long`, reason: 'warm_continuation' },
  'longest matching prefix wins on warm continuation',
);

// Sequential history rewrite on sole idle primary reuses it in place.
eq(
  resolveAcpFamilySlot(
    [
      slot({
        hasConfig: true,
        systemDigest: SYSTEM,
        toolsDigest: TOOLS,
        model: MODEL,
        effectiveDigests: ['old-0', 'old-1'],
      }),
    ],
    incoming({ digests: ['new-0', 'new-1'] }),
  ),
  { action: 'use_slot', key: BASE_KEY, reason: 'reuse_idle_family_slot' },
  'idle sole primary reused on history rewrite',
);

// Busy primary + idle sibling + diverged incoming -> idle sibling undisturbed.
eq(
  resolveAcpFamilySlot(
    [
      slot({
        busy: true,
        hasConfig: true,
        systemDigest: SYSTEM,
        toolsDigest: TOOLS,
        model: MODEL,
        effectiveDigests: ['d0', 'd1', 'd2'],
        lastUsed: 3000,
      }),
      slot({
        key: `${BASE_KEY}#fork:idle`,
        hasConfig: true,
        systemDigest: SYSTEM,
        toolsDigest: TOOLS,
        model: MODEL,
        effectiveDigests: ['d0', 'other'],
        lastUsed: 1000,
      }),
    ],
    incoming({ digests: ['d0', 'd1', 'd3'] }),
  ),
  { action: 'use_slot', key: `${BASE_KEY}#fork:idle`, reason: 'reuse_idle_family_slot' },
  'busy primary untouched; idle sibling reused',
);

// Multiple idle slots with no warm match -> LRU idle slot chosen.
eq(
  resolveAcpFamilySlot(
    [
      slot({
        key: BASE_KEY,
        hasConfig: true,
        systemDigest: SYSTEM,
        toolsDigest: TOOLS,
        model: MODEL,
        effectiveDigests: ['recent'],
        lastUsed: 2000,
      }),
      slot({
        key: `${BASE_KEY}#fork:old`,
        hasConfig: true,
        systemDigest: SYSTEM,
        toolsDigest: TOOLS,
        model: MODEL,
        effectiveDigests: ['older'],
        lastUsed: 100,
      }),
      slot({
        key: `${BASE_KEY}#fork:new`,
        hasConfig: true,
        systemDigest: SYSTEM,
        toolsDigest: TOOLS,
        model: MODEL,
        effectiveDigests: ['mid'],
        lastUsed: 1000,
      }),
    ],
    incoming({ digests: ['fresh'] }),
  ),
  { action: 'use_slot', key: `${BASE_KEY}#fork:old`, reason: 'reuse_idle_family_slot' },
  'LRU idle slot reused, preserving recent branches',
);

// Equal lastUsed among idle slots prefers sibling over primary.
eq(
  resolveAcpFamilySlot(
    [
      slot({
        key: BASE_KEY,
        hasConfig: true,
        systemDigest: SYSTEM,
        toolsDigest: TOOLS,
        model: MODEL,
        effectiveDigests: ['a'],
        lastUsed: 1000,
      }),
      slot({
        key: `${BASE_KEY}#fork:tie`,
        hasConfig: true,
        systemDigest: SYSTEM,
        toolsDigest: TOOLS,
        model: MODEL,
        effectiveDigests: ['b'],
        lastUsed: 1000,
      }),
    ],
    incoming({ digests: ['fresh'] }),
  ),
  { action: 'use_slot', key: `${BASE_KEY}#fork:tie`, reason: 'reuse_idle_family_slot' },
  'equal lastUsed idle tie prefers sibling',
);

// Suspended slot + forked branch with shared prefix forks.
eq(
  resolveAcpFamilySlot(
    [
      slot({
        busy: false,
        hasSuspendedTurn: true,
        hasConfig: true,
        systemDigest: SYSTEM,
        toolsDigest: TOOLS,
        model: MODEL,
        effectiveDigests: ['d0', 'd1', 'd2'],
        lastUsed: 1000,
      }),
    ],
    incoming({ digests: ['d0', 'd1', 'd9'] }),
  ),
  { action: 'fork_slot', baseKey: BASE_KEY, reason: 'suspended_branch_fork' },
  'suspended slot with shared prefix forks',
);

// Suspended slot + trailing tool results for a different branch forks.
eq(
  resolveAcpFamilySlot(
    [
      slot({
        busy: false,
        hasSuspendedTurn: true,
        hasConfig: true,
        systemDigest: SYSTEM,
        toolsDigest: TOOLS,
        model: MODEL,
        effectiveDigests: ['d0', 'd1'],
        lastUsed: 1000,
      }),
    ],
    incoming({
      digests: ['x0', 'x1'],
      trailingToolCallIds: ['call_1'],
    }),
  ),
  { action: 'fork_slot', baseKey: BASE_KEY, reason: 'suspended_branch_fork' },
  'suspended slot with trailing tool results forks without shared prefix',
);

// Suspended slot + abandoned replacement (0 shared prefix, no tool results) supersedes.
eq(
  resolveAcpFamilySlot(
    [
      slot({
        busy: false,
        hasSuspendedTurn: true,
        hasConfig: true,
        systemDigest: SYSTEM,
        toolsDigest: TOOLS,
        model: MODEL,
        effectiveDigests: ['old-0', 'old-1'],
        lastUsed: 1000,
      }),
    ],
    incoming({ digests: ['new-0', 'new-1'], trailingToolCallIds: [] }),
  ),
  { action: 'use_slot', key: BASE_KEY, reason: 'supersede_abandoned_suspended' },
  'abandoned suspended slot superseded when nothing is shared',
);

// Suspended family with no primary picks oldest slot for supersede.
const suspendedSiblingOld = slot({
  key: `${BASE_KEY}#fork:older`,
  busy: false,
  hasSuspendedTurn: true,
  hasConfig: true,
  systemDigest: SYSTEM,
  toolsDigest: TOOLS,
  model: MODEL,
  effectiveDigests: ['old-a'],
  lastUsed: 100,
});
const suspendedSiblingNew = slot({
  key: `${BASE_KEY}#fork:newer`,
  busy: false,
  hasSuspendedTurn: true,
  hasConfig: true,
  systemDigest: SYSTEM,
  toolsDigest: TOOLS,
  model: MODEL,
  effectiveDigests: ['old-b'],
  lastUsed: 900,
});
eq(
  resolveAcpFamilySlot(
    [suspendedSiblingNew, suspendedSiblingOld],
    incoming({ digests: ['fresh'], trailingToolCallIds: [] }),
  ),
  { action: 'use_slot', key: `${BASE_KEY}#fork:older`, reason: 'supersede_abandoned_suspended' },
  'abandoned supersede without primary picks oldest slot',
);

// Suspended primary wins supersede if present alongside sibling.
eq(
  resolveAcpFamilySlot(
    [suspendedSiblingOld, { ...suspendedSiblingOld, key: BASE_KEY, lastUsed: 5000 }],
    incoming({ digests: ['fresh'], trailingToolCallIds: [] }),
  ),
  { action: 'use_slot', key: BASE_KEY, reason: 'supersede_abandoned_suspended' },
  'abandoned supersede prefers primary when present',
);

// Origin isolation.
eq(
  resolveAcpFamilySlot(
    [
      slot({
        origin: 'local',
        busy: true,
        hasConfig: true,
        systemDigest: SYSTEM,
        toolsDigest: TOOLS,
        model: MODEL,
        effectiveDigests: ['d0', 'd1'],
      }),
    ],
    incoming({ origin: 'sharing', digests: ['d0', 'd1'] }),
  ),
  { action: 'use_slot', key: BASE_KEY, reason: 'new_primary' },
  'other-origin slot is invisible to sharing request',
);
eq(
  resolveAcpFamilySlot(
    [
      slot({
        origin: 'sharing',
        busy: true,
        hasConfig: true,
        systemDigest: SYSTEM,
        toolsDigest: TOOLS,
        model: MODEL,
        effectiveDigests: ['d0', 'd1'],
      }),
    ],
    incoming({ origin: 'local', digests: ['d0', 'd1'] }),
  ),
  { action: 'use_slot', key: BASE_KEY, reason: 'new_primary' },
  'other-origin slot is invisible to local request',
);

// ---------------------------------------------------------------------------
// 4. selectParkedResumeCandidate
// ---------------------------------------------------------------------------
const parkedBase = {
  key: BASE_KEY,
  baseKey: BASE_KEY,
  origin: 'sharing',
  sentMessageDigests: ['d0', 'd1'],
  currentSystemDigest: SYSTEM,
  currentToolsDigest: TOOLS,
  parkedAt: 1000,
};
const parkedIncoming = {
  baseKey: BASE_KEY,
  origin: 'sharing',
  digests: ['d0', 'd1', 'd2'],
  systemDigest: SYSTEM,
  toolsDigest: TOOLS,
};

eq(
  selectParkedResumeCandidate([parkedBase], parkedIncoming, 2000, 0),
  null,
  'zero TTL returns null',
);
eq(
  selectParkedResumeCandidate([parkedBase], parkedIncoming, 2000, -5),
  null,
  'negative TTL returns null',
);
eq(
  selectParkedResumeCandidate([parkedBase], parkedIncoming, 5001, 4000),
  null,
  'expired parked entry returns null',
);
eq(
  selectParkedResumeCandidate([parkedBase], parkedIncoming, 5000, 4000),
  BASE_KEY,
  'parked entry at exact TTL boundary matches',
);

eq(
  selectParkedResumeCandidate(
    [{ ...parkedBase, origin: 'local' }],
    parkedIncoming,
    2000,
    4000,
  ),
  null,
  'origin mismatch rejected',
);
eq(
  selectParkedResumeCandidate(
    [{ ...parkedBase, baseKey: 'sharing:other', key: 'sharing:other' }],
    parkedIncoming,
    2000,
    4000,
  ),
  null,
  'baseKey mismatch rejected',
);
eq(
  selectParkedResumeCandidate(
    [{ ...parkedBase, currentSystemDigest: 'other-sys' }],
    parkedIncoming,
    2000,
    4000,
  ),
  null,
  'system digest mismatch rejected',
);
eq(
  selectParkedResumeCandidate(
    [{ ...parkedBase, currentToolsDigest: 'other-tools' }],
    parkedIncoming,
    2000,
    4000,
  ),
  null,
  'tools digest mismatch rejected',
);
eq(
  selectParkedResumeCandidate(
    [{ ...parkedBase, sentMessageDigests: ['d0', 'diverged'] }],
    parkedIncoming,
    2000,
    4000,
  ),
  null,
  'non-prefix digests rejected',
);

eq(
  selectParkedResumeCandidate(
    [
      { ...parkedBase, key: `${BASE_KEY}#fork:b`, sentMessageDigests: ['d0', 'd1'] },
    ],
    parkedIncoming,
    2000,
    4000,
  ),
  `${BASE_KEY}#fork:b`,
  'sibling parked entry matched by prefix',
);

eq(
  selectParkedResumeCandidate(
    [
      { ...parkedBase, key: BASE_KEY, sentMessageDigests: ['d0'], parkedAt: 1900 },
      {
        ...parkedBase,
        key: `${BASE_KEY}#fork:long`,
        sentMessageDigests: ['d0', 'd1', 'd2'],
        parkedAt: 1100,
      },
    ],
    parkedIncoming,
    2000,
    4000,
  ),
  `${BASE_KEY}#fork:long`,
  'longest parked prefix wins across parked entries',
);

eq(
  selectParkedResumeCandidate(
    [
      { ...parkedBase, key: `${BASE_KEY}#fork:z`, sentMessageDigests: ['d0', 'd1'], parkedAt: 1000 },
      { ...parkedBase, key: BASE_KEY, sentMessageDigests: ['d0', 'd1'], parkedAt: 1000 },
    ],
    parkedIncoming,
    2000,
    4000,
  ),
  BASE_KEY,
  'primary preferred on parked tie',
);

eq(
  selectParkedResumeCandidate(
    [
      { ...parkedBase, key: `${BASE_KEY}#fork:a`, sentMessageDigests: ['d0', 'd1'], parkedAt: 1000 },
      { ...parkedBase, key: `${BASE_KEY}#fork:b`, sentMessageDigests: ['d0', 'd1'], parkedAt: 1500 },
    ],
    parkedIncoming,
    2000,
    4000,
  ),
  `${BASE_KEY}#fork:b`,
  'most recently parked sibling wins on tie',
);


// ---------------------------------------------------------------------------
// 5. allowLiveToolsChange support
// ---------------------------------------------------------------------------
check(
  !slotConfigMatches(
    slot({
      hasConfig: true,
      systemDigest: SYSTEM,
      toolsDigest: 'old-tools',
      model: MODEL,
    }),
    incoming({ toolsDigest: TOOLS, allowLiveToolsChange: false }),
  ),
  'allowLiveToolsChange:false still rejects toolsDigest mismatch',
);
check(
  !slotConfigMatches(
    slot({
      hasConfig: true,
      systemDigest: SYSTEM,
      toolsDigest: 'old-tools',
      model: MODEL,
    }),
    incoming({ toolsDigest: TOOLS }),
  ),
  'omitted allowLiveToolsChange still rejects toolsDigest mismatch',
);
check(
  slotConfigMatches(
    slot({
      hasConfig: true,
      systemDigest: SYSTEM,
      toolsDigest: 'old-tools',
      model: MODEL,
    }),
    incoming({ toolsDigest: TOOLS, allowLiveToolsChange: true }),
  ),
  'allowLiveToolsChange:true ignores toolsDigest mismatch',
);

// Idle warm continuation with only toolsDigest changed.
eq(
  resolveAcpFamilySlot(
    [
      slot({
        hasConfig: true,
        systemDigest: SYSTEM,
        toolsDigest: 'old-tools',
        model: MODEL,
        effectiveDigests: ['d0', 'd1'],
      }),
    ],
    incoming({ digests: ['d0', 'd1', 'd2'], toolsDigest: TOOLS, allowLiveToolsChange: true }),
  ),
  { action: 'use_slot', key: BASE_KEY, reason: 'warm_continuation' },
  'allowLiveToolsChange idle warm continuation matches toolsDigest change',
);

// Busy slot serializes continuation with only toolsDigest changed (no fork).
eq(
  resolveAcpFamilySlot(
    [
      slot({
        busy: true,
        hasConfig: true,
        systemDigest: SYSTEM,
        toolsDigest: 'old-tools',
        model: MODEL,
        effectiveDigests: ['d0', 'd1'],
      }),
    ],
    incoming({ digests: ['d0', 'd1', 'd2'], toolsDigest: TOOLS, allowLiveToolsChange: true }),
  ),
  { action: 'use_slot', key: BASE_KEY, reason: 'serialize_continuation' },
  'allowLiveToolsChange busy continuation serializes without fork',
);

// allowLiveToolsChange true still rejects system/model/effort mismatches.
eq(
  resolveAcpFamilySlot(
    [
      slot({
        hasConfig: true,
        systemDigest: 'other-sys',
        toolsDigest: 'old-tools',
        model: MODEL,
        effectiveDigests: ['d0', 'd1'],
      }),
    ],
    incoming({ digests: ['d0', 'd1', 'd2'], toolsDigest: TOOLS, allowLiveToolsChange: true }),
  ),
  { action: 'use_slot', key: BASE_KEY, reason: 'reuse_idle_family_slot' },
  'allowLiveToolsChange still disallows warm continuation on systemDigest mismatch',
);
eq(
  resolveAcpFamilySlot(
    [
      slot({
        busy: true,
        hasConfig: true,
        systemDigest: SYSTEM,
        toolsDigest: 'old-tools',
        model: 'other-model',
        effectiveDigests: ['d0', 'd1'],
      }),
    ],
    incoming({ digests: ['d0', 'd1', 'd2'], toolsDigest: TOOLS, allowLiveToolsChange: true }),
  ),
  { action: 'fork_slot', baseKey: BASE_KEY, reason: 'concurrent_busy_fork' },
  'allowLiveToolsChange still disallows busy serialization on model mismatch',
);
eq(
  resolveAcpFamilySlot(
    [
      slot({
        busy: true,
        hasConfig: true,
        systemDigest: SYSTEM,
        toolsDigest: 'old-tools',
        model: MODEL,
        effort: 'high',
        effectiveDigests: ['d0', 'd1'],
      }),
    ],
    incoming({
      digests: ['d0', 'd1', 'd2'],
      toolsDigest: TOOLS,
      effort: 'low',
      allowLiveToolsChange: true,
    }),
  ),
  { action: 'fork_slot', baseKey: BASE_KEY, reason: 'concurrent_busy_fork' },
  'allowLiveToolsChange still disallows busy serialization on effort mismatch',
);

// Tie-breaker: equal prefix length prefers matching toolsDigest before primary/lastUsed/key.
eq(
  resolveAcpFamilySlot(
    [
      slot({
        key: BASE_KEY,
        hasConfig: true,
        systemDigest: SYSTEM,
        toolsDigest: 'old-tools',
        model: MODEL,
        effectiveDigests: ['d0', 'd1'],
        lastUsed: 5000,
      }),
      slot({
        key: `${BASE_KEY}#fork:matching-tools`,
        hasConfig: true,
        systemDigest: SYSTEM,
        toolsDigest: TOOLS,
        model: MODEL,
        effectiveDigests: ['d0', 'd1'],
        lastUsed: 100,
      }),
    ],
    incoming({
      digests: ['d0', 'd1', 'd2'],
      toolsDigest: TOOLS,
      allowLiveToolsChange: true,
    }),
  ),
  { action: 'use_slot', key: `${BASE_KEY}#fork:matching-tools`, reason: 'warm_continuation' },
  'equal prefix tie prefers slot with matching toolsDigest over primary/newer',
);

// Parked resume with only toolsDigest changed.
const parkedLiveIncoming = {
  baseKey: BASE_KEY,
  origin: 'sharing',
  digests: ['d0', 'd1', 'd2'],
  systemDigest: SYSTEM,
  toolsDigest: TOOLS,
};
eq(
  selectParkedResumeCandidate(
    [{ ...parkedBase, currentToolsDigest: 'old-tools' }],
    { ...parkedLiveIncoming, allowLiveToolsChange: true },
    2000,
    4000,
  ),
  BASE_KEY,
  'allowLiveToolsChange parked resume matches toolsDigest change',
);
eq(
  selectParkedResumeCandidate(
    [{ ...parkedBase, currentToolsDigest: 'old-tools' }],
    { ...parkedLiveIncoming, allowLiveToolsChange: false },
    2000,
    4000,
  ),
  null,
  'allowLiveToolsChange:false parked resume still rejects toolsDigest change',
);
eq(
  selectParkedResumeCandidate(
    [{ ...parkedBase, systemDigest: SYSTEM, currentSystemDigest: 'other-sys' }],
    { ...parkedLiveIncoming, allowLiveToolsChange: true },
    2000,
    4000,
  ),
  null,
  'allowLiveToolsChange parked resume still rejects systemDigest mismatch',
);
eq(
  selectParkedResumeCandidate(
    [
      {
        ...parkedBase,
        key: BASE_KEY,
        currentToolsDigest: 'old-tools',
        parkedAt: 1500,
      },
      {
        ...parkedBase,
        key: `${BASE_KEY}#fork:tools-match`,
        currentToolsDigest: TOOLS,
        parkedAt: 1000,
      },
    ],
    { ...parkedLiveIncoming, allowLiveToolsChange: true },
    2000,
    4000,
  ),
  `${BASE_KEY}#fork:tools-match`,
  'parked equal prefix tie prefers matching toolsDigest before primary/parkedAt',
);

// model/effort aren't part of parked snapshots, but systemDigest is covered above;
// warm/serialization effort+model covered above.

console.log(`acpSessionRouting.selfcheck: ${checks} assertions passed`);
