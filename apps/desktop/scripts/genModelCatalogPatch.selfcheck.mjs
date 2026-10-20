#!/usr/bin/env node
/**
 * genModelCatalogPatch.selfcheck — the generator's ghost retirement + determinism.
 *
 * Run: node apps/desktop/scripts/genModelCatalogPatch.selfcheck.mjs
 *   PLAIN node, no tsx, no Electron. Auto-collected by scripts/run-selfchecks.mjs
 *   (every apps/desktop/scripts/*.selfcheck.mjs is picked up by its readdirSync
 *   scan of this directory — placement here IS the registration).
 *
 * WHY THIS EXISTS
 *   The overlay generator (`gen-model-catalog-patch.mjs`) is the only thing standing
 *   between a newer upstream catalog and 设置 → 模型. Two of its properties are
 *   load-bearing and previously untested:
 *
 *   1. THE GHOST RULE. `agent/models.json` is append/merge only (pi's
 *      `applyModelsJson()` can add and override, it cannot delete). An id an older
 *      patch revision shipped therefore sits in the user's models.json forever. If
 *      a later dump drops that id, a plain pinned-vs-dump diff puts it in NEITHER
 *      the patch nor the retired list, and the settings list offers a dead model
 *      with no upstream to back it. The generator must union the previous revision
 *      (patch ids ∪ retired ids) into the retired candidates. Nothing stopped a
 *      refactor from deleting that union — this file does.
 *
 *   2. DETERMINISM / FIXPOINT. `--check` is the drift gate, and it compares the
 *      on-disk pair with what the generator would write. That only works if run
 *      N+1 (which reads run N's files as the previous revision) reproduces run N
 *      byte for byte and the retired set does not grow on every run. Asserted here
 *      on two consecutive real runs, not argued in a comment.
 *
 *   3. RETIRE-ALL. A pinned provider whose every model ships `baseUrl: ""` cannot be
 *      expressed in models.json at all, so "the dump still has it" is NOT a reason to
 *      keep offering it. The generator must retire every candidate id of such a
 *      provider — and it must do that even when the dump has no file for it, which is
 *      what an upstream RENAME looks like (`azure-openai-responses` → `azure`). Before
 *      that branch moved above the `if (!buckets) continue` guard, the 46 pinned azure
 *      ids landed in neither file and stayed offered. Asserted against the real pinned
 *      catalog, on both shapes (file present / file missing).
 *
 *   4. providersUserEndpoint. The third destination key: providers the pinned pi does
 *      not ship whose endpoint only the user can supply. Emitted definitions must have
 *      NO `baseUrl`, only the bucket matching the entry's api may be emitted, and a
 *      bucket on another api must be skipped WITHOUT failing the run (upstream's file
 *      layout is not ours to police).
 *
 * HOW (and what it will never do)
 *   Every scenario builds its own dump + out-dir inside `mkdtempSync(tmpdir())`;
 *   the repo is only READ (the generator is executed with an explicit `--out-dir`
 *   and `--new-dir`). The installed pinned `@earendil-works/pi-ai` stays the
 *   baseline — it is not a fixture, because the patch is only honest about what it
 *   overwrites. No network: the generator is spawned, never fetched, and a static
 *   assertion keeps network imports out of it.
 *
 *   Fixture dumps use the real dump shape consumed by the generator:
 *     { "<api>": { "chat:<id>": { id, name, api, provider, baseUrl, reasoning,
 *                                  input, cost, contextWindow, maxTokens, type:"chat" } } }
 *   plus `.manifest.json` with a per-file sha256, exactly where the generator
 *   reads them. A WRONG hash must abort the run (tamper gate).
 */

import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url)) // apps/desktop/scripts
const REPO = resolve(HERE, '..', '..', '..')
const GEN = join(HERE, 'gen-model-catalog-patch.mjs')
const DATA_DIR = join(REPO, 'apps/desktop/src/main/agent/modelCatalog')
const PATCH_FILE = join(DATA_DIR, 'model-catalog-patch.mjs')
const RETIRED_FILE = join(DATA_DIR, 'model-catalog-retired.mjs')

/** Fixed provenance label in every invocation: the fixture is NOT pi-ai 1.3.0. */
const FIXED_SOURCE = '@earendil-works/pi-ai@0.0.0-selfcheck-fixture'
const PROVENANCE_DATE = '2026-10-15T19:00:55.287Z'

// Fixture ids. Deliberately not real upstream ids: they must not collide with the
// pinned catalog, so "in the patch" / "in the retired list" is unambiguous.
const NEW_ID_DEEPSEEK = 'deepseek-selfcheck-live-1'
const NEW_ID_CEREBRAS = 'cerebras-selfcheck-live-1'
const GHOST_ID = 'deepseek-selfcheck-ghost-1' // shipped by a previous patch revision, gone from the dump
const PREVIOUSLY_RETIRED_ID = 'deepseek-selfcheck-already-hidden-1' // already in the previous retired file
const UNSUPPORTED_API_ID = 'cerebras-selfcheck-unsupported-api-1'
const CUSTOM_PROVIDER_ID = 'custom_selfcheck_owner'
const UNKNOWN_PROVIDER_ID = 'zzz-selfcheck-unknown-provider'
// The pinned pi's own provider whose EVERY model ships `baseUrl: ""` — the whole
// provider is un-expressible in models.json, so all of its ids must be retired.
const UNBINDABLE_PINNED_ID = 'azure-openai-responses'
// Two of its pinned ids that the fixture dump DOES carry: they must still be retired.
const UNBINDABLE_LIVE_IN_DUMP = ['gpt-4', 'gpt-5']
// The endpoint provider from USER_ENDPOINT_PROVIDERS (pinned pi does not ship the id).
const USER_ENDPOINT_PROVIDER_ID = 'azure'
const USER_ENDPOINT_KEPT = ['azure-selfcheck-chat-1', 'azure-selfcheck-chat-2']
const USER_ENDPOINT_OTHER_API_ID = 'azure-selfcheck-openai-completions-1'

const failures = []
let assertions = 0

function check(name, ok, detail) {
  assertions++
  if (ok) {
    console.log(`PASS ${name}`)
  } else {
    failures.push(name)
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────

function sha256(textOrBuffer) {
  return createHash('sha256').update(textOrBuffer).digest('hex')
}

function sha256File(path) {
  return existsSync(path) ? sha256(readFileSync(path)) : null
}

/** One dump definition in the real shape (the fields `modelFromJson()` reads). */
function dumpDef({ id, api, provider, baseUrl, name }) {
  return {
    id,
    name: name ?? id,
    api,
    provider,
    baseUrl,
    reasoning: false,
    input: ['text'],
    cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 4096,
    type: 'chat',
  }
}

/** Write `<provider>.json` files + a `.manifest.json` carrying their sha256. */
function writeDump(dir, files) {
  mkdirSync(dir, { recursive: true })
  const hashes = {}
  for (const [name, body] of Object.entries(files)) {
    const text = `${JSON.stringify(body, null, 2)}\n`
    writeFileSync(join(dir, name), text, 'utf8')
    hashes[name] = sha256(text)
  }
  writeManifest(dir, hashes)
  return hashes
}

function writeManifest(dir, hashes, { tamperedFile } = {}) {
  const files = { ...hashes }
  if (tamperedFile) files[tamperedFile] = 'deadbeef'.repeat(8) // 64 hex chars, wrong on purpose
  const manifest = { schemaVersion: 6, generatedAt: PROVENANCE_DATE, structureHash: 'f'.repeat(64), files }
  writeFileSync(join(dir, '.manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return manifest
}

/** Run the real generator (plain node) with an isolated dump/out-dir. */
function runGen({ dump, out, extra = [], env = {} }) {
  const args = [GEN, '--new-dir', dump, '--source', FIXED_SOURCE, '--out-dir', out, '--quiet', ...extra]
  const r = spawnSync(process.execPath, args, {
    cwd: REPO,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 120_000,
  })
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error }
}

/** Import a generated data module with a cache-busting query (same path, new bytes). */
async function loadDataModule(path, bust) {
  const mod = await import(`${pathToFileURL(path).href}?bust=${bust}-${Date.now()}`)
  return mod.default
}

function patchIds(patch) {
  const ids = new Set()
  for (const entry of Object.values(patch.providers ?? {})) {
    for (const model of entry.models ?? []) if (typeof model.id === 'string') ids.add(model.id)
  }
  return ids
}

function retiredIdsOf(retired, providerId) {
  const ids = retired.retired?.[providerId]
  return Array.isArray(ids) ? ids : []
}

function allRetiredProviders(retired) {
  return Object.keys(retired.retired ?? {})
}

/** A previous-revision data module in the exact shape the generator reads. */
function previousModule(data) {
  return `// fixture: previous revision\n// not generated — selfcheck fixture\nexport default ${JSON.stringify(data)}\n`
}

function previousProvenance(extra = {}) {
  return {
    source: '@earendil-works/pi-ai@0.0.0-previous-fixture',
    generatedAt: '2020-01-01',
    baseline: '@earendil-works/pi-ai@0.0.0-previous-fixture',
    command: 'node apps/desktop/scripts/gen-model-catalog-patch.mjs',
    ...extra,
  }
}

function sorted(values) {
  return [...values].sort()
}

// ── scenario setup ───────────────────────────────────────────────────────────

// The baseline is NOT a fixture: it is the pinned pi the app ships.
const pinnedEntry = fileURLToPath(import.meta.resolve('@earendil-works/pi-ai'))
const pinnedVersion = JSON.parse(readFileSync(join(dirname(pinnedEntry), '..', 'package.json'), 'utf8')).version
const PINNED_LABEL = `@earendil-works/pi-ai@${pinnedVersion}`

// Pinned catalog as the selfcheck's own oracle — the generator's baseline is the same
// installed package, so "is this retirable" is answered from the real catalog, never
// from a hand-copied id list.
const pinnedAll = await import('@earendil-works/pi-ai/providers/all')
const pinnedCompat = await import('@earendil-works/pi-ai/compat')
pinnedCompat.registerBuiltInApiProviders()
const pinnedApis = new Set(pinnedCompat.getApiProviders().map((p) => p.api))
const pinnedIdsFor = (providerId) =>
  new Set(pinnedAll.getBuiltinProviders().includes(providerId) ? pinnedAll.getBuiltinModels(providerId).map((m) => m.id) : [])

// Repo files this selfcheck must not disturb (evidence for "never writes into the repo").
const repoBefore = {
  patch: sha256File(PATCH_FILE),
  retired: sha256File(RETIRED_FILE),
  gen: sha256File(GEN),
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-genModelCatalogPatch-selfcheck-'))
const dumpDir = join(root, 'dump')
const emptyOutDir = join(root, 'out-empty')
const ghostOutDir = join(root, 'out-ghost')
const tamperOutDir = join(root, 'out-tamper')
const brokenPrevOutDir = join(root, 'out-broken-prev')

try {
  // ── 1. fixture dumps in the real shape + per-file sha256 manifest ──────────
  const dumpFiles = {
    'deepseek.json': {
      'openai-completions': {
        [`chat:${NEW_ID_DEEPSEEK}`]: dumpDef({
          id: NEW_ID_DEEPSEEK,
          api: 'openai-completions',
          provider: 'deepseek',
          baseUrl: 'https://api.deepseek.com',
        }),
      },
    },
    'cerebras.json': {
      'openai-completions': {
        [`chat:${NEW_ID_CEREBRAS}`]: dumpDef({
          id: NEW_ID_CEREBRAS,
          api: 'openai-completions',
          provider: 'cerebras',
          baseUrl: 'https://api.cerebras.ai/v1',
        }),
        // A bucket whose api the pinned pi cannot stream: must be dropped, not patched.
        [`chat:${UNSUPPORTED_API_ID}`]: dumpDef({
          id: UNSUPPORTED_API_ID,
          api: 'selfcheck-unsupported-api',
          provider: 'cerebras',
          baseUrl: 'https://api.cerebras.ai/v1',
        }),
      },
    },
    // A pinned provider whose every model is `baseUrl: ""` (the real pinned
    // azure-openai-responses). This fixture file proves the RETIRE-ALL branch when the
    // dump DOES have buckets: its ids are in the dump AND must still be retired.
    [`${UNBINDABLE_PINNED_ID}.json`]: {
      'azure-openai-responses': Object.fromEntries(
        UNBINDABLE_LIVE_IN_DUMP.map((id) => [
          `chat:${id}`,
          dumpDef({
            id,
            api: 'azure-openai-responses',
            provider: UNBINDABLE_PINNED_ID,
            baseUrl: '',
          }),
        ]),
      ),
    },
    // The USER-ENDPOINT provider: two buckets, only the one matching the table entry's
    // api may be emitted. Both buckets ship `baseUrl: ""` exactly like the real dump.
    [`${USER_ENDPOINT_PROVIDER_ID}.json`]: {
      'azure-openai-responses': Object.fromEntries(
        USER_ENDPOINT_KEPT.map((id) => [
          `chat:${id}`,
          dumpDef({
            id,
            api: 'azure-openai-responses',
            provider: USER_ENDPOINT_PROVIDER_ID,
            baseUrl: '',
          }),
        ]),
      ),
      // A DIFFERENT api in the same file: must be skipped and named, never emitted.
      'openai-completions': {
        [`chat:${USER_ENDPOINT_OTHER_API_ID}`]: dumpDef({
          id: USER_ENDPOINT_OTHER_API_ID,
          api: 'openai-completions',
          provider: USER_ENDPOINT_PROVIDER_ID,
          baseUrl: '',
        }),
      },
    },
    // Providers the pinned pi does not know must never be emitted (custom_*/plugin_* rule).
    [`${CUSTOM_PROVIDER_ID}.json`]: {
      'openai-completions': {
        [`chat:${CUSTOM_PROVIDER_ID}-model`]: dumpDef({
          id: `${CUSTOM_PROVIDER_ID}-model`,
          api: 'openai-completions',
          provider: CUSTOM_PROVIDER_ID,
          baseUrl: 'https://example.invalid/v1',
        }),
      },
    },
    [`${UNKNOWN_PROVIDER_ID}.json`]: {
      'openai-completions': {
        [`chat:${UNKNOWN_PROVIDER_ID}-model`]: dumpDef({
          id: `${UNKNOWN_PROVIDER_ID}-model`,
          api: 'openai-completions',
          provider: UNKNOWN_PROVIDER_ID,
          baseUrl: 'https://example.invalid/v1',
        }),
      },
    },
  }
  const dumpHashes = writeDump(dumpDir, dumpFiles)

  const manifestOnDisk = JSON.parse(readFileSync(join(dumpDir, '.manifest.json'), 'utf8'))
  check(
    'fixture dump has the provider dumps + a .manifest.json with per-file sha256',
    existsSync(join(dumpDir, 'deepseek.json')) &&
      existsSync(join(dumpDir, 'cerebras.json')) &&
      existsSync(join(dumpDir, `${UNBINDABLE_PINNED_ID}.json`)) &&
      existsSync(join(dumpDir, `${USER_ENDPOINT_PROVIDER_ID}.json`)) &&
      Object.keys(dumpHashes).length === 6 &&
      Object.keys(manifestOnDisk.files).every((f) => /^[0-9a-f]{64}$/.test(manifestOnDisk.files[f])),
    `files=${readdirSync(dumpDir).join(',')}`,
  )

  // ── 2a. first run into an EMPTY --out-dir: the plain pinned-vs-dump baseline ─
  const emptyRun = runGen({ dump: dumpDir, out: emptyOutDir })
  check(
    'a first run into an empty out-dir succeeds (exit 0)',
    emptyRun.status === 0,
    `exit=${emptyRun.status} stderr=${emptyRun.stderr.trim().split('\n').slice(-2).join(' / ') || '(none)'}`,
  )
  check(
    'the manifest gate reports every fixture hash as verified',
    /dump manifest\s*:\s*ok, 6 file hashes verified/.test(emptyRun.stdout),
    emptyRun.stdout.split('\n').find((l) => l.includes('dump manifest')) || '(no manifest line)',
  )

  const patchA = await loadDataModule(join(emptyOutDir, 'model-catalog-patch.mjs'), 'empty')
  const retiredA = await loadDataModule(join(emptyOutDir, 'model-catalog-retired.mjs'), 'empty')
  const idsA = patchIds(patchA)

  check(
    `the emitted patch contains the new id from the dump (${NEW_ID_DEEPSEEK})`,
    idsA.has(NEW_ID_DEEPSEEK),
    `patch ids=${sorted(idsA).join(',') || '(none)'}`,
  )
  check(
    `the emitted patch contains the new id of the second provider dump (${NEW_ID_CEREBRAS})`,
    idsA.has(NEW_ID_CEREBRAS),
    `patch ids=${sorted(idsA).join(',') || '(none)'}`,
  )
  check(
    `an id that IS in the fixture dump stays OUT of the retired list (${NEW_ID_DEEPSEEK})`,
    !retiredIdsOf(retiredA, 'deepseek').includes(NEW_ID_DEEPSEEK),
    `retired.deepseek=${JSON.stringify(retiredIdsOf(retiredA, 'deepseek'))}`,
  )
  check(
    'the baseline stays the installed pinned pi (not the fixture dump)',
    patchA.baseline === PINNED_LABEL && retiredA.baseline === PINNED_LABEL,
    `patch.baseline=${patchA.baseline} retired.baseline=${retiredA.baseline} expected=${PINNED_LABEL}`,
  )
  check(
    'the fixed --source label is stamped into both files verbatim',
    patchA.source === FIXED_SOURCE && retiredA.source === FIXED_SOURCE,
    `patch.source=${patchA.source} retired.source=${retiredA.source}`,
  )
  check(
    'empty out-dir: a pinned id the dump omits is retired (plain pinned-vs-dump diff)',
    retiredIdsOf(retiredA, 'deepseek').some((id) => !idsA.has(id)) &&
      retiredIdsOf(retiredA, 'deepseek').length > 0,
    `retired.deepseek=${JSON.stringify(retiredIdsOf(retiredA, 'deepseek'))}`,
  )
  check(
    'no id is both patched and retired',
    [...idsA].every((id) => !Object.values(retiredA.retired ?? {}).some((list) => list.includes(id))),
    `overlap=${[...idsA].filter((id) => Object.values(retiredA.retired ?? {}).some((l) => l.includes(id))).join(',')}`,
  )
  check(
    'an api the pinned pi cannot stream is not patched',
    !idsA.has(UNSUPPORTED_API_ID),
    'generator patched an unsupported-api bucket',
  )
  check(
    'custom_* and unknown providers are never emitted (patch or retired)',
    ![CUSTOM_PROVIDER_ID, UNKNOWN_PROVIDER_ID].some(
      (p) => Object.hasOwn(patchA.providers ?? {}, p) || Object.hasOwn(retiredA.retired ?? {}, p),
    ),
    `providers=${allRetiredProviders(retiredA).join(',')}`,
  )

  // ── 2a-i. RETIRE-ALL: a pinned provider whose every model is `baseUrl: ""` ──
  // The dump HAS a bucket for it (ids still upstream), which is exactly the shape that
  // used to keep an un-expressible provider offered. Every pinned id must be retired,
  // and nothing of it may be patched.
  const unbindablePinnedIds = sorted(pinnedIdsFor(UNBINDABLE_PINNED_ID))
  const unbindableRetired = retiredIdsOf(retiredA, UNBINDABLE_PINNED_ID)
  check(
    'RETIRE-ALL: the fixture really models an un-expressible pinned provider (every model baseUrl:"")',
    unbindablePinnedIds.length > 0 &&
      pinnedAll.getBuiltinModels(UNBINDABLE_PINNED_ID).every((m) => m.baseUrl === ''),
    `pinned ids=${unbindablePinnedIds.join(',')}`,
  )
  check(
    'RETIRE-ALL: EVERY pinned id of the unbindable provider is retired (including ids still in the dump)',
    unbindablePinnedIds.length > 0 && unbindablePinnedIds.every((id) => unbindableRetired.includes(id)),
    `missing=${unbindablePinnedIds.filter((id) => !unbindableRetired.includes(id)).join(',')}`,
  )
  check(
    'RETIRE-ALL: an id still present in the dump IS retired for the unbindable provider',
    UNBINDABLE_LIVE_IN_DUMP.every((id) => unbindableRetired.includes(id)),
    `retired.${UNBINDABLE_PINNED_ID}=${JSON.stringify(unbindableRetired)}`,
  )
  check(
    'RETIRE-ALL: no id of the unbindable provider appears in the patch',
    UNBINDABLE_LIVE_IN_DUMP.every((id) => !idsA.has(id)) &&
      !Object.hasOwn(patchA.providers ?? {}, UNBINDABLE_PINNED_ID),
    `patch.${UNBINDABLE_PINNED_ID}=${JSON.stringify(patchA.providers?.[UNBINDABLE_PINNED_ID])}`,
  )
  check(
    'RETIRE-ALL: the run names the unbindable provider as the one it cannot express in models.json',
    new RegExp(
      `providers whose pinned catalog has no baseUrl[^\\n]*: ${UNBINDABLE_PINNED_ID}`,
    ).test(emptyRun.stdout),
    emptyRun.stdout.split('\n').filter((l) => l.includes(UNBINDABLE_PINNED_ID)).join(' / ') || '(provider never named)',
  )

  // ── 2a-i-bis. RETIRE-ALL when the dump file is MISSING entirely ───────────
  // This is the upstream RENAME shape (`azure-openai-responses` → `azure`): the pinned
  // id has no bucket. Skipping before the retirement was computed left its ids in
  // neither file and still offered — the bug this branch fixes.
  const renamedDump = join(root, 'dump-renamed-pinned-provider')
  writeDump(
    renamedDump,
    Object.fromEntries(Object.entries(dumpFiles).filter(([name]) => name !== `${UNBINDABLE_PINNED_ID}.json`)),
  )
  const renamedOutDir = join(root, 'out-renamed')
  const renamedRun = runGen({ dump: renamedDump, out: renamedOutDir })
  const patchRenamed = await loadDataModule(join(renamedOutDir, 'model-catalog-patch.mjs'), 'renamed')
  const retiredRenamed = await loadDataModule(join(renamedOutDir, 'model-catalog-retired.mjs'), 'renamed')
  const renamedRetiredIds = retiredIdsOf(retiredRenamed, UNBINDABLE_PINNED_ID)
  check(
    'RETIRE-ALL: with NO dump file for the unbindable provider the run still exits 0',
    renamedRun.status === 0,
    `exit=${renamedRun.status} stderr=${renamedRun.stderr.trim().split('\n').slice(-2).join(' / ') || '(none)'}`,
  )
  check(
    'RETIRE-ALL: with NO dump file EVERY pinned id is retired (ids in neither file was the bug)',
    unbindablePinnedIds.length > 0 && unbindablePinnedIds.every((id) => renamedRetiredIds.includes(id)),
    `missing=${unbindablePinnedIds.filter((id) => !renamedRetiredIds.includes(id)).join(',')}`,
  )
  check(
    'RETIRE-ALL: with NO dump file nothing of the provider is patched',
    !Object.hasOwn(patchRenamed.providers ?? {}, UNBINDABLE_PINNED_ID) &&
      UNBINDABLE_LIVE_IN_DUMP.every((id) => !patchIds(patchRenamed).has(id)),
    `patch.providers keys include provider=${Object.hasOwn(patchRenamed.providers ?? {}, UNBINDABLE_PINNED_ID)}`,
  )
  check(
    'RETIRE-ALL: with NO dump file the run names it as a renamed/removed provider file',
    new RegExp(
      `retired wholesale with NO dump file[^\\n]*: ${UNBINDABLE_PINNED_ID}`,
    ).test(renamedRun.stdout),
    renamedRun.stdout.split('\n').find((l) => l.includes('retired wholesale')) || '(no wholesale line)',
  )
  check(
    'RETIRE-ALL: a pinned provider WITH real baseUrls and no dump file stays untouched (unchanged behaviour)',
    !Object.hasOwn(retiredRenamed.retired ?? {}, 'openai') &&
      renamedRetiredIds.length === unbindablePinnedIds.length,
    `retired providers=${allRetiredProviders(retiredRenamed).join(',')}`,
  )

  // ── 2a-ii. providersUserEndpoint: the third destination key ──────────────────
  const endpointEntry = patchA.providersUserEndpoint?.[USER_ENDPOINT_PROVIDER_ID]
  const endpointIds = sorted((endpointEntry?.models ?? []).map((m) => m.id))
  check(
    'USER-ENDPOINT: the table provider is emitted under providersUserEndpoint with the dump chat ids',
    endpointEntry !== undefined && JSON.stringify(endpointIds) === JSON.stringify(sorted(USER_ENDPOINT_KEPT)),
    `emitted=${JSON.stringify(endpointIds)} expected=${JSON.stringify(sorted(USER_ENDPOINT_KEPT))}`,
  )
  check(
    'USER-ENDPOINT: the provider entry carries name + api and NO baseUrl',
    endpointEntry?.name === 'Azure' &&
      endpointEntry?.api === 'azure-openai-responses' &&
      !Object.hasOwn(endpointEntry ?? {}, 'baseUrl'),
    `entry=${JSON.stringify({ name: endpointEntry?.name, api: endpointEntry?.api, keys: Object.keys(endpointEntry ?? {}) })}`,
  )
  check(
    'USER-ENDPOINT: NO definition carries a baseUrl key (the endpoint comes from the user)',
    (endpointEntry?.models ?? []).every((m) => !Object.hasOwn(m, 'baseUrl')),
    `defs with baseUrl=${JSON.stringify((endpointEntry?.models ?? []).filter((m) => Object.hasOwn(m, 'baseUrl')).map((m) => m.id))}`,
  )
  check(
    'USER-ENDPOINT: a bucket on a DIFFERENT api in the same dump file is NOT emitted',
    !endpointIds.includes(USER_ENDPOINT_OTHER_API_ID) &&
      !patchIds(patchA).has(USER_ENDPOINT_OTHER_API_ID),
    `emitted=${JSON.stringify(endpointIds)}`,
  )
  check(
    'USER-ENDPOINT: the skipped bucket is NAMED in the run output and the run still exits 0',
    emptyRun.status === 0 &&
      /providersUserEndpoint: skipped dump bucket\(s\)[^\n]*openai-completions/.test(emptyRun.stdout),
    `exit=${emptyRun.status} ${emptyRun.stdout.split('\n').find((l) => l.includes('skipped dump bucket')) || '(no skip line)'}`,
  )
  check(
    'USER-ENDPOINT: the endpoint provider is not also emitted under providers / providersNew',
    !Object.hasOwn(patchA.providers ?? {}, USER_ENDPOINT_PROVIDER_ID) &&
      !Object.hasOwn(patchA.providersNew ?? {}, USER_ENDPOINT_PROVIDER_ID) &&
      !Object.hasOwn(retiredA.retired ?? {}, USER_ENDPOINT_PROVIDER_ID),
    `providers=${Object.keys(patchA.providers ?? {}).includes(USER_ENDPOINT_PROVIDER_ID)} providersNew=${Object.keys(patchA.providersNew ?? {}).includes(USER_ENDPOINT_PROVIDER_ID)}`,
  )
  check(
    'USER-ENDPOINT: the run reports 1 endpoint provider and its definition count',
    /providersUserEndpoint: 1 provider whose endpoint the user supplies, 2 definitions, NO baseUrl — azure\(2, api:azure-openai-responses\)/.test(
      emptyRun.stdout,
    ),
    emptyRun.stdout.split('\n').find((l) => l.includes('providersUserEndpoint: 1 provider')) || '(no endpoint line)',
  )

  check(
    'USER-ENDPOINT: no emitted endpoint provider id is one the pinned pi already ships',
    Object.keys(patchA.providersUserEndpoint ?? {}).every(
      (id) => !pinnedAll.getBuiltinProviders().includes(id),
    ),
    `ids=${Object.keys(patchA.providersUserEndpoint ?? {}).join(',')}`,
  )

  // ── 2a-iii. an endpoint provider whose dump file is MISSING must fail, not vanish ─
  const noEndpointDump = join(root, 'dump-no-endpoint-provider')
  writeDump(
    noEndpointDump,
    Object.fromEntries(Object.entries(dumpFiles).filter(([name]) => name !== `${USER_ENDPOINT_PROVIDER_ID}.json`)),
  )
  const noEndpointRun = runGen({ dump: noEndpointDump, out: join(root, 'out-no-endpoint-provider') })
  check(
    'USER-ENDPOINT: a table entry with no dump file fails the run (a dead menu row is not shipped silently)',
    noEndpointRun.status !== 0 && /USER_ENDPOINT_PROVIDERS but --new-dir has no azure\.json/.test(noEndpointRun.stderr),
    `exit=${noEndpointRun.status} stderr=${noEndpointRun.stderr.trim().split('\n').slice(-2).join(' / ') || '(none)'}`,
  )

  // ── 2b. seeded PREVIOUS revision → the ghost-rule regression gate ──────────
  // The previous patch revision shipped GHOST_ID (gone from the dump) and the
  // still-live NEW_ID_DEEPSEEK; the previous retired file already hid
  // PREVIOUSLY_RETIRED_ID. models.json can only append, so all three are still in
  // the user's file — GHOST_ID has no upstream and must be retired.
  mkdirSync(ghostOutDir, { recursive: true })
  writeFileSync(
    join(ghostOutDir, 'model-catalog-patch.mjs'),
    previousModule(
      previousProvenance({
        providers: {
          deepseek: {
            models: [
              dumpDef({
                id: GHOST_ID,
                api: 'openai-completions',
                provider: 'deepseek',
                baseUrl: 'https://api.deepseek.com',
              }),
              dumpDef({
                id: NEW_ID_DEEPSEEK,
                api: 'openai-completions',
                provider: 'deepseek',
                baseUrl: 'https://api.deepseek.com',
              }),
            ],
          },
        },
      }),
    ),
    'utf8',
  )
  writeFileSync(
    join(ghostOutDir, 'model-catalog-retired.mjs'),
    previousModule(previousProvenance({ retired: { deepseek: [PREVIOUSLY_RETIRED_ID] } })),
    'utf8',
  )

  const ghostRun1 = runGen({ dump: dumpDir, out: ghostOutDir })
  check(
    'a run on top of a previous revision succeeds (exit 0)',
    ghostRun1.status === 0,
    `exit=${ghostRun1.status} stderr=${ghostRun1.stderr.trim().split('\n').slice(-2).join(' / ') || '(none)'}`,
  )
  check(
    'the run reports how many non-pinned ids it retired (the ghost-rule counter is non-zero)',
    /of which ghosts\s*:\s*[1-9]\d* ids/.test(ghostRun1.stdout),
    ghostRun1.stdout.split('\n').find((l) => l.includes('ghosts')) || '(no ghost line)',
  )

  const patchB = await loadDataModule(join(ghostOutDir, 'model-catalog-patch.mjs'), 'ghost1')
  const retiredB = await loadDataModule(join(ghostOutDir, 'model-catalog-retired.mjs'), 'ghost1')
  const idsB = patchIds(patchB)
  const retiredDeepseekB = retiredIdsOf(retiredB, 'deepseek')

  check(
    'GHOST RULE: an id the PREVIOUS patch revision shipped, absent from the dump, is retired',
    retiredDeepseekB.includes(GHOST_ID),
    `retired.deepseek=${JSON.stringify(retiredDeepseekB)}`,
  )
  check(
    'GHOST RULE: the ghost is retired only for the provider that shipped it',
    !retiredIdsOf(retiredB, 'cerebras').includes(GHOST_ID),
    `retired.cerebras=${JSON.stringify(retiredIdsOf(retiredB, 'cerebras'))}`,
  )
  check(
    'GHOST RULE: the ghost never leaks into the patch',
    !idsB.has(GHOST_ID),
    `patch ids=${sorted(idsB).join(',')}`,
  )
  check(
    'GHOST RULE: an id already in the previous retired file stays retired (fixpoint)',
    retiredDeepseekB.includes(PREVIOUSLY_RETIRED_ID),
    `retired.deepseek=${JSON.stringify(retiredDeepseekB)}`,
  )
  check(
    'GHOST RULE: a previous-revision id that IS in the dump is not retired',
    idsB.has(NEW_ID_DEEPSEEK) && !retiredDeepseekB.includes(NEW_ID_DEEPSEEK),
    `retired.deepseek=${JSON.stringify(retiredDeepseekB)}`,
  )
  check(
    'GHOST RULE: a pinned id the dump omits is retired in the seeded run too',
    retiredDeepseekB.length > 0,
    'retired.deepseek is empty',
  )

  // ── 2d. determinism: two consecutive runs, byte-identical, fixpoint ────────
  const genBefore = {
    patch: sha256File(join(ghostOutDir, 'model-catalog-patch.mjs')),
    retired: sha256File(join(ghostOutDir, 'model-catalog-retired.mjs')),
  }
  const ghostRun2 = runGen({ dump: dumpDir, out: ghostOutDir })
  const genAfter = {
    patch: sha256File(join(ghostOutDir, 'model-catalog-patch.mjs')),
    retired: sha256File(join(ghostOutDir, 'model-catalog-retired.mjs')),
  }

  check(
    'a re-run succeeds (exit 0)',
    ghostRun2.status === 0,
    `exit=${ghostRun2.status} stderr=${ghostRun2.stderr.trim().split('\n').slice(-2).join(' / ') || '(none)'}`,
  )
  check(
    'DETERMINISM: two consecutive runs are byte-identical (patch)',
    genBefore.patch && genBefore.patch === genAfter.patch,
    `${genBefore.patch} != ${genAfter.patch}`,
  )
  check(
    'DETERMINISM: two consecutive runs are byte-identical (retired)',
    genBefore.retired && genBefore.retired === genAfter.retired,
    `${genBefore.retired} != ${genAfter.retired}`,
  )

  const retiredAfter = await loadDataModule(join(ghostOutDir, 'model-catalog-retired.mjs'), 'ghost2')
  const countsBefore = Object.fromEntries(
    Object.entries(retiredB.retired ?? {}).map(([p, list]) => [p, list.length]),
  )
  const countsAfter = Object.fromEntries(
    Object.entries(retiredAfter.retired ?? {}).map(([p, list]) => [p, list.length]),
  )
  check(
    'DETERMINISM: the retired set does not grow on a re-run',
    JSON.stringify(sorted(allRetiredProviders(retiredAfter))) === JSON.stringify(sorted(allRetiredProviders(retiredB))) &&
      JSON.stringify(countsAfter) === JSON.stringify(countsBefore) &&
      JSON.stringify(retiredAfter.retired) === JSON.stringify(retiredB.retired),
    `before=${JSON.stringify(retiredB.retired)} after=${JSON.stringify(retiredAfter.retired)}`,
  )
  // Independent oracle for the ghost rule, computed here rather than read from the
  // generator's own stdout: every retired id must be absent from the pinned catalog
  // AND from the dump, and every ghost the previous revision shipped must be in it.
  const dumpLiveIds = new Set()
  for (const body of Object.values(dumpFiles)) {
    for (const [api, models] of Object.entries(body)) {
      for (const def of Object.values(models)) {
        if (pinnedApis.has(api) && def.type === 'chat') dumpLiveIds.add(def.id)
      }
    }
  }
  const retiredNotInDump = retiredIdsOf(retiredAfter, 'deepseek').every((id) => !dumpLiveIds.has(id))
  check(
    'GHOST RULE (oracle): every retired id is really absent from the dump',
    retiredNotInDump,
    `retired.deepseek=${JSON.stringify(retiredIdsOf(retiredAfter, 'deepseek'))} dumpLive=${JSON.stringify(sorted(dumpLiveIds))}`,
  )
  check(
    'GHOST RULE (oracle): every non-pinned retired id was reachable from a previous revision',
    retiredIdsOf(retiredAfter, 'deepseek')
      .filter((id) => !pinnedIdsFor('deepseek').has(id))
      .every((id) => id === GHOST_ID || id === PREVIOUSLY_RETIRED_ID),
    `non-pinned retired=${JSON.stringify(retiredIdsOf(retiredAfter, 'deepseek').filter((id) => !pinnedIdsFor('deepseek').has(id)))}`,
  )
  check(
    'DETERMINISM: the re-run reproduced the exact same retired list (no per-run growth)',
    JSON.stringify(retiredAfter.retired) === JSON.stringify(retiredB.retired) && retiredIdsOf(retiredAfter, 'deepseek').includes(GHOST_ID),
    `run1=${JSON.stringify(retiredB.retired)} run2=${JSON.stringify(retiredAfter.retired)}`,
  )

  // ── 3. --check: 0 right after a generation, 1 on a drifted out-dir ─────────
  const checkClean = runGen({ dump: dumpDir, out: ghostOutDir, extra: ['--check'] })
  check(
    '--check exits 0 right after a generation',
    checkClean.status === 0 && !/DRIFT/.test(checkClean.stdout),
    `exit=${checkClean.status} out=${checkClean.stdout.trim().split('\n').slice(-2).join(' | ')}`,
  )

  // Drift one byte of the emitted patch, exactly as a hand-edit or a stale file would.
  const patchPathGhost = join(ghostOutDir, 'model-catalog-patch.mjs')
  const driftedText = `${readFileSync(patchPathGhost, 'utf8')}// drifted by genModelCatalogPatch.selfcheck\n`
  writeFileSync(patchPathGhost, driftedText, 'utf8')
  const checkDrift = runGen({ dump: dumpDir, out: ghostOutDir, extra: ['--check'] })
  check(
    '--check exits 1 on a drifted out-dir and names the drifted file',
    checkDrift.status === 1 && /DRIFT: .*model-catalog-patch\.mjs/.test(checkDrift.stdout),
    `exit=${checkDrift.status} out=${checkDrift.stdout.trim().split('\n').slice(-3).join(' | ')}`,
  )
  check(
    '--check is read-only: the drifted file is left exactly as it was',
    readFileSync(patchPathGhost, 'utf8') === driftedText,
    '--check rewrote the out-dir',
  )

  // ── tamper gate: a dump whose bytes do not match its manifest must abort ───
  const tamperDump = join(root, 'dump-tampered')
  writeDump(tamperDump, dumpFiles)
  writeManifest(tamperDump, dumpHashes, { tamperedFile: 'deepseek.json' }) // wrong sha256 for one file
  const tamperRun = runGen({ dump: tamperDump, out: tamperOutDir })
  check(
    'TAMPER: a dump whose sha256 does not match .manifest.json makes the generator exit non-zero',
    tamperRun.status !== 0,
    `exit=${tamperRun.status} (expected non-zero)`,
  )
  check(
    'TAMPER: the abort names the offending file and the manifest',
    /does not match \.manifest\.json/.test(tamperRun.stderr) && tamperRun.stderr.includes('deepseek.json'),
    tamperRun.stderr.trim().split('\n').slice(-2).join(' / ') || '(no stderr)',
  )
  check(
    'TAMPER: a tampered dump writes no patch/retired file',
    !existsSync(join(tamperOutDir, 'model-catalog-patch.mjs')) &&
      !existsSync(join(tamperOutDir, 'model-catalog-retired.mjs')),
    `out-dir contents=${existsSync(tamperOutDir) ? readdirSync(tamperOutDir).join(',') : '(dir absent)'}`,
  )

  // ── guards the ghost rule depends on ──────────────────────────────────────
  const strictNoDump = spawnSync(
    process.execPath,
    [GEN, '--source', FIXED_SOURCE, '--out-dir', join(root, 'out-nodump')],
    {
      cwd: REPO,
      encoding: 'utf8',
      env: { ...process.env, FATIAO_PI_AI_CATALOG_DIR: '' },
      timeout: 120_000,
    },
  )
  check(
    'the generator refuses to guess a dump path (no --new-dir, no env → non-zero)',
    strictNoDump.status !== 0 && /--new-dir/.test(strictNoDump.stderr ?? ''),
    `exit=${strictNoDump.status} stderr=${(strictNoDump.stderr ?? '').trim().split('\n')[0]}`,
  )

  mkdirSync(brokenPrevOutDir, { recursive: true })
  writeFileSync(join(brokenPrevOutDir, 'model-catalog-patch.mjs'), 'export default { this is not javascript\n', 'utf8')
  const brokenPrevRun = runGen({ dump: dumpDir, out: brokenPrevOutDir })
  check(
    'an unreadable previous revision fails loudly instead of silently dropping the ghosts',
    brokenPrevRun.status !== 0 && /previous revision/.test(brokenPrevRun.stderr),
    `exit=${brokenPrevRun.status} stderr=${brokenPrevRun.stderr.trim().split('\n').slice(-1)}`,
  )

  // ── no network, no repo writes ────────────────────────────────────────────
  const genSource = readFileSync(GEN, 'utf8')
  check(
    'the generator performs no network I/O (no fetch, no node:http(s)/net/dns/tls import)',
    !/\bfetch\s*\(/.test(genSource) && !/from\s+['"]node:(https?|net|dns|tls)['"]/.test(genSource),
    'generator source contains a network call',
  )
  check(
    'this selfcheck never writes into the repo (generated data + generator unchanged)',
    sha256File(PATCH_FILE) === repoBefore.patch &&
      sha256File(RETIRED_FILE) === repoBefore.retired &&
      sha256File(GEN) === repoBefore.gen,
    `patch ${repoBefore.patch}→${sha256File(PATCH_FILE)} retired ${repoBefore.retired}→${sha256File(RETIRED_FILE)} gen ${repoBefore.gen}→${sha256File(GEN)}`,
  )
} finally {
  rmSync(root, { recursive: true, force: true })
}

check('every fixture directory was inside mkdtemp and is removed', !existsSync(root), `left behind: ${root}`)

if (failures.length) {
  console.error(`\ngenModelCatalogPatch.selfcheck FAILED (${failures.length} of ${assertions} assertions)`)
  for (const f of failures) console.error(`  FAIL ${f}`)
  process.exit(1)
}
console.log(`\ngenModelCatalogPatch.selfcheck PASSED (${assertions} assertions)`)
