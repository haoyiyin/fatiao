# modelCatalog — generated model catalog overlay

The desktop app is pinned to a specific `@earendil-works/pi-ai` (see
`scripts/piDependencyPin.selfcheck.mjs`). Its built-in chat catalog is frozen at that
release, so 设置 → 模型 used to offer models upstream had already retired and could not
offer anything released afterwards. This directory carries two **generated** files that
fix the catalog without upgrading pi:

| file | what it is |
| --- | --- |
| `model-catalog-patch.mjs` | the model definitions `agent/models.json` needs. Two halves: `providers` = ADD or OVERRIDE model ids for the pinned built-in providers (same id → overwrite, new id → append, via pi's `applyModelsJson()`; only ids whose effective parameters differ from the pinned catalog are listed), and `providersNew` = six providers the pinned pi does **not** ship, created from scratch through `models.json` (see *the six new providers*). |
| `model-catalog-retired.mjs` | ids that must no longer be **offered**: built-in ids the newer catalog dropped, plus every id an earlier revision of the patch shipped that the newer catalog does not contain (see *the ghost rule*). `models.json` has no delete/hide field, so these are hidden at the app's list exits (`modelAuth.ts`, `modelAuthIpc.ts`, `useChatModelOptions.ts`) instead. |

`index.ts` is the hand-written half: the merge into `models.json`
(`applyModelCatalogPatch`), the retired-id filter, and the
`FATIAO_MODEL_CATALOG_PATCH=0` kill switch. `.d.mts` files carry the types for the two
generated modules.

**Why `.mjs` and not `.json`:** these modules are reached transitively by selfchecks that
run as plain `node <file>` (`sandbox/tokenSelfTest`, `agentIpc.sender`,
`tools/bridgedRegistry`, via `agentIpc → modelAuth`). A bare `import './x.json'` is a
hard error there (`ERR_IMPORT_ATTRIBUTE_MISSING`); an ESM module behaves identically
under node, tsx and vite.

## State of the committed revision

| | |
| --- | --- |
| upstream source | `@earendil-works/pi-ai@1.3.0`, catalog `generatedAt` `2026-10-15T19:00:55.287Z` (42 provider dumps, `.manifest.json` sha256-verified on every run) |
| baseline (pinned pi) | `@earendil-works/pi-ai@0.80.10` — 35 providers / 1072 models / 10 apis |
| `model-catalog-patch.mjs` — `providers` | 34 providers / 1388 definitions |
| `model-catalog-patch.mjs` — `providersNew` | 6 providers / 106 definitions (baseten 22, meta 6, qwen-token-plan 20, qwen-token-plan-cn 20, qwen-token-plan-individual 9, radius 29) |
| `model-catalog-patch.mjs` (whole file) | 831672 bytes (≈812 KB) |
| `model-catalog-retired.mjs` | 29 providers / 253 ids — 232 diffed out of the pinned catalog + 21 ghosts — / 7390 bytes |

Both modules carry their own `source` / `generatedAt` / `baseline` / `catalogGeneratedAt`
/ `command` fields; **read those from the files, not from this table**, which is only a
snapshot. Counts for the current files:

```sh
node -e "import('./apps/desktop/src/main/agent/modelCatalog/model-catalog-patch.mjs').then(async a=>{const r=await import('./apps/desktop/src/main/agent/modelCatalog/model-catalog-retired.mjs');const p=a.default;const n=v=>Object.values(v).reduce((s,e)=>s+e.models.length,0);console.log('patch.providers',Object.keys(p.providers).length,n(p.providers));console.log('patch.providersNew',Object.keys(p.providersNew??{}).length,n(p.providersNew??{}));console.log('retired',Object.keys(r.default.retired).length,Object.values(r.default.retired).reduce((s,v)=>s+v.length,0));console.log(p.source,p.catalogGeneratedAt)})"
```

Eight of the 42 dumps belong to providers the pinned pi does not know at all. Six of them
are emitted under `providersNew`; two are deliberately left out — see the next section.

## The six new providers (`providersNew`)

`providers` may only ever contain providers the pinned pi already knows: those entries are
an *overlay* pi merges into a provider that already exists. A provider the pinned pi has
never heard of is a different thing — `models.json` must *create* it, with a provider-level
`name` + `baseUrl` (pi's `applyModelsJson()` requirement) and an `api` (so a definition that
omits it still resolves). Mixing the two cases under one key would make the app's
corrections indistinguishable from its creations, so they live under a separate top-level
key — and the runtime-completeness selfcheck asserts the two never overlap.

The table itself is hand-written (`NEW_PROVIDERS` in the generator), because nothing in the
dump says whether `models.json` *can* create a given provider: that is a review decision.
The generator refuses to emit a listed provider the pinned pi already ships (it would
duplicate a runtime provider) and prints every dump provider it did not create, so the
exclusion list stays visible on each run.

Every model definition is whitelisted down to the fields the pinned `modelFromJson()`
actually reads (`id` / `name` / `api` / `baseUrl` / `reasoning` / `thinkingLevelMap` /
`input` / `cost` / `contextWindow` / `maxTokens` / `compat`). The dump's `type`,
`provider`, `inputLimits`, `lab`, `enabled`, `providers`, … are **dropped**: inert weight at
this file size, and `provider` would be a lie (pi sets it from the provider id at compose
time).

| provider | api | models | notes |
| --- | --- | --- | --- |
| `baseten` | `openai-completions` | 22 | `name: Baseten`, `baseUrl: https://inference.baseten.co/v1` |
| `meta` | `openai-responses` | 6 | `name: Meta`, `baseUrl: https://api.meta.ai/v1` |
| `qwen-token-plan` | `openai-completions` | 20 | `baseUrl: https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1` |
| `qwen-token-plan-cn` | `openai-completions` | 20 | `baseUrl: https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1` |
| `qwen-token-plan-individual` | `openai-completions` | 9 | same host as `qwen-token-plan`, different plan |
| `radius` | `pi-messages` | 29 | **`oauth: 'radius'` + provider-level `baseUrl: https://radius.pi.dev/v1`** — see below |

**Radius is the one with a nuance.** The pinned pi ships `radiusProvider()` and the
`pi-messages` api, but `getBuiltinProviders()` does not list `radius` (only the lower-level
`builtinProviders()` does — 36 ids vs 35), so it is not a provider the pinned catalog
already offers. `oauth: 'radius'` is what makes
`ModelRuntime.configureRadiusProviders()` re-instantiate that provider from the
*configured* `baseUrl`, binding the gateway — including its `refreshModels`. The two
fields are a package: `oauth` without a provider-level `baseUrl` is a hard composition
error (`"baseUrl" is required when "oauth" is set`), and an `oauth`-only entry with no
`models` list exposes **0** models. So the entry always carries `name` / `baseUrl` / `api` /
`oauth` / `models`.

**Deliberately excluded** (named on every generator run, so the decision stays reviewable):

* `typesafe` — classifier models only (`type: "classifier"`, api `typesafe-system-one`);
  the pinned pi cannot stream them, so a chat entry would be a lie.
* `azure` — **separate batch, tracked in issue #143**: pi-ai 1.3.0 renames the provider to
  `azure` and ships all 44 models with `baseUrl: ""`, so the endpoint/deployment must come
  from the user and 设置→模型 has no such field. Note the pinned 46 `azure-openai-responses`
  ids are *already* broken options today (empty baseUrl); issue #143 covers hiding them
  too.

`azure-openai-responses` is a third, different case: it *is* a provider the pinned pi
ships, and it stays skipped on the `providers` path exactly as before (every model carries
`baseUrl: ""`, which the pinned schema's `minLength: 1` rejects, so no model is
expressible without inventing an endpoint).

## The ghost rule (why the retired list is not just a diff)

`applyModelsJson()` can only **add and override**. An id that one revision of the patch
wrote into a user's `agent/models.json` stays there forever, even after a later dump
drops it. Diffing the pinned catalog against the new dump alone cannot see such an id —
it is gone from upstream, so it is not in the new patch either — and it would be offered
in 设置 → 模型 with nothing upstream behind it. That was a real defect: the previous
revision shipped 21 such ids (e.g. `cloudflare-ai-gateway/claude-opus-4.5`,
`openrouter/stealth/space-bunny-alpha`,
`vercel-ai-gateway/inclusionai/ling-3.1-flash-free`), all of which are now retired.

So the generator computes, per provider the pinned pi knows:

```
retired(p) = ( pinned ids(p)
               ∪ ids of the previously committed patch file(p)
               ∪ ids of the previously committed retired file(p) )
             − ids in the new dump(p) that are `chat` on an api the pinned pi can stream
```

The two "previous file" terms are read from `--out-dir` **before** anything is written
(a missing dir/file means "no previous revision", so a first run into an empty directory
behaves like a plain pinned-vs-dump diff). `custom_*` / `plugin_*` providers are never
emitted, the retired id lists are sorted, and an id can never appear in both the patch and
the retired list — the generator exits non-zero if it ever would, because `models.json` is
append-only.

The ghost rule is scoped to `providers`, i.e. to providers the pinned pi already knows. A
`providersNew` provider has no pinned ids and no earlier revision (it did not exist before
this file created it), so there is nothing to retire for it; the generator still checks
that no `providersNew` id collides with the retired list of the same provider.

## Regenerating

```sh
node apps/desktop/scripts/gen-model-catalog-patch.mjs \
  --new-dir <dump dir> --source '@earendil-works/pi-ai@1.3.0'          # writes both modules
node apps/desktop/scripts/gen-model-catalog-patch.mjs \
  --new-dir <dump dir> --source '@earendil-works/pi-ai@1.3.0' --check  # exit 1 on drift
```

`--new-dir` (or `$FATIAO_PI_AI_CATALOG_DIR`) is **required**: the script deliberately
carries no default dump path — a maintainer-machine path baked into the repo breaks on
every other machine and leaks local structure. **Never network at runtime** — the script
only reads a local catalog dump plus the pinned catalog from `node_modules`, and verifies
the dump against its own `.manifest.json` (a tampered or half-copied dump exits non-zero
instead of silently producing a patch).

`--check` reads the on-disk pair as the previous revision exactly like a real run, so it
is guaranteed to agree with a generation that ran a second earlier. Output is
deterministic given (dump, pinned catalog, previous files): the retired set is a fixpoint,
so run *N+1* reproduces run *N* byte for byte and the retired set never grows on a re-run.

The generator refuses to write a patch that the pinned pi's own `ModelConfig` schema
would reject — both halves are validated together, in the exact shape
`applyModelCatalogPatch()` writes (a rejected `models.json` is discarded wholesale, which
would also break the user's `custom_*` models). It skips providers whose pinned models
carry no `baseUrl` (e.g. `azure-openai-responses`), since pi's `modelFromJson()` then
throws and silently drops the whole provider, and it refuses to emit a `providersNew`
provider that the pinned pi already ships, has no dump file, has an unexpected api, or
produces no chat definitions.

`modelAuth.modelsSync.selfcheck.mjs` asserts all of the above, plus injection
idempotency, the kill switch and the "current selection is never hidden" rule.
