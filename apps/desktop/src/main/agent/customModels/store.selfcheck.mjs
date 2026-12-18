#!/usr/bin/env node
/**
 * customModels/store.selfcheck.mjs — run:
 *   node --import tsx apps/desktop/src/main/agent/customModels/store.selfcheck.mjs
 *
 * Why: the custom-model CRUD moved out of the `models` plugin pack into the host
 * (2026-10-27). This is the replacement coverage for what the pack's
 * `models.selfcheck.mjs` / `modelsSeed.selfcheck.mjs` used to pin, on the new
 * single-writer path (`settings/store.ts`), and it pins the two PRODUCT
 * decisions that came with the move:
 *
 *   · every stored row carries concrete limits, which is why the two boot-time
 *     heal passes are gone — so this file asserts the heal symbols do NOT exist
 *     (a re-added `healMissingLimits` would mean the CRUD silently went back to
 *     "store the empty value and fix it later");
 *   · validation is fail-closed BEFORE the first write: a rejected entry leaves
 *     settings.json / agent/models.json / agent/credentials.enc byte-identical.
 *
 * Plain node cannot import `.ts`, hence the documented `--import tsx` invocation
 * (run-selfchecks.mjs tries exactly that first).
 */
process.env['PI_OFFLINE'] = '1'

import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-custommodels-store-'))
process.env['FATIAO_DATA_ROOT'] = dataRoot

const settingsPath = join(dataRoot, 'settings.json')
const modelsJsonPath = join(dataRoot, 'agent', 'models.json')
const credentialsPath = join(dataRoot, 'agent', 'credentials.enc')

const { setSettingsDataRoot, getMainSettings, setMainSettings } = await import(
  '../../settings/store.ts'
)
setSettingsDataRoot(dataRoot)
const modelAuth = await import('../modelAuth.ts')
modelAuth.setModelAuthDataRoot(dataRoot)
const store = await import('./store.ts')

let passed = 0
let failed = 0

function check(name, cond, extra) {
  if (cond) {
    passed += 1
    console.log(`PASS  ${name}`)
  } else {
    failed += 1
    console.log(`FAIL  ${name}${extra === undefined ? '' : ` — ${JSON.stringify(extra)}`}`)
  }
}

const sha256 = (file) => (existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : '-')
const fileHashes = () => ({ settings: sha256(settingsPath), models: sha256(modelsJsonPath), credentials: sha256(credentialsPath) })
const sameHashes = (a, b) => a.settings === b.settings && a.models === b.models && a.credentials === b.credentials
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const rows = () => store.listRows()

try {
  // ── 1. effectiveLimits fallback ────────────────────────────────────────────
  {
    const d = store.effectiveLimits({})
    check(
      'effectiveLimits({}) → documented defaults',
      d.contextWindow === store.DEFAULT_CONTEXT_WINDOW && d.maxTokens === store.DEFAULT_MAX_TOKENS,
      d,
    )
    const zero = store.effectiveLimits({ contextWindow: 0, maxTokens: -1 })
    check(
      'effectiveLimits: 0 / negative → defaults',
      zero.contextWindow === 65536 && zero.maxTokens === 16384,
      zero,
    )
    const str = store.effectiveLimits({ contextWindow: '128000', maxTokens: null })
    check(
      'effectiveLimits: string / null → defaults',
      str.contextWindow === 65536 && str.maxTokens === 16384,
      str,
    )
    const kept = store.effectiveLimits({ contextWindow: 128000, maxTokens: 8192 })
    check('effectiveLimits: stored values win', kept.contextWindow === 128000 && kept.maxTokens === 8192, kept)
    check('DEFAULT_CONTEXT_WINDOW is 65536', store.DEFAULT_CONTEXT_WINDOW === 65536)
    check('DEFAULT_MAX_TOKENS is 16384', store.DEFAULT_MAX_TOKENS === 16384)
  }

  // ── 2. pickModelLimits: field sources + range gate ────────────────────────
  {
    for (const field of ['context_length', 'context_window', 'max_context_length', 'max_input_tokens']) {
      const p = store.pickModelLimits({ [field]: 128000 })
      check(`pickModelLimits reads ${field}`, p.contextWindow === 128000, p)
    }
    for (const field of ['max_tokens', 'max_output_tokens']) {
      const p = store.pickModelLimits({ [field]: 8192 })
      check(`pickModelLimits reads ${field}`, p.maxTokens === 8192, p)
    }
    check(
      'pickModelLimits: priority order (first declared wins)',
      store.pickModelLimits({ context_length: 32000, context_window: 128000 }).contextWindow === 32000,
    )
    const low = store.pickModelLimits({ context_length: 4095, max_tokens: 511 })
    check('pickModelLimits drops out-of-range (below)', low.contextWindow === undefined && low.maxTokens === undefined, low)
    const high = store.pickModelLimits({ context_length: 1048577, max_tokens: 262145 })
    check('pickModelLimits drops out-of-range (above)', high.contextWindow === undefined && high.maxTokens === undefined, high)
    const bad = store.pickModelLimits({ context_length: 1.5, max_tokens: '8192' })
    check(
      'pickModelLimits drops non-integer / non-number',
      bad.contextWindow === undefined && bad.maxTokens === undefined,
      bad,
    )
    check('pickModelLimits(null) → {}', Object.keys(store.pickModelLimits(null)).length === 0)
  }

  // ── 3. create: prefixed name, concrete limits, custom_<uuid> id, mirror ───
  {
    const res = await store.upsertCustomModel({
      name: 'My GPT',
      baseUrl: 'https://api.example.test/v1',
      modelId: 'gpt-x',
    })
    check('create: ok envelope', res.ok === true, res)
    const model = res.ok ? res.value.model : {}
    check('create: id is custom_<uuid>', /^custom_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(String(model.id)), model.id)
    check('create: stored name carries the label prefix', model.name === 'Custom Models / My GPT', model.name)
    check('create: contextWindow is concrete (default)', model.contextWindow === 65536, model.contextWindow)
    check('create: maxTokens is concrete (default)', model.maxTokens === 16384, model.maxTokens)
    check('create: hasKey false without a key', model.hasKey === false)
    check('create: createdAt === updatedAt on insert', model.createdAt === model.updatedAt)

    const onDisk = getMainSettings().customModels ?? []
    check('create: settings.json holds exactly one row', onDisk.length === 1, onDisk.length)
    check(
      'create: row on disk has concrete limits (not undefined)',
      onDisk[0]?.contextWindow === 65536 && onDisk[0]?.maxTokens === 16384,
      onDisk[0],
    )

    const mirror = JSON.parse(readFileSync(modelsJsonPath, 'utf8'))
    const provider = mirror?.providers?.[String(model.id)]
    check('create: agent/models.json mirrors the custom_* provider', !!provider && typeof provider === 'object')
    check(
      'create: mirrored provider declares the same limits',
      provider?.models?.[0]?.contextWindow === 65536 && provider?.models?.[0]?.maxTokens === 16384,
      provider?.models?.[0],
    )

    const second = await store.upsertCustomModel({
      name: 'Custom Models / Other',
      baseUrl: 'https://api.example.test/v2',
      modelId: 'gpt-y',
    })
    check(
      'create: an already-prefixed name is not double-prefixed',
      second.ok === true && second.value.model.name === 'Custom Models / Other',
      second.ok ? second.value.model.name : second,
    )
    check('create: two rows listed', rows().length === 2, rows().length)

    // ── 4. update in place ──
    sleep(5)
    const created = model
    const upd = await store.upsertCustomModel({
      id: String(created.id),
      name: 'My GPT renamed',
      baseUrl: 'https://api.example.test/v3',
      modelId: 'gpt-x',
      contextWindow: 128000,
      maxTokens: 8192,
    })
    check('update: ok envelope', upd.ok === true, upd)
    const updated = upd.ok ? upd.value.model : {}
    check('update: same id', updated.id === created.id, updated.id)
    check('update: name replaced (still prefixed)', updated.name === 'Custom Models / My GPT renamed', updated.name)
    check('update: limits replaced', updated.contextWindow === 128000 && updated.maxTokens === 8192, updated)
    check('update: createdAt unchanged', updated.createdAt === created.createdAt)
    check('update: updatedAt moved', updated.updatedAt !== created.updatedAt, [created.updatedAt, updated.updatedAt])
    check('update: no extra row appeared', rows().length === 2, rows().length)

    // ── 5. duplicate name (case-insensitive) + byte-identical files ──
    const before = fileHashes()
    const dup = await store.upsertCustomModel({
      name: 'OTHER',
      baseUrl: 'https://api.example.test/v9',
      modelId: 'gpt-z',
    })
    check('duplicate name: rejected', dup.ok === false, dup)
    check('duplicate name: message says already exists', /already exists/i.test(dup.ok ? '' : dup.message), dup)
    check('duplicate name: three files byte-identical', sameHashes(before, fileHashes()))

    // ── 6. validation boundary ──
    const badCases = [
      ['non-http(s) baseUrl', { name: 'Ftp', baseUrl: 'ftp://api.example.test/v1', modelId: 'm' }, /baseUrl/],
      ['missing baseUrl', { name: 'NoUrl', modelId: 'm' }, /baseUrl/],
      ['contextWindow 4095', { name: 'LowCtx', baseUrl: 'https://a.test/v1', modelId: 'm', contextWindow: 4095 }, /contextWindow/],
      ['contextWindow 1048577', { name: 'HighCtx', baseUrl: 'https://a.test/v1', modelId: 'm', contextWindow: 1048577 }, /contextWindow/],
      ['maxTokens 100', { name: 'LowMax', baseUrl: 'https://a.test/v1', modelId: 'm', maxTokens: 100 }, /maxTokens/],
      ['blank name', { name: '   ', baseUrl: 'https://a.test/v1', modelId: 'm' }, /name/],
      ['modelId too long', { name: 'LongId', baseUrl: 'https://a.test/v1', modelId: 'x'.repeat(201) }, /modelId/],
      ['apiKey too long', { name: 'LongKey', baseUrl: 'https://a.test/v1', modelId: 'm', apiKey: 'x'.repeat(8193) }, /apiKey/],
    ]
    for (const [label, input, pattern] of badCases) {
      const res = await store.upsertCustomModel(input)
      check(`reject ${label}`, res.ok === false && pattern.test(res.message), res)
    }
    // QA-1027 L4: a blank name must be machine-readable, so the settings page can
    // swap the raw `name: Required` for `settings.model.nameRequired` inline.
    for (const [label, input] of [
      ['whitespace-only name', { name: '   ', baseUrl: 'https://a.test/v1', modelId: 'm' }],
      ['empty name (schema path)', { name: '', baseUrl: 'https://a.test/v1', modelId: 'm' }],
      ['missing name (schema path)', { baseUrl: 'https://a.test/v1', modelId: 'm' }],
    ]) {
      const res = await store.upsertCustomModel(input)
      check(`blank ${label}: code is E_NAME_REQUIRED`, res.ok === false && res.code === store.E_NAME_REQUIRED, res)
    }
    const nonNameReject = await store.upsertCustomModel({ name: 'NoUrl2', modelId: 'm' })
    check(
      'a non-name rejection carries NO code (no mis-mapping)',
      nonNameReject.ok === false && nonNameReject.code === undefined,
      nonNameReject,
    )
    check('rejects: three files still byte-identical', sameHashes(before, fileHashes()))
    check('rejects: no extra row appeared', rows().length === 2, rows().length)

    // sensitive headers are dropped, harmless ones are kept
    const hdr = await store.upsertCustomModel({
      name: 'Headers',
      baseUrl: 'https://api.example.test/v4',
      modelId: 'm',
      headers: { Authorization: 'Bearer leak', 'x-api-key': 'leak', 'X-Tenant': 'acme' },
    })
    const stored = (getMainSettings().customModels ?? []).find((m) => m.name === 'Custom Models / Headers')
    check('sanitizeHeaders: sensitive headers dropped', hdr.ok === true && stored?.headers?.['X-Tenant'] === 'acme', stored?.headers)
    check(
      'sanitizeHeaders: no authorization / x-api-key key survives',
      !('Authorization' in (stored?.headers ?? {})) && !('x-api-key' in (stored?.headers ?? {})),
      stored?.headers,
    )

    // ── 7. key lands in the sealed store, never in settings.json ──
    const keyTarget = String(created.id)
    const setKey = await store.setCustomModelKey({ id: keyTarget, apiKey: 'sk-test-secret-value' })
    check('setCustomModelKey: ok envelope', setKey.ok === true, setKey)
    check('setCustomModelKey: row reports hasKey', rows().find((r) => r.id === keyTarget)?.hasKey === true)
    check('setCustomModelKey: hasStoredApiKey agrees', modelAuth.hasStoredApiKey(keyTarget) === true)
    check('setCustomModelKey: credentials.enc written', existsSync(credentialsPath) && statSync(credentialsPath).size > 0)
    check(
      'setCustomModelKey: the key is not in settings.json plaintext',
      !readFileSync(settingsPath, 'utf8').includes('sk-test-secret-value'),
    )
    check(
      'setCustomModelKey: the key is not in models.json plaintext',
      !readFileSync(modelsJsonPath, 'utf8').includes('sk-test-secret-value'),
    )
    const unknownKey = await store.setCustomModelKey({ id: 'custom_unknown', apiKey: 'sk-x' })
    check('setCustomModelKey: unknown id rejected', unknownKey.ok === false, unknownKey)

    // ── 8. remove + pointer reset + idempotency ──
    setMainSettings({ llmProvider: keyTarget, llmModel: 'gpt-x' })
    const removed = await store.removeCustomModel({ id: keyTarget })
    check('remove: ok envelope', removed.ok === true && removed.value.id === keyTarget, removed)
    check('remove: row gone', !rows().some((r) => r.id === keyTarget))
    const afterRemove = getMainSettings()
    check('remove: default-model pointer cleared', afterRemove.llmProvider === undefined && afterRemove.llmModel === undefined, {
      llmProvider: afterRemove.llmProvider,
      llmModel: afterRemove.llmModel,
    })
    const mirrorAfter = JSON.parse(readFileSync(modelsJsonPath, 'utf8'))
    check('remove: mirror provider gone', !(keyTarget in (mirrorAfter?.providers ?? {})))
    const again = await store.removeCustomModel({ id: keyTarget })
    check('remove: second call is rejected (unknown id)', again.ok === false, again)
  }

  // ── 8a. lastModel pointer + stored credential cleanup ──
  {
    const active = await store.upsertCustomModel({
      name: 'Active LastModel',
      baseUrl: 'https://active.test/v1',
      modelId: 'active-x',
      apiKey: 'sk-active-lastmodel-key',
    })
    const activeId = active.ok ? active.value.model.id : ''
    check('lastModel cleanup: key stored before delete', modelAuth.hasStoredApiKey(activeId) === true)
    setMainSettings({ lastModel: { providerId: activeId, modelId: 'active-x' } })
    const removedActive = await store.removeCustomModel({ id: activeId })
    check('lastModel cleanup: active row removed', removedActive.ok === true, removedActive)
    check(
      'lastModel cleanup: deleting active provider resets settings.lastModel to null',
      getMainSettings().lastModel === null,
      getMainSettings().lastModel,
    )
    check(
      'lastModel cleanup: stored API key removed from credential store',
      modelAuth.hasStoredApiKey(activeId) === false,
    )

    const other = await store.upsertCustomModel({
      name: 'Other LastModel',
      baseUrl: 'https://other.test/v1',
      modelId: 'other-x',
      apiKey: 'sk-other-lastmodel-key',
    })
    const otherId = other.ok ? other.value.model.id : ''
    setMainSettings({ lastModel: { providerId: 'provider-elsewhere', modelId: 'some-model' } })
    const removedOther = await store.removeCustomModel({ id: otherId })
    check('lastModel cleanup: unrelated row removed', removedOther.ok === true, removedOther)
    check(
      'lastModel cleanup: a pointer to another provider is left untouched',
      getMainSettings().lastModel?.providerId === 'provider-elsewhere' &&
        getMainSettings().lastModel?.modelId === 'some-model',
      getMainSettings().lastModel,
    )
    check(
      'lastModel cleanup: unrelated row credential removed too',
      modelAuth.hasStoredApiKey(otherId) === false,
    )
  }

  // ── 8b. enable / disable: a flag, never a delete ─────────────────────────
  {
    const created = await store.upsertCustomModel({
      name: 'Toggle Me',
      baseUrl: 'https://toggle.test/v1',
      modelId: 'toggle-x',
      apiKey: 'sk-toggle-key',
      contextWindow: 128000,
      maxTokens: 8192,
    })
    const id = created.ok ? created.value.model.id : ''
    check('toggle: row starts enabled (field absent ⇒ true)', rows().find((r) => r.id === id)?.enabled === true)

    const off = await store.setCustomModelEnabled({ id, enabled: false })
    check('toggle: off returns the new flag', off.ok === true && off.value.enabled === false, off)
    const stored = getMainSettings().customModels.find((m) => m.id === id)
    check('toggle: settings.json carries enabled=false', stored?.enabled === false, stored)
    check('toggle: row keeps its key state while off', rows().find((r) => r.id === id)?.hasKey === true)
    check(
      'toggle: limits and endpoint untouched while off',
      stored?.contextWindow === 128000 && stored?.maxTokens === 8192 && stored?.baseUrl === 'https://toggle.test/v1',
      stored,
    )
    check('toggle: the mirror provider stays in models.json', id in (JSON.parse(readFileSync(modelsJsonPath, 'utf8'))?.providers ?? {}))

    const updatedAtBefore = stored?.updatedAt
    const on = await store.setCustomModelEnabled({ id, enabled: true })
    check('toggle: back on', on.ok === true && on.value.enabled === true, on)
    check('toggle: row reads enabled again', rows().find((r) => r.id === id)?.enabled === true)
    const afterOn = getMainSettings().customModels.find((m) => m.id === id)?.updatedAt
    check(
      'toggle: the flip stamps updatedAt (never moves backwards)',
      typeof afterOn === 'string' && !!updatedAtBefore && afterOn >= updatedAtBefore,
      { before: updatedAtBefore, after: afterOn },
    )

    const bad = await store.setCustomModelEnabled({ id: 'custom_nope', enabled: false })
    check('toggle: unknown id is rejected', bad.ok === false, bad)
    const malformed = await store.setCustomModelEnabled({ id, enabled: 'yes' })
    check('toggle: non-boolean is rejected', malformed.ok === false, malformed)

    check(
      'toggle: a disabled model is not offered for auto-selection',
      await (async () => {
        await store.setCustomModelEnabled({ id, enabled: false })
        const options = await modelAuth.listRunnableChatOptions()
        await store.setCustomModelEnabled({ id, enabled: true })
        return !options.some((o) => o.providerId === id)
      })(),
      'listed while off',
    )
    await store.removeCustomModel({ id })
  }

  // ── 9. detectModelLimits: read-only /models probe ────────────────────────
  {
    const http = await import('node:http')
    let seenAuth = ''
    const server = http.createServer((req, res) => {
      seenAuth = String(req.headers['authorization'] ?? '')
      if (req.url === '/v1/models') {
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ data: [{ id: 'gpt-x', context_length: 128000, max_tokens: 8192 }] }))
        return
      }
      if (req.url === '/nolimits/v1/models' || req.url === '/nolimits/models') {
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ data: [{ id: 'gpt-x' }] }))
        return
      }
      res.statusCode = 404
      res.end('nope')
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}`
    const beforeProbe = fileHashes()
    try {
      const hit = await store.detectModelLimits({ baseUrl: `${base}/v1`, modelId: 'gpt-x', apiKey: 'sk-probe' })
      check('detect: ok envelope with detected limits', hit.ok === true && hit.value.contextWindow === 128000 && hit.value.maxTokens === 8192, hit)
      check('detect: sends the key as a Bearer header', seenAuth === 'Bearer sk-probe', seenAuth)

      const single = await store.detectModelLimits({ baseUrl: `${base}/v1`, modelId: 'unknown-id' })
      check(
        'detect: a single-entry list is used despite a different model id',
        single.ok === true && single.value.contextWindow === 128000,
        single,
      )

      const noLimits = await store.detectModelLimits({ baseUrl: `${base}/nolimits`, modelId: 'gpt-x' })
      check('detect: entry without limits → failure envelope', noLimits.ok === false && /no context\/output limits/i.test(noLimits.message), noLimits)

      const notFound = await store.detectModelLimits({ baseUrl: `${base}/missing`, modelId: 'gpt-x' })
      check('detect: HTTP error → failure envelope', notFound.ok === false && /HTTP 404/.test(notFound.message), notFound)

      const badUrl = await store.detectModelLimits({ baseUrl: 'ftp://x.test/v1', modelId: 'gpt-x' })
      check('detect: non-http(s) baseUrl rejected', badUrl.ok === false, badUrl)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
    check('detect: never writes a file', sameHashes(beforeProbe, fileHashes()))
  }

  // ── 10. no auto-correction: the heal passes must not come back ────────────
  {
    // Comments are stripped first: the file's header explains WHY the passes were
    // deleted and names them, which must not red the gate by itself.
    const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    const storeSrc = strip(readFileSync(new URL('./store.ts', import.meta.url), 'utf8'))
    for (const symbol of ['healOptimisticLimits', 'correctLimitsDown', 'healMissingLimits']) {
      check(`store.ts does not export ${symbol} (deleted by product decision)`, !storeSrc.includes(symbol))
    }
    check(
      'store.ts never touches settings.json directly (single writer = settings/store.ts)',
      !/readFileSync|writeFileSync/.test(storeSrc),
    )
    const modelAuthSrc = readFileSync(new URL('../modelAuth.ts', import.meta.url), 'utf8')
    const block = modelAuthSrc.slice(modelAuthSrc.indexOf('export function toProviderConfig'))
    check(
      'modelAuth.ts#toProviderConfig fills limits via effectiveLimits',
      block.slice(0, 600).includes('effectiveLimits'),
    )
    check(
      'modelAuth.ts no longer gates custom_* on capabilities.model',
      !modelAuthSrc.includes('customModelsAllowed'),
    )
  }

  // ── 11. wiring: the five channels exist on both sides of the bridge ───────
  {
    const ipcSrc = readFileSync(new URL('../modelAuthIpc.ts', import.meta.url), 'utf8')
    for (const channel of [
      'modelAuth:listCustomModels',
      'modelAuth:upsertCustomModel',
      'modelAuth:removeCustomModel',
      'modelAuth:setCustomModelKey',
      'modelAuth:detectModelLimits',
      'modelAuth:defaultLimits',
    ]) {
      check(`modelAuthIpc registers ${channel}`, ipcSrc.includes(`ipcMain.handle('${channel}'`))
    }
    const preloadSrc = readFileSync(new URL('../../../preload/index.ts', import.meta.url), 'utf8')
    for (const api of [
      'modelAuthUpsertCustomModel',
      'modelAuthRemoveCustomModel',
      'modelAuthSetCustomModelKey',
      'modelAuthDetectModelLimits',
      'modelAuthDefaultLimits',
    ]) {
      check(`preload exposes ${api}`, preloadSrc.includes(api))
    }
    check('preload kept the OAuth answer channel', preloadSrc.includes('modelAuth:answer'))
    check('preload kept the modelAuth:event push channel', preloadSrc.includes("'modelAuth:event'"))
    const envSrc = readFileSync(new URL('../../../renderer/src/env.d.ts', import.meta.url), 'utf8')
    for (const api of [
      'modelAuthUpsertCustomModel',
      'modelAuthRemoveCustomModel',
      'modelAuthSetCustomModelKey',
      'modelAuthDetectModelLimits',
      'modelAuthDefaultLimits',
    ]) {
      check(`env.d.ts declares ${api}`, envSrc.includes(api))
    }
  }
} catch (err) {
  failed += 1
  console.log(`FAIL  threw: ${err instanceof Error ? err.stack : String(err)}`)
} finally {
  rmSync(dataRoot, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
