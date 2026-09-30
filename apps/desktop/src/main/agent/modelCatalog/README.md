# modelCatalog — generated model catalog overlay

The desktop app is pinned to a specific `@earendil-works/pi-ai` (see
`scripts/piDependencyPin.selfcheck.mjs`). Its built-in chat catalog is frozen at that
release, so 设置 → 模型 used to offer models upstream had already retired and could not
offer anything released afterwards. This directory carries two **generated** files that
fix the catalog without upgrading pi:

| file | what it is |
| --- | --- |
| `model-catalog-patch.mjs` | the model definitions `agent/models.json` needs to ADD or OVERRIDE for the pinned built-in providers (same id → overwrite, new id → append, via pi's `applyModelsJson()`). Only ids whose effective parameters differ from the pinned catalog are listed. |
| `model-catalog-retired.mjs` | built-in ids that no longer exist upstream. `models.json` has no delete/hide field, so these are hidden at the app's list exits (`modelAuth.ts`, `modelAuthIpc.ts`, `useChatModelOptions.ts`) instead. |

`index.ts` is the hand-written half: the merge into `models.json`
(`applyModelCatalogPatch`), the retired-id filter, and the
`FATIAO_MODEL_CATALOG_PATCH=0` kill switch. `.d.mts` files carry the types for the two
generated modules.

**Why `.mjs` and not `.json`:** these modules are reached transitively by selfchecks that
run as plain `node <file>` (`sandbox/tokenSelfTest`, `agentIpc.sender`,
`tools/bridgedRegistry`, via `agentIpc → modelAuth`). A bare `import './x.json'` is a
hard error there (`ERR_IMPORT_ATTRIBUTE_MISSING`); an ESM module behaves identically
under node, tsx and vite.

## Regenerating

```sh
node apps/desktop/scripts/gen-model-catalog-patch.mjs            # writes both modules
node apps/desktop/scripts/gen-model-catalog-patch.mjs --check    # exit 1 on drift
```

Inputs, in order of precedence: `--new-dir <dir>` / `$FATIAO_PI_AI_CATALOG_DIR`, else
the default dump path baked into the script. **Never network at runtime** — the script
only reads a local catalog dump plus the pinned catalog from `node_modules`.

The generator refuses to write a patch that the pinned pi's own `ModelConfig` schema
would reject (a rejected `models.json` is discarded wholesale, which would also break
the user's `custom_*` models) and skips providers whose pinned models carry no
`baseUrl` (e.g. `azure-openai-responses`), since pi's `modelFromJson()` then throws and
silently drops the whole provider.

`modelAuth.modelsSync.selfcheck.mjs` asserts all of the above, plus injection
idempotency, the kill switch and the "current selection is never hidden" rule.
