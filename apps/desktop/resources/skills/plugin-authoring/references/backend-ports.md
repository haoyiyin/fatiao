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
| **B** — `extension.js` → `createExtensions(api)` returning `{ agentHooks: [(agent) => {…}] }` | runtime-native hooks inside whatever process hosts the run. See below. |
| **C** — `bridge.require('better-sqlite3')` | a pack may keep its own SQLite store (asar-unpacked, bundle-relative). |
| `bridge.host.call(name, args)` | the 15 reviewed host services below. Unknown names throw. |

Every `register*` call returns a disposer; the function your `register(bridge)` returns is the **pack
disposer** the host runs on disable / uninstall / reload — clean up timers, sockets, child processes and
injected globals there.

### `bridge` API (complete)

| Member | Contract |
|---|---|
| `slug` | your pack id (read-only). |
| `require(id)` | the allowlist below; anything else throws at load. |
| `host.call(name, args)` | host services (next section). |
| `registerTool(name, fn)` | a tool declared in `tools.json` (`kind:'native'`); duplicates throw. `fn(args, ctx?)` — see `tools-json.md` for the ctx shape. |
| `registerService(name, fn)` | **PORT A** for your own UI. The name must match `/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/` — a dotted name (`bots.list`) throws **during register()**, which kills the whole pack's tools and services, so keep it camelCase. Duplicates throw. |
| `registerIpcChannel(channel, handler)` | a dedicated IPC channel; the name **must** start with `<slug>:`. |
| `registerRetrieval(fn)` | **PORT C-adjacent**: the retrieval brick — `kind:'retrieval'` tools route here. `fn(sessionId, args)`; may return an `Observation` (`{ok,value|message}`) or a raw value (the host normalizes). One per pack, main seat only, needs `capabilities.retrieval`. |
| `onLifecycle(fn)` | `app-ready` / `plugin-enabled` / `plugin-disabled` / `before-quit` / `plugin-uninstalled`. Lifecycle events are **addressed per slug**: disabling one pack never stops another pack's timers. |
| `onBeforeAgentStart(fn)` / `onAgentSettled(fn)` | per-run hooks in the main seat (the small alternative to PORT B). `before_agent_start` may return `{systemPrompt}` (chained across packs in slug order); `agent_settled` is fire-and-forget after the run. |
| `emitAgentEvent(event)` | push an agent event into the renderer (no active run → no-op). |
| `askRaise(payload)` | raise the host ask-user UI and await the answer (same HITL registry as `plugin_ask_question`). |
| `createChildSession(opts)` | child agent session; resolves to `{abort, dispose, steer, done}`. Requires an active run context. |

### The worker seat is smaller (fail-closed)

`backend.js` is also loaded inside the sandboxed agent worker. There the bridge provides `registerTool`,
`registerService`, `require`, `host.call`, `askRaise`, `emitEvent`, `createChildSession` and
`onLifecycle` — but **not** `registerIpcChannel` / `registerRetrieval`: calling those throws at load
(only that pack's worker-side tools fail). `onLifecycle` in the worker only ever replays `app-ready`.
Keep worker-reachable code free of renderer/IPC assumptions.

### Host conventions worth knowing

- **`setDataRoot` replay**: if your pack registers a `setDataRoot` service, the host calls it at load
  **and again after every backend reload** (workshop update, enable/disable cycle) with the same root —
  that is how a reloaded pack re-learns the data directory its module-level state lost.
- **`config.json` is a full replacement**: `setPluginConfig` accepts only the keys your `options.json`
  declares, replaces the whole object, and masks `password` values before the renderer sees them. Save
  from your UI by merging the edit into a full snapshot of the declared keys, or the stored token gets
  overwritten by its own mask.
- **List seats are scroll-capped by the host**: the left nav, the composer rail and the docks show at
  most **3 rows** (sideways-selected seats scroll one line). Never assume unbounded room.
- **One page per plugin**: `shell.main.plugin` is a list seat; see `seats.md` for the selection event.
- **Capability owner resolution**: several host paths belong to *whichever enabled pack declares a
  capability* — resolved by slug order, fail-closed when nobody declares it. Declare
  `capabilities.selfImprove` and the host feeds the runtime's skill loader from `<dataDir>/evolution/skills`;
  declare `knowledge` (or the generic `retrieval`) and the host forwards its own `knowledge:*` renderer
  channels to your pack's `<slug>:*` channels. So a pack that replaces a first-party one under a
  different slug still owns that path — and a pack that declares nothing gets nothing.
- **One connection owner**: a long-poll / WebSocket / child-process service belongs in `backend.js`
  (the main seat). `extension.js` (the agent seat) may *send* through it, but must never open a
  second poller — two pollers duplicate events and get you rate-limited or 409'd. Share state through
  `dataDir`, not through a module instance (the two seats are different processes).
- **Account/asset lists live in your data dir**: `options.json` cannot hold arrays or objects, so a
  per-bot / per-account list belongs in `<dataDir>/<something>.json` (atomic write), managed through
  PORT A CRUD services, with secrets masked on the way out and a hard cap on the list length. The host
  replays `setDataRoot` after every backend reload, so re-read the file after that instead of trusting
  module-level state.
- **Session rows are host-owned — name them through the two ports, never by writing `sessions/index.json`**:
  the session index (`<dataRoot>/sessions/index.json`) is the single authority for a row's identity,
  group, title and times, and it is a live cache the host rewrites on every run. A pack only ever
  *asks*: `ensureSessionDir` mints/broadcasts the row (with the write-once `firstMessage` title) and
  `setSessionTitle` overwrites that title later (idempotent, existing rows only). Keep the pack's own
  routing registry in `dataDir` and drive titles from it — that is exactly what the `agents` pack does to keep
  every channel conversation labelled `<agent name> · <channel label>` (aligned on first message, on
  rename, after every settled run, and once on boot), without ever touching the host's index file.
| `bridge.registerTool(name, fn)` | a tool declared in `tools.json` (`kind:'native'`). The checker greps for the literal `registerTool('<name>'`. |
| `bridge.onBeforeAgentStart(fn)` / `bridge.onAgentSettled(fn)` | per-run hooks: `before_agent_start` may return `{systemPrompt}` (chained across packs, in slug order); `agent_settled` is fire-and-forget after the run. |
| `bridge.emitAgentEvent(event)` | push an agent event into the renderer (no active run → no-op). |
| `bridge.askRaise(payload)` | raise the host's ask-user UI and await the answer (same HITL registry as `plugin_ask_question`). |
| `bridge.createChildSession(opts)` | run a child agent session (subagent plumbing); resolves to `{abort, dispose, steer, done}`. |

### `host.call` service names (the whole list)

`agentRun`, `invokePluginTool`, `getPluginToolDef`, `ensureSessionDir`, `setPluginConfig`,
`getPluginConfig`, `askRaise`, `memoryOps`, `refineOnce`, `completeOnce`, `modelStoreChanged`,
`annotateMessage`, `agentCancel`, `toolApproval`, `setSessionTitle`, `saveProviderKey`,
`providerKeyStatus`, `providerOAuthLogin`, `providerOAuthLogout`, `providerOAuthCancel`.

That is the whole surface — **20** names. `HOST_SERVICE_ALLOWLIST` in `plugins/hostBridge.ts` is the
authority and `pluginAuthoringSkill.selfcheck.mjs` fails when this list and that array drift apart.

Notes that save a debugging session:

- `completeOnce({system, user})` is a **single-shot, non-streaming** completion on the user's current
  model (host-capped: 100k prompt chars, 4 concurrent calls per pack, 10 min deadline). Packs must
  serialise their own LLM calls.
- **Provider key + OAuth services are slug-bound** (`saveProviderKey` / `providerKeyStatus` /
  `providerOAuthLogin` / `providerOAuthLogout` / `providerOAuthCancel`). The whole contract — the fields
  those services depend on, where the key is stored and what a card receives while a login runs — is in
  **Provider packs** below.
- `agentRun({sessionId, goal, modelOverride?, permissionMode?, attachments?, skillPaths?, callerSlug?, hiddenUserTurn?, botId?})` runs a full agent turn for a session (`hiddenUserTurn: true` keeps this run's trigger prompt out of the chat — only the assistant output lands)
  (streaming, tools, queue). Use it when you want the app's own chat surface to do the work.
  `botId` names the bot the run belongs to (its memory, skills and soul); omit it and the host derives it from
  the session — a pack that only ever acts for the default bot should keep omitting it.
  `permissionMode` = `{approvals: 'auto' | 'skip'}` — that ONE run's tool-approval policy. **Omit it and the
  run gets `'auto'`** (a pack-started run does not inherit the composer's setting), which is what an
  unattended run wants: the gate stays on, a safe in-workspace call is auto-allowed because nobody could
  answer anyway, and an irreversible or outside-the-workspace call is denied fail-closed. `'skip'`
  (composer 跳过 / yolo) turns the gate OFF entirely — pass it only when the pack means it.
  `attachments` = `{name, relPath, size?}[]`, staged **by your pack**: write the bytes to
  `<ensureSessionDir(...).absolutePath>/uploads/<name>` and pass `relPath` **relative to the session dir**
  (`uploads/<name>`). The host inlines small text files into the goal, appends its own
  `[附件] name (uploads/…)` note for the rest, and emits the entries back as `user_message.attachments`
  (one best-effort preview artifact each) — the chat row then renders the same file CARD a composer
  upload gets, which is why a channel pack passes its inbound files here instead of only naming them.
  `skillPaths` = **the skills this one run may load**, as absolute directory paths. Every entry must
  realpath inside `dataRoot` and be an existing directory; a violation fails the run closed. Semantics:
  `undefined` = the global enabled set (default); `[]` = **this run has no skills at all** (do not fall
  back to the global set); a list = exactly those skill directories (the runtime loads each one). This is how a
  pack gives one agent its own skill tree without touching `agent/skills/**`.
  **Fingerprint rule:** the resident agent session is reused only while its prompt inputs match, keyed by
  `computePromptInputsFingerprint({skillPaths, kbs})` in the host. Any new per-run prompt input a pack
  invents must join that fingerprint, or the model keeps the first run's system prompt after the pack
  changes the set (switch agent / edit a skill / toggle "reuse").
  **`callerSlug` is host-injected — do not try to pass it.** The bridge stamps the calling pack's slug
  onto the run; a value you put in `args` is overwritten. It exists for one rule, and it is worth
  knowing as a pack author: **a run your pack started may call your own `plugin_<slug>_*` tools without
  a model approval verdict** (`agent/toolApproval.ts` → Tier 2 "self-config"; the pack already runs
  arbitrary code in main, so a classifier over its own tools adds no safety). Another pack's tools
  inside your run still go through the reviewer, and builtin `bash`/`write` outside the session cwd
  always does.
  **Mounts are not a pack input.** The host's `mounts` normalization happens at the `agent:run` IPC
  boundary for the app's own composer path; `agentRun` has no `mounts` (and no `knowledgeBaseIds`)
  parameter. A pack that needs KB answers calls `plugin.knowledge.ask` — the knowledge pack owns its
  own (stateless) scope.
- `agentCancel({sessionId})` stops that session's active run — same mechanism as the Stop button: the
  native runtime queue is kept, and an unknown/idle session answers `{ok:true, value:{alreadyIdle:true}}`
  instead of throwing.
- `ensureSessionDir({sessionId, firstMessage?, permissionMode?})` creates + broadcasts a session row (this
  is how a plugin's background work becomes visible in the left task list) and **returns the row**:
  `{sessionId, relativeDir, createdDate, folderName, absolutePath, recreated}` — `absolutePath` is the
  session dir you stage `uploads/<name>` under, and `recreated:true` means the id you asked for was
  tombstoned and a fresh one was allocated (use the returned id from then on).
  `firstMessage` becomes the row title
  and is **write-once**: pass it only on the first turn of a conversation, and when that turn has no text
  (a file- or voice-only message) pass a local `YYYYMMDDHHmmss` stamp — an empty string leaves the row
  untitled, which is what the app reserves for "never sent".
  `permissionMode` (`{approvals:'auto'|'skip'}`) is the run-permission hint that rides the broadcast, so
  the row a pack creates announces up front the mode the runs it will fire use (it is a hint on the
  broadcast, not a stored policy — pass the same value to `agentRun`).
- `setSessionTitle({sessionId, title})` renames an **existing** session row after the fact. The title is
  written only into the session index, and the host rejects an unknown or deleted id with `{ok:false}` —
  this service never creates a session, so it makes an EXISTING row's title follow whatever the pack wants
  (the `agents` pack uses it so every channel conversation reads `<agent name> · <channel label>`). It is
  idempotent (an unchanged title writes nothing) and broadcasts `session:changed`, so the sidebar updates
  live without a reload.
- `annotateMessage` attaches durable chips to a chat message.
- `toolApproval` is the host approval gate — call it only inside the agent seat.
- `refineOnce` / `memoryOps` are cross-pack seams (provided by the evolution / memory packs); treat them
  as optional and check the answer's `ok`.

## Provider packs — `provider.json`, sealed keys, OAuth

A pack with a `provider.json` next to its manifest (brick `provider`) makes its models usable in the
composer. Two shapes:

- **ordinary pack** → the host registers a provider whose id is `plugin_<slug>`; its models, wire api
  and headers come from `provider.json`, its key from the host's sealed credential store.
- **adopt-builtin pack** → `provider.json` carries `providerId`, the host registers **nothing**, and
  pi's own builtin provider (id = `providerId`) supplies baseUrl, model list, filtering and token
  refresh. That pack is only the card/log in UI for that provider.

`baseUrl` and `models` (1–16) are required; everything below is optional and validated fail-closed by
`pluginsStore.validateProviderJson` — a bad value disables the provider instead of half-loading it.

| `provider.json` field | Contract |
|---|---|
| `baseUrl` | `http(s)://…`, or a template using only `{{config.<option-key>}}` (e.g. `https://{{config.host}}/compatible-mode/v1`). Any other `{{…}}` is a validation error. |
| `api` | provider-level wire api. One of `SUPPORTED_MODEL_APIS` (`agent/modelCatalog/index.ts`), default `openai-completions`. |
| `authHeader` | default `true`. Set `false` where the wire api puts the key in its own header (`openai-responses`, `azure-openai-responses`, …), so the host does not also write `Authorization`. |
| `models[].api` | per-model override, same enum. Resolution: **model `api` → provider `api` → `openai-completions`**. |
| `models[].reasoning` | default `false` — a reasoning model must say so here; nothing is sniffed from the id. |
| `auth` / `apiKeyConfigKey` | `'config-key'` + a key declared in `options.json` is what a real-API pack uses. Do **not** omit `auth`: the default is `'public'`, which registers the literal runtime key `'public'` and makes the provider look configured before the user pasted anything. |
| `apiKey` | static credential for first-party preset packs (≤ 512 chars, no control chars). Never a real user secret — the sealed store outranks it. |
| `oauth` | a **builtin** flow id (`github-copilot`, `openai-codex` today) or `{ module }` — a basename-only `.js` next to `plugin.json` whose default export is `{ name, login, refreshToken, getApiKey }`. No other keys are allowed in the object; a path separator in `module` is rejected. |
| `providerId` | legal **only** together with `oauth`, and it must equal the `oauth` string. Marks the pack as adopt-builtin. |
| `headers` | extra request headers, interpolated like `baseUrl` (allowlist in `pluginProviders.ts`). |

### Keys: the sealed store, not `config.json`

```js
await bridge.host.call('providerKeyStatus', { providerId: 'plugin_my-pack' }) // → { hasKey: true }
await bridge.host.call('saveProviderKey', { providerId: 'plugin_my-pack', apiKey }) // → { saved: true }
await bridge.host.call('saveProviderKey', { providerId: 'plugin_my-pack', clear: true }) // → { cleared: true }
await bridge.host.call('modelStoreChanged', {}) // composer / model list refresh
```

- Both services are **slug-bound**: a `plugin_*` id is accepted only when it is exactly
  `plugin_<your own slug>` (the host injects the caller slug, you cannot pass another one). Anything else
  — another pack's id, a builtin id, no caller slug — answers `{ok:false, message:'plugin providers may
  only write their own key'}`.
- `providerKeyStatus` answers a **boolean**. There is no read-back of a stored key, not even your own.
- `saveProviderKey` accepts ≤ 8192 chars, refuses an empty key (`apiKey required`) and re-verifies by
  reading back through the same store the runtimes use — `{saved:true}` means the next run can
  authenticate. `clear:true` rides on the same service (there is no third service name) and deletes the
  entry.
- **Precedence at registration**: stored sealed credential → `provider.apiKey` → `auth:'config-key'`
  option value → `public`. So the key you save always outranks whatever the pack's own `config.json` says;
  keep the password option in `options.json` (`required: false`) as the host form's label, and never ship
  a key inside `config.json`.
- An adopt-builtin pack owns no key: it has no `plugin_<slug>` provider and its credential belongs to
  the builtin OAuth flow (`providerOAuthLogin`).

### OAuth: three host services + the two window channels

```js
await bridge.host.call('providerOAuthLogin', { providerId })   // blocks until done / fails
await bridge.host.call('providerOAuthLogout', { providerId })
await bridge.host.call('providerOAuthCancel', {})              // { cancelled: boolean }
```

- **Binding.** A `plugin_*` id only for your own (`plugin_<slug>`). A builtin id (`github-copilot`,
  `openai-codex`) only while an **enabled** pack declares it as `provider.json.providerId` — otherwise
  `provider '<id>' is not managed by an enabled provider pack`.
- `providerOAuthLogin` is **blocking** (device-code / browser is human-paced) but **cancellable**; one
  login at a time (`Login already in progress`). It answers `{providerId}`, drops the cached runtime and
  broadcasts `login_done` + `custom_models_changed` so the composer refreshes.
- `providerOAuthLogout` runs the runtime logout, deletes the sealed entry anyway (the file is the SoR),
  drops the cached runtime and broadcasts. An `environment`-configured credential refuses logout.
- `providerOAuthCancel` aborts the in-flight login and rejects every pending prompt (`Login cancelled`).
  With nothing in flight it answers `{cancelled:false}` — not an error, so a card can call it on unmount.
- The host opens the verification URL itself; the card only renders what it is told. Two channels:

| Channel (renderer) | Payload |
|---|---|
| `window.api.onModelAuthEvent(cb)` | `{type:'device_code', userCode, verificationUri, code, verificationUrl}` — show the code, offer 打开验证页; `{type:'auth_url', url, opened}`; `{type:'info', message}`; `{type:'login_done', providerId}`; `{type:'custom_models_changed'}` |
| `window.api.onModelAuthPrompt(cb)` | `{requestId, type, message, placeholder, options?}` — `type:'select'` carries `options[{id,label}]`, others are free-text. Answer with `window.api.modelAuthAnswer(requestId, value)`; an unanswered prompt times out after 5 minutes |

Both subscribers return an unsubscribe function — call it when the card unmounts, or a remount stacks
listeners. A bad `oauth` reference (unknown builtin id, missing/broken `{module}` export) skips **that**
provider with one log line; it never throws at boot.

## PORT B — agent hooks (`extension.js`)

```js
export function createExtensions(api) {
  return {
    agentHooks: [
      // `agent` is the runtime's extension api (on / registerTool / …) — the
      // SAME object the host passes in; only the parameter name is yours.
      (agent) => {
        agent.on('before_agent_start', (e) => ({ systemPrompt: e.systemPrompt + '\n\nEXTRA' }))
        agent.on('context', (e) => ({ messages: rewrite(e.messages) }))       // deep prompt control
        agent.on('before_provider_request', (payload) => tweakSampling(payload))
        agent.on('message_end', (e) => ({ message: postProcess(e.message) }))
        agent.on('input', (e) => e)                                           // user text before the run
      },
    ],
  }
}
```

**Renamed contract + compat:** the entry file is `extension.js` exporting
`createExtensions(api)`. Packs published before the rename (`pi-extension.js` /
`createPiExtensions`) keep loading unchanged as a **deprecated fallback** — per pack the new name wins,
and when both files exist the legacy one is ignored with a deprecation log.

- `agentHooks` is a **generic key**: no capability needed, and any enabled pack may use it. It is
  loaded in **both seats** (main and worker), so keep it seat-agnostic.
- Available events include `before_agent_start`, `context`, `before_provider_request`,
  `before_provider_headers`, `after_provider_response`, `message_start/update/end`, `tool_call`,
  `tool_result`, `agent_start/end/settled`, `turn_start/end`, `session_*`, `input`.
- **`context` is the deep hook**: it receives the outgoing message array and may return a replacement —
  this is how a pack injects content at a specific depth instead of only appending to the system
  prompt. Messages must be **block arrays** (`[{type:'text',text}]`) for `user`/`assistant`; a string
  assistant message makes pi-ai's estimator and `transformMessages` throw.
- Hook errors are swallowed by the runtime's runner (the run continues), but a **system-prompt replacement
  discards whatever other packs appended**, so either append to `e.systemPrompt` or expose an opt-in.
- `api` shape: `{ slug, dataRoot, agentDir, dataDir, sessionId, cwd, require, hostCall, log, seat,
  createChildSession?, emitEvent?, askRaise? }`. `hostCall(name,args)` reaches the same service list as
  `bridge.host.call`.
- Do not read the model registry from the hook context: the pinned runtime has no `complete` there — use
  `hostCall('completeOnce', …)`.

### `bridge.require` allowlist (exact ids)

`koffi`, `linkedom`, `turndown`, `@mozilla/readability`, `electron`, `@ff-labs/fff-node`,
`better-sqlite3`, `node:fs`, `node:path`, `node:child_process`. Anything else throws at load — a pack
cannot reach arbitrary host modules through this port (that is the containment boundary).

## Multi-channel packs (the agents shape)

One pack may serve several transports. the `agents` pack is the reference: an agent-first pack with five
channel adapters and ONE UI file.

```
agents/
  backend.js                 the only long-connection owner (main seat)
  extension.js               PORT B: persona + channel appendix by sessionId
  agents.js / bindings.js    agent records + which agent owns which bot
  sessionmap-core.js         roomKey + sticky session ids (ONE producer)
  filekey.js / qr.js         shared helpers — exactly one copy, channels import ../../
  channels/
    <id>/index.js            the adapter (see below)
    registry.js              auto-discovers channel directories
```

Adapter contract (frozen in the pack's `channels/CONTRACT.md`):

```js
export const id = 'telegram'                 // MUST equal the directory name
// label/caps are UI hints; createRuntime is side-effect free
export function createRuntime(deps) {
  return { start, stop, status, service(method, args),
           agentIdForBot(botId), hooks, tools }
}
```

Rules that keep N channels in one process sane:

- **One connection owner.** Pollers, websockets and child processes start in `start()` and stop in
  `stop()` inside the main-seat runtime. The agent seat's `hooks` only send; never open a second listener.
- **Per-channel state lives under `deps.dataDir(channel)`**, channel settings in its own `config.json` —
  NOT in `options.json` (that file is a full replacement of scalar keys). Secrets stay on disk and the
  UI only ever receives masks ('••••' echo = keep the stored value).
- **Fail closed per channel**: a broken adapter contributes nothing; the pack logs and keeps going.
- **Methods** are plain identifiers (`/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/`). A dotted name (`bots.list`)
  throws at `register()` time and kills the whole pack (the host rejects it).
- **Session identity is derived once**: `roomKey = <agentId>|<channel>|<botId>|<peerKey>` and one hash
  producer for ids. If you migrate old sessions, rewrite the keys instead of the ids so history keeps
  resolving.
- **Discovery is by directory**: adding a channel adds a directory — registry, UI sections and
  selfchecks pick it up (see `agents/ui/client.js` for the sectioned single-file UI pattern).

## Data

- **Your data root is `dataDir`** (`<dataRoot>/agent/plugins/<slug>/data`). It is excluded from workshop
  hashes and preserved across pack updates, so it is the right place for user data. Never write outside
  it (plus the session cwd the host hands you).
- Write atomically (tmp file + `renameSync`); tolerate corrupt JSON on read (log + treat as empty) —
  the pack must not throw into a run because a file got truncated.
- Reads are cheap to cache by `mtimeMs`; the agent seat is a different process from the host, so anything
  the UI writes must be re-read from disk rather than kept only in memory.

## Failure rules

- `register()` must not throw for a recoverable problem. A throw means **the whole pack's tools vanish**
  for that seat (fail-closed), which looks to the user like "the plugin does nothing".
- Hooks must never throw into the run: wrap the body, `log(...)`, return `undefined`.
- Keep secrets out of logs and events; error strings reach the model.

## Rebuild rule

`backend.js` / `extension.js` are **not** part of the app bundle — they load from disk, so editing
them needs a pack reload (toggle in 设置 → 插件) rather than a rebuild. The exception is host files
reachable from the worker bundle (`src/main/agent/sandbox/**`, `pluginHost/packPiExtensions.ts`,
`agent/piSession.ts`): after changing those, rebuild with
`node ../../node_modules/vite/bin/vite.js build -c electron.vite.worker.config.ts` from `apps/desktop`
and restart the app.
