# tools.json — tools the model may call

Every entry becomes `plugin.<slug>.<name>` and is **Stage-1 (no approval)** once the pack is enabled:
enablement is the trust boundary, so a tool must be safe to run unattended.

```json
{ "tools": [ { "name": "search", "kind": "http", "description": "…", "parameters": { … } } ] }
```

Six kinds:

| Kind | Required fields | Executed by |
|---|---|---|
| `http` | `url` (https), optional `method` `headers` `body`, `timeoutMs` | host (fetch) |
| `text` | `template` (`key={{who}}`), `parameters` | host (pure template) |
| `artifact` | `fileName`, `content` | host (writes into the session cwd) |
| `retrieval` | `parameters` (free shape) | the pack's `registerRetrieval` (needs `capabilities.retrieval`, main seat only) |
| `desktop` | `target` = a host registry tool name (`a.b.c`) | host registry, gated by `capabilities.desktopBridge` containing `target` |
| `native` | nothing extra; the pack's `backend.js` calls `bridge.registerTool(name, fn)` | the pack |

## Parameter schema rules

- **`http` / `text` / `artifact` / `native` (host seat) must be FLAT**: `{type:'object', properties:{…}}`
  where every value is `string` / `number` / `integer` / `boolean`. Arrays, nested objects and
  `enum`-only shapes are rejected at load — pass structured data as a JSON **string** field and parse it
  in the handler. `enum` on a scalar `type` is fine.
- **Property NAMES must be safe slugs**: `^[a-z0-9]+(?:-[a-z0-9]+)*$` — so `job-id`, never `jobId`.
  The gate rejects the whole tool when any key fails (`pluginToolSpec.validParamSchema` → `isSafeSlug`),
  and a camelCase key silently loses that parameter at load with only a `skip bad tool` warning. Accept
  the camelCase spelling inside the handler if you want to be lenient with callers.
- `retrieval` / `desktop` may use a richer shape.
- `pluginsPacks.selfcheck` greps `backend.js` for the literal `registerTool('<name>'` for every native
  tool, so the names must match exactly.

## `native` tools with `seat:'agent'`

Add `"seat": "agent"` to run the handler **in the agent seat** (inside a run, with run identity):

```json
{
  "name": "remember", "kind": "native", "seat": "agent",
  "description": "…",
  "promptSnippet": "one line shown in the tool list",
  "promptGuidelines": ["short imperative rule", "another"],
  "silent": true,
  "parameters": { "type": "object", "properties": { "text": { "type": "string" } }, "required": ["text"] }
}
```

- Agent-seat tools take a **full JSON Schema** (nesting allowed) — they are handed to pi directly, not
  through the flat host gate.
- The handler receives `(args, ctx)` — **both seats** pass one, not just the agent seat:
  `{ sessionId, runId, seat:'main', signal? }`, plus `cwd` whenever a live run context has one (agent-seat
  tools always, host-seat tools since the 2026-09-29 change). `sessionId` is `null`
  outside a run and `ctx` itself is `undefined` when the call has no session at all, so fail closed
  instead of guessing a conversation.
- `silent: true` hides the tool from the chat rows; `promptSnippet` / `promptGuidelines` shape how the
  model is told to use it.
- Implementations live in `backend.js`; the same file is loaded in the sandbox seat, so keep them
  dependency-free and never rely on main-only ports.

## Writing the handler

```js
bridge.registerTool('search', async (args, ctx) => {
  try {
    const q = String(args.q ?? '')
    if (!q) return { ok: false, message: 'q required' }
    return { ok: true, value: await doSearch(q) }
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) }
  }
})
```

- Return `{ok:true, value}` / `{ok:false, message}`; **never throw** into the model.
- Errors that reach the model cost a turn: reject with a message that says what to change.
- Keep the description actionable ("Use when …"), not a feature list; the model only sees that text.
- Secrets never appear in `tools.json`, the description, or the returned value.

## Choosing a kind

- Reaching a service over HTTP → `http` (with `{{config.key}}` for credentials).
- Pure text reshaping → `text`.
- Producing a file the user should see → `artifact` (then the model can `artifact.import` it).
- Anything else (files, processes, DB, IPC, LLM) → `native` + `backend.js`; that is also the only way to
  get side effects.
