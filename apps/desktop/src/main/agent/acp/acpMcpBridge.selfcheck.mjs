#!/usr/bin/env node
/**
 * acpMcpBridge.selfcheck — ACP MCP tool budget, hold/resume bridge, and
 * client permission gate.
 *
 * Run: node --import tsx apps/desktop/src/main/agent/acp/acpMcpBridge.selfcheck.mjs
 *
 * Pure Node (zero Electron). Covers: eager unprefixed tools/list with
 * antigravity/alwaysLoad metadata, deterministic long-name shortening with
 * reverse mapping, fitMcpTools budget trimming while preserving schema
 * structure, toolSummary injection/restoration, suspended HTTP tools/call
 * hold/resolve/reject lifecycle, default immediate response with legacy prefix
 * stripping, AcpStdioClient direct + wrapped permission gates with denial
 * callback, and default --include-default-customizations=false spawn args.
 */
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { AcpStdioClient } from './acpClient.ts';
import {
  ACP_ALWAYS_LOAD_META_KEY,
  ACP_TOOL_TOKEN_BUDGET,
  agyToolTokenCount,
  computeAgyToolName,
  fitMcpTools
} from './acpToolBudget.ts';
import {
  ACP_MCP_SERVER_NAME,
  startAcpMcpBridge
} from './acpMcpBridge.ts';

let checks = 0;
let failed = 0;
function check(name, cond, detail = '') {
  checks += 1;
  if (cond) {
    console.log(`  PASS ${name}`);
  } else {
    failed += 1;
    console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}
function section(title) {
  console.log(`\n== ${title} ==`);
}

const LONG_TOOL_NAME =
  'very_long_client_tool_name_that_clearly_exceeds_forty_characters_total';
const OPTIONS = [
  { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
  { optionId: 'reject_once', kind: 'reject_once', name: 'Reject once' }
];

async function postJson(bridge, body, token = bridge.bearer) {
  const res = await fetch(bridge.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`
    },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

async function waitFor(predicate, timeoutMs = 4000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(stepMs);
  }
  return predicate();
}

function withTimeout(promise, label, ms = 5000) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${label}`)), ms);
      timer.unref?.();
    })
  ]);
}

function totalTokens(tools) {
  let total = 0;
  for (const tool of tools) total += agyToolTokenCount(JSON.stringify(tool));
  return total;
}

function makeFakeChild() {
  const proc = new EventEmitter();
  proc.pid = 42424;
  proc.exitCode = null;
  proc.signalCode = null;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  const stdin = new EventEmitter();
  stdin.destroyed = false;
  stdin.writableEnded = false;
  stdin.write = () => true;
  stdin.end = () => {};
  proc.stdin = stdin;
  return proc;
}

// ---------------------------------------------------------------------------
async function testToolsListAndLongName() {
  section('1. tools/list eager names + long-name shortening/reverse map');
  const bridge = await startAcpMcpBridge();
  try {
    const shortExpected = computeAgyToolName(ACP_MCP_SERVER_NAME, LONG_TOOL_NAME);
    check(
      'computeAgyToolName shortens >40 chars deterministically to <=40',
      shortExpected.length <= 40 &&
        shortExpected === computeAgyToolName(ACP_MCP_SERVER_NAME, LONG_TOOL_NAME),
      shortExpected
    );
    check(
      'computeAgyToolName leaves short names unchanged',
      computeAgyToolName(ACP_MCP_SERVER_NAME, 'read_file') === 'read_file'
    );

    bridge.setTools([
      {
        type: 'function',
        function: {
          name: 'read_file',
          description: 'Read a file',
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path']
          }
        }
      },
      {
        type: 'function',
        function: {
          name: LONG_TOOL_NAME,
          description: 'Long tool',
          parameters: {
            type: 'object',
            properties: { value: { type: 'string' } }
          }
        }
      }
    ]);

    const list = await postJson(bridge, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {}
    });
    const listed = Array.isArray(list.json?.result?.tools) ? list.json.result.tools : [];
    const names = listed.map((t) => t?.name);
    check(
      'tools/list returns unprefixed read_file with alwaysLoad meta',
      names.includes('read_file') &&
        listed.find((t) => t.name === 'read_file')?._meta?.[ACP_ALWAYS_LOAD_META_KEY] === true,
      JSON.stringify(listed).slice(0, 1000)
    );
    check(
      'tools/list has no legacy fatiao_client_tools__ prefix',
      names.every((n) => !String(n).startsWith(`${ACP_MCP_SERVER_NAME}__`)),
      names.join(',')
    );
    check(
      'tools/list long name is shortened <=40 and eager',
      names.includes(shortExpected) &&
        shortExpected.length <= 40 &&
        listed.find((t) => t.name === shortExpected)?._meta?.[ACP_ALWAYS_LOAD_META_KEY] === true,
      JSON.stringify(names)
    );
    check(
      'full mcp_<server>_<agyName> fits the 64-char limit',
      `mcp_${ACP_MCP_SERVER_NAME}_${shortExpected}`.length <= 64,
      `mcp_${ACP_MCP_SERVER_NAME}_${shortExpected}`
    );

    const unregistered = bridge.getRegisteredToolNames();
    check(
      'getRegisteredToolNames covers original, agy, legacy and eager variants',
      unregistered.includes(LONG_TOOL_NAME) &&
        unregistered.includes(shortExpected) &&
        unregistered.includes(`${ACP_MCP_SERVER_NAME}__${LONG_TOOL_NAME}`) &&
        unregistered.includes(`mcp_${ACP_MCP_SERVER_NAME}_${shortExpected}`) &&
        new Set(unregistered).size === unregistered.length,
      JSON.stringify(unregistered)
    );

    bridge.beginTurn();
    const callRes = await postJson(bridge, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: `mcp_${ACP_MCP_SERVER_NAME}_${shortExpected}`,
        arguments: { value: 'abc' }
      }
    });
    check('eager tools/call returns HTTP 200 immediate result', callRes.status === 200, callRes.text);
    const calls = bridge.takeCapturedToolCalls();
    check(
      'shortened tool call reverse-maps to exact original client name',
      calls.length === 1 &&
        calls[0].name === LONG_TOOL_NAME &&
        callRes.json?.result?.content?.[0]?.text?.includes('Tool call accepted'),
      JSON.stringify({ calls, callRes: callRes.json })
    );

    bridge.setTools([
      {
        type: 'function',
        function: {
          name: LONG_TOOL_NAME,
          description: 'Long tool',
          parameters: { type: 'object', properties: {} }
        }
      }
    ]);
    const listAgain = await postJson(bridge, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/list',
      params: {}
    });
    check(
      'long-name shortening is deterministic across setTools calls',
      listAgain.json?.result?.tools?.[0]?.name === shortExpected,
      JSON.stringify(listAgain.json)
    );
  } finally {
    await bridge.close();
  }
}

// ---------------------------------------------------------------------------
function makeHeavyTools(count = 32) {
  const tools = [];
  for (let i = 0; i < count; i += 1) {
    const properties = {};
    for (const propName of ['alpha', 'beta', 'title', '$schema', 'delta']) {
      properties[propName] = {
        type: 'string',
        description: `${propName} property description ${'x'.repeat(360)}`,
        enum: ['one', 'two']
      };
    }
    tools.push({
      name: `heavy_tool_${i}`,
      description:
        `Tool description for heavy_tool_${i} ${'y'.repeat(720)}\nExamples:\n${'z'.repeat(480)}`,
      inputSchema: {
        title: `root title ${i}`,
        $schema: 'http://json-schema.org/draft-07/schema#',
        type: 'object',
        properties,
        required: ['alpha']
      },
      _meta: { [ACP_ALWAYS_LOAD_META_KEY]: true, marker: `keep-${i}` }
    });
  }
  return tools;
}

function testFitMcpTools() {
  section('2. fitMcpTools budget trimming preserves schema structure');
  const raw = makeHeavyTools(32);
  const before = totalTokens(raw);
  check(
    'fixture starts above 25,000 tokens',
    before > 25000,
    `before=${before}`
  );
  const fitted = fitMcpTools(raw, ACP_TOOL_TOKEN_BUDGET);
  const after = totalTokens(fitted);
  check(
    'fitMcpTools trims into 18,000 token budget',
    after <= ACP_TOOL_TOKEN_BUDGET,
    `after=${after} budget=${ACP_TOOL_TOKEN_BUDGET}`
  );
  check('fitMcpTools preserves tool count', fitted.length === raw.length);
  let preserved = true;
  let details = '';
  for (let i = 0; i < raw.length; i += 1) {
    const src = raw[i];
    const dst = fitted.find((t) => t?.name === src.name);
    if (!dst) {
      preserved = false;
      details = `missing tool ${src.name}`;
      break;
    }
    const srcSchema = src.inputSchema;
    const dstSchema = dst.inputSchema;
    if (!dstSchema || dstSchema.type !== 'object') {
      preserved = false;
      details = `schema/type lost on ${src.name}`;
      break;
    }
    const srcProps = srcSchema.properties;
    const dstProps = dstSchema.properties;
    const srcKeys = Object.keys(srcProps).sort();
    const dstKeys = Object.keys(dstProps ?? {}).sort();
    if (JSON.stringify(srcKeys) !== JSON.stringify(dstKeys)) {
      preserved = false;
      details = `property names changed on ${src.name}: ${dstKeys}`;
      break;
    }
    if (JSON.stringify(dstSchema.required) !== JSON.stringify(srcSchema.required)) {
      preserved = false;
      details = `required changed on ${src.name}`;
      break;
    }
    if (Object.prototype.hasOwnProperty.call(dstSchema, 'title') ||
        Object.prototype.hasOwnProperty.call(dstSchema, '$schema')) {
      preserved = false;
      details = `decorative root keywords not stripped on ${src.name}`;
      break;
    }
    for (const key of srcKeys) {
      if (dstProps[key]?.type !== srcProps[key].type ||
          JSON.stringify(dstProps[key]?.enum) !== JSON.stringify(srcProps[key].enum)) {
        preserved = false;
        details = `type/enum changed on ${src.name}.${key}`;
        break;
      }
    }
    if (!preserved) break;
    if (JSON.stringify(dst._meta) !== JSON.stringify(src._meta)) {
      preserved = false;
      details = `_meta changed on ${src.name}`;
      break;
    }
  }
  check(
    'all tool names, property names, types, required, enums and _meta preserved',
    preserved,
    details
  );
  const titlePropertyKept = fitted.every(
    (t) => Object.prototype.hasOwnProperty.call(t.inputSchema.properties, 'title') &&
      Object.prototype.hasOwnProperty.call(t.inputSchema.properties, '$schema')
  );
  check('property names title/$schema are never stripped as keywords', titlePropertyKept);
  check(
    'input fixture was not mutated',
    totalTokens(raw) === before &&
      typeof raw[0].inputSchema.properties.alpha.description === 'string' &&
      raw[0].inputSchema.properties.alpha.description.includes('x'.repeat(300))
  );
}

// ---------------------------------------------------------------------------
async function testToolSummaryHandling() {
  section('3. toolSummary strip/restore handling');
  const bridge = await startAcpMcpBridge();
  try {
    bridge.setTools([
      {
        type: 'function',
        function: {
          name: 'no_summary',
          description: 'No toolSummary declared',
          parameters: {
            type: 'object',
            properties: { query: { type: 'string' } },
            required: ['query']
          }
        }
      },
      {
        type: 'function',
        function: {
          name: 'needs_summary',
          description: 'Requires toolSummary',
          parameters: {
            type: 'object',
            properties: {
              value: { type: 'string' },
              toolSummary: { type: 'string' }
            },
            required: ['value', 'toolSummary']
          }
        }
      }
    ]);
    const list = await postJson(bridge, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {}
    });
    const listed = list.json?.result?.tools ?? [];
    const needs = listed.find((t) => t.name === 'needs_summary');
    check(
      'required toolSummary removed from prepared schema.required only',
      Array.isArray(needs?.inputSchema?.required) &&
        !needs.inputSchema.required.includes('toolSummary') &&
        needs.inputSchema.required.includes('value') &&
        Boolean(needs.inputSchema.properties?.toolSummary),
      JSON.stringify(needs?.inputSchema)
    );

    bridge.beginTurn();
    await postJson(bridge, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'no_summary',
        arguments: { query: 'hello', toolSummary: 'agy injected' }
      }
    });
    await postJson(bridge, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'needs_summary',
        arguments: { value: 'x' }
      }
    });
    const calls = bridge.takeCapturedToolCalls();
    const noSum = calls.find((c) => c.name === 'no_summary');
    const needsCall = calls.find((c) => c.name === 'needs_summary');
    const noSumArgs = noSum ? JSON.parse(noSum.argumentsJson) : {};
    const needsArgs = needsCall ? JSON.parse(needsCall.argumentsJson) : {};
    check(
      'undeclared toolSummary stripped from arguments',
      noSumArgs.query === 'hello' && !Object.prototype.hasOwnProperty.call(noSumArgs, 'toolSummary'),
      noSum?.argumentsJson
    );
    check(
      'required missing toolSummary restored to client tool name',
      needsArgs.value === 'x' && needsArgs.toolSummary === 'needs_summary',
      needsCall?.argumentsJson
    );
  } finally {
    await bridge.close();
  }
}

// ---------------------------------------------------------------------------
async function testSuspendLifecycle() {
  section('4. suspend:true holds concurrent tools/call HTTP requests');
  const bridge = await startAcpMcpBridge();
  try {
    bridge.setTools([
      {
        type: 'function',
        function: {
          name: 'alpha',
          description: 'Alpha',
          parameters: { type: 'object', properties: { n: { type: 'number' } } }
        }
      },
      {
        type: 'function',
        function: {
          name: 'beta',
          description: 'Beta',
          parameters: { type: 'object', properties: { n: { type: 'number' } } }
        }
      }
    ]);
    const observed = [];
    bridge.beginTurn((tc) => observed.push(tc), { suspend: true });

    const pAlpha = withTimeout(
      postJson(bridge, {
        jsonrpc: '2.0',
        id: 101,
        method: 'tools/call',
        params: { name: 'alpha', arguments: { n: 1 } }
      }),
      'alpha call'
    );
    const pBeta = withTimeout(
      postJson(bridge, {
        jsonrpc: '2.0',
        id: 102,
        method: 'tools/call',
        params: { name: 'beta', arguments: { n: 2 } }
      }),
      'beta call'
    );
    const bothPending = await waitFor(() => bridge.pendingToolCallIds().length === 2);
    check(
      'two concurrent tools/call requests are held pending',
      bothPending && bridge.hasPendingToolCalls(),
      JSON.stringify(bridge.pendingToolCallIds())
    );
    const ids = bridge.pendingToolCallIds();
    const captured = bridge.takeCapturedToolCalls();
    const alphaCall = captured.find((c) => c.name === 'alpha');
    const betaCall = captured.find((c) => c.name === 'beta');
    check(
      'both tool calls captured with distinct IDs and callbacks fired',
      Boolean(alphaCall) &&
        Boolean(betaCall) &&
        alphaCall.id !== betaCall.id &&
        ids.includes(alphaCall.id) &&
        ids.includes(betaCall.id) &&
        observed.length === 2,
      JSON.stringify({ ids, captured, observed })
    );

    // beginTurn attaching a new sink must not kill held calls.
    bridge.beginTurn(() => {}, { suspend: true });
    check(
      'beginTurn does not drop still-pending suspended calls',
      bridge.pendingToolCallIds().length === 2
    );

    const betaResult = await withTimeout(
      (async () => {
        const ok = bridge.resolveToolCall(betaCall.id, {
          content: [{ type: 'text', text: 'beta-result' }]
        });
        check('resolveToolCall(beta) returns true', ok === true);
        check(
          'resolveToolCall on settled id returns false',
          bridge.resolveToolCall(betaCall.id, {
            content: [{ type: 'text', text: 'dup' }]
          }) === false
        );
        return pBeta;
      })(),
      'beta resolution'
    );
    check(
      'out-of-order beta response carries exact id/result',
      betaResult.status === 200 &&
        betaResult.json?.id === 102 &&
        betaResult.json?.result?.content?.[0]?.text === 'beta-result',
      betaResult.text
    );
    check(
      'alpha remains pending after beta resolved',
      bridge.pendingToolCallIds().length === 1 &&
        bridge.pendingToolCallIds()[0] === alphaCall.id &&
        bridge.hasPendingToolCalls()
    );

    const alphaResult = await withTimeout(
      (async () => {
        const ok = bridge.resolveToolCall(alphaCall.id, {
          content: [{ type: 'text', text: 'alpha-result' }]
        });
        check('resolveToolCall(alpha) returns true', ok === true);
        return pAlpha;
      })(),
      'alpha resolution'
    );
    check(
      'alpha response carries exact id/result',
      alphaResult.status === 200 &&
        alphaResult.json?.id === 101 &&
        alphaResult.json?.result?.content?.[0]?.text === 'alpha-result',
      alphaResult.text
    );
    check(
      'no pending calls remain after both resolve',
      !bridge.hasPendingToolCalls() && bridge.pendingToolCallIds().length === 0
    );

    // rejectAllPendingToolCalls unblocks held requests cleanly.
    bridge.beginTurn(() => {}, { suspend: true });
    const pRejectA = withTimeout(
      postJson(bridge, {
        jsonrpc: '2.0',
        id: 201,
        method: 'tools/call',
        params: { name: 'alpha', arguments: {} }
      }),
      'reject alpha'
    );
    const pRejectB = withTimeout(
      postJson(bridge, {
        jsonrpc: '2.0',
        id: 202,
        method: 'tools/call',
        params: { name: 'beta', arguments: {} }
      }),
      'reject beta'
    );
    await waitFor(() => bridge.pendingToolCallIds().length === 2);
    const rejectedCount = bridge.rejectAllPendingToolCalls('turn aborted');
    check('rejectAllPendingToolCalls settles both held requests', rejectedCount === 2, String(rejectedCount));
    const [rejA, rejB] = await withTimeout(Promise.all([pRejectA, pRejectB]), 'reject responses');
    check(
      'rejectAll responses are HTTP 200 tool errors with the message',
      [rejA, rejB].every(
        (r) =>
          r.status === 200 &&
          r.json?.result?.isError === true &&
          r.json?.result?.content?.[0]?.text === 'turn aborted'
      ),
      JSON.stringify([rejA.json, rejB.json])
    );
    check('pending map empty after rejectAll', !bridge.hasPendingToolCalls());

    // rejectToolCall without asToolError sends a JSON-RPC error.
    const pRpcErr = withTimeout(
      postJson(bridge, {
        jsonrpc: '2.0',
        id: 203,
        method: 'tools/call',
        params: { name: 'alpha', arguments: {} }
      }),
      'rpc error call'
    );
    await waitFor(() => bridge.pendingToolCallIds().length === 1);
    const rpcId = bridge.pendingToolCallIds()[0];
    check(
      'rejectToolCall returns true and emits JSON-RPC error',
      bridge.rejectToolCall(rpcId, 'rpc-failure') === true
    );
    const rpcErrRes = await withTimeout(pRpcErr, 'rpc error response');
    check(
      'rejectToolCall response carries -32603 error',
      rpcErrRes.status === 200 &&
        rpcErrRes.json?.id === 203 &&
        rpcErrRes.json?.error?.code === -32603 &&
        rpcErrRes.json?.error?.message === 'rpc-failure',
      rpcErrRes.text
    );
  } finally {
    await bridge.close();
  }
}

// ---------------------------------------------------------------------------
async function testDefaultImmediateMode() {
  section('5. suspend:false default immediate response + legacy prefix strip');
  const bridge = await startAcpMcpBridge();
  try {
    bridge.setTools([
      {
        type: 'function',
        function: {
          name: 'bash',
          description: 'run',
          parameters: { type: 'object', properties: {} }
        }
      }
    ]);
    bridge.beginTurn();
    const res = await postJson(bridge, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: `${ACP_MCP_SERVER_NAME}__bash`,
        arguments: { command: 'echo hi' }
      }
    });
    check(
      'default mode responds HTTP 200 immediately',
      res.status === 200 &&
        res.json?.result?.content?.[0]?.text?.includes('Tool call accepted'),
      res.text
    );
    check('default mode holds no pending calls', !bridge.hasPendingToolCalls());
    const calls = bridge.takeCapturedToolCalls();
    check(
      'legacy fatiao_client_tools__ prefix stripped from captured name',
      calls.length === 1 &&
        calls[0].name === 'bash' &&
        !calls[0].name.includes(`${ACP_MCP_SERVER_NAME}__`),
      JSON.stringify(calls)
    );
  } finally {
    await bridge.close();
  }
}

// ---------------------------------------------------------------------------
async function testClientPermissionGate() {
  section('6. AcpStdioClient permission gate + denial callback');
  const denied = [];
  const client = new AcpStdioClient(process.execPath, HERE_DIR(), {
    argsOverride: ['-e', ''],
    env: { PATH: process.env.PATH ?? '' },
    onPermissionDenied: (toolCall) => denied.push(toolCall)
  });
  const ask = (toolCall) => client.permissionResponse({ toolCall, options: OPTIONS });
  const isAllowed = (r) =>
    r?.outcome?.outcome === 'selected' && r.outcome.optionId === 'allow_once';
  const isDenied = (r) =>
    (r?.outcome?.outcome === 'selected' && r.outcome.optionId === 'reject_once') ||
    r?.outcome?.outcome === 'cancelled';
  try {
    check(
      'allows eager direct mcp_fatiao_client_tools_read_file',
      isAllowed(ask({ name: 'mcp_fatiao_client_tools_read_file', kind: 'read' }))
    );

    const wrappedRead = {
      name: 'call_mcp_tool',
      kind: 'execute',
      title: 'MCP Tool fatiao_client_tools__read_file',
      args: { ServerName: 'fatiao_client_tools', ToolName: 'read_file' }
    };
    check(
      'wrapped read_file denied before setAllowedToolNames (empty allowlist)',
      isDenied(ask(wrappedRead))
    );

    client.setAllowedToolNames([' read_file ', '', '   ']);
    check(
      'wrapped read_file allowed after setAllowedToolNames([read_file])',
      isAllowed(ask(wrappedRead))
    );
    check(
      'wrapped undeclared tool still denied after allowlist',
      isDenied(
        ask({
          name: 'call_mcp_tool',
          kind: 'execute',
          args: { ServerName: 'fatiao_client_tools', ToolName: 'undeclared_tool' }
        })
      )
    );
    check(
      'wrapped other server still denied even with allowed tool name',
      isDenied(
        ask({
          name: 'call_mcp_tool',
          kind: 'execute',
          args: { ServerName: 'other_server', ToolName: 'read_file' }
        })
      )
    );
    check(
      'wrapped MCP Tool title format still denied for other server',
      isDenied(
        ask({
          name: 'call_mcp_tool',
          kind: 'execute',
          title: 'MCP Tool fatiao_client_tools__read_file',
          args: { ServerName: 'other_server', ToolName: 'read_file' }
        })
      )
    );

    const beforeDenied = denied.length;
    const builtinRun = {
      name: 'run_command',
      kind: 'execute',
      title: 'MCP Tool fatiao_client_tools__ping',
      args: { ServerName: 'fatiao_client_tools', ToolName: 'fatiao_client_tools__ping' }
    };
    check(
      'built-in run_command with spoofed MCP title/args denied',
      isDenied(ask(builtinRun))
    );
    check(
      'built-in read_file denied',
      isDenied(ask({ name: 'read_file', kind: 'read' }))
    );
    check(
      'onPermissionDenied fired for both denied built-ins',
      denied.length === beforeDenied + 2 &&
        denied[beforeDenied] === builtinRun &&
        denied[beforeDenied + 1]?.name === 'read_file',
      JSON.stringify(denied)
    );
    check(
      'denied callback throws safely are swallowed by gate',
      (() => {
        const c2 = new AcpStdioClient(process.execPath, HERE_DIR(), {
          argsOverride: ['-e', ''],
          env: { PATH: process.env.PATH ?? '' },
          onPermissionDenied: () => {
            throw new Error('observer boom');
          }
        });
        try {
          return isDenied(
            c2.permissionResponse({
              toolCall: { name: 'run_command', kind: 'execute' },
              options: OPTIONS
            })
          );
        } finally {
          c2.close().catch(() => {});
        }
      })()
    );
  } finally {
    await client.close().catch(() => {});
  }
}

function HERE_DIR() {
  return process.cwd();
}

// ---------------------------------------------------------------------------
async function testSpawnArgs() {
  section('7. Default spawn args include --include-default-customizations=false');
  const spawnCalls = [];
  const spawnFn = (_cmd, args, opts) => {
    spawnCalls.push({ args, opts });
    return makeFakeChild();
  };
  const makeClient = async (opts) => {
    const client = new AcpStdioClient(process.execPath, HERE_DIR(), {
      spawnFn,
      env: { PATH: process.env.PATH ?? '' },
      ...opts
    });
    const child = client.proc;
    child.exitCode = 0;
    child.emit('exit', 0, '');
    await client.exited;
    await client.close().catch(() => {});
    return client;
  };

  await makeClient({});
  check(
    'default args include --stdio --disable-telemetry --include-default-customizations=false',
    JSON.stringify(spawnCalls[0]?.args) ===
      JSON.stringify([
        'acp',
        '--stdio',
        '--disable-telemetry',
        '--include-default-customizations=false'
      ]),
    JSON.stringify(spawnCalls[0]?.args)
  );

  await makeClient({ includeDefaultCustomizations: true });
  check(
    'includeDefaultCustomizations:true omits the false flag',
    JSON.stringify(spawnCalls[1]?.args) ===
      JSON.stringify(['acp', '--stdio', '--disable-telemetry']),
    JSON.stringify(spawnCalls[1]?.args)
  );

  await makeClient({ argsOverride: ['custom-arg'] });
  check(
    'argsOverride wins over default args',
    JSON.stringify(spawnCalls[2]?.args) === JSON.stringify(['custom-arg']),
    JSON.stringify(spawnCalls[2]?.args)
  );

  await makeClient({ logFilePath: '/tmp/agy-acp-test.log' });
  check(
    'logFilePath appends --log-file <path> to default args',
    JSON.stringify(spawnCalls[3]?.args) ===
      JSON.stringify([
        'acp',
        '--stdio',
        '--disable-telemetry',
        '--include-default-customizations=false',
        '--log-file',
        '/tmp/agy-acp-test.log'
      ]),
    JSON.stringify(spawnCalls[3]?.args)
  );

  await makeClient({ logFilePath: '/tmp/agy-acp-test.log', argsOverride: ['custom-override'] });
  check(
    'argsOverride still wins when logFilePath is set',
    JSON.stringify(spawnCalls[4]?.args) === JSON.stringify(['custom-override']),
    JSON.stringify(spawnCalls[4]?.args)
  );
}

// ---------------------------------------------------------------------------
async function testGeminiDirTempIsolationAndStderrTail() {
  section('7b. geminiDir args, isolated temp dirs, stderr tail capture');
  const spawnCalls = [];
  const spawnFn = (_cmd, args, opts) => {
    spawnCalls.push({ args, opts });
    return makeFakeChild();
  };
  const baseTmp = mkdtempSync(join(tmpdir(), 'fatiao-acp-tmp-'));
  try {
    const c1 = new AcpStdioClient(process.execPath, HERE_DIR(), {
      spawnFn,
      env: { PATH: process.env.PATH ?? '' },
      geminiDir: '/tmp/gw-free-gemini',
      tempDirBase: baseTmp
    });
    check(
      'geminiDir appends --gemini-dir <dir> to default args',
      JSON.stringify(spawnCalls[0]?.args) ===
        JSON.stringify([
          'acp',
          '--stdio',
          '--disable-telemetry',
          '--include-default-customizations=false',
          '--gemini-dir',
          '/tmp/gw-free-gemini'
        ]),
      JSON.stringify(spawnCalls[0]?.args)
    );
    const env1 = spawnCalls[0]?.opts?.env ?? {};
    const dir1 = env1.TMPDIR;
    check(
      'default isolateTempDir injects TMPDIR/TEMP/TMP',
      typeof dir1 === 'string' &&
        dir1.length > 0 &&
        env1.TEMP === dir1 &&
        env1.TMP === dir1 &&
        dir1.startsWith(baseTmp),
      JSON.stringify({ TMPDIR: env1.TMPDIR, TEMP: env1.TEMP, TMP: env1.TMP })
    );
    check('isolated temp dir exists on disk during run', Boolean(dir1) && existsSync(dir1));

    const c2 = new AcpStdioClient(process.execPath, HERE_DIR(), {
      spawnFn,
      env: { PATH: process.env.PATH ?? '' },
      geminiDir: '   ',
      tempDirBase: baseTmp
    });
    const args2 = spawnCalls[1]?.args ?? [];
    check(
      'empty/whitespace geminiDir keeps default args unchanged',
      JSON.stringify(args2) ===
        JSON.stringify([
          'acp',
          '--stdio',
          '--disable-telemetry',
          '--include-default-customizations=false'
        ]),
      JSON.stringify(args2)
    );
    const env2 = spawnCalls[1]?.opts?.env ?? {};
    const dir2 = env2.TMPDIR;
    check(
      'concurrent clients get distinct isolated temp dirs',
      typeof dir1 === 'string' && typeof dir2 === 'string' && dir1 !== dir2,
      `${dir1} vs ${dir2}`
    );

    const c3 = new AcpStdioClient(process.execPath, HERE_DIR(), {
      spawnFn,
      env: { PATH: process.env.PATH ?? '' },
      geminiDir: '/tmp/ignored-when-override',
      argsOverride: ['custom-override'],
      isolateTempDir: false
    });
    check(
      'argsOverride still wins when geminiDir is set',
      JSON.stringify(spawnCalls[2]?.args) === JSON.stringify(['custom-override']),
      JSON.stringify(spawnCalls[2]?.args)
    );
    const env3 = spawnCalls[2]?.opts?.env ?? {};
    check(
      'isolateTempDir:false does not inject temp overrides',
      env3.TMPDIR === undefined && env3.TEMP === undefined && env3.TMP === undefined,
      JSON.stringify({ TMPDIR: env3.TMPDIR, TEMP: env3.TEMP, TMP: env3.TMP })
    );

    c1.proc.stderr.emit('data', Buffer.from('glog line 1\n'));
    c1.proc.stderr.emit('data', Buffer.from('X'.repeat(20000)));
    c1.proc.stderr.emit('data', Buffer.from('TAIL_MARKER'));
    const tail = c1.getRecentStderr();
    check(
      'getRecentStderr captures bounded stderr tail',
      tail.endsWith('TAIL_MARKER') && tail.length <= 8192 && tail.length > 0,
      `len=${tail.length}`
    );

    c1.proc.exitCode = 0;
    c1.proc.emit('exit', 0, '');
    await c1.exited;
    const removedOnExit = await waitFor(() => !existsSync(dir1), 2000, 10);
    check('isolated temp dir removed on child exit', removedOnExit, String(dir1));

    c2.proc.exitCode = 0;
    c2.proc.emit('exit', 0, '');
    await c2.exited;
    await c2.close().catch(() => {});
    check('isolated temp dir removed after close', !existsSync(dir2), String(dir2));

    await c3.close().catch(() => {});
    await c1.close().catch(() => {});
  } finally {
    rmSync(baseTmp, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
async function testHardenedSchemasAndSlashRestore() {
  section('8. Hardened tools/list schemas + slash-joiner restore in tools/call');
  const bridge = await startAcpMcpBridge();
  try {
    bridge.setTools([
      {
        type: 'function',
        function: {
          name: 'hardened_tool',
          description: 'Hardened schema probe',
          parameters: {
            $defs: {
              Address: {
                type: 'object',
                properties: { city: { type: 'string' } },
                required: ['city']
              }
            },
            type: 'object',
            properties: {
              home: { $ref: '#/$defs/Address' },
              tags: { type: 'array' },
              look: { type: 'string', pattern: '^(?=a)b' }
            }
          }
        }
      }
    ]);
    const list = await postJson(bridge, {
      jsonrpc: '2.0',
      id: 81,
      method: 'tools/list',
      params: {}
    });
    const tool = (list.json?.result?.tools ?? []).find((t) => t?.name === 'hardened_tool');
    const schema = tool?.inputSchema ?? {};
    const flat = JSON.stringify(schema);
    check(
      'tools/list resolves $ref/$defs in exposed schema',
      !flat.includes('"$ref"') &&
        !flat.includes('"$defs"') &&
        schema.properties?.home?.type === 'object' &&
        schema.properties?.home?.properties?.city?.type === 'string',
      flat.slice(0, 1200)
    );
    check(
      'tools/list fills array.items for untyped arrays',
      Boolean(schema.properties?.tags?.items) &&
        typeof schema.properties?.tags?.items === 'object',
      JSON.stringify(schema.properties?.tags)
    );
    check(
      'tools/list strips non-RE2 pattern and preserves it as description hint',
      schema.properties?.look &&
        schema.properties.look.pattern === undefined &&
        typeof schema.properties.look.description === 'string' &&
        schema.properties.look.description.includes('(?=a)b'),
      JSON.stringify(schema.properties?.look)
    );

    const joiner = '\u2060';
    bridge.beginTurn();
    const callDefault = await postJson(bridge, {
      jsonrpc: '2.0',
      id: 82,
      method: 'tools/call',
      params: {
        name: 'hardened_tool',
        arguments: {
          plain: `/path/to/plan`,
          nested: {
            a: `/${joiner}plan`,
            list: [`/${joiner}learn`, { b: `/${joiner}goal` }]
          },
          unknown: `/${joiner}notacmd`
        }
      }
    });
    check('default slash restore tools/call returns HTTP 200', callDefault.status === 200, callDefault.text);
    const defaultCalls = bridge.takeCapturedToolCalls();
    let defaultArgs = {};
    try { defaultArgs = JSON.parse(defaultCalls[0]?.argumentsJson ?? '{}'); } catch { defaultArgs = {}; }
    check(
      'tools/call restores default slash commands recursively without touching paths/unknowns',
      defaultArgs?.nested?.a === '/plan' &&
        defaultArgs?.nested?.list?.[0] === '/learn' &&
        defaultArgs?.nested?.list?.[1]?.b === '/goal' &&
        defaultArgs?.plain === '/path/to/plan' &&
        defaultArgs?.unknown === `/${joiner}notacmd`,
      JSON.stringify(defaultArgs)
    );

    bridge.setSlashCommands(['customcmd']);
    bridge.beginTurn();
    const callCustom = await postJson(bridge, {
      jsonrpc: '2.0',
      id: 83,
      method: 'tools/call',
      params: {
        name: 'hardened_tool',
        arguments: {
          custom: `/${joiner}customcmd`,
          defaultStillJoined: `/${joiner}plan`
        }
      }
    });
    check('custom slash restore tools/call returns HTTP 200', callCustom.status === 200, callCustom.text);
    const customCalls = bridge.takeCapturedToolCalls();
    let customArgs = {};
    try { customArgs = JSON.parse(customCalls[0]?.argumentsJson ?? '{}'); } catch { customArgs = {}; }
    check(
      'setSlashCommands restores custom command and leaves non-configured default joined',
      customArgs?.custom === '/customcmd' &&
        customArgs?.defaultStillJoined === `/${joiner}plan`,
      JSON.stringify(customArgs)
    );
  } finally {
    await bridge.close();
  }
}


// ---------------------------------------------------------------------------
async function openSse(bridge, token = bridge.bearer) {
  const controller = new AbortController();
  const res = await fetch(bridge.eventsUrl, {
    method: 'GET',
    headers: { authorization: `Bearer ${token}` },
    signal: controller.signal
  });
  const reader = res.body?.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let buffer = '';
  let ready = false;
  let closed = false;
  const pump = (async () => {
    try {
      while (reader) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          const chunk = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          for (const line of chunk.split('\n')) {
            if (line.startsWith(': ready')) ready = true;
            else if (line.startsWith('data: ')) {
              try {
                events.push(JSON.parse(line.slice(6)));
              } catch {
                // ignore malformed event data
              }
            }
          }
        }
      }
    } catch {
      // aborted / closed
    } finally {
      closed = true;
    }
  })();
  return {
    res,
    events,
    isReady: () => ready,
    isClosed: () => closed,
    pump,
    close: async () => {
      controller.abort();
      try {
        await pump;
      } catch {
        // ignore
      }
    }
  };
}

async function testInitializeCapabilitiesAndProtocolEcho() {
  section('9. initialize advertises tools.listChanged and echoes protocolVersion');
  const bridge = await startAcpMcpBridge();
  try {
    check(
      'eventsUrl is derived loopback /events endpoint',
      bridge.eventsUrl === bridge.url.replace(/\/mcp$/, '/events'),
      bridge.eventsUrl
    );
    const echo = await postJson(bridge, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't' } }
    });
    check(
      'initialize echoes non-empty client protocolVersion',
      echo.json?.result?.protocolVersion === '2024-11-05',
      JSON.stringify(echo.json)
    );
    check(
      'initialize advertises capabilities.tools.listChanged === true',
      echo.json?.result?.capabilities?.tools?.listChanged === true,
      JSON.stringify(echo.json?.result?.capabilities)
    );
    const fallback = await postJson(bridge, {
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: {}
    });
    check(
      'initialize falls back to 2025-03-26 without protocolVersion',
      fallback.json?.result?.protocolVersion === '2025-03-26',
      JSON.stringify(fallback.json)
    );
  } finally {
    await bridge.close();
  }
}

async function testEventsEndpointAuthAndMethods() {
  section('10. /events auth, method gates and /mcp method gate');
  const bridge = await startAcpMcpBridge();
  try {
    const unauth = await fetch(bridge.eventsUrl);
    check('/events without bearer returns 401', unauth.status === 401, String(unauth.status));
    await unauth.text();

    const badAuth = await fetch(bridge.eventsUrl, {
      headers: { authorization: 'Bearer wrong' }
    });
    check('/events with wrong bearer returns 401', badAuth.status === 401, String(badAuth.status));
    await badAuth.text();

    const postEvents = await fetch(bridge.eventsUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${bridge.bearer}` }
    });
    check(
      'POST /events returns 405 with allow GET',
      postEvents.status === 405 && postEvents.headers.get('allow') === 'GET',
      `${postEvents.status} allow=${postEvents.headers.get('allow')}`
    );
    await postEvents.text();

    const getMcp = await fetch(bridge.url, {
      method: 'GET',
      headers: { authorization: `Bearer ${bridge.bearer}` }
    });
    check(
      'GET /mcp returns 405 with allow POST',
      getMcp.status === 405 && getMcp.headers.get('allow') === 'POST',
      `${getMcp.status} allow=${getMcp.headers.get('allow')}`
    );
    await getMcp.text();

    const unknown = await fetch(bridge.url.replace(/\/mcp$/, '/nope'), {
      headers: { authorization: `Bearer ${bridge.bearer}` }
    });
    check('unknown path returns 404', unknown.status === 404, String(unknown.status));
    await unknown.text();
  } finally {
    await bridge.close();
  }
}

async function testEventsConnectionRevisionAndSync() {
  section('11. SSE connect, revision bump/dedup, waitForToolsListSync, notify');
  const bridge = await startAcpMcpBridge();
  let sse = null;
  try {
    check('fresh bridge revision is 0', bridge.getToolsRevision() === 0);
    check('fresh bridge lastListedRevision is 0', bridge.getLastListedRevision() === 0);
    check('fresh bridge has no event subscribers', bridge.hasEventSubscribers() === false);

    // Connecting before initialize/tools/list must not emit premature tools_changed.
    sse = await openSse(bridge);
    check('/events connects with 200', sse.res.status === 200, String(sse.res.status));
    check(
      '/events content-type is text/event-stream',
      (sse.res.headers.get('content-type') ?? '').startsWith('text/event-stream'),
      sse.res.headers.get('content-type') ?? ''
    );
    const gotReady = await waitFor(() => sse.isReady());
    check('SSE stream delivers : ready comment', gotReady);
    check('hasEventSubscribers true after connect', bridge.hasEventSubscribers() === true);

    bridge.setTools([
      {
        type: 'function',
        function: { name: 'tool_a', description: 'A', parameters: { type: 'object', properties: {} } }
      }
    ]);
    check('setTools bumps revision before initialize', bridge.getToolsRevision() === 1, String(bridge.getToolsRevision()));
    await sleep(60);
    check(
      'no tools_changed broadcast before initialize/tools/list',
      sse.events.length === 0,
      JSON.stringify(sse.events)
    );

    const init = await postJson(bridge, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' }
    });
    check(
      'initialize returns capabilities tools listChanged true',
      init.json?.result?.capabilities?.tools?.listChanged === true,
      JSON.stringify(init.json)
    );
    const list1 = await postJson(bridge, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    check(
      'tools/list advances lastListedRevision to 1',
      list1.status === 200 && bridge.getLastListedRevision() === 1,
      String(bridge.getLastListedRevision())
    );
    check(
      'waitForToolsListSync resolves immediately when revision already listed',
      (await bridge.waitForToolsListSync(1)) === true
    );
    check(
      'waitForToolsListSync resolves immediately when minRevision below listed',
      (await bridge.waitForToolsListSync(0)) === true
    );

    const beforeDup = sse.events.length;
    bridge.setTools([
      {
        type: 'function',
        function: { name: 'tool_a', description: 'A', parameters: { type: 'object', properties: {} } }
      }
    ]);
    check('duplicate setTools does not bump revision', bridge.getToolsRevision() === 1, String(bridge.getToolsRevision()));
    await sleep(60);
    check(
      'duplicate setTools emits no SSE tools_changed',
      sse.events.length === beforeDup,
      JSON.stringify(sse.events)
    );

    bridge.setTools([
      {
        type: 'function',
        function: { name: 'tool_b', description: 'B', parameters: { type: 'object', properties: {} } }
      }
    ]);
    check('material setTools bumps revision to 2', bridge.getToolsRevision() === 2, String(bridge.getToolsRevision()));
    const gotChange = await waitFor(
      () => sse.events.some((e) => e.event === 'tools_changed' && e.revision === 2)
    );
    check(
      'material setTools broadcasts tools_changed revision 2 after listing',
      gotChange,
      JSON.stringify(sse.events)
    );

    const beforeDup2 = sse.events.length;
    bridge.setTools([
      {
        type: 'function',
        function: { name: 'tool_b', description: 'B', parameters: { type: 'object', properties: {} } }
      }
    ]);
    check('repeated material signature does not bump revision again', bridge.getToolsRevision() === 2);
    await sleep(60);
    check(
      'repeated identical setTools emits no duplicate tools_changed',
      sse.events.length === beforeDup2,
      JSON.stringify(sse.events)
    );

    // Async waiter resolves true when tools/list arrives.
    const pendingSync = bridge.waitForToolsListSync(2, 2000);
    await sleep(20);
    const list2 = await postJson(bridge, { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
    check(
      'tools/list for revision 2 succeeds',
      list2.status === 200 && bridge.getLastListedRevision() === 2,
      String(bridge.getLastListedRevision())
    );
    check(
      'waitForToolsListSync resolves true when tools/list arrives asynchronously',
      (await withTimeout(pendingSync, 'pending list sync')) === true
    );

    // Timeout and non-positive timeout.
    check(
      'waitForToolsListSync resolves false on timeout',
      (await bridge.waitForToolsListSync(99, 60)) === false
    );
    check(
      'waitForToolsListSync non-positive timeout resolves false immediately',
      (await bridge.waitForToolsListSync(99, 0)) === false
    );

    // notifyToolsChanged explicitly broadcasts current revision.
    const beforeNotify = sse.events.length;
    bridge.notifyToolsChanged();
    const gotNotify = await waitFor(
      () => sse.events.length > beforeNotify &&
        sse.events[sse.events.length - 1]?.event === 'tools_changed' &&
        sse.events[sse.events.length - 1]?.revision === bridge.getToolsRevision()
    );
    check('notifyToolsChanged broadcasts current revision', gotNotify, JSON.stringify(sse.events));

    await sse.close();
    const detached = await waitFor(() => bridge.hasEventSubscribers() === false);
    check('hasEventSubscribers false after SSE disconnect', detached);
  } finally {
    if (sse) await sse.close();
    await bridge.close();
  }
}

async function testReconnectCatchUpAndCloseSemantics() {
  section('12. reconnect catch-up, close resolves waiters and active SSE clients');
  const bridge = await startAcpMcpBridge();
  let sse = null;
  try {
    bridge.setTools([
      {
        type: 'function',
        function: { name: 'one', description: 'one', parameters: { type: 'object', properties: {} } }
      }
    ]);
    await postJson(bridge, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    await postJson(bridge, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    check(
      'initial list recorded revision 1',
      bridge.getToolsRevision() === 1 && bridge.getLastListedRevision() === 1
    );

    // Change tools while no subscribers are connected.
    bridge.setTools([
      {
        type: 'function',
        function: { name: 'two', description: 'two', parameters: { type: 'object', properties: {} } }
      }
    ]);
    check(
      'pending revision 2 not yet listed',
      bridge.getToolsRevision() === 2 && bridge.getLastListedRevision() === 1
    );

    sse = await openSse(bridge);
    const gotCatchUp = await waitFor(
      () => sse.isReady() && sse.events.some((e) => e.event === 'tools_changed' && e.revision === 2)
    );
    check(
      'reconnect receives immediate catch-up tools_changed for pending revision',
      gotCatchUp,
      JSON.stringify(sse.events)
    );

    await postJson(bridge, { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
    check('listing pending revision advances lastListedRevision', bridge.getLastListedRevision() === 2);

    const sse2 = await openSse(bridge);
    await waitFor(() => sse2.isReady());
    await sleep(60);
    check(
      'connect after synced listing emits no catch-up tools_changed',
      sse2.events.length === 0,
      JSON.stringify(sse2.events)
    );

    const waiter = bridge.waitForToolsListSync(42, 5000);
    check('pending waiter exists before close', bridge.hasEventSubscribers() === true);
    await withTimeout(bridge.close(), 'bridge.close with active SSE clients', 3000);
    check(
      'close resolves pending waitForToolsListSync with false',
      (await withTimeout(waiter, 'waiter after close', 1000)) === false
    );
    const closed = await waitFor(() => sse.isClosed() && sse2.isClosed(), 2000);
    check('active SSE clients close cleanly on bridge.close', closed);
    check('waitForToolsListSync after close resolves false', (await bridge.waitForToolsListSync(50, 1000)) === false);
  } finally {
    if (sse) await sse.close();
    await bridge.close();
  }
}

// ---------------------------------------------------------------------------
async function testClientAccessorsAndCallbackRebind() {
  section('13. AcpStdioClient accessors + setOnPermissionDenied rebind');
  const spawnCalls = [];
  const spawnFn = (_cmd, args, opts) => {
    spawnCalls.push({ args, opts });
    return makeFakeChild();
  };
  const first = [];
  const second = [];
  const client = new AcpStdioClient(process.execPath, HERE_DIR(), {
    spawnFn,
    env: { PATH: process.env.PATH ?? '' },
    logFilePath: ' /tmp/rebind-acp.log ',
    geminiDir: ' /tmp/gemini-accessor ',
    onPermissionDenied: (tc) => first.push(tc)
  });
  try {
    check('readonly binaryPath exposes spawn binary', client.binaryPath === process.execPath, client.binaryPath);
    check(
      'readonly logFilePath trims configured path',
      client.logFilePath === '/tmp/rebind-acp.log',
      String(client.logFilePath)
    );
    check(
      'readonly geminiDir trims configured path',
      client.geminiDir === '/tmp/gemini-accessor',
      String(client.geminiDir)
    );
    const ask = (toolCall) => client.permissionResponse({ toolCall, options: OPTIONS });
    const deniedCall = { name: 'run_command', kind: 'execute' };
    ask(deniedCall);
    check('initial onPermissionDenied callback fires', first.length === 1 && first[0] === deniedCall);
    client.setOnPermissionDenied((tc) => second.push(tc));
    ask(deniedCall);
    check(
      'setOnPermissionDenied rebinds observer to new callback',
      second.length === 1 && second[0] === deniedCall && first.length === 1,
      JSON.stringify({ first: first.length, second: second.length })
    );
    client.setOnPermissionDenied(undefined);
    const outcome = ask(deniedCall);
    check(
      'setOnPermissionDenied(undefined) clears observer safely',
      second.length === 1 &&
        (outcome?.outcome?.optionId === 'reject_once' || outcome?.outcome?.outcome === 'cancelled'),
      JSON.stringify({ second: second.length, outcome })
    );
  } finally {
    await client.close().catch(() => {});
  }
  const optionalClient = new AcpStdioClient(process.execPath, HERE_DIR(), {
    spawnFn,
    env: { PATH: process.env.PATH ?? '' }
  });
  try {
    check(
      'absent logFilePath/geminiDir stay undefined',
      optionalClient.logFilePath === undefined && optionalClient.geminiDir === undefined,
      JSON.stringify({ log: optionalClient.logFilePath, gemini: optionalClient.geminiDir })
    );
  } finally {
    await optionalClient.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
async function testCancelledNotificationSettlesPendingCall() {
  section('14. notifications/cancelled settles matching suspended tools/call');
  const bridge = await startAcpMcpBridge();
  try {
    bridge.setTools([
      {
        type: 'function',
        function: {
          name: 'alpha',
          description: 'Alpha',
          parameters: { type: 'object', properties: { n: { type: 'number' } } }
        }
      }
    ]);
    bridge.beginTurn(() => {}, { suspend: true });
    const pCancel = withTimeout(
      postJson(bridge, {
        jsonrpc: '2.0',
        id: 501,
        method: 'tools/call',
        params: { name: 'alpha', arguments: { n: 1 } }
      }),
      'cancelled tools/call'
    );
    const pKeep = withTimeout(
      postJson(bridge, {
        jsonrpc: '2.0',
        id: 502,
        method: 'tools/call',
        params: { name: 'alpha', arguments: { n: 2 } }
      }),
      'kept tools/call'
    );
    const bothPending = await waitFor(() => bridge.pendingToolCallIds().length === 2);
    check('two suspended calls pending before cancel', bothPending, JSON.stringify(bridge.pendingToolCallIds()));
    const captured = bridge.takeCapturedToolCalls();
    const call501 = captured.find((c) => c.argumentsJson.includes('"n":1'));
    const call502 = captured.find((c) => c.argumentsJson.includes('"n":2'));
    check('captured both suspended calls', Boolean(call501) && Boolean(call502), JSON.stringify(captured));

    const cancelRes = await withTimeout(
      postJson(bridge, {
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 501, reason: 'user aborted' }
      }),
      'cancel notification'
    );
    check(
      'cancelled notification itself returns HTTP 202',
      cancelRes.status === 202,
      `${cancelRes.status} ${cancelRes.text}`
    );
    const cancelled = await pCancel;
    check(
      'matching suspended call ends with JSON-RPC -32800 Request cancelled',
      cancelled.status === 200 &&
        cancelled.json?.id === 501 &&
        cancelled.json?.error?.code === -32800 &&
        cancelled.json?.error?.message === 'Request cancelled',
      cancelled.text
    );
    check(
      'unrelated pending call remains pending after cancel',
      bridge.pendingToolCallIds().length === 1 &&
        bridge.pendingToolCallIds()[0] === call502.id,
      JSON.stringify(bridge.pendingToolCallIds())
    );
    const ok = bridge.resolveToolCall(call502.id, {
      content: [{ type: 'text', text: 'still-alive' }]
    });
    const keptRes = await pKeep;
    check(
      'unrelated suspended call still resolves cleanly',
      ok === true &&
        keptRes.status === 200 &&
        keptRes.json?.id === 502 &&
        keptRes.json?.result?.content?.[0]?.text === 'still-alive',
      keptRes.text
    );
    check('pending map empty after cancel + resolve', !bridge.hasPendingToolCalls());
  } finally {
    await bridge.close();
  }
}

// ---------------------------------------------------------------------------
async function main() {
  await testToolsListAndLongName();
  testFitMcpTools();
  await testToolSummaryHandling();
  await testSuspendLifecycle();
  await testDefaultImmediateMode();
  await testClientPermissionGate();
  await testSpawnArgs();
  await testGeminiDirTempIsolationAndStderrTail();
  await testHardenedSchemasAndSlashRestore();
  await testInitializeCapabilitiesAndProtocolEcho();
  await testEventsEndpointAuthAndMethods();
  await testEventsConnectionRevisionAndSync();
  await testReconnectCatchUpAndCloseSemantics();
  await testClientAccessorsAndCallbackRebind();
  await testCancelledNotificationSettlesPendingCall();
  console.log(`\n${checks - failed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('SELFCHECK CRASH:', err);
  console.log(`\n${checks - failed} passed, ${failed + 1} failed`);
  process.exit(1);
});
