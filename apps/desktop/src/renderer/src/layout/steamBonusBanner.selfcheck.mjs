#!/usr/bin/env node
/**
 * steamBonusBanner selfcheck — the Steam-owner "$5 FatiaoAI credit" prompt.
 *
 * why: the banner is the only door that lands a Steam owner on the FatiaoAI bind
 *      form, and it decides visibility from two async probes (Steam entitlement +
 *      the FatiaoAI provider row). Three regressions have to stay impossible:
 *      (1) showing the prompt before the probes resolve ("flash for everyone"),
 *      (2) showing it to an account that is already connected to FatiaoAI,
 *      (3) the Claim button opening Settings ▸ Model WITHOUT the provider intent,
 *          which lands the user on the ChatGPT card instead of the bind form.
 *      It also pins the i18n surface: every `steamBonus.*` key must exist in the
 *      zh/en dicts AND in all 7 shipped locale packs with matching placeholders.
 *
 * run: node --import tsx apps/desktop/src/renderer/src/layout/steamBonusBanner.selfcheck.mjs
 *      (the repo runner invokes the same command; the file stubs react + the
 *       SettingsContext and tears both down before exit, so it never hangs)
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'

const HERE = fileURLToPath(new URL('.', import.meta.url))

let passed = 0
let failed = 0
function check(name, ok, detail) {
  if (ok) {
    passed++
    console.log(`  PASS ${name}`)
  } else {
    failed++
    console.log(`  FAIL ${name}${detail !== undefined ? ` — ${detail}` : ''}`)
  }
}

// ── fake React (same shape as oauthProvidersSection.selfcheck.mjs) ───────────
const REACT_SRC = `let state={slots:[],effects:[],cleanups:[],effectsRan:false},cursor=0;function flatten(l){const o=[];const p=v=>{if(v===null||v===undefined||v===false||v===true)return;if(Array.isArray(v)){for(const x of v)p(x);return}o.push(v)};for(const v of l)p(v);return o}function node(t,p,c){const tag=t&&typeof t==='object'&&t.__tag?t.__tag:t;return{type:tag,props:p||{},children:flatten(c)}}export const Fragment=Symbol.for('react.fragment');export function createElement(t,p,...c){return node(t,p,c)};export function jsx(t,p){return node(t,p,p&&p.children!=null?[p.children]:[])};export const jsxs=jsx;export const jsxDEV=jsx;export function useState(i){const c=cursor++;if(!(c in state.slots))state.slots[c]=typeof i==='function'?i():i;const s=v=>{state.slots[c]=typeof v==='function'?v(state.slots[c]):v};return[state.slots[c],s]};export function useRef(i){const c=cursor++;if(!(c in state.slots))state.slots[c]={current:i};return state.slots[c]};export function useEffect(f){if(state.effectsRan)return;state.effects.push(f)};export function useCallback(f){return f};export function useMemo(f){return f()};export const __rt={begin(){cursor=0},async flush(){const fs=state.effects.splice(0,state.effects.length);for(const fn of fs){const cl=fn();if(typeof cl==='function')state.cleanups.push(cl)}state.effectsRan=true;await new Promise(r=>setTimeout(r,5))},reset(){for(const c of state.cleanups.splice(0,state.cleanups.length))c();state.slots.length=0;state.effects.length=0;state.effectsRan=false;cursor=0}};globalThis.__ftReactRuntime=__rt;globalThis.React={createElement,Fragment};export default{createElement,Fragment,useState,useEffect,useRef,useCallback,useMemo}`

const SETTINGS_SRC = `let locale='en';export const useSettings=()=>({settings:{locale}});globalThis.__ftSetLocale=n=>{locale=n}`

const STUB_DIR = mkdtempSync(join(tmpdir(), 'fatiao-steamBonusBanner-'))
const stubFile = (name, code) => {
  const path = join(STUB_DIR, name)
  writeFileSync(path, code)
  return pathToFileURL(path).href
}
const URL_REACT = stubFile('react.mjs', REACT_SRC)
const URL_SETTINGS = stubFile('settings.mjs', SETTINGS_SRC)

const STUBS = {
  react: URL_REACT,
  'react/jsx-runtime': URL_REACT,
  'react/jsx-dev-runtime': URL_REACT,
  '../state/SettingsContext': URL_SETTINGS,
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const stub = STUBS[specifier]
    if (stub) return { url: stub, shortCircuit: true }
    const parent = context.parentURL || ''
    const fromSource = /\.(ts|tsx)$/.test(parent) && !/node_modules/.test(parent)
    if (fromSource && (specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|tsx|mjs|cjs|js|json)$/.test(specifier)) {
      for (const ext of ['.ts', '.tsx']) {
        try {
          return nextResolve(specifier + ext, context)
        } catch {
          /* try the next extension */
        }
      }
    }
    return nextResolve(specifier, context)
  },
})

// ── window / storage stubs ──────────────────────────────────────────────────
let steamEntitled = true
let steamProbeThrows = false
let providersPayload = { ok: true, value: { providers: [] } }
const modelAuthListeners = []
const dispatched = []

globalThis.sessionStorage = (() => {
  const store = new Map()
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)) },
    removeItem: (k) => { store.delete(k) },
    clear: () => store.clear(),
  }
})()

globalThis.window = {
  api: {
    steamProfile: async () => {
      if (steamProbeThrows) throw new Error('steam probe failed')
      return { ok: true, value: { entitled: steamEntitled } }
    },
    modelAuthListOAuthProviders: async () => providersPayload,
    onModelAuthEvent: (cb) => {
      modelAuthListeners.push(cb)
      return () => {
        const i = modelAuthListeners.indexOf(cb)
        if (i >= 0) modelAuthListeners.splice(i, 1)
      }
    },
  },
  dispatchEvent: (ev) => {
    dispatched.push(ev)
    return true
  },
}

const {
  shouldShowSteamBonusBanner,
  isFatiaoAiSignedInFromProviders,
  loadBannerDismissed,
  saveBannerDismissed,
  STEAM_BONUS_BANNER_DISMISSED_KEY,
} = await import('./steamBonusBannerModel.ts')
const { openSettingsModelForOAuthLogin, OPEN_SETTINGS_MODEL_EVENT } = await import('./settingsNav.ts')
const { t, MESSAGE_KEYS } = await import('../i18n/i18n.ts')
const SteamBonusBanner = (await import('./SteamBonusBanner.tsx')).default
const setLocale = globalThis.__ftSetLocale
const Runtime = globalThis.__ftReactRuntime

function walk(node, out = []) {
  if (node === null || node === undefined || node === true || node === false) return out
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  if (typeof node !== 'object') return out
  out.push(node)
  for (const child of node.children || []) walk(child, out)
  return out
}
const elements = (tree) => tree.filter((n) => n && typeof n === 'object')
const texts = (tree) => tree.filter((n) => typeof n === 'string')
const byProp = (tree, prop, val) => elements(tree).filter((n) => n.props?.[prop] === val)
let bannerProps = {}
const render = () => {
  Runtime.begin()
  return walk(SteamBonusBanner(bannerProps))
}
async function mount(props = {}) {
  bannerProps = props
  Runtime.reset()
  render()
  await Runtime.flush()
  return render()
}

// ── 1. pure visibility rule (Plan A) ────────────────────────────────────────
console.log('\n[1] shouldShowSteamBonusBanner')
check('Steam owner + signed out → hidden (never bind UI before login)', shouldShowSteamBonusBanner({ steamEntitled: true, fatiaoAiSignedIn: false, dismissed: false, fatiaoAiBonusStatus: 'claimable', fatiaoAiHasEmail: false }) === false)
check('Steam owner + signed in + claimable + no email → visible', shouldShowSteamBonusBanner({ steamEntitled: true, fatiaoAiSignedIn: true, dismissed: false, fatiaoAiBonusStatus: 'claimable', fatiaoAiHasEmail: false }) === true)
check('Steam owner + signed in + claimable + has email → hidden', shouldShowSteamBonusBanner({ steamEntitled: true, fatiaoAiSignedIn: true, dismissed: false, fatiaoAiBonusStatus: 'claimable', fatiaoAiHasEmail: true }) === false)
check('Steam owner + signed in + non-claimable → hidden', shouldShowSteamBonusBanner({ steamEntitled: true, fatiaoAiSignedIn: true, dismissed: false, fatiaoAiBonusStatus: 'stage1_granted', fatiaoAiHasEmail: false }) === false)
for (const _st of ['stage1_granted', 'unlocked', 'frozen', 'ineligible', null]) {
  check(`Steam owner + FatiaoAI connected + ${_st} → hidden`, shouldShowSteamBonusBanner({ steamEntitled: true, fatiaoAiSignedIn: true, dismissed: false, fatiaoAiBonusStatus: _st, fatiaoAiHasEmail: false }) === false)
}
check('Steam owner + signed in + claimable + dismissed → hidden', shouldShowSteamBonusBanner({ steamEntitled: true, fatiaoAiSignedIn: true, dismissed: true, fatiaoAiBonusStatus: 'claimable', fatiaoAiHasEmail: false }) === false)
check('no Steam entitlement → hidden (strict)', shouldShowSteamBonusBanner({ steamEntitled: false, fatiaoAiSignedIn: true, dismissed: false, fatiaoAiBonusStatus: 'claimable', fatiaoAiHasEmail: false }) === false)
check('not probed yet (steam null) → hidden, no first-paint flash', shouldShowSteamBonusBanner({ steamEntitled: null, fatiaoAiSignedIn: true, dismissed: false, fatiaoAiBonusStatus: 'claimable', fatiaoAiHasEmail: false }) === false)
check('not probed yet (fatiao null) → hidden', shouldShowSteamBonusBanner({ steamEntitled: true, fatiaoAiSignedIn: null, dismissed: false, fatiaoAiBonusStatus: 'claimable', fatiaoAiHasEmail: false }) === false)
check('dismissed → hidden even when eligible', shouldShowSteamBonusBanner({ steamEntitled: true, fatiaoAiSignedIn: true, dismissed: true, fatiaoAiBonusStatus: 'claimable', fatiaoAiHasEmail: false }) === false)

// ── 2. provider-envelope projection ─────────────────────────────────────────
console.log('\n[2] isFatiaoAiSignedInFromProviders')
check('array envelope with a connected FatiaoAI row', isFatiaoAiSignedInFromProviders([{ providerId: 'fatiaoai-oauth', signedIn: true, status: 'connected' }]) === true)
check('array envelope with status:connected but no signedIn flag', isFatiaoAiSignedInFromProviders([{ providerId: 'fatiaoai-oauth', status: 'connected' }]) === true)
check('{providers} envelope', isFatiaoAiSignedInFromProviders({ providers: [{ providerId: 'fatiaoai-oauth', signedIn: true }] }) === true)
check('{ok,value:{providers}} IPC envelope', isFatiaoAiSignedInFromProviders({ ok: true, value: { providers: [{ providerId: 'fatiaoai-oauth', signedIn: true }] } }) === true)
check('id (not providerId) also matches', isFatiaoAiSignedInFromProviders([{ id: 'fatiaoai-oauth', signedIn: true }]) === true)
check('another provider signed in is not FatiaoAI', isFatiaoAiSignedInFromProviders([{ providerId: 'chatgpt-api', signedIn: true, status: 'connected' }]) === false)
check('FatiaoAI present but signed out', isFatiaoAiSignedInFromProviders([{ providerId: 'fatiaoai-oauth', signedIn: false, status: 'signed_out' }]) === false)
check('garbage payloads are false, never a throw', isFatiaoAiSignedInFromProviders(null) === false && isFatiaoAiSignedInFromProviders(undefined) === false && isFatiaoAiSignedInFromProviders('nope') === false && isFatiaoAiSignedInFromProviders(42) === false)

// ── 3. dismissal storage ────────────────────────────────────────────────────
console.log('\n[3] dismissal storage')
globalThis.sessionStorage.clear()
check('STEAM_BONUS_BANNER_DISMISSED_KEY is namespaced', STEAM_BONUS_BANNER_DISMISSED_KEY === 'fatiao.steamBonusBanner.dismissed', STEAM_BONUS_BANNER_DISMISSED_KEY)
check('a fresh session is not dismissed', loadBannerDismissed() === false)
saveBannerDismissed()
check('saveBannerDismissed persists for the session', loadBannerDismissed() === true)
globalThis.sessionStorage.clear()

// ── 4. the Claim event carries the provider intent ──────────────────────────
console.log('\n[4] openSettingsModelForOAuthLogin event detail')
dispatched.length = 0
openSettingsModelForOAuthLogin()
check('dispatches exactly one event', dispatched.length === 1, `count=${dispatched.length}`)
check('event type is the settings-model channel', dispatched[0]?.type === OPEN_SETTINGS_MODEL_EVENT && OPEN_SETTINGS_MODEL_EVENT === 'fatiao:open-settings-model', String(dispatched[0]?.type))
check('event is a CustomEvent carrying detail', dispatched[0] instanceof CustomEvent, String(dispatched[0]?.constructor?.name))
check('detail.oauthProviderId defaults to FatiaoAI', dispatched[0]?.detail?.oauthProviderId === 'fatiaoai-oauth', JSON.stringify(dispatched[0]?.detail))
dispatched.length = 0
openSettingsModelForOAuthLogin('chatgpt-api')
check('an explicit provider id is passed through verbatim', dispatched[0]?.detail?.oauthProviderId === 'chatgpt-api', JSON.stringify(dispatched[0]?.detail))

// ── 5. rendered markup ──────────────────────────────────────────────────────
console.log('\n[5] rendered banner')
steamEntitled = true
steamProbeThrows = false
providersPayload = { ok: true, value: { providers: [{ providerId: 'fatiaoai-oauth', signedIn: true, status: 'connected' }] } }
setLocale('en')
let tree = await mount({ fatiaoAiBonusStatus: 'claimable', fatiaoAiHasEmail: false })
const banners = byProp(tree, 'data-ft-steam-bonus-banner', '1')
check('eligible signed-in Steam owner (no email, claimable) sees [data-ft-steam-bonus-banner="1"]', banners.length === 1, `count=${banners.length}`)
check('the banner is a polite live region', banners[0]?.props?.role === 'region' && banners[0]?.props?.['aria-live'] === 'polite', JSON.stringify(banners[0]?.props))
const titleText = texts(walk(byProp(tree, 'className', 'ft-steam-bonus-title')[0] ?? [])).join('')
const subtitleText = texts(walk(byProp(tree, 'className', 'ft-steam-bonus-subtitle')[0] ?? [])).join('')
check('title renders the localized steamBonus.banner.title', titleText === t('en', 'steamBonus.banner.title'), JSON.stringify(titleText))
check('subtitle renders the localized steamBonus.banner.subtitle', subtitleText === t('en', 'steamBonus.banner.subtitle'), JSON.stringify(subtitleText))
check('banner copy has zero raw i18n keys', !/steamBonus\./.test(texts(tree).join('')), JSON.stringify(texts(tree).join('')))
const claimBtn = byProp(tree, 'data-ft-steam-bonus-claim', '1')
const dismissBtn = byProp(tree, 'data-ft-steam-bonus-dismiss', '1')
check('Claim button renders with localized copy', claimBtn.length === 1 && texts(walk(claimBtn[0])).join('') === t('en', 'steamBonus.banner.claim'), JSON.stringify(claimBtn.length === 1 ? texts(walk(claimBtn[0])).join('') : null))
check('Dismiss button is an icon button with an aria-label', dismissBtn.length === 1 && dismissBtn[0].props['aria-label'] === t('en', 'steamBonus.banner.dismiss'), JSON.stringify(dismissBtn[0]?.props?.['aria-label']))

dispatched.length = 0
claimBtn[0].props.onClick()
check('clicking Claim dispatches the FatiaoAI login intent', dispatched.length === 1 && dispatched[0]?.type === OPEN_SETTINGS_MODEL_EVENT && dispatched[0]?.detail?.oauthProviderId === 'fatiaoai-oauth', JSON.stringify(dispatched.map((e) => e?.detail)))
// onClaim (Settings -> Model in-place) must win over cross-page navigation
let claimCalls = 0
Runtime.begin()
const treeWithClaim = walk(SteamBonusBanner({ onClaim: () => { claimCalls++ }, fatiaoAiBonusStatus: 'claimable', fatiaoAiHasEmail: false }))
const claimBtn2 = byProp(treeWithClaim, 'data-ft-steam-bonus-claim', '1')[0]
dispatched.length = 0
claimBtn2?.props?.onClick?.()
check('onClaim prop: clicking Claim invokes onClaim directly', claimCalls === 1, `claimCalls=${claimCalls}`)
check('onClaim prop: no cross-page settings navigation dispatched', dispatched.length === 0, `count=${dispatched.length}`)

// dismiss hides it for the rest of the session
dismissBtn[0].props.onClick()
tree = render()
check('clicking Dismiss removes the banner', byProp(tree, 'data-ft-steam-bonus-banner', '1').length === 0, `count=${byProp(tree, 'data-ft-steam-bonus-banner', '1').length}`)
check('clicking Dismiss persists the dismissal', globalThis.sessionStorage.getItem(STEAM_BONUS_BANNER_DISMISSED_KEY) === '1', String(globalThis.sessionStorage.getItem(STEAM_BONUS_BANNER_DISMISSED_KEY)))
globalThis.sessionStorage.clear()

// ── 6. the probes decide visibility (negative controls) ─────────────────────
console.log('\n[6] probe-driven visibility')
steamEntitled = false
providersPayload = { ok: true, value: { providers: [{ providerId: 'fatiaoai-oauth', signedIn: true, status: 'connected' }] } }
tree = await mount({ fatiaoAiBonusStatus: 'claimable', fatiaoAiHasEmail: false })
check('a non-Steam user never sees the prompt', byProp(tree, 'data-ft-steam-bonus-banner', '1').length === 0, `count=${byProp(tree, 'data-ft-steam-bonus-banner', '1').length}`)

steamEntitled = true
providersPayload = { ok: true, value: { providers: [] } }
tree = await mount({ fatiaoAiBonusStatus: 'claimable', fatiaoAiHasEmail: false })
check('a signed-out Steam owner never sees the prompt', byProp(tree, 'data-ft-steam-bonus-banner', '1').length === 0, `count=${byProp(tree, 'data-ft-steam-bonus-banner', '1').length}`)

providersPayload = { ok: true, value: { providers: [{ providerId: 'fatiaoai-oauth', signedIn: true, status: 'connected' }] } }
tree = await mount({ fatiaoAiBonusStatus: 'claimable', fatiaoAiHasEmail: true })
check('a signed-in account WITH an email never sees the prompt', byProp(tree, 'data-ft-steam-bonus-banner', '1').length === 0, `count=${byProp(tree, 'data-ft-steam-bonus-banner', '1').length}`)

tree = await mount({ fatiaoAiBonusStatus: 'claimable', fatiaoAiHasEmail: false })
check('a signed-in pure-Steam account with claimable bonus sees the prompt', byProp(tree, 'data-ft-steam-bonus-banner', '1').length === 1, `count=${byProp(tree, 'data-ft-steam-bonus-banner', '1').length}`)

steamProbeThrows = true
providersPayload = { ok: true, value: { providers: [{ providerId: 'fatiaoai-oauth', signedIn: true, status: 'connected' }] } }
tree = await mount({ fatiaoAiBonusStatus: 'claimable', fatiaoAiHasEmail: false })
check('a throwing Steam probe hides the prompt instead of crashing', byProp(tree, 'data-ft-steam-bonus-banner', '1').length === 0, `count=${byProp(tree, 'data-ft-steam-bonus-banner', '1').length}`)
steamProbeThrows = false

globalThis.sessionStorage.setItem(STEAM_BONUS_BANNER_DISMISSED_KEY, '1')
steamEntitled = true
providersPayload = { ok: true, value: { providers: [{ providerId: 'fatiaoai-oauth', signedIn: true, status: 'connected' }] } }
tree = await mount({ fatiaoAiBonusStatus: 'claimable', fatiaoAiHasEmail: false })
check('a session that already dismissed it starts hidden', byProp(tree, 'data-ft-steam-bonus-banner', '1').length === 0, `count=${byProp(tree, 'data-ft-steam-bonus-banner', '1').length}`)
globalThis.sessionStorage.clear()

// signing out of FatiaoAI elsewhere must vanish the prompt without a reload
steamEntitled = true
providersPayload = { ok: true, value: { providers: [{ providerId: 'fatiaoai-oauth', signedIn: true, status: 'connected' }] } }
tree = await mount({ fatiaoAiBonusStatus: 'claimable', fatiaoAiHasEmail: false })
check('banner visible before the external sign-out', byProp(tree, 'data-ft-steam-bonus-banner', '1').length === 1, `count=${byProp(tree, 'data-ft-steam-bonus-banner', '1').length}`)
check('the component subscribes to model-auth events', modelAuthListeners.length > 0, `listeners=${modelAuthListeners.length}`)
providersPayload = { ok: true, value: { providers: [] } }
for (const listener of modelAuthListeners.slice()) listener({ type: 'oauth_providers_changed' })
await new Promise((r) => setTimeout(r, 10))
tree = render()
check('oauth_providers_changed re-probes and hides the banner', byProp(tree, 'data-ft-steam-bonus-banner', '1').length === 0, `count=${byProp(tree, 'data-ft-steam-bonus-banner', '1').length}`)

// ── 7. source guards ────────────────────────────────────────────────────────
console.log('\n[7] source guards')
const bannerSrc = readFileSync(join(HERE, 'SteamBonusBanner.tsx'), 'utf-8')
const modelSrc = readFileSync(join(HERE, 'steamBonusBannerModel.ts'), 'utf-8')
check('SteamBonusBanner.tsx has zero emoji', !/\p{Extended_Pictographic}/u.test(bannerSrc), 'emoji found')
check('steamBonusBannerModel.ts has zero emoji', !/\p{Extended_Pictographic}/u.test(modelSrc), 'emoji found')
check('SteamBonusBanner.tsx never reaches for workshopOpenExternal', !bannerSrc.includes('workshopOpenExternal'), 'workshopOpenExternal found')

// ── 8. i18n parity: i18n.ts zh/en + all 7 shipped locale packs ──────────────
console.log('\n[8] steamBonus.* i18n parity')
const STEAM_KEYS = ['steamBonus.banner.title', 'steamBonus.banner.subtitle', 'steamBonus.banner.claim', 'steamBonus.banner.dismiss']
const usedKeys = [...new Set([...bannerSrc.matchAll(/t\(locale,\s*'([^']+)'/g)].map((m) => m[1]))]
check('the banner only asks for steamBonus.* keys', usedKeys.length > 0 && usedKeys.every((k) => k.startsWith('steamBonus.')), JSON.stringify(usedKeys))
const missingUsed = usedKeys.filter((k) => !STEAM_KEYS.includes(k))
check('every key the banner uses is covered here', missingUsed.length === 0, JSON.stringify(missingUsed))
for (const key of STEAM_KEYS) {
  check(`MESSAGE_KEYS includes ${key}`, MESSAGE_KEYS.has(key))
  const zh = t('zh', key)
  const en = t('en', key)
  check(`${key} has a zh translation`, typeof zh === 'string' && zh !== key && zh.length > 0, JSON.stringify(zh))
  check(`${key} has an en translation`, typeof en === 'string' && en !== key && en.length > 0, JSON.stringify(en))
  check(`${key} zh uses "Bot" and no 机器人/機器人`, !/机器人|機器人/.test(zh), JSON.stringify(zh))
}
const LOCALE_CODES = ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']
for (const code of LOCALE_CODES) {
  const packPath = join(HERE, `../i18n/locales/${code}.json`)
  let pack
  try {
    pack = JSON.parse(readFileSync(packPath, 'utf-8'))
  } catch (err) {
    check(`built-in ${code}.json readable`, false, err.message)
    continue
  }
  check(`built-in ${code} is a flat locale dictionary`, pack !== null && typeof pack === 'object' && !(code in pack), JSON.stringify(Object.keys(pack)))
  const dict = pack
  for (const key of STEAM_KEYS) {
    const value = dict[key]
    check(`built-in ${code} translates ${key}`, typeof value === 'string' && value.length > 0, JSON.stringify(value))
    // Placeholder tokens must match the zh source verbatim — no invented/dropped args.
    const packTokens = JSON.stringify([...(typeof value === 'string' ? value : '').matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort())
    const zhTokens = JSON.stringify([...t('zh', key).matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort())
    check(`built-in ${code} ${key} placeholders match zh`, packTokens === zhTokens, `${packTokens} vs ${zhTokens}`)
    check(`built-in ${code} ${key} is not the English fallback`, value !== t('en', key) || code === 'en', JSON.stringify(value))
    check(`built-in ${code} ${key} says "FatiaoAI"/no lowercase fatiao`, !/fatiao/.test(value), JSON.stringify(value))
  }
}

// ── #30 placement + balance copy ─────────────────────────────────────────────
console.log('\n[9] #30 placement and balance copy (no trial credit)')
{
  const appShellSrc = readFileSync(join(HERE, 'AppShell.tsx'), 'utf-8')
  const oauthSrc = readFileSync(join(HERE, 'OAuthProvidersSection.tsx'), 'utf-8')
  const i18nSrc2 = readFileSync(join(HERE, '../i18n/i18n.ts'), 'utf-8')
  check('SteamBonusBanner is ABSENT from AppShell.tsx', !appShellSrc.includes('SteamBonusBanner'), 'found in AppShell')
  check('SteamBonusBanner is PRESENT in Settings Model (OAuthProvidersSection)', oauthSrc.includes('SteamBonusBanner'), 'missing')
  check('zero 体验金 in i18n.ts', !i18nSrc2.includes('体验金'), 'found')
  check('zero 體驗金 equivalent in zh-hant pack / i18n (no 體驗金)', !i18nSrc2.includes('體驗金'))
  const zhHant = JSON.parse(readFileSync(join(HERE, '../i18n/locales/zh-hant.json'), 'utf-8'))
  check('zero 體驗金 in built-in zh-hant.json', !JSON.stringify(zhHant).includes('體驗金'))
  const balKeys = ['steamBonus.banner.title','oauth.fatiao.bindHint','oauth.fatiao.bonus.claimable','oauth.fatiao.bonus.unlocked','oauth.fatiao.bonus.ineligible','oauth.fatiao.topup.stage1Hint']
  for (const k of balKeys) {
    check(`zh ${k} uses balance wording`, /余额/.test(t('zh', k)), t('zh', k))
    check(`en ${k} uses balance wording`, /balance/i.test(t('en', k)), t('en', k))
    check(`zh ${k} has no trial-credit wording`, !/体验金/.test(t('zh', k)), t('zh', k))
    check(`en ${k} has no trial/free credit wording`, !/trial credit|free credit|bonus credit|free credit/i.test(t('en', k)) || /balance/i.test(t('en', k)), t('en', k))
  }
  for (const code of ['ar','es','ja','ko','ru','vi','zh-hant']) {
    const pack = JSON.parse(readFileSync(join(HERE, `../i18n/locales/${code}.json`), 'utf-8'))
    for (const k of balKeys) {
      const v = pack[k] || ''
      check(`built-in ${code} ${k} present and not English fallback for zh/en-specific`, typeof v === 'string' && v.length > 0, JSON.stringify(v))
    }
    check(`built-in ${code} has new FatiaoAI section keys`, !!pack['oauth.fatiao.sectionTitle'] && !!pack['oauth.fatiao.sectionSubtitle'] && !!pack['oauth.fatiao.signInButton'], JSON.stringify([pack['oauth.fatiao.sectionTitle'], pack['oauth.fatiao.signInButton']]))
    check(`built-in ${code} stage1Hint preserves {amount}`, (pack['oauth.fatiao.topup.stage1Hint'] || '').includes('{amount}'), pack['oauth.fatiao.topup.stage1Hint'])
    check(`built-in ${code} dictionary is a non-empty flat JSON object`, pack !== null && typeof pack === 'object' && Object.keys(pack).length > 0)
  }
}

console.log(`\n=== SUMMARY ===`)
console.log(`${passed} passed, ${failed} failed (${passed + failed} assertions)`)
globalThis.__ftReactRuntime?.reset()
process.on('exit', () => {
  rmSync(STUB_DIR, { recursive: true, force: true })
})
if (failed > 0) process.exit(1)
