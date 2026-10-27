# Capabilities — the manifest's declarative gates

`plugin.json` → `capabilities` is the **only** runtime privilege declaration. Nothing else decides what
a plugin may turn on: `capabilityEnabled(dataRoot, key)` answers "does some *enabled* pack declare this
key truthily", and without a dataRoot every key is closed (fail-closed deny).

Rules that follow:

- **Presence = on.** Declaring a key is the whole act; the host does not check who you are.
- **Two packs declaring the same key is normal** for the "any consumer may use it" keys, but for the
  single-occupant keys (below) the **first declarer in slug order wins**.
- **Deleting/ disabling a pack closes its keys again** for everyone (e.g. remove the knowledge pack →
  `capabilities.knowledge` has no declarer → KB navigation, `@` picker and the sidecar all disappear).
- Unknown keys are rejected by the strict schema — do not invent one.

## The keys (26, exactly these)

| Key | Shape | Unlocks |
|---|---|---|
| `sessionContext` | bool | session/run identity interpolated into your tool args |
| `sessionAttachments` | string[] | the attachment fields forwarded to your tool calls |
| `sessionFiles` | bool | the session's file surface for your tools |
| `artifacts` | bool | artifact interop |
| `inputMutex` | bool | your tool runs under the composer's input mutex |
| `composer` | `{draft?: 'rw'\|'ro', attachments?: bool}` | write the composer draft / manage attachments |
| `messageStream` | bool | stream your own assistant messages into the chat |
| `todo` | bool | your tool may drive the host todo store |
| `askUser` | bool | your tool may raise the host ask-user UI |
| `subagent` | bool | your tool may spawn child sessions |
| `desktopBridge` | string[] | the registry tool names your `kind:'desktop'` tools may forward to |
| `retrieval` | bool | a retrieval tool (`registerRetrieval`, main seat only) |
| `knowledge` | bool | the KB feature family (nav, sidecar ingest/query, `plugin.knowledge.ask`) — the old composer `@` mount picker is gone (zero-state KB, 2026-09-29) |
| `model` | bool | custom-model CRUD |
| `memory` | `{write: bool}` | memory search; `write:true` also unlocks writes |
| `schedule` | bool | your pack's periodic tick (`setInterval`) is allowed |
| `media` | bool | the main window may request microphone/screen permissions |
| `prompt` | bool | your `options.json` `prompt` is the app's system-prompt template (first declarer wins) |
| `promptAppendix` | `{template: string}` | your template is appended to the system prompt (`{{kbs}}`, `{{mounts.<type>}}` placeholders; **nothing in the product feeds them today**, see below) |
| `selfImprove` | bool | the self-improvement harness tools |
| `windowsOps` | bool | the Win32 koffi tool family (mouse/key/vision/window) is registered |
| `web` | bool | `web.*` tools |
| `browser` | bool | `browser.*` tools |
| `file` | bool | `file.*` tools (search/grep index) |
| `deck` | bool | reserved: the legacy slides/deck host tool family (`deck.*`) was retired with the `fatiao-slides` skill (slides now run in the open-slide workspace); **no bundled declarer today** |
| `defaultModel` | `{providerId, modelId}` | the model a fresh install starts on (first declarer in slug order wins) |

Family keys (`web`/`file`/`browser`/`windowsOps`) work as a pair: declaring one registers
that tool family in Stage-1 (no approval) and removing the declaration makes the family unregistered
(fail-closed deny — the model cannot even see it). `deck` is the exception, and it is now a dead
key: it used to be declared by the bundled `fatiao-slides` skill, which retired (slides moved to the
open-slide workspace), so nothing declares it and the family is unregistered.

The `clipboard` family is retired — no bundled pack declares it and its host executor is deleted —
as is `systemNotify` (the notify pack went away). Both keys were removed from the schema, so
declaring either is now a manifest validation error.

## Single-occupant keys

- `prompt` — the product's system-prompt template. Multiple declarers → **slug order**, first non-blank
  wins. If you are not the app's prompt owner, do not declare it: use `promptAppendix` instead.
- `defaultModel` — the model a fresh install lands on; see the table row above. A user's own choice
  always outranks it.

## `promptAppendix`

```json
{ "capabilities": { "promptAppendix": { "template": "## My plugin\n\nUse `plugin.my-pack.do` when …" } } }
```

- Rendered at run start and appended to the system prompt. `{{kbs}}` (JSON array of the session's KB
  list) and `{{mounts.<type>}}` (JSON of that mount value) are substituted; unknown placeholders render
  as an empty string, never an error.
- **Nothing in the product feeds either input today** (the composer `@` picker and the pack mount scope
  were removed with the zero-state KB change on 2026-09-29), so a pack's own appendix sees `[]` / empty
  in practice. Treat them as a generic templating hook a future caller may fill, not as a way to read
  mounts yourself — a pack has no API to pass mounts into a run.
- Write it in **English**, keep it short, and delete a block when the capability stops existing — a
  plugin that ships no appendix contributes nothing (no error).
- Only the packs whose capabilities are enabled contribute; two packs' appendices stack.

## Provider packs: `provider.json` needs no capability

Shipping a `provider.json` (brick `provider`) is **not** gated by any key in this table: an enabled pack
with a schema-valid manifest and a valid `provider.json` registers its provider (`plugin_<slug>`), or
registers nothing when it ADOPTS a builtin through `provider.json.providerId`. `model` only unlocks the
custom-model CRUD surface, and `defaultModel` only picks the model a fresh install starts on — neither
governs provider registration. Provider credentials are not a capability either: they live in the host's
sealed credential store and are written through the slug-bound `saveProviderKey` service (see
`backend-ports.md` → Provider packs).

## Declaring and consuming

```json
{
  "id": "my-pack", "name": "…", "version": "1.0.0", "api": 2,
  "bricks": ["tools", "ui", "i18n"],
  "capabilities": { "web": true, "promptAppendix": { "template": "…" } },
  "pins": { "shell.nav.item": true },
  "purge": ["jobs"]
}
```

`purge` is a separate key: the on-uninstall data-cleanup whitelist (`memory` / `knowledge` / `jobs` /
`evolution` / `subagents`) — declare it only if your pack owns that data.
