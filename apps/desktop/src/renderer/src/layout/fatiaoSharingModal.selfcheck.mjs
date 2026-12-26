#!/usr/bin/env node
/**
 * fatiaoSharingModal selfcheck — the FatiaoAI model-sharing earnings modal.
 *
 * why: this modal moves real money two ways. The withdraw leg must never be
 *      submittable to a malformed BSC address or below the host minimum, and
 *      the transfer leg is irreversible — its submit must stay disabled until
 *      the explicit confirmation is checked AND the amount is valid
 *      (0 < amount ≤ available earnings). The modal must also stay a plain
 *      controlled antd <Modal> (no `Modal.confirm`, no document keydown
 *      listener, mirroring FatiaoTopupModal).
 *      It pins the sharing i18n surface: every `oauth.sharing.*` key used by
 *      the modal/section exists in zh/en AND in all 7 shipped locale packs.
 *
 * run: node --import tsx apps/desktop/src/renderer/src/layout/fatiaoSharingModal.selfcheck.mjs
 *      (react + antd are stubbed; plain `node <file>` re-executes with tsx.)
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'

const HERE = fileURLToPath(new URL('.', import.meta.url))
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

const REACT_SRC = `let state={slots:[],effects:[],cleanups:[],effectsRan:false},cursor=0;function flatten(l){const o=[];const p=v=>{if(v===null||v===undefined||v===false||v===true)return;if(Array.isArray(v)){for(const x of v)p(x);return}o.push(v)};for(const v of l)p(v);return o}function node(t,p,c){const tag=t&&typeof t==='object'&&t.__tag?t.__tag:t;return{type:tag,props:p||{},children:flatten(c)}}export const Fragment=Symbol.for('react.fragment');export function createElement(t,p,...c){return node(t,p,c)};export function jsx(t,p){return node(t,p,p&&p.children!=null?[p.children]:[])};export const jsxs=jsx;export const jsxDEV=jsx;export function useState(i){const c=cursor++;if(!(c in state.slots))state.slots[c]=typeof i==='function'?i():i;const s=v=>{state.slots[c]=typeof v==='function'?v(state.slots[c]):v};return[state.slots[c],s]};export function useRef(i){const c=cursor++;if(!(c in state.slots))state.slots[c]={current:i};return state.slots[c]};export function useEffect(f,d){const c=cursor++;const p=state.slots[c];const same=p&&Array.isArray(d)&&Array.isArray(p.d)&&d.length===p.d.length&&d.every((v,i)=>Object.is(v,p.d[i]));if(!same){state.slots[c]={d:Array.isArray(d)?d.slice():null};state.effects.push(f)}else{p.d=d.slice()}};export function useCallback(f){return f};export function useMemo(f){return f()};export const __rt={begin(){cursor=0},async flush(){const fs=state.effects.splice(0,state.effects.length);for(const fn of fs){const cl=fn();if(typeof cl==='function')state.cleanups.push(cl)}state.effectsRan=true;await new Promise(r=>setTimeout(r,5))},reset(){for(const c of state.cleanups.splice(0,state.cleanups.length))c();state.slots.length=0;state.effects.length=0;state.effectsRan=false;cursor=0}};globalThis.__ftReactRuntime=__rt;globalThis.React={createElement,Fragment};export default{createElement,Fragment,useState,useEffect,useRef,useCallback,useMemo}`

const ANTD_SRC = `const tag=n=>({__tag:n});export const Modal=tag('modal');export default{Modal}`

const STUB_DIR = mkdtempSync(join(tmpdir(), 'fatiao-fatiaoSharingModal-'))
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
const BOUND_ADDR = '0x' + 'aB'.repeat(20)
const NEW_ADDR = '0x' + 'cD'.repeat(20)
function baseSnapshot(overrides = {}) {
  return {
    ok: true,
    fatiaoSignedIn: true,
    desktopSharingEnabled: true,
    enabled: true,
    state: 'on',
    providers: [
      { providerId: 'google-antigravity-acp', displayName: 'Google Antigravity', signedIn: true, state: 'on', paused: false, matchedModelCount: 2, matchedModels: ['m1', 'm2'] },
      { providerId: 'omp-pass', displayName: 'OMP Pass', signedIn: true, state: 'paused', paused: true, matchedModelCount: 1, matchedModels: ['c1'] },
    ],
    earnings: {
      settledUsd: '1.00000000',
      committedUsd: '0.00500000',
      availableUsd: '12.34560000',
      availableUnits: '1234560000',
      minPayoutUnits: '500000000',
      minPayoutUsd: '5.00000000',
      bscPayoutsEnabled: true,
      shareBps: 7000,
    },
    payoutAddress: BOUND_ADDR,
    payoutAddressUpdatedAt: '2026-01-05T00:00:00.000Z',
    boundEmail: 'owner@example.com',
    emailBound: true,
    payouts: [
      { id: 'pay-1', status: 'pending', asset: 'USDT', chain: 'BSC', destinationAddress: '0x1111111111111111111111111111111111111111', grossUsd: '6.00000000', netUsd: '5.82000000', txHash: null, failureReason: null, createdAt: '2026-01-01', completedAt: null },
      { id: 'pay-2', status: 'failed', asset: 'USDT', chain: 'BSC', destinationAddress: '0x2222222222222222222222222222222222222222', grossUsd: '1.00000000', netUsd: '', txHash: null, failureReason: 'gas too low', createdAt: '2026-01-03', completedAt: null },
    ],
    transfers: [
      { id: 'tx-1', amountUnits: '200000000', amountUsd: '2.00000000', createdAt: '2026-01-02' },
    ],
    ...overrides,
  }
}
let currentSnapshot = baseSnapshot()
let payoutHandler = async () => ({ ok: true, value: baseSnapshot() })
let transferHandler = async () => ({ ok: true, value: baseSnapshot() })
let createGiftCardHandler = async (params) => ({
  ok: true,
  value: {
    giftCard: {
      id: 'gc-new',
      code: 'FTGC-AAAA-BBBB-CCCC-DDDD',
      codePrefix: 'FTGC-AAAA',
      amountUnits: '500000000',
      amountUsd: params.amountUsd,
      status: 'active',
      note: params.note ?? null,
      createdAt: '2026-02-01T10:00:00.000Z',
      redeemedAt: null,
      voidedAt: null,
    },
  },
})
let deleteGiftCardHandler = async () => ({
  ok: true,
  value: { status: baseSnapshot() },
})
let saveGiftCardImageHandler = async () => ({ ok: true, value: { saved: true } })
let copyGiftCardImageHandler = async () => ({ ok: true, value: { copied: true } })
let setPayoutAddressHandler = async (params) => {
  const boundEmail = params.email ?? currentSnapshot.boundEmail ?? 'owner@example.com'
  const emailNewlyBound = !!params.email
  return {
    ok: true,
    value: {
      payoutAddress: params.destinationAddress,
      payoutAddressUpdatedAt: '2026-01-06T00:00:00.000Z',
      boundEmail,
      emailBound: true,
      emailNewlyBound,
      status: baseSnapshot({
        payoutAddress: params.destinationAddress,
        payoutAddressUpdatedAt: '2026-01-06T00:00:00.000Z',
        boundEmail,
        emailBound: true,
      }),
    },
  }
}
let sendPayoutCodeHandler = async (params) => ({
  ok: true,
  value: {
    ok: true,
    sent: true,
    email: params.email ?? currentSnapshot.boundEmail ?? 'owner@example.com',
    willBindEmail: !!params.email,
    cooldownSeconds: 45,
  },
})
const copiedTexts = []
Object.defineProperty(globalThis, 'navigator', {
  value: { clipboard: { writeText: async (text) => { copiedTexts.push(text) } } },
  configurable: true,
})

globalThis.window = {
  api: {
    modelAuthSharingGetStatus: async (opts) => {
      calls.push({ method: 'modelAuthSharingGetStatus', opts })
      return { ok: true, value: currentSnapshot }
    },
    modelAuthSharingSendPayoutAddressCode: async (params) => {
      calls.push({ method: 'modelAuthSharingSendPayoutAddressCode', params })
      return sendPayoutCodeHandler(params)
    },
    modelAuthSharingSetPayoutAddress: async (params) => {
      calls.push({ method: 'modelAuthSharingSetPayoutAddress', params })
      return setPayoutAddressHandler(params)
    },
    modelAuthSharingRequestPayout: async (params) => {
      calls.push({ method: 'modelAuthSharingRequestPayout', params })
      return payoutHandler(params)
    },
    modelAuthSharingTransferToBalance: async (params) => {
      calls.push({ method: 'modelAuthSharingTransferToBalance', params })
      return transferHandler(params)
    },
    modelAuthSharingCreateGiftCard: async (params) => {
      calls.push({ method: 'modelAuthSharingCreateGiftCard', params })
      return createGiftCardHandler(params)
    },
    modelAuthSharingDeleteGiftCard: async (params) => {
      calls.push({ method: 'modelAuthSharingDeleteGiftCard', params })
      return deleteGiftCardHandler(params)
    },
    modelAuthSharingSaveGiftCardImage: async (params) => {
      calls.push({ method: 'modelAuthSharingSaveGiftCardImage', params })
      return saveGiftCardImageHandler(params)
    },
    modelAuthSharingCopyGiftCardImage: async (params) => {
      calls.push({ method: 'modelAuthSharingCopyGiftCardImage', params })
      return copyGiftCardImageHandler(params)
    },
    modelAuthFatiaoAiRedeemGiftCard: async (params) => {
      calls.push({ method: 'modelAuthFatiaoAiRedeemGiftCard', params })
      return { ok: true }
    },
    modelAuthOAuthOpenExternal: (url) => {
      calls.push({ method: 'modelAuthOAuthOpenExternal', url })
      return Promise.resolve({ ok: true })
    },
  },
}

const { t, MESSAGE_KEYS } = await import('../i18n/i18n.ts')
const { isSharingEligibleProvider } = await import('./quotaRingModel.ts')
const {
  GIFT_CARD_FACES,
  buildGiftCardRedeemUrl,
  buildGiftCardShareText,
  giftCardFaceGradient,
  maskGiftCardCode,
} = await import('./giftCardCanvas.ts')
const {
  FatiaoSharingModal,
  GIFT_CARD_DRAFT_PLACEHOLDER_CODE,
  classifyPayoutStatus,
  formatHistoryTimestamp,
  formatPayoutFailureNotice,
  formatGiftCardDraftAmount,
  formatPayoutStatus,
  formatUsdFromUnits,
  isValidBscAddress,
  isValidPayoutTxHash,
  normalizeChatgptDowngrade,
  normalizeProviderDisplayState,
  normalizeRuntimePolicyStatus,
  normalizeSharingSnapshot,
  normalizeVersionGate,
  parseUsdToUnits,
  pickVersionGateNotice,
  sharingMasterState,
  sharingProviderState,
  truncateHexId,
  unitsToInputUsd,
} = await import('./FatiaoSharingModal.tsx')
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
const textOf = (node) => (node ? texts(walk(node)).join('') : '')
const tick = () => new Promise((r) => setTimeout(r, 15))

let statusUpdates = []
let balanceChanges = 0
let closes = 0
function props(overrides = {}) {
  return {
    open: true,
    locale: 'en',
    status: currentSnapshot,
    onClose: () => { closes++ },
    onStatusUpdated: (s) => { statusUpdates.push(s) },
    onBalanceChanged: () => { balanceChanges++ },
    ...overrides,
  }
}
function render(p = props()) {
  Runtime.begin()
  return walk(FatiaoSharingModal(p))
}
async function mount(p = props()) {
  Runtime.reset()
  render(p)
  await Runtime.flush()
  await tick()
  return render(p)
}
const VALID_ADDR = BOUND_ADDR

try {
  // ── source guards ────────────────────────────────────────────────────────
  console.log('\n[1] source guards')
  const modalSrc = readFileSync(join(HERE, 'FatiaoSharingModal.tsx'), 'utf8')
  check('no Modal.confirm/info static call', !/Modal\.(confirm|info|success|error|warning)\s*\(/.test(modalSrc))
  check('no document keydown listener (antd owns Escape)', !/document\.addEventListener\s*\(\s*['"]keydown/.test(modalSrc))
  check('BSC address regex is anchored 0x + 40 hex', /\/\^0x\[0-9a-fA-F\]\{40\}\$\//.test(modalSrc))
  check('transfer submit is gated on the confirmation checkbox', /transferConfirmed/.test(modalSrc) && /data-ft-sharing-transfer-confirm="1"/.test(modalSrc))
  check('all modelAuthSharing* calls are typeof-guarded', (modalSrc.match(/typeof window\.api\.modelAuthSharing/g) ?? []).length >= 4, `count=${(modalSrc.match(/typeof window\.api\.modelAuthSharing/g) ?? []).length}`)
  check('send payout address code call is typeof-guarded', /typeof window\.api\.modelAuthSharingSendPayoutAddressCode/.test(modalSrc))

  // ── pure helpers ─────────────────────────────────────────────────────────
  console.log('\n[2] pure helpers')
  check('valid BSC address passes', isValidBscAddress(VALID_ADDR) === true)
  check('short address fails', isValidBscAddress('0xabc') === false)
  check('non-hex address fails', isValidBscAddress('0x' + 'g'.repeat(40)) === false)
  check('missing 0x prefix fails', isValidBscAddress('ab'.repeat(20)) === false)
  check('parseUsdToUnits parses whole+cents into 1e-8 BigInt', parseUsdToUnits('12.50') === 1250000000n && parseUsdToUnits('5') === 500000000n && parseUsdToUnits('0.01') === 1000000n)
  check('parseUsdToUnits parses 8-decimal backend strings exactly',
    parseUsdToUnits('12.34560000') === 1234560000n &&
    parseUsdToUnits('12.34000000') === 1234000000n &&
    parseUsdToUnits('5.00000000') === 500000000n &&
    parseUsdToUnits('0.00050000') === 50000n &&
    parseUsdToUnits('$0.00500000') === 500000n,
    String(parseUsdToUnits('12.34560000')))
  check('parseUsdToUnits rejects malformed or >8 decimals', parseUsdToUnits('1.234567891') === null && parseUsdToUnits('-1') === null && parseUsdToUnits('x') === null && parseUsdToUnits('1.') === null)
  check('unitsToInputUsd keeps exact decimals without >2dp trailing zeros',
    unitsToInputUsd(1234000000n) === '12.34' &&
    unitsToInputUsd(1234560000n) === '12.3456' &&
    unitsToInputUsd(1n) === '0.00000001' &&
    unitsToInputUsd(50000n) === '0.0005' &&
    unitsToInputUsd(1200000000n) === '12.00',
    [unitsToInputUsd(1234000000n), unitsToInputUsd(1234560000n), unitsToInputUsd(1n), unitsToInputUsd(50000n)].join('|'))
  check('formatUsdFromUnits formats exact 8-decimal units', formatUsdFromUnits(1234560000n) === '$12.3456' && formatUsdFromUnits(50000n) === '$0.0005')

  const norm = normalizeSharingSnapshot({ ok: true, value: baseSnapshot() })
  check('normalize unwraps {ok,value} to canonical DTO', norm !== null && norm.enabled === true && norm.state === 'on' && norm.fatiaoSignedIn === true && norm.desktopSharingEnabled === true && norm.earnings?.availableUsd === '12.34560000' && norm.earnings?.availableUnits === '1234560000' && norm.earnings?.minPayoutUnits === '500000000' && norm.earnings?.shareBps === 7000 && norm.providers.length === 2, JSON.stringify(norm?.earnings))
  check('normalize reads provider canonical fields', norm?.providers[0]?.displayName === 'Google Antigravity' && norm?.providers[0]?.signedIn === true && norm?.providers[0]?.state === 'on' && norm?.providers[0]?.paused === false && norm?.providers[0]?.matchedModelCount === 2 && norm?.providers[0]?.matchedModels?.[0] === 'm1')
  const autoPausedNorm = normalizeSharingSnapshot(baseSnapshot({
    providers: [{
      providerId: 'kimi-oauth', displayName: 'Kimi', signedIn: true, state: 'paused', paused: true,
      autoPauseReason: 'quota_exhausted', autoResumeAt: '2026-05-01T10:00:00.000Z',
    }],
  }))
  check('normalize preserves provider autoPauseReason alongside autoResumeAt',
    autoPausedNorm?.providers[0]?.autoPauseReason === 'quota_exhausted' &&
      autoPausedNorm?.providers[0]?.autoResumeAt === '2026-05-01T10:00:00.000Z',
    JSON.stringify(autoPausedNorm?.providers[0]))
  const autoPausedNoResume = normalizeSharingSnapshot(baseSnapshot({
    providers: [{ providerId: 'kimi-oauth', displayName: 'Kimi', signedIn: true, state: 'paused', paused: true, autoPauseReason: 'plan_expired' }],
  }))
  check('normalize leaves autoResumeAt absent when the host omits it',
    autoPausedNoResume?.providers[0]?.autoPauseReason === 'plan_expired' &&
      autoPausedNoResume?.providers[0]?.autoResumeAt === undefined,
    JSON.stringify(autoPausedNoResume?.providers[0]))
  check('normalize reads payout canonical fields (netUsd/failureReason/nullables)',
    norm?.payouts[0]?.netUsd === '5.82000000' && norm?.payouts[0]?.grossUsd === '6.00000000' && norm?.payouts[0]?.txHash === null && norm?.payouts[0]?.failureReason === null && norm?.payouts[0]?.completedAt === null &&
    norm?.payouts[1]?.failureReason === 'gas too low' && norm?.payouts[1]?.netUsd === '')
  check('normalize reads transfer canonical fields', norm?.transfers[0]?.amountUnits === '200000000' && norm?.transfers[0]?.amountUsd === '2.00000000')
  check('normalize preserves payoutAddress and payoutAddressUpdatedAt (including snake_case and null)',
    norm?.payoutAddress === BOUND_ADDR &&
      norm?.payoutAddressUpdatedAt === '2026-01-05T00:00:00.000Z' &&
      normalizeSharingSnapshot({ ...baseSnapshot(), payoutAddress: undefined, payoutAddressUpdatedAt: undefined, payout_address: NEW_ADDR, payout_address_updated_at: '2026-01-07T00:00:00.000Z' })?.payoutAddress === NEW_ADDR &&
      normalizeSharingSnapshot({ ...baseSnapshot(), payoutAddress: undefined, payoutAddressUpdatedAt: undefined, payout_address: NEW_ADDR, payout_address_updated_at: '2026-01-07T00:00:00.000Z' })?.payoutAddressUpdatedAt === '2026-01-07T00:00:00.000Z' &&
      normalizeSharingSnapshot(baseSnapshot({ payoutAddress: null, payoutAddressUpdatedAt: null }))?.payoutAddress === null,
    JSON.stringify({ a: norm?.payoutAddress, b: norm?.payoutAddressUpdatedAt }))
  check('normalize preserves boundEmail and emailBound (snake_case and derived)',
    norm?.boundEmail === 'owner@example.com' &&
      norm?.emailBound === true &&
      normalizeSharingSnapshot({ ...baseSnapshot(), boundEmail: undefined, emailBound: undefined, bound_email: 'snake@example.com', email_bound: false })?.boundEmail === 'snake@example.com' &&
      normalizeSharingSnapshot({ ...baseSnapshot(), boundEmail: undefined, emailBound: undefined, bound_email: 'snake@example.com', email_bound: false })?.emailBound === true &&
      normalizeSharingSnapshot({ ...baseSnapshot(), boundEmail: 'derived@example.com', emailBound: undefined })?.emailBound === true &&
      normalizeSharingSnapshot(baseSnapshot({ boundEmail: null, emailBound: false }))?.boundEmail === null &&
      normalizeSharingSnapshot(baseSnapshot({ boundEmail: null, emailBound: false }))?.emailBound === false,
    JSON.stringify({ boundEmail: norm?.boundEmail, emailBound: norm?.emailBound }))
  check('normalize preserves earnings: null', normalizeSharingSnapshot(baseSnapshot({ earnings: null }))?.earnings === null)
  check('normalize unwraps nested action response {value:{status,snapshot}} BEFORE direct value',
    normalizeSharingSnapshot({ ok: true, value: { transfer: { id: 't1' }, status: baseSnapshot({ enabled: false, state: 'paused' }) } })?.state === 'paused' &&
    normalizeSharingSnapshot({ ok: true, value: { status: baseSnapshot() } })?.enabled === true)
  check('normalize rejects action result without enabled boolean (so caller refreshes instead of overwriting)',
    normalizeSharingSnapshot({ ok: true, value: { transfer: { id: 't1' }, message: 'submitted' } }) === null)
  const bareNorm = normalizeSharingSnapshot(baseSnapshot({ enabled: false, state: 'paused' }))
  check('bare paused snapshot normalizes to paused', bareNorm?.state === 'paused' && bareNorm?.enabled === false && sharingMasterState(bareNorm) === 'paused')
  check('sharingMasterState reads state then falls back to enabled', sharingMasterState(norm) === 'on' && sharingMasterState(normalizeSharingSnapshot({ ...baseSnapshot(), state: undefined, enabled: false })) === 'paused')
  check('provider state: google-antigravity-acp on', sharingProviderState(norm, 'google-antigravity-acp') === 'on')
  check('provider state: paused provider paused', sharingProviderState(norm, 'omp-pass') === 'paused')
  check('provider state: unknown provider follows master on', sharingProviderState(norm, 'deepseek-oauth') === 'on')
  check('provider state: master off forces paused', sharingProviderState(bareNorm, 'google-antigravity-acp') === 'paused')
  check('normalizeProviderDisplayState recognizes all four provider states',
    normalizeProviderDisplayState('on', false) === 'on' &&
      normalizeProviderDisplayState('paused', true) === 'paused' &&
      normalizeProviderDisplayState('cooling_down', false) === 'cooling_down' &&
      normalizeProviderDisplayState('downgraded', false) === 'downgraded' &&
      normalizeProviderDisplayState('bogus', true) === 'on' &&
      normalizeProviderDisplayState(undefined, false) === 'paused')
  const standbyNorm = normalizeSharingSnapshot(baseSnapshot({
    providers: [
      { providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, state: 'cooling_down', paused: false },
      { providerId: 'kimi-oauth', displayName: 'Kimi', signedIn: true, state: 'downgraded', paused: false },
    ],
  }))
  check('normalizeSharingSnapshot preserves cooling_down and downgraded provider states',
    standbyNorm?.providers.find((p) => p.providerId === 'deepseek-oauth')?.state === 'cooling_down' &&
      standbyNorm?.providers.find((p) => p.providerId === 'kimi-oauth')?.state === 'downgraded' &&
      sharingProviderState(standbyNorm, 'deepseek-oauth') === 'cooling_down' &&
      sharingProviderState(standbyNorm, 'kimi-oauth') === 'downgraded',
    JSON.stringify(standbyNorm?.providers))

  // Per-model sharing selection normalization (#131).
  const modelsNorm = normalizeSharingSnapshot(baseSnapshot({
    providers: [{
      providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, state: 'on', paused: false,
      availableModels: [
        { id: 'm1', displayName: 'Model One', enabled: true },
        { id: 'm2', displayName: 'Model Two', enabled: false, coolingDown: true },
        { id: 'm3', enabled: true },
        null,
        { id: '' },
        { displayName: 'No Id' },
        'junk',
      ],
      excludedModels: [' m2 ', '', '   ', 'm4'],
    }],
  }))
  const modelsProvider = modelsNorm?.providers[0]
  check('normalize preserves availableModels shape, order, enabled/coolingDown and drops malformed entries',
    Array.isArray(modelsProvider?.availableModels) &&
      modelsProvider.availableModels.length === 3 &&
      modelsProvider.availableModels[0]?.id === 'm1' &&
      modelsProvider.availableModels[0]?.displayName === 'Model One' &&
      modelsProvider.availableModels[0]?.enabled === true &&
      modelsProvider.availableModels[0]?.coolingDown === undefined &&
      modelsProvider.availableModels[1]?.id === 'm2' &&
      modelsProvider.availableModels[1]?.displayName === 'Model Two' &&
      modelsProvider.availableModels[1]?.enabled === false &&
      modelsProvider.availableModels[1]?.coolingDown === true &&
      modelsProvider.availableModels[2]?.id === 'm3' &&
      modelsProvider.availableModels[2]?.displayName === undefined &&
      modelsProvider.availableModels[2]?.enabled === true &&
      modelsProvider.availableModels[2]?.coolingDown === undefined,
    JSON.stringify(modelsProvider?.availableModels))
  check('normalize preserves excludedModels as trimmed non-empty strings',
    Array.isArray(modelsProvider?.excludedModels) &&
      modelsProvider.excludedModels.length === 2 &&
      modelsProvider.excludedModels[0] === 'm2' &&
      modelsProvider.excludedModels[1] === 'm4',
    JSON.stringify(modelsProvider?.excludedModels))
  check('normalize omits availableModels/excludedModels for legacy snapshots and malformed values',
    norm?.providers[0]?.availableModels === undefined &&
      norm?.providers[0]?.excludedModels === undefined &&
      normalizeSharingSnapshot(baseSnapshot({
        providers: [{ providerId: 'kimi-oauth', displayName: 'Kimi', signedIn: true, state: 'on', paused: false, availableModels: 'bad', excludedModels: 42 }],
      }))?.providers[0]?.availableModels === undefined &&
      normalizeSharingSnapshot(baseSnapshot({
        providers: [{ providerId: 'kimi-oauth', displayName: 'Kimi', signedIn: true, state: 'on', paused: false, availableModels: 'bad', excludedModels: 42 }],
      }))?.providers[0]?.excludedModels === undefined,
    JSON.stringify(norm?.providers[0]))

  // ── i18n parity for sharing keys ─────────────────────────────────────────
  console.log('\n[3] i18n parity')
  const sharingKeys = [...MESSAGE_KEYS].filter((k) => k.startsWith('oauth.sharing.'))
  check('sharing keys registered in MESSAGE_KEYS', sharingKeys.length >= 30, `count=${sharingKeys.length}`)
  for (const loc of ['zh', 'en']) {
    const missing = sharingKeys.filter((k) => !t(loc, k) || t(loc, k) === k)
    check(`all sharing keys present in ${loc}`, missing.length === 0, missing.slice(0, 3).join(','))
  }
  check('zh status labels are exactly 开启/暂停/额度冷却中/降智中',
    t('zh', 'oauth.sharing.statusOn') === '开启' &&
      t('zh', 'oauth.sharing.statusPaused') === '暂停' &&
      t('zh', 'oauth.sharing.statusCoolingDown') === '额度冷却中' &&
      t('zh', 'oauth.sharing.statusDowngraded') === '降智中')
  check('en status labels are exactly On/Paused/Quota cooling down/Downgraded',
    t('en', 'oauth.sharing.statusOn') === 'On' &&
      t('en', 'oauth.sharing.statusPaused') === 'Paused' &&
      t('en', 'oauth.sharing.statusCoolingDown') === 'Quota cooling down' &&
      t('en', 'oauth.sharing.statusDowngraded') === 'Downgraded')
  for (const loc of ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']) {
    const packPath = join(HERE, '..', 'i18n', 'locales', `${loc}.json`)
    const pack = JSON.parse(readFileSync(packPath, 'utf8'))
    const missing = sharingKeys.filter((k) => !pack[k])
    check(`all sharing keys present in built-in ${loc} dictionary`, missing.length === 0, missing.slice(0, 3).join(','))
  }
  const zhHant = JSON.parse(readFileSync(join(HERE, '..', 'i18n', 'locales', 'zh-hant.json'), 'utf8'))
  check('zh-hant status labels are 開啟/暫停/額度冷卻中/降智中',
    zhHant['oauth.sharing.statusOn'] === '開啟' &&
      zhHant['oauth.sharing.statusPaused'] === '暫停' &&
      zhHant['oauth.sharing.statusCoolingDown'] === '額度冷卻中' &&
      zhHant['oauth.sharing.statusDowngraded'] === '降智中')
  const statusLabelExpectations = {
    ar: ['تهدئة الحصة', 'منخفض الجودة'],
    es: ['Cuota en enfriamiento', 'Degradado'],
    ja: ['クォータ冷却中', 'ダウングレード中'],
    ko: ['할당량 쿨다운 중', '다운그레이드됨'],
    ru: ['Ожидание квоты', 'Понижен'],
    vi: ['Hạn mức đang hồi', 'Đang bị hạ cấp'],
    'zh-hant': ['額度冷卻中', '降智中'],
  }
  for (const [loc, [cooling, downgraded]] of Object.entries(statusLabelExpectations)) {
    const packPath = join(HERE, '..', 'i18n', 'locales', `${loc}.json`)
    const pack = JSON.parse(readFileSync(packPath, 'utf8'))
    check(`built-in ${loc} status standby labels are exact`,
      pack['oauth.sharing.statusCoolingDown'] === cooling && pack['oauth.sharing.statusDowngraded'] === downgraded,
      JSON.stringify([pack['oauth.sharing.statusCoolingDown'], pack['oauth.sharing.statusDowngraded']]))
  }

  // ── withdraw tab ─────────────────────────────────────────────────────────
  console.log('\n[4] withdraw tab')
  currentSnapshot = baseSnapshot()
  statusUpdates = []; balanceChanges = 0; calls.length = 0
  let tree = await mount()
  check('renders a centered Modal', byProp(tree, 'data-ft-sharing-modal', '1').some((n) => n.type === 'modal' && n.props.centered === true))
  check('renders tabs withdraw+transfer', byProp(tree, 'data-ft-sharing-tab', 'withdraw').length === 1 && byProp(tree, 'data-ft-sharing-tab', 'transfer').length === 1)
  check('header shows available $12.3456', texts(tree).join(' ').includes('$12.3456'), texts(tree).join(' ').slice(0, 200))
  check('header shows settled + committed when > 0', texts(tree).join(' ').includes(t('en', 'oauth.sharing.pending')) && texts(tree).join(' ').includes(t('en', 'oauth.sharing.committed')))
  check('header shows share split 70%', texts(tree).join(' ').includes('70%'))
  check('sharing modal renders details link in en', byProp(tree, 'data-ft-sharing-modal-details-link', '1').length === 1 && texts(walk(byProp(tree, 'data-ft-sharing-modal-details-link', '1')[0])).join('') === t('en', 'oauth.sharing.viewDetails'), JSON.stringify(byProp(tree, 'data-ft-sharing-modal-details-link', '1').map(n => texts(walk(n)).join(''))))
  calls.length = 0
  byProp(tree, 'data-ft-sharing-modal-details-link', '1')[0].props.onClick()
  check('clicking modal details link opens en sharer-usage console', calls.some(c => c.method === 'modelAuthOAuthOpenExternal' && c.url === 'https://fatiaoai.com/console?tab=sharer-usage&lang=en'), JSON.stringify(calls))
  {
    const zhTree = render(props({ locale: 'zh' }))
    check('sharing modal renders details link in zh', byProp(zhTree, 'data-ft-sharing-modal-details-link', '1').length === 1 && texts(walk(byProp(zhTree, 'data-ft-sharing-modal-details-link', '1')[0])).join('') === t('zh', 'oauth.sharing.viewDetails'), JSON.stringify(byProp(zhTree, 'data-ft-sharing-modal-details-link', '1').map(n => texts(walk(n)).join(''))))
    calls.length = 0
    byProp(zhTree, 'data-ft-sharing-modal-details-link', '1')[0].props.onClick()
    check('clicking modal details link opens zh sharer-usage console', calls.some(c => c.method === 'modelAuthOAuthOpenExternal' && c.url === 'https://fatiaoai.com/console?tab=sharer-usage&lang=zh'), JSON.stringify(calls))
  }
  check('min payout hint shows $5.00', texts(tree).join(' ').includes('$5.00'))
  check('bsc enabled hint shown', texts(tree).join(' ').includes(t('en', 'oauth.sharing.bscEnabledHint')))
  check('payout submit disabled before valid input', byProp(tree, 'data-ft-sharing-payout-submit', '1')[0]?.props.disabled === true)
  const basePayoutText = texts(tree).join(' ')
  check('payout history lists existing payouts with truncated address (no full hex inline)',
    byProp(tree, 'data-ft-sharing-payout-history', '1').length === 1 &&
      !basePayoutText.includes('pay-1') &&
      !basePayoutText.includes('0x1111111111111111111111111111111111111111') &&
      basePayoutText.includes('0x1111…1111'),
    basePayoutText)
  check('payout history shows netUsd with grossUsd fallback and calm failure notice (no raw reason)',
    basePayoutText.includes('$5.82') &&
      basePayoutText.includes('$1.00') &&
      basePayoutText.includes(t('en', 'oauth.sharing.payoutFailureNotice')) &&
      !basePayoutText.includes('gas too low'),
    basePayoutText)
  // bound state: address input is absent, bound card shown with copy + Change
  check('bound state hides address input and renders bound-address card',
    byProp(tree, 'data-ft-sharing-payout-address', '1').length === 0 &&
      byProp(tree, 'data-ft-sharing-bound-address-card', '1').length === 1 &&
      byProp(tree, 'data-ft-sharing-bind-address-card', '1').length === 0,
    JSON.stringify({ inputs: byProp(tree, 'data-ft-sharing-payout-address', '1').length }))
  const boundValue = byProp(tree, 'data-ft-sharing-bound-address-value', '1')[0]
  check('bound address is truncated inline with full address title',
    textOf(boundValue) === truncateHexId(BOUND_ADDR) && boundValue?.props?.title === BOUND_ADDR,
    JSON.stringify({ text: textOf(boundValue), title: boundValue?.props?.title }))
  check('bound locked state shows NO email/OTP/send-code inputs',
    byProp(tree, 'data-ft-sharing-payout-email', '1').length === 0 &&
      byProp(tree, 'data-ft-sharing-payout-code', '1').length === 0 &&
      byProp(tree, 'data-ft-sharing-send-code', '1').length === 0 &&
      byProp(tree, 'data-ft-sharing-bind-address-submit', '1').length === 0)
  check('bound state shows copy and Change buttons', byProp(tree, 'data-ft-sharing-bound-address-copy', '1').length === 1 && byProp(tree, 'data-ft-sharing-edit-address', '1').length === 1)
  copiedTexts.length = 0
  byProp(tree, 'data-ft-sharing-bound-address-copy', '1')[0].props.onClick()
  await tick()
  tree = render()
  check('bound copy button copies full address', copiedTexts.includes(BOUND_ADDR), JSON.stringify(copiedTexts))
  // amount above available
  byProp(tree, 'data-ft-sharing-payout-amount', '1')[0].props.onChange({ target: { value: '999.00' } })
  tree = render()
  check('amount above available blocks submit', byProp(tree, 'data-ft-sharing-payout-submit', '1')[0]?.props.disabled === true && texts(tree).join(' ').includes('$12.3456'))
  // amount below min
  byProp(tree, 'data-ft-sharing-payout-amount', '1')[0].props.onChange({ target: { value: '1.00' } })
  tree = render()
  check('amount below min blocks submit', byProp(tree, 'data-ft-sharing-payout-submit', '1')[0]?.props.disabled === true)
  // max quick-fill then submit
  byProp(tree, 'data-ft-sharing-payout-max', '1')[0].props.onClick()
  tree = render()
  check('max button fills exact available amount', byProp(tree, 'data-ft-sharing-payout-amount', '1')[0].props.value === '12.3456', String(byProp(tree, 'data-ft-sharing-payout-amount', '1')[0]?.props.value))
  check('bound address + valid amount enables submit', byProp(tree, 'data-ft-sharing-payout-submit', '1')[0]?.props.disabled === false)
  payoutHandler = async () => ({
    ok: true,
    value: {
      payout: { id: 'pay-3' },
      status: baseSnapshot({
        earnings: { ...baseSnapshot().earnings, availableUsd: '0.00000000', availableUnits: '0' },
      }),
    },
  })
  byProp(tree, 'data-ft-sharing-payout-submit', '1')[0].props.onClick()
  await tick()
  tree = render()
  const payoutCall = calls.filter((c) => c.method === 'modelAuthSharingRequestPayout').at(-1)
  check('submit calls RequestPayout with bound address + amount + idempotencyKey without typing any address', payoutCall?.params?.destinationAddress === BOUND_ADDR && payoutCall?.params?.amountUsd === '12.3456' && typeof payoutCall?.params?.idempotencyKey === 'string' && payoutCall.params.idempotencyKey.length > 0, JSON.stringify(payoutCall?.params))
  check('withdraw success banner shows', texts(tree).join(' ').includes(t('en', 'oauth.sharing.withdrawSuccess')))
  check('withdraw success updates parent status from nested value.status', statusUpdates.length >= 1 && statusUpdates.at(-1)?.earnings?.availableUsd === '0.00000000' && statusUpdates.at(-1)?.enabled === true, JSON.stringify(statusUpdates.at(-1)))

  // ── bind-first flow: unbound state (emailBound: false) ──────────────────
  console.log('\n[4b] withdraw tab — unbound bind-first flow (emailBound: false)')
  currentSnapshot = baseSnapshot({ payoutAddress: null, payoutAddressUpdatedAt: null, boundEmail: null, emailBound: false })
  statusUpdates = []; calls.length = 0
  tree = await mount(props({ status: currentSnapshot }))
  check('unbound state renders bind guide card, not withdraw amount form',
    byProp(tree, 'data-ft-sharing-bind-address-card', '1').length === 1 &&
      texts(tree).join(' ').includes(t('en', 'oauth.sharing.bindAddressHint')) &&
      byProp(tree, 'data-ft-sharing-payout-address', '1').length === 1 &&
      byProp(tree, 'data-ft-sharing-payout-amount', '1').length === 0 &&
      byProp(tree, 'data-ft-sharing-payout-submit', '1').length === 0 &&
      byProp(tree, 'data-ft-sharing-bound-address-card', '1').length === 0,
    JSON.stringify({ bind: byProp(tree, 'data-ft-sharing-bind-address-card', '1').length, amount: byProp(tree, 'data-ft-sharing-payout-amount', '1').length }))
  check('unbound + emailBound=false shows email input and onboarding hint (no bound-email note)',
    byProp(tree, 'data-ft-sharing-payout-email', '1').length === 1 &&
      byProp(tree, 'data-ft-sharing-email-bind-hint', '1').length === 1 &&
      texts(tree).join(' ').includes(t('en', 'oauth.sharing.emailBindHint')) &&
      byProp(tree, 'data-ft-sharing-bound-email-note', '1').length === 0,
    texts(tree).join(' '))
  check('unbound + emailBound=false shows code input and send-code button',
    byProp(tree, 'data-ft-sharing-payout-code', '1').length === 1 &&
      byProp(tree, 'data-ft-sharing-send-code', '1').length === 1)
  check('bind submit disabled initially with empty inputs', byProp(tree, 'data-ft-sharing-bind-address-submit', '1')[0]?.props.disabled === true)
  byProp(tree, 'data-ft-sharing-payout-address', '1')[0].props.onChange({ target: { value: '0xzz' } })
  tree = render()
  check('invalid bind address shows inline error and blocks submit',
    byProp(tree, 'data-ft-sharing-address-error', '1').length === 1 &&
      texts(tree).join(' ').includes(t('en', 'oauth.sharing.addressInvalid')) &&
      byProp(tree, 'data-ft-sharing-bind-address-submit', '1')[0]?.props.disabled === true,
    texts(tree).join(' '))
  calls.length = 0
  byProp(tree, 'data-ft-sharing-bind-address-submit', '1')[0].props.onClick()
  await tick()
  check('invalid bind does not call set payout address API', !calls.some((c) => c.method === 'modelAuthSharingSetPayoutAddress'))
  byProp(tree, 'data-ft-sharing-payout-address', '1')[0].props.onChange({ target: { value: NEW_ADDR } })
  byProp(tree, 'data-ft-sharing-payout-email', '1')[0].props.onChange({ target: { value: 'not-an-email' } })
  tree = render()
  check('non-empty invalid email shows inline error and blocks code + submit',
    byProp(tree, 'data-ft-sharing-email-error', '1').length === 1 &&
      texts(tree).join(' ').includes(t('en', 'oauth.sharing.emailInvalid')) &&
      byProp(tree, 'data-ft-sharing-send-code', '1')[0]?.props.disabled === true &&
      byProp(tree, 'data-ft-sharing-bind-address-submit', '1')[0]?.props.disabled === true,
    texts(tree).join(' '))
  byProp(tree, 'data-ft-sharing-payout-email', '1')[0].props.onChange({ target: { value: '  new@example.com  ' } })
  tree = render()
  check('valid email clears inline error and enables send code while submit still needs OTP',
    byProp(tree, 'data-ft-sharing-email-error', '1').length === 0 &&
      byProp(tree, 'data-ft-sharing-send-code', '1')[0]?.props.disabled === false &&
      byProp(tree, 'data-ft-sharing-bind-address-submit', '1')[0]?.props.disabled === true)
  calls.length = 0; statusUpdates = []
  byProp(tree, 'data-ft-sharing-send-code', '1')[0].props.onClick()
  await tick()
  tree = render()
  const unboundCodeCall = calls.filter((c) => c.method === 'modelAuthSharingSendPayoutAddressCode').at(-1)
  check('send code calls modelAuthSharingSendPayoutAddressCode with email + destinationAddress',
    unboundCodeCall?.params?.email === 'new@example.com' &&
      unboundCodeCall?.params?.destinationAddress === NEW_ADDR,
    JSON.stringify(unboundCodeCall?.params))
  check('send code success shows code-sent notice with email and starts cooldown',
    texts(tree).join(' ').includes(t('en', 'oauth.sharing.codeSentNotice', { email: 'new@example.com' })) &&
      byProp(tree, 'data-ft-sharing-send-code', '1')[0]?.props.disabled === true &&
      textOf(byProp(tree, 'data-ft-sharing-send-code', '1')[0]) === t('en', 'oauth.sharing.resendCodeIn', { seconds: '45' }),
    JSON.stringify({ label: textOf(byProp(tree, 'data-ft-sharing-send-code', '1')[0]) }))
  byProp(tree, 'data-ft-sharing-payout-code', '1')[0].props.onChange({ target: { value: '123' } })
  tree = render()
  check('non-6-digit code keeps bind submit disabled', byProp(tree, 'data-ft-sharing-bind-address-submit', '1')[0]?.props.disabled === true)
  byProp(tree, 'data-ft-sharing-payout-code', '1')[0].props.onChange({ target: { value: '123456' } })
  tree = render()
  check('valid email + address + 6-digit code enables bind submit with combined label',
    byProp(tree, 'data-ft-sharing-bind-address-submit', '1')[0]?.props.disabled === false &&
      textOf(byProp(tree, 'data-ft-sharing-bind-address-submit', '1')[0]) === t('en', 'oauth.sharing.addressAndEmailBindSubmit'),
    textOf(byProp(tree, 'data-ft-sharing-bind-address-submit', '1')[0]))
  calls.length = 0; statusUpdates = []
  byProp(tree, 'data-ft-sharing-bind-address-submit', '1')[0].props.onClick()
  await tick()
  tree = render()
  const bindCall = calls.filter((c) => c.method === 'modelAuthSharingSetPayoutAddress').at(-1)
  check('bind submit calls modelAuthSharingSetPayoutAddress with address + code + email',
    bindCall?.params?.destinationAddress === NEW_ADDR &&
      bindCall?.params?.code === '123456' &&
      bindCall?.params?.email === 'new@example.com',
    JSON.stringify(bindCall?.params))
  check('bind with newly bound email updates parent status and shows combined email+address success banner',
    statusUpdates.at(-1)?.payoutAddress === NEW_ADDR &&
      statusUpdates.at(-1)?.boundEmail === 'new@example.com' &&
      statusUpdates.at(-1)?.emailBound === true &&
      texts(tree).join(' ').includes(t('en', 'oauth.sharing.addressAndEmailBindSuccess')),
    JSON.stringify({ status: statusUpdates.at(-1)?.payoutAddress, text: texts(tree).join(' ') }))
  tree = render(props({ status: statusUpdates.at(-1) ?? currentSnapshot }))
  check('after bind, modal transitions to bound locked state with no email/code inputs',
    byProp(tree, 'data-ft-sharing-bind-address-card', '1').length === 0 &&
      byProp(tree, 'data-ft-sharing-bound-address-card', '1').length === 1 &&
      byProp(tree, 'data-ft-sharing-payout-address', '1').length === 0 &&
      byProp(tree, 'data-ft-sharing-payout-email', '1').length === 0 &&
      byProp(tree, 'data-ft-sharing-payout-code', '1').length === 0 &&
      byProp(tree, 'data-ft-sharing-send-code', '1').length === 0 &&
      byProp(tree, 'data-ft-sharing-payout-amount', '1').length === 1,
    texts(tree).join(' '))

  // ── unbound state with bound email (emailBound: true) ───────────────────
  console.log('\n[4c] withdraw tab — unbound bind-first flow (emailBound: true)')
  currentSnapshot = baseSnapshot({ payoutAddress: null, payoutAddressUpdatedAt: null, boundEmail: 'owner@example.com', emailBound: true })
  statusUpdates = []; calls.length = 0
  tree = await mount(props({ status: currentSnapshot }))
  check('unbound + emailBound=true hides email input, shows read-only bound email note',
    byProp(tree, 'data-ft-sharing-bind-address-card', '1').length === 1 &&
      byProp(tree, 'data-ft-sharing-payout-email', '1').length === 0 &&
      byProp(tree, 'data-ft-sharing-email-bind-hint', '1').length === 0 &&
      byProp(tree, 'data-ft-sharing-bound-email-note', '1').length === 1 &&
      texts(walk(byProp(tree, 'data-ft-sharing-bound-email-note', '1')[0])).join('') === t('en', 'oauth.sharing.boundEmailNote', { email: 'owner@example.com' }),
    texts(tree).join(' '))
  byProp(tree, 'data-ft-sharing-payout-address', '1')[0].props.onChange({ target: { value: '0xzz' } })
  tree = render()
  check('invalid address blocks send code and submit in emailBound=true flow',
    byProp(tree, 'data-ft-sharing-address-error', '1').length === 1 &&
      byProp(tree, 'data-ft-sharing-send-code', '1')[0]?.props.disabled === true &&
      byProp(tree, 'data-ft-sharing-bind-address-submit', '1')[0]?.props.disabled === true)
  byProp(tree, 'data-ft-sharing-payout-address', '1')[0].props.onChange({ target: { value: '  ' + NEW_ADDR + '  ' } })
  tree = render()
  check('valid address enables send code; submit still requires OTP',
    byProp(tree, 'data-ft-sharing-send-code', '1')[0]?.props.disabled === false &&
      byProp(tree, 'data-ft-sharing-bind-address-submit', '1')[0]?.props.disabled === true)
  calls.length = 0; statusUpdates = []
  byProp(tree, 'data-ft-sharing-send-code', '1')[0].props.onClick()
  await tick()
  tree = render()
  const boundEmailCodeCall = calls.filter((c) => c.method === 'modelAuthSharingSendPayoutAddressCode').at(-1)
  check('send code calls modelAuthSharingSendPayoutAddressCode without email field',
    boundEmailCodeCall?.params?.destinationAddress === NEW_ADDR &&
      !Object.prototype.hasOwnProperty.call(boundEmailCodeCall?.params ?? {}, 'email'),
    JSON.stringify(boundEmailCodeCall?.params))
  check('send code success shows notice for bound email',
    texts(tree).join(' ').includes(t('en', 'oauth.sharing.codeSentNotice', { email: 'owner@example.com' })))
  byProp(tree, 'data-ft-sharing-payout-code', '1')[0].props.onChange({ target: { value: '123456' } })
  tree = render()
  check('bound-email unbound submit enables with verify & bind address label',
    byProp(tree, 'data-ft-sharing-bind-address-submit', '1')[0]?.props.disabled === false &&
      textOf(byProp(tree, 'data-ft-sharing-bind-address-submit', '1')[0]) === t('en', 'oauth.sharing.bindAddressSubmit'),
    textOf(byProp(tree, 'data-ft-sharing-bind-address-submit', '1')[0]))
  calls.length = 0; statusUpdates = []
  byProp(tree, 'data-ft-sharing-bind-address-submit', '1')[0].props.onClick()
  await tick()
  tree = render()
  const bindCallBoundEmail = calls.filter((c) => c.method === 'modelAuthSharingSetPayoutAddress').at(-1)
  check('bound-email bind submit calls modelAuthSharingSetPayoutAddress with address + code only',
    bindCallBoundEmail?.params?.destinationAddress === NEW_ADDR &&
      bindCallBoundEmail?.params?.code === '123456' &&
      !Object.prototype.hasOwnProperty.call(bindCallBoundEmail?.params ?? {}, 'email'),
    JSON.stringify(bindCallBoundEmail?.params))
  check('bound-email bind success updates parent status and shows address-bind success banner',
    statusUpdates.at(-1)?.payoutAddress === NEW_ADDR &&
      statusUpdates.at(-1)?.boundEmail === 'owner@example.com' &&
      texts(tree).join(' ').includes(t('en', 'oauth.sharing.addressBindSuccess')),
    texts(tree).join(' '))

  // ── edit bound address flow ──────────────────────────────────────────────
  console.log('\n[4d] withdraw tab — edit bound address flow')
  currentSnapshot = baseSnapshot()
  statusUpdates = []; calls.length = 0
  tree = await mount()
  byProp(tree, 'data-ft-sharing-edit-address', '1')[0].props.onClick()
  tree = render()
  check('clicking Change opens edit card pre-filled with current address and hides withdraw form',
    byProp(tree, 'data-ft-sharing-edit-address-card', '1').length === 1 &&
      byProp(tree, 'data-ft-sharing-payout-address', '1')[0]?.props.value === BOUND_ADDR &&
      byProp(tree, 'data-ft-sharing-payout-amount', '1').length === 0 &&
      byProp(tree, 'data-ft-sharing-payout-submit', '1').length === 0 &&
      texts(tree).join(' ').includes(t('en', 'oauth.sharing.editAddressHint')),
    JSON.stringify({ input: byProp(tree, 'data-ft-sharing-payout-address', '1')[0]?.props.value }))
  check('edit card shows bound-email read-only note and no email input, plus OTP fields',
    byProp(tree, 'data-ft-sharing-bound-email-note', '1').length === 1 &&
      byProp(tree, 'data-ft-sharing-payout-email', '1').length === 0 &&
      byProp(tree, 'data-ft-sharing-payout-code', '1').length === 1 &&
      byProp(tree, 'data-ft-sharing-send-code', '1').length === 1,
    texts(tree).join(' '))
  check('unchanged address keeps Save disabled', byProp(tree, 'data-ft-sharing-bind-address-submit', '1')[0]?.props.disabled === true)
  byProp(tree, 'data-ft-sharing-payout-address', '1')[0].props.onChange({ target: { value: BOUND_ADDR.toLowerCase() } })
  tree = render()
  check('case-only unchanged address still keeps Save disabled', byProp(tree, 'data-ft-sharing-bind-address-submit', '1')[0]?.props.disabled === true)
  byProp(tree, 'data-ft-sharing-payout-code', '1')[0].props.onChange({ target: { value: '123456' } })
  byProp(tree, 'data-ft-sharing-payout-address', '1')[0].props.onChange({ target: { value: '0xzz' } })
  tree = render()
  check('invalid edited address shows error and keeps Save disabled even with code entered',
    byProp(tree, 'data-ft-sharing-address-error', '1').length === 1 &&
      byProp(tree, 'data-ft-sharing-bind-address-submit', '1')[0]?.props.disabled === true)
  byProp(tree, 'data-ft-sharing-payout-address', '1')[0].props.onChange({ target: { value: NEW_ADDR } })
  tree = render()
  check('new valid edited address + code enables Save with save label',
    byProp(tree, 'data-ft-sharing-bind-address-submit', '1')[0]?.props.disabled === false &&
      textOf(byProp(tree, 'data-ft-sharing-bind-address-submit', '1')[0]) === t('en', 'oauth.sharing.saveAddress'),
    textOf(byProp(tree, 'data-ft-sharing-bind-address-submit', '1')[0]))
  calls.length = 0
  byProp(tree, 'data-ft-sharing-send-code', '1')[0].props.onClick()
  await tick()
  tree = render()
  const editCodeCall = calls.filter((c) => c.method === 'modelAuthSharingSendPayoutAddressCode').at(-1)
  check('editing bound address send code targets bound email (no email field) + destinationAddress',
    editCodeCall?.params?.destinationAddress === NEW_ADDR &&
      !Object.prototype.hasOwnProperty.call(editCodeCall?.params ?? {}, 'email') &&
      byProp(tree, 'data-ft-sharing-send-code', '1')[0]?.props.disabled === true,
    JSON.stringify(editCodeCall?.params))
  calls.length = 0
  byProp(tree, 'data-ft-sharing-cancel-edit-address', '1')[0].props.onClick()
  tree = render()
  check('Cancel returns to locked bound state without calling API',
    byProp(tree, 'data-ft-sharing-edit-address-card', '1').length === 0 &&
      byProp(tree, 'data-ft-sharing-bound-address-card', '1').length === 1 &&
      byProp(tree, 'data-ft-sharing-payout-address', '1').length === 0 &&
      byProp(tree, 'data-ft-sharing-payout-amount', '1').length === 1 &&
      !calls.some((c) => c.method === 'modelAuthSharingSetPayoutAddress'),
    JSON.stringify(calls))
  byProp(tree, 'data-ft-sharing-edit-address', '1')[0].props.onClick()
  tree = render()
  check('reopening edit after cancel resets OTP and cooldown cleanly',
    byProp(tree, 'data-ft-sharing-payout-code', '1')[0]?.props.value === '' &&
      byProp(tree, 'data-ft-sharing-send-code', '1')[0]?.props.disabled === false &&
      textOf(byProp(tree, 'data-ft-sharing-send-code', '1')[0]) === t('en', 'oauth.sharing.sendCode'),
    JSON.stringify({ code: byProp(tree, 'data-ft-sharing-payout-code', '1')[0]?.props.value, label: textOf(byProp(tree, 'data-ft-sharing-send-code', '1')[0]) }))
  byProp(tree, 'data-ft-sharing-payout-address', '1')[0].props.onChange({ target: { value: NEW_ADDR } })
  tree = render()
  calls.length = 0
  byProp(tree, 'data-ft-sharing-send-code', '1')[0].props.onClick()
  await tick()
  tree = render()
  byProp(tree, 'data-ft-sharing-payout-code', '1')[0].props.onChange({ target: { value: '654321' } })
  tree = render()
  calls.length = 0; statusUpdates = []
  byProp(tree, 'data-ft-sharing-bind-address-submit', '1')[0].props.onClick()
  await tick()
  const editCall = calls.filter((c) => c.method === 'modelAuthSharingSetPayoutAddress').at(-1)
  check('Save calls modelAuthSharingSetPayoutAddress with new address + code only',
    editCall?.params?.destinationAddress === NEW_ADDR &&
      editCall?.params?.code === '654321' &&
      !Object.prototype.hasOwnProperty.call(editCall?.params ?? {}, 'email'),
    JSON.stringify(editCall?.params))
  check('edit save success updates parent status with new bound address',
    statusUpdates.at(-1)?.payoutAddress === NEW_ADDR, JSON.stringify(statusUpdates.at(-1)?.payoutAddress))
  tree = render(props({ status: statusUpdates.at(-1) ?? currentSnapshot }))
  check('after save, modal returns to locked state showing new bound address + update success banner',
    byProp(tree, 'data-ft-sharing-edit-address-card', '1').length === 0 &&
      byProp(tree, 'data-ft-sharing-bound-address-card', '1').length === 1 &&
      byProp(tree, 'data-ft-sharing-payout-address', '1').length === 0 &&
      byProp(tree, 'data-ft-sharing-payout-email', '1').length === 0 &&
      byProp(tree, 'data-ft-sharing-payout-code', '1').length === 0 &&
      textOf(byProp(tree, 'data-ft-sharing-bound-address-value', '1')[0]) === truncateHexId(NEW_ADDR) &&
      texts(tree).join(' ').includes(t('en', 'oauth.sharing.addressUpdateSuccess')),
    texts(tree).join(' '))

  // bsc disabled
  console.log('\n[5] bsc disabled')
  currentSnapshot = baseSnapshot({ earnings: { ...baseSnapshot().earnings, bscPayoutsEnabled: false } })
  tree = await mount(props({ status: currentSnapshot }))
  check('bsc disabled hint shown', texts(tree).join(' ').includes(t('en', 'oauth.sharing.bscDisabledHint')))
  byProp(tree, 'data-ft-sharing-payout-amount', '1')[0].props.onChange({ target: { value: '6.00' } })
  tree = render()
  check('bsc disabled keeps submit disabled even when otherwise valid', byProp(tree, 'data-ft-sharing-payout-submit', '1')[0]?.props.disabled === true)

  // ── transfer tab (irreversible) ──────────────────────────────────────────
  console.log('\n[6] transfer tab — irreversible gating')
  currentSnapshot = baseSnapshot()
  statusUpdates = []; balanceChanges = 0; calls.length = 0
  transferHandler = async () => ({
    ok: true,
    value: {
      transfer: { id: 'tx-2' },
      status: baseSnapshot({
        earnings: { ...baseSnapshot().earnings, availableUsd: '7.50000000', availableUnits: '750000000' },
        transfers: [{ id: 'tx-2', amountUnits: '500000000', amountUsd: '5.00000000', createdAt: '2026-01-03' }],
      }),
    },
  })
  tree = await mount()
  byProp(tree, 'data-ft-sharing-tab', 'transfer')[0].props.onClick()
  tree = render()
  check('transfer warning is prominent', byProp(tree, 'data-ft-sharing-transfer-warning', '1').length === 1 && texts(tree).join(' ').includes(t('en', 'oauth.sharing.transferWarning')))
  check('transfer submit disabled initially', byProp(tree, 'data-ft-sharing-transfer-submit', '1')[0]?.props.disabled === true)
  // valid amount but NOT confirmed → still disabled
  byProp(tree, 'data-ft-sharing-transfer-amount', '1')[0].props.onChange({ target: { value: '5.00' } })
  tree = render()
  check('valid amount without confirmation stays disabled', byProp(tree, 'data-ft-sharing-transfer-submit', '1')[0]?.props.disabled === true)
  // confirmed but amount above available → still disabled
  byProp(tree, 'data-ft-sharing-transfer-confirm', '1')[0].props.onChange({ target: { checked: true } })
  byProp(tree, 'data-ft-sharing-transfer-amount', '1')[0].props.onChange({ target: { value: '999.00' } })
  tree = render()
  check('confirmed but amount > available stays disabled', byProp(tree, 'data-ft-sharing-transfer-submit', '1')[0]?.props.disabled === true)
  // confirmed + valid → enabled, then submit
  byProp(tree, 'data-ft-sharing-transfer-amount', '1')[0].props.onChange({ target: { value: '5.00' } })
  tree = render()
  check('confirmed + valid amount enables submit', byProp(tree, 'data-ft-sharing-transfer-submit', '1')[0]?.props.disabled === false)
  byProp(tree, 'data-ft-sharing-transfer-submit', '1')[0].props.onClick()
  await tick()
  tree = render(props({ status: statusUpdates.at(-1) ?? currentSnapshot }))
  const transferCall = calls.filter((c) => c.method === 'modelAuthSharingTransferToBalance').at(-1)
  check('submit calls TransferToBalance with amount+idempotencyKey', transferCall?.params?.amountUsd === '5.00' && typeof transferCall?.params?.idempotencyKey === 'string' && transferCall.params.idempotencyKey.length > 0, JSON.stringify(transferCall?.params))
  check('transfer success updates parent status from nested value.status', statusUpdates.length >= 1 && statusUpdates.at(-1)?.earnings?.availableUsd === '7.50000000' && statusUpdates.at(-1)?.earnings?.availableUnits === '750000000', JSON.stringify(statusUpdates.at(-1)?.earnings))
  check('transfer success notifies balance changed', balanceChanges === 1, `balanceChanges=${balanceChanges}`)
  check('transfer amount+checkbox reset after success', byProp(tree, 'data-ft-sharing-transfer-amount', '1')[0]?.props.value === '' && byProp(tree, 'data-ft-sharing-transfer-confirm', '1')[0]?.props.checked === false, JSON.stringify([byProp(tree, 'data-ft-sharing-transfer-amount', '1')[0]?.props.value, byProp(tree, 'data-ft-sharing-transfer-confirm', '1')[0]?.props.checked]))
  check('transfer success banner shows', texts(tree).join(' ').includes(t('en', 'oauth.sharing.transferSuccess')))
  check('transfer history renders updated rows with exact amount', byProp(tree, 'data-ft-sharing-transfer-history', '1').length === 1 && texts(tree).join(' ').includes('2026-01-03') && texts(tree).join(' ').includes('$5.00'))

  // max quick-fill on transfer
  console.log('\n[7] transfer max fill')
  currentSnapshot = baseSnapshot()
  tree = await mount()
  byProp(tree, 'data-ft-sharing-tab', 'transfer')[0].props.onClick()
  tree = render()
  byProp(tree, 'data-ft-sharing-transfer-max', '1')[0].props.onClick()
  tree = render()
  check('transfer max fills exact available amount', byProp(tree, 'data-ft-sharing-transfer-amount', '1')[0]?.props.value === '12.3456', String(byProp(tree, 'data-ft-sharing-transfer-amount', '1')[0]?.props.value))

  // ── 8-decimal precision regressions ──────────────────────────────────────
  console.log('\n[8] 8-decimal precision regressions')
  currentSnapshot = baseSnapshot({
    earnings: { ...baseSnapshot().earnings, availableUsd: '12.34000000', availableUnits: '1234000000' },
  })
  statusUpdates = []; calls.length = 0
  tree = await mount()
  byProp(tree, 'data-ft-sharing-payout-amount', '1')[0].props.onChange({ target: { value: '12.34000000' } })
  tree = render()
  check('16: "12.34000000" is valid and enables withdraw submit (no collapse to 0)', byProp(tree, 'data-ft-sharing-payout-submit', '1')[0]?.props.disabled === false)
  payoutHandler = async () => ({ ok: true, value: { status: baseSnapshot() } })
  byProp(tree, 'data-ft-sharing-payout-submit', '1')[0].props.onClick()
  await tick()
  const exactPayoutCall = calls.filter((c) => c.method === 'modelAuthSharingRequestPayout').at(-1)
  check('16b: withdraw submits exact validated "12.34000000" string', exactPayoutCall?.params?.amountUsd === '12.34000000', JSON.stringify(exactPayoutCall?.params))

  currentSnapshot = baseSnapshot()
  calls.length = 0
  tree = await mount()
  byProp(tree, 'data-ft-sharing-tab', 'transfer')[0].props.onClick()
  tree = render()
  byProp(tree, 'data-ft-sharing-transfer-amount', '1')[0].props.onChange({ target: { value: '0.00050000' } })
  byProp(tree, 'data-ft-sharing-transfer-confirm', '1')[0].props.onChange({ target: { checked: true } })
  tree = render()
  check('17: sub-cent "0.00050000" is valid and enables transfer submit', byProp(tree, 'data-ft-sharing-transfer-submit', '1')[0]?.props.disabled === false)
  transferHandler = async () => ({ ok: true, value: { status: baseSnapshot() } })
  byProp(tree, 'data-ft-sharing-transfer-submit', '1')[0].props.onClick()
  await tick()
  const exactTransferCall = calls.filter((c) => c.method === 'modelAuthSharingTransferToBalance').at(-1)
  check('17b: transfer submits exact validated "0.00050000" string', exactTransferCall?.params?.amountUsd === '0.00050000', JSON.stringify(exactTransferCall?.params))

  // ── null earnings safety ─────────────────────────────────────────────────
  console.log('\n[9] earnings: null safety')
  currentSnapshot = baseSnapshot({ earnings: null })
  statusUpdates = []
  tree = await mount()
  check('earnings: null renders modal without throwing and shows $0.00',
    byProp(tree, 'data-ft-sharing-payout-submit', '1').length === 1 && texts(tree).join(' ').includes('$0.00'))
  byProp(tree, 'data-ft-sharing-payout-amount', '1')[0].props.onChange({ target: { value: '1.00' } })
  tree = render()
  check('earnings: null keeps withdraw submit disabled', byProp(tree, 'data-ft-sharing-payout-submit', '1')[0]?.props.disabled === true)

  // ── polish regressions (QA) ───────────────────────────────────────────────
  console.log('\n[10] sharing modal polish regressions')
  const formattedIso = formatHistoryTimestamp('2026-12-19T08:17:54.310726Z', 'en')
  check('formatHistoryTimestamp formats ISO timestamps without raw time component',
    formattedIso.length > 0 && formattedIso !== '2026-12-19T08:17:54.310726Z' && !formattedIso.includes('T08:17:54.310726Z') && !formattedIso.includes('310726Z'),
    formattedIso)
  check('formatHistoryTimestamp leaves date-only strings intact', formatHistoryTimestamp('2026-01-01', 'en') === '2026-01-01', formatHistoryTimestamp('2026-01-01', 'en'))
  const appCssSrc = readFileSync(join(HERE, '..', 'App.css'), 'utf8')
  const activeTabBlock = appCssSrc.match(/\.ft-sharing-tab--active\s*\{([^}]+)\}/)?.[1] ?? ''
  check('.ft-sharing-tab--active uses solid var(--ft-accent) background (not muted)',
    /background\s*:\s*var\(--ft-accent\)\s*;/.test(activeTabBlock) && !/--ft-accent-muted/.test(activeTabBlock),
    activeTabBlock)

  currentSnapshot = baseSnapshot({
    earnings: { ...baseSnapshot().earnings, settledUsd: '12.34560000', committedUsd: '0.00000000', availableUsd: '12.34560000', availableUnits: '1234560000' },
  })
  tree = await mount()
  const settledLabel = t('en', 'oauth.sharing.pending')
  check('duplicate settled row hidden when committedUsd is 0 and settled equals available',
    !texts(tree).join(' ').includes(settledLabel) && !texts(tree).join(' ').includes(t('en', 'oauth.sharing.committed')),
    texts(tree).join(' '))

  // ── Lane D: normalized limits / downgrade fields + modal scope ─────────────
  console.log('\n[11] Lane D — normalized limits/downgrade and no limits UI in modal')
  check('normalizeSharingSnapshot defaults google-antigravity-acp maxConcurrency=5 and maxRpm=30 when absent',
    norm?.providers[0]?.providerId === 'google-antigravity-acp' && norm?.providers[0]?.maxConcurrency === 5 && norm?.providers[0]?.maxRpm === 30,
    JSON.stringify({ providerId: norm?.providers[0]?.providerId, maxConcurrency: norm?.providers[0]?.maxConcurrency, maxRpm: norm?.providers[0]?.maxRpm }))
  const nonAntigravityDefaults = normalizeSharingSnapshot(baseSnapshot({
    providers: [
      { providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, state: 'on', paused: false },
      { providerId: 'omp-pass', displayName: 'OMP Pass', signedIn: true, state: 'on', paused: false },
      { providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, state: 'on', paused: false },
    ],
  }))
  check('normalizeSharingSnapshot defaults deepseek-oauth to 500/2000 and other providers to 3/20 when absent (#90)',
    nonAntigravityDefaults?.providers[0]?.providerId === 'deepseek-oauth'
      && nonAntigravityDefaults?.providers[0]?.maxConcurrency === 500
      && nonAntigravityDefaults?.providers[0]?.maxRpm === 2000
      && nonAntigravityDefaults?.providers[0]?.maxConcurrencyLimit === 500
      && nonAntigravityDefaults?.providers[0]?.maxRpmLimit === 2000
      && nonAntigravityDefaults?.providers.slice(1).every((p) => p.maxConcurrency === 3 && p.maxRpm === 20 && p.maxConcurrencyLimit === 16 && p.maxRpmLimit === 120) === true
      && nonAntigravityDefaults?.providers.map((p) => p.providerId).join(',') === 'deepseek-oauth,omp-pass,chatgpt-api',
    JSON.stringify(nonAntigravityDefaults?.providers.map((p) => ({ providerId: p.providerId, maxConcurrency: p.maxConcurrency, maxRpm: p.maxRpm, maxConcurrencyLimit: p.maxConcurrencyLimit, maxRpmLimit: p.maxRpmLimit }))))

  const providerDowngrade = {
    downgraded: true,
    requestedModel: 'gpt-6.3-astra',
    actualModel: 'gpt-5.6-luna',
    reason: 'engine_id_mismatch',
    source: 'probe',
    lastAutoProbeAt: '2026-02-01T00:04:00.000Z',
    probeCooldownUntil: '2026-02-01T00:05:00.000Z',
  }
  const limitsNorm = normalizeSharingSnapshot(baseSnapshot({
    chatgptDowngrade: providerDowngrade,
    providers: [
      {
        providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, state: 'paused', paused: true,
        matchedModelCount: 1, matchedModels: ['gpt-5.6-luna'],
        maxConcurrency: 5, maxRpm: 42, autoPauseReason: 'downgrade',
        downgrade: providerDowngrade,
      },
      {
        providerId: 'omp-pass', displayName: 'OMP Pass', signedIn: true, state: 'on', paused: false,
        matchedModelCount: 1, matchedModels: ['c1'],
      },
    ],
  }))
  const chatgptNorm = limitsNorm?.providers.find((p) => p.providerId === 'chatgpt-api')
  check('normalizeSharingSnapshot preserves custom maxConcurrency/maxRpm',
    chatgptNorm?.maxConcurrency === 5 && chatgptNorm?.maxRpm === 42,
    JSON.stringify({ maxConcurrency: chatgptNorm?.maxConcurrency, maxRpm: chatgptNorm?.maxRpm }))
  check('normalizeSharingSnapshot preserves per-provider autoPauseReason',
    chatgptNorm?.autoPauseReason === 'downgrade', JSON.stringify(chatgptNorm?.autoPauseReason))
  check('normalizeSharingSnapshot preserves per-provider downgrade details',
    chatgptNorm?.downgrade?.downgraded === true
      && chatgptNorm?.downgrade?.requestedModel === 'gpt-6.3-astra'
      && chatgptNorm?.downgrade?.actualModel === 'gpt-5.6-luna'
      && chatgptNorm?.downgrade?.reason === 'engine_id_mismatch'
      && chatgptNorm?.downgrade?.lastAutoProbeAt === '2026-02-01T00:04:00.000Z'
      && chatgptNorm?.downgrade?.probeCooldownUntil === '2026-02-01T00:05:00.000Z',
    JSON.stringify(chatgptNorm?.downgrade))
  check('normalizeSharingSnapshot preserves top-level chatgptDowngrade',
    limitsNorm?.chatgptDowngrade?.downgraded === true
      && limitsNorm?.chatgptDowngrade?.requestedModel === 'gpt-6.3-astra'
      && limitsNorm?.chatgptDowngrade?.actualModel === 'gpt-5.6-luna'
      && limitsNorm?.chatgptDowngrade?.reason === 'engine_id_mismatch'
      && limitsNorm?.chatgptDowngrade?.lastAutoProbeAt === '2026-02-01T00:04:00.000Z',
    JSON.stringify(limitsNorm?.chatgptDowngrade))
  check('normalizeChatgptDowngrade preserves lastAutoProbeAt',
    normalizeChatgptDowngrade(providerDowngrade)?.lastAutoProbeAt === '2026-02-01T00:04:00.000Z',
    JSON.stringify(normalizeChatgptDowngrade(providerDowngrade)))

  const downgradedActiveMaster = normalizeSharingSnapshot(baseSnapshot({
    enabled: true,
    state: 'on',
    providers: [
      {
        providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, paused: false, state: 'on',
        matchedModelCount: 1, matchedModels: ['gpt-5.6-luna'], downgrade: { downgraded: true },
      },
    ],
  }))
  check('sharingProviderState returns downgraded for downgraded chatgpt-api when master is on and not paused',
    sharingProviderState(downgradedActiveMaster, 'chatgpt-api') === 'downgraded',
    sharingProviderState(downgradedActiveMaster, 'chatgpt-api'))
  const downgradedTopLevel = normalizeSharingSnapshot(baseSnapshot({
    enabled: true,
    state: 'on',
    chatgptDowngrade: { downgraded: true, actualModel: 'gpt-5.6-luna' },
    providers: [
      { providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, paused: false, state: 'on' },
    ],
  }))
  check('sharingProviderState returns downgraded for top-level chatgptDowngrade too',
    sharingProviderState(downgradedTopLevel, 'chatgpt-api') === 'downgraded',
    sharingProviderState(downgradedTopLevel, 'chatgpt-api'))
  const downgradedManualPause = normalizeSharingSnapshot(baseSnapshot({
    enabled: true,
    state: 'on',
    providers: [
      {
        providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, paused: true, state: 'downgraded',
        matchedModelCount: 1, matchedModels: ['gpt-5.6-luna'], downgrade: { downgraded: true },
      },
    ],
  }))
  check('sharingProviderState keeps manually paused downgraded chatgpt-api as paused',
    sharingProviderState(downgradedManualPause, 'chatgpt-api') === 'paused',
    sharingProviderState(downgradedManualPause, 'chatgpt-api'))
  const downgradedMasterOff = normalizeSharingSnapshot(baseSnapshot({
    enabled: false,
    state: 'paused',
    providers: [
      {
        providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, paused: false, state: 'downgraded',
        matchedModelCount: 1, matchedModels: ['gpt-5.6-luna'], downgrade: { downgraded: true },
      },
    ],
  }))
  check('sharingProviderState keeps downgraded chatgpt-api paused when master is off',
    sharingProviderState(downgradedMasterOff, 'chatgpt-api') === 'paused',
    sharingProviderState(downgradedMasterOff, 'chatgpt-api'))
  const allOnMaster = normalizeSharingSnapshot(baseSnapshot({ enabled: true, state: 'on' }))
  check('sharingProviderState forces paused for non-eligible nous-portal and github-copilot',
    sharingProviderState(allOnMaster, 'nous-portal') === 'paused'
      && sharingProviderState(allOnMaster, 'github-copilot') === 'paused',
    JSON.stringify({
      nous: sharingProviderState(allOnMaster, 'nous-portal'),
      github: sharingProviderState(allOnMaster, 'github-copilot'),
    }))
  for (const id of ['grok-oauth', 'kimi-oauth', 'minimax-oauth']) {
    check(`${id} is sharing eligible and follows master on`,
      isSharingEligibleProvider(id) === true
        && sharingProviderState(allOnMaster, id) === 'on',
      JSON.stringify({
        eligible: isSharingEligibleProvider(id),
        state: sharingProviderState(allOnMaster, id),
      }))
  }

  currentSnapshot = baseSnapshot()
  tree = await mount()
  const modalProps = elements(tree).flatMap((n) => Object.keys(n.props || {}))
  check('FatiaoSharingModal renders NO concurrency/RPM limits UI (data-ft-sharing-limits-* absent)',
    modalProps.every((k) => !k.startsWith('data-ft-sharing-limits'))
      && !texts(tree).join(' ').includes(t('en', 'oauth.sharing.limitsTitle')),
    JSON.stringify(modalProps.filter((k) => k.startsWith('data-ft-sharing-limits'))))

  // ── Lane B2: gift cards tab (third tab) ────────────────────────────────
  console.log('\n[12] gift cards — normalization + 3 tabs')
  const giftSnapshotBase = baseSnapshot({
    earnings: {
      ...baseSnapshot().earnings,
      availableUsd: '5.00000000',
      availableUnits: '500000000',
      minGiftCardUnits: '500000000',
      minGiftCardUsd: '5.00000000',
      maxActiveGiftCards: 50,
      activeGiftCardCount: 2,
    },
    giftCards: [
      {
        id: 'gc-active',
        code: 'FTGC-ACTIVE-CODE-0001',
        codePrefix: 'FTGC-ACTI',
        amountUnits: '200000000',
        amountUsd: '2.00000000',
        status: 'active',
        note: 'for bob',
        createdAt: '2026-02-01T10:00:00.000Z',
        redeemedAt: null,
        voidedAt: null,
      },
      {
        id: 'gc-redeemed',
        code: 'FTGC-SECRET-REDEEMED',
        codePrefix: 'FTGC-REDE',
        amountUnits: '100000000',
        amountUsd: '1.00000000',
        status: 'redeemed',
        note: null,
        createdAt: '2026-01-30T10:00:00.000Z',
        redeemedAt: '2026-01-31T10:00:00.000Z',
        voidedAt: null,
      },
      {
        id: 'gc-voided',
        code: 'FTGC-SECRET-VOIDED',
        codePrefix: 'FTGC-VOID',
        amountUnits: '300000000',
        amountUsd: '3.00000000',
        status: 'voided',
        note: 'cancelled',
        createdAt: '2026-01-29T10:00:00.000Z',
        redeemedAt: null,
        voidedAt: '2026-01-30T10:00:00.000Z',
      },
    ],
  })
  const giftNorm = normalizeSharingSnapshot({ ok: true, value: giftSnapshotBase })
  const snakeGiftNorm = normalizeSharingSnapshot({
    ok: true,
    value: {
      ...giftSnapshotBase,
      giftCards: undefined,
      earnings: {
        ...giftSnapshotBase.earnings,
        min_gift_card_units: '500000000',
        min_gift_card_usd: '5.00000000',
        max_active_gift_cards: 50,
        active_gift_card_count: 2,
      },
      gift_cards: [
        {
          id: 'gc-snake',
          code: 'FTGC-SNAKE-CODE',
          code_prefix: 'FTGC-SNAK',
          amount_units: '100000000',
          amount_usd: '1.00000000',
          status: 'redeemed',
          created_at: '2026-01-30T10:00:00.000Z',
          redeemed_at: '2026-01-31T10:00:00.000Z',
          voided_at: null,
        },
      ],
    },
  })
  check('normalize preserves gift card summary limits/count',
    giftNorm?.earnings?.minGiftCardUnits === '500000000' &&
      giftNorm?.earnings?.minGiftCardUsd === '5.00000000' &&
      giftNorm?.earnings?.maxActiveGiftCards === 50 &&
      giftNorm?.earnings?.activeGiftCardCount === 2 &&
      snakeGiftNorm?.earnings?.minGiftCardUnits === '500000000' &&
      snakeGiftNorm?.earnings?.minGiftCardUsd === '5.00000000' &&
      snakeGiftNorm?.earnings?.maxActiveGiftCards === 50 &&
      snakeGiftNorm?.earnings?.activeGiftCardCount === 2,
    JSON.stringify({ gift: giftNorm?.earnings, snake: snakeGiftNorm?.earnings }))
  check('normalize gift cards keeps active code, strips redeemed/voided code, normalizes snake_case',
    giftNorm?.giftCards?.length === 3 &&
      giftNorm.giftCards[0].status === 'active' &&
      giftNorm.giftCards[0].code === 'FTGC-ACTIVE-CODE-0001' &&
      giftNorm.giftCards[1].status === 'redeemed' &&
      giftNorm.giftCards[1].code === null &&
      giftNorm.giftCards[1].amountUnits === '100000000' &&
      giftNorm.giftCards[1].amountUsd === '1.00000000' &&
      giftNorm.giftCards[1].redeemedAt === '2026-01-31T10:00:00.000Z' &&
      giftNorm.giftCards[2].status === 'voided' &&
      giftNorm.giftCards[2].code === null &&
      giftNorm.giftCards[2].voidedAt === '2026-01-30T10:00:00.000Z' &&
      snakeGiftNorm?.giftCards?.length === 1 &&
      snakeGiftNorm.giftCards[0].code === null &&
      snakeGiftNorm.giftCards[0].codePrefix === 'FTGC-SNAK' &&
      snakeGiftNorm.giftCards[0].amountUnits === '100000000' &&
      snakeGiftNorm.giftCards[0].amountUsd === '1.00000000' &&
      snakeGiftNorm.giftCards[0].createdAt === '2026-01-30T10:00:00.000Z' &&
      snakeGiftNorm.giftCards[0].redeemedAt === '2026-01-31T10:00:00.000Z',
    JSON.stringify({ gift: giftNorm?.giftCards, snake: snakeGiftNorm?.giftCards }))

  currentSnapshot = giftSnapshotBase
  statusUpdates = []; calls.length = 0; copiedTexts.length = 0
  tree = await mount()
  check('renders all three sharing tabs',
    byProp(tree, 'data-ft-sharing-tab', 'withdraw').length === 1 &&
      byProp(tree, 'data-ft-sharing-tab', 'transfer').length === 1 &&
      byProp(tree, 'data-ft-sharing-tab', 'giftCards').length === 1)
  byProp(tree, 'data-ft-sharing-tab', 'giftCards')[0].props.onClick()
  tree = render()
  check('giftCards pane renders hint, $5.00 minimum hint, and active count X / 50',
    byProp(tree, 'data-ft-sharing-pane', 'giftCards').length === 1 &&
      byProp(tree, 'data-ft-sharing-giftcard-hint', '1').length === 1 &&
      byProp(tree, 'data-ft-sharing-giftcard-min', '1').length === 1 &&
      texts(walk(byProp(tree, 'data-ft-sharing-giftcard-min', '1')[0])).join('') ===
        t('en', 'oauth.sharing.giftCardMinAmount', { amount: '$5.00' }) &&
      byProp(tree, 'data-ft-sharing-giftcard-active-count', '1').length === 1 &&
      texts(walk(byProp(tree, 'data-ft-sharing-giftcard-active-count', '1')[0])).join('').includes('2 / 50'),
    JSON.stringify({
      min: texts(walk(byProp(tree, 'data-ft-sharing-giftcard-min', '1')[0] ?? { children: [] })).join(''),
      count: texts(walk(byProp(tree, 'data-ft-sharing-giftcard-active-count', '1')[0] ?? { children: [] })).join(''),
    }))

  // proactive min hint: configured and omitted fallback in en + zh
  {
    currentSnapshot = giftSnapshotBase
    let zhTree = await mount(props({ locale: 'zh' }))
    byProp(zhTree, 'data-ft-sharing-tab', 'giftCards')[0].props.onClick()
    zhTree = render(props({ locale: 'zh' }))
    check('gift card min hint renders $5.00 in zh when configured',
      byProp(zhTree, 'data-ft-sharing-giftcard-min', '1').length === 1 &&
        texts(walk(byProp(zhTree, 'data-ft-sharing-giftcard-min', '1')[0])).join('') ===
          t('zh', 'oauth.sharing.giftCardMinAmount', { amount: '$5.00' }),
      texts(walk(byProp(zhTree, 'data-ft-sharing-giftcard-min', '1')[0] ?? { children: [] })).join(''))

    const omittedEarnings = { ...giftSnapshotBase.earnings }
    delete omittedEarnings.minGiftCardUnits
    delete omittedEarnings.minGiftCardUsd
    currentSnapshot = { ...giftSnapshotBase, earnings: omittedEarnings }
    for (const locale of ['en', 'zh']) {
      let fallbackTree = await mount(props({ locale }))
      byProp(fallbackTree, 'data-ft-sharing-tab', 'giftCards')[0].props.onClick()
      fallbackTree = render(props({ locale }))
      check(`gift card min hint falls back to $5.00 in ${locale} when limits are omitted`,
        byProp(fallbackTree, 'data-ft-sharing-giftcard-min', '1').length === 1 &&
          texts(walk(byProp(fallbackTree, 'data-ft-sharing-giftcard-min', '1')[0])).join('') ===
            t(locale, 'oauth.sharing.giftCardMinAmount', { amount: '$5.00' }),
        texts(walk(byProp(fallbackTree, 'data-ft-sharing-giftcard-min', '1')[0] ?? { children: [] })).join(''))
    }
    currentSnapshot = giftSnapshotBase
    tree = await mount()
    byProp(tree, 'data-ft-sharing-tab', 'giftCards')[0].props.onClick()
    tree = render()
  }

  console.log('\n[13] gift cards — validation + max fill + create/copy')
  check('gift card submit disabled initially', byProp(tree, 'data-ft-sharing-giftcard-submit', '1')[0]?.props.disabled === true)
  byProp(tree, 'data-ft-sharing-giftcard-amount', '1')[0].props.onChange({ target: { value: '4.99' } })
  tree = render()
  check('amount below $5.00 minimum rejected mentioning $5.00 and submit disabled',
    byProp(tree, 'data-ft-sharing-giftcard-amount-error', '1').length === 1 &&
      texts(tree).join(' ').includes('$5.00') &&
      byProp(tree, 'data-ft-sharing-giftcard-submit', '1')[0]?.props.disabled === true,
    texts(tree).join(' '))
  byProp(tree, 'data-ft-sharing-giftcard-amount', '1')[0].props.onChange({ target: { value: '5.00' } })
  tree = render()
  check('amount $5.00 clears the error and enables submit',
    byProp(tree, 'data-ft-sharing-giftcard-amount-error', '1').length === 0 &&
      byProp(tree, 'data-ft-sharing-giftcard-submit', '1')[0]?.props.disabled === false,
    texts(tree).join(' '))
  byProp(tree, 'data-ft-sharing-giftcard-amount', '1')[0].props.onChange({ target: { value: '5.01' } })
  tree = render()
  check('amount > available rejected and submit disabled',
    byProp(tree, 'data-ft-sharing-giftcard-amount-error', '1').length === 1 &&
      texts(tree).join(' ').includes('$5.00') &&
      byProp(tree, 'data-ft-sharing-giftcard-submit', '1')[0]?.props.disabled === true)
  byProp(tree, 'data-ft-sharing-giftcard-max', '1')[0].props.onClick()
  tree = render()
  check('gift card Max fills availableUnits as 5.00 and clears the error',
    byProp(tree, 'data-ft-sharing-giftcard-amount', '1')[0]?.props.value === '5.00' &&
      byProp(tree, 'data-ft-sharing-giftcard-amount-error', '1').length === 0,
    String(byProp(tree, 'data-ft-sharing-giftcard-amount', '1')[0]?.props.value))
  check('valid gift card amount enables submit', byProp(tree, 'data-ft-sharing-giftcard-submit', '1')[0]?.props.disabled === false)
  check('note input has maxLength 120', byProp(tree, 'data-ft-sharing-giftcard-note', '1')[0]?.props.maxLength === 120)
  byProp(tree, 'data-ft-sharing-giftcard-note', '1')[0].props.onChange({ target: { value: 'for alice' } })
  tree = render()
  const snapshotAfterCreate = {
    ...giftSnapshotBase,
    earnings: { ...giftSnapshotBase.earnings, availableUsd: '0.00000000', availableUnits: '0', activeGiftCardCount: 3 },
    giftCards: [
      ...giftNorm.giftCards,
      {
        id: 'gc-new',
        code: 'FTGC-AAAA-BBBB-CCCC-DDDD',
        codePrefix: 'FTGC-AAAA',
        amountUnits: '500000000',
        amountUsd: '5.00000000',
        status: 'active',
        note: 'for alice',
        createdAt: '2026-02-01T10:00:00.000Z',
        redeemedAt: null,
        voidedAt: null,
      },
    ],
  }
  createGiftCardHandler = async (params) => ({
    ok: true,
    value: {
      giftCard: {
        id: 'gc-new',
        code: 'FTGC-AAAA-BBBB-CCCC-DDDD',
        codePrefix: 'FTGC-AAAA',
        amountUnits: '500000000',
        amountUsd: '5.00000000',
        status: 'active',
        note: params.note ?? null,
        createdAt: '2026-02-01T10:00:00.000Z',
        redeemedAt: null,
        voidedAt: null,
      },
      status: snapshotAfterCreate,
    },
  })
  statusUpdates = []; calls.length = 0
  byProp(tree, 'data-ft-sharing-giftcard-submit', '1')[0].props.onClick()
  await tick()
  tree = render(props({ status: statusUpdates.at(-1) ?? snapshotAfterCreate }))
  const createCall = calls.filter((c) => c.method === 'modelAuthSharingCreateGiftCard').at(-1)
  check('create gift card calls API with exact amountUsd + note + idempotencyKey',
    createCall?.params?.amountUsd === '5.00' &&
      createCall?.params?.note === 'for alice' &&
      typeof createCall?.params?.idempotencyKey === 'string' &&
      createCall.params.idempotencyKey.startsWith('fatiao-sharing-giftcard-'),
    JSON.stringify(createCall?.params))
  check('created highlight shows full code and copy button',
    byProp(tree, 'data-ft-sharing-giftcard-created', '1').length === 1 &&
      texts(walk(byProp(tree, 'data-ft-sharing-giftcard-created-code', '1')[0])).join('') === 'FTGC-AAAA-BBBB-CCCC-DDDD' &&
      byProp(tree, 'data-ft-sharing-giftcard-copy', 'created').length === 1,
    texts(tree).join(' '))
  const createdHighlight = byProp(tree, 'data-ft-sharing-giftcard-created', '1')[0]
  const createdIndex = tree.indexOf(createdHighlight)
  check('created status highlight appears above the gift card hint and form',
    createdHighlight?.props.role === 'status' && createdIndex >= 0 &&
      createdIndex < tree.indexOf(byProp(tree, 'data-ft-sharing-giftcard-hint', '1')[0]) &&
      createdIndex < tree.indexOf(byProp(tree, 'data-ft-sharing-giftcard-amount', '1')[0]) &&
      createdIndex < tree.indexOf(byProp(tree, 'data-ft-sharing-giftcard-submit', '1')[0]))
  check('created highlight shows the formatted $5.00 amount',
    textOf(byProp(walk(createdHighlight), 'data-ft-sharing-giftcard-created-amount', '1')[0]) === '$5.00')
  check('created highlight replaces the generic success banner',
    byProp(tree, 'data-ft-sharing-success', '1').length === 0)
  check('gift card inputs reset after create', byProp(tree, 'data-ft-sharing-giftcard-amount', '1')[0]?.props.value === '' && byProp(tree, 'data-ft-sharing-giftcard-note', '1')[0]?.props.value === '')
  copiedTexts.length = 0
  byProp(tree, 'data-ft-sharing-giftcard-copy', 'created')[0].props.onClick()
  await tick()
  tree = render(props({ status: statusUpdates.at(-1) ?? snapshotAfterCreate }))
  check('created copy button writes full code to clipboard and shows copied indicator',
    copiedTexts.includes('FTGC-AAAA-BBBB-CCCC-DDDD') &&
      texts(walk(byProp(tree, 'data-ft-sharing-giftcard-copy', 'created')[0])).join('') === t('en', 'oauth.sharing.giftCardCopied'),
    JSON.stringify({ copiedTexts, label: texts(walk(byProp(tree, 'data-ft-sharing-giftcard-copy', 'created')[0] ?? { children: [] })).join('') }))

  console.log('\n[14] gift cards — list rows, code privacy, inline delete confirmation')
  const activeRow = byProp(tree, 'data-ft-sharing-giftcard-row', 'gc-active')[0]
  const redeemedRow = byProp(tree, 'data-ft-sharing-giftcard-row', 'gc-redeemed')[0]
  const voidedRow = byProp(tree, 'data-ft-sharing-giftcard-row', 'gc-voided')[0]
  const newRow = byProp(tree, 'data-ft-sharing-giftcard-row', 'gc-new')[0]
  check('gift card list renders active/redeemed/voided/new rows',
    byProp(tree, 'data-ft-sharing-giftcard-list', '1').length === 1 &&
      !!activeRow && !!redeemedRow && !!voidedRow && !!newRow)
  for (const [status, row] of [['active', activeRow], ['redeemed', redeemedRow], ['voided', voidedRow]]) {
    const badge = byProp(walk(row), 'data-ft-sharing-giftcard-status', status)[0]
    check(`${status} gift card badge has the semantic status class`,
      badge?.props.className?.split(/\s+/).includes(`ft-sharing-giftcard-status--${status}`))
  }
  check('active row shows full code, copy button, delete button, amount/note/status/time',
    !!activeRow &&
      texts(walk(activeRow)).join(' ').includes('FTGC-ACTIVE-CODE-0001') &&
      byProp(walk(activeRow), 'data-ft-sharing-giftcard-copy', 'gc-active').length === 1 &&
      byProp(walk(activeRow), 'data-ft-sharing-giftcard-delete', 'gc-active').length === 1 &&
      texts(walk(activeRow)).join(' ').includes('$2.00') &&
      texts(walk(activeRow)).join(' ').includes('for bob') &&
      texts(walk(activeRow)).join(' ').includes(t('en', 'oauth.sharing.giftCardStatusActive')),
    JSON.stringify(activeRow ? texts(walk(activeRow)).join(' ') : null))
  check('redeemed row shows codePrefix only, localized status, no full code/copy/delete',
    !!redeemedRow &&
      texts(walk(redeemedRow)).join(' ').includes('FTGC-REDE') &&
      !texts(walk(redeemedRow)).join(' ').includes('FTGC-SECRET-REDEEMED') &&
      texts(walk(redeemedRow)).join(' ').includes(t('en', 'oauth.sharing.giftCardStatusRedeemed')) &&
      byProp(walk(redeemedRow), 'data-ft-sharing-giftcard-copy', 'gc-redeemed').length === 0 &&
      byProp(walk(redeemedRow), 'data-ft-sharing-giftcard-delete', 'gc-redeemed').length === 0,
    JSON.stringify(redeemedRow ? texts(walk(redeemedRow)).join(' ') : null))
  check('voided row shows codePrefix only, localized status, no full code/copy/delete',
    !!voidedRow &&
      texts(walk(voidedRow)).join(' ').includes('FTGC-VOID') &&
      !texts(walk(voidedRow)).join(' ').includes('FTGC-SECRET-VOIDED') &&
      texts(walk(voidedRow)).join(' ').includes(t('en', 'oauth.sharing.giftCardStatusVoided')) &&
      byProp(walk(voidedRow), 'data-ft-sharing-giftcard-copy', 'gc-voided').length === 0 &&
      byProp(walk(voidedRow), 'data-ft-sharing-giftcard-delete', 'gc-voided').length === 0,
    JSON.stringify(voidedRow ? texts(walk(voidedRow)).join(' ') : null))
  // inline delete confirmation + cancel + confirm
  byProp(walk(newRow), 'data-ft-sharing-giftcard-delete', 'gc-new')[0].props.onClick()
  tree = render(props({ status: statusUpdates.at(-1) ?? snapshotAfterCreate }))
  check('delete opens inline confirmation row with confirm/cancel buttons',
    byProp(tree, 'data-ft-sharing-giftcard-delete-confirm', 'gc-new').length === 1 &&
      byProp(tree, 'data-ft-sharing-giftcard-delete-confirm', 'gc-new')[0]?.props.disabled === false &&
      byProp(tree, 'data-ft-sharing-giftcard-delete-cancel', 'gc-new').length === 1 &&
      byProp(tree, 'data-ft-sharing-giftcard-delete-prompt', 'gc-new').length === 1,
    texts(tree).join(' '))
  byProp(tree, 'data-ft-sharing-giftcard-delete-cancel', 'gc-new')[0].props.onClick()
  tree = render(props({ status: statusUpdates.at(-1) ?? snapshotAfterCreate }))
  check('cancel closes inline delete confirmation without calling API',
    byProp(tree, 'data-ft-sharing-giftcard-delete-confirm', 'gc-new').length === 0 &&
      !calls.some((c) => c.method === 'modelAuthSharingDeleteGiftCard'),
    JSON.stringify(calls.filter((c) => c.method === 'modelAuthSharingDeleteGiftCard')))
  byProp(tree, 'data-ft-sharing-giftcard-delete', 'gc-new')[0].props.onClick()
  tree = render(props({ status: statusUpdates.at(-1) ?? snapshotAfterCreate }))
  const snapshotAfterDelete = {
    ...giftSnapshotBase,
    earnings: { ...giftSnapshotBase.earnings, availableUsd: '5.00000000', availableUnits: '500000000', activeGiftCardCount: 2 },
  }
  deleteGiftCardHandler = async () => ({ ok: true, value: { status: snapshotAfterDelete } })
  calls.length = 0; statusUpdates = []
  byProp(tree, 'data-ft-sharing-giftcard-delete-confirm', 'gc-new')[0].props.onClick()
  await tick()
  tree = render(props({ status: statusUpdates.at(-1) ?? snapshotAfterDelete }))
  const deleteCall = calls.filter((c) => c.method === 'modelAuthSharingDeleteGiftCard').at(-1)
  check('confirm delete calls modelAuthSharingDeleteGiftCard with card id',
    deleteCall?.params?.id === 'gc-new', JSON.stringify(deleteCall?.params))
  check('delete clears created banner and shows localized refund success',
    byProp(tree, 'data-ft-sharing-giftcard-created', '1').length === 0 &&
      texts(tree).join(' ').includes(t('en', 'oauth.sharing.giftCardDeleteSuccess')) &&
      true)

  // Pre-existing historical < $5.00 active card can still be deleted and refunded.
  currentSnapshot = giftSnapshotBase
  tree = await mount()
  byProp(tree, 'data-ft-sharing-tab', 'giftCards')[0].props.onClick()
  tree = render()
  const historicalDeleteBtn = byProp(tree, 'data-ft-sharing-giftcard-delete', 'gc-active')[0]
  check('historical <$5.00 active card renders $2.00 and its delete control',
    byProp(tree, 'data-ft-sharing-giftcard-row', 'gc-active').length === 1 &&
      !!historicalDeleteBtn &&
      texts(walk(byProp(tree, 'data-ft-sharing-giftcard-row', 'gc-active')[0])).join(' ').includes('$2.00'),
    texts(walk(byProp(tree, 'data-ft-sharing-giftcard-row', 'gc-active')[0] ?? { children: [] })).join(' '))
  historicalDeleteBtn.props.onClick()
  tree = render()
  check('historical <$5.00 card opens inline delete confirmation mentioning $2.00',
    byProp(tree, 'data-ft-sharing-giftcard-delete-confirm', 'gc-active').length === 1 &&
      byProp(tree, 'data-ft-sharing-giftcard-delete-cancel', 'gc-active').length === 1 &&
      texts(walk(byProp(tree, 'data-ft-sharing-giftcard-delete-prompt', 'gc-active')[0])).join('').includes('$2.00'),
    texts(tree).join(' '))
  const snapshotAfterHistoricalDelete = {
    ...giftSnapshotBase,
    earnings: { ...giftSnapshotBase.earnings, activeGiftCardCount: 1 },
    giftCards: giftSnapshotBase.giftCards.filter((card) => card.id !== 'gc-active'),
  }
  deleteGiftCardHandler = async () => ({ ok: true, value: { status: snapshotAfterHistoricalDelete } })
  calls.length = 0; statusUpdates = []
  byProp(tree, 'data-ft-sharing-giftcard-delete-confirm', 'gc-active')[0].props.onClick()
  await tick()
  tree = render(props({ status: statusUpdates.at(-1) ?? snapshotAfterHistoricalDelete }))
  const historicalDeleteCall = calls.filter((c) => c.method === 'modelAuthSharingDeleteGiftCard').at(-1)
  check('confirm delete calls modelAuthSharingDeleteGiftCard for historical <$5.00 card',
    historicalDeleteCall?.params?.id === 'gc-active',
    JSON.stringify(historicalDeleteCall?.params))
  check('historical <$5.00 card delete succeeds and removes the row',
    byProp(tree, 'data-ft-sharing-giftcard-row', 'gc-active').length === 0 &&
      texts(tree).join(' ').includes(t('en', 'oauth.sharing.giftCardDeleteSuccess')),
    texts(tree).join(' '))

  // active count limit blocks submit
  currentSnapshot = baseSnapshot({
    earnings: { ...baseSnapshot().earnings, availableUsd: '5.00000000', availableUnits: '500000000', maxActiveGiftCards: 1, activeGiftCardCount: 1 },
    giftCards: [{ id: 'gc-limit', code: 'FTGC-LIMIT', codePrefix: 'FTGC-LIMI', amountUnits: '100000000', amountUsd: '1.00000000', status: 'active', note: null, createdAt: '2026-02-01', redeemedAt: null, voidedAt: null }],
  })
  tree = await mount()
  byProp(tree, 'data-ft-sharing-tab', 'giftCards')[0].props.onClick()
  tree = render()
  byProp(tree, 'data-ft-sharing-giftcard-max', '1')[0].props.onClick()
  tree = render()
  check('active count >= max disables create submit', byProp(tree, 'data-ft-sharing-giftcard-submit', '1')[0]?.props.disabled === true && byProp(tree, 'data-ft-sharing-giftcard-limit', '1').length === 1)
  // active count falls back to 50 max when unset
  currentSnapshot = baseSnapshot({ earnings: { ...baseSnapshot().earnings, availableUsd: '5.00000000', availableUnits: '500000000' }, giftCards: [] })
  tree = await mount()
  byProp(tree, 'data-ft-sharing-tab', 'giftCards')[0].props.onClick()
  tree = render()
  check('active count falls back to max 50 when maxActiveGiftCards unset',
    texts(walk(byProp(tree, 'data-ft-sharing-giftcard-active-count', '1')[0])).join('') === t('en', 'oauth.sharing.giftCardsActiveCount', { count: '0', max: '50' }),
    texts(walk(byProp(tree, 'data-ft-sharing-giftcard-active-count', '1')[0])).join(''))

  currentSnapshot = baseSnapshot({
    earnings: { ...baseSnapshot().earnings, availableUsd: '5.00000000', availableUnits: '500000000' },
    giftCards: [],
  })
  tree = await mount()
  byProp(tree, 'data-ft-sharing-tab', 'giftCards')[0].props.onClick()
  tree = render()
  // Older responses may omit the code even when creation succeeds.
  createGiftCardHandler = async () => ({
    ok: true,
    value: {
      giftCard: { ...snapshotAfterCreate.giftCards.at(-1), code: undefined },
      status: { ...snapshotAfterCreate, giftCards: [] },
    },
  })
  byProp(tree, 'data-ft-sharing-giftcard-max', '1')[0].props.onClick()
  tree = render()
  byProp(tree, 'data-ft-sharing-giftcard-submit', '1')[0].props.onClick()
  await tick()
  tree = render()
  const fallbackBanners = byProp(tree, 'data-ft-sharing-success', '1')
  check('creation without a code shows only the localized fallback banner',
    fallbackBanners.length === 1 && textOf(fallbackBanners[0]) === t('en', 'oauth.sharing.giftCardCreateSuccess') &&
      byProp(tree, 'data-ft-sharing-giftcard-created', '1').length === 0,
    JSON.stringify({ banners: fallbackBanners.map((n) => textOf(n)), created: byProp(tree, 'data-ft-sharing-giftcard-created', '1').length, amount: byProp(tree, 'data-ft-sharing-giftcard-amount', '1')[0]?.props.value }))

  // Dynamic server minimum: positive overrides are followed without clamping.
  console.log('\n[14b] gift cards — dynamic server minimum overrides')
  for (const c of [
    {
      label: 'higher $10.00',
      minGiftCardUnits: '1000000000',
      minGiftCardUsd: '10.00000000',
      availableUsd: '20.00000000',
      availableUnits: '2000000000',
      formatted: '$10.00',
      below: '9.99',
      valid: '10.00',
    },
    {
      label: 'lower $2.00',
      minGiftCardUnits: '200000000',
      minGiftCardUsd: '2.00000000',
      availableUsd: '5.00000000',
      availableUnits: '500000000',
      formatted: '$2.00',
      below: '1.99',
      valid: '2.00',
    },
  ]) {
    currentSnapshot = {
      ...giftSnapshotBase,
      earnings: {
        ...giftSnapshotBase.earnings,
        minGiftCardUnits: c.minGiftCardUnits,
        minGiftCardUsd: c.minGiftCardUsd,
        availableUsd: c.availableUsd,
        availableUnits: c.availableUnits,
      },
    }
    tree = await mount()
    byProp(tree, 'data-ft-sharing-tab', 'giftCards')[0].props.onClick()
    tree = render()
    check(`dynamic server minimum (${c.label}) renders in proactive hint`,
      byProp(tree, 'data-ft-sharing-giftcard-min', '1').length === 1 &&
        texts(walk(byProp(tree, 'data-ft-sharing-giftcard-min', '1')[0])).join('') ===
          t('en', 'oauth.sharing.giftCardMinAmount', { amount: c.formatted }),
      texts(walk(byProp(tree, 'data-ft-sharing-giftcard-min', '1')[0] ?? { children: [] })).join(''))
    byProp(tree, 'data-ft-sharing-giftcard-amount', '1')[0].props.onChange({ target: { value: c.below } })
    tree = render()
    check(`dynamic server minimum (${c.label}) rejects ${c.below} mentioning ${c.formatted}`,
      byProp(tree, 'data-ft-sharing-giftcard-amount-error', '1').length === 1 &&
        texts(tree).join(' ').includes(c.formatted) &&
        byProp(tree, 'data-ft-sharing-giftcard-submit', '1')[0]?.props.disabled === true,
      texts(tree).join(' '))
    byProp(tree, 'data-ft-sharing-giftcard-amount', '1')[0].props.onChange({ target: { value: c.valid } })
    tree = render()
    check(`dynamic server minimum (${c.label}) accepts ${c.valid} and enables submit`,
      byProp(tree, 'data-ft-sharing-giftcard-amount-error', '1').length === 0 &&
        byProp(tree, 'data-ft-sharing-giftcard-submit', '1')[0]?.props.disabled === false,
      texts(tree).join(' '))
  }
  currentSnapshot = giftSnapshotBase

  console.log('\n[15] gift card i18n — zh/en + 7 locale packs genuinely translated')
  const giftSharingKeys = [
    'tabGiftCards', 'giftCardsHint', 'giftCardsActiveCount', 'giftCardAmountLabel', 'giftCardMinAmount', 'giftCardNoteLabel',
    'giftCardNotePlaceholder', 'giftCardSubmit', 'giftCardCreating', 'giftCardAmountTooSmall',
    'giftCardAmountExceeds', 'giftCardCreatedTitle', 'giftCardCreatedHint', 'giftCardCopy', 'giftCardCopied',
    'giftCardListTitle', 'giftCardListEmpty', 'giftCardStatusActive', 'giftCardStatusRedeemed',
    'giftCardStatusVoided', 'giftCardDelete', 'giftCardDeleting', 'giftCardDeleteConfirmPrompt',
    'giftCardDeleteConfirm', 'giftCardDeleteCancel', 'giftCardDeleteSuccess', 'giftCardDeleteFailed',
    'giftCardCreateSuccess', 'giftCardLimitReached',
  ].map((k) => `oauth.sharing.${k}`)
  const tokensOf = (value) => JSON.stringify([...String(value).matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort())
  const packPaths = Object.fromEntries(['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant'].map((loc) => [
    loc,
    join(HERE, '..', 'i18n', 'locales', `${loc}.json`),
  ]))
  for (const key of giftSharingKeys) {
    const zhVal = t('zh', key)
    const enVal = t('en', key)
    check(`${key} exists in zh/en with distinct copy`, MESSAGE_KEYS.has(key) && !!zhVal && zhVal !== key && !!enVal && enVal !== key, JSON.stringify({ zhVal, enVal }))
    for (const loc of Object.keys(packPaths)) {
      const pack = JSON.parse(readFileSync(packPaths[loc], 'utf8'))
      const value = pack[key]
      check(`built-in ${loc} translates ${key} (non-English, placeholders match zh)`,
        typeof value === 'string' && value.length > 0 && value !== enVal && tokensOf(value) === tokensOf(zhVal),
        JSON.stringify({ value, enVal, zhVal }))
    }
  }
  console.log('\n[15b] per-model sharing picker i18n — zh/en + 7 locale packs')
  const modelSharingKeys = [
    'modelsSummary', 'modelsSummaryEmpty', 'modelsTriggerAria', 'modelsTitle', 'modelsNote',
    'modelsSelectAll', 'modelsEmpty', 'modelsCoolingDown', 'modelsSaveFailed',
  ].map((k) => `oauth.sharing.${k}`)
  const tokensOfModelKey = (value) => JSON.stringify([...String(value).matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort())
  for (const key of modelSharingKeys) {
    const zhVal = t('zh', key)
    const enVal = t('en', key)
    check(`${key} exists in zh/en with distinct copy`, MESSAGE_KEYS.has(key) && !!zhVal && zhVal !== key && !!enVal && enVal !== key && zhVal !== enVal, JSON.stringify({ zhVal, enVal }))
    for (const loc of ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']) {
      const pack = JSON.parse(readFileSync(join(HERE, '..', 'i18n', 'locales', `${loc}.json`), 'utf8'))
      const value = pack[key]
      check(`built-in ${loc} translates ${key} (non-English, placeholders match zh)`,
        typeof value === 'string' && value.length > 0 && value !== enVal && tokensOfModelKey(value) === tokensOfModelKey(zhVal),
        JSON.stringify({ value, enVal, zhVal }))
    }
  }
  const giftCss = readFileSync(join(HERE, '..', 'App.css'), 'utf8')
  check('sharing modal content is capped to the viewport',
    /\.ft-sharing-modal\s+\.ant-modal-content\s*\{[^}]*max-height:\s*calc\(100vh - 48px\)/.test(giftCss))
  check('sharing modal body prevents horizontal scrolling',
    /\.ft-sharing-modal\s+\.ant-modal-body\s*\{[^}]*overflow-x:\s*hidden\s*;/.test(giftCss))
  const giftCssBlock = giftCss.slice(giftCss.indexOf('.ft-sharing-giftcard-count'), giftCss.indexOf('/* ── Blocking approval card'))
  check('gift card sharing CSS uses tokens only (no box-shadow/hex/rgb/rgba)',
    giftCssBlock.length > 0 &&
      !/box-shadow\s*:/.test(giftCssBlock) &&
      !/#[0-9a-fA-F]{3,6}\b/.test(giftCssBlock) &&
      !/rgba?\(/.test(giftCssBlock) &&
      !/border-radius\s*:\s*[^;]*\d+px/.test(giftCssBlock),
    giftCssBlock.slice(0, 200))

  const giftRule = (sel) => {
    const start = giftCssBlock.indexOf(sel + ' {')
    if (start < 0) return ''
    const bodyStart = giftCssBlock.indexOf('{', start)
    const end = giftCssBlock.indexOf('}', bodyStart)
    return end > bodyStart ? giftCssBlock.slice(bodyStart + 1, end) : ''
  }
  const draftCanvasRule = giftRule('.ft-sharing-giftcard-draft-canvas')
  const createdCanvasRule = giftRule('.ft-sharing-giftcard-canvas')
  const previewCanvasRule = giftRule('.ft-sharing-giftcard-preview-canvas')
  const facePickerLabelRule = giftRule('.ft-sharing-giftcard-face-picker-label')
  const faceGridRule = giftRule('.ft-sharing-giftcard-face-grid')
  const faceGridMedia = giftCssBlock.match(/@media\s*\(max-width:\s*380px\)\s*\{\s*\.ft-sharing-giftcard-face-grid\s*\{([^}]*)\}\s*\}/)?.[1] ?? ''
  check('gift card inline/draft canvases use bounded responsive clamp sizing and 1200/756 aspect ratio',
    /width\s*:\s*min\(100%,\s*clamp\(\d+px,\s*\d+cqi,\s*\d+px\)\)\s*;/.test(draftCanvasRule) &&
      /aspect-ratio\s*:\s*1200\s*\/\s*756\s*;/.test(draftCanvasRule) &&
      /width\s*:\s*min\(100%,\s*clamp\(\d+px,\s*\d+cqi,\s*\d+px\)\)\s*;/.test(createdCanvasRule) &&
      /aspect-ratio\s*:\s*1200\s*\/\s*756\s*;/.test(createdCanvasRule) &&
      /max-width\s*:\s*100%\s*;/.test(draftCanvasRule) &&
      /max-width\s*:\s*100%\s*;/.test(createdCanvasRule),
    JSON.stringify({ draftCanvasRule, createdCanvasRule }))
  check('gift card large preview canvas stays full-width in preview modal',
    /width\s*:\s*100%\s*;/.test(previewCanvasRule) && /max-width\s*:\s*100%\s*;/.test(previewCanvasRule),
    previewCanvasRule)
  const createdRule = giftRule('.ft-sharing-giftcard-created')
  check('gift card created banner uses border-box so width:100% plus padding cannot overflow the modal body',
    /box-sizing\s*:\s*border-box\s*;/.test(createdRule),
    createdRule)
  check('gift card face picker label occupies its own full row above the face grid',
    /flex\s*:\s*0\s+0\s+100%\s*;/.test(facePickerLabelRule),
    facePickerLabelRule)
  check('gift card face grid caps width and drops to 2 columns only below 380px with bounded width',
    /max-width\s*:\s*\d+px\s*;/.test(faceGridRule) &&
      /grid-template-columns\s*:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)\s*;/.test(faceGridRule) &&
      !/@media\s*\(max-width:\s*560px\)[^{]*\{[^}]*ft-sharing-giftcard-face-grid/.test(giftCssBlock) &&
      /grid-template-columns\s*:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)\s*;/.test(faceGridMedia) &&
      /max-width\s*:\s*\d+px\s*;/.test(faceGridMedia),
    JSON.stringify({ faceGridRule, faceGridMedia }))
  check('gift card CSS block has zero forbidden color/shadow/pixel-radius literals',
    !/box-shadow\s*:/.test(giftCssBlock) &&
      !/#[0-9a-fA-F]{3,6}\b/.test(giftCssBlock) &&
      !/rgba?\(/.test(giftCssBlock) &&
      !/border-radius\s*:\s*[^;]*\d+px/.test(giftCssBlock),
    giftCssBlock.slice(0, 200))

  check('voided gift card status uses danger tokens and modal buttons use design-system focus ring',
    /\.ft-sharing-giftcard-status--voided\s*\{[^}]*background\s*:\s*var\(--ft-danger-bg\)\s*;[^}]*color\s*:\s*var\(--ft-danger-text\)\s*;/.test(giftCss) &&
      /\.ft-sharing-modal button:focus-visible\s*\{[^}]*outline\s*:\s*2px solid var\(--ft-focus\)\s*;/.test(giftCss),
    'danger/focus token declarations missing')

  // ── #92 / #93 — readable payout history + modal title box removal ─────────
  console.log('\n[16] #92 readable payout history, calm status, operator failure suppression')
  const expectClass = (status, expected) => classifyPayoutStatus(status) === expected
  check('classifyPayoutStatus maps in-progress/unknown states to withdrawing',
    ['queued', 'waiting_refill', 'guardrail_paused', 'sending', 'processing', 'pending', 'some_new_state', ''].every((x) => expectClass(x, 'withdrawing')),
    ['queued', 'waiting_refill', 'guardrail_paused', 'sending', 'processing', 'pending', 'some_new_state'].map((x) => `${x}=${classifyPayoutStatus(x)}`).join(','))
  check('classifyPayoutStatus maps completed states to completed',
    ['confirmed', 'completed', 'succeeded', 'paid', 'CONFIRMED'].every((x) => expectClass(x, 'completed')))
  check('classifyPayoutStatus maps failed states to failed',
    ['failed', 'rejected', 'cancelled', 'FAILED'].every((x) => expectClass(x, 'failed')))
  const rawStatuses = ['queued', 'waiting_refill', 'guardrail_paused', 'sending', 'processing', 'pending', 'confirmed', 'completed', 'succeeded', 'paid', 'failed', 'rejected', 'cancelled']
  check('formatPayoutStatus zh maps calm labels exactly',
    formatPayoutStatus('queued', 'zh') === '提现中' &&
      formatPayoutStatus('waiting_refill', 'zh') === '提现中' &&
      formatPayoutStatus('guardrail_paused', 'zh') === '提现中' &&
      formatPayoutStatus('sending', 'zh') === '提现中' &&
      formatPayoutStatus('confirmed', 'zh') === '已到账' &&
      formatPayoutStatus('completed', 'zh') === '已到账' &&
      formatPayoutStatus('failed', 'zh') === '提现失败',
    ['queued', 'confirmed', 'failed'].map((x) => formatPayoutStatus(x, 'zh')).join('|'))
  check('formatPayoutStatus en maps calm labels exactly',
    formatPayoutStatus('queued', 'en') === 'Withdrawing' &&
      formatPayoutStatus('guardrail_paused', 'en') === 'Withdrawing' &&
      formatPayoutStatus('confirmed', 'en') === 'Completed' &&
      formatPayoutStatus('failed', 'en') === 'Failed')
  check('formatPayoutStatus never returns a raw backend status string',
    rawStatuses.every((raw) => {
      const zh = formatPayoutStatus(raw, 'zh')
      const en = formatPayoutStatus(raw, 'en')
      return zh !== raw && en !== raw
    }))
  check('formatPayoutFailureNotice is null for all in-progress states even with operator reasons',
    ['queued', 'waiting_refill', 'guardrail_paused', 'sending', 'processing', 'pending'].every((st) =>
      formatPayoutFailureNotice(st, 'hot_wallet_low_usdt', 'en') === null &&
      formatPayoutFailureNotice(st, '热钱包余额不足', 'zh') === null &&
      formatPayoutFailureNotice(st, null, 'en') === null))
  check('formatPayoutFailureNotice is null for completed states',
    formatPayoutFailureNotice('confirmed', 'any', 'en') === null &&
      formatPayoutFailureNotice('completed', 'any', 'zh') === null)
  const failTxEn = formatPayoutFailureNotice('failed', 'tx_reverted', 'en')
  const failTxZh = formatPayoutFailureNotice('failed', 'tx_reverted', 'zh')
  const failBroadcastZh = formatPayoutFailureNotice('failed', 'broadcast_failed', 'zh')
  const failInvalidZh = formatPayoutFailureNotice('failed', 'invalid_address', 'zh')
  const failTimeoutEn = formatPayoutFailureNotice('failed', 'timeout', 'en')
  const failGenericEn = formatPayoutFailureNotice('failed', 'weird_operator_copy', 'en')
  check('failed payout notices are calm, localized, mention returned earnings, and never echo raw codes',
    typeof failTxEn === 'string' && failTxEn.includes('returned to withdrawable earnings') && !failTxEn.includes('tx_reverted') &&
      typeof failTxZh === 'string' && failTxZh.includes('退回可提现收益') && !failTxZh.includes('tx_reverted') &&
      typeof failBroadcastZh === 'string' && failBroadcastZh.includes('网络广播超时') && failBroadcastZh.includes('退回可提现收益') &&
      typeof failInvalidZh === 'string' && failInvalidZh.includes('退回可提现收益') &&
      typeof failTimeoutEn === 'string' && failTimeoutEn.includes('returned') &&
      typeof failGenericEn === 'string' && failGenericEn.includes('returned to withdrawable earnings') && !failGenericEn.includes('weird_operator_copy') &&
      !failTxEn.includes('hot_wallet') && !failBroadcastZh.includes('guarda'),
    JSON.stringify({ failTxEn, failTxZh, failBroadcastZh, failInvalidZh, failTimeoutEn, failGenericEn }))
  check('truncateHexId shortens 42-char address and 66-char tx hash, leaves short values intact',
    truncateHexId('0xc257428d4E3EDA6F42912CaC93A88993dfbDd71a') === '0xc257…d71a' &&
      truncateHexId('0x' + 'a'.repeat(64)) === '0xaaaa…aaaa' &&
      truncateHexId('0xabc') === '0xabc' &&
      truncateHexId('  0x' + '12'.repeat(20) + '  ') === '0x1212…1212',
    truncateHexId('0xc257428d4E3EDA6F42912CaC93A88993dfbDd71a'))
  check('isValidPayoutTxHash accepts only 0x + 64 hex chars',
    isValidPayoutTxHash('0x' + 'ab'.repeat(32)) === true &&
      isValidPayoutTxHash('0x1234') === false &&
      isValidPayoutTxHash('javascript:alert(1)') === false &&
      isValidPayoutTxHash(null) === false)

  const LONG_ADDR = '0x' + 'cD'.repeat(20)
  const LONG_TX = '0x' + '1234abcd'.repeat(8)
  currentSnapshot = baseSnapshot({
    payouts: [
      { id: 'p-wait', status: 'waiting_refill', asset: 'USDT', chain: 'BSC', destinationAddress: LONG_ADDR, grossUsd: '5.00000000', netUsd: '4.85000000', txHash: null, failureReason: 'hot_wallet_low_usdt', createdAt: '2026-02-01T10:00:00.000Z', completedAt: null },
      { id: 'p-guard', status: 'guardrail_paused', asset: 'USDT', chain: 'BSC', destinationAddress: LONG_ADDR, grossUsd: '3.00000000', netUsd: '2.91000000', txHash: null, failureReason: '热钱包余额不足', createdAt: '2026-02-02T10:00:00.000Z', completedAt: null },
      { id: 'p-gas', status: 'sending', asset: 'USDT', chain: 'BSC', destinationAddress: LONG_ADDR, grossUsd: '2.00000000', netUsd: '1.94000000', txHash: null, failureReason: 'gas too low', createdAt: '2026-02-03T10:00:00.000Z', completedAt: null },
      { id: 'p-done', status: 'confirmed', asset: 'USDT', chain: 'BSC', destinationAddress: LONG_ADDR, grossUsd: '1.00000000', netUsd: '0.97000000', txHash: LONG_TX, failureReason: null, createdAt: '2026-02-04T10:00:00.000Z', completedAt: '2026-02-04T11:00:00.000Z' },
      { id: 'p-fail', status: 'failed', asset: 'USDT', chain: 'BSC', destinationAddress: LONG_ADDR, grossUsd: '4.00000000', netUsd: '3.88000000', txHash: null, failureReason: 'tx_reverted', createdAt: '2026-02-05T10:00:00.000Z', completedAt: null },
    ],
  })
  copiedTexts.length = 0; calls.length = 0
  tree = await mount()
  const payoutTreeText = texts(tree).join(' ')
  check('in-progress payout rows render Withdrawing and suppress all operator/refill reasons',
    payoutTreeText.includes(t('en', 'oauth.sharing.payoutStatusWithdrawing')) &&
      !payoutTreeText.includes('waiting_refill') &&
      !payoutTreeText.includes('guardrail_paused') &&
      !payoutTreeText.includes('hot_wallet_low_usdt') &&
      !payoutTreeText.includes('热钱包余额不足') &&
      !payoutTreeText.includes('gas too low') &&
      !payoutTreeText.includes('queued') &&
      !payoutTreeText.includes('sending'),
    payoutTreeText)
  check('completed payout row renders Completed and failed row renders Failed (no raw status)',
    payoutTreeText.includes(t('en', 'oauth.sharing.payoutStatusCompleted')) &&
      payoutTreeText.includes(t('en', 'oauth.sharing.payoutStatusFailed')) &&
      !payoutTreeText.includes('confirmed') &&
      !payoutTreeText.includes('tx_reverted'),
    payoutTreeText)
  const failureNotices = byProp(tree, 'data-ft-sharing-payout-failure', '1')
  check('only the failed row renders a failure notice, reassuring funds returned to withdrawable earnings',
    failureNotices.length === 1 &&
      textOf(failureNotices[0]) === formatPayoutFailureNotice('failed', 'tx_reverted', 'en') &&
      textOf(failureNotices[0]).includes('returned to withdrawable earnings'),
    JSON.stringify(failureNotices.map((n) => textOf(n))))
  check('full 42-char address is not visible inline; truncated form carries full title',
    !payoutTreeText.includes(LONG_ADDR) &&
      payoutTreeText.includes(truncateHexId(LONG_ADDR)) &&
      elements(tree).some((n) => n.props?.title === LONG_ADDR && texts(walk(n)).join('') === truncateHexId(LONG_ADDR)),
    truncateHexId(LONG_ADDR))
  check('full 66-char txHash is not visible inline; truncated form carries full title and explorer link',
    !payoutTreeText.includes(LONG_TX) &&
      payoutTreeText.includes(truncateHexId(LONG_TX)) &&
      elements(tree).some((n) => n.props?.title === LONG_TX && texts(walk(n)).join('') === truncateHexId(LONG_TX)) &&
      byProp(tree, 'data-ft-sharing-payout-explorer', 'p-done').length === 1 &&
      textOf(byProp(tree, 'data-ft-sharing-payout-explorer', 'p-done')[0]) === t('en', 'oauth.sharing.payoutViewExplorer'),
    JSON.stringify({ txTruncated: truncateHexId(LONG_TX), explorer: byProp(tree, 'data-ft-sharing-payout-explorer', 'p-done').length }))
  const addrCopyBtn = byProp(tree, 'data-ft-sharing-payout-copy-address', 'p-done')[0]
  const txCopyBtn = byProp(tree, 'data-ft-sharing-payout-copy-tx', 'p-done')[0]
  check('payout address copy button exists and copies full address with copied feedback',
    !!addrCopyBtn && byProp(tree, 'data-ft-sharing-payout-copy-address', 'p-wait').length === 1)
  addrCopyBtn?.props.onClick()
  await tick()
  tree = render()
  check('clicking address copy writes full address and shows Copied',
    copiedTexts.includes(LONG_ADDR) &&
      textOf(byProp(tree, 'data-ft-sharing-payout-copy-address', 'p-done')[0]) === t('en', 'oauth.sharing.payoutCopied'),
    JSON.stringify({ copiedTexts, label: textOf(byProp(tree, 'data-ft-sharing-payout-copy-address', 'p-done')[0]) }))
  copiedTexts.length = 0
  txCopyBtn?.props.onClick()
  await tick()
  tree = render()
  check('clicking txHash copy writes full txHash and shows Copied',
    copiedTexts.includes(LONG_TX) &&
      textOf(byProp(tree, 'data-ft-sharing-payout-copy-tx', 'p-done')[0]) === t('en', 'oauth.sharing.payoutCopied'),
    JSON.stringify({ copiedTexts }))
  calls.length = 0
  byProp(tree, 'data-ft-sharing-payout-explorer', 'p-done')[0]?.props.onClick()
  check('explorer link opens BscScan tx URL via modelAuthOAuthOpenExternal',
    calls.some((c) => c.method === 'modelAuthOAuthOpenExternal' && c.url === `https://bscscan.com/tx/${encodeURIComponent(LONG_TX)}`),
    JSON.stringify(calls))
  // invalid/absent txHash must not produce an explorer link even if crafted
  currentSnapshot = baseSnapshot({
    payouts: [
      { id: 'p-bad-tx', status: 'confirmed', asset: 'USDT', chain: 'BSC', destinationAddress: LONG_ADDR, grossUsd: '1.00000000', netUsd: '0.97000000', txHash: 'not-a-tx', failureReason: null, createdAt: '2026-02-04', completedAt: null },
    ],
  })
  tree = await mount()
  check('malformed txHash renders no explorer link (and never builds an unsafe URL)',
    byProp(tree, 'data-ft-sharing-payout-explorer', 'p-bad-tx').length === 0 &&
      byProp(tree, 'data-ft-sharing-payout-copy-tx', 'p-bad-tx').length === 1)
  currentSnapshot = baseSnapshot()

  console.log('\n[17] #93 sharing modal title has no unexpected border/background box')
  const cssRulesOf = (src, selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const out = []
    const re = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, 'g')
    let m
    while ((m = re.exec(src))) out.push(m[1])
    return out.join('\n')
  }
  const shareHeaderCss = cssRulesOf(appCssSrc, '.ft-sharing-modal .ant-modal-header')
  const shareTitleCss = cssRulesOf(appCssSrc, '.ft-sharing-modal .ant-modal-title')
  check('#93 .ft-sharing-modal .ant-modal-header clears border/border-bottom/background/box-shadow',
    /background\s*:\s*transparent/.test(shareHeaderCss) &&
      /border\s*:\s*none/.test(shareHeaderCss) &&
      /border-bottom\s*:\s*none/.test(shareHeaderCss) &&
      /box-shadow\s*:\s*none/.test(shareHeaderCss),
    shareHeaderCss)
  check('#93 .ft-sharing-modal .ant-modal-title clears border/outline/background/box-shadow',
    /background\s*:\s*transparent/.test(shareTitleCss) &&
      /border\s*:\s*none/.test(shareTitleCss) &&
      /outline\s*:\s*none/.test(shareTitleCss) &&
      /box-shadow\s*:\s*none/.test(shareTitleCss),
    shareTitleCss)
  check('#93 .ft-sharing-modal .ant-modal-close stays transparent with no border',
    /background\s*:\s*transparent/.test(cssRulesOf(appCssSrc, '.ft-sharing-modal .ant-modal-close')) &&
      /border\s*:\s*none/.test(cssRulesOf(appCssSrc, '.ft-sharing-modal .ant-modal-close')))
  check('#93 no other App.css rule repaints a background/border on a sharing modal title',
    (() => {
      const re = /([^{}]*ant-modal-title[^{}]*)\{([^}]*)\}/g
      let m
      while ((m = re.exec(appCssSrc))) {
        const sel = m[1].trim()
        const body = m[2]
        if (!sel.includes('ft-sharing-modal')) continue
        const bg = /(?:^|;)\s*background\s*:\s*([^;]+)/.exec(body)?.[1]?.trim().toLowerCase() ?? ''
        const border = /(?:^|;)\s*border\s*:\s*([^;]+)/.exec(body)?.[1]?.trim().toLowerCase() ?? ''
        if ((bg && !bg.startsWith('transparent')) || (border && !border.startsWith('none'))) return false
      }
      return true
    })())


  // ── Lane 2: gift card canvas, face picking and image actions ──────────────
  console.log('\n[18] gift card face picker + post-create inline preview')
  const makeFakeCanvas = () => {
    const calls = []
    const texts = []
    const ctx = {
      fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', textAlign: 'left',
      textBaseline: 'alphabetic', globalAlpha: 1, lineCap: 'butt',
      save() {}, restore() {}, clip() {}, beginPath() {}, closePath() {},
      moveTo() {}, lineTo() {}, quadraticCurveTo() {}, arc() {}, ellipse() {},
      translate() {}, rotate() {}, scale() {}, fill() {}, stroke() {},
      fillRect(...args) { calls.push(['fillRect', ...args]) },
      drawImage(...args) { calls.push(['drawImage', ...args]) },
      fillText(text) { texts.push(String(text)) },
      measureText(text) { return { width: String(text).length * 7.5 } },
      createLinearGradient() { return { addColorStop() {} } },
      createRadialGradient() { return { addColorStop() {} } },
    }
    const canvas = {
      width: 0,
      height: 0,
      getContext(kind) { return kind === '2d' ? ctx : null },
      toDataURL() { return fakePngDataUrl },
      __calls: calls,
      __texts: texts,
    }
    return canvas
  }
  const fakePngDataUrl = 'data:image/png;base64,' + Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(64, 0xab),
  ]).toString('base64')
  const fakeCanvases = []
  const anchorClicks = []
  globalThis.document = {
    createElement(tag) {
      if (tag === 'canvas') {
        const canvas = makeFakeCanvas()
        fakeCanvases.push(canvas)
        return canvas
      }
      if (tag === 'a') {
        return {
          href: '', download: '', rel: '',
          click() { anchorClicks.push({ href: this.href, download: this.download }) },
        }
      }
      return {}
    },
  }

  const createdPreviewCode = 'FTGC-PREVIEW-CODE-0001'
  const previewSnapshot = {
    ...giftSnapshotBase,
    earnings: { ...giftSnapshotBase.earnings, activeGiftCardCount: 3 },
    giftCards: [
      ...giftSnapshotBase.giftCards,
      {
        id: 'gc-preview',
        code: createdPreviewCode,
        codePrefix: 'FTGC-PREV',
        amountUnits: '500000000',
        amountUsd: '5.00000000',
        status: 'active',
        note: 'for carol',
        createdAt: '2026-02-02T10:00:00.000Z',
        redeemedAt: null,
        voidedAt: null,
      },
    ],
  }
  createGiftCardHandler = async () => ({
    ok: true,
    value: {
      giftCard: previewSnapshot.giftCards.at(-1),
      status: previewSnapshot,
    },
  })
  currentSnapshot = giftSnapshotBase
  statusUpdates = []; calls.length = 0; copiedTexts.length = 0; anchorClicks.length = 0
  tree = await mount()
  byProp(tree, 'data-ft-sharing-tab', 'giftCards')[0].props.onClick()
  tree = render()
  const faceButtons = GIFT_CARD_FACES.map((face) => byProp(tree, 'data-ft-sharing-giftcard-face', face.id)[0])
  check('creation form renders 6 card-face thumbnail buttons with localized labels, gradient frames and canvases',
    byProp(tree, 'data-ft-sharing-giftcard-face-picker', '1').length === 1 &&
      faceButtons.length === 6 &&
      faceButtons.every((btn, idx) => {
        if (!btn) return false
        const face = GIFT_CARD_FACES[idx]
        const frame = byProp(walk(btn), 'data-ft-sharing-giftcard-face-thumb-frame', face.id)[0]
        const thumb = byProp(walk(btn), 'data-ft-sharing-giftcard-face-thumb', face.id)[0]
        return (
          btn.props['aria-pressed'] === (face.id === 'crimson') &&
          btn.props['aria-label'] === t('en', face.labelKey) &&
          btn.props.title === t('en', face.labelKey) &&
          frame?.props.style?.background === giftCardFaceGradient(face) &&
          !!thumb &&
          thumb.props.width === 1200 &&
          thumb.props.height === 756 &&
          textOf(btn).includes(t('en', face.labelKey))
        )
      }),
    JSON.stringify(faceButtons.map((b) => b?.props)))
  byProp(tree, 'data-ft-sharing-giftcard-face', 'obsidian')[0].props.onClick()
  tree = render()
  check('clicking a creation face swatch updates aria-pressed selection',
    byProp(tree, 'data-ft-sharing-giftcard-face', 'obsidian')[0]?.props['aria-pressed'] === true &&
      byProp(tree, 'data-ft-sharing-giftcard-face', 'crimson')[0]?.props['aria-pressed'] === false)
  byProp(tree, 'data-ft-sharing-giftcard-max', '1')[0].props.onClick()
  byProp(tree, 'data-ft-sharing-giftcard-note', '1')[0].props.onChange({ target: { value: 'for carol' } })
  tree = render()
  byProp(tree, 'data-ft-sharing-giftcard-submit', '1')[0].props.onClick()
  await tick()
  tree = render(props({ status: statusUpdates.at(-1) ?? previewSnapshot }))
  check('post-create banner renders inline 1200x756 canvas and created face switcher',
    byProp(tree, 'data-ft-sharing-giftcard-created', '1').length === 1 &&
      byProp(tree, 'data-ft-sharing-giftcard-created-canvas', '1').length === 1 &&
      byProp(tree, 'data-ft-sharing-giftcard-created-canvas', '1')[0].props.width === 1200 &&
      byProp(tree, 'data-ft-sharing-giftcard-created-canvas', '1')[0].props.height === 756 &&
      GIFT_CARD_FACES.every((face) => byProp(tree, 'data-ft-sharing-giftcard-created-face', face.id).length === 1) &&
      byProp(tree, 'data-ft-sharing-giftcard-created-face', 'obsidian')[0].props['aria-pressed'] === true,
    texts(tree).join(' '))
  for (const attr of ['download', 'share-image', 'copy-link', 'preview']) {
    check(`created banner renders ${attr} action`, byProp(tree, `data-ft-sharing-giftcard-${attr}`, 'created').length === 1)
  }
  check('created banner actions use localized labels',
    textOf(byProp(tree, 'data-ft-sharing-giftcard-download', 'created')[0]) === t('en', 'oauth.sharing.giftCardDownloadPng') &&
      textOf(byProp(tree, 'data-ft-sharing-giftcard-share-image', 'created')[0]) === t('en', 'oauth.sharing.giftCardShareImage') &&
      textOf(byProp(tree, 'data-ft-sharing-giftcard-copy-link', 'created')[0]) === t('en', 'oauth.sharing.giftCardCopyRedeemLink') &&
      textOf(byProp(tree, 'data-ft-sharing-giftcard-preview', 'created')[0]) === t('en', 'oauth.sharing.giftCardLargePreview'))
  byProp(tree, 'data-ft-sharing-giftcard-created-face', 'champagne')[0].props.onClick()
  tree = render(props({ status: statusUpdates.at(-1) ?? previewSnapshot }))
  check('created face switcher updates selected face to champagne',
    byProp(tree, 'data-ft-sharing-giftcard-created-face', 'champagne')[0].props['aria-pressed'] === true &&
      byProp(tree, 'data-ft-sharing-giftcard-created-face', 'obsidian')[0].props['aria-pressed'] === false)
  copiedTexts.length = 0
  byProp(tree, 'data-ft-sharing-giftcard-copy-link', 'created')[0].props.onClick()
  await tick()
  tree = render(props({ status: statusUpdates.at(-1) ?? previewSnapshot }))
  check('inline Copy Redeem Link copies redeem URL and shows localized notice',
    copiedTexts.includes(buildGiftCardRedeemUrl(createdPreviewCode, 'en')) &&
      textOf(byProp(tree, 'data-ft-sharing-giftcard-created-notice', '1')[0]) ===
        t('en', 'oauth.sharing.giftCardRedeemLinkCopied'),
    JSON.stringify({ copiedTexts, notice: textOf(byProp(tree, 'data-ft-sharing-giftcard-created-notice', '1')[0]) }))
  calls.length = 0
  saveGiftCardImageHandler = async () => ({ ok: true, value: { saved: true } })
  byProp(tree, 'data-ft-sharing-giftcard-download', 'created')[0].props.onClick()
  await tick()
  tree = render(props({ status: statusUpdates.at(-1) ?? previewSnapshot }))
  const inlineSaveCall = calls.filter((c) => c.method === 'modelAuthSharingSaveGiftCardImage').at(-1)
  check('inline Download PNG renders 1200x756 canvas and calls preload save IPC with filename',
    inlineSaveCall?.params?.pngBase64 === fakePngDataUrl &&
      inlineSaveCall?.params?.defaultFileName === 'fatiaoai-giftcard-champagne.png' &&
      fakeCanvases.length >= 1 &&
      fakeCanvases.at(-1)?.width === 1200 && fakeCanvases.at(-1)?.height === 756 &&
      textOf(byProp(tree, 'data-ft-sharing-giftcard-created-notice', '1')[0]) ===
        t('en', 'oauth.sharing.giftCardImageSaved'),
    JSON.stringify({ params: inlineSaveCall?.params, canvas: fakeCanvases.at(-1) }))
  byProp(tree, 'data-ft-sharing-giftcard-preview', 'created')[0].props.onClick()
  tree = render(props({ status: statusUpdates.at(-1) ?? previewSnapshot }))
  check('Large Preview opens controlled modal with 1200x756 canvas, swatches and toggles',
    byProp(tree, 'data-ft-sharing-giftcard-preview-modal', '1').length === 1 &&
      byProp(tree, 'data-ft-sharing-giftcard-preview-canvas', '1').length === 1 &&
      byProp(tree, 'data-ft-sharing-giftcard-preview-canvas', '1')[0].props.width === 1200 &&
      byProp(tree, 'data-ft-sharing-giftcard-preview-canvas', '1')[0].props.height === 756 &&
      GIFT_CARD_FACES.every((face) => byProp(tree, 'data-ft-sharing-giftcard-modal-face', face.id).length === 1) &&
      byProp(tree, 'data-ft-sharing-giftcard-modal-face', 'champagne')[0].props['aria-pressed'] === true &&
      byProp(tree, 'data-ft-sharing-giftcard-hide-amount', '1')[0].props.checked === false &&
      byProp(tree, 'data-ft-sharing-giftcard-mask-code', '1')[0].props.checked === false &&
      byProp(tree, 'data-ft-sharing-giftcard-modal-download', '1').length === 1 &&
      byProp(tree, 'data-ft-sharing-giftcard-modal-share-image', '1').length === 1 &&
      byProp(tree, 'data-ft-sharing-giftcard-modal-copy-text', '1').length === 1 &&
      byProp(tree, 'data-ft-sharing-giftcard-modal-copy-link', '1').length === 1 &&
      elements(tree).some((n) => n.props?.title === t('en', 'oauth.sharing.giftCardPreviewTitle')))

  console.log('\n[18a] pre-creation face thumbnails + live draft preview canvas')
  check('draft amount formatter uses 2 decimals and falls back to minimum units',
    formatGiftCardDraftAmount('', 500000000n) === '$5.00' &&
      formatGiftCardDraftAmount('abc', 500000000n) === '$5.00' &&
      formatGiftCardDraftAmount('0', 500000000n) === '$5.00' &&
      formatGiftCardDraftAmount('5', 500000000n) === '$5.00' &&
      formatGiftCardDraftAmount('12.345', 500000000n) === '$12.35' &&
      GIFT_CARD_DRAFT_PLACEHOLDER_CODE === 'FTGC-XXXX-XXXX-XXXX-XXXX')
  {
    currentSnapshot = giftSnapshotBase
    calls.length = 0; copiedTexts.length = 0; statusUpdates = []
    tree = await mount()
    byProp(tree, 'data-ft-sharing-tab', 'giftCards')[0].props.onClick()
    tree = render()
    const draftCanvas = makeFakeCanvas()
    const thumbCanvases = Object.fromEntries(GIFT_CARD_FACES.map((face) => [face.id, makeFakeCanvas()]))
    const attachPreviewCanvases = (tr) => {
      const draftNode = byProp(tr, 'data-ft-sharing-giftcard-draft-canvas', '1')[0]
      if (draftNode?.props?.ref) draftNode.props.ref.current = draftCanvas
      for (const face of GIFT_CARD_FACES) {
        const thumbNode = byProp(tr, 'data-ft-sharing-giftcard-face-thumb', face.id)[0]
        if (typeof thumbNode?.props?.ref === 'function') thumbNode.props.ref(thumbCanvases[face.id])
      }
    }
    attachPreviewCanvases(tree)
    await Runtime.flush()
    await tick()
    tree = render()
    const draftPreview = byProp(tree, 'data-ft-sharing-giftcard-draft-preview', '1')[0]
    const draftCanvasNode = byProp(tree, 'data-ft-sharing-giftcard-draft-canvas', '1')[0]
    check('draft preview container renders localized Preview caption and 1200x756 canvas',
      !!draftPreview &&
        textOf(draftPreview).includes(t('en', 'oauth.sharing.giftCardDraftPreviewLabel')) &&
        !!draftCanvasNode &&
        draftCanvasNode.props.width === 1200 &&
        draftCanvasNode.props.height === 756 &&
        draftCanvas.width === 1200 && draftCanvas.height === 756,
      JSON.stringify({ caption: textOf(draftPreview), width: draftCanvasNode?.props?.width, height: draftCanvasNode?.props?.height }))
    check('initial draft canvas renders placeholder code, $5.00 fallback amount and crimson label',
      draftCanvas.__texts.includes(GIFT_CARD_DRAFT_PLACEHOLDER_CODE) &&
        draftCanvas.__texts.includes('$5.00') &&
        draftCanvas.__texts.includes(t('en', 'oauth.sharing.giftCardFaceCrimson')),
      JSON.stringify(draftCanvas.__texts.slice(-20)))
    check('all 6 face thumbnails are rendered via renderGiftCardCanvas at 1200x756 with placeholder code',
      GIFT_CARD_FACES.every((face) => {
        const c = thumbCanvases[face.id]
        return c.width === 1200 && c.height === 756 &&
          c.__texts.includes(GIFT_CARD_DRAFT_PLACEHOLDER_CODE) &&
          c.__texts.includes('$5.00') &&
          c.__texts.includes(t('en', face.labelKey))
      }),
      JSON.stringify(Object.fromEntries(GIFT_CARD_FACES.map((face) => [face.id, thumbCanvases[face.id].__texts.slice(-8)]))))

    // face selection updates the live draft preview
    const queueDraftRedraw = async () => {
      tree = render()
      attachPreviewCanvases(tree)
      draftCanvas.__texts.length = 0
      await Runtime.flush()
      await tick()
      tree = render()
    }
    byProp(tree, 'data-ft-sharing-giftcard-face', 'emerald')[0].props.onClick()
    await queueDraftRedraw()
    check('selecting a face updates the live draft preview and keeps placeholder code',
      draftCanvas.__texts.includes(GIFT_CARD_DRAFT_PLACEHOLDER_CODE) &&
        draftCanvas.__texts.includes(t('en', 'oauth.sharing.giftCardFaceEmerald')) &&
        !draftCanvas.__texts.includes(t('en', 'oauth.sharing.giftCardFaceCrimson')),
      JSON.stringify(draftCanvas.__texts.slice(-20)))

    // amount input updates the live draft preview (2 decimals) and invalid/empty falls back to $5.00
    byProp(tree, 'data-ft-sharing-giftcard-amount', '1')[0].props.onChange({ target: { value: '12.5' } })
    await queueDraftRedraw()
    check('amount input updates live draft preview to $12.50 with placeholder code',
      draftCanvas.__texts.includes(GIFT_CARD_DRAFT_PLACEHOLDER_CODE) &&
        draftCanvas.__texts.includes('$12.50') &&
        !draftCanvas.__texts.includes('$5.00'),
      JSON.stringify(draftCanvas.__texts.slice(-20)))
    byProp(tree, 'data-ft-sharing-giftcard-amount', '1')[0].props.onChange({ target: { value: 'not-a-number' } })
    await queueDraftRedraw()
    check('invalid amount falls back to $5.00 in live draft preview',
      draftCanvas.__texts.includes('$5.00') && draftCanvas.__texts.includes(GIFT_CARD_DRAFT_PLACEHOLDER_CODE),
      JSON.stringify(draftCanvas.__texts.slice(-20)))
    // set valid amount again, then clear to empty: both transitions redraw to fallback
    byProp(tree, 'data-ft-sharing-giftcard-amount', '1')[0].props.onChange({ target: { value: '8' } })
    await queueDraftRedraw()
    byProp(tree, 'data-ft-sharing-giftcard-amount', '1')[0].props.onChange({ target: { value: '' } })
    await queueDraftRedraw()
    check('empty amount falls back to $5.00 in live draft preview',
      draftCanvas.__texts.includes('$5.00') && draftCanvas.__texts.includes(GIFT_CARD_DRAFT_PLACEHOLDER_CODE),
      JSON.stringify(draftCanvas.__texts.slice(-20)))

    // note input updates live draft preview
    byProp(tree, 'data-ft-sharing-giftcard-note', '1')[0].props.onChange({ target: { value: 'hello draft' } })
    await queueDraftRedraw()
    check('note input updates live draft preview with placeholder code and sample amount',
      draftCanvas.__texts.includes('hello draft') &&
        draftCanvas.__texts.includes(GIFT_CARD_DRAFT_PLACEHOLDER_CODE) &&
        draftCanvas.__texts.includes('$5.00'),
      JSON.stringify(draftCanvas.__texts.slice(-20)))

    // locale change updates the live draft preview and caption
    tree = render(props({ locale: 'zh', status: currentSnapshot }))
    attachPreviewCanvases(tree)
    draftCanvas.__texts.length = 0
    await Runtime.flush()
    await tick()
    tree = render(props({ locale: 'zh', status: currentSnapshot }))
    check('locale change updates draft preview copy and localized Preview caption',
      draftCanvas.__texts.includes(t('zh', 'oauth.sharing.giftCardFaceEmerald')) &&
        draftCanvas.__texts.includes(t('zh', 'oauth.sharing.giftCardCanvasBadge')) &&
        draftCanvas.__texts.includes(GIFT_CARD_DRAFT_PLACEHOLDER_CODE) &&
        textOf(byProp(tree, 'data-ft-sharing-giftcard-draft-preview', '1')[0]).includes(t('zh', 'oauth.sharing.giftCardDraftPreviewLabel')),
      JSON.stringify({ texts: draftCanvas.__texts.slice(-12), caption: textOf(byProp(tree, 'data-ft-sharing-giftcard-draft-preview', '1')[0]) }))
  }

  console.log('\n[19] active-row Card Image, toggles, modal IPC + fallbacks')
  currentSnapshot = giftSnapshotBase
  calls.length = 0; copiedTexts.length = 0; statusUpdates = []
  tree = await mount()
  byProp(tree, 'data-ft-sharing-tab', 'giftCards')[0].props.onClick()
  tree = render()
  const activeCode = 'FTGC-ACTIVE-CODE-0001'
  check('active row renders Card Image button; redeemed/voided rows render none',
    byProp(tree, 'data-ft-sharing-giftcard-image', 'gc-active').length === 1 &&
      byProp(walk(byProp(tree, 'data-ft-sharing-giftcard-row', 'gc-active')[0]), 'data-ft-sharing-giftcard-image', 'gc-redeemed').length === 0 &&
      byProp(tree, 'data-ft-sharing-giftcard-row', 'gc-redeemed').length === 1 &&
      byProp(walk(byProp(tree, 'data-ft-sharing-giftcard-row', 'gc-redeemed')[0]), 'data-ft-sharing-giftcard-image', 'gc-redeemed').length === 0 &&
      byProp(walk(byProp(tree, 'data-ft-sharing-giftcard-row', 'gc-voided')[0]), 'data-ft-sharing-giftcard-image', 'gc-voided').length === 0 &&
      byProp(tree, 'data-ft-sharing-giftcard-image', 'gc-redeemed').length === 0 &&
      byProp(tree, 'data-ft-sharing-giftcard-image', 'gc-voided').length === 0 &&
      textOf(byProp(tree, 'data-ft-sharing-giftcard-image', 'gc-active')[0]) ===
        t('en', 'oauth.sharing.giftCardCardImage'),
    JSON.stringify(texts(tree).join(' ')))
  byProp(tree, 'data-ft-sharing-giftcard-image', 'gc-active')[0].props.onClick()
  tree = render()
  check('Card Image opens the preview modal for that active card',
    byProp(tree, 'data-ft-sharing-giftcard-preview-modal', '1').length === 1 &&
      byProp(tree, 'data-ft-sharing-giftcard-modal-face', 'crimson')[0].props['aria-pressed'] === true)
  byProp(tree, 'data-ft-sharing-giftcard-modal-face', 'emerald')[0].props.onClick()
  tree = render()
  check('modal face swatch switches selected face',
    byProp(tree, 'data-ft-sharing-giftcard-modal-face', 'emerald')[0].props['aria-pressed'] === true &&
      byProp(tree, 'data-ft-sharing-giftcard-modal-face', 'crimson')[0].props['aria-pressed'] === false)
  byProp(tree, 'data-ft-sharing-giftcard-hide-amount', '1')[0].props.onChange({ target: { checked: true } })
  byProp(tree, 'data-ft-sharing-giftcard-mask-code', '1')[0].props.onChange({ target: { checked: true } })
  tree = render()
  check('Hide amount and Mask code checkboxes toggle independently',
    byProp(tree, 'data-ft-sharing-giftcard-hide-amount', '1')[0].props.checked === true &&
      byProp(tree, 'data-ft-sharing-giftcard-mask-code', '1')[0].props.checked === true &&
      texts(tree).includes(t('en', 'oauth.sharing.giftCardHideAmount')) &&
      texts(tree).includes(t('en', 'oauth.sharing.giftCardMaskCode')))

  copiedTexts.length = 0
  byProp(tree, 'data-ft-sharing-giftcard-modal-copy-text', '1')[0].props.onClick()
  await tick()
  tree = render()
  const hiddenShareText = buildGiftCardShareText({ amountText: '$2.00', code: activeCode, locale: 'en', hideAmount: true })
  check('Copy Share Text honors Hide amount and shows confirmation',
    copiedTexts.includes(hiddenShareText) &&
      !copiedTexts.at(-1).includes('$2.00') &&
      copiedTexts.at(-1).includes(activeCode) &&
      textOf(byProp(tree, 'data-ft-sharing-giftcard-modal-notice', '1')[0]) ===
        t('en', 'oauth.sharing.giftCardShareTextCopied'),
    JSON.stringify(copiedTexts))
  byProp(tree, 'data-ft-sharing-giftcard-hide-amount', '1')[0].props.onChange({ target: { checked: false } })
  tree = render()
  copiedTexts.length = 0
  byProp(tree, 'data-ft-sharing-giftcard-modal-copy-text', '1')[0].props.onClick()
  await tick()
  tree = render()
  check('Copy Share Text includes amount again when Hide amount is off',
    copiedTexts.includes(buildGiftCardShareText({ amountText: '$2.00', code: activeCode, locale: 'en' })) &&
      copiedTexts.at(-1).includes('$2.00'))
  copiedTexts.length = 0
  byProp(tree, 'data-ft-sharing-giftcard-modal-copy-link', '1')[0].props.onClick()
  await tick()
  tree = render()
  check('modal Copy Redeem Link copies exact redeem URL and confirms',
    copiedTexts.includes(buildGiftCardRedeemUrl(activeCode, 'en')) &&
      textOf(byProp(tree, 'data-ft-sharing-giftcard-modal-notice', '1')[0]) ===
        t('en', 'oauth.sharing.giftCardRedeemLinkCopied'),
    JSON.stringify(copiedTexts))

  // preload Download PNG: saved / canceled / error
  calls.length = 0
  saveGiftCardImageHandler = async () => ({ ok: true, value: { saved: true } })
  byProp(tree, 'data-ft-sharing-giftcard-modal-download', '1')[0].props.onClick()
  await tick()
  tree = render()
  let modalSaveCall = calls.filter((c) => c.method === 'modelAuthSharingSaveGiftCardImage').at(-1)
  check('modal Download PNG calls preload save IPC with PNG data URL + face filename and shows saved',
    modalSaveCall?.params?.pngBase64 === fakePngDataUrl &&
      modalSaveCall?.params?.defaultFileName === 'fatiaoai-giftcard-emerald.png' &&
      fakeCanvases.at(-1)?.width === 1200 && fakeCanvases.at(-1)?.height === 756 &&
      textOf(byProp(tree, 'data-ft-sharing-giftcard-modal-notice', '1')[0]) ===
        t('en', 'oauth.sharing.giftCardImageSaved'),
    JSON.stringify({ call: modalSaveCall?.params, notice: textOf(byProp(tree, 'data-ft-sharing-giftcard-modal-notice', '1')[0]) }))
  saveGiftCardImageHandler = async () => ({ ok: true, value: { saved: false, canceled: true } })
  byProp(tree, 'data-ft-sharing-giftcard-modal-download', '1')[0].props.onClick()
  await tick()
  tree = render()
  check('modal Download PNG shows canceled notice when save dialog is canceled',
    textOf(byProp(tree, 'data-ft-sharing-giftcard-modal-notice', '1')[0]) ===
      t('en', 'oauth.sharing.giftCardImageSaveCanceled'))
  saveGiftCardImageHandler = async () => ({ ok: false, message: 'disk write failed' })
  byProp(tree, 'data-ft-sharing-giftcard-modal-download', '1')[0].props.onClick()
  await tick()
  tree = render()
  check('modal Download PNG shows failure notice on IPC error envelope',
    textOf(byProp(tree, 'data-ft-sharing-giftcard-modal-notice', '1')[0]) ===
      t('en', 'oauth.sharing.giftCardImageFailed'))

  // preload copy image: success / failure
  calls.length = 0
  copyGiftCardImageHandler = async () => ({ ok: true, value: { copied: true } })
  byProp(tree, 'data-ft-sharing-giftcard-modal-share-image', '1')[0].props.onClick()
  await tick()
  tree = render()
  const modalCopyCall = calls.filter((c) => c.method === 'modelAuthSharingCopyGiftCardImage').at(-1)
  check('modal Share / Copy Image calls preload copy IPC and confirms image copied',
    modalCopyCall?.params?.pngBase64 === fakePngDataUrl &&
      textOf(byProp(tree, 'data-ft-sharing-giftcard-modal-notice', '1')[0]) ===
        t('en', 'oauth.sharing.giftCardImageCopied'),
    JSON.stringify(modalCopyCall?.params))
  copyGiftCardImageHandler = async () => ({ ok: false, message: 'clipboard denied' })
  byProp(tree, 'data-ft-sharing-giftcard-modal-share-image', '1')[0].props.onClick()
  await tick()
  tree = render()
  check('modal Share / Copy Image shows failure notice on IPC error envelope',
    textOf(byProp(tree, 'data-ft-sharing-giftcard-modal-notice', '1')[0]) ===
      t('en', 'oauth.sharing.giftCardImageFailed'))

  // browser fallbacks when preload methods are absent
  const saveApiFn = window.api.modelAuthSharingSaveGiftCardImage
  const copyApiFn = window.api.modelAuthSharingCopyGiftCardImage
  window.api.modelAuthSharingSaveGiftCardImage = undefined
  saveGiftCardImageHandler = async () => ({ ok: true, value: { saved: true } })
  anchorClicks.length = 0
  byProp(tree, 'data-ft-sharing-giftcard-modal-download', '1')[0].props.onClick()
  await tick()
  tree = render()
  check('absent save IPC falls back to <a download> with data URL + face filename',
    anchorClicks.length === 1 &&
      anchorClicks[0].href === fakePngDataUrl &&
      anchorClicks[0].download === 'fatiaoai-giftcard-emerald.png' &&
      textOf(byProp(tree, 'data-ft-sharing-giftcard-modal-notice', '1')[0]) ===
        t('en', 'oauth.sharing.giftCardImageSaved'),
    JSON.stringify(anchorClicks))
  window.api.modelAuthSharingSaveGiftCardImage = saveApiFn

  window.api.modelAuthSharingCopyGiftCardImage = undefined
  const sharedPayloads = []
  const nav = globalThis.navigator
  nav.share = async (data) => { sharedPayloads.push(data) }
  nav.canShare = () => true
  byProp(tree, 'data-ft-sharing-giftcard-modal-share-image', '1')[0].props.onClick()
  await tick()
  tree = render()
  check('absent copy IPC falls back to Web Share API and confirms image copied',
    sharedPayloads.length === 1 &&
      textOf(byProp(tree, 'data-ft-sharing-giftcard-modal-notice', '1')[0]) ===
        t('en', 'oauth.sharing.giftCardImageCopied'),
    JSON.stringify({ shared: sharedPayloads.length, notice: textOf(byProp(tree, 'data-ft-sharing-giftcard-modal-notice', '1')[0]) }))
  nav.share = undefined
  nav.canShare = undefined

  const clipboardImageWrites = []
  nav.clipboard.write = async (items) => { clipboardImageWrites.push(items) }
  globalThis.ClipboardItem = class FakeClipboardItem { constructor(items) { this.items = items } }
  byProp(tree, 'data-ft-sharing-giftcard-modal-share-image', '1')[0].props.onClick()
  await tick()
  tree = render()
  check('absent copy IPC falls back to navigator.clipboard.write with ClipboardItem',
    clipboardImageWrites.length === 1 &&
      textOf(byProp(tree, 'data-ft-sharing-giftcard-modal-notice', '1')[0]) ===
        t('en', 'oauth.sharing.giftCardImageCopied'),
    JSON.stringify({ writes: clipboardImageWrites.length, notice: textOf(byProp(tree, 'data-ft-sharing-giftcard-modal-notice', '1')[0]) }))
  delete nav.clipboard.write
  delete globalThis.ClipboardItem

  copiedTexts.length = 0
  byProp(tree, 'data-ft-sharing-giftcard-modal-share-image', '1')[0].props.onClick()
  await tick()
  tree = render()
  check('absent copy IPC finally falls back to copying share text and confirms share text copied',
    copiedTexts.includes(buildGiftCardShareText({ amountText: '$2.00', code: activeCode, locale: 'en' })) &&
      textOf(byProp(tree, 'data-ft-sharing-giftcard-modal-notice', '1')[0]) ===
        t('en', 'oauth.sharing.giftCardShareTextCopied'),
    JSON.stringify({ copied: copiedTexts, notice: textOf(byProp(tree, 'data-ft-sharing-giftcard-modal-notice', '1')[0]) }))
  window.api.modelAuthSharingCopyGiftCardImage = copyApiFn

  // controlled modal close
  const openModals = elements(tree).filter((n) => n.props && typeof n.props.open === 'boolean')
  const previewModalNode = openModals.find((n) => n.props.title === t('en', 'oauth.sharing.giftCardPreviewTitle'))
  previewModalNode?.props?.onCancel?.()
  tree = render()
  check('controlled preview modal closes via onCancel and clears its content',
    byProp(tree, 'data-ft-sharing-giftcard-preview-modal', '1').length === 0)

  console.log('\n[20] gift card i18n — 9 locale parity, zero emoji, token CSS')
  const canvasGiftKeys = [
    'giftCardFacePickerLabel', 'giftCardDraftPreviewLabel', 'giftCardFaceCrimson', 'giftCardFaceObsidian', 'giftCardFaceStarlight',
    'giftCardFaceEmerald', 'giftCardFaceChampagne', 'giftCardFaceLantern', 'giftCardCanvasBadge',
    'giftCardCanvasAmount', 'giftCardCanvasCode', 'giftCardCanvasRedeemUrl', 'giftCardCanvasScanCaption',
    'giftCardDownloadPng', 'giftCardShareImage', 'giftCardCopyRedeemLink', 'giftCardCopyShareText',
    'giftCardLargePreview', 'giftCardCardImage', 'giftCardHideAmount', 'giftCardMaskCode',
    'giftCardPreviewTitle', 'giftCardImageSaved', 'giftCardImageSaveCanceled', 'giftCardImageCopied',
    'giftCardRedeemLinkCopied', 'giftCardShareTextCopied', 'giftCardImageFailed', 'giftCardShareText',
    'giftCardShareTextNoAmount',
  ].map((k) => `oauth.sharing.${k}`)
  const tokens = (value) => JSON.stringify([...String(value).matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort())
  const localePacks = Object.fromEntries(['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant'].map((loc) => [
    loc, JSON.parse(readFileSync(join(HERE, '..', 'i18n', 'locales', `${loc}.json`), 'utf8')),
  ]))
  for (const key of canvasGiftKeys) {
    const zhVal = t('zh', key)
    const enVal = t('en', key)
    check(`${key} exists in zh/en with distinct non-empty copy`,
      MESSAGE_KEYS.has(key) && !!zhVal && zhVal !== key && !!enVal && enVal !== key && zhVal !== enVal,
      JSON.stringify({ zhVal, enVal }))
    for (const [loc, pack] of Object.entries(localePacks)) {
      const value = pack[key]
      check(`built-in ${loc} translates ${key} natively with matching placeholders`,
        typeof value === 'string' && value.length > 0 && value !== enVal && value !== zhVal &&
          tokens(value) === tokens(zhVal) &&
          !/fatiao/.test(value) &&
          (!['ar', 'es', 'ru', 'vi'].includes(loc) || !/[\u3040-\u30ff\u3400-\u9fff]/.test(value)),
        JSON.stringify({ loc, value, enVal, zhVal }))
    }
  }
  const faceKeys = GIFT_CARD_FACES.map((face) => face.labelKey)
  check('all 6 face label keys exist across zh/en and all 7 locale packs',
    faceKeys.every((key) => MESSAGE_KEYS.has(key) && t('zh', key) && t('en', key) &&
      Object.values(localePacks).every((pack) => typeof pack[key] === 'string' && pack[key].length > 0)))

  const modalSrcForAudit = readFileSync(join(HERE, 'FatiaoSharingModal.tsx'), 'utf8')
  const canvasSrcForAudit = readFileSync(join(HERE, 'giftCardCanvas.ts'), 'utf8')
  const qrSrcForAudit = readFileSync(join(HERE, 'giftCardQr.ts'), 'utf8')
  check('gift card .ts/.tsx sources contain zero Extended_Pictographic emoji',
    !/\p{Extended_Pictographic}/u.test(modalSrcForAudit) &&
      !/\p{Extended_Pictographic}/u.test(canvasSrcForAudit) &&
      !/\p{Extended_Pictographic}/u.test(qrSrcForAudit))
  check('gift card modal keeps no static Modal.info/confirm and no document keydown listener',
    !/Modal\.(confirm|info|success|error|warning)\s*\(/.test(modalSrcForAudit) &&
      !/document\.addEventListener\s*\(\s*['"]keydown/.test(modalSrcForAudit))
  check('gift card modal has no static binary import and uses controlled preview Modal',
    !/import\s+[^;\n]*from\s+['"][^'"]+\.(png|jpe?g|gif|svg|webp)['"]/.test(modalSrcForAudit) &&
      /<Modal\s+open=\{Boolean\(previewCard\)\}/.test(modalSrcForAudit) &&
      /destroyOnHidden/.test(modalSrcForAudit))
  const cssBlock = appCssSrc.slice(appCssSrc.indexOf('.ft-sharing-giftcard-count'), appCssSrc.indexOf('/* ── Blocking approval card'))
  check('gift card CSS block has new preview/swatch classes and zero forbidden literals',
    cssBlock.includes('.ft-sharing-giftcard-face-swatch') &&
      cssBlock.includes('.ft-sharing-giftcard-preview-canvas') &&
      !/box-shadow\s*:/.test(cssBlock) &&
      !/#[0-9a-fA-F]{3,6}\b/.test(cssBlock) &&
      !/rgba?\(/.test(cssBlock) &&
      !/border-radius\s*:\s*[^;]*\d+px/.test(cssBlock),
    cssBlock.slice(-400))
  check('mask helper used by canvas matches prototype', maskGiftCardCode(activeCode) === 'FTGC-****-****-****-XXXX')

  // ── [21] runtime policy version gate + policyDisabled normalization/banner ──
  console.log('\n[21] runtime policy versionGate, policyVersion, policyDisabled')
  const lane2bGateBlocked = {
    status: 'blocked',
    currentVersion: '3.6.6',
    minSharingVersion: '3.7.0',
    noticeZh: '请通过 Steam 更新 Fatiao Agent',
    noticeEn: 'Please update Fatiao Agent via Steam',
  }
  const lane2bNorm = normalizeSharingSnapshot(baseSnapshot({
    versionGate: lane2bGateBlocked,
    policyVersion: 42,
    providers: [
      { providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, state: 'on', paused: false, matchedModelCount: 1, matchedModels: ['m1'], policyDisabled: true },
      { providerId: 'kimi-oauth', displayName: 'Kimi', signedIn: true, state: 'on', paused: false, matchedModelCount: 1, matchedModels: ['m2'], policyDisabled: false },
    ],
  }))
  check('normalizeSharingSnapshot preserves versionGate fields', lane2bNorm?.versionGate?.status === 'blocked' &&
    lane2bNorm?.versionGate?.currentVersion === '3.6.6' &&
    lane2bNorm?.versionGate?.minSharingVersion === '3.7.0' &&
    lane2bNorm?.versionGate?.noticeZh === '请通过 Steam 更新 Fatiao Agent' &&
    lane2bNorm?.versionGate?.noticeEn === 'Please update Fatiao Agent via Steam',
    JSON.stringify(lane2bNorm?.versionGate))
  check('normalizeSharingSnapshot preserves policyVersion', lane2bNorm?.policyVersion === 42, String(lane2bNorm?.policyVersion))
  check('normalizeSharingSnapshot preserves policyDisabled only when true',
    lane2bNorm?.providers.find((p) => p.providerId === 'deepseek-oauth')?.policyDisabled === true &&
    lane2bNorm?.providers.find((p) => p.providerId === 'kimi-oauth')?.policyDisabled === undefined,
    JSON.stringify(lane2bNorm?.providers))
  check('normalizeVersionGate rejects malformed status', normalizeVersionGate({ status: 'weird', currentVersion: '1' }) === undefined &&
    normalizeVersionGate({ status: 'ok', currentVersion: '3.7.0' })?.status === 'ok')
  const lane2bRuntimeWrapped = normalizeRuntimePolicyStatus({
    ok: true,
    value: { policyVersion: 9, source: 'http', versionGate: { status: 'update_available', currentVersion: '3.7.0', recommendedVersion: '3.8.0' } },
  })
  const lane2bRuntimeBare = normalizeRuntimePolicyStatus({
    policyVersion: 10,
    source: 'default',
    versionGate: { status: 'ok', currentVersion: '3.7.0' },
  })
  check('normalizeRuntimePolicyStatus unwraps {ok,value} and bare status payloads',
    lane2bRuntimeWrapped?.policyVersion === 9 &&
    lane2bRuntimeWrapped?.versionGate?.status === 'update_available' &&
    lane2bRuntimeBare?.policyVersion === 10 &&
    lane2bRuntimeBare?.versionGate?.status === 'ok',
    JSON.stringify({ lane2bRuntimeWrapped, lane2bRuntimeBare }))
  check('pickVersionGateNotice matches zh and en with cross-locale fallback',
    pickVersionGateNotice(lane2bGateBlocked, 'zh') === lane2bGateBlocked.noticeZh &&
    pickVersionGateNotice(lane2bGateBlocked, 'en') === lane2bGateBlocked.noticeEn &&
    pickVersionGateNotice({ status: 'blocked', currentVersion: '1', noticeZh: '仅中文' }, 'en') === '仅中文' &&
    pickVersionGateNotice({ status: 'blocked', currentVersion: '1', noticeEn: 'English only' }, 'zh') === 'English only' &&
    pickVersionGateNotice({ status: 'ok', currentVersion: '1' }, 'en') === null)

  const lane2bOkTree = await mount(props({
    locale: 'en',
    status: baseSnapshot({ versionGate: { status: 'ok', currentVersion: '3.7.0' } }),
  }))
  check('modal omits version gate banner for status ok',
    byProp(lane2bOkTree, 'data-ft-sharing-version-gate', 'blocked').length === 0 &&
    byProp(lane2bOkTree, 'data-ft-sharing-version-gate', 'update_available').length === 0)
  const lane2bBlockedTree = await mount(props({
    locale: 'en',
    status: baseSnapshot({ versionGate: lane2bGateBlocked }),
  }))
  const lane2bBlockedBanner = byProp(lane2bBlockedTree, 'data-ft-sharing-version-gate', 'blocked')
  check('modal renders blocked version gate with role alert, versions and en notice',
    lane2bBlockedBanner.length === 1 &&
    lane2bBlockedBanner[0]?.props?.role === 'alert' &&
    textOf(lane2bBlockedBanner[0]).includes('3.6.6') &&
    textOf(lane2bBlockedBanner[0]).includes('3.7.0') &&
    textOf(lane2bBlockedBanner[0]).includes('Steam') &&
    textOf(byProp(lane2bBlockedTree, 'data-ft-version-gate-notice', '1')[0]) === lane2bGateBlocked.noticeEn,
    textOf(lane2bBlockedBanner[0]))
  const lane2bUpdateTree = await mount(props({
    locale: 'zh',
    status: baseSnapshot({
      versionGate: { status: 'update_available', currentVersion: '3.7.0', recommendedVersion: '3.8.0', noticeZh: '中文自定义提示', noticeEn: 'English notice' },
    }),
  }))
  const lane2bUpdateBanner = byProp(lane2bUpdateTree, 'data-ft-sharing-version-gate', 'update_available')
  check('modal renders update_available version gate with role status, zh notice matched',
    lane2bUpdateBanner.length === 1 &&
    lane2bUpdateBanner[0]?.props?.role === 'status' &&
    textOf(lane2bUpdateBanner[0]).includes('3.8.0') &&
    textOf(byProp(lane2bUpdateTree, 'data-ft-version-gate-notice', '1')[0]) === '中文自定义提示',
    textOf(lane2bUpdateBanner[0]))

  delete globalThis.document
  // closed modal renders nothing
  check('closed modal renders nothing', render(props({ open: false })).length === 0)
} finally {
  Runtime.reset()
  rmSync(STUB_DIR, { recursive: true, force: true })
}

console.log(`\nfatiaoSharingModal.selfcheck: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
