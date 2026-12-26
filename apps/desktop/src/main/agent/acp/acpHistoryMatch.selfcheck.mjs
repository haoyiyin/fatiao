#!/usr/bin/env node
/**
 * acpHistoryMatch.selfcheck — gate for ACP warm-session history matching,
 * volatile system-prompt/reminder stripping, compaction-fold detection, and
 * the compaction anti-loop guard.
 *
 * Why: warm ACP sessions can survive benign client mutations (canonicalized
 * tool arguments, collapsed tool output, ephemeral system reminders, clock
 * ticks, /model banner changes) without losing the live session, but genuine
 * user/assistant/tool edits and diverged branches must force a cold reopen.
 * Client compaction must fold onto a retained tail only when the fold is fresh
 * and the live session is neither overfull, looping, nor pointlessly shrinking.
 *
 * Run: node --import ./node_modules/tsx/dist/loader.mjs apps/desktop/src/main/agent/acp/acpHistoryMatch.selfcheck.mjs
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  DEFAULT_FOLD_SHRUNK_FLOOR_TOKENS,
  evaluateCompactionFoldReuse,
  findAcpCommonHistoryPrefix,
  hasFreshCompactionSummary,
  isCompactionSummaryMessage,
  matchAcpHistoryPrefix,
  stripVolatileAcpSystemText,
  stripVolatileReminderClockLines,
  summarizeOpenAIMessageForHistory
} from './acpHistoryMatch.ts';

let assertions = 0;
function check(condition, message) {
  assertions++;
  assert.ok(condition, message);
}
function eq(actual, expected, message) {
  assertions++;
  assert.deepEqual(actual, expected, message);
}

const sha = (text) => createHash('sha256').update(text).digest('hex');
const msg = ({ role = 'user', text = '', digest, toolCallIds, toolCallNames, toolCallId }) => ({
  role,
  text,
  digest: digest ?? sha(`${role}:${text}:${JSON.stringify(toolCallIds ?? null)}:${JSON.stringify(toolCallNames ?? null)}:${toolCallId ?? ''}`),
  ...(toolCallIds ? { toolCallIds } : {}),
  ...(toolCallNames ? { toolCallNames } : {}),
  ...(toolCallId !== undefined ? { toolCallId } : {})
});

// ---------------------------------------------------------------------------
// 1. stripVolatileAcpSystemText
// ---------------------------------------------------------------------------
{
  const sysA = [
    'x-anthropic-billing-header: cc_version=2.0.1; cc_entrypoint=cli;',
    'You are a careful coding agent.',
    'Current date: 2025-01-01',
    'Current date and time: Wednesday, 2025-01-01 10:00:00 UTC',
    "Today's date is 2025-01-01.",
    'The current date is 2025-01-01.',
    'Conversation started: 2025-01-01T10:00:00Z',
    'The current local time is: 10:00:00 UTC',
    'You are powered by the model claude-sonnet-4-20250514.',
    'Assistant knowledge cutoff is 2025-03-01.',
    'Release date: 2025-12-31 is a real project fact and must stay.',
    'The deadline is 2025-12-31.',
    '',
    '',
    'Always verify changes with tests.'
  ].join('\n');

  const sysB = [
    'x-anthropic-billing-header: cc_version=2.1.0; cc_entrypoint=desktop;',
    'You are a careful coding agent.',
    'Current date: 2026-06-15',
    'Current date and time: Monday, 2026-06-15 23:59:59 UTC',
    "Today's date is 2026-06-15.",
    'The current date is 2026-06-15.',
    'Conversation started: 2026-06-15T23:59:59Z',
    'The current local time is: 23:59:59 UTC',
    'You are powered by the model named Opus 4.1. The exact model ID is claude-opus-4-1-20250805.',
    'Assistant knowledge cutoff is 2026-01-01.',
    'Release date: 2025-12-31 is a real project fact and must stay.',
    'The deadline is 2025-12-31.',
    '',
    '',
    'Always verify changes with tests.'
  ].join('\n');

  const strippedA = stripVolatileAcpSystemText(sysA);
  const strippedB = stripVolatileAcpSystemText(sysB);
  eq(strippedA, strippedB, 'system stripping yields identical text across clock tick + model switch');
  eq(sha(strippedA), sha(strippedB), 'stable system digest identical across clock tick + model switch');
  check(strippedA.includes('You are a careful coding agent.'), 'ordinary instruction preserved');
  check(strippedA.includes('Release date: 2025-12-31'), 'ordinary date-like fact preserved');
  check(strippedA.includes('The deadline is 2025-12-31.'), 'ordinary date sentence preserved');
  check(strippedA.includes('Always verify changes with tests.'), 'trailing instruction preserved');
  check(!/x-anthropic-billing-header/i.test(strippedA), 'billing header removed');
  check(!/Current date:/i.test(strippedA), 'Current date line removed');
  check(!/Current date and time:/i.test(strippedA), 'Current date and time line removed');
  check(!/Today's date is/i.test(strippedA), 'Today date line removed');
  check(!/The current date is/i.test(strippedA), 'The current date line removed');
  check(!/Conversation started:/i.test(strippedA), 'Conversation started line removed');
  check(!/The current local time is/i.test(strippedA), 'local time line removed');
  check(!/You are powered by the model/i.test(strippedA), 'model banner removed');
  check(!/Assistant knowledge cutoff is/i.test(strippedA), 'knowledge cutoff removed');
  check(!/\n{3,}/.test(strippedA), 'repeated blank lines normalized');
  eq(stripVolatileAcpSystemText(''), '', 'empty system text stays empty');
}

// ---------------------------------------------------------------------------
// 2. stripVolatileReminderClockLines (closed blocks only, linear scan)
// ---------------------------------------------------------------------------
{
  const input = [
    'User text outside mentions Current date: 2025-01-01 and must stay untouched.',
    '<system-reminder>',
    'Current date: 2025-01-01',
    'Keep this reminder note.',
    '</system-reminder>',
    'More outside time: The current local time is: 10:00:00 UTC'
  ].join('\n');
  const stripped = stripVolatileReminderClockLines(input);
  check(
    !stripped.split('\n').some((line) => line.trim().startsWith('Current date:')),
    'clock line inside closed system-reminder removed'
  );
  check(
    stripped.includes('User text outside mentions Current date: 2025-01-01'),
    'clock-like text outside system-reminder preserved'
  );
  check(
    stripped.includes('More outside time: The current local time is: 10:00:00 UTC'),
    'local time text outside system-reminder preserved'
  );
  check(stripped.includes('Keep this reminder note.'), 'ordinary reminder content preserved');
  check(stripped.includes('<system-reminder>'), 'reminder open tag preserved');
  check(stripped.includes('</system-reminder>'), 'reminder close tag preserved');

  const tickA = '<system-reminder>\nCurrent date: 2025-01-01\n</system-reminder>\nDo work';
  const tickB = '<system-reminder>\nCurrent date: 2026-02-02\n</system-reminder>\nDo work';
  eq(
    stripVolatileReminderClockLines(tickA),
    stripVolatileReminderClockLines(tickB),
    'clock drift inside reminder normalizes to same text'
  );

  // Unclosed tag: no backtracking blowup, remainder left untouched.
  const unclosed = `<system-reminder>\nCurrent date: 2025-01-01\n${'x'.repeat(120_000)}`;
  const started = Date.now();
  const unclosedOut = stripVolatileReminderClockLines(unclosed);
  const elapsed = Date.now() - started;
  eq(unclosedOut, unclosed, 'unclosed system-reminder left untouched');
  check(elapsed < 1000, `unclosed system-reminder scan stays linear (${elapsed}ms)`);

  const closedThenUnclosed =
    '<system-reminder>\nCurrent date: 2025-01-01\n</system-reminder>TAIL<system-reminder>Current date: 2026-01-01';
  const mixedOut = stripVolatileReminderClockLines(closedThenUnclosed);
  check(!mixedOut.includes('Current date: 2025-01-01'), 'closed block before trailing unclosed block processed');
  check(mixedOut.includes(`<system-reminder>Current date: 2026-01-01`), 'trailing unclosed block untouched');
}

// ---------------------------------------------------------------------------
// 3. summarizeOpenAIMessageForHistory
// ---------------------------------------------------------------------------
{
  const user = summarizeOpenAIMessageForHistory(
    {
      role: 'user',
      content: [
        { type: 'text', text: 'hello ' },
        { type: 'text', text: 'world' },
        '!'
      ]
    },
    'digest-user'
  );
  eq(user, { role: 'user', text: 'hello world!', digest: 'digest-user' }, 'user string/text parts flattened');

  const plain = summarizeOpenAIMessageForHistory({ role: 'system', content: 'rules' }, 'digest-sys');
  eq(plain, { role: 'system', text: 'rules', digest: 'digest-sys' }, 'string content summarized');

  const assistant = summarizeOpenAIMessageForHistory(
    {
      role: 'assistant',
      content: 'checking files',
      tool_calls: [
        { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } },
        { id: 'call_2', type: 'function', function: { name: 'write_file', arguments: '{"path":"b"}' } }
      ]
    },
    'digest-assistant'
  );
  eq(assistant.role, 'assistant', 'assistant role extracted');
  eq(assistant.text, 'checking files', 'assistant text extracted');
  eq(assistant.digest, 'digest-assistant', 'assistant digest preserved');
  eq(assistant.toolCallIds, ['call_1', 'call_2'], 'assistant tool call ids extracted');
  eq(assistant.toolCallNames, ['read_file', 'write_file'], 'assistant tool call names extracted');

  const tool = summarizeOpenAIMessageForHistory(
    { role: 'tool', tool_call_id: 'call_1', content: 'file contents' },
    'digest-tool'
  );
  eq(tool, { role: 'tool', text: 'file contents', digest: 'digest-tool', toolCallId: 'call_1' }, 'tool message summarized');

  const nonAssistantCalls = summarizeOpenAIMessageForHistory(
    { role: 'user', content: 'hi', tool_calls: [{ id: 'x', function: { name: 'ignored' } }] },
    'digest-u'
  );
  check(nonAssistantCalls.toolCallIds === undefined, 'tool_calls ignored for non-assistant');
}

// ---------------------------------------------------------------------------
// 4. matchAcpHistoryPrefix — exact, tolerant, compacted fold, null
// ---------------------------------------------------------------------------
{
  // Empty expected.
  eq(
    matchAcpHistoryPrefix([], [msg({ role: 'user', text: 'anything' })]),
    { kind: 'exact', matchedCount: 0 },
    'empty expected matches exactly with count 0'
  );
  eq(
    matchAcpHistoryPrefix([], []),
    { kind: 'exact', matchedCount: 0 },
    'empty expected/incoming exact 0'
  );

  // Exact prefix.
  const e1 = msg({ role: 'user', text: 'first' });
  const e2 = msg({ role: 'assistant', text: 'second' });
  const e3 = msg({ role: 'user', text: 'third' });
  eq(
    matchAcpHistoryPrefix([e1, e2], [e1, e2, e3]),
    { kind: 'exact', matchedCount: 2 },
    'exact digest prefix returns expected length'
  );
  eq(
    matchAcpHistoryPrefix([e1, e2, e3], [e1, e2]),
    { kind: null, matchedCount: 0 },
    'longer expected than incoming is not exact'
  );
}

// Canonicalized assistant tool_calls.
{
  const expected = msg({
    role: 'assistant',
    text: 'I will read it',
    digest: 'assistant-raw-args',
    toolCallIds: ['call_a'],
    toolCallNames: ['read_file']
  });
  const incoming = msg({
    role: 'assistant',
    text: '  I will read it  ',
    digest: 'assistant-canonical-args',
    toolCallIds: ['call_a'],
    toolCallNames: ['read_file']
  });
  const res = matchAcpHistoryPrefix([expected], [incoming]);
  eq(res.kind, 'tolerant', 'canonicalized assistant tool_calls tolerated');
  eq(res.matchedCount, 1, 'canonicalized assistant match count');
  check(Boolean(res.reason), 'canonicalized assistant gives reason');

  const nameChanged = { ...incoming, toolCallNames: ['write_file'], digest: 'different-name' };
  eq(
    matchAcpHistoryPrefix([expected], [nameChanged]),
    { kind: null, matchedCount: 0 },
    'assistant tool name change rejected'
  );

  const idChanged = { ...incoming, toolCallIds: ['call_b'], digest: 'different-id' };
  eq(
    matchAcpHistoryPrefix([expected], [idChanged]),
    { kind: null, matchedCount: 0 },
    'assistant tool id change rejected'
  );

  const textChanged = { ...incoming, text: 'I will delete it', digest: 'different-text' };
  eq(
    matchAcpHistoryPrefix([expected], [textChanged]),
    { kind: null, matchedCount: 0 },
    'assistant reply text change rejected'
  );

  const missingNames = { role: 'assistant', text: 'I will read it', digest: 'no-names', toolCallIds: ['call_a'] };
  eq(
    matchAcpHistoryPrefix([expected], [missingNames]),
    { kind: null, matchedCount: 0 },
    'assistant toolCallNames mismatch rejected'
  );
}

// Collapsed older tool output.
{
  const longOutput = 'FILE: src/app.ts\n' + 'const line = 1;\n'.repeat(400);
  const expected = msg({
    role: 'tool',
    text: longOutput,
    digest: 'tool-long',
    toolCallId: 'call_tt'
  });

  const truncatedMarker = msg({
    role: 'tool',
    text: 'FILE: src/app.ts\n[... truncated 6000 chars ...]',
    digest: 'tool-short-marker',
    toolCallId: 'call_tt'
  });
  const markerRes = matchAcpHistoryPrefix([expected], [truncatedMarker]);
  eq(markerRes.kind, 'tolerant', 'collapsed tool output with marker tolerated');
  eq(markerRes.matchedCount, 1, 'collapsed tool output match count');

  const shortMarkerReplacement = msg({
    role: 'tool',
    text: '[output omitted]',
    digest: 'tool-marker-only',
    toolCallId: 'call_tt'
  });
  check(
    matchAcpHistoryPrefix([expected], [shortMarkerReplacement]).kind === 'tolerant',
    'short marker replacement tolerated'
  );

  const markerWithCount = msg({
    role: 'tool',
    text: 'FILE: src/app.ts\n... 6000 chars omitted ...',
    digest: 'tool-marker-count',
    toolCallId: 'call_tt'
  });
  check(
    matchAcpHistoryPrefix([expected], [markerWithCount]).kind === 'tolerant',
    'collapsed tool output marker with count still matches retained leading content'
  );

  const first64 = msg({
    role: 'tool',
    text: longOutput.slice(0, 80),
    digest: 'tool-first64',
    toolCallId: 'call_tt'
  });
  check(
    matchAcpHistoryPrefix([expected], [first64]).kind === 'tolerant',
    'tool output keeping first >=64 chars tolerated without marker'
  );

  const wrongId = msg({
    role: 'tool',
    text: 'FILE: src/app.ts\n[... truncated 6000 chars ...]',
    digest: 'tool-wrong-id',
    toolCallId: 'call_other'
  });
  eq(
    matchAcpHistoryPrefix([expected], [wrongId]),
    { kind: null, matchedCount: 0 },
    'collapsed tool output with different toolCallId rejected'
  );

  const unrelated = msg({
    role: 'tool',
    text: 'completely unrelated output that is shorter',
    digest: 'tool-unrelated',
    toolCallId: 'call_tt'
  });
  eq(
    matchAcpHistoryPrefix([expected], [unrelated]),
    { kind: null, matchedCount: 0 },
    'unrelated shorter tool output rejected'
  );

  const longer = msg({
    role: 'tool',
    text: longOutput + ' extra',
    digest: 'tool-longer',
    toolCallId: 'call_tt'
  });
  eq(
    matchAcpHistoryPrefix([expected], [longer]),
    { kind: null, matchedCount: 0 },
    'longer tool output is not collapse'
  );
}

// Ephemeral system reminders / clock drift.
{
  const expected = msg({
    role: 'user',
    text: 'Please fix the failing test.\n<system-reminder>\nCurrent date: 2025-01-01\n</system-reminder>',
    digest: 'user-with-reminder-old'
  });
  const incoming = msg({
    role: 'user',
    text: 'Please fix the failing test.\n<system-reminder>\nCurrent date: 2025-02-02\n</system-reminder>',
    digest: 'user-with-reminder-new'
  });
  eq(
    matchAcpHistoryPrefix([expected], [incoming]).kind,
    'tolerant',
    'ephemeral reminder clock drift tolerated'
  );

  const addedReminder = msg({
    role: 'user',
    text: 'Please fix the failing test.\n<system-reminder>session note</system-reminder>',
    digest: 'user-with-added-reminder'
  });
  const withoutReminder = msg({
    role: 'user',
    text: 'Please fix the failing test.',
    digest: 'user-no-reminder'
  });
  eq(
    matchAcpHistoryPrefix([withoutReminder], [addedReminder]).kind,
    'tolerant',
    'added system reminder tolerated'
  );
  eq(
    matchAcpHistoryPrefix([addedReminder], [withoutReminder]).kind,
    'tolerant',
    'removed system reminder tolerated'
  );

  const reminderOnlyOld = msg({
    role: 'system',
    text: '<system-reminder>old ephemeral note</system-reminder>',
    digest: 'reminder-only-old'
  });
  const reminderOnlyNew = msg({
    role: 'system',
    text: '<system_message>new ephemeral note</system_message>',
    digest: 'reminder-only-new'
  });
  eq(
    matchAcpHistoryPrefix([reminderOnlyOld], [reminderOnlyNew]).kind,
    'tolerant',
    'both strictly reminder-only messages tolerated'
  );

  const changedTask = msg({
    role: 'user',
    text: 'Please delete production data.\n<system-reminder>\nCurrent date: 2025-02-02\n</system-reminder>',
    digest: 'user-changed-task-with-reminder'
  });
  eq(
    matchAcpHistoryPrefix([expected], [changedTask]),
    { kind: null, matchedCount: 0 },
    'changed user task text rejected even with reminder'
  );
  eq(
    matchAcpHistoryPrefix(
      [msg({ role: 'user', text: 'Task A', digest: 'task-a' })],
      [msg({ role: 'user', text: 'Task B', digest: 'task-b' })]
    ),
    { kind: null, matchedCount: 0 },
    'changed ordinary user prompt rejected'
  );
}

// Fresh compaction summary + retained tail.
{
  const u1 = msg({ role: 'user', text: 'old question 1' });
  const a1 = msg({ role: 'assistant', text: 'old answer 1' });
  const u2 = msg({ role: 'user', text: 'recent question' });
  const a2 = msg({ role: 'assistant', text: 'recent answer' });
  const u3 = msg({ role: 'user', text: 'new question after compaction' });

  const summary = msg({
    role: 'user',
    text: '[CONTEXT COMPACTION] Summary of earlier conversation: did work.',
    digest: 'fresh-summary-digest'
  });
  const foldRes = matchAcpHistoryPrefix([u1, a1, u2, a2], [summary, u2, a2, u3]);
  eq(foldRes, { kind: 'compacted_fold', matchedCount: 3, reason: 'client_compaction_fold' }, 'fresh compaction summary + retained tail folds');

  const summary2 = msg({
    role: 'system',
    text: 'Another language model started to solve this problem and left a summary.',
    digest: 'fresh-summary-2'
  });
  eq(
    matchAcpHistoryPrefix([u1, a1, u2, a2], [summary2, u2, a2]).kind,
    'compacted_fold',
    'alternate compaction summary marker detected'
  );

  const summary3 = msg({
    role: 'user',
    text: '<compaction_summary>compact text</compaction_summary>',
    digest: 'fresh-summary-3'
  });
  eq(
    matchAcpHistoryPrefix([u1, a1, u2, a2], [summary3, u2, a2]).matchedCount,
    3,
    'xml compaction summary marker folds with exact count'
  );

  // Non-fresh summary (already present in expected) must not fold again.
  const nonFreshExpected = [summary, u2, a2, u3];
  const nonFreshIncoming = [summary, u2, a2, msg({ role: 'user', text: 'different latest' })];
  eq(
    matchAcpHistoryPrefix(nonFreshExpected, nonFreshIncoming),
    { kind: null, matchedCount: 0 },
    'already seen compaction summary is not treated as fresh fold'
  );

  // Fresh summary but tail diverged.
  eq(
    matchAcpHistoryPrefix(
      [u1, a1, u2, a2],
      [summary, msg({ role: 'user', text: 'unrelated x' }), msg({ role: 'assistant', text: 'unrelated y' })]
    ),
    { kind: null, matchedCount: 0 },
    'fresh compaction summary with diverged tail rejected'
  );

  // Fresh summary with no retained tail.
  eq(
    matchAcpHistoryPrefix([u1, a1, u2, a2], [summary]),
    { kind: null, matchedCount: 0 },
    'fresh compaction summary with empty retained tail rejected'
  );
}

// Volatile system/developer text tolerance.
{
  const sysOld = msg({
    role: 'system',
    text: 'x-anthropic-billing-header: plan=max\nCurrent Date: 2026-12-26 10:00\nYou are a helpful coding assistant.',
    digest: 'sys-old'
  });
  const sysNew = msg({
    role: 'system',
    text: 'x-anthropic-billing-header: plan=pro\nCurrent Date: 2026-12-26 10:05\nYou are a helpful coding assistant.',
    digest: 'sys-new'
  });
  const sysTol = matchAcpHistoryPrefix([sysOld], [sysNew]);
  eq(sysTol.kind, 'tolerant', 'volatile-only system header/clock change tolerated');
  eq(sysTol.matchedCount, 1, 'volatile system match count');
  check(String(sysTol.reason).includes('volatile_system_text'), 'volatile system reason reported');

  const sysReal = msg({
    role: 'system',
    text: 'x-anthropic-billing-header: plan=pro\nCurrent Date: 2026-12-26 10:05\nYou are a strict SQL reviewer.',
    digest: 'sys-real'
  });
  eq(
    matchAcpHistoryPrefix([sysOld], [sysReal]),
    { kind: null, matchedCount: 0 },
    'non-volatile system instruction change rejected'
  );

  const devOld = msg({
    role: 'developer',
    text: 'Current Date: 2026-12-26 10:00\nAlways answer concisely.',
    digest: 'dev-old'
  });
  const devNew = msg({
    role: 'developer',
    text: 'x-anthropic-billing-header: plan=pro\nCurrent Date: 2026-12-26 10:05\nAlways answer concisely.',
    digest: 'dev-new'
  });
  eq(
    matchAcpHistoryPrefix([devOld], [devNew]).kind,
    'tolerant',
    'volatile-only developer header/clock change tolerated'
  );
  eq(
    matchAcpHistoryPrefix(
      [devOld],
      [msg({ role: 'developer', text: 'Always answer verbosely.', digest: 'dev-real' })]
    ),
    { kind: null, matchedCount: 0 },
    'non-volatile developer instruction change rejected'
  );
}

// Genuine edit / branch divergence.
{
  const expected = [
    msg({ role: 'user', text: 'original task' }),
    msg({ role: 'assistant', text: 'original reply' }),
    msg({ role: 'user', text: 'follow up' })
  ];
  const edited = [
    msg({ role: 'user', text: 'edited task' }),
    msg({ role: 'assistant', text: 'original reply' }),
    msg({ role: 'user', text: 'follow up' })
  ];
  eq(
    matchAcpHistoryPrefix(expected, edited),
    { kind: null, matchedCount: 0 },
    'edited first history message diverges'
  );

  const branch = [
    msg({ role: 'user', text: 'original task' }),
    msg({ role: 'assistant', text: 'branch reply' }),
    msg({ role: 'user', text: 'follow up' })
  ];
  eq(
    matchAcpHistoryPrefix(expected, branch),
    { kind: null, matchedCount: 0 },
    'branch divergence in assistant reply rejected'
  );

  const roleDiverge = [
    msg({ role: 'assistant', text: 'original task' }),
    msg({ role: 'assistant', text: 'original reply' }),
    msg({ role: 'user', text: 'follow up' })
  ];
  eq(
    matchAcpHistoryPrefix(expected, roleDiverge),
    { kind: null, matchedCount: 0 },
    'role divergence rejected even if text looks identical'
  );
}

// isCompactionSummaryMessage negatives.
{
  check(
    isCompactionSummaryMessage({ role: 'user', text: 'Summary of earlier conversation: ...' }),
    'summary marker recognized'
  );
  check(
    isCompactionSummaryMessage({ role: 'user', text: '[CONTEXT COMPACTION] ...' }),
    'context compaction marker recognized'
  );
  check(
    !isCompactionSummaryMessage({ role: 'user', text: 'ordinary user request' }),
    'ordinary message is not compaction summary'
  );
  check(!isCompactionSummaryMessage({ role: 'user', text: '' }), 'empty message is not compaction summary');
}

// ---------------------------------------------------------------------------
// 5. evaluateCompactionFoldReuse
// ---------------------------------------------------------------------------
{
  eq(DEFAULT_FOLD_SHRUNK_FLOOR_TOKENS, 65_536, 'default shrunk floor constant');

  // ok: under floor and under 50% even if transcript is much smaller.
  eq(
    evaluateCompactionFoldReuse({
      sessionContextTokens: 50_000,
      modelWindowTokens: 200_000,
      foldedTranscriptTokens: 10_000,
      currentTurnSeq: 3
    }),
    { allowReuse: true, reason: 'ok' },
    'small session under floor allows reuse'
  );

  // ok: above floor but fold is not a >50% shrink.
  eq(
    evaluateCompactionFoldReuse({
      sessionContextTokens: 100_000,
      modelWindowTokens: 1_048_576,
      foldedTranscriptTokens: 60_000,
      currentTurnSeq: 3
    }),
    { allowReuse: true, reason: 'ok' },
    'above-floor session with modest fold allows reuse'
  );

  // fold_overfull: half or more of model window used (>= boundary).
  eq(
    evaluateCompactionFoldReuse({
      sessionContextTokens: 100_000,
      modelWindowTokens: 200_000,
      foldedTranscriptTokens: 10_000,
      currentTurnSeq: 3
    }),
    { allowReuse: false, reason: 'fold_overfull' },
    'session at half model window is overfull'
  );
  eq(
    evaluateCompactionFoldReuse({
      sessionContextTokens: 120_000,
      modelWindowTokens: 200_000,
      foldedTranscriptTokens: 80_000,
      lastFoldReusedAtTurn: 3,
      currentTurnSeq: 3
    }),
    { allowReuse: false, reason: 'fold_overfull' },
    'overfull takes precedence over looping and shrunk'
  );

  // fold_looping: within <=2 turns of previous reuse.
  eq(
    evaluateCompactionFoldReuse({
      sessionContextTokens: 50_000,
      modelWindowTokens: 200_000,
      foldedTranscriptTokens: 50_000,
      lastFoldReusedAtTurn: 7,
      currentTurnSeq: 8
    }),
    { allowReuse: false, reason: 'fold_looping' },
    'consecutive turn reuse is looping'
  );
  eq(
    evaluateCompactionFoldReuse({
      sessionContextTokens: 50_000,
      modelWindowTokens: 200_000,
      foldedTranscriptTokens: 50_000,
      lastFoldReusedAtTurn: 7,
      currentTurnSeq: 9
    }),
    { allowReuse: false, reason: 'fold_looping' },
    'reuse two turns later is still looping boundary'
  );
  eq(
    evaluateCompactionFoldReuse({
      sessionContextTokens: 50_000,
      modelWindowTokens: 200_000,
      foldedTranscriptTokens: 50_000,
      lastFoldReusedAtTurn: 7,
      currentTurnSeq: 10
    }),
    { allowReuse: true, reason: 'ok' },
    'reuse after cooldown (diff 3) allowed'
  );

  // fold_shrunk: above floor and fold is strictly < 50% of live context.
  eq(
    evaluateCompactionFoldReuse({
      sessionContextTokens: 65_536,
      modelWindowTokens: 1_048_576,
      foldedTranscriptTokens: 10_000,
      currentTurnSeq: 3
    }),
    { allowReuse: false, reason: 'fold_shrunk' },
    'session at floor with >50% shrink is rejected'
  );
  eq(
    evaluateCompactionFoldReuse({
      sessionContextTokens: 65_536,
      modelWindowTokens: 1_048_576,
      foldedTranscriptTokens: 32_768,
      currentTurnSeq: 3
    }),
    { allowReuse: true, reason: 'ok' },
    'exact 50% fold is not shrunk boundary'
  );
  eq(
    evaluateCompactionFoldReuse({
      sessionContextTokens: 100_000,
      modelWindowTokens: 1_048_576,
      foldedTranscriptTokens: 49_999,
      currentTurnSeq: 3
    }),
    { allowReuse: false, reason: 'fold_shrunk' },
    'above floor with shrunk fold rejected'
  );
  eq(
    evaluateCompactionFoldReuse({
      sessionContextTokens: 65_535,
      modelWindowTokens: 1_048_576,
      foldedTranscriptTokens: 1_000,
      currentTurnSeq: 3
    }),
    { allowReuse: true, reason: 'ok' },
    'below default floor never triggers fold_shrunk'
  );
  eq(
    evaluateCompactionFoldReuse({
      sessionContextTokens: 20_000,
      modelWindowTokens: 1_048_576,
      foldedTranscriptTokens: 1_000,
      currentTurnSeq: 3,
      shrunkFloorTokens: 20_000
    }),
    { allowReuse: false, reason: 'fold_shrunk' },
    'custom shrunkFloorTokens is respected'
  );
  eq(
    evaluateCompactionFoldReuse({
      sessionContextTokens: 100_000,
      modelWindowTokens: 0,
      foldedTranscriptTokens: 60_000,
      currentTurnSeq: 3
    }),
    { allowReuse: true, reason: 'ok' },
    'unknown model window does not trigger overfull'
  );
}

// ---------------------------------------------------------------------------
// 8. findAcpCommonHistoryPrefix / hasFreshCompactionSummary
// ---------------------------------------------------------------------------
{
  const u1 = msg({ role: 'user', text: 'first' });
  const a1 = msg({ role: 'assistant', text: 'reply' });
  const u2 = msg({ role: 'user', text: 'second' });

  const exact = findAcpCommonHistoryPrefix([u1, a1], [u1, a1, u2]);
  eq(exact, { commonCount: 2, kind: 'exact', reasons: [] }, 'exact common prefix');

  const tolerantExpected = [
    msg({
      role: 'user',
      text: 'hi <system-reminder>Current date: 2025-01-01</system-reminder>',
      digest: 'digest-tol-1'
    }),
    a1
  ];
  const tolerantIncoming = [
    msg({
      role: 'user',
      text: 'hi <system-reminder>Current date: 2026-06-15</system-reminder>',
      digest: 'digest-tol-2'
    }),
    a1,
    u2
  ];
  const tolerant = findAcpCommonHistoryPrefix(tolerantExpected, tolerantIncoming);
  eq(tolerant.commonCount, 2, 'tolerant prefix counts matched elements');
  eq(tolerant.kind, 'tolerant', 'tolerant prefix kind');
  eq(tolerant.reasons, ['ephemeral_reminder'], 'tolerant prefix records deduped reason');

  const b0 = msg({ role: 'user', text: 'same-0' });
  const b1 = msg({ role: 'assistant', text: 'same-1' });
  const c0 = msg({ role: 'user', text: 'same-0' });
  const c1 = msg({ role: 'assistant', text: 'same-1' });
  const c2 = msg({ role: 'user', text: 'diverged' });
  const partial = findAcpCommonHistoryPrefix([b0, b1, msg({ role: 'user', text: 'tail' })], [c0, c1, c2]);
  eq(partial, { commonCount: 2, kind: 'exact', reasons: [] }, 'partial divergence stops at mismatch');

  const capped = findAcpCommonHistoryPrefix([u1, a1], [u1, a1, u2], 1);
  eq(capped, { commonCount: 1, kind: 'exact', reasons: [] }, 'maxLen caps common prefix');

  const zeroCap = findAcpCommonHistoryPrefix([u1], [u1], 0);
  eq(zeroCap, { commonCount: 0, kind: null, reasons: [] }, 'maxLen=0 yields empty prefix');

  const empty = findAcpCommonHistoryPrefix([], [u1]);
  eq(empty, { commonCount: 0, kind: null, reasons: [] }, 'empty expected yields empty prefix');
  eq(
    findAcpCommonHistoryPrefix([u1], []),
    { commonCount: 0, kind: null, reasons: [] },
    'empty incoming yields empty prefix'
  );

  const summary = msg({
    role: 'user',
    text: '<compaction_summary>summary of earlier conversation</compaction_summary>'
  });
  check(
    hasFreshCompactionSummary([u1, a1], [summary, u2]),
    'fresh compaction summary detected'
  );
  check(
    !hasFreshCompactionSummary([summary, u1], [summary, u2]),
    'already-present compaction summary is not fresh'
  );
  check(
    !hasFreshCompactionSummary([u1, a1], [u1, u2]),
    'no compaction summary is not fresh'
  );
}

console.log(`acpHistoryMatch.selfcheck: ${assertions} assertions passed`);
