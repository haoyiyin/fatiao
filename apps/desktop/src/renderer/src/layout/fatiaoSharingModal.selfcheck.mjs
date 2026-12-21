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

const REACT_SRC = `let state={slots:[],effects:[],cleanups:[],effectsRan:false},cursor=0;function flatten(l){const o=[];const p=v=>{if(v===null||v===undefined||v===false||v===true)return;if(Array.isArray(v)){for(const x of v)p(x);return}o.push(v)};for(const v of l)p(v);return o}function node(t,p,c){const tag=t&&typeof t==='object'&&t.__tag?t.__tag:t;return{type:tag,props:p||{},children:flatten(c)}}export const Fragment=Symbol.for('react.fragment');export function createElement(t,p,...c){return node(t,p,c)};export function jsx(t,p){return node(t,p,p&&p.children!=null?[p.children]:[])};export const jsxs=jsx;export const jsxDEV=jsx;export function useState(i){const c=cursor++;if(!(c in state.slots))state.slots[c]=typeof i==='function'?i():i;const s=v=>{state.slots[c]=typeof v==='function'?v(state.slots[c]):v};return[state.slots[c],s]};export function useRef(i){const c=cursor++;if(!(c in state.slots))state.slots[c]={current:i};return state.slots[c]};export function useEffect(f){if(state.effectsRan)return;state.effects.push(f)};export function useCallback(f){return f};export function useMemo(f){return f()};export const __rt={begin(){cursor=0},async flush(){const fs=state.effects.splice(0,state.effects.length);for(const fn of fs){const cl=fn();if(typeof cl==='function')state.cleanups.push(cl)}state.effectsRan=true;await new Promise(r=>setTimeout(r,5))},reset(){for(const c of state.cleanups.splice(0,state.cleanups.length))c();state.slots.length=0;state.effects.length=0;state.effectsRan=false;cursor=0}};globalThis.__ftReactRuntime=__rt;globalThis.React={createElement,Fragment};export default{createElement,Fragment,useState,useEffect,useRef,useCallback,useMemo}`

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

globalThis.window = {
  api: {
    modelAuthSharingGetStatus: async (opts) => {
      calls.push({ method: 'modelAuthSharingGetStatus', opts })
      return { ok: true, value: currentSnapshot }
    },
    modelAuthSharingRequestPayout: async (params) => {
      calls.push({ method: 'modelAuthSharingRequestPayout', params })
      return payoutHandler(params)
    },
    modelAuthSharingTransferToBalance: async (params) => {
      calls.push({ method: 'modelAuthSharingTransferToBalance', params })
      return transferHandler(params)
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
  FatiaoSharingModal,
  formatHistoryTimestamp,
  formatUsdFromUnits,
  isValidBscAddress,
  normalizeSharingSnapshot,
  parseUsdToUnits,
  sharingMasterState,
  sharingProviderState,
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
const VALID_ADDR = '0x' + 'aB'.repeat(20)

try {
  // ── source guards ────────────────────────────────────────────────────────
  console.log('\n[1] source guards')
  const modalSrc = readFileSync(join(HERE, 'FatiaoSharingModal.tsx'), 'utf8')
  check('no Modal.confirm/info static call', !/Modal\.(confirm|info|success|error|warning)\s*\(/.test(modalSrc))
  check('no document keydown listener (antd owns Escape)', !/document\.addEventListener\s*\(\s*['"]keydown/.test(modalSrc))
  check('BSC address regex is anchored 0x + 40 hex', /\/\^0x\[0-9a-fA-F\]\{40\}\$\//.test(modalSrc))
  check('transfer submit is gated on the confirmation checkbox', /transferConfirmed/.test(modalSrc) && /data-ft-sharing-transfer-confirm="1"/.test(modalSrc))
  check('all modelAuthSharing* calls are typeof-guarded', (modalSrc.match(/typeof window\.api\.modelAuthSharing/g) ?? []).length >= 3, `count=${(modalSrc.match(/typeof window\.api\.modelAuthSharing/g) ?? []).length}`)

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
  check('normalize reads payout canonical fields (netUsd/failureReason/nullables)',
    norm?.payouts[0]?.netUsd === '5.82000000' && norm?.payouts[0]?.grossUsd === '6.00000000' && norm?.payouts[0]?.txHash === null && norm?.payouts[0]?.failureReason === null && norm?.payouts[0]?.completedAt === null &&
    norm?.payouts[1]?.failureReason === 'gas too low' && norm?.payouts[1]?.netUsd === '')
  check('normalize reads transfer canonical fields', norm?.transfers[0]?.amountUnits === '200000000' && norm?.transfers[0]?.amountUsd === '2.00000000')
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

  // ── i18n parity for sharing keys ─────────────────────────────────────────
  console.log('\n[3] i18n parity')
  const sharingKeys = [...MESSAGE_KEYS].filter((k) => k.startsWith('oauth.sharing.'))
  check('sharing keys registered in MESSAGE_KEYS', sharingKeys.length >= 30, `count=${sharingKeys.length}`)
  for (const loc of ['zh', 'en']) {
    const missing = sharingKeys.filter((k) => !t(loc, k) || t(loc, k) === k)
    check(`all sharing keys present in ${loc}`, missing.length === 0, missing.slice(0, 3).join(','))
  }
  check('zh status labels are exactly 开启/暂停', t('zh', 'oauth.sharing.statusOn') === '开启' && t('zh', 'oauth.sharing.statusPaused') === '暂停')
  check('en status labels are exactly On/Paused', t('en', 'oauth.sharing.statusOn') === 'On' && t('en', 'oauth.sharing.statusPaused') === 'Paused')
  for (const loc of ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']) {
    const packPath = join(HERE, '..', '..', '..', '..', 'resources', 'plugins', `locale-${loc}`, 'hostLocales.json')
    const pack = JSON.parse(readFileSync(packPath, 'utf8'))[loc]
    const missing = sharingKeys.filter((k) => !pack[k])
    check(`all sharing keys present in locale-${loc} pack`, missing.length === 0, missing.slice(0, 3).join(','))
  }
  const zhHant = JSON.parse(readFileSync(join(HERE, '..', '..', '..', '..', 'resources', 'plugins', 'locale-zh-hant', 'hostLocales.json'), 'utf8'))['zh-hant']
  check('zh-hant status labels are 開啟/暫停', zhHant['oauth.sharing.statusOn'] === '開啟' && zhHant['oauth.sharing.statusPaused'] === '暫停')

  // ── withdraw tab ─────────────────────────────────────────────────────────
  console.log('\n[4] withdraw tab')
  currentSnapshot = baseSnapshot()
  statusUpdates = []; balanceChanges = 0; calls.length = 0
  let tree = await mount()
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
  check('payout history lists existing payouts', byProp(tree, 'data-ft-sharing-payout-history', '1').length === 1 && texts(tree).join(' ').includes('pay-1') === false && texts(tree).join(' ').includes('0x1111'))
  check('payout history shows netUsd with grossUsd fallback and failureReason',
    texts(tree).join(' ').includes('$5.82') && texts(tree).join(' ').includes('$1.00') && texts(tree).join(' ').includes('gas too low'),
    texts(tree).join(' '))
  // invalid address
  byProp(tree, 'data-ft-sharing-payout-address', '1')[0].props.onChange({ target: { value: '0xzz' } })
  tree = render()
  check('invalid address shows address error', byProp(tree, 'data-ft-sharing-address-error', '1').length === 1 && texts(tree).join(' ').includes(t('en', 'oauth.sharing.addressInvalid')))
  check('invalid address keeps submit disabled', byProp(tree, 'data-ft-sharing-payout-submit', '1')[0]?.props.disabled === true)
  // valid address + amount above available
  byProp(tree, 'data-ft-sharing-payout-address', '1')[0].props.onChange({ target: { value: VALID_ADDR } })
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
  check('valid address+amount enables submit', byProp(tree, 'data-ft-sharing-payout-submit', '1')[0]?.props.disabled === false)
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
  check('submit calls RequestPayout with amount+address+idempotencyKey', payoutCall?.params?.destinationAddress === VALID_ADDR && payoutCall?.params?.amountUsd === '12.3456' && typeof payoutCall?.params?.idempotencyKey === 'string' && payoutCall.params.idempotencyKey.length > 0, JSON.stringify(payoutCall?.params))
  check('withdraw success banner shows', texts(tree).join(' ').includes(t('en', 'oauth.sharing.withdrawSuccess')))
  check('withdraw success updates parent status from nested value.status', statusUpdates.length >= 1 && statusUpdates.at(-1)?.earnings?.availableUsd === '0.00000000' && statusUpdates.at(-1)?.enabled === true, JSON.stringify(statusUpdates.at(-1)))

  // bsc disabled
  console.log('\n[5] bsc disabled')
  currentSnapshot = baseSnapshot({ earnings: { ...baseSnapshot().earnings, bscPayoutsEnabled: false } })
  tree = await mount(props({ status: currentSnapshot }))
  check('bsc disabled hint shown', texts(tree).join(' ').includes(t('en', 'oauth.sharing.bscDisabledHint')))
  byProp(tree, 'data-ft-sharing-payout-address', '1')[0].props.onChange({ target: { value: VALID_ADDR } })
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
  byProp(tree, 'data-ft-sharing-payout-address', '1')[0].props.onChange({ target: { value: VALID_ADDR } })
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
  byProp(tree, 'data-ft-sharing-payout-address', '1')[0].props.onChange({ target: { value: VALID_ADDR } })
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
  check('normalizeSharingSnapshot defaults maxConcurrency=3 and maxRpm=20 when absent',
    norm?.providers[0]?.maxConcurrency === 3 && norm?.providers[0]?.maxRpm === 20,
    JSON.stringify({ maxConcurrency: norm?.providers[0]?.maxConcurrency, maxRpm: norm?.providers[0]?.maxRpm }))

  const providerDowngrade = {
    downgraded: true,
    requestedModel: 'gpt-6.3-astra',
    actualModel: 'gpt-5.6-luna',
    reason: 'engine_id_mismatch',
    source: 'probe',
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
      && chatgptNorm?.downgrade?.probeCooldownUntil === '2026-02-01T00:05:00.000Z',
    JSON.stringify(chatgptNorm?.downgrade))
  check('normalizeSharingSnapshot preserves top-level chatgptDowngrade',
    limitsNorm?.chatgptDowngrade?.downgraded === true
      && limitsNorm?.chatgptDowngrade?.requestedModel === 'gpt-6.3-astra'
      && limitsNorm?.chatgptDowngrade?.actualModel === 'gpt-5.6-luna'
      && limitsNorm?.chatgptDowngrade?.reason === 'engine_id_mismatch',
    JSON.stringify(limitsNorm?.chatgptDowngrade))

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
  check('sharingProviderState forces paused for downgraded chatgpt-api even when master is on',
    sharingProviderState(downgradedActiveMaster, 'chatgpt-api') === 'paused',
    sharingProviderState(downgradedActiveMaster, 'chatgpt-api'))
  const downgradedTopLevel = normalizeSharingSnapshot(baseSnapshot({
    enabled: true,
    state: 'on',
    chatgptDowngrade: { downgraded: true, actualModel: 'gpt-5.6-luna' },
    providers: [
      { providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, paused: false, state: 'on' },
    ],
  }))
  check('sharingProviderState forces paused for top-level chatgptDowngrade too',
    sharingProviderState(downgradedTopLevel, 'chatgpt-api') === 'paused',
    sharingProviderState(downgradedTopLevel, 'chatgpt-api'))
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

  // closed modal renders nothing
  check('closed modal renders nothing', render(props({ open: false })).length === 0)
} finally {
  Runtime.reset()
  rmSync(STUB_DIR, { recursive: true, force: true })
}

console.log(`\nfatiaoSharingModal.selfcheck: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
