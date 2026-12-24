#!/usr/bin/env node
/**
 * fatiaoTopupModal selfcheck — the FatiaoAI Steam top-up modal.
 *
 * why: the modal is the only place a user can spend real money in-app, so three
 *      regressions must stay impossible:
 *      (1) a static `Modal.confirm` / `document` keydown listener (the controlled
 *          antd modal inherits the ConfigProvider theme and owns Escape);
 *      (2) a pack grid that hides the Steam Wallet charge/fee on a grossed-up
 *          pack, repeats the price or fee note on a 1:1 face-value pack, or keeps
 *          pack buttons live while the server says top-up is disabled;
 *      (3) a phase that never settles: `succeeded` must credit + refresh the row,
 *          `cancelled` must stay neutral and allow another pack.
 *      It also pins the i18n surface: every `oauth.fatiao.topup.*` key used by the
 *      modal or the OAuth row must exist in the zh/en dicts AND in all 7 shipped
 *      locale packs with matching placeholders and non-English copy.
 *
 * run: node --import tsx apps/desktop/src/renderer/src/layout/fatiaoTopupModal.selfcheck.mjs
 *      (react + antd are stubbed; the runtime is reset and the stub dir removed on
 *       exit, so the script exits immediately with 0 open handles)
 *      Plain `node <file>` re-executes itself with `--import tsx`: Node's built-in
 *      type stripping loads `.ts` but not the JSX in `FatiaoTopupModal.tsx`.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'

const HERE = fileURLToPath(new URL('.', import.meta.url))

// `node` alone cannot parse `.tsx`; re-exec with the documented tsx loader so the
// plain-node acceptance command and the selfcheck runner agree on one result.
const TSX_LOADED =
  process.execArgv.some((arg) => arg.includes('tsx')) || String(process.env.NODE_OPTIONS ?? '').includes('tsx')
if (!TSX_LOADED) {
  console.log('re-executing with --import tsx (Node cannot load .tsx directly)')
  const child = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    stdio: 'inherit',
  })
  process.exit(child.status ?? 1)
}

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

const REACT_SRC = `let state={slots:[],effects:[],cleanups:[],effectsRan:false},cursor=0;function flatten(l){const o=[];const p=v=>{if(v===null||v===undefined||v===false||v===true)return;if(Array.isArray(v)){for(const x of v)p(x);return}o.push(v)};for(const v of l)p(v);return o}function node(t,p,c){const tag=t&&typeof t==='object'&&t.__tag?t.__tag:t;return{type:tag,props:p||{},children:flatten(c)}}export const Fragment=Symbol.for('react.fragment');export function createElement(t,p,...c){return node(t,p,c)};export function jsx(t,p){return node(t,p,p&&p.children!=null?[p.children]:[])};export const jsxs=jsx;export const jsxDEV=jsx;export function useState(i){const c=cursor++;if(!(c in state.slots))state.slots[c]=typeof i==='function'?i():i;const s=v=>{state.slots[c]=typeof v==='function'?v(state.slots[c]):v};return[state.slots[c],s]};export function useRef(i){const c=cursor++;if(!(c in state.slots))state.slots[c]={current:i};return state.slots[c]};export function useEffect(f){if(state.effectsRan)return;state.effects.push(f)};export function useCallback(f){return f};export function useMemo(f){return f()};export const __rt={begin(){cursor=0},async flush(){const fs=state.effects.splice(0,state.effects.length);for(const fn of fs){const cl=fn();if(typeof cl==='function')state.cleanups.push(cl)}state.effectsRan=true;await new Promise(r=>setTimeout(r,5))},reset(){for(const c of state.cleanups.splice(0,state.cleanups.length))c();state.slots.length=0;state.effects.length=0;state.effectsRan=false;cursor=0}};globalThis.__ftReactRuntime=__rt;globalThis.React={createElement,Fragment};export default{createElement,Fragment,useState,useEffect,useRef,useCallback,useMemo}`

// antd is stubbed down to the one component this modal imports. A static
// Modal.confirm/info/... call would therefore be undefined at runtime; the source
// guard below also rejects it outright.
const ANTD_SRC = `const tag=n=>({__tag:n});export const Modal=tag('modal');export default{Modal}`

const STUB_DIR = mkdtempSync(join(tmpdir(), 'fatiao-fatiaoTopupModal-'))
const stubFile = (name, code) => {
  const path = join(STUB_DIR, name)
  writeFileSync(path, code)
  return pathToFileURL(path).href
}
const URL_REACT = stubFile('react.mjs', REACT_SRC)
const URL_ANTD = stubFile('antd.mjs', ANTD_SRC)
const STUBS = {
  react: URL_REACT,
  'react/jsx-runtime': URL_REACT,
  'react/jsx-dev-runtime': URL_REACT,
  antd: URL_ANTD,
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

// ── window.api stub ─────────────────────────────────────────────────────────
const calls = []
let packsPayload = null
let startHandler = async () => ({ ok: true, value: { status: 'awaiting_overlay', orderId: 'ord-1' } })
let finalizeHandler = async () => ({ ok: true, value: { status: 'succeeded', creditedUsd: '$5.00', orderId: 'ord-1' } })
let redeemHandler = async () => ({
  ok: true,
  value: {
    redemption: {
      id: 'red-1',
      codePrefix: 'FTGC-AAAA',
      amountUnits: '500000000',
      amountUsd: '5.00000000',
      redeemedAt: '2026-02-02T00:00:00.000Z',
    },
    balance: { availableUnits: '1500000000', availableUsd: '15.00000000' },
  },
})
let statusListeners = []

globalThis.window = {
  api: {
    steamMicrotxnPacks: async () => {
      calls.push({ method: 'steamMicrotxnPacks' })
      return packsPayload
    },
    steamMicrotxnStart: async (params) => {
      calls.push({ method: 'steamMicrotxnStart', params })
      return startHandler(params)
    },
    steamMicrotxnFinalize: async (orderId) => {
      calls.push({ method: 'steamMicrotxnFinalize', orderId })
      return finalizeHandler(orderId)
    },
    steamMicrotxnCancel: async (orderId) => {
      calls.push({ method: 'steamMicrotxnCancel', orderId })
      return { ok: true }
    },
    modelAuthFatiaoAiRedeemGiftCard: async (params) => {
      calls.push({ method: 'modelAuthFatiaoAiRedeemGiftCard', params })
      return redeemHandler(params)
    },
    modelAuthOAuthOpenExternal: (url) => {
      calls.push({ method: 'modelAuthOAuthOpenExternal', url })
      return Promise.resolve({ ok: true })
    },
    onSteamMicrotxnStatus: (cb) => {
      statusListeners.push(cb)
      return () => {
        const i = statusListeners.indexOf(cb)
        if (i >= 0) statusListeners.splice(i, 1)
      }
    },
  },
}

function pack(packId, creditCents, chargeCents) {
  return {
    packId,
    itemId: creditCents,
    creditCents,
    chargeCents,
    description: '',
  }
}
function defaultCatalog(overrides = {}) {
  return {
    ok: true,
    value: {
      enabled: true,
      sandbox: false,
      platformFeeBps: 5000,
      dailyCapUsd: '$100.00',
      monthlyCapUsd: '$300.00',
      packs: [
        pack('pack_5', 500, 750),
        pack('pack_10', 1000, 1500),
        pack('pack_20', 2000, 3000),
        pack('pack_50', 5000, 7500),
      ],
      ...overrides,
    },
  }
}

const {
  formatFeePercent,
  hasPackFeeMarkup,
  hasPackPromoBonus,
  normalizePacksCatalog,
  parseSteamTopupErrorCode,
  steamLanguageFromLocale,
  STEAM_TOPUP_ERROR_CODES,
} = await import('./fatiaoTopupModalModel.ts')
const { buildFatiaoWebUrl } = await import('./quotaRingModel.ts')
const { t, MESSAGE_KEYS } = await import('../i18n/i18n.ts')
const { FatiaoTopupModal } = await import('./FatiaoTopupModal.tsx')
const { FatiaoGiftCardModal, parseGiftCardErrorCode } = await import('./FatiaoGiftCardModal.tsx')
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
const byType = (tree, type) => elements(tree).filter((n) => n.type === type)

const baseBalance = {
  availableUsd: 1,
  availableDisplay: '$1.00',
  heldUsd: 0,
  bonusStatus: 'claimable',
  grantedUsd: 2,
  pendingUsd: 3,
  frozenUsd: 0,
  totalUsd: 5,
  unlockReason: null,
  ownershipDaysElapsed: 3,
  ownershipDaysRequired: 14,
  ownershipDaysRemaining: 11,
  hasPaidTopup: false,
  steamLinked: true,
  steamPermanent: false,
}

let completed = 0
let closed = 0
function props(overrides = {}) {
  return {
    open: true,
    locale: 'en',
    balanceView: baseBalance,
    onClose: () => { closed++ },
    onCompleted: () => { completed++ },
    ...overrides,
  }
}
function render(p = props()) {
  Runtime.begin()
  return walk(FatiaoTopupModal(p))
}
async function mount(p = props()) {
  Runtime.reset()
  render(p)
  await Runtime.flush()
  await new Promise((r) => setTimeout(r, 10))
  return render(p)
}

// ── 1. pure helpers ─────────────────────────────────────────────────────────
console.log('\n[1] pure helpers')
check('formatFeePercent(3000) = 30%', formatFeePercent(3000) === '30%', formatFeePercent(3000))
check('formatFeePercent(2550) = 25.5%', formatFeePercent(2550) === '25.5%', formatFeePercent(2550))
check('formatFeePercent(0) = 0%', formatFeePercent(0) === '0%', formatFeePercent(0))
check('formatFeePercent(NaN) degrades to 0%', formatFeePercent(NaN) === '0%', formatFeePercent(NaN))
check('hasPackFeeMarkup is false for a 1:1 face-value pack', hasPackFeeMarkup({ creditCents: 500, chargeCents: 500 }) === false, String(hasPackFeeMarkup({ creditCents: 500, chargeCents: 500 })))
check('hasPackFeeMarkup is true for a grossed-up pack', hasPackFeeMarkup({ creditCents: 500, chargeCents: 715 }) === true, String(hasPackFeeMarkup({ creditCents: 500, chargeCents: 715 })))
check('hasPackFeeMarkup never reports a discount as a markup', hasPackFeeMarkup({ creditCents: 500, chargeCents: 499 }) === false)
check('hasPackFeeMarkup tolerates a missing pack', hasPackFeeMarkup(null) === false && hasPackFeeMarkup(undefined) === false)
check('hasPackPromoBonus is true for an active pack with a positive bonus', hasPackPromoBonus({ promoActive: true, bonusCents: 250 }) === true)
check('hasPackPromoBonus is false when inactive, zero bonus, or missing', hasPackPromoBonus({ promoActive: false, bonusCents: 250 }) === false && hasPackPromoBonus({ promoActive: true, bonusCents: 0 }) === false && hasPackPromoBonus(null) === false && hasPackPromoBonus(undefined) === false && hasPackPromoBonus({}) === false)

const bareCatalog = normalizePacksCatalog({
  enabled: true,
  sandbox: true,
  platformFeeBps: 3000,
  dailyCapUsd: '$10.00',
  monthlyCapUsd: '$20.00',
  packs: [pack('pack_5', 500, 715), pack('pack_10', 1000, 1430)],
})
check('normalizePacksCatalog accepts a bare catalog', bareCatalog !== null && bareCatalog.sandbox === true && bareCatalog.packs.length === 2, JSON.stringify(bareCatalog))
check('normalizePacksCatalog derives $ USD strings from cents', bareCatalog?.packs[0].creditUsd === '$5.00' && bareCatalog?.packs[0].chargeUsd === '$7.15', JSON.stringify(bareCatalog?.packs[0]))
check('normalizePacksCatalog defaults promo fields when omitted', bareCatalog?.packs[0].bonusCents === 0 && bareCatalog?.packs[0].bonusUsd === '$0.00' && bareCatalog?.packs[0].totalCreditCents === 500 && bareCatalog?.packs[0].totalCreditUsd === '$5.00' && bareCatalog?.packs[0].promoActive === false && bareCatalog?.packs[0].promoEndsAt === null, JSON.stringify(bareCatalog?.packs[0]))
const promoCatalog = normalizePacksCatalog({
  packs: [{
    packId: 'pack_5',
    creditCents: 500,
    chargeCents: 750,
    bonusCents: 250,
    totalCreditCents: 750,
    promoActive: true,
    promoEndsAt: '2026-03-01T00:00:00.000Z',
  }],
})
check('normalizePacksCatalog preserves promo fields', promoCatalog?.packs[0].bonusCents === 250 && promoCatalog?.packs[0].bonusUsd === '$2.50' && promoCatalog?.packs[0].totalCreditCents === 750 && promoCatalog?.packs[0].totalCreditUsd === '$7.50' && promoCatalog?.packs[0].promoActive === true && promoCatalog?.packs[0].promoEndsAt === '2026-03-01T00:00:00.000Z', JSON.stringify(promoCatalog?.packs[0]))
const promoDerived = normalizePacksCatalog({
  packs: [{ packId: 'pack_5', creditCents: 500, chargeCents: 750, bonusCents: 250, promoActive: true }],
})
check('normalizePacksCatalog derives totalCreditCents from credit + bonus', promoDerived?.packs[0].totalCreditCents === 750 && promoDerived?.packs[0].totalCreditUsd === '$7.50' && promoDerived?.packs[0].promoEndsAt === null, JSON.stringify(promoDerived?.packs[0]))
const wrapped = normalizePacksCatalog(defaultCatalog())
check('normalizePacksCatalog unwraps { ok, value }', wrapped !== null && wrapped.enabled === true && wrapped.packs.length === 4, JSON.stringify(wrapped?.packs?.length))
check('normalizePacksCatalog keeps the pack order', wrapped?.packs.map((p) => p.packId).join(',') === 'pack_5,pack_10,pack_20,pack_50', wrapped?.packs.map((p) => p.packId).join(','))
check('normalizePacksCatalog drops malformed rows', normalizePacksCatalog({ packs: [{ packId: 'pack_5', creditCents: 500, chargeCents: 715 }, { packId: 'nope' }, null] })?.packs.length === 1)
check('normalizePacksCatalog rejects a missing packs array', normalizePacksCatalog({ enabled: true }) === null && normalizePacksCatalog(null) === null && normalizePacksCatalog('x') === null)
check('normalizePacksCatalog defaults enabled=false (buttons are dead unless the server says live)', normalizePacksCatalog({ packs: [] })?.enabled === false)

check('parseSteamTopupErrorCode finds E_STEAM_MICROTXN_DISABLED in a wrapped message', parseSteamTopupErrorCode('start failed: E_STEAM_MICROTXN_DISABLED (503)') === 'E_STEAM_MICROTXN_DISABLED')
check('parseSteamTopupErrorCode finds E_DAILY_CAP_EXCEEDED', parseSteamTopupErrorCode('E_DAILY_CAP_EXCEEDED') === 'E_DAILY_CAP_EXCEEDED')
check('parseSteamTopupErrorCode returns null for prose', parseSteamTopupErrorCode('boom') === null && parseSteamTopupErrorCode('') === null && parseSteamTopupErrorCode(undefined) === null)
for (const code of STEAM_TOPUP_ERROR_CODES) {
  check(`parseSteamTopupErrorCode knows ${code}`, parseSteamTopupErrorCode(`x ${code} y`) === code)
}

check('steamLanguageFromLocale en -> en (ISO 639-1)', steamLanguageFromLocale('en') === 'en' && steamLanguageFromLocale('en-US') === 'en')
check('steamLanguageFromLocale every zh variant -> zh', ['zh', 'zh-CN', 'zh-Hans', 'zh-Hant', 'zh-TW', 'zh-HK', 'zh-hans', 'zh_cn'].every((l) => steamLanguageFromLocale(l) === 'zh'), ['zh', 'zh-CN', 'zh-Hans', 'zh-Hant', 'zh-TW', 'zh-HK', 'zh-hans', 'zh_cn'].map((l) => `${l}=${steamLanguageFromLocale(l)}`).join(','))
check('steamLanguageFromLocale ja/ko/ru/es/vi/ar map to ISO 639-1', steamLanguageFromLocale('ja') === 'ja' && steamLanguageFromLocale('ko') === 'ko' && steamLanguageFromLocale('ru') === 'ru' && steamLanguageFromLocale('es') === 'es' && steamLanguageFromLocale('vi') === 'vi' && steamLanguageFromLocale('ar') === 'ar')
check('steamLanguageFromLocale drops BCP-47 region suffixes', steamLanguageFromLocale('ja-JP') === 'ja' && steamLanguageFromLocale('es-MX') === 'es' && steamLanguageFromLocale('ko-KR') === 'ko' && steamLanguageFromLocale('ru-RU') === 'ru' && steamLanguageFromLocale('vi-VN') === 'vi' && steamLanguageFromLocale('ar-SA') === 'ar')
check('steamLanguageFromLocale unknown/empty -> en', steamLanguageFromLocale('fr') === 'en' && steamLanguageFromLocale('') === 'en' && steamLanguageFromLocale(undefined) === 'en')
check('steamLanguageFromLocale never emits a Steam overlay token', ['zh', 'zh-Hant', 'ja', 'ko', 'ru', 'es', 'vi', 'ar', 'en'].every((l) => /^[a-z]{2}$/.test(steamLanguageFromLocale(l))), ['zh', 'zh-Hant', 'ja', 'ko', 'ru', 'es', 'vi', 'ar', 'en'].map((l) => `${l}=${steamLanguageFromLocale(l)}`).join(','))

// FatiaoAI web links: the pricing/docs URL builder is shared by all three link
// sites, so a locale mapping regression would silently send ja users to English.
check('buildFatiaoWebUrl builds the pricing URL', buildFatiaoWebUrl('/price', 'en') === 'https://fatiaoai.com/price?lang=en', buildFatiaoWebUrl('/price', 'en'))
check('buildFatiaoWebUrl builds the docs URL with a hash', buildFatiaoWebUrl('/docs', 'en', 'billing') === 'https://fatiaoai.com/docs?lang=en#billing', buildFatiaoWebUrl('/docs', 'en', 'billing'))
check('buildFatiaoWebUrl maps zh variants to zh', ['zh', 'zh-CN', 'zh-Hans', 'zh_cn'].every((l) => buildFatiaoWebUrl('/price', l) === 'https://fatiaoai.com/price?lang=zh'), ['zh', 'zh-CN', 'zh-Hans', 'zh_cn'].map((l) => `${l}=${buildFatiaoWebUrl('/price', l)}`).join(','))
check('buildFatiaoWebUrl maps zh-TW / zh-HK / zh-Hant to zh-TW', ['zh-TW', 'zh-HK', 'zh-Hant', 'zh_hant'].every((l) => buildFatiaoWebUrl('/price', l) === 'https://fatiaoai.com/price?lang=zh-TW'), ['zh-TW', 'zh-HK', 'zh-Hant', 'zh_hant'].map((l) => `${l}=${buildFatiaoWebUrl('/price', l)}`).join(','))
check('buildFatiaoWebUrl maps ja/ko/es/fr/de and drops region suffixes', buildFatiaoWebUrl('/price', 'ja-JP') === 'https://fatiaoai.com/price?lang=ja' && buildFatiaoWebUrl('/price', 'ko-KR') === 'https://fatiaoai.com/price?lang=ko' && buildFatiaoWebUrl('/price', 'es-MX') === 'https://fatiaoai.com/price?lang=es' && buildFatiaoWebUrl('/price', 'fr-FR') === 'https://fatiaoai.com/price?lang=fr' && buildFatiaoWebUrl('/price', 'de-DE') === 'https://fatiaoai.com/price?lang=de', ['ja-JP', 'ko-KR', 'es-MX', 'fr-FR', 'de-DE'].map((l) => `${l}=${buildFatiaoWebUrl('/price', l)}`).join(','))
check('buildFatiaoWebUrl falls back to en for unsupported/empty locales', ['ru', 'vi', 'ar', '', undefined, 'xx'].every((l) => buildFatiaoWebUrl('/price', l) === 'https://fatiaoai.com/price?lang=en'), ['ru', 'vi', 'ar', '', 'xx'].map((l) => `${l}=${buildFatiaoWebUrl('/price', l)}`).join(','))
check('buildFatiaoWebUrl builds the console usage URL with query before lang (zh)', buildFatiaoWebUrl('/console', 'zh', { query: { tab: 'usage' } }) === 'https://fatiaoai.com/console?tab=usage&lang=zh', buildFatiaoWebUrl('/console', 'zh', { query: { tab: 'usage' } }))
check('buildFatiaoWebUrl builds the console usage URL with query before lang (en-US)', buildFatiaoWebUrl('/console', 'en-US', { query: { tab: 'usage' } }) === 'https://fatiaoai.com/console?tab=usage&lang=en', buildFatiaoWebUrl('/console', 'en-US', { query: { tab: 'usage' } }))
check('buildFatiaoWebUrl keeps query key order and appends the hash', buildFatiaoWebUrl('/console', 'en', { query: { tab: 'usage', plan: 'pro' }, hash: 'top' }) === 'https://fatiaoai.com/console?tab=usage&plan=pro&lang=en#top', buildFatiaoWebUrl('/console', 'en', { query: { tab: 'usage', plan: 'pro' }, hash: 'top' }))
check('buildFatiaoWebUrl skips empty/undefined query values', buildFatiaoWebUrl('/console', 'en', { query: { tab: 'usage', empty: '', missing: undefined } }) === 'https://fatiaoai.com/console?tab=usage&lang=en', buildFatiaoWebUrl('/console', 'en', { query: { tab: 'usage', empty: '', missing: undefined } }))
check('buildFatiaoWebUrl string hash stays backward compatible (zh-Hant)', buildFatiaoWebUrl('/docs', 'zh-Hant', 'billing') === 'https://fatiaoai.com/docs?lang=zh-TW#billing', buildFatiaoWebUrl('/docs', 'zh-Hant', 'billing'))

// ── 2. source guards ────────────────────────────────────────────────────────
console.log('\n[2] source guards')
const modalSrc = readFileSync(join(HERE, 'FatiaoTopupModal.tsx'), 'utf-8')
const giftModalSrc = readFileSync(join(HERE, 'FatiaoGiftCardModal.tsx'), 'utf-8')
const modelSrc = readFileSync(join(HERE, 'fatiaoTopupModalModel.ts'), 'utf-8')
const sectionSrc = readFileSync(join(HERE, 'OAuthProvidersSection.tsx'), 'utf-8')
check('FatiaoTopupModal.tsx zero emoji', !/\p{Extended_Pictographic}/u.test(modalSrc), 'emoji found')
check('FatiaoGiftCardModal.tsx zero emoji', !/\p{Extended_Pictographic}/u.test(giftModalSrc), 'emoji found')
check('fatiaoTopupModalModel.ts zero emoji', !/\p{Extended_Pictographic}/u.test(modelSrc), 'emoji found')
check('OAuthProvidersSection.tsx zero emoji', !/\p{Extended_Pictographic}/u.test(sectionSrc), 'emoji found')
check('FatiaoTopupModal.tsx registers NO document keydown listener', !/document\.addEventListener\(\s*['"]keydown/.test(modalSrc), 'document keydown found')
check('FatiaoTopupModal.tsx uses no static Modal.confirm/info/warning/error', !/Modal\.(confirm|info|warning|error)\s*\(/.test(modalSrc), 'static Modal call found')
check('FatiaoTopupModal.tsx mounts a controlled <Modal open=', /<Modal[\s\S]*?open=\{open\}/.test(modalSrc), 'controlled open prop missing')
check('FatiaoTopupModal.tsx asks antd for the modal (no hand-rolled backdrop)', /import\s*\{\s*Modal\s*\}\s*from\s*'antd'/.test(modalSrc), 'antd Modal import missing')
check('FatiaoTopupModal.tsx never uses workshopOpenExternal', !modalSrc.includes('workshopOpenExternal'), 'workshopOpenExternal found')
check('FatiaoGiftCardModal.tsx registers NO document keydown listener', !/document\.addEventListener\(\s*['"]keydown/.test(giftModalSrc), 'document keydown found')
check('FatiaoGiftCardModal.tsx uses no static Modal.confirm/info/warning/error', !/Modal\.(confirm|info|warning|error)\s*\(/.test(giftModalSrc), 'static Modal call found')
check('FatiaoGiftCardModal.tsx mounts a controlled <Modal open=', /<Modal[\s\S]*?open=\{open\}/.test(giftModalSrc), 'controlled open prop missing')
check('FatiaoGiftCardModal.tsx asks antd for the modal (no hand-rolled backdrop)', /import\s*\{\s*Modal\s*\}\s*from\s*'antd'/.test(giftModalSrc), 'antd Modal import missing')
check('FatiaoGiftCardModal.tsx never uses workshopOpenExternal', !giftModalSrc.includes('workshopOpenExternal'), 'workshopOpenExternal found')
check('FatiaoGiftCardModal.tsx uses destroyOnHidden and data-ft-giftcard-modal', /destroyOnHidden/.test(giftModalSrc) && /data-ft-giftcard-modal="1"/.test(giftModalSrc))
check('FatiaoTopupModal.tsx no longer owns the gift card UI', !modalSrc.includes('data-ft-topup-giftcard') && !modalSrc.includes('modelAuthFatiaoAiRedeemGiftCard') && !modalSrc.includes('parseGiftCardErrorCode'), 'gift card block still in FatiaoTopupModal')
check('fatiaoTopupModalModel.ts never uses workshopOpenExternal', !modelSrc.includes('workshopOpenExternal'), 'workshopOpenExternal found')
const quotaModelSrc = readFileSync(join(HERE, 'quotaRingModel.ts'), 'utf-8')
check('quotaRingModel.ts zero emoji', !/\p{Extended_Pictographic}/u.test(quotaModelSrc), 'emoji found')
check('FatiaoTopupModal.tsx has no data-ft-account-* marker', !/data-ft-account-/.test(modalSrc), 'data-ft-account marker found')
check(
  'OAuthProvidersSection renders the top-up door inside the FatiaoAI-gated balance popover',
  /renderFatiaoBalanceTrigger[\s\S]*?data-ft-oauth-fatiao-menu="1"[\s\S]*?data-ft-oauth-fatiao-topup="1"/.test(sectionSrc),
  'FatiaoAI-gated balance popover Top Up item missing',
)
const actionsStart = sectionSrc.indexOf('ft-oauth-row-actions')
const actionsEnd = actionsStart >= 0 ? sectionSrc.indexOf('</div>', actionsStart) : -1
const actionsChunk = actionsStart >= 0 && actionsEnd > actionsStart ? sectionSrc.slice(actionsStart, actionsEnd) : ''
check(
  'OAuthProvidersSection has NO standalone action-row top-up button',
  actionsStart >= 0 && actionsEnd > actionsStart && !actionsChunk.includes('data-ft-oauth-fatiao-topup'),
  actionsChunk.slice(0, 240),
)

// ── 3. i18n parity: every used key in zh/en + all 7 packs ───────────────────
console.log('\n[3] oauth.fatiao.topup.* i18n parity')
const collectKeys = (src) =>
  [...src.matchAll(/t\(locale,\s*'([^']+)'/g)].map((m) => m[1]).filter((k) => k.startsWith('oauth.fatiao.topup.'))
const usedKeys = [...new Set([...collectKeys(modalSrc), ...collectKeys(giftModalSrc), ...collectKeys(sectionSrc)])].sort()
check('the modal + row ask for oauth.fatiao.topup.* keys', usedKeys.length >= 18, JSON.stringify(usedKeys))
const i18nSrc = readFileSync(join(HERE, '../i18n/i18n.ts'), 'utf-8')
const dynamicErrorKeys = STEAM_TOPUP_ERROR_CODES.map((code) => `oauth.fatiao.topup.error.${code}`)
const GIFT_CARD_ERROR_CODES = [
  'E_INVALID_GIFT_CARD_CODE',
  'E_GIFT_CARD_NOT_FOUND',
  'E_GIFT_CARD_VOIDED',
  'E_GIFT_CARD_ALREADY_REDEEMED',
  'E_ACCOUNT_SUSPENDED',
  'E_RATE_LIMITED',
]
const dynamicGiftCardErrorKeys = GIFT_CARD_ERROR_CODES.map((code) => `oauth.fatiao.topup.giftCard.error.${code}`)
const allKeys = [...new Set([
  ...usedKeys,
  'oauth.fatiao.topup.error.generic',
  ...dynamicErrorKeys,
  'oauth.fatiao.topup.giftCard.error.generic',
  ...dynamicGiftCardErrorKeys,
])].sort()

for (const key of allKeys) {
  check(`${key} is a zh message key`, MESSAGE_KEYS.has(key))
  const zh = t('zh', key)
  const en = t('en', key)
  check(`${key} has a zh translation`, typeof zh === 'string' && zh !== key && zh.length > 0, JSON.stringify(zh))
  check(`${key} has an en translation`, typeof en === 'string' && en !== key && en.length > 0, JSON.stringify(en))
  check(`${key} is declared in the MessageKey union + dicts`, i18nSrc.includes(`'${key}'`))
  check(`${key} zh says FatiaoAI and never lowercase fatiao`, !/fatiao/.test(zh) && !/机器人|機器人/.test(zh), JSON.stringify(zh))
}

const LOCALE_CODES = ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']
for (const code of LOCALE_CODES) {
  const packPath = join(HERE, `../i18n/locales/${code}.json`)
  let hostLocales
  try {
    hostLocales = JSON.parse(readFileSync(packPath, 'utf-8'))
  } catch (error) {
    check(`built-in ${code}.json readable`, false, error.message)
    continue
  }
  check(`built-in ${code} is a flat locale dictionary`, hostLocales !== null && typeof hostLocales === 'object' && !(code in hostLocales), JSON.stringify(Object.keys(hostLocales)))
  const dict = hostLocales
  for (const key of allKeys) {
    const value = dict[key]
    check(`built-in ${code} translates ${key}`, typeof value === 'string' && value.length > 0, JSON.stringify(value))
    if (typeof value !== 'string') continue
    const packTokens = JSON.stringify([...value.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort())
    const zhTokens = JSON.stringify([...t('zh', key).matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort())
    check(`built-in ${code} ${key} placeholders match zh`, packTokens === zhTokens, `${packTokens} vs ${zhTokens}`)
    check(`built-in ${code} ${key} is not the English fallback`, value !== t('en', key), JSON.stringify(value))
    check(`built-in ${code} ${key} keeps the FatiaoAI brand`, !/fatiao/.test(value) && !/机器人|機器人/.test(value), JSON.stringify(value))
  }
}

// ── 4. rendered states ──────────────────────────────────────────────────────
console.log('\n[4] rendered pack grid')
packsPayload = defaultCatalog()
calls.length = 0
completed = 0
closed = 0
let tree = await mount()
check('packs are fetched once on open', calls.filter((c) => c.method === 'steamMicrotxnPacks').length === 1, JSON.stringify(calls))
check('a controlled <Modal open={true}> is rendered', byType(tree, 'modal').length === 1 && byType(tree, 'modal')[0].props.open === true, JSON.stringify(byType(tree, 'modal').map((n) => n.props?.open)))
check('all 4 pack cards render', byProp(tree, 'data-ft-topup-pack', 'pack_5').length === 1 && byProp(tree, 'data-ft-topup-pack', 'pack_10').length === 1 && byProp(tree, 'data-ft-topup-pack', 'pack_20').length === 1 && byProp(tree, 'data-ft-topup-pack', 'pack_50').length === 1)
const card5 = byProp(tree, 'data-ft-topup-pack', 'pack_5')[0]
const card5Text = texts(walk(card5)).join('')
const card5Charge = byProp(walk(card5), 'data-ft-topup-pack-charge', 'pack_5')
const card5Credit = byProp(walk(card5), 'data-ft-topup-pack-credit', 'pack_5')
const card5Fee = byProp(walk(card5), 'data-ft-topup-pack-fee', 'pack_5')
check('pack_5 shows the explicit pay price Pay $7.50', card5Charge.length === 1 && texts(walk(card5Charge[0])).join('') === 'Pay $7.50', JSON.stringify(card5Text))
check('pack_5 shows the credited amount Credit $5.00', card5Credit.length === 1 && texts(walk(card5Credit[0])).join('') === 'Credit $5.00', JSON.stringify(card5Text))
check('pack_5 shows the plain Steam platform fee note without a percentage', card5Fee.length === 1 && texts(walk(card5Fee[0])).join('') === 'Includes Steam platform fee' && !texts(walk(card5Fee[0])).join('').includes('%'), JSON.stringify(card5Fee.length ? texts(walk(card5Fee[0])).join('') : null))
check('pack_5 grossed-up card carries the markup modifier', String(card5?.props?.className ?? '').includes('ft-topup-pack--markup'), JSON.stringify(card5?.props?.className))
const card50Text = texts(walk(byProp(tree, 'data-ft-topup-pack', 'pack_50')[0])).join('')
check('pack_50 shows Pay $75.00 and Credit $50.00', card50Text.includes('Pay $75.00') && card50Text.includes('Credit $50.00'), JSON.stringify(card50Text))
check('a grossed-up pack keeps the charge + credit + fee markers', card5Charge.length === 1 && card5Credit.length === 1 && card5Fee.length === 1)
const balanceAmount = byProp(tree, 'data-ft-topup-balance-amount', '1')[0]
check('the modal shows the current calling balance ($1.00)', texts(walk(balanceAmount)).join('') === '$1.00', JSON.stringify(texts(walk(balanceAmount)).join('')))
check('no sandbox badge on a live catalog', byProp(tree, 'data-ft-topup-sandbox', '1').length === 0)
check('no schema/raw i18n keys leak into the modal', !/oauth\.fatiao\.topup\./.test(texts(tree).join('')), JSON.stringify(texts(tree).join('')))

const zhTree = await mount(props({ locale: 'zh' }))
const zhCard5Text = texts(walk(byProp(zhTree, 'data-ft-topup-pack', 'pack_5')[0])).join('')
check('zh pack_5 renders 支付 $7.50 / 到账 $5.00 / 含 Steam 平台费 without a percentage', zhCard5Text.includes('支付 $7.50') && zhCard5Text.includes('到账 $5.00') && zhCard5Text.includes('含 Steam 平台费') && !zhCard5Text.includes('%'), JSON.stringify(zhCard5Text))

const describedCatalog = defaultCatalog()
describedCatalog.value.packs[0].description = 'Fatiao calling credit — $5.00'
packsPayload = describedCatalog
tree = await mount()
const describedCard5 = byProp(tree, 'data-ft-topup-pack', 'pack_5')[0]
check('a grossed-up pack does not render the raw English description duplicate', byProp(walk(describedCard5), 'className', 'ft-topup-pack-desc').length === 0 && !texts(walk(describedCard5)).join('').includes('Fatiao calling credit'), JSON.stringify(texts(walk(describedCard5)).join('')))
packsPayload = defaultCatalog()
tree = await mount()

console.log('\n[4-promo] active promo pack renders the 3-segment layout')
function promoPack(packId, creditCents, chargeCents, bonusCents, promoActive = true, promoEndsAt = '2026-03-01T00:00:00.000Z') {
  return {
    ...pack(packId, creditCents, chargeCents),
    bonusCents,
    totalCreditCents: creditCents + bonusCents,
    promoActive,
    promoEndsAt,
  }
}
packsPayload = defaultCatalog({
  platformFeeBps: 3000,
  packs: [
    promoPack('pack_5', 500, 750, 250),
    pack('pack_10', 1000, 1430),
    pack('pack_20', 2000, 2860),
    pack('pack_50', 5000, 7150),
  ],
})
tree = await mount()
const enPromoCard = byProp(tree, 'data-ft-topup-pack', 'pack_5')[0]
const enPromoText = texts(walk(enPromoCard)).join('')
const enPromoCharge = byProp(walk(enPromoCard), 'data-ft-topup-pack-charge', 'pack_5')
const enPromoBreakdown = byProp(walk(enPromoCard), 'data-ft-topup-pack-breakdown', 'pack_5')
const enPromoTotal = byProp(walk(enPromoCard), 'data-ft-topup-pack-total', 'pack_5')
check('promo pack_5 has data-ft-topup-pack-promo and --promo modifier', enPromoCard?.props?.['data-ft-topup-pack-promo'] === '1' && String(enPromoCard?.props?.className ?? '').includes('ft-topup-pack--promo') && !String(enPromoCard?.props?.className ?? '').includes('ft-topup-pack--markup'), JSON.stringify(enPromoCard?.props))
check('en promo pack_5 renders Pay $7.50', enPromoCharge.length === 1 && texts(walk(enPromoCharge[0])).join('') === 'Pay $7.50', JSON.stringify(enPromoText))
check('en promo pack_5 renders Base $5.00 + Bonus $2.50', enPromoBreakdown.length === 1 && texts(walk(enPromoBreakdown[0])).join('') === 'Base $5.00 + Bonus $2.50', JSON.stringify(enPromoText))
check('en promo pack_5 renders Total credit $7.50', enPromoTotal.length === 1 && texts(walk(enPromoTotal[0])).join('') === 'Total credit $7.50', JSON.stringify(enPromoText))
check('en promo pack_5 hides the platform fee note and raw description', !enPromoText.includes('Includes Steam platform fee') && byProp(walk(enPromoCard), 'data-ft-topup-pack-fee', 'pack_5').length === 0, JSON.stringify(enPromoText))
const enNonPromoCard = byProp(tree, 'data-ft-topup-pack', 'pack_10')[0]
const enNonPromoText = texts(walk(enNonPromoCard)).join('')
check('en non-promo pack_10 keeps Pay $14.30 / Credit $10.00 / Includes Steam platform fee', enNonPromoCard?.props?.['data-ft-topup-pack-promo'] === undefined && enNonPromoText.includes('Pay $14.30') && enNonPromoText.includes('Credit $10.00') && enNonPromoText.includes('Includes Steam platform fee'), JSON.stringify(enNonPromoText))

const zhPromoTree = await mount(props({ locale: 'zh' }))
const zhPromoCard = byProp(zhPromoTree, 'data-ft-topup-pack', 'pack_5')[0]
const zhPromoText = texts(walk(zhPromoCard)).join('')
const zhPromoCharge = byProp(walk(zhPromoCard), 'data-ft-topup-pack-charge', 'pack_5')
const zhPromoBreakdown = byProp(walk(zhPromoCard), 'data-ft-topup-pack-breakdown', 'pack_5')
const zhPromoTotal = byProp(walk(zhPromoCard), 'data-ft-topup-pack-total', 'pack_5')
check('zh promo pack_5 renders 实付 $7.50', zhPromoCharge.length === 1 && texts(walk(zhPromoCharge[0])).join('') === '实付 $7.50', JSON.stringify(zhPromoText))
check('zh promo pack_5 renders 本金到账 $5.00 + 加赠 $2.50', zhPromoBreakdown.length === 1 && texts(walk(zhPromoBreakdown[0])).join('') === '本金到账 $5.00 + 加赠 $2.50', JSON.stringify(zhPromoText))
check('zh promo pack_5 renders 共到账 $7.50', zhPromoTotal.length === 1 && texts(walk(zhPromoTotal[0])).join('') === '共到账 $7.50', JSON.stringify(zhPromoText))
check('zh promo pack_5 hides 含 Steam 平台费', !zhPromoText.includes('含 Steam 平台费'), JSON.stringify(zhPromoText))

startHandler = async () => ({ ok: true, value: { status: 'succeeded', creditedUsd: '$7.50', orderId: 'ord-promo' } })
tree = await mount()
await byProp(tree, 'data-ft-topup-pack', 'pack_5')[0].props.onClick()
await new Promise((r) => setTimeout(r, 10))
tree = render()
check('succeeding on a promo pack shows +$7.50 when creditedUsd is $7.50', texts(walk(byProp(tree, 'data-ft-topup-credited', '1')[0] ?? { children: [] })).join('') === t('en', 'oauth.fatiao.topup.succeeded', { amount: '$7.50' }), JSON.stringify(texts(walk(byProp(tree, 'data-ft-topup-credited', '1')[0] ?? { children: [] })).join('')))

startHandler = async () => ({ ok: true, value: { status: 'succeeded', orderId: 'ord-promo-fallback' } })
tree = await mount()
await byProp(tree, 'data-ft-topup-pack', 'pack_5')[0].props.onClick()
await new Promise((r) => setTimeout(r, 10))
tree = render()
check('succeeding on a promo pack without creditedUsd falls back to $7.50', texts(walk(byProp(tree, 'data-ft-topup-credited', '1')[0] ?? { children: [] })).join('') === t('en', 'oauth.fatiao.topup.succeeded', { amount: '$7.50' }), JSON.stringify(texts(walk(byProp(tree, 'data-ft-topup-credited', '1')[0] ?? { children: [] })).join('')))

startHandler = async () => ({ ok: true, value: { status: 'awaiting_overlay', orderId: 'ord-1' } })
packsPayload = defaultCatalog()
tree = await mount()

console.log('\n[4a] FatiaoAI web links under the pack grid')
const webLinks = byProp(tree, 'data-ft-topup-web-links', '1')
check('the idle pack grid shows [data-ft-topup-web-links="1"]', webLinks.length === 1, `count=${webLinks.length}`)
check('the pricing link is localized and points at /price', texts(walk(byProp(tree, 'data-ft-topup-pricing-link', '1')[0] ?? {children: []})).join('') === `${t('en', 'oauth.fatiao.links.viewPricing')} →`, JSON.stringify(texts(walk(byProp(tree, 'data-ft-topup-pricing-link', '1')[0] ?? {children: []})).join('')))
check('the billing link is localized', texts(walk(byProp(tree, 'data-ft-topup-billing-link', '1')[0] ?? {children: []})).join('') === `${t('en', 'oauth.fatiao.links.billingGuide')} →`, JSON.stringify(texts(walk(byProp(tree, 'data-ft-topup-billing-link', '1')[0] ?? {children: []})).join('')))
calls.length = 0
byProp(tree, 'data-ft-topup-pricing-link', '1')[0].props.onClick()
check('clicking the pricing link opens the localized price URL', calls.some((c) => c.method === 'modelAuthOAuthOpenExternal' && c.url === 'https://fatiaoai.com/price?lang=en'), JSON.stringify(calls))
calls.length = 0
byProp(tree, 'data-ft-topup-billing-link', '1')[0].props.onClick()
check('clicking the billing link opens the docs#billing URL', calls.some((c) => c.method === 'modelAuthOAuthOpenExternal' && c.url === 'https://fatiaoai.com/docs?lang=en#billing'), JSON.stringify(calls))
calls.length = 0
tree = await mount(props({ locale: 'zh' }))
byProp(tree, 'data-ft-topup-pricing-link', '1')[0].props.onClick()
check('a zh modal opens the zh pricing URL', calls.some((c) => c.method === 'modelAuthOAuthOpenExternal' && c.url === 'https://fatiaoai.com/price?lang=zh'), JSON.stringify(calls))
calls.length = 0
tree = await mount()

console.log('\n[4b] 1:1 face-value pricing (no fee markup)')
packsPayload = defaultCatalog({
  platformFeeBps: 0,
  packs: [
    pack('pack_5', 500, 500),
    pack('pack_10', 1000, 1000),
    pack('pack_20', 2000, 2000),
    pack('pack_50', 5000, 5000),
  ],
})
tree = await mount()
const faceCard5 = byProp(tree, 'data-ft-topup-pack', 'pack_5')[0]
const faceText5 = texts(walk(faceCard5)).join('')
const faceCard50 = byProp(tree, 'data-ft-topup-pack', 'pack_50')[0]
const faceText50 = texts(walk(faceCard50)).join('')
check('1:1 pack_5 shows the $5.00 face value exactly once', (faceText5.match(/\$5\.00/g) ?? []).length === 1, JSON.stringify(faceText5))
check('1:1 pack_5 renders no duplicate charge label', byProp(walk(faceCard5), 'data-ft-topup-pack-charge', 'pack_5').length === 0, JSON.stringify(texts(walk(faceCard5))))
check('1:1 pack_5 omits the platform-fee subtitle', byProp(walk(faceCard5), 'data-ft-topup-pack-fee', 'pack_5').length === 0 && !faceText5.includes(t('en', 'oauth.fatiao.topup.feeNote')) && !/Steam platform fee/.test(faceText5), JSON.stringify(faceText5))
check('1:1 pack_5 renders no explicit pay/credit labels', !faceText5.includes(t('en', 'oauth.fatiao.topup.payAmount', { amount: '$5.00' })) && !faceText5.includes(t('en', 'oauth.fatiao.topup.creditAmount', { amount: '$5.00' })), JSON.stringify(faceText5))
check('1:1 pack_50 also shows a single $50.00 price and no fee', (faceText50.match(/\$50\.00/g) ?? []).length === 1 && byProp(walk(faceCard50), 'data-ft-topup-pack-charge', 'pack_50').length === 0 && byProp(walk(faceCard50), 'data-ft-topup-pack-fee', 'pack_50').length === 0, JSON.stringify(faceText50))

console.log('\n[5] server-disabled + sandbox + stage-1 hint')
packsPayload = defaultCatalog({ enabled: false })
tree = await mount()
const disabledCards = byProp(tree, 'data-ft-topup-pack', 'pack_5')
check('enabled:false shows the disabled notice', byProp(tree, 'data-ft-topup-disabled', '1').length === 1, `count=${byProp(tree, 'data-ft-topup-disabled', '1').length}`)
check('enabled:false disables every pack button', disabledCards.length === 1 && disabledCards[0].props.disabled === true && ['pack_10', 'pack_20', 'pack_50'].every((id) => byProp(tree, 'data-ft-topup-pack', id)[0]?.props.disabled === true))

packsPayload = defaultCatalog({ enabled: true, sandbox: true })
tree = await mount()
check('sandbox:true shows the [data-ft-topup-sandbox="1"] badge', byProp(tree, 'data-ft-topup-sandbox', '1').length === 1)
check('sandbox badge copy is localized', texts(walk(byProp(tree, 'data-ft-topup-sandbox', '1')[0])).join('') === t('en', 'oauth.fatiao.topup.sandbox'))

packsPayload = defaultCatalog()
tree = await mount(props({ balanceView: { ...baseBalance, bonusStatus: 'stage1_granted', pendingUsd: 4 } }))
const stage1 = byProp(tree, 'data-ft-topup-stage1', '1')
check('stage1_granted renders the $4.00 unlock hint', stage1.length === 1 && texts(walk(stage1[0])).join('').includes('$4.00'), JSON.stringify(stage1.length ? texts(walk(stage1[0])).join('') : null))
check('the stage-1 hint is the localized sentence', stage1.length === 1 && texts(walk(stage1[0])).join('') === t('en', 'oauth.fatiao.topup.stage1Hint', { amount: '$4.00' }))
tree = await mount(props({ balanceView: { ...baseBalance, bonusStatus: 'unlocked' } }))
check('no stage-1 hint once the bonus is unlocked', byProp(tree, 'data-ft-topup-stage1', '1').length === 0)

// ── 6. start / success / cancel / error ─────────────────────────────────────
console.log('\n[6] start, success, cancel, error')
packsPayload = defaultCatalog()
startHandler = async () => ({ ok: true, value: { status: 'succeeded', creditedUsd: '$5.00', orderId: 'ord-ok' } })
calls.length = 0
completed = 0
tree = await mount()
await byProp(tree, 'data-ft-topup-pack', 'pack_5')[0].props.onClick()
await new Promise((r) => setTimeout(r, 10))
tree = render()
const startCall = calls.find((c) => c.method === 'steamMicrotxnStart')
check('clicking pack_5 calls steamMicrotxnStart', !!startCall, JSON.stringify(calls))
check('steamMicrotxnStart gets packId + ISO 639-1 language', startCall?.params?.packId === 'pack_5' && startCall?.params?.language === 'en', JSON.stringify(startCall?.params))
check('succeeded phase renders [data-ft-topup-status="succeeded"]', byProp(tree, 'data-ft-topup-status', 'succeeded').length === 1)
const credited = byProp(tree, 'data-ft-topup-credited', '1')[0]
check('succeeded shows the credited amount (+$5.00 credited!)', texts(walk(credited)).join('') === t('en', 'oauth.fatiao.topup.succeeded', { amount: '$5.00' }), JSON.stringify(texts(walk(credited)).join('')))
check('succeeded calls onCompleted once (row refresh)', completed === 1, `completed=${completed}`)

startHandler = async () => ({ ok: true, value: { status: 'awaiting_overlay', orderId: 'ord-wait' } })
calls.length = 0
tree = await mount()
await byProp(tree, 'data-ft-topup-pack', 'pack_10')[0].props.onClick()
await new Promise((r) => setTimeout(r, 10))
tree = render()
check('awaiting_overlay phase renders [data-ft-topup-status="awaiting_overlay"]', byProp(tree, 'data-ft-topup-status', 'awaiting_overlay').length === 1)
check('await-overlay shows Cancel', byProp(tree, 'data-ft-topup-cancel', '1').length === 1)
check('await-overlay shows the manual finalize check', byProp(tree, 'data-ft-topup-finalize', '1').length === 1)
const pack10 = byProp(tree, 'data-ft-topup-pack', 'pack_10')[0]
check('pack buttons are disabled while an order is pending', pack10?.props.disabled === true)

finalizeHandler = async () => ({ ok: true, value: { status: 'succeeded', creditedUsd: '$10.00', orderId: 'ord-wait' } })
completed = 0
await byProp(tree, 'data-ft-topup-finalize', '1')[0].props.onClick()
await new Promise((r) => setTimeout(r, 10))
tree = render()
check('finalize calls steamMicrotxnFinalize with the order id', calls.some((c) => c.method === 'steamMicrotxnFinalize' && c.orderId === 'ord-wait'), JSON.stringify(calls.slice(-3)))
check('a verified order credits + calls onCompleted', byProp(tree, 'data-ft-topup-status', 'succeeded').length === 1 && completed === 1 && texts(walk(byProp(tree, 'data-ft-topup-credited', '1')[0])).join('').includes('$10.00'))

startHandler = async () => ({ ok: true, value: { status: 'awaiting_overlay', orderId: 'ord-cancel' } })
calls.length = 0
tree = await mount()
await byProp(tree, 'data-ft-topup-pack', 'pack_20')[0].props.onClick()
await new Promise((r) => setTimeout(r, 10))
tree = render()
await byProp(tree, 'data-ft-topup-cancel', '1')[0].props.onClick()
await new Promise((r) => setTimeout(r, 10))
tree = render()
check('Cancel calls steamMicrotxnCancel with the order id', calls.some((c) => c.method === 'steamMicrotxnCancel' && c.orderId === 'ord-cancel'), JSON.stringify(calls.slice(-3)))
check('cancelled phase is a calm neutral message', byProp(tree, 'data-ft-topup-status', 'cancelled').length === 1 && texts(walk(byProp(tree, 'data-ft-topup-status', 'cancelled')[0])).join('') === t('en', 'oauth.fatiao.topup.cancelled'))
check('cancelled re-enables the pack buttons', byProp(tree, 'data-ft-topup-pack', 'pack_20')[0]?.props.disabled === false)

startHandler = async () => ({ ok: false, message: 'start failed: E_DAILY_CAP_EXCEEDED (429)' })
tree = await mount()
await byProp(tree, 'data-ft-topup-pack', 'pack_50')[0].props.onClick()
await new Promise((r) => setTimeout(r, 10))
tree = render()
const errorEl = byProp(tree, 'data-ft-topup-error', '1')[0]
check('a canonical error code maps to localized copy', !!errorEl && texts(walk(errorEl)).join('') === t('en', 'oauth.fatiao.topup.error.E_DAILY_CAP_EXCEEDED'), JSON.stringify(errorEl ? texts(walk(errorEl)).join('') : null))
check('error phase renders [data-ft-topup-status="error"]', byProp(tree, 'data-ft-topup-status', 'error').length === 1)
check('error phase re-enables the pack buttons', byProp(tree, 'data-ft-topup-pack', 'pack_5')[0]?.props.disabled === false)

// ── 7. live status events + close-while-waiting ─────────────────────────────
console.log('\n[7] live status events + close while waiting')
packsPayload = defaultCatalog()
startHandler = async () => ({ ok: true, value: { status: 'awaiting_overlay', orderId: 'ord-live' } })
tree = await mount()
check('the modal subscribes to onSteamMicrotxnStatus', statusListeners.length === 1, `listeners=${statusListeners.length}`)
completed = 0
for (const listener of statusListeners.slice()) listener({ status: 'finalizing', orderId: 'ord-live' })
await new Promise((r) => setTimeout(r, 5))
tree = render()
check('a live "finalizing" event moves the phase', byProp(tree, 'data-ft-topup-status', 'finalizing').length === 1)
for (const listener of statusListeners.slice()) listener({ ok: true, value: { status: 'succeeded', creditedUsd: '$5.00', orderId: 'ord-live' } })
await new Promise((r) => setTimeout(r, 5))
tree = render()
check('a wrapped live "succeeded" event credits + calls onCompleted', byProp(tree, 'data-ft-topup-status', 'succeeded').length === 1 && completed === 1, `completed=${completed}`)
for (const listener of statusListeners.slice()) listener({ status: 'cancelled' })
await new Promise((r) => setTimeout(r, 5))
tree = render()
check('a live "cancelled" event is neutral', byProp(tree, 'data-ft-topup-status', 'cancelled').length === 1)

startHandler = async () => ({ ok: true, value: { status: 'awaiting_overlay', orderId: 'ord-close' } })
calls.length = 0
closed = 0
tree = await mount()
await byProp(tree, 'data-ft-topup-pack', 'pack_5')[0].props.onClick()
await new Promise((r) => setTimeout(r, 10))
tree = render()
const modalNode = byType(tree, 'modal')[0]
check('the controlled modal exposes onCancel', typeof modalNode?.props?.onCancel === 'function')
modalNode.props.onCancel()
await new Promise((r) => setTimeout(r, 5))
check('closing while awaiting overlay best-effort cancels the order', calls.some((c) => c.method === 'steamMicrotxnCancel' && c.orderId === 'ord-close'), JSON.stringify(calls.slice(-3)))
check('closing still calls onClose', closed === 1, `closed=${closed}`)

// ── 8. gift card redemption modal ───────────────────────────────────────────
console.log('\n[8] buyer gift card redemption — standalone modal + redeem flow')
check('parseGiftCardErrorCode extracts canonical gift card error codes',
  parseGiftCardErrorCode('redeem failed: E_GIFT_CARD_ALREADY_REDEEMED (409)') === 'E_GIFT_CARD_ALREADY_REDEEMED' &&
    parseGiftCardErrorCode('E_GIFT_CARD_VOIDED') === 'E_GIFT_CARD_VOIDED' &&
    parseGiftCardErrorCode('E_GIFT_CARD_NOT_FOUND') === 'E_GIFT_CARD_NOT_FOUND' &&
    parseGiftCardErrorCode('E_INVALID_GIFT_CARD_CODE') === 'E_INVALID_GIFT_CARD_CODE' &&
    parseGiftCardErrorCode('boom') === null &&
    parseGiftCardErrorCode('') === null,
  JSON.stringify([parseGiftCardErrorCode('E_GIFT_CARD_VOIDED'), parseGiftCardErrorCode('boom')]))
check('FatiaoGiftCardModal declares reset-on-open gift card effect and openRef guard',
  /useEffect\(\(\) => \{[\s\S]*?setCode\(''\)[\s\S]*?\}, \[open\]\)/.test(giftModalSrc) &&
    /if \(!openRef\.current\) return/.test(giftModalSrc),
  'reset effect or openRef guard missing')

const appCssSrc = readFileSync(join(HERE, '..', 'App.css'), 'utf-8')
const giftCssBlockStart = appCssSrc.indexOf('.ft-giftcard-body {')
const giftCssBlock = giftCssBlockStart >= 0 ? appCssSrc.slice(giftCssBlockStart, appCssSrc.indexOf('/* Steam-owner prompt', giftCssBlockStart)) : ''
check('gift card modal CSS uses tokens only (no box-shadow/hex/rgb/rgba/raw px radius)',
  giftCssBlock.length > 0 &&
    !/box-shadow\s*:/.test(giftCssBlock) &&
    !/#[0-9a-fA-F]{3,6}\b/.test(giftCssBlock) &&
    !/rgba?\(/.test(giftCssBlock) &&
    !/border-radius\s*:\s*[^;]*\d+px/.test(giftCssBlock),
  giftCssBlock.slice(0, 200))
check('FatiaoGiftCardModal CSS clears header/title border and box',
  /\.ft-giftcard-modal \.ant-modal-header\s*\{[^}]*border\s*:\s*none[^}]*border-bottom\s*:\s*none[^}]*box-shadow\s*:\s*none/s.test(appCssSrc) &&
    /\.ft-giftcard-modal \.ant-modal-title\s*\{[^}]*border\s*:\s*none[^}]*outline\s*:\s*none[^}]*box-shadow\s*:\s*none/s.test(appCssSrc),
  'giftcard modal header/title box not cleared')

// packs fail to load (phase === 'error'): the top-up modal must NOT render the gift card block
packsPayload = null
tree = await mount()
check('top-up modal no longer renders the gift card section when Steam packs fail to load',
  byProp(tree, 'data-ft-topup-status', 'error').length === 1 &&
    byProp(tree, 'data-ft-topup-giftcard', '1').length === 0 &&
    byProp(tree, 'data-ft-topup-giftcard-code', '1').length === 0 &&
    byProp(tree, 'data-ft-topup-giftcard-submit', '1').length === 0,
  JSON.stringify({ status: byProp(tree, 'data-ft-topup-status', 'error').length, section: byProp(tree, 'data-ft-topup-giftcard', '1').length }))

let giftCompleted = 0
let giftClosed = 0
function giftProps(overrides = {}) {
  return {
    open: true,
    locale: 'en',
    onClose: () => { giftClosed++ },
    onCompleted: () => { giftCompleted++ },
    ...overrides,
  }
}
function renderGift(p = giftProps()) {
  Runtime.begin()
  return walk(FatiaoGiftCardModal(p))
}
async function mountGift(p = giftProps()) {
  Runtime.reset()
  renderGift(p)
  await Runtime.flush()
  await new Promise((r) => setTimeout(r, 10))
  return renderGift(p)
}

giftCompleted = 0
giftClosed = 0
tree = await mountGift()
const giftModalNode = byType(tree, 'modal')[0]
check('gift card modal is a controlled antd <Modal> with data-ft-giftcard-modal="1"',
  !!giftModalNode && giftModalNode.props.open === true && giftModalNode.props.centered === true &&
    giftModalNode.props.footer === null && giftModalNode.props.destroyOnHidden === true &&
    giftModalNode.props['data-ft-giftcard-modal'] === '1' &&
    giftModalNode.props.title === t('en', 'oauth.fatiao.topup.giftCard.title') &&
    typeof giftModalNode.props.onCancel === 'function',
  JSON.stringify(giftModalNode?.props ? Object.keys(giftModalNode.props) : null))
giftModalNode?.props.onCancel?.()
check('gift card modal onCancel calls onClose', giftClosed === 1, `closed=${giftClosed}`)
check('gift card modal renders description copy', texts(tree).join(' ').includes(t('en', 'oauth.fatiao.topup.giftCard.description')), 'description missing')
check('empty gift card code keeps redeem button disabled',
  byProp(tree, 'data-ft-giftcard-submit', '1')[0]?.props.disabled === true)
check('gift card input placeholder is the FTGC code pattern',
  byProp(tree, 'data-ft-giftcard-code', '1')[0]?.props.placeholder === 'FTGC-XXXX-XXXX-XXXX-XXXX')

// valid redemption
calls.length = 0
giftCompleted = 0
tree = await mountGift()
byProp(tree, 'data-ft-giftcard-code', '1')[0].props.onChange({ target: { value: '  FTGC-AAAA-BBBB-CCCC-DDDD  ' } })
tree = renderGift()
check('non-empty trimmed code enables redeem submit',
  byProp(tree, 'data-ft-giftcard-submit', '1')[0]?.props.disabled === false)
redeemHandler = async ({ code }) => ({
  ok: true,
  value: {
    redemption: {
      id: 'red-1',
      codePrefix: code.slice(0, 9),
      amountUnits: '500000000',
      amountUsd: '5.00000000',
      redeemedAt: '2026-02-02T00:00:00.000Z',
    },
    balance: { availableUnits: '1500000000', availableUsd: '15.00000000' },
  },
})
byProp(tree, 'data-ft-giftcard-submit', '1')[0].props.onClick()
await new Promise((r) => setTimeout(r, 10))
tree = renderGift()
const redeemCall = calls.filter((c) => c.method === 'modelAuthFatiaoAiRedeemGiftCard').at(-1)
check('redeem submit calls modelAuthFatiaoAiRedeemGiftCard with trimmed code',
  redeemCall?.params?.code === 'FTGC-AAAA-BBBB-CCCC-DDDD', JSON.stringify(redeemCall?.params))
const successStatus = byProp(tree, 'data-ft-giftcard-status', '1')[0]
check('successful redeem shows credited amount + new balance',
  !!successStatus &&
    texts(walk(successStatus)).join('') === t('en', 'oauth.fatiao.topup.giftCard.succeeded', { amount: '$5.00', balance: '$15.00' }),
  JSON.stringify(successStatus ? texts(walk(successStatus)).join('') : null))
check('successful redeem clears the code input', byProp(tree, 'data-ft-giftcard-code', '1')[0]?.props.value === '')
check('successful redeem triggers onCompleted to refresh balance', giftCompleted === 1, `completed=${giftCompleted}`)

// known + unknown error codes
for (const code of GIFT_CARD_ERROR_CODES) {
  tree = await mountGift()
  byProp(tree, 'data-ft-giftcard-code', '1')[0].props.onChange({ target: { value: 'FTGC-AAAA-BBBB-CCCC-DDDD' } })
  tree = renderGift()
  redeemHandler = async () => ({ ok: false, message: `redeem failed: ${code} (409)`, fatiaoCode: code })
  byProp(tree, 'data-ft-giftcard-submit', '1')[0].props.onClick()
  await new Promise((r) => setTimeout(r, 10))
  tree = renderGift()
  const errorStatus = byProp(tree, 'data-ft-giftcard-status', '1')[0]
  check(`known error ${code} maps to localized copy`,
    !!errorStatus && texts(walk(errorStatus)).join('') === t('en', `oauth.fatiao.topup.giftCard.error.${code}`) && !texts(walk(errorStatus)).join('').includes('E_'),
    JSON.stringify(errorStatus ? texts(walk(errorStatus)).join('') : null))
  check(`failed redeem for ${code} preserves input`,
    byProp(tree, 'data-ft-giftcard-code', '1')[0]?.props.value === 'FTGC-AAAA-BBBB-CCCC-DDDD')
}
tree = await mountGift()
byProp(tree, 'data-ft-giftcard-code', '1')[0].props.onChange({ target: { value: 'FTGC-UNKNOWN' } })
tree = renderGift()
redeemHandler = async () => ({ ok: false, message: 'unexpected server failure' })
byProp(tree, 'data-ft-giftcard-submit', '1')[0].props.onClick()
await new Promise((r) => setTimeout(r, 10))
tree = renderGift()
check('unknown redeem error falls back to localized generic copy',
  texts(walk(byProp(tree, 'data-ft-giftcard-status', '1')[0] ?? { children: [] })).join('') === t('en', 'oauth.fatiao.topup.giftCard.error.generic'),
  JSON.stringify(texts(walk(byProp(tree, 'data-ft-giftcard-status', '1')[0] ?? { children: [] })).join('')))
check('closed gift card modal renders no modal',
  byType(renderGift(giftProps({ open: false })), 'modal').every((m) => m.props?.open === false))

// ── summary ─────────────────────────────────────────────────────────────────
console.log('\n=== SUMMARY ===')
console.log(`${passed} passed, ${failed} failed (${passed + failed} assertions)`)
globalThis.__ftReactRuntime?.reset()
process.on('exit', () => {
  rmSync(STUB_DIR, { recursive: true, force: true })
})
if (failed > 0) process.exit(1)
