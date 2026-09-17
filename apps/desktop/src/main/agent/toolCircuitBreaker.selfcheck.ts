/**
 * Self-check for toolCircuitBreaker.
 *
 * Run: npx tsx apps/desktop/src/main/agent/toolCircuitBreaker.selfcheck.ts
 */

import {
  checkCircuit,
  recordResult,
  argsKeyOf,
  clearRun,
  fingerprint,
  _resetAll,
} from './toolCircuitBreaker';

function assert(cond: boolean, label: string): void {
  if (!cond) {
    console.error(`FAIL: ${label}`);
    process.exit(1);
  }
  console.log(`PASS: ${label}`);
}

_resetAll();

const sid = 'session-1';
const rid = 'run-1';
const tool = 'browser.click';

// ── 1. fingerprint: identical messages produce same fingerprint
const fp1 = fingerprint('tool failed: E12345-abcde');
const fp2 = fingerprint('tool failed: E12345-abcde');
assert(fp1 === fp2, 'same message → same fingerprint');

// ── 2. fingerprint: UUIDs are normalized
const fpUuid1 = fingerprint('error: node 550e8400-e29b-41d4-a716-446655440000 missing');
const fpUuid2 = fingerprint('error: node aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee missing');
assert(fpUuid1 === fpUuid2, 'different UUIDs → same fingerprint');

// ── 3. fingerprint: different error classes produce different fingerprints
const fpA = fingerprint('workflow id not found: xxxx');
const fpB = fingerprint('tool execution timed out');
assert(fpA !== fpB, 'different errors → different fingerprints');

// ── 4. Three identical failures OPEN circuit, 4th call BLOCKED
_resetAll();
assert(checkCircuit(sid, rid, tool).allowed, '1st check: allowed');
recordResult(sid, rid, tool, false, 'browser.click: node not found');
assert(checkCircuit(sid, rid, tool).allowed, '1st fail: still allowed');

recordResult(sid, rid, tool, false, 'browser.click: node not found');
recordResult(sid, rid, tool, false, 'browser.click: node not found');
const check4 = checkCircuit(sid, rid, tool);
assert(!check4.allowed, '3rd fail: circuit OPEN');
assert(check4.message!.startsWith('CIRCUIT_OPEN:'), 'circuit message has CIRCUIT_OPEN prefix');
console.log(`   message: ${check4.message!.slice(0, 80)}...`);

// 4th call should still be blocked
const check5 = checkCircuit(sid, rid, tool);
assert(!check5.allowed, '4th call: still blocked');

// ── 5. Different error message RESETS counter → allowed again
_resetAll();
recordResult(sid, rid, tool, false, 'error A: node not found');
recordResult(sid, rid, tool, false, 'error A: node not found');
// different fingerprint, same tool
recordResult(sid, rid, tool, false, 'error B: completely different problem');
assert(checkCircuit(sid, rid, tool).allowed, 'different error: circuit not open (count resets)');

// ── 6. Success resets counter
_resetAll();
recordResult(sid, rid, tool, false, 'same error');
recordResult(sid, rid, tool, false, 'same error');
recordResult(sid, rid, tool, true); // success
assert(checkCircuit(sid, rid, tool).allowed, 'success resets: circuit not open');

// ── 7. clearRun removes state
_resetAll();
recordResult(sid, rid, tool, false, 'same error');
recordResult(sid, rid, tool, false, 'same error');
recordResult(sid, rid, tool, false, 'same error');
assert(!checkCircuit(sid, rid, tool).allowed, 'before clearRun: circuit open');
clearRun(sid, rid);
assert(checkCircuit(sid, rid, tool).allowed, 'after clearRun: circuit closed (allowed)');

// ── 8. Different runs don't interfere
_resetAll();
recordResult(sid, 'run-A', tool, false, 'same error');
recordResult(sid, 'run-A', tool, false, 'same error');
recordResult(sid, 'run-A', tool, false, 'same error');
assert(!checkCircuit(sid, 'run-A', tool).allowed, 'run-A: circuit open');
assert(checkCircuit(sid, 'run-B', tool).allowed, 'run-B: circuit not open (different run)');

// ── 9. Args-aware rail: a CORRECTED retry must not be blocked by an earlier attempt's failures.
// Measured regression: a deck's previews were written outside the session jail (3 x jail miss) and the
// args-blind breaker then also refused `preview/style-a.html` and `deck.html` — valid paths — so the deck
// never reached the chat.
_resetAll();
const argsBad = argsKeyOf({ path: 'C:/skill/work/style-a.html' });
const argsGood = argsKeyOf({ path: 'preview/style-a.html' });
for (let i = 0; i < 3; i++) recordResult(sid, 'runC', tool, false, '无法发卡：路径不在会话工作目录内', argsBad);
assert(!checkCircuit(sid, 'runC', tool, argsBad).allowed, 'same args 3x: blocked');
assert(checkCircuit(sid, 'runC', tool, argsGood).allowed, 'different args: allowed (corrected retry)');

// The broad rail still stops argument-fishing: same error 6x with different args each time.
_resetAll();
for (let i = 0; i < 6; i++) recordResult(sid, 'runD', tool, false, 'same error', argsKeyOf({ path: `p${i}.html` }));
const broadCheck = checkCircuit(sid, 'runD', tool, argsKeyOf({ path: 'p9.html' }));
assert(!broadCheck.allowed, 'broad rail: 6 failures across different args -> blocked');
assert(broadCheck.message!.includes('across different arguments'), 'broad message names the rail');

// Success resets; argsKeyOf is order-insensitive and never unbounded.
_resetAll();
recordResult(sid, 'runE', tool, false, 'e', argsKeyOf({ a: 1, b: 2 }));
recordResult(sid, 'runE', tool, false, 'e', argsKeyOf({ b: 2, a: 1 }));
assert(argsKeyOf({ a: 1, b: 2 }) === argsKeyOf({ b: 2, a: 1 }), 'argsKeyOf is order-insensitive');
recordResult(sid, 'runE', tool, true);
assert(checkCircuit(sid, 'runE', tool, argsKeyOf({ a: 1, b: 2 })).allowed, 'success clears the counters');
assert(argsKeyOf(undefined) === '*', 'argsKeyOf(undefined) = *');
assert(argsKeyOf({ big: 'x'.repeat(4000) }).length <= 16, 'a huge payload collapses to a hash');

console.log('\n✅ All circuit breaker self-check tests passed.');
