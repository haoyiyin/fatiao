// provider-github-copilot/backend.selfcheck.mjs — this pack's backend contract.
//
// Why: every provider pack is a copy of the reference pack (provider-openai), so
// the two things a bad copy silently breaks have to be asserted against THIS
// directory:
//
//   1. the pack speaks for the provider id it claims. An ordinary pack must
//      forward `plugin_<slug>`; an adopt-builtin pack must forward the BUILTIN id
//      and must NOT register saveKey/clearKey at all (the host only lets a pack
//      write `plugin_<slug>`, so those services could only ever be refusals);
//   2. the sealed-key / OAuth services forward EXACTLY the args the host expects,
//      and refresh the composer afterwards (a saved key that never reaches the
//      dropdown is indistinguishable from a broken save).
//
// No framework, no electron: the pack backend is plain ESM with node builtins,
// so it is imported directly with a fake bridge.
//
// Run: node apps/desktop/resources/plugins/provider-github-copilot/backend.selfcheck.mjs
import { readFileSync, readdirSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, copyFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACKS_DIR = dirname(HERE)
// Literals, not derived: a copy that kept the reference's slug/provider id must
// fail here and name this file.
const SLUG = 'provider-github-copilot'
const EXPECTED_ID = 'github-copilot'
const EXPECTED_SERVICES = ['cancelLogin', 'login', 'logout', 'status']

let passed = 0
const failures = []
function check(name, ok, detail = '') {
  if (ok) {
    passed++
    console.log(`  ok   ${name}${detail ? ` — ${detail}` : ''}`)
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`)
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

// ── fake bridge: records every host call, keeps a fake sealed store ──
function makeBridge() {
  const services = new Map()
  const calls = []
  const state = { hasKey: false, config: {} }
  const host = {
    call: async (name, args) => {
      calls.push({ name, args })
      if (name === 'providerKeyStatus') return { ok: true, value: { hasKey: state.hasKey } }
      if (name === 'saveProviderKey') {
        if (args && args.clear === true) {
          state.hasKey = false
          return { ok: true, value: { saved: false, cleared: true } }
        }
        state.hasKey = true
        return { ok: true, value: { saved: true } }
      }
      if (name === 'getPluginConfig') return state.config
      if (name === 'modelStoreChanged') return { ok: true }
      if (name === 'providerOAuthLogin' || name === 'providerOAuthLogout') {
        return { ok: true, value: { providerId: args && args.providerId } }
      }
      if (name === 'providerOAuthCancel') return { ok: true, value: { cancelled: true } }
      throw new Error('unexpected host call: ' + name)
    },
  }
  const bridge = { registerService: (name, fn) => { services.set(name, fn) }, host }
  return { bridge, services, calls, state }
}

async function loadPack(dir) {
  const mod = await import(pathToFileURL(join(dir, 'backend.js')).href)
  const fake = makeBridge()
  mod.register(fake.bridge)
  const provider = JSON.parse(readFileSync(join(dir, 'provider.json'), 'utf8'))
  return {
    ...fake,
    meta: mod.PROVIDER_PACK_META,
    providerId: mod.PROVIDER_PACK_META.providerId,
    slug: mod.PROVIDER_PACK_META.slug,
    provider,
  }
}

// ── shape gate, driven by a pack's OWN provider.json ──
//   ordinary pack            → status/saveKey/clearKey
//   + oauth                  → + login/logout/cancelLogin
//   adopt-builtin (providerId) → status/login/logout/cancelLogin (NO key services)
function servicesFor(provider) {
  const adopted = typeof provider.providerId === 'string' && provider.providerId.length > 0
  const oauth = provider.oauth !== undefined && provider.oauth !== null
  const names = ['status']
  if (!adopted) names.push('clearKey', 'saveKey')
  if (oauth) names.push('cancelLogin', 'login', 'logout')
  return names.sort()
}

function shapeFailure(services, provider) {
  const expected = servicesFor(provider)
  const actual = [...services.keys()].sort()
  return JSON.stringify(actual) === JSON.stringify(expected)
    ? null
    : `service set [${actual.join(',')}] != [${expected.join(',')}]`
}

// ── 1: this directory is the pack it claims to be ──
const pack = await loadPack(HERE)
const IS_OAUTH = pack.provider.oauth !== undefined && pack.provider.oauth !== null
const IS_ADOPTED = typeof pack.provider.providerId === 'string' && pack.provider.providerId.length > 0

check('the pack directory is this selfcheck\'s slug', basename(HERE) === SLUG, basename(HERE))
check('the backend derives the directory name as its slug', pack.meta.slug === SLUG, pack.meta.slug)
check('the backend speaks for the expected provider id', pack.meta.providerId === EXPECTED_ID, pack.meta.providerId)
check('the backend reports the oauth / adopted shape of provider.json',
  pack.meta.oauth === IS_OAUTH && pack.meta.adopted === IS_ADOPTED,
  JSON.stringify({ oauth: pack.meta.oauth, adopted: pack.meta.adopted }))
check('adopted pack declares no apiKeyConfigKey (its card has no key field)',
  !IS_ADOPTED || pack.provider.apiKeyConfigKey === undefined,
  JSON.stringify(pack.provider.apiKeyConfigKey))

// ── 2: the service table matches this pack's shape ──
const serviceNames = [...pack.services.keys()].sort()
check('registers exactly the services this shape needs',
  JSON.stringify(serviceNames) === JSON.stringify(EXPECTED_SERVICES),
  serviceNames.join(','))
check('the service table agrees with provider.json', shapeFailure(pack.services, pack.provider) === null,
  shapeFailure(pack.services, pack.provider) || 'match')

// ── 3: status ──
const before = await pack.services.get('status')()
check('status reports hasKey:false when the host says so',
  before.ok === true && before.value.hasKey === false && before.value.configured === false,
  JSON.stringify(before))
check('status reports the derived provider id + auth mode',
  before.ok === true && before.value.providerId === EXPECTED_ID && before.value.oauth === IS_OAUTH,
  JSON.stringify(before.value))

if (!IS_ADOPTED) {
  // ── 4: saveKey / clearKey (ordinary packs) ──
  pack.calls.length = 0
  const saveRes = await pack.services.get('saveKey')({ apiKey: 'sk-test' })
  check('saveKey succeeds', saveRes.ok === true && saveRes.value.saved === true, JSON.stringify(saveRes))
  const keyCall = pack.calls.find((c) => c.name === 'saveProviderKey')
  check('saveKey forwards exactly {providerId, apiKey} to saveProviderKey',
    !!keyCall && JSON.stringify(keyCall.args) === JSON.stringify({ providerId: EXPECTED_ID, apiKey: 'sk-test' }),
    JSON.stringify(keyCall && keyCall.args))
  check('saveKey refreshes the composer afterwards (modelStoreChanged)',
    pack.calls.filter((c) => c.name === 'modelStoreChanged').length === 1,
    pack.calls.map((c) => c.name).join(','))
  check('saveKey calls modelStoreChanged AFTER the store write',
    pack.calls.findIndex((c) => c.name === 'saveProviderKey') <
      pack.calls.findIndex((c) => c.name === 'modelStoreChanged'))

  const afterSave = await pack.services.get('status')()
  check('status reports configured:true after save',
    afterSave.ok === true && afterSave.value.hasKey === true && afterSave.value.configured === true,
    JSON.stringify(afterSave.value))

  const pack2 = await loadPack(HERE)
  pack2.state.hasKey = true
  pack2.calls.length = 0
  const clearRes = await pack2.services.get('clearKey')()
  check('clearKey succeeds', clearRes.ok === true && clearRes.value.cleared === true, JSON.stringify(clearRes))
  const clearCall = pack2.calls.find((c) => c.name === 'saveProviderKey')
  check('clearKey forwards exactly {providerId, clear:true}',
    !!clearCall && JSON.stringify(clearCall.args) === JSON.stringify({ providerId: EXPECTED_ID, clear: true }),
    JSON.stringify(clearCall && clearCall.args))
  check('clearKey refreshes the composer afterwards',
    pack2.calls.filter((c) => c.name === 'modelStoreChanged').length === 1)

  const pack3 = await loadPack(HERE)
  const emptyRes = await pack3.services.get('saveKey')({ apiKey: '   ' })
  check('saveKey("") is refused', emptyRes.ok === false, JSON.stringify(emptyRes))
  check('refused saveKey makes no host call at all', pack3.calls.length === 0, pack3.calls.map((c) => c.name).join(','))

  const pack4 = await loadPack(HERE)
  const realCall = pack4.bridge.host.call
  pack4.bridge.host.call = async (name, args) => {
    if (name === 'saveProviderKey') return { ok: false, message: 'plugin providers may only write their own key' }
    return realCall(name, args)
  }
  const refused = await pack4.services.get('saveKey')({ apiKey: 'sk-test' })
  check('a refused host write surfaces as ok:false (never a fake success)',
    refused.ok === false && /own key/.test(refused.message || ''),
    JSON.stringify(refused))
} else {
  // ── 4': adopt-builtin pack — OAuth only, and NO key services ──
  check('no saveKey service exists (the host owns this provider\'s credential)',
    !pack.services.has('saveKey'))
  check('no clearKey service exists', !pack.services.has('clearKey'))

  pack.calls.length = 0
  const loginRes = await pack.services.get('login')()
  check('login succeeds', loginRes.ok === true && loginRes.value.providerId === EXPECTED_ID,
    JSON.stringify(loginRes))
  const loginCall = pack.calls.find((c) => c.name === 'providerOAuthLogin')
  check('login forwards exactly {providerId} to providerOAuthLogin',
    !!loginCall && JSON.stringify(loginCall.args) === JSON.stringify({ providerId: EXPECTED_ID }),
    JSON.stringify(loginCall && loginCall.args))
  check('login refreshes the composer afterwards (modelStoreChanged)',
    pack.calls.filter((c) => c.name === 'modelStoreChanged').length === 1,
    pack.calls.map((c) => c.name).join(','))

  const pack5 = await loadPack(HERE)
  pack5.calls.length = 0
  const logoutRes = await pack5.services.get('logout')()
  check('logout succeeds', logoutRes.ok === true, JSON.stringify(logoutRes))
  const logoutCall = pack5.calls.find((c) => c.name === 'providerOAuthLogout')
  check('logout forwards exactly {providerId} to providerOAuthLogout',
    !!logoutCall && JSON.stringify(logoutCall.args) === JSON.stringify({ providerId: EXPECTED_ID }),
    JSON.stringify(logoutCall && logoutCall.args))

  const pack6 = await loadPack(HERE)
  pack6.calls.length = 0
  const cancelRes = await pack6.services.get('cancelLogin')()
  check('cancelLogin reports the host\'s cancelled flag',
    cancelRes.ok === true && cancelRes.value.cancelled === true, JSON.stringify(cancelRes))
  check('cancelLogin calls providerOAuthCancel with no providerId',
    pack6.calls.length === 1 && pack6.calls[0].name === 'providerOAuthCancel',
    pack6.calls.map((c) => `${c.name}:${JSON.stringify(c.args)}`).join(','))
}

// ── 5: every provider pack on disk matches its OWN declared shape ──
// (a pack copied from the reference with the oauth/adopted guard dropped is
// caught here, by name, even though this selfcheck lives in one directory)
const providerDirs = readdirSync(PACKS_DIR, { withFileTypes: true })
  .filter((e) => e.isDirectory() && e.name.startsWith('provider-'))
  .map((e) => e.name)
  .sort()

check('at least this pack is scanned', providerDirs.includes(SLUG), providerDirs.join(','))
for (const name of providerDirs) {
  let failure = null
  if (!/^provider-[a-z0-9-]+$/.test(name)) continue
  try {
    const loaded = await loadPack(join(PACKS_DIR, name))
    failure = shapeFailure(loaded.services, loaded.provider)
    if (loaded.slug !== name) failure = `slug ${loaded.slug} != directory ${name}`
  } catch (err) {
    // A sibling lane may be mid-write; name it instead of crashing this gate.
    failure = `unreadable pack: ${err instanceof Error ? err.message : String(err)}`
  }
  check(`${name}: services match its provider.json`, failure === null, failure || 'match')
}

// ── 6: negative controls — the shape gate must go RED on a broken copy ──
const tmp = mkdtempSync(join(tmpdir(), 'fatiao-provider-github-copilot-'))
try {
  const makeMutant = (dirName, provider, backendPatch) => {
    const dir = join(tmp, dirName)
    mkdirSync(dir)
    writeFileSync(join(dir, 'backend.js'), backendPatch(readFileSync(join(HERE, 'backend.js'), 'utf8')))
    writeFileSync(join(dir, 'plugin.json'), readFileSync(join(HERE, 'plugin.json')))
    writeFileSync(join(dir, 'provider.json'), JSON.stringify(provider))
    return dir
  }
  const plainProvider = { baseUrl: 'https://api.example.com/v1', auth: 'config-key', apiKeyConfigKey: 'api-key', models: [{ id: 'm', name: 'M' }] }
  const adoptedProvider = { baseUrl: 'https://api.example.com/v1', oauth: 'github-copilot', providerId: 'github-copilot', models: [{ id: 'm', name: 'M' }] }

  // (a) oauth guard dropped: a plain pack that registers login
  const brokenOauth = makeMutant('provider-mutant-oauth', plainProvider, (src) => {
    const broken = src.replace('if (IS_OAUTH) {', 'if (true) {')
    check('negative control rewrote the oauth gate', broken !== src)
    return broken
  })
  const loadedOauth = await loadPack(brokenOauth)
  const oauthFailure = shapeFailure(loadedOauth.services, loadedOauth.provider)
  check('gate is RED for a pack without oauth that registers login', oauthFailure !== null, oauthFailure || 'no failure reported')

  // (b) adopted guard dropped: an adopt-builtin pack that offers saveKey
  const brokenAdopted = makeMutant('provider-mutant-adopted', adoptedProvider, (src) => {
    const broken = src.replace('if (!IS_ADOPTED) {', 'if (true) {')
    check('negative control rewrote the adopted gate', broken !== src)
    return broken
  })
  const loadedAdopted = await loadPack(brokenAdopted)
  const adoptedFailure = shapeFailure(loadedAdopted.services, loadedAdopted.provider)
  check('gate is RED for an adopt-builtin pack that offers saveKey', adoptedFailure !== null, adoptedFailure || 'no failure reported')
  check('the adopted negative control is red for the right reason',
    adoptedFailure !== null && /saveKey/.test(adoptedFailure), adoptedFailure || 'no failure reported')

  // (c) the real file copied into a FRESH dir stays green (ESM caches by URL,
  // so a fresh dir is what makes the healed copy a real re-import).
  for (const [dirName, provider, expect] of [
    ['provider-healed-plain', plainProvider, ['clearKey', 'saveKey', 'status']],
    ['provider-healed-adopted', adoptedProvider, ['cancelLogin', 'login', 'logout', 'status']],
  ]) {
    const dir = join(tmp, dirName)
    mkdirSync(dir)
    copyFileSync(join(HERE, 'plugin.json'), join(dir, 'plugin.json'))
    copyFileSync(join(HERE, 'backend.js'), join(dir, 'backend.js'))
    writeFileSync(join(dir, 'provider.json'), JSON.stringify(provider))
    const healed = await loadPack(dir)
    check(`gate is GREEN again with the real backend + ${expect.join('/')} provider.json`,
      shapeFailure(healed.services, healed.provider) === null,
      shapeFailure(healed.services, healed.provider) || 'match')
  }
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

console.log(`\n${SLUG} backend selfcheck: ${passed} passed, ${failures.length} failed`)
for (const f of failures) console.log(`  - ${f}`)
process.exit(failures.length ? 1 : 0)
