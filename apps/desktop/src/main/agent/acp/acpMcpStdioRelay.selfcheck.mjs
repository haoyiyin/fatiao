#!/usr/bin/env node
/**
 * acpMcpStdioRelay.selfcheck — ACP stdio-to-HTTP MCP relay gate.
 *
 * Run: node --import ./node_modules/tsx/dist/loader.mjs apps/desktop/src/main/agent/acp/acpMcpStdioRelay.selfcheck.mjs
 *
 * Pure Node (zero Electron, zero extra deps). Spawns the REAL generated
 * `mcp-stdio-relay.cjs` through `buildAcpMcpStdioServerConfig` against a
 * loopback HTTP test server and verifies: atomic/idempotent secret-free script
 * writing with POSIX 0o700 mode, descriptor shape + validation, JSON-RPC
 * round-trip (server/discover -32601, initialize, 202 notification silence,
 * tools/list), concurrent suspended out-of-order tools/call, split-frame SSE
 * tools_changed forwarding, SSE reconnect after abrupt close, -32603 errors
 * for HTTP 500 / dropped connections without notification stdout, and clean
 * stdin-close shutdown (exit 0 within 2s, no hanging SSE socket).
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  ACP_MCP_STDIO_RELAY_FILENAME,
  buildAcpMcpStdioRelayScript,
  buildAcpMcpStdioServerConfig,
  writeAcpMcpStdioRelayScript
} from './acpMcpStdioRelay.ts';

let checks = 0;
let failures = 0;

function check(name, cond, detail = '') {
  checks += 1;
  if (cond) {
    console.log(`  PASS ${name}`);
  } else {
    failures += 1;
    console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function section(title) {
  console.log(`\n== ${title} ==`);
}

function throwsWithMessage(fn, needle) {
  try {
    fn();
  } catch (error) {
    return error instanceof Error && error.message.includes(needle);
  }
  return false;
}

async function waitUntil(predicate, timeoutMs, label) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await sleep(10);
  }
  throw new Error(`timeout waiting for ${label}`);
}

function parseJsonLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function isRpcResponseForId(line, id) {
  const obj = parseJsonLine(line);
  return Boolean(
    obj &&
      obj.jsonrpc === '2.0' &&
      obj.id === id &&
      (obj.result !== undefined || obj.error !== undefined)
  );
}

function isListChanged(line) {
  const obj = parseJsonLine(line);
  return Boolean(
    obj &&
      obj.jsonrpc === '2.0' &&
      obj.method === 'notifications/tools/list_changed' &&
      !Object.prototype.hasOwnProperty.call(obj, 'id')
  );
}

async function main() {
  const tempDir = await mkdtemp(join(tmpdir(), 'fatiao-acp-mcp-relay-'));
  let server = null;
  let child = null;
  let exitPromise = null;
  let stderr = '';
  const sockets = new Set();
  const pendingCalls = new Map();
  const sseClients = [];
  let sseConnectionCount = 0;
  let notification202Count = 0;
  let unauthorizedCount = 0;

  const stdoutLines = [];
  const stdoutWaiters = [];

  function pushStdoutLine(line) {
    const idx = stdoutLines.length;
    stdoutLines.push(line);
    for (let i = stdoutWaiters.length - 1; i >= 0; i -= 1) {
      const waiter = stdoutWaiters[i];
      if (idx < waiter.fromIndex) continue;
      let matched = false;
      try {
        matched = waiter.predicate(line, idx);
      } catch {
        matched = false;
      }
      if (matched) {
        stdoutWaiters.splice(i, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(line);
      }
    }
  }

  function waitForLine(predicate, fromIndex = 0, timeoutMs = 5000, label = 'stdout line') {
    for (let i = fromIndex; i < stdoutLines.length; i += 1) {
      if (predicate(stdoutLines[i], i)) return Promise.resolve(stdoutLines[i]);
    }
    return new Promise((resolve, reject) => {
      const waiter = { predicate, fromIndex, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const pos = stdoutWaiters.indexOf(waiter);
        if (pos >= 0) stdoutWaiters.splice(pos, 1);
        reject(
          new Error(
            `timeout waiting for ${label}; stdout=${JSON.stringify(stdoutLines)}; stderr=${stderr}`
          )
        );
      }, timeoutMs);
      stdoutWaiters.push(waiter);
    });
  }

  try {
    // -----------------------------------------------------------------------
    // 1. Atomic/idempotent/secret-free script writer
    // -----------------------------------------------------------------------
    section('1. Relay script writer');

    const bearerSentinel = 'BEARER_SENTINEL_9f3a7c_never_on_disk';
    const relayPath = await writeAcpMcpStdioRelayScript(tempDir, { platform: 'linux' });
    const expectedRelayPath = join(tempDir, '.agents', ACP_MCP_STDIO_RELAY_FILENAME);
    check(
      'returns absolute <cwd>/.agents/mcp-stdio-relay.cjs path',
      isAbsolute(relayPath) && relayPath === expectedRelayPath,
      relayPath
    );

    const expectedScript = buildAcpMcpStdioRelayScript();
    const scriptOnDisk = await readFile(relayPath, 'utf8');
    check('script starts with strict CommonJS and matches generator', scriptOnDisk === expectedScript && scriptOnDisk.startsWith("'use strict';"));
    check('script has no node:* imports beyond builtins', !/\brequire\(['"](?!node:)/.test(scriptOnDisk));
    check(
      'script on disk contains no bearer/URL secrets',
      !scriptOnDisk.includes(bearerSentinel) &&
        !scriptOnDisk.includes('http://') &&
        !scriptOnDisk.includes('https://'),
      'script must read config exclusively from env vars'
    );

    const firstStat = await stat(relayPath);
    check(
      'POSIX script mode is 0o700',
      (firstStat.mode & 0o777) === 0o700,
      `mode=${(firstStat.mode & 0o777).toString(8)}`
    );

    await sleep(30);
    const relayPath2 = await writeAcpMcpStdioRelayScript(tempDir, { platform: 'linux' });
    const secondStat = await stat(relayPath2);
    check(
      'second write is idempotent and preserves mtime',
      relayPath2 === relayPath && secondStat.mtimeMs === firstStat.mtimeMs,
      `mtime1=${firstStat.mtimeMs} mtime2=${secondStat.mtimeMs}`
    );

    await writeFile(relayPath, 'stale relay contents\n', { mode: 0o600 });
    await writeAcpMcpStdioRelayScript(tempDir, { platform: 'linux' });
    const replacedScript = await readFile(relayPath, 'utf8');
    const replacedStat = await stat(relayPath);
    const agentsEntries = await readdir(join(tempDir, '.agents'));
    check(
      'changed contents are atomically replaced, mode restored, no temp leftovers',
      replacedScript === expectedScript &&
        (replacedStat.mode & 0o777) === 0o700 &&
        agentsEntries.length === 1 &&
        agentsEntries[0] === ACP_MCP_STDIO_RELAY_FILENAME,
      `entries=${JSON.stringify(agentsEntries)} mode=${(replacedStat.mode & 0o777).toString(8)}`
    );

    // -----------------------------------------------------------------------
    // 2. Server config builder
    // -----------------------------------------------------------------------
    section('2. Server config builder');

    const sampleOpts = {
      relayPath,
      mcpUrl: 'http://127.0.0.1:4567/mcp',
      eventsUrl: 'http://127.0.0.1:4567/events',
      bearer: bearerSentinel
    };
    const defaultConfig = buildAcpMcpStdioServerConfig(sampleOpts);
    check('default server name is fatiao_client_tools', defaultConfig.name === 'fatiao_client_tools');
    check('command defaults to process.execPath', defaultConfig.command === process.execPath);
    assert.deepEqual(defaultConfig.args, [relayPath]);
    check('args is [relayPath]', defaultConfig.args.length === 1 && defaultConfig.args[0] === relayPath);
    check(
      'env array has ELECTRON_RUN_AS_NODE and relay endpoints/bearer',
      JSON.stringify(defaultConfig.env) ===
        JSON.stringify([
          { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
          { name: 'FATIAO_MCP_URL', value: sampleOpts.mcpUrl },
          { name: 'FATIAO_MCP_EVENTS_URL', value: sampleOpts.eventsUrl },
          { name: 'FATIAO_MCP_BEARER', value: sampleOpts.bearer }
        ]),
      JSON.stringify(defaultConfig.env)
    );

    const customConfig = buildAcpMcpStdioServerConfig({
      ...sampleOpts,
      serverName: 'custom_relay_name',
      execPath: '/custom/electron'
    });
    check(
      'custom serverName and execPath override defaults',
      customConfig.name === 'custom_relay_name' && customConfig.command === '/custom/electron'
    );

    for (const field of ['relayPath', 'mcpUrl', 'eventsUrl', 'bearer']) {
      check(
        `rejects empty ${field}`,
        throwsWithMessage(() => buildAcpMcpStdioServerConfig({ ...sampleOpts, [field]: '' }), field)
      );
      check(
        `rejects whitespace ${field}`,
        throwsWithMessage(
          () => buildAcpMcpStdioServerConfig({ ...sampleOpts, [field]: '   ' }),
          field
        )
      );
      check(
        `rejects missing ${field}`,
        throwsWithMessage(
          () => {
            const broken = { ...sampleOpts };
            delete broken[field];
            buildAcpMcpStdioServerConfig(broken);
          },
          field
        )
      );
    }

    // -----------------------------------------------------------------------
    // Loopback HTTP MCP + SSE test server
    // -----------------------------------------------------------------------
    section('3. Spawned relay JSON-RPC round-trip');

    const BEARER = 'relay-test-bearer-4f8c2a';

    function sendJson(res, status, obj) {
      const body = JSON.stringify(obj);
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      });
      res.end(body);
    }

    function respondPending(slot, result) {
      const entry = pendingCalls.get(slot);
      if (!entry) throw new Error(`no pending tools/call for slot ${slot}`);
      pendingCalls.delete(slot);
      sendJson(entry.res, 200, { jsonrpc: '2.0', id: entry.msg.id, result });
    }

    function handleMcp(msg, req, res) {
      const method = msg && msg.method;
      const hasId = Boolean(msg && Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined);
      if (method === 'server/discover') {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: 'Method not found: server/discover' }
        });
        return;
      }
      if (method === 'initialize') {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2025-06-18',
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: 'relay-test', version: '1.0.0' }
          }
        });
        return;
      }
      if (method === 'notifications/initialized') {
        notification202Count += 1;
        res.writeHead(202);
        res.end();
        return;
      }
      if (method === 'tools/list') {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              {
                name: 'echo',
                description: 'Echo tool',
                inputSchema: { type: 'object', properties: { text: { type: 'string' } } }
              }
            ]
          }
        });
        return;
      }
      if (method === 'tools/call') {
        const name = msg.params && msg.params.name;
        if (name === 'hold') {
          const slot = msg.params && msg.params.arguments && msg.params.arguments.slot;
          pendingCalls.set(String(slot), { msg, res });
          return;
        }
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: 'ok' }] }
        });
        return;
      }
      if (method === 'test/http500' || method === 'notifications/test_fail') {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('mock internal failure');
        return;
      }
      if (method === 'test/drop' || method === 'notifications/test_drop') {
        try {
          req.socket.destroy();
        } catch {
          /* ignore */
        }
        return;
      }
      if (hasId) {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${method}` }
        });
      } else {
        res.writeHead(202);
        res.end();
      }
    }

    server = createServer((req, res) => {
      sockets.add(req.socket);
      req.on('close', () => sockets.delete(req.socket));
      res.on('error', () => {});
      req.on('error', () => {});

      if (req.headers.authorization !== `Bearer ${BEARER}`) {
        unauthorizedCount += 1;
        res.writeHead(401, { 'Content-Type': 'text/plain' });
        res.end('unauthorized');
        return;
      }
      const url = new URL(req.url || '/', 'http://127.0.0.1');

      if (req.method === 'GET' && url.pathname === '/events') {
        if (!String(req.headers.accept || '').includes('text/event-stream')) {
          res.writeHead(400);
          res.end('missing SSE accept');
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        });
        res.flushHeaders();
        sseConnectionCount += 1;
        sseClients.push(res);
        res.on('close', () => {
          const idx = sseClients.indexOf(res);
          if (idx >= 0) sseClients.splice(idx, 1);
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/mcp') {
        let raw = '';
        req.setEncoding('utf8');
        req.on('data', (chunk) => {
          raw += chunk;
        });
        req.on('end', () => {
          let msg;
          try {
            msg = JSON.parse(raw);
          } catch {
            res.writeHead(400);
            res.end('bad json');
            return;
          }
          handleMcp(msg, req, res);
        });
        return;
      }

      res.writeHead(404);
      res.end('not found');
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const mcpUrl = `http://127.0.0.1:${port}/mcp`;
    const eventsUrl = `http://127.0.0.1:${port}/events`;

    const spawnConfig = buildAcpMcpStdioServerConfig({
      relayPath,
      mcpUrl,
      eventsUrl,
      bearer: BEARER
    });
    const childEnv = { ...process.env };
    for (const entry of spawnConfig.env) childEnv[entry.name] = entry.value;

    child = spawn(spawnConfig.command, spawnConfig.args, {
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    exitPromise = new Promise((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    let stdoutBuffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk;
      for (;;) {
        const idx = stdoutBuffer.indexOf('\n');
        if (idx < 0) break;
        let line = stdoutBuffer.slice(0, idx);
        stdoutBuffer = stdoutBuffer.slice(idx + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line.length > 0) pushStdoutLine(line);
      }
    });

    const writeRpc = (obj) => {
      child.stdin.write(`${JSON.stringify(obj)}\n`);
    };

    let from = stdoutLines.length;
    writeRpc({ jsonrpc: '2.0', id: 1, method: 'server/discover' });
    const discoverLine = await waitForLine(
      (line) => isRpcResponseForId(line, 1),
      from,
      4000,
      'server/discover response'
    );
    const discoverObj = parseJsonLine(discoverLine);
    check(
      'server/discover returns JSON-RPC -32601 error',
      discoverObj && discoverObj.id === 1 && discoverObj.error && discoverObj.error.code === -32601,
      discoverLine
    );

    from = stdoutLines.length;
    writeRpc({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} });
    const initLine = await waitForLine(
      (line) => isRpcResponseForId(line, 2),
      from,
      4000,
      'initialize response'
    );
    const initObj = parseJsonLine(initLine);
    check(
      'initialize returns server result',
      initObj && initObj.id === 2 && initObj.result && initObj.result.serverInfo.name === 'relay-test',
      initLine
    );

    from = stdoutLines.length;
    const notedBefore = notification202Count;
    writeRpc({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await waitUntil(
      () => notification202Count > notedBefore,
      3000,
      'notifications/initialized HTTP 202'
    );
    await sleep(150);
    check(
      'notifications/initialized HTTP 202 emits zero stdout',
      stdoutLines.length === from,
      JSON.stringify(stdoutLines.slice(from))
    );

    from = stdoutLines.length;
    writeRpc({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    const listLine = await waitForLine(
      (line) => isRpcResponseForId(line, 3),
      from,
      4000,
      'tools/list response'
    );
    const listObj = parseJsonLine(listLine);
    check(
      'tools/list returns tool catalog',
      listObj &&
        listObj.id === 3 &&
        listObj.result &&
        Array.isArray(listObj.result.tools) &&
        listObj.result.tools[0].name === 'echo',
      listLine
    );

    // -----------------------------------------------------------------------
    // 4. Concurrent suspended tools/call out-of-order responses
    // -----------------------------------------------------------------------
    section('4. Concurrent suspended tools/call');

    from = stdoutLines.length;
    writeRpc({
      jsonrpc: '2.0',
      id: 101,
      method: 'tools/call',
      params: { name: 'hold', arguments: { slot: 'one' } }
    });
    writeRpc({
      jsonrpc: '2.0',
      id: 102,
      method: 'tools/call',
      params: { name: 'hold', arguments: { slot: 'two' } }
    });
    await waitUntil(
      () => pendingCalls.has('one') && pendingCalls.has('two'),
      4000,
      'both suspended tools/call requests held concurrently'
    );
    check('both suspended tools/call requests are held simultaneously', pendingCalls.size === 2);
    check(
      'held calls emit nothing before settlement',
      stdoutLines.length === from,
      JSON.stringify(stdoutLines.slice(from))
    );

    respondPending('two', { content: [{ type: 'text', text: 'second-result' }] });
    const lineTwo = await waitForLine(
      (line) => isRpcResponseForId(line, 102),
      from,
      4000,
      'id 102 response'
    );
    const objTwo = parseJsonLine(lineTwo);
    check(
      'second call resolves first with matching id/result',
      objTwo &&
        objTwo.id === 102 &&
        objTwo.result &&
        objTwo.result.content[0].text === 'second-result',
      lineTwo
    );
    check(
      'first call remains held while second resolves',
      !stdoutLines.slice(from).some((line) => isRpcResponseForId(line, 101))
    );

    respondPending('one', { content: [{ type: 'text', text: 'first-result' }] });
    const lineOne = await waitForLine(
      (line) => isRpcResponseForId(line, 101),
      from,
      4000,
      'id 101 response'
    );
    const objOne = parseJsonLine(lineOne);
    check(
      'first call resolves later with matching id/result',
      objOne &&
        objOne.id === 101 &&
        objOne.result &&
        objOne.result.content[0].text === 'first-result',
      lineOne
    );
    const concurrentSlice = stdoutLines.slice(from);
    const idxTwo = concurrentSlice.findIndex((line) => isRpcResponseForId(line, 102));
    const idxOne = concurrentSlice.findIndex((line) => isRpcResponseForId(line, 101));
    check(
      'responses arrive out-of-order (id 102 before id 101)',
      idxTwo >= 0 && idxOne > idxTwo,
      `idxTwo=${idxTwo} idxOne=${idxOne}`
    );

    // -----------------------------------------------------------------------
    // 5. SSE /events tools_changed push (chunk-split frame)
    // -----------------------------------------------------------------------
    section('5. SSE /events push');

    await waitUntil(
      () => sseConnectionCount >= 1 && sseClients.length >= 1,
      4000,
      'relay SSE /events connection'
    );
    check('relay connected to /events with auth', unauthorizedCount === 0, `unauthorized=${unauthorizedCount}`);

    const firstSseRes = sseClients[sseClients.length - 1];
    from = stdoutLines.length;
    firstSseRes.write('data: {"event":"tools_');
    await sleep(35);
    firstSseRes.write('changed","revision":2}\n\n');
    const sseLine = await waitForLine(
      (line) => isListChanged(line),
      from,
      4000,
      'tools_changed SSE notification'
    );
    check(
      'SSE tools_changed frame emits notifications/tools/list_changed',
      isListChanged(sseLine),
      sseLine
    );

    // -----------------------------------------------------------------------
    // 6. SSE reconnect after abrupt stream close
    // -----------------------------------------------------------------------
    section('6. SSE reconnect');

    const connectionsBeforeClose = sseConnectionCount;
    from = stdoutLines.length;
    firstSseRes.destroy();
    await waitUntil(
      () =>
        sseConnectionCount > connectionsBeforeClose &&
        sseClients.some((client) => client !== firstSseRes),
      5000,
      'relay SSE reconnect after abrupt close'
    );
    check('relay automatically reconnects /events after stream close', sseConnectionCount > connectionsBeforeClose);
    const reconnectedSseRes = sseClients.find((client) => client !== firstSseRes);
    reconnectedSseRes.write('data: {"event":"tools_changed",\n');
    await sleep(35);
    reconnectedSseRes.write('data: "revision":3}\n\n');
    const reconnectLine = await waitForLine(
      (line) => isListChanged(line),
      from,
      4000,
      'tools_changed after SSE reconnect'
    );
    check(
      'reconnected SSE stream forwards multi-line tools_changed',
      isListChanged(reconnectLine),
      reconnectLine
    );

    // -----------------------------------------------------------------------
    // 7. Error handling (HTTP 500 and dropped connection)
    // -----------------------------------------------------------------------
    section('7. Error handling');

    from = stdoutLines.length;
    writeRpc({ jsonrpc: '2.0', id: 201, method: 'test/http500' });
    const http500Line = await waitForLine(
      (line) => isRpcResponseForId(line, 201),
      from,
      4000,
      'HTTP 500 error response'
    );
    const http500Obj = parseJsonLine(http500Line);
    check(
      'HTTP 500 returns JSON-RPC -32603 error for request id',
      http500Obj &&
        http500Obj.id === 201 &&
        http500Obj.error &&
        http500Obj.error.code === -32603 &&
        typeof http500Obj.error.message === 'string',
      http500Line
    );

    from = stdoutLines.length;
    writeRpc({ jsonrpc: '2.0', method: 'notifications/test_fail' });
    await sleep(200);
    check(
      'HTTP 500 notification emits nothing to stdout',
      stdoutLines.length === from,
      JSON.stringify(stdoutLines.slice(from))
    );

    from = stdoutLines.length;
    writeRpc({ jsonrpc: '2.0', id: 202, method: 'test/drop' });
    const dropLine = await waitForLine(
      (line) => isRpcResponseForId(line, 202),
      from,
      4000,
      'dropped connection error response'
    );
    const dropObj = parseJsonLine(dropLine);
    check(
      'dropped connection returns JSON-RPC -32603 error for request id',
      dropObj &&
        dropObj.id === 202 &&
        dropObj.error &&
        dropObj.error.code === -32603 &&
        typeof dropObj.error.message === 'string',
      dropLine
    );

    from = stdoutLines.length;
    writeRpc({ jsonrpc: '2.0', method: 'notifications/test_drop' });
    await sleep(200);
    check(
      'dropped connection notification emits nothing to stdout',
      stdoutLines.length === from,
      JSON.stringify(stdoutLines.slice(from))
    );
    check('relay still running after upstream errors', child.exitCode === null);

    // -----------------------------------------------------------------------
    // 8. Clean shutdown on stdin close
    // -----------------------------------------------------------------------
    section('8. Clean shutdown');

    child.stdin.end();
    const exitResult = await Promise.race([
      exitPromise,
      sleep(2000).then(() => ({ timeout: true, code: null, signal: null }))
    ]);
    check(
      'closing stdin exits relay with code 0 within 2 seconds',
      !exitResult.timeout && exitResult.code === 0 && exitResult.signal === null,
      `result=${JSON.stringify(exitResult)} stderr=${stderr}`
    );
  } finally {
    for (const waiter of stdoutWaiters) clearTimeout(waiter.timer);
    stdoutWaiters.length = 0;
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      if (exitPromise) {
        await Promise.race([exitPromise, sleep(500)]).catch(() => {});
      }
    }
    for (const res of sseClients) {
      try {
        res.destroy();
      } catch {
        /* ignore */
      }
    }
    for (const entry of pendingCalls.values()) {
      try {
        entry.res.destroy();
      } catch {
        /* ignore */
      }
    }
    if (server) {
      try {
        server.closeAllConnections?.();
      } catch {
        /* ignore */
      }
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          /* ignore */
        }
      }
      await new Promise((resolve) => server.close(() => resolve()));
    }
    await rm(tempDir, { recursive: true, force: true });
  }

  if (failures > 0) {
    console.error(`\n${failures} of ${checks} checks failed`);
    process.exitCode = 1;
  } else {
    console.log(`\nAll ${checks} checks passed`);
  }
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
