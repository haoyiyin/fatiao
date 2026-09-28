# backend.js — the execution layer, and the two seats it runs in

`backend.js` is the only place a pack may run real code. It is a plain ESM module with a **single
export**:

```js
export function register(bridge) {
  // register tools / services / hooks here
}
```

Loaded by `pluginRuntime.loadPackBackend` (main seat) and `workerAgentBackends` (sandbox seat) through
`pathToFileURL`, once per slug per process. Rules: pure ESM, **no top-level `await`**, no host imports
(`src/**` is unreachable), `node:*` builtins only, plus the reviewed `bridge.require` allowlist.

## The two seats

| | main seat (`inproc` runs) | sandbox seat (worker, the default for chat runs) |
|---|---|---|
| when | `settings.agentSandbox = false`, or the host's own boot | sandboxed agent runs (default) |
| `bridge.dataRoot` / `dataDir` | ❌ not set — read `FATIAO_DATA_ROOT` env or the `setDataRoot` service (the host re-applies it on every load) | ✅ set |
| `bridge.require(id)` | ✅ allowlist | ✅ allowlist |
| `registerTool` / `registerService` | ✅ | ✅ |
| `host.call(name, args)` | ✅ | ✅ |
| `onLifecycle(fn)` | ✅ full lifecycle | ✅ **`app-ready` once**, right after register |
| `onBeforeAgentStart` / `onAgentSettled` | ✅ | ✅ |
| `registerIpcChannel` / `registerRetrieval` | ✅ | ❌ **absent** (fail-closed: calling it throws and the pack loses its tools) |
| `dataRoot` source | env `FATIAO_DATA_ROOT`, or register a `setDataRoot` service (the host invokes it on every load — the bridge carries no root) | env, or `bridge.dataRoot` (the worker never calls `setDataRoot`) |

Two habits follow from this table:

1. **Feature-detect optional ports** — `if (typeof bridge.onLifecycle === 'function') …` — so a future
   seat that lacks one does not take the whole pack down.
2. **Never assume a service the other seat provides.** Anything that only exists in main (e.g. an
   Electron window) must degrade with a log line in the worker seat.

## Ports

| Port | What it is |
|---|---|
| **A** — `registerService(name, fn)` | your UI half calls it with `ctx.host.call(name, args)` (`plugins:call` → `invokePluginService`). Envelope: the returned value becomes `{ok:true,value}`, a thrown `Error` becomes `{ok:false,message}`. Slug-bound and gated on the pack being enabled. |
| **B** — `pi-extension.js` → `createPiExtensions(api)` returning `{ agentHooks: [(pi) => {…}] }` | pi-native hooks inside whatever process hosts the run. See below. |
| **C** — `bridge.require('better-sqlite3')` | a pack may keep its own SQLite store (asar-unpacked, bundle-relative). |
| `bridge.host.call(name, args)` | the 14 reviewed host services below. Unknown names throw. |
| `bridge.registerTool(name, fn)` | a tool declared in `tools.json` (`kind:'native'`). The checker greps for the literal `registerTool('<name>'`. |
| `bridge.onBeforeAgentStart(fn)` / `bridge.onAgentSettled(fn)` | per-run hooks: `before_agent_start` may return `{systemPrompt}` (chained across packs, in slug order); `agent_settled` is fire-and-forget after the run. |
| `bridge.emitAgentEvent(event)` | push an agent event into the renderer (no active run → no-op). |
| `bridge.askRaise(payload)` | raise the host's ask-user UI and await the answer (same HITL registry as `plugin_ask_question`). |
| `bridge.createChildSession(opts)` | run a child pi session (subagent plumbing); resolves to `{abort, dispose, steer, done}`. |

### `host.call` service names (the whole list)

`agentRun`, `invokePluginTool`, `getPluginToolDef`, `ensureSessionDir`, `setPluginConfig`,
`getPluginConfig`, `askRaise`, `memoryOps`, `refineOnce`, `completeOnce`, `modelStoreChanged`,
`annotateMessage`, `agentCancel`, `toolApproval`.

Notes that save a debugging session:

- `completeOnce({system, user})` is a **single-shot, non-streaming** completion on the user's current
  model (host-capped: 100k prompt chars, 4 concurrent calls per pack, 10 min deadline). Packs must
  serialise their own LLM calls.
- `agentRun({sessionId, goal, permissionMode, attachments?})` runs a full agent turn for a session
  (streaming, tools, queue). Use it when you want the app's own chat surface to do the work.
  `attachments` = `{name, relPath, size?}[]` already staged in the session (`uploads/<name>` layout);
  the host inlines small text files into the goal, notes the rest by path, and emits them back as
  `user_message.attachments` (one preview artifact each) — the chat row then renders the same file CARD
  a composer upload gets, which is why a channel pack passes its inbound files here.
- `agentCancel({sessionId})` stops that session's active run — same mechanism as the Stop button: the
  native pi queue is kept, and an unknown/idle session answers `{ok:true, value:{alreadyIdle:true}}`
  instead of throwing.
- `ensureSessionDir({sessionId, firstMessage?})` creates + broadcasts a session row (this is how a
  plugin's background work becomes visible in the left task list). `firstMessage` becomes the row title
  and is **write-once**: pass it only on the first turn of a conversation, and when that turn has no text
  (a file- or voice-only message) pass a local `YYYYMMDDHHmmss` stamp — an empty string leaves the row
  untitled, which is what the app reserves for "never sent".
- `annotateMessage` attaches durable chips to a chat message.
- `toolApproval` is the host approval gate — call it only inside the pi seat.
- `refineOnce` / `memoryOps` are cross-pack seams (provided by the evolution / memory packs); treat them
  as optional and check the answer's `ok`.

## PORT B — agent hooks (`pi-extension.js`)

```js
export function createPiExtensions(api) {
  return {
    agentHooks: [
      (pi) => {
        pi.on('before_agent_start', (e) => ({ systemPrompt: e.systemPrompt + '\n\nEXTRA' }))
        pi.on('context', (e) => ({ messages: rewrite(e.messages) }))          // deep prompt control
        pi.on('before_provider_request', (payload) => tweakSampling(payload))
        pi.on('message_end', (e) => ({ message: postProcess(e.message) }))
        pi.on('input', (e) => e)                                              // user text before the run
      },
    ],
  }
}
```

- `agentHooks` is a **generic key**: no capability needed, and any enabled pack may use it. It is
  loaded in **both seats** (main and worker), so keep it seat-agnostic.
- Available events include `before_agent_start`, `context`, `before_provider_request`,
  `before_provider_headers`, `after_provider_response`, `message_start/update/end`, `tool_call`,
  `tool_result`, `agent_start/end/settled`, `turn_start/end`, `session_*`, `input`.
- **`context` is the deep hook**: it receives the outgoing message array and may return a replacement —
  this is how a pack injects content at a specific depth instead of only appending to the system
  prompt. Messages must be **block arrays** (`[{type:'text',text}]`) for `user`/`assistant`; a string
  assistant message makes pi-ai's estimator and `transformMessages` throw.
- Hook errors are swallowed by pi's runner (the run continues), but a **system-prompt replacement
  discards whatever other packs appended**, so either append to `e.systemPrompt` or expose an opt-in.
- `api` shape: `{ slug, dataRoot, agentDir, dataDir, sessionId, cwd, require, hostCall, log, seat,
  createChildSession?, emitEvent?, askRaise? }`. `hostCall(name,args)` reaches the same service list as
  `bridge.host.call`.
- Do not read the model registry from the hook context: the pinned pi has no `complete` there — use
  `hostCall('completeOnce', …)`.

### `bridge.require` allowlist (exact ids)

`koffi`, `linkedom`, `turndown`, `@mozilla/readability`, `electron`, `@ff-labs/fff-node`,
`better-sqlite3`, `node:fs`, `node:path`, `node:child_process`. Anything else throws at load — a pack
cannot reach arbitrary host modules through this port (that is the containment boundary).

## Data

- **Your data root is `dataDir`** (`<dataRoot>/agent/plugins/<slug>/data`). It is excluded from workshop
  hashes and preserved across pack updates, so it is the right place for user data. Never write outside
  it (plus the session cwd the host hands you).
- Write atomically (tmp file + `renameSync`); tolerate corrupt JSON on read (log + treat as empty) —
  the pack must not throw into a run because a file got truncated.
- Reads are cheap to cache by `mtimeMs`; the pi seat is a different process from the host, so anything
  the UI writes must be re-read from disk rather than kept only in memory.

## Failure rules

- `register()` must not throw for a recoverable problem. A throw means **the whole pack's tools vanish**
  for that seat (fail-closed), which looks to the user like "the plugin does nothing".
- Hooks must never throw into the run: wrap the body, `log(...)`, return `undefined`.
- Keep secrets out of logs and events; error strings reach the model.

## Rebuild rule

`backend.js` / `pi-extension.js` are **not** part of the app bundle — they load from disk, so editing
them needs a pack reload (toggle in 设置 → 插件) rather than a rebuild. The exception is host files
reachable from the worker bundle (`src/main/agent/sandbox/**`, `pluginHost/packPiExtensions.ts`,
`agent/piSession.ts`): after changing those, rebuild with
`node ../../node_modules/vite/bin/vite.js build -c electron.vite.worker.config.ts` from `apps/desktop`
and restart the app.
