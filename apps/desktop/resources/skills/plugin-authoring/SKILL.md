---
name: plugin-authoring
description: "Build or extend a Fatiao **plugin** — a disk pack (plugin.json + optional provider.json / tools.json / options.json / ui/client.js / backend.js / extension.js), a private stdio MCP server its tools run in. Use whenever the user asks for a plugin, an integration, a provider, custom tools, a UI seat, an agent hook, or 'make this reusable' inside the app. Covers the 23 seats, the 6 tool kinds, the pack-private MCP server shape (templates/internal-mcp), the capability keys, the two execution seats (main + sandbox worker), and the verification/publish path. NOT for skills (SKILL.md) — that is write-a-skill / skill_author."
version: 0.2.0
author: haoyiyin
license: AGPL-3.0-only
platforms: [windows, macos, linux]
---

# Authoring a Fatiao plugin

A plugin is a **brick pack** the app loads at run time: a directory with a `plugin.json` manifest plus
whatever pieces it needs. It is not a skill (a `SKILL.md` is prose for the model) and not host code
(you cannot change `src/**` from a plugin).

```
<dataRoot>/agent/plugins/<slug>/          # SoR — the user's runtime copy
  plugin.json        manifest (api:2)      #   REQUIRED
  backend.js         execution layer       #   side effects, services, tools, hooks
  extension.js       agent hooks           #   prompt/message surgery inside the run
  tools.json         tool declarations     #   what the model may call
  provider.json      OpenAI-compatible endpoint (models)
  options.json       config form           #   keys land in config.json
  config.json        user values           #   NEVER ship this (user asset)
  ui/client.js       seat UI (renderer)
  locales.json       i18n brick
  PLUGIN.md          README (never fed to the model)
```

Authoring target on **this** machine is `resources/plugins/<slug>/` (bundled/repo pack) or, for a
user plugin, `dataRoot/agent/plugins/<slug>/` — use the `plugin.author` tool for declarative packs and
`write` for `backend.js` / `extension.js` (the tool has no field for those).

## Workflow

1. **Classify the ask.** Plugin vs skill — "做个插件 / integration / provider / tools / UI in the app"
   → here; "教我怎么做 X / 写个指南" → `skill_author`. A plugin that only *describes* behaviour is a
   skill in disguise; do not ship an empty pack.
2. **Pick the bricks.** Only what the ask needs:

   | Need | Brick |
   |---|---|
   | the model must reach an API / another LLM | `provider.json` (or an `http` tool) — wire `api`, sealed key, OAuth in `references/backend-ports.md` |
   | deterministic in-app actions the model can call | `tools.json` (`http`/`text`/`artifact`) |
   | real code: files, DB, spawned processes, IPC | `backend.js` (see `references/backend-ports.md`) |
   | prompt/message control inside a run | `extension.js` + `agentHooks` |
   | user-facing settings | `options.json` (+ `config.json` values) |
   | anything on screen | `ui/client.js` (see `references/seats.md`) |
   | non-English UI text | `locales.json` |
   | a tool whose work needs a real program (and the user may want it outside Fatiao too) | `backend.js` + a **pack-private stdio MCP server** — see `references/internal-mcp.md`, copy `templates/internal-mcp/` |

3. **Write the pack** in this order: `plugin.json` → pieces → `backend.js` → `ui/client.js`.
4. **Verify before telling the user it works:**
   - `node apps/desktop/scripts/pluginPacks.selfcheck.mjs` (manifest / tool schema / native registration /
     client.js dry-run over every repo pack — a red line names your file),
   - any selfcheck the pack ships (`<thing>.selfcheck.mjs`, plain `node`, no framework),
   - `node apps/desktop/src/main/validateClientJs.selfcheck.mjs` if you touched registrations.
5. **Hand off.** Enabling/disabling and reload happen in 设置 → 插件; `backend.js`/`extension.js`
   changes need the pack reloaded (toggle off/on) and a **worker rebuild** when the file is
   worker-reachable (see `references/publishing.md`).

## Hard rules

1. **No new dependencies.** `backend.js` imports `node:*` only (plus the reviewed `bridge.require`
   allowlist) and, if the pack ships a private MCP server, `./mcp-client.mjs`. A pack-private server
   imports `node:*` only too: it is copied into a user pack, not installed. `ui/client.js` has no imports at all — `React`/`antd` arrive as closure symbols.
2. `ui/client.js` is a **plain JS string** executed with `new Function('React','antd', src)`: no JSX, no
   `import`/`require`, no top-level `await`; it must return a function (or `{apply}`) that registers at
   least one seat.
3. **Manifest is bilingual**: `name`/`description` (Chinese) + `nameEn`/`descriptionEn` (English), each
   description ≤ 400 chars. `id` must equal the directory slug.
4. **Seat names are a closed set.** Never invent one; run `plugin.list` first and read
   `references/seats.md`. When the requested position is not in the set, ask once with 2–3 nearest
   `where` labels (or offer "no UI for now") instead of faking a location with `position:fixed`.
5. **One pack = one concept.** Do not bundle unrelated features to save a restart.
6. **Secrets never enter `tools.json`, logs, or events.** User keys live in the host's **sealed
   credential store**, written by `saveProviderKey` (a provider pack can only write `plugin_<its own
   slug>`); `config.json` holds non-secret values only, and `provider.json`'s static `apiKey` is for a key
   that is intentionally public (a first-party preset).
7. **Every declared thing must be consumed.** No decorative `options.json` entries, no `tools.json`
   entry without a handler, no capability key you do not actually gate on.
8. **A pack-private MCP server owns the execution; the adapter only forwards.** Its tools keep the
   public ids, descriptions and flat schemas in `tools.json`; `ui/client.js` / `options.json` /
   `config.json` are unchanged; and the work runs *inside the server process*, not in the handler
   behind an MCP-shaped pipe. Spawn it with the env allowlist (`childEnv()`), never `...process.env`:
   `references/internal-mcp.md`, `templates/internal-mcp/`.
9. **Fail closed, never throw at the user.** A pack that cannot initialise logs and disables itself;
   hooks return `undefined` on error so the run continues as if the pack were absent.
10. **Never write to another pack's directory and never ship `config.json`/`data/`** — both are user
    assets (`data/` is excluded from workshop hashes and survives updates).
11. **English tool ids** (`plugin.<slug>.<tool>`), Zod/JSON-Schema validation only, and user-visible
    strings go through i18n.

## The host surface at a glance

Everything a pack may call, and where it is documented:

| Surface | What it gives you | Doc |
|---|---|---|
| `bridge.*` (backend.js, main + worker seat) | `require` (allowlist), `host.call` (15 services), `registerTool`, `registerService`, `registerIpcChannel` (`<slug>:` only), `registerRetrieval`, `onLifecycle`, `onBeforeAgentStart`/`onAgentSettled`, `emitAgentEvent`, `askRaise`, `createChildSession`; the worker seat omits the IPC/retrieval pair | `references/backend-ports.md` |
| `host.call` services | `agentRun` (**incl. `attachments` → the chat row renders a real file card**, **`skillPaths`** = this run's skill dirs, absolute + inside `dataRoot`, `[]` = no skills; **`callerSlug` is host-injected** and a run your pack started may call **your own** `plugin_<slug>_*` tools without a model verdict), `agentCancel`, `ensureSessionDir`, `setSessionTitle` (rename an EXISTING session row; unknown/deleted ids answer `{ok:false}`, never creates), `setPluginConfig`/`getPluginConfig`, `completeOnce`, `annotateMessage`, `askRaise`, `toolApproval`, the cross-pack seams `memoryOps`/`refineOnce`, `invokePluginTool`, `getPluginToolDef`, `modelStoreChanged`, and the provider trio `saveProviderKey`/`providerKeyStatus` + `providerOAuthLogin`/`providerOAuthLogout`/`providerOAuthCancel` (slug-bound) | `references/backend-ports.md` |
| `extension.js` (PORT B) | `createExtensions(api)` → `agentHooks: [(agent) => …]`: `before_agent_start`, `context`, `before_provider_request`, `message_end`, `input`, … — works in both seats, no capability needed. The pre-rename names (`pi-extension.js` / `createPiExtensions`) still load as a deprecated fallback | `references/backend-ports.md` |
| `ui/client.js` ctx | `slots` (register seats), `t`, `chrome` (`get`/`pins`/`defaults`), `settings.locale`, `config` (masked), `fatiao` (event bus + `composer` + `ask` + `system`), `assets` (pack files + 1 GB cache, envelope), `net.fetch` (loopback only, envelope), `host.call` (PORT A, throws on failure) | `references/client-js.md` |
| Seats | 24 declared holes, kinds single/list/chain, owner props per seat, list seats are **scroll-capped by the host** (≈3 rows / one line) | `references/seats.md` |
| Capabilities | the `plugin.json` `capabilities` keys that gate host features (families, prompt, knowledge, model, memory, todo, askUser, schedule, subagent, …); the `clipboard`/`systemNotify` families are retired and the `promptAppendix` placeholders are **unfed** | `references/capabilities.md` |
| Tools | `tools.json` kinds (`http`/`text`/`artifact`/`retrieval`/`desktop`/`native`), the flat-schema gate, `seat:'agent'`, the handler ctx; a **pack-private stdio MCP server** for tools that need real code (`templates/internal-mcp/`) | `references/tools-json.md`, `references/internal-mcp.md` |
| Packaging | workshop upload, updates, `data/` exclusion, tombstones | `references/publishing.md` |

## Where to look next

| Question | Read |
|---|---|
| What can `backend.js` do? Which ports exist in the main seat vs the sandbox worker? Where does it run? Per-run skills (`skillPaths`)? How does one pack serve several transports? What may `provider.json` declare (wire `api`, `authHeader`, per-model `reasoning`, `oauth`, `providerId`), and how does a provider pack store its key? | `references/backend-ports.md` |
| Which seat do I mount in? What props do I get? How do I build a whole page? | `references/seats.md` |
| Which capability keys exist and what do they unlock? | `references/capabilities.md` |
| How do I declare a tool the model can call? | `references/tools-json.md` |
| The tools need a real program behind them: how do I ship a private MCP server and keep the same tool ids? | `references/internal-mcp.md` |
| How do I write `ui/client.js` that survives the dry-run? | `references/client-js.md` |
| How do I ship it (bundle, workshop, updates)? | `references/publishing.md` |

Parity is enforced: `src/main/pluginAuthoringSkill.selfcheck.mjs` fails when the seat / capability /
kind / allowlist tables in these references drift from the code. Update the reference, then re-run it.
