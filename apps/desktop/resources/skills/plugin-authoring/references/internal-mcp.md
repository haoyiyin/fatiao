# A private MCP server inside a plugin pack

A pack may ship its own **MCP server**: a program the pack starts, speaks MCP to over stdio, and
disposes with the pack. The **execution moves into that server** — `backend.js` stops being the
implementation and becomes a pipe. Read this before writing one; the difference between "a real MCP
pack" and "a renamed function" is what a reviewer checks first.

This is a supported shape today, not a workaround: `resources/plugins/computer-use/backend.js` already runs
its tools over a private stdio MCP client against the `cua-driver` child it spawns itself (`initialize` →
`notifications/initialized` → `tools/list` → `tools/call`, line-delimited JSON-RPC on pipes, no entry in any
shared server registry). "The host has no way to run a pack-owned MCP server" is wrong — what the host does
not offer is a manifest field or a settings page for one, and a private server needs neither.

Copy `templates/internal-mcp/` into the pack with `write` (or `cp -r`): `plugin.author` covers the
declarative bricks only, and these files are `node:*`-only and runnable outside the repo.
```
templates/internal-mcp/
  plugin.json      manifest — unchanged api:2, no MCP-specific field
  tools.json       the SAME public tool ids and flat schemas the pack had before
  mcp-server.mjs   the MCP server: initialize / tools/list / tools/call / cancel / close
  mcp-client.mjs   stdio transport: framing, timeouts, cancellation, child env, close
  backend.js       thin adapter: registerTool(...) → client.callTool(...)
```

## What "private" means here

| | |
|---|---|
| Transport | **stdio only**, newline-delimited JSON-RPC 2.0 — one JSON object per line, no `Content-Length` header, no HTTP port, no socket |
| Reach | only the pack that spawned it. It is **not** registered in the host's MCP registry, has no manifest field, no settings page, and no UI to add servers. A chat-generated pack simply spawns what it ships |
| Env | an explicit allowlist (`childEnv()` in `mcp-client.mjs`, the same list as `src/main/mcp/host.ts#STDIO_ENV_ALLOWLIST`). **Never `...process.env`** — provider keys, `FATIAO_*` secrets and the app's tokens live there |
| Lifecycle | spawned on first tool call, closed on `before-quit` / `plugin-disabled` and when the adapter fails. Nothing outlives the pack |

Want the pack to be *shared* by other MCP clients? That is not this feature — that is a normal MCP
server the user adds to their client themselves. Do not add a manifest field or a settings surface for it.

## The rule that decides whether this is real

> The tool's work must run **inside the server process**. `backend.js` must not compute the answer and
> then post it through an MCP-shaped pipe.

Both of these speak MCP and both are rejected:

```js
// ✗ the old implementation is still the implementation
bridge.registerTool('analyze', async (args) => ({ ok: true, value: analyzeLocally(args) }))
//   ... and mcp-server.mjs exists, lists 'analyze', and returns a constant
```

```js
// ✗ the server shells back out to the pack for the real answer
// mcp-server.mjs
run: async (args) => execFileSync(process.execPath, [join(HERE, 'backend.js'), '--analyze', ...])
```

```js
// ✓ one implementation, and it lives in mcp-server.mjs
// backend.js
bridge.registerTool('analyze', bridged('analyze')) // → client.callTool('analyze', args)
// mcp-server.mjs
analyze: { run: (args) => analyze(args) }
```

Signs a reviewer can check without reading every line:

1. Delete `mcp-server.mjs` — the tool must stop working. If the handler still answers, the logic never moved.
2. `backend.js` has no domain logic left: no parsing, no hashing, no HTTP, no DB. It maps args → `tools/call` → `{ok,value}`.
3. The value the model sees carries something only the child can know (`serverPid`, a version the child reports).
4. Exactly one copy of each algorithm exists in the pack.

`internalMcp.selfcheck.mjs` enforces (3) against a real child process and fails a wrapper fixture that
answers locally, so this is a gate, not advice.

## Wire behaviour to implement in the server

The server is a small state machine; every one of these has a line in `mcp-server.mjs`.

| Message | Behaviour |
|---|---|
| `initialize` | reply `{protocolVersion, capabilities:{tools:{listChanged:false}}, serverInfo:{name,version}}`. Echo a supported version, otherwise answer with your own |
| `notifications/initialized` | no reply; from here on `tools/list` and `tools/call` are legal. Before it, answer `-32002` |
| `tools/list` | `{tools:[{name, description, inputSchema}]}` — `inputSchema` is the server's own JSON Schema and may be richer than the flat host schema |
| `tools/call` | `{content:[{type:'text',text}], isError}`. **Tool failure is a result with `isError:true`, not a JSON-RPC error** — the model must see the message and retry. Unknown tool/method: `-32602` / `-32601` |
| `notifications/cancelled` | `{requestId, reason}` → abort that call's `AbortController`, emit **no** response for it, keep serving |
| malformed line | `-32700` and carry on; never crash the channel on one bad line |
| stdin EOF / SIGTERM | abort in-flight work and exit 0 |

Other rules:

- **stdout is the wire.** One `console.log` in the server corrupts the stream. Diagnostics go to `stderr`
  (`log()` in the template); the adapter keeps the last lines so a tool error can quote them.
- **Cancellation must reach the work.** `tools/call` runs with an `AbortSignal`; long operations
  (network, timers, subprocesses) must honour it, otherwise the client has cancelled only its own patience.
- **Timeouts come from the client side.** `McpClient` sends `notifications/cancelled` on timeout and drops
  the late reply by request id; a server that keeps working is not a correctness problem, it is a leak.
- **Close is transport-level.** MCP has no `close` method: the adapter ends the child's stdin (server exits
  0), and escalates SIGTERM → SIGKILL after `closeGraceMs`. Never leave the child to the OS.

## Keeping the public contract

An MCP migration must be invisible to the model and to the user:

- `tools.json` tools keep their **names, descriptions, flat parameter schemas and `kind:'native'`**. Ids stay
  `plugin.<slug>.<tool>`. Do not rename a tool because the server calls it something else — map the two
  names in the adapter, or align them.
- `backend.js` keeps `registerTool('<name>', fn)` (the checker greps the literal) and the
  `{ok:true,value} | {ok:false,message}` envelope. **Never throw** into the model.
- `ctx` is forwarded, not dropped: pass `ctx.signal` into `callTool` so a cancelled run cancels the server
  call. `ctx.sessionId` / `runId` / `cwd` are the pack's to use — never invent a session.
- `ui/client.js`, `options.json`, `config.json`, `locales.json` are untouched. The MCP server is not a UI
  feature; if a pack had a status seat, it reads the same config as before.
- Bump `plugin.json` `version` so an installed copy is offered the update.

`tools.json` is the **model-facing** surface; the server may advertise more than you publish. The
template's server exposes `word-count`, `sha256`, `sleep` and `env-audit`; `tools.json` exposes
`word-count`, `sha256` and `status`.

- `sleep` / `env-audit` demonstrate cancellation and prove the child's env in the gate. Replace them with
  your own tools; do not publish a test helper.
- `status` is the pack's **own** handler, and the one legitimate non-forwarding one: it reports the client
  (pid, protocol version, advertised tools) instead of doing the work.

The gate asserts every declared forwarding tool is advertised by the server, not the reverse.

## Spawning it

```js
import { McpClient, childEnv } from './mcp-client.mjs'

const client = new McpClient({
  command: process.execPath,          // the Node/Electron binary already running
  args: [join(PACK_DIR, 'mcp-server.mjs')],
  cwd: PACK_DIR,
  env: childEnv(),                    // allowlist — never {...process.env}
  requestTimeoutMs: 30_000,
})
await client.start()                  // spawn + initialize + initialized
const out = await client.callTool('analyze', args, { signal: ctx?.signal })
// out = { ok:true, value } | { ok:false, message }
```

- Spawn lazily (first call) and `await client.close()` on `before-quit` / `plugin-disabled`.
- `process.execPath` is the Electron binary inside the app; `childEnv()` sets `ELECTRON_RUN_AS_NODE=1` so it
  behaves as Node (plain `node` ignores the flag). Without it the "server" would boot a second app window.
- One client per pack. `start()` is idempotent while the child is alive; if it died, the next call respawns.
- `close()` is final and idempotent: construct a new client to run the server again. The adapter keeps one
  client and replaces it after teardown, so a pack never talks to a half-closed transport.
- A child that dies mid-request rejects every pending call with the exit code and the stderr tail attached —
  the model gets `{ok:false, message}` it can act on, not a hang.

## Shipping

- `mcp-server.mjs` is a normal pack file: it travels with the pack, no `package.json`, no install step, no
  `node_modules`. If it needs a runtime the pack cannot ship, that is a bundling problem to solve in
  `data/`/`runtime/`, not a reason to move execution back into `backend.js`.
- Both seats run `backend.js`; the sandbox worker can spawn a private stdio child the same way, but it has
  no `registerIpcChannel`/`registerRetrieval` and no `bridge.dataRoot`. Feature-detect the optional ports
  (`typeof bridge.onLifecycle === 'function'`) and close the child from whatever teardown you get.
- Verify before shipping: `node apps/desktop/resources/skills/plugin-authoring/internalMcp.selfcheck.mjs`
  (real subprocess MCP exchange + wrapper negative control) and
  `node apps/desktop/scripts/pluginPacks.selfcheck.mjs`.
