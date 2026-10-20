# modelCatalog — generated model catalog overlay

The desktop app is pinned to a specific `@earendil-works/pi-ai` (see
`scripts/piDependencyPin.selfcheck.mjs`). Its built-in chat catalog is frozen at that
release, so 设置 → 模型 used to offer models upstream had already retired and could not
offer anything released afterwards. This directory carries two **generated** files that
fix the catalog without upgrading pi:

| file | what it is |
| --- | --- |
| `model-catalog-patch.mjs` | the model definitions `agent/models.json` needs, in three classes: `providers` = ADD or OVERRIDE model ids for the pinned built-in providers (same id → overwrite, new id → append, via pi's `applyModelsJson()`; only ids whose effective parameters differ from the pinned catalog are listed); `providersNew` = six providers the pinned pi does **not** ship, created from scratch through `models.json` with a baked-in `baseUrl` (see *the six new providers*); `providersUserEndpoint` = providers created the same way but with **no** `baseUrl` — the endpoint is the user's, written only once they configured one (see *the third class*). |
| `model-catalog-retired.mjs` | ids that must no longer be **offered**: built-in ids the newer catalog dropped, plus every id an earlier revision of the patch shipped that the newer catalog does not contain (see *the ghost rule*). `models.json` has no delete/hide field, so these are hidden at the app's list exits (`modelAuth.ts`, `modelAuthIpc.ts`, `useChatModelOptions.ts`) instead. |

`index.ts` is the hand-written half: the merge into `models.json`
(`applyModelCatalogPatch`), the retired-id filter, and the
`FATIAO_MODEL_CATALOG_PATCH=0` kill switch. `azureEndpoint.ts` is the other hand-written
piece: endpoint validation/canonicalisation plus the `AZURE_OPENAI_*` request-time env
contract (see *the third class*). `.d.mts` files carry the types for the two generated
modules.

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
| `model-catalog-patch.mjs` — `providersUserEndpoint` | 1 provider / 44 definitions (`azure`, api `azure-openai-responses`, **no** `baseUrl` on any definition — the endpoint comes from the user) |
| `model-catalog-patch.mjs` (whole file) | 844083 bytes (≈824 KB) |
| `model-catalog-retired.mjs` | 30 providers / 299 ids — 278 shipped by the pinned catalog (incl. the whole pinned `azure-openai-responses` catalog, 46 ids, retired wholesale after the upstream rename) + 21 ghosts — / 8088 bytes |

Both modules carry their own `source` / `generatedAt` / `baseline` / `catalogGeneratedAt`
/ `command` fields; **read those from the files, not from this table**, which is only a
snapshot. Counts for the current files:

```sh
node --input-type=module -e "const d=(await import('./apps/desktop/src/main/agent/modelCatalog/model-catalog-patch.mjs')).default; const r=(await import('./apps/desktop/src/main/agent/modelCatalog/model-catalog-retired.mjs')).default.retired; const c=o=>Object.values(o||{}).reduce((s,v)=>s+(v.models?.length||0),0); console.log('providers',Object.keys(d.providers).length,c(d.providers)); console.log('providersNew',Object.keys(d.providersNew).length,c(d.providersNew)); console.log('providersUserEndpoint',Object.keys(d.providersUserEndpoint).length,c(d.providersUserEndpoint)); console.log('retired',Object.keys(r).length,Object.values(r).reduce((s,v)=>s+v.length,0)); console.log('azure-openai-responses',(r['azure-openai-responses']||[]).length); console.log('azure models',d.providersUserEndpoint.azure.models.length,'baseUrlKeys',d.providersUserEndpoint.azure.models.filter(m=>'baseUrl' in m).length)"
```

Eight of the 42 dumps belong to providers the pinned pi does not know at all. Six of them
are emitted under `providersNew`, one (`azure`) under `providersUserEndpoint`, and one
(`typesafe`) is deliberately left out — see the next two sections.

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

That leaves `azure`, which is **not** excluded any more — it is the first member of the
third class below.

## The third class: providers whose endpoint is the user's (`providersUserEndpoint`)

`model-catalog-patch.mjs` carries a third top-level key next to `providers` and
`providersNew`: `providersUserEndpoint: { <providerId>: { name, api, models[] } }`. Today it
holds exactly one entry, `azure` (44 definitions, api `azure-openai-responses`, **zero**
`baseUrl` keys — verified on the module, not assumed).

It is a third lifecycle class, not a variant of the other two:

* unlike a `providers` entry, the pinned pi does not ship the provider id — `models.json`
  has to **create** it;
* unlike a `providersNew` entry, it must **not** carry a `baseUrl`: an Azure OpenAI base
  URL is per-tenant (`https://<resource>.openai.azure.com/openai/v1`), so a baked-in
  value would send the user's key and prompts at a resource they never chose. An empty
  `baseUrl` is not an option either — pi's `ModelDefinitionSchema.baseUrl` is
  `minLength: 1` and `modelFromJson()` throws when neither the definition nor the provider
  config has one, and an `applyModelsJson()` throw discards the **whole** `models.json`
  (the user's `custom_*` entries included).

So the endpoint comes from the user, and `applyModelCatalogPatch()` writes the entry only
while one is configured and valid:

```
settings.json.azureEndpoint.endpoint
  → normalizeAzureEndpoint()                       (modelCatalog/azureEndpoint.ts)
  → providers.azure.baseUrl in agent/models.json   (applyModelCatalogPatch's 3rd arg)
  → AZURE_OPENAI_* on the request seat             (azureRequestEnv / applyAzureRequestEnv)
```

* **Endpoint / deployment map / api version source.** The three inputs live in
  `settings.json` under `azureEndpoint` (shape-only zod schema in `src/main/settings/store.ts`
  — a strict schema there would make one bad host reset every unrelated setting).
  `azureRuntimeSettings()` reads them; the normalized endpoint becomes
  `providers.azure.baseUrl`; and pi's `azure-openai-responses` api reads the same values
  again at **request** time from `process.env`, so `azureRequestEnv()` mirrors them into
  exactly three variables (only the ones that are set, so a cleared setting cannot leave a
  stale value behind):
  * `AZURE_OPENAI_BASE_URL` — the normalized endpoint;
  * `AZURE_OPENAI_DEPLOYMENT_NAME_MAP` — `modelId=deploymentName,…`;
  * `AZURE_OPENAI_API_VERSION` — defaults to `v1`.

  Both seats need them: the in-process run gets `applyAzureRequestEnv()`, and the
  sandboxed worker only sees env vars on the whitelist (`spawnSandboxedWorker.ts`
  `buildWorkerEnv` + `workerHost.ts` `envExtra`) — a host-only env var never reaches the
  seat that actually sends the request.

* **Validation rules** (all in `azureEndpoint.ts`, every rejection has its own message
  because the renderer prints it verbatim): https only; hostname must end with
  `.openai.azure.com`, `.cognitiveservices.azure.com` or `.ai.azure.com`; a trailing `/`
  is stripped; `/openai/v1` is appended when the path is empty or `/` (and `/openai` or
  `/openai/v1/responses` are canonicalised the same way, idempotently — this mirrors pi's
  own `normalizeAzureBaseUrl`); no query string and no fragment; ≤ 300 characters.
  The deployment map is `modelId=deploymentName,…` (trimmed, no empty pair/half pair; empty
  = unset = every model id is its own deployment name) and the api version defaults to
  `v1`, rejecting whitespace and `/`.

* **`azure-openai-responses` (the pinned 46 ids) is now FULLY retired.** Upstream renamed
  the provider file to `azure`, so the pinned id has **no dump bucket** at all. The
  generator's pinned-provider loop used to `continue` on a missing bucket before any
  retirement was computed — which is exactly how 46 ids that are invalid by construction
  (`baseUrl: ""` everywhere ⇒ `modelFromJson()` throws ⇒ never expressible through
  `models.json`) stayed offered in 设置 → 模型. The loop now has a **retire-all** rule:
  a pinned provider whose models all lack a `baseUrl` retires every candidate id
  (pinned ∪ previous patch ∪ previous retired) when its dump bucket is missing, exactly
  as it already did when the bucket exists. The rename therefore needs no name-specific
  code and leaves no "dump bucket" under the pinned id to patch: `retired['azure-openai-responses']`
  = 46 ids (38 of them still exist in the renamed `azure.json`, 8 were dropped upstream),
  and nothing is emitted for that id.

* **Deliberately skipped bucket: `deepseek-v4-pro`.** `azure.json` carries a second bucket
  on `openai-completions` (1 model, the run prints
  `azure: openai-completions (1 models)`). It is **not** emitted: a model is streamed
  through its provider/model `api`, so it would be sent to the Azure endpoint through the
  `openai-completions` wire protocol instead of `azure-openai-responses` — a silently
  wrong request shape rather than a clean failure. The bucket selection is by **api**, not
  by file name, and a non-matching bucket is named in the run output but is not fatal
  (upstream may add buckets we never emit).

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
that no `providersNew` id collides with the retired list of the same provider — and the
same check covers `providersUserEndpoint`. The **retire-all** branch above the diff is the
same candidate set with *nothing* subtracted: for a pinned provider that has no `baseUrl`
anywhere, "still in the dump" does not make a model expressible, so the dump ids are
retired too (that is what retires the 46 `azure-openai-responses` ids after the upstream
rename).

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
would reject — all three classes are validated together, in the exact shape
`applyModelCatalogPatch()` writes (a rejected `models.json` is discarded wholesale, which
would also break the user's `custom_*` models). A pinned provider whose models carry no
`baseUrl` at all (e.g. `azure-openai-responses`) is never patched and is retired wholesale
instead, since pi's `modelFromJson()` would throw and silently drop the whole provider.
A `providersUserEndpoint` entry is validated with a placeholder baseUrl that is never
written into the data module. The generator refuses to emit a `providersNew` or
`providersUserEndpoint` provider that the pinned pi already ships, is listed in both
tables, has no dump file, has an unexpected api, or produces no chat definitions.

`modelAuth.modelsSync.selfcheck.mjs` asserts all of the above, plus injection
idempotency, the kill switch and the "current selection is never hidden" rule.
