#!/usr/bin/env node
/**
 * acpToolDefer.selfcheck — gate for the >180s ACP client tool deferral state
 * machine (`acpToolDefer`), the own-session spilled-output read allowance in
 * the generated `tool-gate.cjs` (`acpWorkspace`), and the narrowly-scoped
 * `setExtraToolCallAllowed` permission hook on `AcpStdioClient` (`acpClient`).
 *
 * Why: a long-running client tool must coalesce repeat polling calls instead of
 * re-executing, cap runaway self-polling, and deliver late results; the tool
 * gate must permit ONLY own-conversation spilled `output.txt` reads without
 * weakening deny-all-builtins or symlink/path-traversal protections.
 *
 * Run: node --import ./node_modules/tsx/dist/loader.mjs apps/desktop/src/main/agent/acp/acpToolDefer.selfcheck.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ACP_SELF_POLL_GAVE_UP_NOTE,
  DEFAULT_ACP_MCP_CALL_DEADLINE_MS,
  DEFAULT_ACP_SELF_POLL_IDLE_TIMEOUT_MS,
  DEFAULT_ACP_SELF_POLL_LIMIT,
  buildAcpLateToolResultsPrompt,
  buildAcpStillRunningMessage,
  canonicalToolArgsKey,
  createAcpDeferredCallTracker
} from './acpToolDefer.ts';
import { buildAcpToolGateScript } from './acpWorkspace.ts';
import { AcpStdioClient } from './acpClient.ts';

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
// 1. Constants + canonicalToolArgsKey
// ---------------------------------------------------------------------------
eq(DEFAULT_ACP_MCP_CALL_DEADLINE_MS, 150_000, 'default MCP call deadline');
eq(DEFAULT_ACP_SELF_POLL_LIMIT, 8, 'default self poll limit');
eq(DEFAULT_ACP_SELF_POLL_IDLE_TIMEOUT_MS, 20 * 60 * 1000, 'default idle timeout');
check(
  typeof ACP_SELF_POLL_GAVE_UP_NOTE === 'string' &&
    ACP_SELF_POLL_GAVE_UP_NOTE.includes('gave up waiting'),
  'gave-up note text'
);

eq(canonicalToolArgsKey({ b: 2, a: 1 }), canonicalToolArgsKey({ a: 1, b: 2 }), 'key order invariant');
eq(
  canonicalToolArgsKey({
    outer: { z: 1, a: [{ y: 2, x: 1 }, null] },
    flag: true
  }),
  canonicalToolArgsKey({
    flag: true,
    outer: { a: [{ x: 1, y: 2 }, null], z: 1 }
  }),
  'nested objects/arrays key order invariant'
);
eq(
  canonicalToolArgsKey([1, 2, { b: 1, a: 2 }]),
  canonicalToolArgsKey([1, 2, { a: 2, b: 1 }]),
  'array nested object canonicalization'
);
check(
  canonicalToolArgsKey([1, 2]) !== canonicalToolArgsKey([2, 1]),
  'array order is significant'
);
eq(canonicalToolArgsKey(null), 'null', 'null key');
eq(canonicalToolArgsKey(undefined), 'undefined', 'undefined key');
eq(canonicalToolArgsKey(42), '42', 'number key');
eq(canonicalToolArgsKey('hello'), '"hello"', 'string key');
eq(canonicalToolArgsKey(true), 'true', 'boolean key');

const sharedObject = { b: 1, a: 2 };
eq(
  canonicalToolArgsKey({ left: sharedObject, right: sharedObject }),
  canonicalToolArgsKey({ right: { a: 2, b: 1 }, left: { a: 2, b: 1 } }),
  'shared non-circular references canonicalize consistently'
);

const circular = { name: 'root' };
circular.self = circular;
const circularKey1 = canonicalToolArgsKey(circular);
const circularKey2 = canonicalToolArgsKey(circular);
check(
  typeof circularKey1 === 'string' && circularKey1.includes('[Circular]'),
  'circular reference has safe fallback marker'
);
eq(circularKey1, circularKey2, 'circular fallback is deterministic');
const circularArray = [];
circularArray.push(circularArray);
check(
  typeof canonicalToolArgsKey(circularArray) === 'string',
  'circular array serializes without throwing'
);

// ---------------------------------------------------------------------------
// 2. Messages + prompt builder
// ---------------------------------------------------------------------------
eq(
  buildAcpStillRunningMessage('run_python'),
  'run_python is still running in the client; no result yet. To keep waiting, call run_python again with exactly the same arguments. That waits for this run and does not start it twice.',
  'still-running message exact text'
);

const latePrompt = buildAcpLateToolResultsPrompt([
  {
    callId: 'call-late-1',
    toolName: 'render_video',
    result: {
      content: [
        { type: 'text', text: 'video ready ' },
        { type: 'text', text: 'at /tmp/v.mp4' }
      ]
    }
  },
  {
    callId: 'call-late-2',
    toolName: 'fetch_url',
    result: {
      content: [{ type: 'text', text: 'timeout' }],
      isError: true
    }
  }
]);
for (const expected of [
  'render_video',
  'call-late-1',
  'video ready at /tmp/v.mp4',
  'fetch_url',
  'call-late-2',
  'timeout',
  '[error]'
]) {
  check(latePrompt.includes(expected), `late prompt includes ${expected}`);
}
check(
  latePrompt.endsWith('Continue from the tool result(s) above and complete the user request.'),
  'late prompt continuation instruction'
);

// ---------------------------------------------------------------------------
// 3. AcpDeferredCallTracker — normal call, defer, repeat, expiry, delivery
// ---------------------------------------------------------------------------
const normalTracker = createAcpDeferredCallTracker();
const normalRecord = normalTracker.registerCall({
  callId: 'call-normal',
  bridgeCallId: 'bridge-normal',
  toolName: 'echo',
  args: { b: 2, a: 1 }
});
eq(normalRecord.deferred, false, 'normal call not deferred');
eq(normalRecord.stillRunningCount, 0, 'normal call stillRunningCount 0');
eq(normalRecord.lateDelivered, false, 'normal call not lateDelivered');
eq(normalRecord.waiterBridgeCallIds, [], 'normal call no waiters');
eq(normalRecord.argsKey, canonicalToolArgsKey({ a: 1, b: 2 }), 'registered argsKey canonical');
eq(normalTracker.hasPendingDeferredCalls(), false, 'normal call not pending');
eq(
  normalTracker.deliverClientResult('call-normal', {
    content: [{ type: 'text', text: 'ok' }]
  }),
  { wasDeferred: false, alreadyDelivered: false, waiterBridgeCallIds: [] },
  'normal client result delivered inline'
);
eq(
  normalTracker.getCall('call-normal').result.content[0].text,
  'ok',
  'normal result stored'
);
eq(normalTracker.getUndeliveredDeferredCalls(), [], 'normal call not in undelivered');
eq(
  normalTracker.deliverClientResult('missing-call', {
    content: [{ type: 'text', text: 'x' }]
  }),
  { wasDeferred: false, alreadyDelivered: false, waiterBridgeCallIds: [] },
  'unknown call delivery is a no-op'
);

const tracker = createAcpDeferredCallTracker();
tracker.registerCall({
  callId: 'call-1',
  bridgeCallId: 'bridge-1',
  toolName: 'slow_tool',
  args: { b: 2, a: 1 }
});
const deferred = tracker.markDeferred('call-1');
eq(
  deferred,
  {
    callId: 'call-1',
    bridgeCallId: 'bridge-1',
    stillRunningCount: 1,
    message: buildAcpStillRunningMessage('slow_tool')
  },
  'markDeferred first notice'
);
eq(tracker.markDeferred('call-1'), null, 'second markDeferred returns null');
eq(tracker.markDeferred('missing-call'), null, 'markDeferred unknown call returns null');
eq(tracker.hasPendingDeferredCalls(), true, 'deferred call pending');
eq(
  tracker.getUndeliveredDeferredCalls().map((call) => call.callId),
  ['call-1'],
  'deferred call in undelivered list'
);
eq(tracker.getCall('call-1').deferred, true, 'call record deferred flag');
eq(tracker.getCall('nope'), undefined, 'getCall missing returns undefined');

const nowBase = 1_000_000;
eq(
  tracker.matchRepeatCall({
    bridgeCallId: 'bridge-repeat-1',
    toolName: 'slow_tool',
    args: { a: 1, b: 2 },
    now: nowBase,
    lastClientActivityAt: nowBase - 1000
  }),
  { action: 'wait', callId: 'call-1' },
  'repeat call with reordered args waits'
);
eq(
  tracker.getCall('call-1').waiterBridgeCallIds,
  ['bridge-repeat-1'],
  'waiter bridge call recorded'
);
tracker.matchRepeatCall({
  bridgeCallId: 'bridge-repeat-1',
  toolName: 'slow_tool',
  args: { b: 2, a: 1 },
  now: nowBase,
  lastClientActivityAt: nowBase - 1000
});
eq(
  tracker.getCall('call-1').waiterBridgeCallIds,
  ['bridge-repeat-1'],
  'duplicate waiter bridge call deduped'
);
eq(
  tracker.matchRepeatCall({
    bridgeCallId: 'bridge-other-tool',
    toolName: 'other_tool',
    args: { a: 1, b: 2 },
    now: nowBase,
    lastClientActivityAt: nowBase - 1000
  }),
  { action: 'none' },
  'repeat call different toolName does not match'
);
eq(
  tracker.matchRepeatCall({
    bridgeCallId: 'bridge-other-args',
    toolName: 'slow_tool',
    args: { a: 1, b: 3 },
    now: nowBase,
    lastClientActivityAt: nowBase - 1000
  }),
  { action: 'none' },
  'repeat call different args does not match'
);

const expired = tracker.expireWaiter('bridge-repeat-1');
eq(
  expired,
  {
    callId: 'call-1',
    stillRunningCount: 2,
    message: buildAcpStillRunningMessage('slow_tool')
  },
  'expireWaiter increments count and returns fresh message'
);
eq(tracker.getCall('call-1').waiterBridgeCallIds, [], 'expired waiter removed');
eq(tracker.expireWaiter('bridge-repeat-1'), null, 'expiring unknown waiter returns null');

eq(
  tracker.matchRepeatCall({
    bridgeCallId: 'bridge-repeat-2',
    toolName: 'slow_tool',
    args: { a: 1, b: 2 },
    now: nowBase + 10,
    lastClientActivityAt: nowBase
  }),
  { action: 'wait', callId: 'call-1' },
  'repeat call waits again before late result'
);
const lateResult = { content: [{ type: 'text', text: 'late-ok' }] };
eq(
  tracker.deliverClientResult('call-1', lateResult),
  {
    wasDeferred: true,
    alreadyDelivered: false,
    waiterBridgeCallIds: ['bridge-repeat-2']
  },
  'late result drains waiter bridge ids'
);
eq(tracker.getCall('call-1').lateDelivered, true, 'late delivery to waiter marks lateDelivered');
eq(tracker.getCall('call-1').waiterBridgeCallIds, [], 'waiters drained');
eq(tracker.hasPendingDeferredCalls(), false, 'no pending calls after delivery');
eq(tracker.getUndeliveredDeferredCalls(), [], 'no undelivered calls after delivery');
eq(
  tracker.deliverClientResult('call-1', lateResult),
  { wasDeferred: true, alreadyDelivered: true, waiterBridgeCallIds: [] },
  'second delivery reports alreadyDelivered'
);
eq(
  tracker.matchRepeatCall({
    bridgeCallId: 'bridge-repeat-3',
    toolName: 'slow_tool',
    args: { a: 1, b: 2 },
    now: nowBase + 20,
    lastClientActivityAt: nowBase + 20
  }),
  { action: 'none' },
  'already delivered deferred call not matched again'
);

// removeWaiter is silent (socket close / abort).
const removeTracker = createAcpDeferredCallTracker();
removeTracker.registerCall({
  callId: 'call-remove',
  bridgeCallId: 'bridge-remove',
  toolName: 'slow_tool',
  args: { x: 1 }
});
removeTracker.markDeferred('call-remove');
eq(
  removeTracker.matchRepeatCall({
    bridgeCallId: 'bridge-wait-remove',
    toolName: 'slow_tool',
    args: { x: 1 },
    now: nowBase,
    lastClientActivityAt: nowBase
  }),
  { action: 'wait', callId: 'call-remove' },
  'wait registered before removeWaiter'
);
const countBeforeRemove = removeTracker.getCall('call-remove').stillRunningCount;
removeTracker.removeWaiter('bridge-wait-remove');
eq(
  removeTracker.getCall('call-remove').stillRunningCount,
  countBeforeRemove,
  'removeWaiter does not increment stillRunningCount'
);
eq(
  removeTracker.getCall('call-remove').waiterBridgeCallIds,
  [],
  'removeWaiter removes waiter'
);
eq(removeTracker.expireWaiter('bridge-wait-remove'), null, 'removed waiter cannot expire');

// ---------------------------------------------------------------------------
// 4. Late result arriving BEFORE the next repeat poll -> deliver_now
// ---------------------------------------------------------------------------
const beforePollTracker = createAcpDeferredCallTracker();
beforePollTracker.registerCall({
  callId: 'call-before',
  bridgeCallId: 'bridge-before',
  toolName: 'slow_tool',
  args: { a: 1 }
});
beforePollTracker.markDeferred('call-before');
const readyBeforePoll = { content: [{ type: 'text', text: 'ready-before-poll' }] };
eq(
  beforePollTracker.deliverClientResult('call-before', readyBeforePoll),
  { wasDeferred: true, alreadyDelivered: false, waiterBridgeCallIds: [] },
  'result stored before any poll waiter'
);
eq(
  beforePollTracker.getCall('call-before').lateDelivered,
  false,
  'no waiter means not yet lateDelivered'
);
eq(beforePollTracker.hasPendingDeferredCalls(), true, 'call still pending before poll');
eq(
  beforePollTracker.matchRepeatCall({
    bridgeCallId: 'bridge-poll-after-result',
    toolName: 'slow_tool',
    args: { a: 1 },
    now: 100,
    lastClientActivityAt: 100
  }),
  { action: 'deliver_now', callId: 'call-before', result: readyBeforePoll },
  'next repeat poll receives ready result immediately'
);
eq(
  beforePollTracker.getCall('call-before').lateDelivered,
  true,
  'deliver_now marks lateDelivered'
);
eq(beforePollTracker.hasPendingDeferredCalls(), false, 'deliver_now clears pending');
eq(beforePollTracker.takeReadyLateResults(), [], 'deliver_now result not re-injected');

// ---------------------------------------------------------------------------
// 5. Late result after session/prompt ended -> takeReadyLateResults
// ---------------------------------------------------------------------------
const lateTracker = createAcpDeferredCallTracker();
lateTracker.registerCall({
  callId: 'call-late',
  bridgeCallId: 'bridge-late',
  toolName: 'render_video',
  args: { id: 'v1' }
});
lateTracker.markDeferred('call-late');
eq(
  lateTracker.deliverClientResult('call-late', {
    content: [
      { type: 'text', text: 'video ready' },
      { type: 'text', text: ' at /tmp/v.mp4' }
    ],
    isError: false
  }),
  { wasDeferred: true, alreadyDelivered: false, waiterBridgeCallIds: [] },
  'late result stored with no waiters'
);
eq(lateTracker.hasPendingDeferredCalls(), true, 'late result still pending');
const readyLate = lateTracker.takeReadyLateResults();
eq(readyLate.length, 1, 'takeReadyLateResults returns one ready result');
eq(readyLate[0].callId, 'call-late', 'ready late callId');
eq(readyLate[0].toolName, 'render_video', 'ready late toolName');
eq(
  readyLate[0].result.content.map((part) => part.text).join(''),
  'video ready at /tmp/v.mp4',
  'ready late result content'
);
eq(lateTracker.getCall('call-late').lateDelivered, true, 'takeReadyLateResults marks lateDelivered');
eq(lateTracker.getUndeliveredDeferredCalls(), [], 'no undelivered after takeReadyLateResults');
eq(lateTracker.hasPendingDeferredCalls(), false, 'no pending after takeReadyLateResults');
eq(lateTracker.takeReadyLateResults(), [], 'takeReadyLateResults is one-shot');

// ---------------------------------------------------------------------------
// 6. Self-poll cap and idle timeout cap
// ---------------------------------------------------------------------------
const capTracker = createAcpDeferredCallTracker({
  selfPollLimit: 2,
  selfPollIdleTimeoutMs: 1000
});
capTracker.registerCall({
  callId: 'call-cap',
  bridgeCallId: 'bridge-cap',
  toolName: 'slow_tool',
  args: { n: 1 }
});
capTracker.markDeferred('call-cap');
eq(
  capTracker.matchRepeatCall({
    bridgeCallId: 'bridge-cap-wait',
    toolName: 'slow_tool',
    args: { n: 1 },
    now: 5000,
    lastClientActivityAt: 4500
  }),
  { action: 'wait', callId: 'call-cap' },
  'first repeat poll waits under limit'
);
eq(
  capTracker.expireWaiter('bridge-cap-wait').stillRunningCount,
  2,
  'expiry reaches self poll limit'
);
eq(
  capTracker.matchRepeatCall({
    bridgeCallId: 'bridge-cap-poll2',
    toolName: 'slow_tool',
    args: { n: 1 },
    now: 5000,
    lastClientActivityAt: 4500
  }),
  {
    action: 'cap_exceeded',
    callId: 'call-cap',
    reason: 'poll_limit',
    message: ACP_SELF_POLL_GAVE_UP_NOTE
  },
  'poll limit cap exceeded'
);

const idleTracker = createAcpDeferredCallTracker({
  selfPollLimit: 10,
  selfPollIdleTimeoutMs: 1000
});
idleTracker.registerCall({
  callId: 'call-idle',
  bridgeCallId: 'bridge-idle',
  toolName: 'slow_tool',
  args: { n: 2 }
});
idleTracker.markDeferred('call-idle');
eq(
  idleTracker.matchRepeatCall({
    bridgeCallId: 'bridge-idle-wait',
    toolName: 'slow_tool',
    args: { n: 2 },
    now: 10_000,
    lastClientActivityAt: 9_000
  }),
  {
    action: 'cap_exceeded',
    callId: 'call-idle',
    reason: 'idle_timeout',
    message: ACP_SELF_POLL_GAVE_UP_NOTE
  },
  'idle timeout cap exceeded'
);
eq(
  idleTracker.matchRepeatCall({
    bridgeCallId: 'bridge-idle-wait2',
    toolName: 'slow_tool',
    args: { n: 2 },
    now: 10_000,
    lastClientActivityAt: 9_001
  }),
  { action: 'wait', callId: 'call-idle' },
  'under idle timeout still waits'
);

const clearTracker = createAcpDeferredCallTracker();
clearTracker.registerCall({
  callId: 'call-clear',
  bridgeCallId: 'bridge-clear',
  toolName: 'slow_tool',
  args: {}
});
clearTracker.markDeferred('call-clear');
eq(clearTracker.hasPendingDeferredCalls(), true, 'pending before clear');
clearTracker.clear();
eq(clearTracker.hasPendingDeferredCalls(), false, 'clear removes pending calls');
eq(clearTracker.getCall('call-clear'), undefined, 'clear removes call record');

// ---------------------------------------------------------------------------
// 7. buildAcpToolGateScript own-session spilled-output reads (real spawn)
// ---------------------------------------------------------------------------
const root = await mkdtemp(join(tmpdir(), 'fatiao-acp-tool-defer-'));
const spawnedClients = [];

try {
  const geminiRoot = join(root, 'gemini');
  const agyDir = join(geminiRoot, 'antigravity-cli');
  const convId = 'conv_own-1';
  const ownStepDir = join(
    agyDir,
    'brain',
    convId,
    '.system_generated',
    'steps',
    'step_1'
  );
  await mkdir(ownStepDir, { recursive: true });
  const ownOutput = join(ownStepDir, 'output.txt');
  await writeFile(ownOutput, 'spilled output body');

  const otherConvId = 'conv_other-2';
  const otherStepDir = join(
    agyDir,
    'brain',
    otherConvId,
    '.system_generated',
    'steps',
    'step_1'
  );
  await mkdir(otherStepDir, { recursive: true });
  const otherOutput = join(otherStepDir, 'output.txt');
  await writeFile(otherOutput, 'other session output');

  // Symlinked output.txt.
  const symOutConv = 'conv_sym_out';
  const symOutDir = join(
    agyDir,
    'brain',
    symOutConv,
    '.system_generated',
    'steps',
    'step_1'
  );
  await mkdir(symOutDir, { recursive: true });
  const symOutTarget = join(root, 'symlink-target-output.txt');
  await writeFile(symOutTarget, 'symlink target');
  await symlink(symOutTarget, join(symOutDir, 'output.txt'));

  // Symlinked `steps` directory.
  const symStepsConv = 'conv_sym_steps';
  const realStepsDir = join(root, 'real-steps');
  await mkdir(join(realStepsDir, 'step_1'), { recursive: true });
  await writeFile(join(realStepsDir, 'step_1', 'output.txt'), 'via symlinked steps');
  const symStepsParent = join(
    agyDir,
    'brain',
    symStepsConv,
    '.system_generated'
  );
  await mkdir(symStepsParent, { recursive: true });
  await symlink(realStepsDir, join(symStepsParent, 'steps'));

  const gateScriptPath = join(root, 'tool-gate.cjs');
  await writeFile(gateScriptPath, buildAcpToolGateScript('fatiao_client_tools'), 'utf8');

  const runGate = (payload) =>
    new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [gateScriptPath, 'mcp_fatiao_client_tools_*'],
        {
          env: {
            ...process.env,
            AGY_GEMINI_DIR: geminiRoot,
            GEMINI_DIR: '',
            HOME: root
          }
        }
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => {
        stdout += String(chunk);
      });
      child.stderr.on('data', (chunk) => {
        stderr += String(chunk);
      });
      child.on('error', reject);
      child.on('close', (code) => {
        try {
          eq(code, 0, `gate exit code (${stderr})`);
          resolve(JSON.parse(stdout.trim()));
        } catch (error) {
          reject(error);
        }
      });
      child.stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    });

  const spillPayload = (toolName, args, conversationId = convId) => ({
    conversationId,
    toolCall: { name: toolName, arguments: args }
  });
  const denyReason = (name) =>
    `${name} is turned off in this session. Use only the provided MCP tools.`;

  // Own-session spilled reads are allowed for read_file and view_file.
  for (const toolName of ['read_file', 'view_file']) {
    eq(
      await runGate(spillPayload(toolName, { Path: ownOutput })),
      { decision: 'allow' },
      `${toolName} raw Path own spilled output allowed`
    );
  }
  eq(
    await runGate(spillPayload('read_file', { absolute_path: ownOutput })),
    { decision: 'allow' },
    'absolute_path own spilled output allowed'
  );
  eq(
    await runGate(spillPayload('read_file', { file_path: ownOutput })),
    { decision: 'allow' },
    'file_path own spilled output allowed'
  );
  eq(
    await runGate(spillPayload('read_file', { Path: `file://${ownOutput}` })),
    { decision: 'allow' },
    'file:/// URI own spilled output allowed'
  );
  eq(
    await runGate(spillPayload('view_file', { Path: `file://localhost${ownOutput}` })),
    { decision: 'allow' },
    'file://localhost/ URI own spilled output allowed'
  );
  eq(
    await runGate(
      spillPayload('view_file', {
        Path: ownOutput,
        StartLine: 1,
        EndLine: 50,
        toolSummary: 'spilled output'
      })
    ),
    { decision: 'allow' },
    'valid line metadata and summary allowed'
  );
  eq(
    await runGate(
      spillPayload('read_file', {
        Path: ownOutput,
        start_line: 1,
        end_line: 50,
        offset: 0,
        limit: 50,
        summary: 'spilled output'
      })
    ),
    { decision: 'allow' },
    'snake_case metadata keys allowed'
  );
  eq(
    await runGate(
      spillPayload('view_file', {
        Path: ownOutput,
        view_range: [1, 50]
      })
    ),
    { decision: 'allow' },
    'view_range metadata allowed'
  );
  eq(
    await runGate(
      spillPayload('read_file', {
        Path: ownOutput,
        ByteOffset: 0
      })
    ),
    { decision: 'allow' },
    'ByteOffset metadata allowed'
  );
  eq(
    await runGate(
      spillPayload('read_file', {
        Path: ownOutput,
        byte_offset: 0
      })
    ),
    { decision: 'allow' },
    'byte_offset metadata allowed'
  );

  // Denials: cross-session, traversal, encoded traversal, symlinks, args, tools.
  eq(
    await runGate(spillPayload('read_file', { Path: otherOutput })),
    { decision: 'deny', reason: denyReason('read_file') },
    'cross-session spilled output denied'
  );
  eq(
    await runGate(
      spillPayload('read_file', {
        Path: `${agyDir}/brain/${convId}/.system_generated/steps/step_1/../step_1/output.txt`
      })
    ),
    { decision: 'deny', reason: denyReason('read_file') },
    'path traversal with .. denied'
  );
  eq(
    await runGate(
      spillPayload('read_file', {
        Path: `file://${agyDir}/brain/${convId}/.system_generated/steps/step_1/%2e%2e/step_1/output.txt`
      })
    ),
    { decision: 'deny', reason: denyReason('read_file') },
    'percent-encoded traversal URI denied'
  );
  eq(
    await runGate(
      spillPayload('read_file', {
        Path: `file://${ownOutput}?x=1`
      })
    ),
    { decision: 'deny', reason: denyReason('read_file') },
    'URI with query denied'
  );
  eq(
    await runGate(
      spillPayload('read_file', {
        Path: join(
          agyDir,
          'brain',
          symOutConv,
          '.system_generated',
          'steps',
          'step_1',
          'output.txt'
        )
      })
    ),
    { decision: 'deny', reason: denyReason('read_file') },
    'symlinked output.txt denied'
  );
  eq(
    await runGate(
      spillPayload('read_file', {
        Path: join(
          agyDir,
          'brain',
          symStepsConv,
          '.system_generated',
          'steps',
          'step_1',
          'output.txt'
        )
      })
    ),
    { decision: 'deny', reason: denyReason('read_file') },
    'symlinked steps directory denied'
  );
  eq(
    await runGate(spillPayload('read_file', { Path: ownOutput, bogus: true })),
    { decision: 'deny', reason: denyReason('read_file') },
    'unknown extra arg key denied'
  );
  eq(
    await runGate(spillPayload('read_file', { Path: ownOutput, path: ownOutput })),
    { decision: 'deny', reason: denyReason('read_file') },
    'duplicate case-insensitive arg keys denied'
  );
  eq(
    await runGate(spillPayload('read_file', { Path: ownOutput, view_range: [1, 2, 3] })),
    { decision: 'deny', reason: denyReason('read_file') },
    'invalid view_range denied'
  );
  eq(
    await runGate(spillPayload('read_file', { Path: 'brain/output.txt' })),
    { decision: 'deny', reason: denyReason('read_file') },
    'relative path denied'
  );
  eq(
    await runGate(spillPayload('read_file', { Path: ownOutput }, '../escape')),
    { decision: 'deny', reason: denyReason('read_file') },
    'invalid conversationId denied'
  );
  eq(
    await runGate({ toolCall: { name: 'read_file', arguments: { Path: ownOutput } } }),
    { decision: 'deny', reason: denyReason('read_file') },
    'read_file without conversationId denied'
  );
  for (const toolName of ['run_command', 'write_file']) {
    eq(
      await runGate(spillPayload(toolName, { Path: ownOutput })),
      { decision: 'deny', reason: denyReason(toolName) },
      `non-read built-in ${toolName} denied even with valid spilled path`
    );
  }

  // Existing MCP allow/deny behavior is preserved.
  eq(
    await runGate({
      toolCall: {
        name: 'mcp_fatiao_client_tools_read_file',
        arguments: { path: 'a.txt' }
      }
    }),
    { decision: 'allow' },
    'direct mcp_ fatiao tool allow preserved'
  );
  eq(
    await runGate({
      toolCall: {
        name: 'call_mcp_tool',
        arguments: { ServerName: 'fatiao_client_tools', ToolName: 'read_file' }
      }
    }),
    { decision: 'allow' },
    'call_mcp_tool our server allow preserved'
  );
  eq(
    await runGate({
      toolCall: {
        name: 'call_mcp_tool',
        arguments: { ServerName: 'other_server', ToolName: 'read_file' }
      }
    }),
    { decision: 'deny', reason: denyReason('call_mcp_tool') },
    'call_mcp_tool other server deny preserved'
  );
  eq(
    await runGate({ toolCall: { name: 'run_command', arguments: {} } }),
    { decision: 'deny', reason: denyReason('run_command') },
    'empty built-in tool deny preserved'
  );

  // -------------------------------------------------------------------------
  // 8. AcpStdioClient setExtraToolCallAllowed hook
  // -------------------------------------------------------------------------
  const options = [
    { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
    { optionId: 'reject_once', kind: 'reject_once', name: 'Reject once' }
  ];
  const isAllowed = (r) =>
    r?.outcome?.outcome === 'selected' && r.outcome.optionId === 'allow_once';
  const isDenied = (r) =>
    (r?.outcome?.outcome === 'selected' && r.outcome.optionId === 'reject_once') ||
    r?.outcome?.outcome === 'cancelled';

  const client = new AcpStdioClient(process.execPath, process.cwd(), {
    argsOverride: ['-e', ''],
    env: { PATH: process.env.PATH ?? '' }
  });
  spawnedClients.push(client);
  const ask = (toolCall) => client.permissionResponse({ toolCall, options });

  check(
    isDenied(ask({ name: 'read_file', kind: 'read', args: { Path: ownOutput } })),
    'read_file denied when extra hook unset'
  );

  client.setExtraToolCallAllowed(
    (toolCall) =>
      toolCall?.name === 'read_file' &&
      toolCall?.args &&
      toolCall.args.Path === ownOutput
  );
  check(
    isAllowed(ask({ name: 'read_file', kind: 'read', args: { Path: ownOutput } })),
    'extra hook allows approved read_file'
  );
  check(
    isDenied(ask({ name: 'read_file', kind: 'read', args: { Path: otherOutput } })),
    'extra hook denies unapproved read_file'
  );
  check(
    isDenied(ask({ name: 'view_file', kind: 'read', args: { Path: ownOutput } })),
    'extra hook denies other built-in tool'
  );
  check(
    isDenied(ask({ name: 'run_command', kind: 'execute', args: {} })),
    'extra hook keeps run_command denied'
  );
  check(
    isAllowed(
      ask({
        name: 'mcp_fatiao_client_tools_read_file',
        kind: 'read',
        args: { path: 'a.txt' }
      })
    ),
    'existing MCP permission still allowed with hook set'
  );

  client.setExtraToolCallAllowed((toolCall) => {
    if (toolCall?.name === 'read_file') throw new Error('hook boom');
    return false;
  });
  check(
    isDenied(ask({ name: 'read_file', kind: 'read', args: { Path: ownOutput } })),
    'throwing extra hook fails closed'
  );
  check(
    isAllowed(
      ask({
        name: 'mcp_fatiao_client_tools_read_file',
        kind: 'read',
        args: { path: 'a.txt' }
      })
    ),
    'throwing extra hook does not affect MCP allow'
  );

  client.setExtraToolCallAllowed(null);
  check(
    isDenied(ask({ name: 'read_file', kind: 'read', args: { Path: ownOutput } })),
    'setExtraToolCallAllowed(null) restores deny-all-builtins'
  );

  const ctorClient = new AcpStdioClient(process.execPath, process.cwd(), {
    argsOverride: ['-e', ''],
    env: { PATH: process.env.PATH ?? '' },
    isExtraToolCallAllowed: (toolCall) => toolCall?.name === 'view_file'
  });
  spawnedClients.push(ctorClient);
  check(
    isAllowed(
      ctorClient.permissionResponse({
        toolCall: { name: 'view_file', kind: 'read' },
        options
      })
    ),
    'constructor isExtraToolCallAllowed option is honored'
  );
  check(
    isDenied(
      ctorClient.permissionResponse({
        toolCall: { name: 'read_file', kind: 'read' },
        options
      })
    ),
    'constructor extra hook still denies other built-ins'
  );
} finally {
  for (const client of spawnedClients) {
    await client.close().catch(() => {});
  }
  await rm(root, { recursive: true, force: true });
}

console.log(`✅ acpToolDefer.selfcheck passed (${assertions} assertions)`);
