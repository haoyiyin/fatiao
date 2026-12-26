#!/usr/bin/env node
/**
 * acpRebase.selfcheck — gate for tail-incremental ACP parkRebase planning,
 * parked-request matching, prompt anchoring, and holder-alive waiting.
 *
 * Why: parkRebase lets an interrupted/rewritten ACP turn reuse the warm
 * session tail without replaying an unbounded transcript, but it must never
 * claim an unrelated parked session, ignore unmarked tool results, blow the
 * tail byte budget, or hang waiting on a dead/live holder process.
 *
 * Run: node --import tsx apps/desktop/src/main/agent/acp/acpRebase.selfcheck.mjs
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  DEFAULT_REBASE_HOLDER_POLL_MS,
  DEFAULT_REBASE_HOLDER_WAIT_MS,
  DEFAULT_REBASE_TAIL_MAX_BYTES,
  buildRebaseAnchorDescription,
  buildRebasedPromptPrefix,
  computeRebaseRequestDigest,
  isRebaseTailTooBig,
  matchesParkedRebaseRequest,
  planAcpRebase,
  waitForRebaseHolderGone
} from './acpRebase.ts';

let assertions = 0;
function check(condition, message) {
  assertions++;
  assert.ok(condition, message);
}
function eq(actual, expected, message) {
  assertions++;
  assert.deepEqual(actual, expected, message);
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

function summary(role, text, extra = {}) {
  return {
    role,
    text,
    digest: extra.digest ?? sha256(`${role}:${text}`),
    ...(extra.toolCallIds ? { toolCallIds: extra.toolCallIds } : {}),
    ...(extra.toolCallNames ? { toolCallNames: extra.toolCallNames } : {}),
    ...(extra.toolCallId !== undefined ? { toolCallId: extra.toolCallId } : {})
  };
}

function makeMessages(count, fill = 'x') {
  return Array.from({ length: count }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `${fill}-${i}`
  }));
}

// ---------------------------------------------------------------------------
// 1. Constants and request digest
// ---------------------------------------------------------------------------
{
  eq(DEFAULT_REBASE_TAIL_MAX_BYTES, 64 * 1024, 'default tail budget is 64 KiB');
  eq(DEFAULT_REBASE_HOLDER_WAIT_MS, 6_000, 'default holder wait is 6s');
  eq(DEFAULT_REBASE_HOLDER_POLL_MS, 50, 'default holder poll is 50ms');
  eq(
    computeRebaseRequestDigest(['a', 'b', 'c']),
    sha256('a\nb\nc'),
    'request digest joins digests with newline'
  );
  eq(computeRebaseRequestDigest([]), sha256(''), 'empty request digest');
}

// ---------------------------------------------------------------------------
// 2. isRebaseTailTooBig
// ---------------------------------------------------------------------------
{
  const emptyTail = makeMessages(3, 'small');
  eq(isRebaseTailTooBig(emptyTail, 1, 1), false, 'empty tail is never too big');
  eq(isRebaseTailTooBig(emptyTail, 3, 1), false, 'clamped empty tail is never too big');

  const smallTail = [
    { role: 'user', content: 'u'.repeat(200) },
    { role: 'assistant', content: 'a'.repeat(20) }
  ];
  eq(isRebaseTailTooBig(smallTail, 1, 2), false, 'small tail under half budget passes');

  const hugeTail = [
    { role: 'user', content: 'u' },
    { role: 'assistant', content: 'h'.repeat(66 * 1024) },
    { role: 'user', content: 'tail-end' }
  ];
  eq(isRebaseTailTooBig(hugeTail, 1, 2), true, 'tail over 64 KiB is rejected');

  const majorityTail = [
    { role: 'user', content: 't'.repeat(300) },
    { role: 'assistant', content: 'tiny' }
  ];
  eq(isRebaseTailTooBig(majorityTail, 0, 1), true, 'tail over 50% of total is rejected');
  eq(isRebaseTailTooBig(majorityTail, 0, 1, 10_000), true, 'custom max budget still rejects >50%');

  const customBudget = [
    { role: 'user', content: 'u'.repeat(100) },
    { role: 'assistant', content: 'a'.repeat(100) }
  ];
  eq(isRebaseTailTooBig(customBudget, 0, 1, 5), true, 'custom maxTailBytes rejects small tail');
  eq(isRebaseTailTooBig(customBudget, 0, 1, 10_000), false, 'custom maxTailBytes allows small tail');
}

// ---------------------------------------------------------------------------
// 3. planAcpRebase
// ---------------------------------------------------------------------------
{
  const u1 = summary('user', 'hello');
  const a1 = summary('assistant', 'reply');
  const u2 = summary('user', 'second');
  const a2 = summary('assistant', 'second reply');
  const u3 = summary('user', 'rewritten');

  function baseInput(overrides = {}) {
    return {
      resumable: true,
      hasSentFirstTurn: true,
      systemDigestsMatch: true,
      modeCompatible: true,
      hasUnmarkedToolResults: false,
      expectedSummaries: [u1, a1],
      incomingSummaries: [u1, a1, u2],
      incomingMessages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'reply' },
        { role: 'user', content: 'second' }
      ],
      historyEndIndex: 2,
      ...overrides
    };
  }

  // Partial tail divergence: incoming shares [u1,a1,u2] then rewrites u3.
  const partial = planAcpRebase(
    baseInput({
      expectedSummaries: [u1, a1, u2, a2],
      incomingSummaries: [u1, a1, u2, u3],
      incomingMessages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'reply' },
        { role: 'user', content: 'second' },
        { role: 'user', content: 'rewritten' }
      ],
      historyEndIndex: 3
    })
  );
  check(partial !== null, 'partial divergence plans rebase');
  eq(partial.commonCount, 3, 'partial divergence common count');
  eq(partial.beyond, true, 'partial divergence marks beyond=true');
  eq(partial.matchKind, 'exact', 'partial divergence exact match kind');
  eq(partial.reasons, [], 'partial divergence has no tolerant reasons');
  eq(partial.sharedDigests, [u1.digest, a1.digest, u2.digest], 'shared digests');
  eq(partial.requestCount, 4, 'request count is incoming summary count');
  eq(
    partial.requestDigest,
    computeRebaseRequestDigest([u1.digest, a1.digest, u2.digest, u3.digest]),
    'request digest covers full incoming request prefix'
  );

  // Exact prefix without extra session steps: expected fully covered by incoming+1.
  const exactPlan = planAcpRebase(
    baseInput({
      expectedSummaries: [u1, a1, u2],
      incomingSummaries: [u1, a1, u2, a2]
    })
  );
  check(exactPlan !== null, 'exact prefix plans rebase');
  eq(exactPlan.commonCount, 3, 'exact prefix common count');
  eq(exactPlan.beyond, false, 'expected fully covered marks beyond=false');
  eq(exactPlan.matchKind, 'exact', 'exact prefix match kind');

  // Tolerant prefix matching.
  const tolExpected = [
    summary('user', 'hi <system-reminder>Current date: 2025-01-01</system-reminder>', {
      digest: 'tol-expected'
    }),
    a1
  ];
  const tolIncoming = [
    summary('user', 'hi <system-reminder>Current date: 2026-06-15</system-reminder>', {
      digest: 'tol-incoming'
    }),
    a1,
    u2
  ];
  const tolerantPlan = planAcpRebase(
    baseInput({
      expectedSummaries: tolExpected,
      incomingSummaries: tolIncoming
    })
  );
  check(tolerantPlan !== null, 'tolerant prefix plans rebase');
  eq(tolerantPlan.commonCount, 2, 'tolerant prefix common count');
  eq(tolerantPlan.matchKind, 'tolerant', 'tolerant prefix match kind');
  eq(tolerantPlan.beyond, false, 'tolerant prefix beyond flag');
  eq(tolerantPlan.reasons, ['ephemeral_reminder'], 'tolerant prefix reasons');

  // Each fail-closed guard.
  eq(planAcpRebase(baseInput({ resumable: false })), null, 'rejects non-resumable');
  eq(planAcpRebase(baseInput({ hasSentFirstTurn: false })), null, 'rejects no sent first turn');
  eq(planAcpRebase(baseInput({ systemDigestsMatch: false })), null, 'rejects system mismatch');
  eq(planAcpRebase(baseInput({ modeCompatible: false })), null, 'rejects mode mismatch');
  eq(
    planAcpRebase(baseInput({ hasUnmarkedToolResults: true })),
    null,
    'rejects unmarked tool results'
  );
  eq(
    planAcpRebase(baseInput({ expectedSummaries: [] })),
    null,
    'rejects empty expected summaries'
  );
  eq(
    planAcpRebase(baseInput({ incomingSummaries: [u1] })),
    null,
    'rejects single incoming summary (no message remains after prefix)'
  );
  eq(
    planAcpRebase(
      baseInput({
        expectedSummaries: [u1, a1],
        incomingSummaries: [u2, a2]
      })
    ),
    null,
    'rejects zero common prefix'
  );
  eq(
    planAcpRebase(baseInput({ minCommonMessages: 3 })),
    null,
    'rejects prefix below minCommonMessages'
  );

  // Oversized tail rejection.
  const oversizedMessages = [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'h'.repeat(66 * 1024) },
    { role: 'user', content: 'current turn' }
  ];
  eq(
    planAcpRebase(
      baseInput({
        expectedSummaries: [u1],
        incomingSummaries: [u1, u2],
        incomingMessages: oversizedMessages,
        historyEndIndex: 2
      })
    ),
    null,
    'rejects oversized rebase tail'
  );

  // Fresh compaction summary blocks unless explicitly allowed.
  const freshSummary = summary(
    'user',
    '<compaction_summary>summary of earlier conversation</compaction_summary>'
  );
  const foldInput = baseInput({
    expectedSummaries: [u1, a1],
    incomingSummaries: [u1, freshSummary, u2],
    historyEndIndex: 2
  });
  eq(planAcpRebase(foldInput), null, 'rejects fresh compaction fold by default');
  const foldAllowed = planAcpRebase({ ...foldInput, compactionFoldAllowed: true });
  check(foldAllowed !== null, 'allows fresh compaction fold when explicitly permitted');
  eq(foldAllowed.commonCount, 1, 'fold allowed common count');
}

// ---------------------------------------------------------------------------
// 4. matchesParkedRebaseRequest
// ---------------------------------------------------------------------------
{
  const parkedBase = {
    key: 'k',
    baseKey: 'base',
    acpSessionId: 'sess',
    cwd: '/tmp/acp',
    origin: 'local',
    sentMessageDigests: ['d1', 'd2'],
    currentSystemDigest: 'sys',
    currentToolsDigest: 'tools',
    parkedAt: 1,
    rebase: true,
    rebaseRequestCount: 4,
    rebaseRequestDigest: computeRebaseRequestDigest(['d1', 'd2', 'd3', 'd4'])
  };

  check(
    matchesParkedRebaseRequest(parkedBase, ['d1', 'd2', 'd3', 'd4']),
    'matches exact triggering request'
  );
  check(
    matchesParkedRebaseRequest(parkedBase, ['d1', 'd2', 'd3', 'd4', 'd5']),
    'matches retry/extension of triggering request'
  );
  check(
    !matchesParkedRebaseRequest({ ...parkedBase, rebase: false }, ['d1', 'd2', 'd3', 'd4']),
    'rejects non-rebase parked entry'
  );
  check(
    !matchesParkedRebaseRequest({ ...parkedBase, rebase: undefined }, ['d1', 'd2', 'd3', 'd4']),
    'rejects entry missing rebase flag'
  );
  check(
    !matchesParkedRebaseRequest(parkedBase, ['d1', 'd2', 'd3']),
    'rejects shorter request'
  );
  check(
    !matchesParkedRebaseRequest(parkedBase, ['d1', 'd2', 'd3', 'd9']),
    'rejects unrelated/mismatched request digest'
  );
  check(
    !matchesParkedRebaseRequest(parkedBase, ['d1', 'd2']),
    'rejects request not longer than sent digests'
  );
  check(
    !matchesParkedRebaseRequest(
      { ...parkedBase, rebaseRequestDigest: 'deadbeef' },
      ['d1', 'd2', 'd3', 'd4']
    ),
    'rejects mismatched digest field'
  );
  check(
    !matchesParkedRebaseRequest(
      { ...parkedBase, rebaseRequestDigest: '' },
      ['d1', 'd2', 'd3', 'd4']
    ),
    'rejects empty digest field'
  );
  check(
    !matchesParkedRebaseRequest(
      { ...parkedBase, rebaseRequestCount: 1 },
      ['d1', 'd2', 'd3', 'd4']
    ),
    'rejects rebaseRequestCount below sent count'
  );
  check(
    !matchesParkedRebaseRequest(
      { ...parkedBase, rebaseRequestCount: 5 },
      ['d1', 'd2', 'd3', 'd4']
    ),
    'rejects rebaseRequestCount above incoming length'
  );
  check(
    !matchesParkedRebaseRequest(
      { ...parkedBase, rebaseRequestCount: 2.5 },
      ['d1', 'd2', 'd3', 'd4']
    ),
    'rejects non-integer rebaseRequestCount'
  );

  const minimal = {
    ...parkedBase,
    sentMessageDigests: ['d1'],
    rebaseRequestCount: 1,
    rebaseRequestDigest: computeRebaseRequestDigest(['d1'])
  };
  check(
    matchesParkedRebaseRequest(minimal, ['d1', 'd2']),
    'matches request whose parked digest covers only sent prefix'
  );
  check(
    !matchesParkedRebaseRequest({ ...minimal, sentMessageDigests: [] }, ['d1', 'd2']),
    'rejects empty sent digests'
  );
}

// ---------------------------------------------------------------------------
// 5. buildRebaseAnchorDescription / buildRebasedPromptPrefix
// ---------------------------------------------------------------------------
{
  eq(
    buildRebaseAnchorDescription([{ role: 'user', content: 'Hello   world\n  please' }]),
    'the user\'s message that begins "Hello world please"',
    'user text anchor'
  );
  eq(
    buildRebaseAnchorDescription([{ role: 'assistant', content: 'I will fix that now.' }]),
    'your message that begins "I will fix that now."',
    'assistant text anchor'
  );
  eq(
    buildRebaseAnchorDescription([
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Visible ' },
          { type: 'image', text: 'ignored' },
          { type: 'text', text: 'text' }
        ]
      }
    ]),
    'your message that begins "Visible text"',
    'array content extracts text parts only'
  );

  const longText = `word ${'x'.repeat(120)}`;
  eq(
    buildRebaseAnchorDescription([{ role: 'assistant', content: longText }]),
    `your message that begins "${longText.slice(0, 80)}..."`,
    'long anchor text truncates at 80 chars with ellipsis'
  );

  const singleCall = {
    id: 'call-1',
    function: { name: 'read_file', arguments: '{"path":"a.ts"}' }
  };
  eq(
    buildRebaseAnchorDescription([
      { role: 'assistant', content: null, tool_calls: [singleCall] }
    ]),
    'your read_file {"path":"a.ts"} call',
    'assistant single tool call anchor'
  );

  const secondCall = {
    id: 'call-2',
    function: { name: 'write_file', arguments: { path: 'b.ts', content: 'x' } }
  };
  eq(
    buildRebaseAnchorDescription([
      { role: 'assistant', content: null, tool_calls: [singleCall, secondCall] }
    ]),
    'your read_file {"path":"a.ts"}, write_file {"path":"b.ts","content":"x"} calls',
    'assistant multiple tool calls anchor is pluralized'
  );

  const longArgs = 'a'.repeat(100);
  eq(
    buildRebaseAnchorDescription([
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c-long', function: { name: 'run', arguments: longArgs } }]
      }
    ]),
    `your run ${longArgs.slice(0, 80)}... call`,
    'tool call args truncate at 80 chars with ellipsis'
  );

  eq(
    buildRebaseAnchorDescription([
      { role: 'assistant', content: null, tool_calls: [singleCall] },
      { role: 'tool', tool_call_id: 'call-1', content: 'result' }
    ]),
    'the result of your read_file {"path":"a.ts"} call',
    'tool result anchor references preceding assistant call'
  );

  eq(
    buildRebaseAnchorDescription([
      { role: 'assistant', content: null, tool_calls: [singleCall] },
      { role: 'tool', tool_call_id: 'missing-id', content: 'result' }
    ]),
    'the tool result the client kept last',
    'unmatched tool result falls back'
  );

  eq(
    buildRebaseAnchorDescription([{ role: 'user', content: [] }]),
    'the user\'s last message the client kept',
    'empty user content fallback'
  );
  eq(
    buildRebaseAnchorDescription([{ role: 'assistant', content: '   ' }]),
    'your last message the client kept',
    'empty assistant content fallback'
  );

  const anchor = 'the user\'s message that begins "Hello world please"';
  const anchorMessages = [{ role: 'user', content: 'Hello world please' }];
  eq(
    buildRebasedPromptPrefix({
      sharedMessages: anchorMessages,
      beyond: true,
      hasTailHistory: true
    }),
    `Everything in this session after ${anchor} is not in the client's conversation (the user interrupted or rewrote it); treat it as never done. The conversation goes on from there as the client has it:`,
    'beyond=true with tail history prefix'
  );
  eq(
    buildRebasedPromptPrefix({
      sharedMessages: anchorMessages,
      beyond: true,
      hasTailHistory: false
    }),
    `Everything in this session after ${anchor} is not in the client's conversation (the user interrupted or rewrote it); treat it as never done. The conversation goes on from there:`,
    'beyond=true without tail history prefix'
  );
  eq(
    buildRebasedPromptPrefix({
      sharedMessages: anchorMessages,
      beyond: false,
      hasTailHistory: true
    }),
    'The conversation since then goes on as the client has it:',
    'beyond=false with tail history prefix'
  );
  eq(
    buildRebasedPromptPrefix({
      sharedMessages: anchorMessages,
      beyond: false,
      hasTailHistory: false
    }),
    '',
    'beyond=false without tail history is empty'
  );
}

// ---------------------------------------------------------------------------
// 6. waitForRebaseHolderGone
// ---------------------------------------------------------------------------
{
  const immediateDead = await waitForRebaseHolderGone({
    acpSessionId: 's-dead',
    holderPid: 999,
    waitMs: 1000,
    isAlive: () => false,
    sleep: async () => {}
  });
  eq(immediateDead, true, 'immediate dead PID resolves true');

  let polls = 0;
  let sleeps = 0;
  const exitsAfterTwo = await waitForRebaseHolderGone({
    acpSessionId: 's-exit',
    holderPid: 123,
    waitMs: 1000,
    pollMs: 50,
    isAlive: () => {
      polls++;
      return polls <= 2;
    },
    sleep: async () => {
      sleeps++;
    }
  });
  eq(exitsAfterTwo, true, 'PID that exits after two polls resolves true');
  eq(polls, 3, 'alive checked until false');
  eq(sleeps, 2, 'sleeps twice before exit');

  const staysAlive = await waitForRebaseHolderGone({
    acpSessionId: 's-alive',
    holderPid: 456,
    waitMs: 120,
    pollMs: 20,
    isAlive: () => true,
    sleep: async () => {}
  });
  eq(staysAlive, false, 'PID alive past waitMs resolves false');

  const stopped = await waitForRebaseHolderGone({
    acpSessionId: 's-stop',
    stoppingPromises: new Map([
      ['s-stop', new Promise((resolve) => setTimeout(resolve, 10))]
    ]),
    waitMs: 500
  });
  eq(stopped, true, 'pending stopping promise settling in time resolves true');

  const rejectedStop = await waitForRebaseHolderGone({
    acpSessionId: 's-stop-reject',
    stoppingPromises: new Map([
      ['s-stop-reject', Promise.reject(new Error('close failed'))]
    ]),
    waitMs: 500
  });
  eq(rejectedStop, true, 'rejected stopping promise still resolves the race');

  let hangingTimer;
  const hangingPromise = new Promise((resolve) => {
    hangingTimer = setTimeout(resolve, 10_000);
  });
  const hangingStart = Date.now();
  const hanging = await waitForRebaseHolderGone({
    acpSessionId: 's-hang',
    stoppingPromises: new Map([['s-hang', hangingPromise]]),
    waitMs: 50
  });
  clearTimeout(hangingTimer);
  eq(hanging, false, 'hanging stopping promise times out false');
  check(Date.now() - hangingStart < 1000, 'hanging stopping promise timeout is bounded');

  const missingPid = await waitForRebaseHolderGone({
    acpSessionId: 's-none',
    waitMs: 1000
  });
  eq(missingPid, true, 'missing holderPid resolves true');

  const unrelatedStopping = await waitForRebaseHolderGone({
    acpSessionId: 's-other',
    stoppingPromises: new Map([
      ['unrelated', new Promise(() => {})]
    ]),
    waitMs: 50
  });
  eq(unrelatedStopping, true, 'unrelated stopping promise is ignored');
}

// System-only common prefix must NOT trigger rebase; shared system + user/assistant MUST trigger.
{
  const sum = (role, text, digest) => ({ role, text, digest });
  const sysMsg = { role: 'system', content: 'You are a coding assistant.' };
  const expMsgs = [sysMsg, { role: 'user', content: 'original q1' }, { role: 'assistant', content: 'a1' }];
  const incRewrite = [sysMsg, { role: 'user', content: 'completely rewritten q1' }];
  const expSum = [
    sum('system', 'You are a coding assistant.', 'sys-0'),
    sum('user', 'original q1', 'u1-orig'),
    sum('assistant', 'a1', 'a1-orig')
  ];
  const incSum = [
    sum('system', 'You are a coding assistant.', 'sys-0'),
    sum('user', 'completely rewritten q1', 'u1-new')
  ];
  const sysOnlyPlan = planAcpRebase({
    resumable: true,
    hasSentFirstTurn: true,
    systemDigestsMatch: true,
    modeCompatible: true,
    hasUnmarkedToolResults: false,
    expectedSummaries: expSum,
    incomingSummaries: incSum,
    incomingMessages: incRewrite,
    historyEndIndex: 1
  });
  check(sysOnlyPlan === null, 'planAcpRebase rejects system-only common prefix');

  const expMsgs2 = [...expMsgs, { role: 'user', content: 'q2 orig' }, { role: 'assistant', content: 'a2 orig' }];
  const incMsgs2 = [...expMsgs, { role: 'user', content: 'q2 edited' }];
  const expSum2 = [
    ...expSum,
    sum('user', 'q2 orig', 'u2-orig'),
    sum('assistant', 'a2 orig', 'a2-orig')
  ];
  const incSum2 = [
    ...expSum,
    sum('user', 'q2 edited', 'u2-new')
  ];
  const validSysPlan = planAcpRebase({
    resumable: true,
    hasSentFirstTurn: true,
    systemDigestsMatch: true,
    modeCompatible: true,
    hasUnmarkedToolResults: false,
    expectedSummaries: expSum2,
    incomingSummaries: incSum2,
    incomingMessages: incMsgs2,
    historyEndIndex: 3
  });
  check(
    validSysPlan !== null && validSysPlan.commonCount === 3 && validSysPlan.beyond === true,
    'planAcpRebase allows rebase when system + conversation turns are shared'
  );
}

console.log(`acpRebase.selfcheck: ${assertions} assertions passed`);
