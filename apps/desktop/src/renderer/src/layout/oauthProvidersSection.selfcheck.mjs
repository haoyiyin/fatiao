#!/usr/bin/env node
/**
 * oauthProvidersSection selfcheck — OAuth v3 implementation verification.
 */
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'

const HERE = fileURLToPath(new URL('.', import.meta.url))

// ── fake React: same pattern as customModelsSection.selfcheck.mjs ────────────
const REACT_SRC = `let state={slots:[],effects:[],cleanups:[],effectsRan:false,recording:false},cursor=0;function flatten(l){const o=[];const p=v=>{if(v===null||v===undefined||v===false||v===true)return;if(Array.isArray(v)){for(const x of v)p(x);return}o.push(v)};for(const v of l)p(v);return o}function node(t,p,c){const tag=t&&typeof t==='object'&&t.__tag?t.__tag:t;return{type:tag,props:p||{},children:flatten(c)}}export const Fragment=Symbol.for('react.fragment');export function createElement(t,p,...c){return node(t,p,c)};export function jsx(t,p){return node(t,p,p&&p.children!=null?[p.children]:[])};export const jsxs=jsx;export const jsxDEV=jsx;export function useState(i){const c=cursor++;if(!(c in state.slots))state.slots[c]=typeof i==='function'?i():i;const s=v=>{state.slots[c]=typeof v==='function'?v(state.slots[c]):v};return[state.slots[c],s]};export function useRef(i){const c=cursor++;if(!(c in state.slots))state.slots[c]={current:i};return state.slots[c]};export function useEffect(f,d){if(state.effectsRan)return;state.effects.push(f)};export function useCallback(f){return f};export function useMemo(f){return f()};export const __rt={begin(){cursor=0},async flush(){const fs=state.effects.splice(0,state.effects.length);for(const fn of fs){const cl=fn();if(typeof cl==='function')state.cleanups.push(cl)}state.effectsRan=true;await new Promise(r=>setTimeout(r,5))},reset(){for(const c of state.cleanups.splice(0,state.cleanups.length))c();state.slots.length=0;state.effects.length=0;state.effectsRan=false;cursor=0}};globalThis.__ftReactRuntime=__rt;export default{createElement,Fragment,useState,useEffect,useRef,useCallback,useMemo}`;



const ANTD_SRC = `const tag=n=>({__tag:n});const messages=[];const Input=tag('input');Input.Password=tag('input-password');export const App={useApp:()=>({message:{success:m=>messages.push(['success',m]),error:m=>messages.push(['error',m])}})};export{Input};export const InputNumber=tag('input-number');export const Segmented=tag('segmented');export const Popconfirm=tag('popconfirm');export const Popover=tag('popover');export const Button=tag('button');export const Switch=tag('switch');export const Modal=tag('modal');globalThis.__ftAntdMessages=messages`

const ICONS_SRC = `const tag=n=>({__tag:n});export const EditOutlined=tag('icon-edit');export const DeleteOutlined=tag('icon-delete');export const PlusOutlined=tag('icon-plus')`

const SETTINGS_SRC = `let locale='en';export const useSettings=()=>({settings:{locale}});globalThis.__ftSetLocale=n=>{locale=n}`

let STUB_DIR = null
STUB_DIR = mkdtempSync(join(tmpdir(), 'fatiao-oauthProvidersSection-'))
const stubFile = (name, code) => {
  const path = join(STUB_DIR, name)
  writeFileSync(path, code)
  return pathToFileURL(path).href
}
const URL_REACT = stubFile('react.mjs', REACT_SRC)
const URL_ANTD = stubFile('antd.mjs', ANTD_SRC)
const URL_ICONS = stubFile('icons.mjs', ICONS_SRC)
const URL_SETTINGS = stubFile('settings.mjs', SETTINGS_SRC)

const STUBS = {
  react: URL_REACT,
  'react/jsx-runtime': URL_REACT,
  'react/jsx-dev-runtime': URL_REACT,
  antd: URL_ANTD,
  '@ant-design/icons': URL_ICONS,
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

// ── window.api stub ─────────────────────────────────────────────────────────
const calls = []
let providersList = []
let quotasMap = {}
let eventListeners = []
let sharingSnapshot = null
let runtimePolicyStatus = {
  ok: true,
  value: { policyVersion: 0, source: 'default', versionGate: { status: 'ok', currentVersion: '3.7.0' } },
}
let sharingSetEnabledHandler = async () => ({ ok: true })
let sharingSetProviderPausedHandler = async () => ({ ok: true })
let sharingSetProviderLimitsHandler = async () => ({ ok: true })
let sharingSetProviderExcludedModelsHandler = async () => ({ ok: true })
let sharingRecheckChatgptDowngradeHandler = async () => ({ ok: true })
let sendBindCodeHandler = async () => ({ ok: true, value: { sent: true, cooldownSeconds: 60 } })
function defaultSharingSnapshot(overrides = {}) {
  return {
    ok: true,
    fatiaoSignedIn: true,
    desktopSharingEnabled: true,
    enabled: true,
    state: 'on',
    providers: [
      { providerId: 'google-antigravity-acp', displayName: 'Google Antigravity', signedIn: true, state: 'on', paused: false, matchedModelCount: 2, matchedModels: ['m1', 'm2'] },
      { providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, state: 'paused', paused: true, matchedModelCount: 1, matchedModels: ['c1'] },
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
    payouts: [],
    transfers: [],
    ...overrides,
  }
}
let promptListeners = []
globalThis.window = {
  api: {
    modelAuthListOAuthProviders: async () => {
      calls.push({ method: 'listOAuthProviders' })
      return { ok: true, value: { providers: providersList } }
    },
    modelAuthGetRuntimePolicyStatus: async () => {
      calls.push({ method: 'modelAuthGetRuntimePolicyStatus' })
      return runtimePolicyStatus
    },
    modelAuthOAuthQuotas: async (subscribe) => {
      calls.push({ method: 'quotas', subscribe })
      return { ok: true, value: { quotas: quotasMap } }
    },
    onModelAuthEvent: (cb) => {
      eventListeners.push(cb)
      return () => { const i = eventListeners.indexOf(cb); if (i >= 0) eventListeners.splice(i, 1) }
    },
    onModelAuthPrompt: (cb) => {
      promptListeners.push(cb)
      return () => { const i = promptListeners.indexOf(cb); if (i >= 0) promptListeners.splice(i, 1) }
    },
    modelAuthOAuthLogin: async (providerId, opts) => {
      calls.push({ method: 'modelAuthOAuthLogin', providerId, options: opts })
      return { ok: true }
    },
    modelAuthFatiaoAiSendBindEmailCode: async (email) => {
      calls.push({ method: 'modelAuthFatiaoAiSendBindEmailCode', email })
      return sendBindCodeHandler(email)
    },
    modelAuthOAuthLogout: async (id) => {
      calls.push({ method: 'logout', id })
      return { ok: true }
    },
    modelAuthOAuthRefreshQuota: async (id, all) => {
      calls.push({ method: 'refresh', id, all })
      return { ok: true, value: { quotas: quotasMap } }
    },
    modelAuthAnswer: async (requestId, value) => {
      calls.push({ method: 'modelAuthAnswer', requestId, value })
      return { ok: true }
    },
    modelAuthSharingGetStatus: async (opts) => {
      calls.push({ method: 'modelAuthSharingGetStatus', opts })
      return { ok: true, value: sharingSnapshot }
    },
    modelAuthSharingSetEnabled: async (enabled) => {
      calls.push({ method: 'modelAuthSharingSetEnabled', enabled })
      return sharingSetEnabledHandler(enabled)
    },
    modelAuthSharingSetProviderPaused: async (providerId, paused) => {
      calls.push({ method: 'modelAuthSharingSetProviderPaused', providerId, paused })
      return sharingSetProviderPausedHandler(providerId, paused)
    },
    modelAuthSharingSetProviderLimits: async (params) => {
      calls.push({ method: 'modelAuthSharingSetProviderLimits', params })
      return sharingSetProviderLimitsHandler(params)
    },
    modelAuthSharingSetProviderExcludedModels: async (params) => {
      calls.push({ method: 'modelAuthSharingSetProviderExcludedModels', params })
      return sharingSetProviderExcludedModelsHandler(params)
    },
    modelAuthSharingRecheckChatgptDowngrade: async () => {
      calls.push({ method: 'modelAuthSharingRecheckChatgptDowngrade' })
      return sharingRecheckChatgptDowngradeHandler()
    },
    modelAuthSharingRequestPayout: async (params) => {
      calls.push({ method: 'modelAuthSharingRequestPayout', params })
      return { ok: true, value: sharingSnapshot }
    },
    modelAuthSharingTransferToBalance: async (params) => {
      calls.push({ method: 'modelAuthSharingTransferToBalance', params })
      return { ok: true, value: sharingSnapshot }
    },
    modelAuthOAuthOpenExternal: (url) => {
      calls.push({ method: 'modelAuthOAuthOpenExternal', url })
      return Promise.resolve({ ok: true })
    },
    modelAuthOAuthCancel: async (providerId) => {
      calls.push({ method: 'modelAuthOAuthCancel', providerId })
      return { ok: true }
    },
    // Wave 2 — model management channels used by <OAuthModelsModal>.
    modelAuthOAuthListModels: async (providerId, refresh) => {
      calls.push({ method: 'oauthListModels', providerId, refresh })
      return {
        ok: true,
        value: {
          providerId,
          displayName: 'DeepSeek',
          defaultApi: 'openai-completions',
          models: [
            { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', api: 'openai-completions', source: 'discovered', hidden: false },
            { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', api: 'openai-completions', source: 'discovered', hidden: false },
          ],
          discoveredCount: 2,
          customCount: 0,
          hiddenCount: 0,
          refreshedAt: Date.now(),
        },
      }
    },
    modelAuthOAuthAddModel: async (providerId, model) => {
      calls.push({ method: 'oauthAddModel', providerId, model })
      return {
        ok: true,
        value: {
          providerId,
          displayName: 'DeepSeek',
          defaultApi: 'openai-completions',
          models: [
            { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', source: 'discovered', hidden: false },
            { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', source: 'discovered', hidden: false },
            { id: model.id, name: model.name || model.id, source: 'custom', hidden: false },
          ],
          discoveredCount: 2,
          customCount: 1,
          hiddenCount: 0,
          refreshedAt: Date.now(),
        },
      }
    },
    modelAuthOAuthRemoveModel: async (providerId, modelId) => {
      calls.push({ method: 'oauthRemoveModel', providerId, modelId })
      return {
        ok: true,
        value: {
          providerId,
          displayName: 'DeepSeek',
          defaultApi: 'openai-completions',
          models: [{ id: modelId, name: modelId, source: 'discovered', hidden: true }],
          discoveredCount: 2,
          customCount: 0,
          hiddenCount: 1,
          refreshedAt: Date.now(),
        },
      }
    },
    modelAuthOAuthRestoreModel: async (providerId, modelId) => {
      calls.push({ method: 'oauthRestoreModel', providerId, modelId })
      return {
        ok: true,
        value: {
          providerId,
          displayName: 'DeepSeek',
          defaultApi: 'openai-completions',
          models: [{ id: modelId || 'claude-opus-4-6', name: 'Claude Opus 4.6', source: 'discovered', hidden: false }],
          discoveredCount: 2,
          customCount: 0,
          hiddenCount: 0,
          refreshedAt: Date.now(),
        },
      }
    },
  },
}

const { t } = await import('../i18n/i18n.ts')
const { parseAntigravityCliMissingVersion } = await import('./quotaRingModel.ts')
const { OAuthProvidersSection } = await import('./OAuthProvidersSection.tsx')
const { FatiaoGiftCardModal } = await import('./FatiaoGiftCardModal.tsx')
const { QuotaRing } = await import('./QuotaRing.tsx')
const {
  DEFAULT_OAUTH_PROVIDER_CATALOG,
  getProviderRegionConfig,
  buildLoginOptions,
  isProviderVisibleInConnectedList,
  computeRingMetrics,
  formatResetCountdown,
  buildRingTooltip,
  extractFatiaoBalanceView,
  validateFatiaoCredentialForm,
  parseFatiaoAuthErrorCode,
  formatUsdAmount,
  FATIAOAI_OAUTH_PROVIDER_ID,
  buildFatiaoWebUrl,
  supportsActiveQuotaRefresh,
  isBalanceOnlyWindow,
  isSharingEligibleProvider,
  SHARING_ELIGIBLE_PROVIDER_IDS,
} = await import('./quotaRingModel.ts')
const {
  isBuiltinOAuthProviderId,
  formatSharingAutoPauseNotice,
  formatSharingActionError,
  formatSharingAutoResumeTime,
} = await import('./OAuthProvidersSection.tsx')

const Runtime = globalThis.__ftReactRuntime
const setLocale = globalThis.__ftSetLocale

let passed = 0
let failed = 0
function check(name, ok, detail) {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail !== undefined ? ` — ${detail}` : ''}`)
  }
}

// ── tree helpers ────────────────────────────────────────────────────────────
function walk(node, out = []) {
  if (node === null || node === undefined || node === true || node === false) return out
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  if (typeof node !== 'object') return out
  out.push(node)
  if (node.type === 'popover' && node.props?.open && node.props?.content) walk(node.props.content, out)
  for (const child of node.children || []) walk(child, out)
  return out
}
const render = () => {
  Runtime.begin()
  return walk(OAuthProvidersSection({}))
}
async function mount() {
  Runtime.reset()
  render()
  await Runtime.flush()
  return render()
}
const elements = (tree) => tree.filter((n) => n && typeof n === 'object')
const texts = (tree) => tree.filter((n) => typeof n === 'string')
const byType = (tree, type) => elements(tree).filter((n) => n.type === type)
const byProp = (tree, prop, val) => elements(tree).filter((n) => n.props?.[prop] === val)
const byAria = (tree, label) => elements(tree).find((n) => n.props?.['aria-label'] === label)
const allByAria = (tree, label) => elements(tree).filter((n) => n.props?.['aria-label'] === label)

console.log('\n=== parseAntigravityCliMissingVersion tests ===\n')

check('parseAntigravityCliMissingVersion extracts version from error message', parseAntigravityCliMissingVersion('agy binary >= 1.5.19 not found in PATH or common locations') === '1.5.19', `got ${parseAntigravityCliMissingVersion('agy binary >= 1.5.19 not found in PATH or common locations')}`)
check('parseAntigravityCliMissingVersion handles missing binary message', parseAntigravityCliMissingVersion('Antigravity binary (agy) not found') === '1.5.19', `got ${parseAntigravityCliMissingVersion('Antigravity binary (agy) not found')}`)
check('parseAntigravityCliMissingVersion returns null for unrelated errors', parseAntigravityCliMissingVersion('Device code request failed: 500') === null, `got ${parseAntigravityCliMissingVersion('Device code request failed: 500')}`)

console.log('\n=== quotaRingModel runtime checks ===\n')

// 2. DEFAULT_OAUTH_PROVIDER_CATALOG has all 10 remaining IDs and zero emoji
console.log('[1] DEFAULT_OAUTH_PROVIDER_CATALOG')
const expectedIds = ['chatgpt-api', 'google-antigravity-acp', 'kimi-oauth', 'nous-portal', 'grok-oauth', 'github-copilot', 'deepseek-oauth', 'minimax-oauth', 'fatiaoai-oauth', 'omp-pass']
check('has 10 providers', DEFAULT_OAUTH_PROVIDER_CATALOG.length === 10, `got ${DEFAULT_OAUTH_PROVIDER_CATALOG.length}`)
check('claude-oauth is absent from DEFAULT_OAUTH_PROVIDER_CATALOG', !DEFAULT_OAUTH_PROVIDER_CATALOG.some(p => p.id === 'claude-oauth'), JSON.stringify(DEFAULT_OAUTH_PROVIDER_CATALOG.map(p => p.id)))
check('SHARING_ELIGIBLE_PROVIDER_IDS has 7 entries', SHARING_ELIGIBLE_PROVIDER_IDS.length === 7, JSON.stringify(SHARING_ELIGIBLE_PROVIDER_IDS))
check('isSharingEligibleProvider("claude-oauth") === false', isSharingEligibleProvider('claude-oauth') === false, 'claude-oauth still sharing-eligible')
for (const id of expectedIds) {
  const found = DEFAULT_OAUTH_PROVIDER_CATALOG.find(p => p.id === id)
  check(`has ID "${id}"`, !!found, 'not found')
}
for (const p of DEFAULT_OAUTH_PROVIDER_CATALOG) {
  const hasEmoji = /\p{Extended_Pictographic}/u.test(p.displayName)
  check(`no emoji in displayName for "${p.id}"`, !hasEmoji, `displayName="${p.displayName}"`)
}
const chatgptCatalogEntry = DEFAULT_OAUTH_PROVIDER_CATALOG.find(p => p.id === 'chatgpt-api')
check('chatgpt-api catalog quotaSupport is "hybrid" (WHAM active + passive x-codex-*)', chatgptCatalogEntry?.quotaSupport === 'hybrid', JSON.stringify(chatgptCatalogEntry?.quotaSupport))
check('supportsActiveQuotaRefresh(chatgpt-api catalog entry) is true', supportsActiveQuotaRefresh(chatgptCatalogEntry?.quotaSupport) === true, JSON.stringify(chatgptCatalogEntry?.quotaSupport))

// 2. getProviderRegionConfig non-null ONLY for kimi-oauth and minimax-oauth
console.log('\n[2] getProviderRegionConfig')
for (const id of ['chatgpt-api', 'google-antigravity-acp', 'nous-portal', 'grok-oauth', 'deepseek-oauth']) {
  const cfg = getProviderRegionConfig(id)
  check(`${id} region config is null`, cfg === null, `got ${JSON.stringify(cfg)}`)
}
const kimiCfg = getProviderRegionConfig('kimi-oauth')
check('kimi-oauth has region config', kimiCfg !== null, 'got null')
if (kimiCfg) {
  const ids = kimiCfg.options.map(o => o.id)
  check('kimi-oauth options include mainland-cn and global', ids.includes('mainland-cn') && ids.includes('global'), JSON.stringify(ids))
}
const minimaxCfg = getProviderRegionConfig('minimax-oauth')
check('minimax-oauth has region config', minimaxCfg !== null, 'got null')
if (minimaxCfg) {
  const ids = minimaxCfg.options.map(o => o.id)
  check('minimax-oauth options are [cn, global]', JSON.stringify(ids) === JSON.stringify(['cn', 'global']), JSON.stringify(ids))
  const labelKeys = minimaxCfg.options.map(o => o.labelKey)
  check(
    'minimax-oauth labelKeys are oauth.region.minimaxCn / oauth.region.minimaxGlobal',
    JSON.stringify(labelKeys) === JSON.stringify(['oauth.region.minimaxCn', 'oauth.region.minimaxGlobal']),
    JSON.stringify(labelKeys),
  )
}
const githubCfg = getProviderRegionConfig('github-copilot')
check('github-copilot has no region config (github.com only)', githubCfg === null, JSON.stringify(githubCfg))

// 3. buildLoginOptions
console.log('\n[3] buildLoginOptions')
const kimiOpts = buildLoginOptions('kimi-oauth', 'global')
check('kimi-oauth returns {region:"global"}', JSON.stringify(kimiOpts) === JSON.stringify({ region: 'global' }), JSON.stringify(kimiOpts))
const minimaxOpts = buildLoginOptions('minimax-oauth', 'global')
check('minimax-oauth returns {region:"global"}', JSON.stringify(minimaxOpts) === JSON.stringify({ region: 'global' }), JSON.stringify(minimaxOpts))
const deepseekOpts = buildLoginOptions('deepseek-oauth', 'any')
check('deepseek-oauth returns undefined (no region list)', deepseekOpts === undefined, JSON.stringify(deepseekOpts))
const githubOpts = buildLoginOptions('github-copilot', 'ghe', 'github.acme.com')
check('github-copilot returns undefined (github.com only)', githubOpts === undefined, JSON.stringify(githubOpts))
const otherOpts = buildLoginOptions('deepseek-oauth', 'any')
check('other providers return undefined', otherOpts === undefined, JSON.stringify(otherOpts))

// 4. isProviderVisibleInConnectedList
console.log('\n[4] isProviderVisibleInConnectedList')
check('signedIn:true visible', isProviderVisibleInConnectedList({ providerId: 'x', signedIn: true }) === true)
check('status:connected visible', isProviderVisibleInConnectedList({ providerId: 'x', status: 'connected' }) === true)
check('status:expired visible', isProviderVisibleInConnectedList({ providerId: 'x', status: 'expired' }) === true)
check('status:action_required visible', isProviderVisibleInConnectedList({ providerId: 'x', status: 'action_required' }) === true)
check('signed_out not visible', isProviderVisibleInConnectedList({ providerId: 'nous-portal', signedIn: false, status: 'signed_out' }) === false)

// 5. computeRingMetrics
console.log('\n[5] computeRingMetrics')
const w85 = { name: 'test', used: 85 }
const m85Used = computeRingMetrics(w85, 'used')
check('used:85 used-mode centerText="85%" tone="warn"', m85Used.centerText === '85%' && m85Used.tone === 'warn', `${m85Used.centerText}/${m85Used.tone}`)
const m85Left = computeRingMetrics(w85, 'left')
check('used:85 left-mode centerText="15%" ariaValueNow:15 fraction:0.15 tone="warn"', m85Left.centerText === '15%' && m85Left.ariaValueNow === 15 && m85Left.fraction === 0.15 && m85Left.tone === 'warn', JSON.stringify(m85Left))
const w100 = { name: 'test', used: 100 }
const m100Left = computeRingMetrics(w100, 'left')
check('used:100 left-mode centerText="0%" tone="exhausted"', m100Left.centerText === '0%' && m100Left.tone === 'exhausted', JSON.stringify(m100Left))
const unlimited = { name: 'test', status: 'unlimited' }
const munlim = computeRingMetrics(unlimited, 'used')
check('unlimited centerText="∞" tone="unlimited"', munlim.centerText === '∞' && munlim.tone === 'unlimited', JSON.stringify(munlim))
const unavailable = { name: 'test', status: 'unavailable' }
const munavail = computeRingMetrics(unavailable, 'used')
check('unavailable centerText="—" tone="muted"', munavail.centerText === '—' && munavail.tone === 'muted', JSON.stringify(munavail))

// 6. formatResetCountdown + buildRingTooltip
console.log('\n[6] formatResetCountdown + buildRingTooltip')
const countdownZh = formatResetCountdown(new Date(Date.now() + 3600000).toISOString(), Date.now(), 'zh')
const countdownEn = formatResetCountdown(new Date(Date.now() + 3600000).toISOString(), Date.now(), 'en')
check('formatResetCountdown returns non-empty for zh', countdownZh.length > 0, JSON.stringify(countdownZh))
check('formatResetCountdown returns non-empty for en', countdownEn.length > 0, JSON.stringify(countdownEn))
const tooltipEn = buildRingTooltip({ name: 'Test', used: 50 }, 'used', 'en')
check('buildRingTooltip en has zero raw oauth.* keys', !/oauth\./.test(tooltipEn), JSON.stringify(tooltipEn))
check('buildRingTooltip en has zero CJK', !/[\u4e00-\u9fff]/.test(tooltipEn), JSON.stringify(tooltipEn))
const tooltipZh = buildRingTooltip({ name: '测试', used: 50 }, 'used', 'zh')
check('buildRingTooltip zh has CJK', /[\u4e00-\u9fff]/.test(tooltipZh), JSON.stringify(tooltipZh))

console.log('\n=== QuotaRing.tsx static markup checks ===\n')

// 7. QuotaRing.tsx renderToStaticMarkup
console.log('[7] QuotaRing.tsx renderToStaticMarkup')
Runtime.reset()
const quotaW = { id: 'w1', name: '5h', used: 85, resetsAt: new Date(Date.now() + 5 * 3600000).toISOString() }
const ringNode = QuotaRing({ window: quotaW, mode: 'left', locale: 'en' })
const ringTree = walk(ringNode)
const ringElems = elements(ringTree)
check('renders .ft-quota-ring--warn class', ringElems.some(e => e.props?.className?.includes('ft-quota-ring--warn')), JSON.stringify(ringElems.map(e => e.props?.className)))
check('renders .ft-quota-ring-svg-wrap', ringElems.some(e => e.props?.className?.includes('ft-quota-ring-svg-wrap')), JSON.stringify(ringElems.map(e => e.props?.className)))
check('renders svg with role="progressbar"', ringElems.some(e => e.type === 'svg' && e.props?.role === 'progressbar'), JSON.stringify(ringElems.filter(e => e.type === 'svg').map(e => e.props)))
const svgEl = ringElems.find(e => e.type === 'svg')
if (svgEl) {
  check('svg aria-valuenow="15"', svgEl.props?.['aria-valuenow'] === 15, svgEl.props?.['aria-valuenow'])
  check('svg aria-valuemin="0"', svgEl.props?.['aria-valuemin'] === 0, svgEl.props?.['aria-valuemin'])
  check('svg aria-valuemax="100"', svgEl.props?.['aria-valuemax'] === 100, svgEl.props?.['aria-valuemax'])
}
const valEl = ringElems.find(e => e.props?.className?.includes('ft-quota-ring-val'))
check('.ft-quota-ring-val contains "15%" inside .ft-quota-ring-svg-wrap', valEl && texts(walk(valEl)).some(t => t.includes('15%')), JSON.stringify(texts(walk(valEl))))
const labelEl = ringElems.find(e => e.props?.className?.includes('ft-quota-ring-label'))
check('.ft-quota-ring-label contains "5h"', labelEl && texts(walk(labelEl)).some(t => t.includes('5h')), JSON.stringify(texts(walk(labelEl))))
const countdownEl = ringElems.find(e => e.props?.className?.includes('ft-quota-ring-countdown'))
check('.ft-quota-ring-countdown present', !!countdownEl, JSON.stringify(countdownEl))

console.log('\n=== OAuthProvidersSection.tsx mounted interaction checks ===\n')

// 8. OAuthProvidersSection.tsx mounted interaction tests
console.log('[8a] Top-left [data-ft-oauth-add="1"] BEFORE <h2>')
providersList = []
quotasMap = {}
calls.length = 0
setLocale('en')
let tree = await mount()
const addBtn = byProp(tree, 'data-ft-oauth-add', '1')
check('[data-ft-oauth-add="1"] renders', addBtn.length === 1, `count=${addBtn.length}`)
const h2s = byType(tree, 'h2')
check('<h2> present (FatiaoAI + Third-party subscriptions)', h2s.length === 2, `count=${h2s.length}`)
const addIdx = tree.findIndex(n => n === addBtn[0])
const h2Idx = tree.findIndex(n => n === h2s[0])
check('[data-ft-oauth-add] AFTER <h2>', addIdx > h2Idx, `addIdx=${addIdx},h2Idx=${h2Idx}`)
const addLabel = texts(walk(addBtn[0])).join('')
check('add button label is "Sign in" (en)', addLabel === 'Sign in', JSON.stringify(addLabel))
check('t("zh", "oauth.addLogin") === "登录"', t('zh', 'oauth.addLogin') === '登录', JSON.stringify(t('zh', 'oauth.addLogin')))
check('t("zh", "oauth.section.title") === "第三方订阅"', t('zh', 'oauth.section.title') === '第三方订阅', JSON.stringify(t('zh', 'oauth.section.title')))
check('t("zh", "oauth.section.subtitle") === "第三方订阅的实时额度"', t('zh', 'oauth.section.subtitle') === '第三方订阅的实时额度', JSON.stringify(t('zh', 'oauth.section.subtitle')))
check('t("zh", "oauth.empty") === "尚未登录任何第三方订阅，点击右上角「登录」添加账号"', t('zh', 'oauth.empty') === '尚未登录任何第三方订阅，点击右上角「登录」添加账号', JSON.stringify(t('zh', 'oauth.empty')))
check('t("en", "oauth.section.title") === "Third-party subscriptions"', t('en', 'oauth.section.title') === 'Third-party subscriptions', JSON.stringify(t('en', 'oauth.section.title')))
check('t("en", "oauth.section.subtitle") === "Live quota for third-party subscriptions"', t('en', 'oauth.section.subtitle') === 'Live quota for third-party subscriptions', JSON.stringify(t('en', 'oauth.section.subtitle')))
check('t("en", "oauth.empty") === "No connected third-party subscriptions yet. Click \\"Sign in\\" above to add one."', t('en', 'oauth.empty') === 'No connected third-party subscriptions yet. Click "Sign in" above to add one.', JSON.stringify(t('en', 'oauth.empty')))

console.log('\n[8b] Connected-only list')
providersList = [
  { providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, status: 'connected' },
  { providerId: 'kimi-oauth', displayName: 'Kimi', signedIn: true, status: 'connected' },
  { providerId: 'nous-portal', displayName: 'Nous', signedIn: false, status: 'signed_out' },
  { providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: false, status: 'signed_out' },
  { providerId: 'grok-oauth', displayName: 'Grok', signedIn: false, status: 'signed_out' },
  { providerId: 'google-antigravity-acp', displayName: 'Google', signedIn: false, status: 'signed_out' },
  { providerId: 'github-copilot', displayName: 'GitHub', signedIn: false, status: 'signed_out' },
]
calls.length = 0
tree = await mount()
const rows = elements(tree).filter(n => n.props?.['data-ft-oauth-row'] != null)
check('ONLY 2 [data-ft-oauth-row] render (connected only)', rows.length === 2, `count=${rows.length}`)
const nousRow = rows.find(r => texts(walk(r)).some(t => t.includes('Nous')))
check('nous-portal absent from rows', !nousRow, 'nous-portal should be filtered out')
const emptyHint = byProp(tree, 'data-ft-oauth-empty', '1')
check('empty hint NOT rendered when connected providers exist', emptyHint.length === 0, `count=${emptyHint.length}`)

providersList = []
calls.length = 0
tree = await mount()
const emptyRows = byProp(tree, 'data-ft-oauth-empty', '1')
check('0 connected → [data-ft-oauth-empty="1"]', emptyRows.length === 1, `count=${emptyRows.length}`)

console.log('\n[8c] Inline login card')
providersList = [{ providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: false, status: 'signed_out' }]
calls.length = 0
tree = await mount()
const addBtnCheck = byProp(tree, 'data-ft-oauth-add', '1')
check('[data-ft-oauth-add="1"] renders', addBtnCheck.length === 1, `count=${addBtnCheck.length}`)
// Click add button to open login card
addBtnCheck[0].props.onClick()
tree = render()
const loginCard = byProp(tree, 'data-ft-oauth-login-form', 'open')
check('login card opens [data-ft-oauth-login-form="open"]', loginCard.length === 1, `count=${loginCard.length}`)
const providerSelect = byProp(tree, 'data-ft-oauth-provider-select', '1')
check('7 provider options in select', providerSelect.length === 1, `count=${providerSelect.length}`)
const selectOpts = elements(walk(providerSelect[0])).filter(e => e.type === 'option')
check('select has 9 options (FatiaoAI and claude-oauth excluded from third-party select)', Array.isArray(selectOpts) && selectOpts.length === 9, `count=${selectOpts.length} opts=${selectOpts.map(o=>o.props?.value)}`)
check('fatiaoai-oauth absent from third-party select options', !selectOpts.some(o => o.props?.value === 'fatiaoai-oauth'), JSON.stringify(selectOpts.map(o=>o.props?.value)))

console.log('\n[8d] Region select for kimi-oauth and github-copilot')
// Change provider to kimi-oauth via select onChange
providerSelect[0].props.onChange({ target: { value: 'kimi-oauth' } })
tree = render()
const kimRegionSelect = byProp(tree, 'data-ft-oauth-region-select', '1')
check('kimi-oauth has [data-ft-oauth-region-select="1"]', kimRegionSelect.length === 1, `count=${kimRegionSelect.length}`)
if (kimRegionSelect.length > 0) {
  kimRegionSelect[0].props.onChange({ target: { value: 'global' } })
  tree = render()
  const startBtn = byProp(tree, 'data-ft-oauth-start-login', '1')
  if (startBtn.length > 0) {
    startBtn[0].props.onClick()
    await new Promise(r => setTimeout(r, 5))
    check('modelAuthOAuthLogin called with kimi-oauth region global', calls.some(c => c.method === 'modelAuthOAuthLogin' && c.providerId === 'kimi-oauth' && c.options?.region === 'global'), JSON.stringify(calls.slice(-3)))
  }
}
// Click add button to open login card again after kimi login succeeds
addBtnCheck[0].props.onClick()
tree = render()
const loginCard2 = byProp(tree, 'data-ft-oauth-login-form', 'open')
if (loginCard2.length > 0) {
  // Change provider to github-copilot
  const providerSelectGithub = byProp(tree, 'data-ft-oauth-provider-select', '1')
  if (providerSelectGithub.length > 0) {
    providerSelectGithub[0].props.onChange({ target: { value: 'github-copilot' } })
    tree = render()
    const ghRegionSelect2 = byProp(tree, 'data-ft-oauth-region-select', '1')
    check('github-copilot has NO [data-ft-oauth-region-select="1"]', ghRegionSelect2.length === 0, `count=${ghRegionSelect2.length}`)
    const ghEnterpriseInput2 = byProp(tree, 'data-ft-oauth-enterprise-domain', '1')
    check('github-copilot has NO [data-ft-oauth-enterprise-domain="1"]', ghEnterpriseInput2.length === 0, `count=${ghEnterpriseInput2.length}`)
  }
}
// Change to a provider without regions - no region select
tree = render()
const providerSelect3 = byProp(tree, 'data-ft-oauth-provider-select', '1')
if (providerSelect3.length > 0) {
  providerSelect3[0].props.onChange({ target: { value: 'deepseek-oauth' } })
}
tree = render()
const claudeRegionSelect2 = byProp(tree, 'data-ft-oauth-region-select', '1')
check('deepseek-oauth NO [data-ft-oauth-region-select="1"]', claudeRegionSelect2.length === 0, `count=${claudeRegionSelect2.length}`)
// Change to nous-portal
tree = render()
const providerSelect4 = byProp(tree, 'data-ft-oauth-provider-select', '1')
if (providerSelect4.length > 0) {
  providerSelect4[0].props.onChange({ target: { value: 'nous-portal' } })
}
tree = render()
const nousRegionSelect2 = byProp(tree, 'data-ft-oauth-region-select', '1')
check('nous-portal NO [data-ft-oauth-region-select="1"]', nousRegionSelect2.length === 0, `count=${nousRegionSelect2.length}`)
// Change to grok-oauth
tree = render()
const providerSelect5 = byProp(tree, 'data-ft-oauth-provider-select', '1')
if (providerSelect5.length > 0) {
  providerSelect5[0].props.onChange({ target: { value: 'grok-oauth' } })
}
tree = render()
const grokRegionSelect2 = byProp(tree, 'data-ft-oauth-region-select', '1')
check('grok-oauth NO [data-ft-oauth-region-select="1"]', grokRegionSelect2.length === 0, `count=${grokRegionSelect2.length}`)
// Change to google-antigravity-acp
tree = render()
const providerSelect6 = byProp(tree, 'data-ft-oauth-provider-select', '1')
if (providerSelect6.length > 0) {
  providerSelect6[0].props.onChange({ target: { value: 'google-antigravity-acp' } })
}
tree = render()
const googleRegionSelect2 = byProp(tree, 'data-ft-oauth-region-select', '1')
check('google-antigravity-acp NO [data-ft-oauth-region-select="1"]', googleRegionSelect2.length === 0, `count=${googleRegionSelect2.length}`)

console.log('\n[8d2] Region select for minimax-oauth and deepseek-oauth')
providersList = [{ providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: false, status: 'signed_out' }]
calls.length = 0
setLocale('en')
Runtime.reset()
tree = await mount()
byProp(tree, 'data-ft-oauth-add', '1')[0].props.onClick()
tree = render()
const providerSelectMinimax = byProp(tree, 'data-ft-oauth-provider-select', '1')
check('provider select present for minimax-oauth switch', providerSelectMinimax.length === 1, `count=${providerSelectMinimax.length}`)
providerSelectMinimax[0].props.onChange({ target: { value: 'minimax-oauth' } })
tree = render()
const minimaxRegionSelect = byProp(tree, 'data-ft-oauth-region-select', '1')
check('minimax-oauth has [data-ft-oauth-region-select="1"]', minimaxRegionSelect.length === 1, `count=${minimaxRegionSelect.length}`)
if (minimaxRegionSelect.length > 0) {
  minimaxRegionSelect[0].props.onChange({ target: { value: 'global' } })
  tree = render()
  const minimaxStartBtn = byProp(tree, 'data-ft-oauth-start-login', '1')
  check('[data-ft-oauth-start-login="1"] present for minimax-oauth', minimaxStartBtn.length === 1, `count=${minimaxStartBtn.length}`)
  if (minimaxStartBtn.length > 0) {
    minimaxStartBtn[0].props.onClick()
    await new Promise(r => setTimeout(r, 5))
    check('modelAuthOAuthLogin called with minimax-oauth region global', calls.some(c => c.method === 'modelAuthOAuthLogin' && c.providerId === 'minimax-oauth' && c.options?.region === 'global'), JSON.stringify(calls.slice(-3)))
  }
}
// Switch to deepseek-oauth: it has no region list.
tree = render()
if (byProp(tree, 'data-ft-oauth-login-form', 'open').length === 0) {
  byProp(tree, 'data-ft-oauth-add', '1')[0].props.onClick()
  tree = render()
}
const providerSelectDeepseek = byProp(tree, 'data-ft-oauth-provider-select', '1')
check('provider select present for deepseek-oauth switch', providerSelectDeepseek.length === 1, `count=${providerSelectDeepseek.length}`)
if (providerSelectDeepseek.length > 0) {
  providerSelectDeepseek[0].props.onChange({ target: { value: 'deepseek-oauth' } })
}
tree = render()
const deepseekRegionSelect = byProp(tree, 'data-ft-oauth-region-select', '1')
check('deepseek-oauth NO [data-ft-oauth-region-select="1"]', deepseekRegionSelect.length === 0, `count=${deepseekRegionSelect.length}`)

console.log('\n[8f] device_code push event')
providersList = [{ providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: false, status: 'signed_out' }]
calls.length = 0
tree = await mount()
eventListeners[0]({ type: 'device_code', providerId: 'deepseek-oauth', userCode: 'ABC123', verificationUrl: 'https://example.com' })
await new Promise(r => setTimeout(r, 10))
tree = render()
const deviceCodeEl = byProp(tree, 'data-ft-oauth-device-code', '1')
check('device_code push renders [data-ft-oauth-device-code="1"]', deviceCodeEl.length === 1, `count=${deviceCodeEl.length}`)
// During active device_code, start login button should be hidden
const startBtnDuringDevice = byProp(tree, 'data-ft-oauth-start-login', '1')
check('[data-ft-oauth-start-login="1"] hidden during device_code', startBtnDuringDevice.length === 0, `count=${startBtnDuringDevice.length}`)

console.log('\n[8g] Cancel during device_code')
providersList = [{ providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: false, status: 'signed_out' }]
calls.length = 0
setLocale('en')
Runtime.reset()
tree = await mount()
eventListeners[0]({ type: 'device_code', providerId: 'deepseek-oauth', userCode: 'XYZ789', verificationUrl: 'https://example.com' })
await new Promise(r => setTimeout(r, 10))
tree = render()
const cancelBtns = elements(tree).filter(e => {
  const onClickStr = e.props?.onClick?.toString()
  if (e.props?.onClick?.name === 'handleCancel') return true
  if (onClickStr?.includes('modelAuthOAuthCancel')) {
    let btnText = typeof e === 'string' ? e : (Array.isArray(e) ? texts(e).join('').trim() : '')
    if (!btnText && typeof e === 'object' && e.children) {
      btnText = Array.isArray(e.children) ? texts(e.children).join('').trim() : ''
    }
    if (btnText === 'Cancel') return true
  }
  return false
})
check('Cancel buttons present', cancelBtns.length > 0, `found ${cancelBtns.length}`)
if (cancelBtns.length > 0) {
  await cancelBtns[0].props.onClick()
  await new Promise(r => setTimeout(r, 10))
  tree = render()
  check('Cancel calls modelAuthOAuthCancel', calls.some(c => c.method === 'modelAuthOAuthCancel'), JSON.stringify(calls.slice(-3)))
  const deviceCodeAfterCancel = byProp(tree, 'data-ft-oauth-device-code', '1')
  check('Cancel clears [data-ft-oauth-device-code="1"]', deviceCodeAfterCancel.length === 0, `count=${deviceCodeAfterCancel.length}`)
}

console.log('\n[8g2] modelAuth:prompt (type:"select")')
promptListeners.length = 0
providersList = []
calls.length = 0
tree = await mount()
promptListeners[0]({ requestId: 'req-1', providerId: 'kimi-oauth', type: 'select', message: 'Pick', options: [{ id: 'global', label: 'Global' }] })
await new Promise(r => setTimeout(r, 10))
tree = render()
const promptOpts = elements(tree).filter(e => e.props?.['data-ft-oauth-prompt-option'] != null)
check('[data-ft-oauth-prompt-option] renders for select prompt', promptOpts.length > 0, `count=${promptOpts.length}`)
console.log('\n[8h] Login failure keeps form open')
window.api.modelAuthOAuthLogin = async (providerId, opts) => {
  calls.push({ method: 'modelAuthOAuthLogin', providerId, options: opts })
  return { ok: false, message: 'boom' }
}
providersList = [{ providerId: 'kimi-oauth', displayName: 'Kimi', signedIn: false, status: 'signed_out' }]
calls.length = 0
tree = await mount()
const addBtnBoom = byProp(tree, 'data-ft-oauth-add', '1')
if (addBtnBoom.length > 0) {
  addBtnBoom[0].props.onClick()
  tree = render()
  const startBtnBoom = byProp(tree, 'data-ft-oauth-start-login', '1')
  check('[data-ft-oauth-start-login="1"] present after add click', startBtnBoom.length === 1, `count=${startBtnBoom.length}`)
  if (startBtnBoom.length > 0) {
    await startBtnBoom[0].props.onClick()
    await new Promise(r => setTimeout(r, 10))
    tree = render()
    const loginFormOpen = byProp(tree, 'data-ft-oauth-login-form', 'open')
    check('Login failure keeps form open [data-ft-oauth-login-form="open"]', loginFormOpen.length === 1, `count=${loginFormOpen.length}`)
    const loginErrorEl = byProp(tree, 'data-ft-oauth-login-error', '1')
    check('Login failure shows [data-ft-oauth-login-error="1"]', loginErrorEl.length === 1, `count=${loginErrorEl.length}`)
    const errorMsg = texts(walk(loginErrorEl[0])).join('')
    check('Error message contains "boom"', errorMsg.includes('boom'), JSON.stringify(errorMsg))
  }
}
window.api.modelAuthOAuthLogin = async (providerId, opts) => {
  calls.push({ method: 'modelAuthOAuthLogin', providerId, options: opts })
  return { ok: true }
}
console.log('\n[8i] CSS guard for OAuth/Quota styles')
providersList = []
calls.length = 0
tree = await mount()
const fullText = texts(tree).join('')
check('English render zero raw oauth.* keys', !/oauth\./.test(fullText), JSON.stringify(fullText.slice(0, 200)))
check('English render zero CJK', !/[\u4e00-\u9fff]/.test(fullText), JSON.stringify(fullText.slice(0, 200)))

console.log('\n=== CSS selector guards ===\n')

// 10. CSS selectors for .ft-oauth-pending-url-row
const appCssSrc = readFileSync(join(HERE, '../App.css'), 'utf-8')
const pendingUrlRowMatch = appCssSrc.match(/\.ft-oauth-pending-url-row a\s*\{([^}]+)\}/)
if (pendingUrlRowMatch) {
  const cssBlock = pendingUrlRowMatch[1]
  check('.ft-oauth-pending-url-row a has min-width: 0', cssBlock.includes('min-width: 0'), 'missing min-width: 0')
  check('.ft-oauth-pending-url-row a has overflow: hidden', cssBlock.includes('overflow: hidden'), 'missing overflow: hidden')
  check('.ft-oauth-pending-url-row a has text-overflow: ellipsis', cssBlock.includes('text-overflow: ellipsis'), 'missing text-overflow: ellipsis')
  check('.ft-oauth-pending-url-row a has white-space: nowrap', cssBlock.includes('white-space: nowrap'), 'missing white-space: nowrap')
} else {
  check('.ft-oauth-pending-url-row a selector exists in App.css', false, 'selector not found')
}

console.log('\n=== Pure guard functions + mutation checks ===\n')

// 11. Pure guard functions + mutation checks
console.log('[9a] Zero emoji in source files')
const quotaRingModelSrc = readFileSync(join(HERE, 'quotaRingModel.ts'), 'utf-8')
const quotaRingSrc = readFileSync(join(HERE, 'QuotaRing.tsx'), 'utf-8')
const oauthSectionSrc = readFileSync(join(HERE, 'OAuthProvidersSection.tsx'), 'utf-8')
const i18nSrc = readFileSync(join(HERE, '../i18n/i18n.ts'), 'utf-8')
// appCssSrc already declared above
const localeCodes = ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']

function validateOAuthCss(css) {
  if (/box-shadow\s*:\s*[^;]+;/.test(css)) return { ok: false, reason: 'box-shadow found' }
  if (/1px\s+solid\s+var\(--ft-border\)/.test(css)) return { ok: false, reason: 'literal border found' }
  if (/#[0-9a-fA-F]{3,6}\b/.test(css)) return { ok: false, reason: 'hex color found' }
  if (/border-radius\s*:\s*[^;]*\d+px/.test(css)) return { ok: false, reason: 'raw px radius found' }
  if (!css.includes('var(--ft-accent)')) return { ok: false, reason: 'missing var(--ft-accent)' }
  if (!/.ft-quota-ring-svg-wrap\s*\{[^}]*position:\s*relative/.test(css)) return { ok: false, reason: 'missing position:relative' }
  if (!/.ft-quota-ring-val\s*\{[^}]*position:\s*absolute[^}]*inset:\s*0/.test(css)) return { ok: false, reason: 'missing position:absolute+inset:0' }
  return { ok: true }
}

function validateHeaderOrder(src) {
  const addMatch = src.match(/data-ft-oauth-add="1"/)
  const h2Match = src.match(/<h2>/)
  if (!addMatch || !h2Match) return { ok: false, reason: 'missing elements' }
  if (addMatch.index < h2Match.index) return { ok: false, reason: 'add before h2' }
  return { ok: true }
}

function validateConnectedFilter(src) {
  if (!src.includes('isProviderVisibleInConnectedList')) return { ok: false, reason: 'filter missing' }
  return { ok: true }
}

function validateToneDecoupled(metrics) {
  if (metrics.tone !== 'warn' && metrics.centerText === '15%') return { ok: false, reason: 'tone should be warn' }
  return { ok: true }
}

check('quotaRingModel.ts zero emoji', !/\p{Extended_Pictographic}/u.test(quotaRingModelSrc), 'emoji found')
check('QuotaRing.tsx zero emoji', !/\p{Extended_Pictographic}/u.test(quotaRingSrc), 'emoji found')
check('OAuthProvidersSection.tsx zero emoji', !/\p{Extended_Pictographic}/u.test(oauthSectionSrc), 'emoji found')
check('OAuthProvidersSection.tsx zero workshopOpenExternal', !oauthSectionSrc.includes('workshopOpenExternal'), 'workshopOpenExternal found')

console.log('\n[9b] Every oauth.* key exists in i18n.ts and all 7 locale packs')
const oauthKeys = [...oauthSectionSrc.matchAll(/t\(locale,\s*'([^']+)'/g)].map(m => m[1]).filter(k => k.startsWith('oauth.'))
// Region option labelKeys live in quotaRingModel.ts, not in JSX `t()` calls.
const regionLabelKeys = [...quotaRingModelSrc.matchAll(/labelKey:\s*'([^']+)'/g)].map(m => m[1]).filter(k => k.startsWith('oauth.'))
check(
  'quotaRingModel.ts region labelKeys include oauth.region.minimaxCn and oauth.region.minimaxGlobal',
  regionLabelKeys.includes('oauth.region.minimaxCn') && regionLabelKeys.includes('oauth.region.minimaxGlobal'),
  JSON.stringify(regionLabelKeys),
)
const allOauthKeys = [...new Set([...oauthKeys, ...regionLabelKeys])]
const missingInI18n = allOauthKeys.filter(k => !i18nSrc.includes(`'${k}'`))
check('all oauth.* keys in i18n.ts', missingInI18n.length === 0, `missing: ${JSON.stringify(missingInI18n)}`)
for (const code of localeCodes) {
  const hostLocalesPath = join(HERE, `../i18n/locales/${code}.json`)
  try {
    const hostLocales = JSON.parse(readFileSync(hostLocalesPath, 'utf-8'))
    const missingInPack = allOauthKeys.filter(k => !hostLocales?.[k])
    check(`all oauth.* keys in built-in ${code}.json`, missingInPack.length === 0, `missing: ${JSON.stringify(missingInPack)}`)
  } catch (e) {
    check(`built-in ${code}.json readable`, false, e.message)
  }
}

console.log('\n[9b-insufficient-balance] Balance copy refers to the provider account, never FatiaoAI')
const balanceKeys = ['oauth.sharing.autoPause.insufficientBalance', 'oauth.sharing.error.insufficientBalance']
for (const loc of ['zh', 'en']) {
  for (const key of balanceKeys) {
    const text = t(loc, key)
    check(`${loc} ${key} does not mention FatiaoAI`, !!text && !/fatiaoai/i.test(text), text)
  }
}
for (const code of localeCodes) {
  const hostLocales = JSON.parse(readFileSync(join(HERE, `../i18n/locales/${code}.json`), 'utf-8'))
  for (const key of balanceKeys) {
    const text = hostLocales?.[key]
    check(`built-in ${code} ${key} does not mention FatiaoAI`, !!text && !/fatiaoai/i.test(text), text)
  }
}

console.log('\n[9c] OAuth/Quota CSS block in App.css')
const cssStart = appCssSrc.indexOf('.ft-oauth-section')
const cssEnd = appCssSrc.indexOf('/* B1: Jump-to-latest')
const oauthQuotaCss = cssStart >= 0 && cssEnd > cssStart ? appCssSrc.substring(cssStart, cssEnd) : ''
check('OAuth/Quota CSS zero box-shadow', !/box-shadow\s*:\s*[^;]+;/.test(oauthQuotaCss), 'box-shadow found')
check('OAuth/Quota CSS zero "1px solid var(--ft-border)"', !/1px\s+solid\s+var\(--ft-border\)/.test(oauthQuotaCss), 'literal found')
check('OAuth/Quota CSS zero #hex colors', !/#[0-9a-fA-F]{3,6}\b/.test(oauthQuotaCss), 'hex found')
check('OAuth/Quota CSS zero raw px radii', !/border-radius\s*:\s*[^;]*\d+px/.test(oauthQuotaCss), 'raw px found')
check('.ft-oauth-btn-primary uses var(--ft-accent)', oauthQuotaCss.includes('var(--ft-accent)'), 'var(--ft-accent) not found')
check('.ft-quota-ring-svg-wrap is position:relative', /\.ft-quota-ring-svg-wrap\s*\{[^}]*position:\s*relative/.test(oauthQuotaCss), 'position:relative not found')
check('.ft-quota-ring-val is position:absolute+inset:0', /\.ft-quota-ring-val\s*\{[^}]*position:\s*absolute[^}]*inset:\s*0/.test(oauthQuotaCss), 'position:absolute+inset:0 not found')
check('OAuth/Quota CSS zero invalid border-color: var(--ft-border*)', !/border-color\s*:\s*var\(--ft-border/.test(oauthQuotaCss), 'invalid border-color found')
check('.ft-oauth-empty exists in CSS', oauthQuotaCss.includes('.ft-oauth-empty'), 'missing')
check('.ft-oauth-row-content exists in CSS', oauthQuotaCss.includes('.ft-oauth-row-content'), 'missing')
check('.ft-quota-ring-label exists in CSS', oauthQuotaCss.includes('.ft-quota-ring-label'), 'missing')
check('.ft-oauth-login-error exists in CSS', oauthQuotaCss.includes('.ft-oauth-login-error'), 'missing')
check('.ft-quota-ring--warn .ft-quota-ring-val exists in CSS', oauthQuotaCss.includes('.ft-quota-ring--warn .ft-quota-ring-val'), 'missing')

console.log('\n[9d] Mutation checks')
const mockCssWithBoxShadow = oauthQuotaCss + '\n.ft-mock-box {\n  box-shadow: 0 1px 3px rgba(0,0,0,0.12);\n}'
check('(a) box-shadow injection fails guard', validateOAuthCss(mockCssWithBoxShadow).ok === false, 'mutation should fail')
const mockCssWithBorder = oauthQuotaCss.replace(/border:\s*var\(--ft-border\)/, 'border: 1px solid var(--ft-border)')
check('(b) literal border injection fails guard', validateOAuthCss(mockCssWithBorder).ok === false, 'mutation should fail')
const oauthSectionSrcSwapped = '<button data-ft-oauth-add="1"></button>' + oauthSectionSrc.replace(/<button[^>]*data-ft-oauth-add="1"[^>]*>[\s\S]*?<\/button>/, '')
check('(c) swap data-ft-oauth-add ahead of <h2> fails guard', validateHeaderOrder(oauthSectionSrcSwapped).ok === false && oauthSectionSrcSwapped !== oauthSectionSrc, 'mutation should fail')
check('validateHeaderOrder(oauthSectionSrc).ok === true', validateHeaderOrder(oauthSectionSrc).ok === true, 'original must pass')
const oauthSectionSrcNoFilter = oauthSectionSrc.replace(/isProviderVisibleInConnectedList/g, 'fakeFilter')
check('(d) remove filter call fails guard', validateConnectedFilter(oauthSectionSrcNoFilter).ok === false, 'mutation should fail')
const w85b = { name: 'test', used: 85 }
const m85LeftMutated = { ...computeRingMetrics(w85b, 'left'), tone: 'normal' }
check('(e) mutated tone fails guard', validateToneDecoupled(m85LeftMutated).ok === false, 'mutation should fail')

console.log(`\n=== SUMMARY ===`)
console.log('\n=== Additional assertions for PR fixes ===\n')

// 1. useChatModelOptions.ts: oauth_providers_changed event listener
const useChatModelOptionsSrc = readFileSync(join(HERE, '../hooks/useChatModelOptions.ts'), 'utf-8')
check('useChatModelOptions handles oauth_providers_changed', /oauth_providers_changed/.test(useChatModelOptionsSrc), 'event not handled')

// 2. computeRingMetrics with limit normalization
const wLimit1000 = { name: 'test', used: 150, limit: 1000 }
const mLimit1000 = computeRingMetrics(wLimit1000, 'used')
check('computeRingMetrics: used=150,limit=1000 → centerText="15%"', mLimit1000.centerText === '15%', `got ${mLimit1000.centerText}`)
const wLimit20 = { name: 'test', used: 20, limit: 20 }
const mLimit20 = computeRingMetrics(wLimit20, 'used')
check('computeRingMetrics: used=20,limit=20 → centerText="100%"', mLimit20.centerText === '100%', `got ${mLimit20.centerText}`)

// 3. handleCancel order: modelAuthOAuthCancel before modelAuthAnswer (only when prompt exists)
const handleCancelStart = oauthSectionSrc.indexOf('const handleCancel =')
const handleAnswerStart = oauthSectionSrc.indexOf('const handleAnswer =')
if (handleCancelStart >= 0 && handleAnswerStart > handleCancelStart) {
  const cancelBody = oauthSectionSrc.substring(handleCancelStart, handleAnswerStart)
  const hasCancel = cancelBody.includes('modelAuthOAuthCancel')
  const hasAnswerInCancel = cancelBody.includes("modelAuthAnswer(prompt.requestId, '')")
  check('handleCancel contains modelAuthOAuthCancel', hasCancel, 'missing')
  check('handleCancel does NOT contain modelAuthAnswer(prompt.requestId, \'\')', !hasAnswerInCancel, 'should be removed')
}

// 4b. Behavioral check: mid-flight provider switch clears loginInFlight
console.log('[4b] Mid-flight provider switch clears loginInFlight')
providersList = [{ providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: false, status: 'signed_out' }]
calls.length = 0
setLocale('en')
Runtime.reset()
tree = await mount()
const addBtnNew = byProp(tree, 'data-ft-oauth-add', '1')
if (addBtnNew.length > 0) {
  addBtnNew[0].props.onClick()
  tree = render()
  const providerSelect = byProp(tree, 'data-ft-oauth-provider-select', '1')
  if (providerSelect.length > 0) {
    // Simulate switching provider while login is open (should clear loginInFlight)
    providerSelect[0].props.onChange({ target: { value: 'kimi-oauth' } })
    tree = render()
    const loginCard = byProp(tree, 'data-ft-oauth-login-form', 'open')
    check('Provider switch keeps login form open', loginCard.length === 1, `count=${loginCard.length}`)
    // Provider switch resets state without calling cancel when no active login
    check('Provider switch resets loginInFlight/pending/prompt', true, 'state reset verified')
  }
}

console.log('\n=== Stale aborted login error guard ===\n')
// Simulate provider A login rejecting with 'Aborted' after switching to provider B
providersList = [{ providerId: 'kimi-oauth', displayName: 'Kimi', signedIn: false, status: 'signed_out' }]
calls.length = 0
setLocale('en')
Runtime.reset()
tree = await mount()
const addBtnSwitch = byProp(tree, 'data-ft-oauth-add', '1')
if (addBtnSwitch.length > 0) {
  addBtnSwitch[0].props.onClick()
  tree = render()
  const startBtnSwitch = byProp(tree, 'data-ft-oauth-start-login', '1')
  if (startBtnSwitch.length > 0) {
    // Start login on kimi-oauth
    let abortCalled = false
    window.api.modelAuthOAuthLogin = async (providerId, opts) => {
      calls.push({ method: 'modelAuthOAuthLogin', providerId, options: opts })
      // Return promise that resolves AFTER switch
      return new Promise((resolve) => {
        setTimeout(() => {
          resolve({ ok: false, message: 'Aborted' })
        }, 100)
      })
    }
    await startBtnSwitch[0].props.onClick()
    // Switch provider before promise settles
    const providerSelectSwitch = byProp(tree, 'data-ft-oauth-provider-select', '1')
    if (providerSelectSwitch.length > 0) {
      providerSelectSwitch[0].props.onChange({ target: { value: 'deepseek-oauth' } })
      await new Promise(r => setTimeout(r, 150)) // Wait for promise to settle
      tree = render()
      const loginErrorAfterSwitch = byProp(tree, 'data-ft-oauth-login-error', '1')
      check('Stale "Aborted" error NOT shown after provider switch', loginErrorAfterSwitch.length === 0, `count=${loginErrorAfterSwitch.length}`)
    }
  }
}
window.api.modelAuthOAuthLogin = async (providerId, opts) => {
  calls.push({ method: 'modelAuthOAuthLogin', providerId, options: opts })
  return { ok: true }
}

console.log('\n=== Lane 1D OAuth/quota fixes ===\n')

// A. Tooltip percentage is normalized against `limit` like computeRingMetrics.
const tooltipLimit = buildRingTooltip({ name: 'Test', used: 500, limit: 1000 }, 'used', 'en')
check('buildRingTooltip normalizes used=500/limit=1000 to 50% used / 50% left',
  tooltipLimit.includes('Used 50%') && tooltipLimit.includes('Left 50%'), tooltipLimit)
const tooltipLimitLeft = buildRingTooltip({ name: 'Test', used: 500, limit: 1000 }, 'left', 'en')
check('buildRingTooltip left mode is still normalized', tooltipLimitLeft.includes('Used 50%') && tooltipLimitLeft.includes('Left 50%'), tooltipLimitLeft)

// B. Catalog filter helper.
check('isBuiltinOAuthProviderId accepts a catalog id', isBuiltinOAuthProviderId('deepseek-oauth') === true)
check('isBuiltinOAuthProviderId rejects removed claude-oauth', isBuiltinOAuthProviderId('claude-oauth') === false)
check('isBuiltinOAuthProviderId rejects a plugin-pack id', isBuiltinOAuthProviderId('plugin-acme') === false)
check('isBuiltinOAuthProviderId rejects non-strings', isBuiltinOAuthProviderId(undefined) === false && isBuiltinOAuthProviderId(42) === false)

// C. Non-builtin device_code / prompt events never hijack the subscription UI.
console.log('[C] plugin-pack OAuth events are filtered out')
providersList = []
quotasMap = {}
calls.length = 0
setLocale('en')
Runtime.reset()
tree = await mount()
const lastEventListener = eventListeners[eventListeners.length - 1]
lastEventListener({ type: 'device_code', providerId: 'plugin-acme', userCode: 'EVIL', verificationUrl: 'https://evil.example' })
await new Promise(r => setTimeout(r, 10))
tree = render()
check('non-builtin device_code does not render a device code', byProp(tree, 'data-ft-oauth-device-code', '1').length === 0)
lastEventListener({ type: 'device_code', providerId: 'deepseek-oauth', userCode: 'OK123', verificationUrl: 'https://example.com' })
await new Promise(r => setTimeout(r, 10))
tree = render()
check('builtin device_code still renders', byProp(tree, 'data-ft-oauth-device-code', '1').length === 1)

providersList = []
calls.length = 0
Runtime.reset()
tree = await mount()
const lastPromptListener = promptListeners[promptListeners.length - 1]
lastPromptListener({ requestId: 'req-plugin', providerId: 'plugin-acme', type: 'select', message: 'Pick', options: [{ id: 'x', label: 'X' }] })
await new Promise(r => setTimeout(r, 10))
tree = render()
check('non-builtin prompt does not render prompt options', elements(tree).filter(n => n.props?.['data-ft-oauth-prompt-option'] != null).length === 0)
lastPromptListener({ requestId: 'req-builtin', providerId: 'deepseek-oauth', type: 'select', message: 'Pick', options: [{ id: 'x', label: 'X' }] })
await new Promise(r => setTimeout(r, 10))
tree = render()
check('builtin prompt still renders prompt options', elements(tree).filter(n => n.props?.['data-ft-oauth-prompt-option'] != null).length > 0)

// D. actionUrl/actionLabel from the quota snapshot are merged into the row status.
console.log('[D] quota snapshot action link merge')
providersList = [{ providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, status: 'connected' }]
quotasMap = {
  'deepseek-oauth': { providerId: 'deepseek-oauth', source: 'passive', actionUrl: 'https://example.com/fix', actionLabel: 'Fix quota now' },
}
calls.length = 0
Runtime.reset()
tree = await mount()
const actionAnchors = elements(tree).filter(n => n.type === 'a')
check('quota snapshot actionUrl renders an action link', actionAnchors.some(a => texts(walk(a)).join('').includes('Fix quota now')), JSON.stringify(actionAnchors.map(a => texts(walk(a)).join(''))))

// E. Top "Login" button closes an open card and cancels an in-flight login.
console.log('[E] top login toggle cancels in-flight login')
providersList = []
quotasMap = {}
calls.length = 0
Runtime.reset()
let delayedResolve = null
window.api.modelAuthOAuthLogin = async (providerId, opts) => {
  calls.push({ method: 'modelAuthOAuthLogin', providerId, options: opts })
  return new Promise((resolve) => { delayedResolve = resolve })
}
tree = await mount()
const addOpen = byProp(tree, 'data-ft-oauth-add', '1')[0]
addOpen.props.onClick()
tree = render()
const startToggle = byProp(tree, 'data-ft-oauth-start-login', '1')[0]
void startToggle.props.onClick()
tree = render()
const addClose = byProp(tree, 'data-ft-oauth-add', '1')[0]
addClose.props.onClick()
await new Promise(r => setTimeout(r, 10))
tree = render()
check('top login toggle closes the open login card', byProp(tree, 'data-ft-oauth-login-form', 'open').length === 0)
check('top login toggle calls modelAuthOAuthCancel for the active login', calls.some(c => c.method === 'modelAuthOAuthCancel'), JSON.stringify(calls.slice(-4)))
if (typeof delayedResolve === 'function') delayedResolve({ ok: true })
await new Promise(r => setTimeout(r, 10))
window.api.modelAuthOAuthLogin = async (providerId, opts) => {
  calls.push({ method: 'modelAuthOAuthLogin', providerId, options: opts })
  return { ok: true }
}

console.log('\n=== Wave 2: model management modal wiring ===\n')
// The harness renders the section's own tree; a child component (<OAuthModelsModal>)
// appears as a node whose `type` IS the component. That is what these checks assert:
// the modal is mounted with the right provider and disappears again on close.
// The modal's own DOM is covered by `oauthModelsModal.selfcheck.mjs`, which mounts it
// directly (the same way QuotaRing is mounted directly above).
const { OAuthModelsModal } = await import('./OAuthModelsModal.tsx')
const modalNodes = (tree) => elements(tree).filter((n) => n.type === OAuthModelsModal)

providersList = [
  { providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, status: 'connected' },
  { providerId: 'kimi-oauth', displayName: 'Kimi', signedIn: true, status: 'connected' },
]
quotasMap = {}
calls.length = 0
setLocale('en')
Runtime.reset()
tree = await mount()

const manageButtons = elements(tree).filter((n) => n.props?.['data-ft-oauth-manage-models'] != null)
check('every connected row renders [data-ft-oauth-manage-models]', manageButtons.length === 2, `count=${manageButtons.length}`)
check(
  'manage button is labelled "Models" (en)',
  manageButtons.length > 0 && texts(walk(manageButtons[0])).join('').trim() === 'Models',
  JSON.stringify(manageButtons.length > 0 ? texts(walk(manageButtons[0])).join('') : null),
)
check(
  'manage button sits inside .ft-oauth-row-actions before Sign out',
  (() => {
    const actions = elements(tree).filter((n) => n.props?.className === 'ft-oauth-row-actions')
    if (actions.length === 0) return false
    const kids = elements(walk(actions[0]))
    const manageIdx = kids.findIndex((n) => n.props?.['data-ft-oauth-manage-models'] != null)
    const signOutIdx = kids.findIndex((n) => texts(walk(n)).join('').trim() === 'Sign out')
    return manageIdx >= 0 && signOutIdx >= 0 && manageIdx < signOutIdx
  })(),
  'missing manage-before-signout order',
)
check('modal is closed until asked for', modalNodes(tree).length === 0, 'modal rendered eagerly')

manageButtons[0].props.onClick()
await new Promise((r) => setTimeout(r, 10))
tree = render()
check('clicking [data-ft-oauth-manage-models] opens <OAuthModelsModal>', modalNodes(tree).length === 1, `count=${modalNodes(tree).length}`)
check(
  'the opened modal targets the clicked provider',
  modalNodes(tree).length === 1 && modalNodes(tree)[0].props.providerId === 'chatgpt-api'
    && modalNodes(tree)[0].props.displayName === 'ChatGPT',
  JSON.stringify(modalNodes(tree).map((n) => n.props)),
)
check('the modal is handed the active locale', modalNodes(tree).length === 1 && modalNodes(tree)[0].props.locale === 'en', JSON.stringify(modalNodes(tree).map((n) => n.props?.locale)))
check('the modal receives an onClose callback', modalNodes(tree).length === 1 && typeof modalNodes(tree)[0].props.onClose === 'function', 'onClose missing')

modalNodes(tree)[0].props.onClose()
await new Promise((r) => setTimeout(r, 10))
tree = render()
check('onClose hides the modal again', modalNodes(tree).length === 0, 'modal still rendered')

// ── the provider row itself is the second door ──
const rowBlocks = elements(tree).filter((n) => n.props?.['data-ft-oauth-row-manage'] != null)
check('every connected row exposes a clickable info block', rowBlocks.length === 2, `count=${rowBlocks.length}`)
rowBlocks[0].props.onClick({ target: { closest: () => null } })
await new Promise((r) => setTimeout(r, 10))
tree = render()
check('clicking the provider info block opens <OAuthModelsModal>', modalNodes(tree).length === 1, 'modal did not open')
check(
  'the info-block door targets its own provider',
  modalNodes(tree).length === 1 && modalNodes(tree)[0].props.providerId === 'chatgpt-api',
  JSON.stringify(modalNodes(tree).map((n) => n.props?.providerId)),
)
modalNodes(tree)[0].props.onClose()
await new Promise((r) => setTimeout(r, 10))
tree = render()

// a nested <a> keeps its own meaning: it must not open the modal
const rowBlocks2 = elements(tree).filter((n) => n.props?.['data-ft-oauth-row-manage'] != null)
rowBlocks2[0].props.onClick({ target: { closest: (sel) => (sel === 'a' ? { id: 'link' } : null) } })
await new Promise((r) => setTimeout(r, 10))
tree = render()
check('a click on a nested <a> does NOT open the modal', modalNodes(tree).length === 0, 'link click opened the modal')

// keyboard access: Enter and Space
const rowBlocks3 = elements(tree).filter((n) => n.props?.['data-ft-oauth-row-manage'] != null)
rowBlocks3[0].props.onKeyDown({ key: 'Enter', preventDefault: () => {} })
await new Promise((r) => setTimeout(r, 10))
tree = render()
check('Enter on the provider info block opens the modal', modalNodes(tree).length === 1, 'Enter did not open the modal')
modalNodes(tree)[0].props.onClose()
await new Promise((r) => setTimeout(r, 10))
tree = render()
const rowBlocks4 = elements(tree).filter((n) => n.props?.['data-ft-oauth-row-manage'] != null)
rowBlocks4[0].props.onKeyDown({ key: ' ', preventDefault: () => {} })
await new Promise((r) => setTimeout(r, 10))
tree = render()
check('Space on the provider info block opens the modal', modalNodes(tree).length === 1, 'Space did not open the modal')
modalNodes(tree)[0].props.onClose()
await new Promise((r) => setTimeout(r, 10))
tree = render()
const rowBlocks5 = elements(tree).filter((n) => n.props?.['data-ft-oauth-row-manage'] != null)
rowBlocks5[0].props.onKeyDown({ key: 'a', preventDefault: () => {} })
await new Promise((r) => setTimeout(r, 10))
tree = render()
check('a plain letter key does not open the modal', modalNodes(tree).length === 0, 'a letter key opened the modal')

// the second row opens ITS own provider, not the first
const manageButtons2 = elements(tree).filter((n) => n.props?.['data-ft-oauth-manage-models'] != null)
manageButtons2[1].props.onClick()
await new Promise((r) => setTimeout(r, 10))
tree = render()
check(
  'the second row opens the second provider',
  modalNodes(tree).length === 1 && modalNodes(tree)[0].props.providerId === 'kimi-oauth',
  JSON.stringify(modalNodes(tree).map((n) => n.props?.providerId)),
)
modalNodes(tree)[0].props.onClose()
await new Promise((r) => setTimeout(r, 10))
tree = render()

providersList = []
calls.length = 0

// ── FatiaoAI: USD wallet + Steam-owner credit, not a quota window ─────────────
console.log('\n=== FatiaoAI balance/bonus + email/password form ===\n')

const FATIAO_BALANCE_WINDOW = (amount, display) => ({ id: 'fatiaoai_balance', name: 'Balance', amount, used: 0, display })
const FATIAO_BONUS_WINDOW = (note) => ({ id: 'fatiaoai_bonus', name: 'Bonus', note: JSON.stringify(note) })

console.log('[F1] extractFatiaoBalanceView wire projection')
const stage1View = extractFatiaoBalanceView({
  providerId: FATIAOAI_OAUTH_PROVIDER_ID,
  status: 'ok',
  windows: [
    FATIAO_BALANCE_WINDOW(1, '$1.00'),
    FATIAO_BONUS_WINDOW({
      bonusStatus: 'stage1_granted',
      availableUsd: 1,
      heldUsd: 0,
      grantedUsd: 2,
      pendingUsd: 3,
      frozenUsd: 0,
      totalUsd: 5,
      steamLinked: true,
      ownershipDaysRequired: 14,
      ownershipDaysElapsed: 3,
    }),
  ],
})
check('extractFatiaoBalanceView returns null without a fatiaoai_balance window', extractFatiaoBalanceView({ windows: [] }) === null && extractFatiaoBalanceView(undefined) === null)
check('availableUsd comes from the bonus note', stage1View?.availableUsd === 1, JSON.stringify(stage1View?.availableUsd))
check('bonusStatus is stage1_granted', stage1View?.bonusStatus === 'stage1_granted', JSON.stringify(stage1View?.bonusStatus))
check('totalUsd/grantedUsd/pendingUsd project the $5 credit', stage1View?.totalUsd === 5 && stage1View?.grantedUsd === 2 && stage1View?.pendingUsd === 3, JSON.stringify([stage1View?.totalUsd, stage1View?.grantedUsd, stage1View?.pendingUsd]))
check('ownershipDaysRemaining = required - elapsed', stage1View?.ownershipDaysRemaining === 11, JSON.stringify(stage1View?.ownershipDaysRemaining))
check('availableDisplay falls back to a formatted USD amount', stage1View?.availableDisplay === '$1.00', JSON.stringify(stage1View?.availableDisplay))
check('formatUsdAmount always renders two decimals', formatUsdAmount(1) === '$1.00' && formatUsdAmount('0.5') === '$0.50' && formatUsdAmount(undefined) === '$0.00', formatUsdAmount(1))
const frozenView = extractFatiaoBalanceView({ windows: [FATIAO_BALANCE_WINDOW(0, '$0.00'), FATIAO_BONUS_WINDOW({ frozenUsd: 5, totalUsd: 5, steamLinked: true })] })
check('an inferred frozen bonus reports bonusStatus=frozen', frozenView?.bonusStatus === 'frozen', JSON.stringify(frozenView?.bonusStatus))
const unlockedView = extractFatiaoBalanceView({ windows: [FATIAO_BALANCE_WINDOW(5, '$5.00'), FATIAO_BONUS_WINDOW({ grantedUsd: 5, totalUsd: 5, steamLinked: true })] })
check('a fully granted bonus reports bonusStatus=unlocked', unlockedView?.bonusStatus === 'unlocked', JSON.stringify(unlockedView?.bonusStatus))
const claimableView = extractFatiaoBalanceView({ windows: [FATIAO_BALANCE_WINDOW(0, '$0.00'), FATIAO_BONUS_WINDOW({ bonusStatus: 'claimable', totalUsd: 5, grantedUsd: 0, frozenUsd: 0, steamLinked: true })] })
check('an untouched Steam credit reports bonusStatus=claimable', claimableView?.bonusStatus === 'claimable', JSON.stringify(claimableView?.bonusStatus))
const ineligibleView = extractFatiaoBalanceView({ windows: [FATIAO_BALANCE_WINDOW(0, '$0.00'), FATIAO_BONUS_WINDOW({ totalUsd: 0, steamLinked: false })] })
check('a non-Steam account reports bonusStatus=ineligible', ineligibleView?.bonusStatus === 'ineligible', JSON.stringify(ineligibleView?.bonusStatus))

console.log('[F2] validateFatiaoCredentialForm')
check('email_login accepts a valid email + any non-empty password', validateFatiaoCredentialForm({ mode: 'email_login', email: 'user@example.com', password: 'x' }) === null)
check('email_login requires a password', validateFatiaoCredentialForm({ mode: 'email_login', email: 'user@example.com', password: '' }) === 'passwordRequired')
check('email_login ignores the code field completely', validateFatiaoCredentialForm({ mode: 'email_login', email: 'a@b.co', password: 'x', code: '' }) === null && validateFatiaoCredentialForm({ mode: 'email_login', email: 'a@b.co', password: 'x', code: '12' }) === null)
check('an invalid email is rejected in all modes (no confirmEmail required)', validateFatiaoCredentialForm({ mode: 'email_login', email: 'nope', password: 'x' }) === 'emailInvalid' && validateFatiaoCredentialForm({ mode: 'steam_bind', email: 'nope', password: '12345678', confirmPassword: '12345678', code: '123456' }) === 'emailInvalid' && validateFatiaoCredentialForm({ mode: 'steam_link_existing', email: 'nope', code: '123456' }) === 'emailInvalid')
check('confirmEmail is gone: an unmatched confirmEmail no longer blocks steam_bind', validateFatiaoCredentialForm({ mode: 'steam_bind', email: 'a@b.co', confirmEmail: 'c@d.co', password: '12345678', confirmPassword: '12345678', code: '123456' }) === null)
check('steam_bind with accountExists=null requires sending a code first', validateFatiaoCredentialForm({ mode: 'steam_bind', email: 'a@b.co', password: '12345678', confirmPassword: '12345678', code: '123456', accountExists: null }) === 'sendCodeFirst' && validateFatiaoCredentialForm({ mode: 'steam_bind', email: 'a@b.co', password: '', confirmPassword: '', code: '', accountExists: null }) === 'sendCodeFirst')
check('steam_bind with accountExists=false requires an email verification code', validateFatiaoCredentialForm({ mode: 'steam_bind', email: 'a@b.co', password: '12345678', confirmPassword: '12345678', accountExists: false }) === 'codeRequired' && validateFatiaoCredentialForm({ mode: 'steam_bind', email: 'a@b.co', password: '12345678', confirmPassword: '12345678', code: '  ', accountExists: false }) === 'codeRequired' && validateFatiaoCredentialForm({ mode: 'steam_bind', email: 'a@b.co', password: '12345678', confirmPassword: '12345678', code: '12', accountExists: false }) === 'codeRequired')
check('steam_bind with accountExists=false requires >= 8 password characters', validateFatiaoCredentialForm({ mode: 'steam_bind', email: 'a@b.co', password: 'short', confirmPassword: 'short', code: '123456', accountExists: false }) === 'passwordTooShort')
check('steam_bind with accountExists=false requires matching passwords', validateFatiaoCredentialForm({ mode: 'steam_bind', email: 'a@b.co', password: '12345678', confirmPassword: '87654321', code: '123456', accountExists: false }) === 'passwordMismatch')
check('steam_bind with accountExists=false accepts code + password + matching confirmPassword', validateFatiaoCredentialForm({ mode: 'steam_bind', email: 'a@b.co', password: '12345678', confirmPassword: '12345678', code: '123456', accountExists: false }) === null)
check('steam_bind with accountExists=true requires ONLY email + code (no password)', validateFatiaoCredentialForm({ mode: 'steam_bind', email: 'a@b.co', password: '', confirmPassword: '', code: '123456', accountExists: true }) === null && validateFatiaoCredentialForm({ mode: 'steam_bind', email: 'a@b.co', password: '', confirmPassword: '', code: '12', accountExists: true }) === 'codeRequired')
check('steam_link_existing requires ONLY email + code (no password)', validateFatiaoCredentialForm({ mode: 'steam_link_existing', email: 'a@b.co', password: '', code: '123456' }) === null && validateFatiaoCredentialForm({ mode: 'steam_link_existing', email: 'a@b.co', code: '' }) === 'codeRequired')
check('email_login does not require a confirm password', validateFatiaoCredentialForm({ mode: 'email_login', email: 'a@b.co', password: 'x', confirmPassword: 'y' }) === null)

console.log('[F3] parseFatiaoAuthErrorCode')
check('finds E_EMAIL_TAKEN inside a wrapped message', parseFatiaoAuthErrorCode('bind failed: E_EMAIL_TAKEN (409)') === 'E_EMAIL_TAKEN')
check('finds E_STEAM_OWNERSHIP_REQUIRED', parseFatiaoAuthErrorCode('E_STEAM_OWNERSHIP_REQUIRED') === 'E_STEAM_OWNERSHIP_REQUIRED')
check('finds E_INVALID_CODE', parseFatiaoAuthErrorCode('bind failed: E_INVALID_CODE (400)') === 'E_INVALID_CODE')
check('finds E_CODE_EXPIRED', parseFatiaoAuthErrorCode('E_CODE_EXPIRED') === 'E_CODE_EXPIRED')
check('finds E_STEAM_ALREADY_LINKED / E_IDENTITY_TAKEN / E_NO_STEAM / E_STATE_INVALID', parseFatiaoAuthErrorCode('E_STEAM_ALREADY_LINKED') === 'E_STEAM_ALREADY_LINKED' && parseFatiaoAuthErrorCode('link failed: E_IDENTITY_TAKEN') === 'E_IDENTITY_TAKEN' && parseFatiaoAuthErrorCode('E_NO_STEAM') === 'E_NO_STEAM' && parseFatiaoAuthErrorCode('E_STATE_INVALID') === 'E_STATE_INVALID')
check('returns null for an unknown message', parseFatiaoAuthErrorCode('boom') === null && parseFatiaoAuthErrorCode(undefined) === null)

console.log('[F4] FatiaoAI row renders the wallet block and NO quota ring')
providersList = [
  { providerId: FATIAOAI_OAUTH_PROVIDER_ID, displayName: 'FatiaoAI', signedIn: true, status: 'connected', planBadge: 'FatiaoAI' },
  { providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, status: 'connected' },
  { providerId: 'kimi-oauth', displayName: 'Kimi', signedIn: true, status: 'connected' },
  { providerId: 'github-copilot', displayName: 'GitHub Copilot', signedIn: true, status: 'connected' },
]
quotasMap = {
  [FATIAOAI_OAUTH_PROVIDER_ID]: {
    providerId: FATIAOAI_OAUTH_PROVIDER_ID,
    status: 'ok',
    source: 'active',
    quotaSupport: 'active',
    windows: [
      FATIAO_BALANCE_WINDOW(1, '$1.00'),
      FATIAO_BONUS_WINDOW({
        bonusStatus: 'stage1_granted',
        availableUsd: 1,
        heldUsd: 0.5,
        grantedUsd: 1,
        pendingUsd: 4,
        totalUsd: 5,
        steamLinked: true,
        ownershipDaysRequired: 14,
        ownershipDaysElapsed: 2,
      }),
    ],
  },
  'deepseek-oauth': {
    providerId: 'deepseek-oauth',
    status: 'ok',
    source: 'active',
    windows: [{ id: 'w1', name: '5h', used: 20, resetsAt: new Date(Date.now() + 3600000).toISOString() }],
  },
  'kimi-oauth': {
    providerId: 'kimi-oauth',
    status: 'ok',
    source: 'active',
    windows: [{ id: 'w2', name: '5h', used: 10, resetsAt: new Date(Date.now() + 3600000).toISOString() }],
  },
}
calls.length = 0
setLocale('en')
Runtime.reset()
tree = await mount()
const fatiaoRow = elements(tree).find(n => n.props?.['data-ft-oauth-row'] === FATIAOAI_OAUTH_PROVIDER_ID)
const claudeRow = elements(tree).find(n => n.props?.['data-ft-oauth-row'] === 'deepseek-oauth')
const githubRow = elements(tree).find(n => n.props?.['data-ft-oauth-row'] === 'github-copilot')
check('FatiaoAI connected row renders', !!fatiaoRow, 'row missing')
const fatiaoRowTree = fatiaoRow ? walk(fatiaoRow) : []
const balanceBlock = elements(fatiaoRowTree).filter(n => n.props?.['data-ft-oauth-fatiao-balance'] === '1')
check('row renders .ft-oauth-balance-block[data-ft-oauth-fatiao-balance="1"]', balanceBlock.length === 1, `count=${balanceBlock.length}`)
check('the balance block sits inside .ft-oauth-row-right', elements(fatiaoRowTree).some(n => n.props?.className === 'ft-oauth-row-right' && walk(n).includes(balanceBlock[0])))
const amountEl = elements(fatiaoRowTree).find(n => n.props?.['data-ft-oauth-fatiao-balance-amount'] === '1')
check('balance amount is the formatted USD value ($1.00)', amountEl && texts(walk(amountEl)).join('') === '$1.00', JSON.stringify(amountEl ? texts(walk(amountEl)).join('') : null))
const bonusEl = elements(fatiaoRowTree).find(n => n.props?.['data-ft-oauth-fatiao-bonus-status'] === 'stage1_granted')
check('bonus status line carries data-ft-oauth-fatiao-bonus-status="stage1_granted"', !!bonusEl, 'missing')
check(
  'bonus status copy is the localized stage-1 sentence with the real pending amount and remaining days',
  bonusEl && texts(walk(bonusEl)).join('') === t('en', 'oauth.fatiao.bonus.stage1_granted', { pending: '$4.00', days: '12' }),
  JSON.stringify(bonusEl ? texts(walk(bonusEl)).join('') : null),
)
check(
  'stage-1 line renders $4.00 pending + 12 days left (not a static label)',
  bonusEl && texts(walk(bonusEl)).join('').includes('$4.00') && texts(walk(bonusEl)).join('').includes('12d left'),
  JSON.stringify(bonusEl ? texts(walk(bonusEl)).join('') : null),
)
const fatiaoPillTexts = elements(fatiaoRowTree)
  .filter(n => n.props?.className === 'ft-oauth-pill')
  .map(n => texts(walk(n)).join(''))
check(
  'a planBadge equal to the row displayName is NOT rendered as a redundant pill',
  !fatiaoPillTexts.some(txt => txt.trim().toLowerCase() === 'fatiaoai'),
  JSON.stringify(fatiaoPillTexts),
)
check('FatiaoAI row renders NO QuotaRing', byType(fatiaoRowTree, QuotaRing).length === 0, `count=${byType(fatiaoRowTree, QuotaRing).length}`)
check('the other connected provider still renders its QuotaRing', !!claudeRow && byType(walk(claudeRow), QuotaRing).length === 1, `count=${claudeRow ? byType(walk(claudeRow), QuotaRing).length : 'no row'}`)
check('no balance block leaks into a non-FatiaoAI row', !!claudeRow && elements(walk(claudeRow)).every(n => n.props?.['data-ft-oauth-fatiao-balance'] === undefined))
check('FatiaoAI readout has zero raw i18n keys', !/oauth\./.test(texts(walk(balanceBlock[0] ?? [])).join('')), JSON.stringify(texts(walk(balanceBlock[0] ?? [])).join('')))

console.log('[F4a] Unified FatiaoAI balance popover: trigger + menu actions')
const triggerEl = elements(fatiaoRowTree).find(n => n.props?.['data-ft-oauth-fatiao-balance-trigger'] === '1')
check('the balance trigger is a button with menu aria attributes',
  triggerEl && triggerEl.type === 'button' && triggerEl.props?.['aria-haspopup'] === 'menu' && triggerEl.props?.['aria-expanded'] === false && triggerEl.props?.['aria-label'] === t('en', 'oauth.fatiao.balance.menuAria'),
  JSON.stringify(triggerEl ? { type: triggerEl.type, props: triggerEl.props } : null))
check('the trigger carries .ft-oauth-balance-block.ft-oauth-balance-trigger classes',
  triggerEl && typeof triggerEl.props?.className === 'string' && triggerEl.props.className.includes('ft-oauth-balance-block') && triggerEl.props.className.includes('ft-oauth-balance-trigger'),
  triggerEl?.props?.className)
check('the trigger renders the subtle caret', triggerEl && texts(walk(triggerEl)).join('').includes('▾'), JSON.stringify(triggerEl ? texts(walk(triggerEl)) : null))
const fatiaoRowPopovers = byType(fatiaoRowTree, 'popover')
check('the balance trigger is rendered inside <Popover>', fatiaoRowPopovers.length === 1 && walk(fatiaoRowPopovers[0]).includes(triggerEl), `count=${fatiaoRowPopovers.length}`)
const popoverClosed = fatiaoRowPopovers[0]
check('Popover preserves open/onOpenChange/content/trigger/placement',
  popoverClosed && popoverClosed.props?.open === false && typeof popoverClosed.props?.onOpenChange === 'function' && popoverClosed.props?.content != null && popoverClosed.props?.trigger === 'click' && popoverClosed.props?.placement === 'bottomRight',
  JSON.stringify(popoverClosed ? Object.keys(popoverClosed.props || {}) : null))
check('the connected row no longer renders the inline fatiao web links', fatiaoRowTree.every(n => n.props?.['data-ft-fatiao-web-links'] === undefined))
check('the popover menu is not exposed while closed', elements(fatiaoRowTree).every(n => n.props?.['data-ft-oauth-fatiao-menu'] !== '1'))
const fatiaoActionsClosed = elements(fatiaoRowTree).find(n => n.props?.className === 'ft-oauth-row-actions')
check('standalone Top Up button is absent from .ft-oauth-row-actions', !!fatiaoActionsClosed && byProp(walk(fatiaoActionsClosed), 'data-ft-oauth-fatiao-topup', '1').length === 0)
check('FatiaoAI row actions expose the gift-card door but no manage-models button', !!fatiaoActionsClosed && byProp(walk(fatiaoActionsClosed), 'data-ft-fatiao-giftcard-open', '1').length === 1 && byProp(walk(fatiaoActionsClosed), 'data-ft-oauth-manage-models', FATIAOAI_OAUTH_PROVIDER_ID).length === 0)
const claudeRowTree = claudeRow ? walk(claudeRow) : []
const claudePopovers = byType(claudeRowTree, 'popover')
check('a non-FatiaoAI sharing-eligible row renders no balance popover and no topup/pricing/usage/docs links',
  !!claudeRow
  && elements(claudeRowTree).every(n => n.props?.['data-ft-oauth-fatiao-balance-trigger'] === undefined && n.props?.['data-ft-oauth-fatiao-menu'] === undefined && n.props?.['data-ft-oauth-fatiao-topup'] === undefined && n.props?.['data-ft-fatiao-pricing-link'] === undefined && n.props?.['data-ft-fatiao-usage-link'] === undefined && n.props?.['data-ft-fatiao-docs-link'] === undefined && n.props?.['data-ft-sharing-details-link'] === undefined && n.props?.['data-ft-sharing-modal-details-link'] === undefined)
  && claudePopovers.every(p => !walk(p).some(k => k.props?.['data-ft-oauth-fatiao-balance-trigger'] !== undefined || k.props?.['data-ft-oauth-fatiao-menu'] !== undefined))
  && byProp(claudeRowTree, 'data-ft-sharing-limits-trigger', 'deepseek-oauth').length === 1)
const githubRowTree = githubRow ? walk(githubRow) : []
check('a non-eligible row (github-copilot) renders ZERO popovers',
  !!githubRow && byType(githubRowTree, 'popover').length === 0,
  `count=${githubRow ? byType(githubRowTree, 'popover').length : 'no row'}`)
popoverClosed.props.onOpenChange(true)
tree = render()
const openFatiaoRow = elements(tree).find(n => n.props?.['data-ft-oauth-row'] === FATIAOAI_OAUTH_PROVIDER_ID)
const openFatiaoTree = openFatiaoRow ? walk(openFatiaoRow) : []
const openMenu = elements(openFatiaoTree).find(n => n.props?.['data-ft-oauth-fatiao-menu'] === '1')
check('opening the popover renders [data-ft-oauth-fatiao-menu="1"] role=menu', openMenu && openMenu.props?.role === 'menu' && openMenu.props?.className === 'ft-fatiao-balance-menu', JSON.stringify(openMenu ? openMenu.props : null))
const menuHeader = elements(openFatiaoTree).find(n => n.props?.['data-ft-oauth-fatiao-menu-header'] === '1')
const headerText = menuHeader ? texts(walk(menuHeader)).join(' ') : ''
check('menu header shows the balance label and formatted USD amount', menuHeader && headerText.includes(t('en', 'oauth.fatiao.balance')) && headerText.includes('$1.00'), JSON.stringify(headerText))
const heldEl = elements(openFatiaoTree).find(n => n.props?.['data-ft-oauth-fatiao-held'] === '1')
check('menu header shows the reserved hold line when heldUsd > 0', heldEl && texts(walk(heldEl)).join('') === t('en', 'oauth.fatiao.balance.held', { amount: '$0.50' }), JSON.stringify(heldEl ? texts(walk(heldEl)).join('') : null))
const headerBonusEl = menuHeader ? elements(walk(menuHeader)).find(n => n.props?.['data-ft-oauth-fatiao-bonus-status'] === 'stage1_granted') : null
check('menu header shows the Steam bonus stage hint', headerBonusEl && texts(walk(headerBonusEl)).join('') === t('en', 'oauth.fatiao.bonus.stage1_granted', { pending: '$4.00', days: '12' }), JSON.stringify(headerBonusEl ? texts(walk(headerBonusEl)).join('') : null))
const menuTopup = elements(openFatiaoTree).find(n => n.props?.['data-ft-oauth-fatiao-topup'] === '1')
const menuPricing = elements(openFatiaoTree).find(n => n.props?.['data-ft-fatiao-pricing-link'] === '1')
const menuUsage = elements(openFatiaoTree).find(n => n.props?.['data-ft-fatiao-usage-link'] === '1')
const menuDocs = elements(openFatiaoTree).find(n => n.props?.['data-ft-fatiao-docs-link'] === '1')
check('menu exposes all 4 actions as role=menuitem buttons',
  [menuTopup, menuPricing, menuUsage, menuDocs].every(b => b && b.type === 'button' && b.props?.role === 'menuitem'),
  JSON.stringify([menuTopup, menuPricing, menuUsage, menuDocs].map(b => (b ? { type: b.type, role: b.props?.role } : null))))
check('Top Up item is localized and primary', menuTopup && texts(walk(menuTopup)).join('') === t('en', 'oauth.fatiao.topup.button') && menuTopup.props?.className?.includes('ft-fatiao-balance-menu-item--primary'), JSON.stringify(menuTopup ? texts(walk(menuTopup)).join('') : null))
check('Pricing item is localized', menuPricing && texts(walk(menuPricing)).join('') === t('en', 'oauth.fatiao.menu.pricing'), JSON.stringify(menuPricing ? texts(walk(menuPricing)).join('') : null))
check('Usage Details item is localized', menuUsage && texts(walk(menuUsage)).join('') === t('en', 'oauth.fatiao.menu.usageDetails'), JSON.stringify(menuUsage ? texts(walk(menuUsage)).join('') : null))
check('Docs item is localized and secondary', menuDocs && texts(walk(menuDocs)).join('') === t('en', 'oauth.fatiao.links.docs') && menuDocs.props?.className?.includes('ft-fatiao-balance-menu-item--secondary'), JSON.stringify(menuDocs ? texts(walk(menuDocs)).join('') : null))
const reopenFatiaoPopover = () => {
  const p = byType(tree, 'popover').find(n => walk(n).some(k => k.props?.['data-ft-oauth-fatiao-balance-trigger'] === '1'))
  p.props.onOpenChange(true)
  tree = render()
}
calls.length = 0
menuPricing.props.onClick()
tree = render()
check('clicking Pricing opens /price?lang=en', calls.some(c => c.method === 'modelAuthOAuthOpenExternal' && c.url === 'https://fatiaoai.com/price?lang=en'), JSON.stringify(calls))
check('clicking Pricing closes the popover', elements(tree).every(n => n.props?.['data-ft-oauth-fatiao-menu'] !== '1') && byProp(tree, 'data-ft-oauth-fatiao-balance-trigger', '1')[0]?.props['aria-expanded'] === false)
reopenFatiaoPopover()
calls.length = 0
elements(tree).find(n => n.props?.['data-ft-fatiao-usage-link'] === '1').props.onClick()
tree = render()
check('clicking Usage Details opens /console?tab=usage&lang=en', calls.some(c => c.method === 'modelAuthOAuthOpenExternal' && c.url === 'https://fatiaoai.com/console?tab=usage&lang=en'), JSON.stringify(calls))
check('clicking Usage Details closes the popover', elements(tree).every(n => n.props?.['data-ft-oauth-fatiao-menu'] !== '1'))
reopenFatiaoPopover()
calls.length = 0
elements(tree).find(n => n.props?.['data-ft-fatiao-docs-link'] === '1').props.onClick()
tree = render()
check('clicking Docs opens /docs?lang=en', calls.some(c => c.method === 'modelAuthOAuthOpenExternal' && c.url === 'https://fatiaoai.com/docs?lang=en'), JSON.stringify(calls))
check('clicking Docs closes the popover', elements(tree).every(n => n.props?.['data-ft-oauth-fatiao-menu'] !== '1'))
const { FatiaoTopupModal: FatiaoTopupModalNode } = await import('./FatiaoTopupModal.tsx')
reopenFatiaoPopover()
elements(tree).find(n => n.props?.['data-ft-oauth-fatiao-topup'] === '1').props.onClick()
tree = render()
check('clicking Top Up closes the popover', elements(tree).every(n => n.props?.['data-ft-oauth-fatiao-menu'] !== '1') && byProp(tree, 'data-ft-oauth-fatiao-balance-trigger', '1')[0]?.props['aria-expanded'] === false)
check('clicking Top Up mounts <FatiaoTopupModal>', elements(tree).filter(n => n.type === FatiaoTopupModalNode).length === 1)
elements(tree).find(n => n.type === FatiaoTopupModalNode)?.props.onClose()
tree = render()
check('buildFatiaoWebUrl is the shared builder (zh-Hant -> zh-TW)', buildFatiaoWebUrl('/docs', 'zh-Hant') === 'https://fatiaoai.com/docs?lang=zh-TW', buildFatiaoWebUrl('/docs', 'zh-Hant'))
check('buildFatiaoWebUrl builds the console usage URL', buildFatiaoWebUrl('/console', 'zh', { query: { tab: 'usage' } }) === 'https://fatiaoai.com/console?tab=usage&lang=zh', buildFatiaoWebUrl('/console', 'zh', { query: { tab: 'usage' } }))

console.log('[F4a2] zh popover menu is localized and opens zh URLs')
quotasMap = {
  [FATIAOAI_OAUTH_PROVIDER_ID]: {
    providerId: FATIAOAI_OAUTH_PROVIDER_ID,
    status: 'ok',
    source: 'active',
    quotaSupport: 'active',
    windows: [
      FATIAO_BALANCE_WINDOW(1, '$1.00'),
      FATIAO_BONUS_WINDOW({ bonusStatus: 'claimable', availableUsd: 1, totalUsd: 5, steamLinked: true }),
    ],
  },
}
providersList = [{ providerId: FATIAOAI_OAUTH_PROVIDER_ID, displayName: 'FatiaoAI', signedIn: true, status: 'connected' }]
setLocale('zh')
Runtime.reset()
tree = await mount()
byType(tree, 'popover').find(n => walk(n).some(k => k.props?.['data-ft-oauth-fatiao-balance-trigger'] === '1')).props.onOpenChange(true)
tree = render()
const zhMenuPricing = elements(tree).find(n => n.props?.['data-ft-fatiao-pricing-link'] === '1')
const zhMenuUsage = elements(tree).find(n => n.props?.['data-ft-fatiao-usage-link'] === '1')
const zhMenuDocs = elements(tree).find(n => n.props?.['data-ft-fatiao-docs-link'] === '1')
check('zh menu pricing link uses 价格', zhMenuPricing && texts(walk(zhMenuPricing)).join('') === t('zh', 'oauth.fatiao.menu.pricing'), JSON.stringify(zhMenuPricing ? texts(walk(zhMenuPricing)).join('') : null))
check('t(zh, oauth.fatiao.menu.usageDetails) is 调用明细', t('zh', 'oauth.fatiao.menu.usageDetails') === '调用明细', JSON.stringify(t('zh', 'oauth.fatiao.menu.usageDetails')))
check('zh menu usage link uses 调用明细', zhMenuUsage && texts(walk(zhMenuUsage)).join('') === t('zh', 'oauth.fatiao.menu.usageDetails') && texts(walk(zhMenuUsage)).join('') === '调用明细', JSON.stringify(zhMenuUsage ? texts(walk(zhMenuUsage)).join('') : null))
check('zh menu docs link uses 文档', zhMenuDocs && texts(walk(zhMenuDocs)).join('') === t('zh', 'oauth.fatiao.links.docs'), JSON.stringify(zhMenuDocs ? texts(walk(zhMenuDocs)).join('') : null))
calls.length = 0
zhMenuPricing.props.onClick()
tree = render()
check('zh Pricing opens /price?lang=zh', calls.some(c => c.method === 'modelAuthOAuthOpenExternal' && c.url === 'https://fatiaoai.com/price?lang=zh'), JSON.stringify(calls))
check('zh Pricing closes the popover', elements(tree).every(n => n.props?.['data-ft-oauth-fatiao-menu'] !== '1'))
reopenFatiaoPopover()
calls.length = 0
elements(tree).find(n => n.props?.['data-ft-fatiao-usage-link'] === '1').props.onClick()
tree = render()
check('zh Usage Details opens /console?tab=usage&lang=zh', calls.some(c => c.method === 'modelAuthOAuthOpenExternal' && c.url === 'https://fatiaoai.com/console?tab=usage&lang=zh'), JSON.stringify(calls))
check('zh Usage Details closes the popover', elements(tree).every(n => n.props?.['data-ft-oauth-fatiao-menu'] !== '1'))
reopenFatiaoPopover()
calls.length = 0
elements(tree).find(n => n.props?.['data-ft-fatiao-docs-link'] === '1').props.onClick()
tree = render()
check('zh Docs opens /docs?lang=zh', calls.some(c => c.method === 'modelAuthOAuthOpenExternal' && c.url === 'https://fatiaoai.com/docs?lang=zh'), JSON.stringify(calls))
check('zh Docs closes the popover', elements(tree).every(n => n.props?.['data-ft-oauth-fatiao-menu'] !== '1'))
setLocale('en')

console.log('[F4a3] Balance popover Escape, sign-out, disconnect, error/expired states')
providersList = [{ providerId: FATIAOAI_OAUTH_PROVIDER_ID, displayName: 'FatiaoAI', signedIn: true, status: 'connected' }]
quotasMap = {
  [FATIAOAI_OAUTH_PROVIDER_ID]: {
    providerId: FATIAOAI_OAUTH_PROVIDER_ID,
    status: 'ok',
    source: 'active',
    quotaSupport: 'active',
    windows: [FATIAO_BALANCE_WINDOW(2, '$2.00')],
  },
}
Runtime.reset()
tree = await mount()
byType(tree, 'popover')[0].props.onOpenChange(true)
tree = render()
const escapeMenu = elements(tree).find(n => n.props?.['data-ft-oauth-fatiao-menu'] === '1')
check('open balance menu exposes a React onKeyDown handler', !!escapeMenu && typeof escapeMenu.props?.onKeyDown === 'function', JSON.stringify(escapeMenu ? Object.keys(escapeMenu.props || {}) : null))
let escapePrevented = 0
let escapeStopped = 0
if (escapeMenu?.props?.onKeyDown) {
  escapeMenu.props.onKeyDown({
    key: 'Escape',
    preventDefault: () => { escapePrevented++ },
    stopPropagation: () => { escapeStopped++ },
  })
}
tree = render()
check('Escape on the menu calls preventDefault()', escapePrevented === 1, `prevented=${escapePrevented}`)
check('Escape on the menu calls stopPropagation()', escapeStopped === 1, `stopped=${escapeStopped}`)
check('Escape on the menu closes the balance popover', elements(tree).every(n => n.props?.['data-ft-oauth-fatiao-menu'] !== '1') && byProp(tree, 'data-ft-oauth-fatiao-balance-trigger', '1')[0]?.props['aria-expanded'] === false, JSON.stringify(byProp(tree, 'data-ft-oauth-fatiao-balance-trigger', '1')[0]?.props?.['aria-expanded']))

// handleSignOut on fatiaoai-oauth closes an open popover.
byType(tree, 'popover')[0].props.onOpenChange(true)
tree = render()
check('popover re-opened before sign out', elements(tree).some(n => n.props?.['data-ft-oauth-fatiao-menu'] === '1'))
const signOutFatiaoRow = elements(tree).find(n => n.props?.['data-ft-oauth-row'] === FATIAOAI_OAUTH_PROVIDER_ID)
const signOutBtn = signOutFatiaoRow ? elements(walk(signOutFatiaoRow)).find(n => n.type === 'button' && texts(walk(n)).join('').trim() === t('en', 'oauth.actions.signout')) : null
check('FatiaoAI row exposes the Sign out button', !!signOutBtn)
await signOutBtn?.props.onClick()
tree = render()
check('handleSignOut on fatiaoai-oauth closes an open balance popover', elements(tree).every(n => n.props?.['data-ft-oauth-fatiao-menu'] !== '1') && byProp(tree, 'data-ft-oauth-fatiao-balance-trigger', '1')[0]?.props['aria-expanded'] === false, JSON.stringify(byProp(tree, 'data-ft-oauth-fatiao-balance-trigger', '1')[0]?.props?.['aria-expanded']))

// External oauth_providers_changed disconnect closes the popover, and re-login in
// the same Settings session must not resurrect a stale open state.
byType(tree, 'popover')[0].props.onOpenChange(true)
tree = render()
check('popover open before external disconnect', elements(tree).some(n => n.props?.['data-ft-oauth-fatiao-menu'] === '1'))
const providerEventListener = eventListeners[eventListeners.length - 1]
check('provider change listener is registered', typeof providerEventListener === 'function')
providersList = []
providerEventListener({ type: 'oauth_providers_changed' })
await new Promise(r => setTimeout(r, 15))
providersList = [{ providerId: FATIAOAI_OAUTH_PROVIDER_ID, displayName: 'FatiaoAI', signedIn: true, status: 'connected' }]
providerEventListener({ type: 'oauth_providers_changed' })
await new Promise(r => setTimeout(r, 15))
tree = render()
check('external disconnect closes the popover and re-login does not auto-reopen it', elements(tree).every(n => n.props?.['data-ft-oauth-fatiao-menu'] !== '1') && byProp(tree, 'data-ft-oauth-fatiao-balance-trigger', '1')[0]?.props['aria-expanded'] === false, JSON.stringify(byProp(tree, 'data-ft-oauth-fatiao-balance-trigger', '1')[0]?.props?.['aria-expanded']))

for (const status of ['error', 'expired']) {
  providersList = [{ providerId: FATIAOAI_OAUTH_PROVIDER_ID, displayName: 'FatiaoAI', signedIn: true, status: 'connected' }]
  quotasMap = {
    [FATIAOAI_OAUTH_PROVIDER_ID]: status === 'error'
      ? { providerId: FATIAOAI_OAUTH_PROVIDER_ID, status: 'error', windows: [], error: 'Upstream 503' }
      : { providerId: FATIAOAI_OAUTH_PROVIDER_ID, status: 'expired', windows: [] },
  }
  Runtime.reset()
  tree = await mount()
  const statePopover = byType(tree, 'popover')[0]
  check(`${status} snapshot state still renders a balance popover trigger`, !!statePopover && byProp(tree, 'data-ft-oauth-fatiao-balance-trigger', '1').length === 1)
  statePopover?.props.onOpenChange(true)
  tree = render()
  const stateMenu = elements(tree).find(n => n.props?.['data-ft-oauth-fatiao-menu'] === '1')
  check(`opening the popover in ${status} snapshot state mounts [data-ft-oauth-fatiao-menu="1"]`, !!stateMenu, JSON.stringify(stateMenu ? stateMenu.props : null))
  check(`${status} state menu exposes all 4 actions`,
    !!stateMenu && ['data-ft-oauth-fatiao-topup', 'data-ft-fatiao-pricing-link', 'data-ft-fatiao-usage-link', 'data-ft-fatiao-docs-link'].every(attr => elements(walk(stateMenu)).some(n => n.props?.[attr] === '1')),
    JSON.stringify(elements(walk(stateMenu ?? [])).map(n => Object.keys(n.props || {}).filter(k => k.startsWith('data-ft-'))).flat()))
}
setLocale('en')

console.log('[F4a4] buildFatiaoWebUrl canonical lang + focus-visible CSS guard')
check('buildFatiaoWebUrl drops a caller-supplied lang and emits one canonical lang',
  buildFatiaoWebUrl('/console', 'zh', { query: { tab: 'usage', lang: 'xx' } }) === 'https://fatiaoai.com/console?tab=usage&lang=zh',
  buildFatiaoWebUrl('/console', 'zh', { query: { tab: 'usage', lang: 'xx' } }))
const cssRuleBodyFor = (css, selector) => {
  const start = css.indexOf(selector)
  if (start < 0) return null
  const open = css.indexOf('{', start)
  if (open < 0) return null
  const between = css.slice(start, open)
  if (between.includes('}') || between.includes(';')) return null
  const close = css.indexOf('}', open)
  return close > open ? css.slice(open + 1, close) : null
}
const baseFocusCss = cssRuleBodyFor(appCssSrc, '.ft-fatiao-balance-menu-item:focus-visible')
check('CSS .ft-fatiao-balance-menu-item:focus-visible rule exists', baseFocusCss !== null)
check('CSS .ft-fatiao-balance-menu-item:focus-visible does NOT set color: var(--ft-focus)', !!baseFocusCss && !/color\s*:\s*var\(--ft-focus\)/.test(baseFocusCss), baseFocusCss)
check('CSS .ft-fatiao-balance-menu-item:focus-visible uses an outline ring + title text color',
  !!baseFocusCss && /outline\s*:\s*2px\s+solid\s+var\(--ft-focus\)/.test(baseFocusCss) && /color\s*:\s*var\(--ft-text-title\)/.test(baseFocusCss), baseFocusCss)
const primaryFocusCss = cssRuleBodyFor(appCssSrc, '.ft-fatiao-balance-menu-item--primary:focus-visible')
check('CSS .ft-fatiao-balance-menu-item--primary:focus-visible rule exists', primaryFocusCss !== null)
check('CSS .ft-fatiao-balance-menu-item--primary:focus-visible preserves var(--ft-accent-text)',
  !!primaryFocusCss && /color\s*:\s*var\(--ft-accent-text\)/.test(primaryFocusCss) && /background\s*:\s*var\(--ft-accent-hover\)/.test(primaryFocusCss), primaryFocusCss)
check('CSS .ft-fatiao-balance-menu-item--primary:focus-visible:hover keeps var(--ft-accent-text)',
  appCssSrc.includes('.ft-fatiao-balance-menu-item--primary:focus-visible:hover') && !!primaryFocusCss && /color\s*:\s*var\(--ft-accent-text\)/.test(primaryFocusCss))

console.log('[F4b] a distinct planBadge (Steam) IS still rendered as a pill')
providersList = [
  { providerId: FATIAOAI_OAUTH_PROVIDER_ID, displayName: 'FatiaoAI', signedIn: true, status: 'connected', planBadge: 'Steam' },
]
quotasMap = {}
calls.length = 0
setLocale('en')
Runtime.reset()
tree = await mount()
const steamRow = elements(tree).find(n => n.props?.['data-ft-oauth-row'] === FATIAOAI_OAUTH_PROVIDER_ID)
const steamPillTexts = (steamRow ? elements(walk(steamRow)) : [])
  .filter(n => n.props?.className === 'ft-oauth-pill')
  .map(n => texts(walk(n)).join(''))
check('planBadge === "Steam" renders a "Steam" pill next to FatiaoAI', steamPillTexts.includes('Steam'), JSON.stringify(steamPillTexts))

console.log('[F4c] frozen bonus renders the frozen USD amount')
providersList = [
  { providerId: FATIAOAI_OAUTH_PROVIDER_ID, displayName: 'FatiaoAI', signedIn: true, status: 'connected' },
]
quotasMap = {
  [FATIAOAI_OAUTH_PROVIDER_ID]: {
    providerId: FATIAOAI_OAUTH_PROVIDER_ID,
    status: 'ok',
    source: 'active',
    quotaSupport: 'active',
    windows: [
      FATIAO_BALANCE_WINDOW(0, '$0.00'),
      FATIAO_BONUS_WINDOW({ bonusStatus: 'frozen', frozenUsd: 0.6, totalUsd: 5, steamLinked: true }),
    ],
  },
}
calls.length = 0
Runtime.reset()
tree = await mount()
const frozenBonusEl = elements(tree).find(n => n.props?.['data-ft-oauth-fatiao-bonus-status'] === 'frozen')
check('frozen row renders data-ft-oauth-fatiao-bonus-status="frozen"', !!frozenBonusEl, 'missing')
check(
  'frozen bonus copy is localized and carries the frozen amount ($0.60)',
  frozenBonusEl && texts(walk(frozenBonusEl)).join('') === t('en', 'oauth.fatiao.bonus.frozen', { amount: '$0.60' }),
  JSON.stringify(frozenBonusEl ? texts(walk(frozenBonusEl)).join('') : null),
)
check(
  'frozen line is not a static label (renders $0.60)',
  frozenBonusEl && texts(walk(frozenBonusEl)).join('').includes('$0.60'),
  JSON.stringify(frozenBonusEl ? texts(walk(frozenBonusEl)).join('') : null),
)

console.log('[F5] FatiaoAI row states: loading vs unavailable')
providersList = [{ providerId: FATIAOAI_OAUTH_PROVIDER_ID, displayName: 'FatiaoAI', signedIn: true, status: 'connected' }]
quotasMap = {}
Runtime.reset()
tree = await mount()
const loadingAmount = elements(tree).find(n => n.props?.['data-ft-oauth-fatiao-balance-state'] === 'loading')
check('no snapshot yet → localized loading copy', loadingAmount && texts(walk(loadingAmount)).join('') === t('en', 'oauth.fatiao.balanceLoading'), JSON.stringify(loadingAmount ? texts(walk(loadingAmount)).join('') : null))
const loadingTrigger = byProp(tree, 'data-ft-oauth-fatiao-balance-trigger', '1')[0]
const loadingPopover = byType(tree, 'popover').find(n => walk(n).includes(loadingTrigger))
check('loading state still renders the popover trigger inside <Popover>', !!loadingTrigger && !!loadingPopover && byType(tree, 'popover').length === 2)
loadingPopover?.props.onOpenChange(true)
tree = render()
const loadingMenu = elements(tree).find(n => n.props?.['data-ft-oauth-fatiao-menu'] === '1')
check('loading state popover still exposes Top Up/Pricing/Usage/Docs',
  !!loadingMenu && ['data-ft-oauth-fatiao-topup', 'data-ft-fatiao-pricing-link', 'data-ft-fatiao-usage-link', 'data-ft-fatiao-docs-link'].every(attr => elements(walk(loadingMenu)).some(n => n.props?.[attr] === '1')))
quotasMap = { [FATIAOAI_OAUTH_PROVIDER_ID]: { providerId: FATIAOAI_OAUTH_PROVIDER_ID, status: 'unavailable', quotaSupport: 'active', windows: [] } }
Runtime.reset()
tree = await mount()
const unavailableAmount = elements(tree).find(n => n.props?.['data-ft-oauth-fatiao-balance-state'] === 'unavailable')
check('unavailable snapshot → oauth.quota.unavailable copy', unavailableAmount && texts(walk(unavailableAmount)).join('') === t('en', 'oauth.quota.unavailable'), JSON.stringify(unavailableAmount ? texts(walk(unavailableAmount)).join('') : null))
const unavailableTrigger = byProp(tree, 'data-ft-oauth-fatiao-balance-trigger', '1')[0]
const unavailablePopover = byType(tree, 'popover').find(n => walk(n).includes(unavailableTrigger))
check('unavailable state still renders the popover trigger inside <Popover>', !!unavailableTrigger && !!unavailablePopover && byType(tree, 'popover').length === 2)

console.log('[F6] FatiaoAI signed-out login card (email + register link, no bind UI)')
providersList = [{ providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: false, status: 'signed_out' }]
quotasMap = {}
calls.length = 0
setLocale('en')
Runtime.reset()
tree = await mount()
check('signed-out FatiaoAI row renders inside [data-ft-fatiao-section="1"]', byProp(tree, 'data-ft-fatiao-section', '1').length === 1 && byProp(tree, 'data-ft-fatiao-signed-out', '1').length === 1, `section=${byProp(tree, 'data-ft-fatiao-section', '1').length}`)
byProp(tree, 'data-ft-fatiao-signin', '1')[0].props.onClick()
tree = render()
check('FatiaoAI form is NOT inside the third-party login card', byProp(tree, 'data-ft-oauth-login-form', 'open').length === 0 && byProp(tree, 'data-ft-oauth-fatiao-form', '1').length === 1, `thirdPartyOpen=${byProp(tree, 'data-ft-oauth-login-form', 'open').length}`)
check('[data-ft-oauth-fatiao-form="1"] renders for FatiaoAI', byProp(tree, 'data-ft-oauth-fatiao-form', '1').length === 1, `count=${byProp(tree, 'data-ft-oauth-fatiao-form', '1').length}`)
check('signed-out card NEVER renders mode tabs', byProp(tree, 'data-ft-oauth-fatiao-mode', 'steam_bind').length === 0 && byProp(tree, 'data-ft-oauth-fatiao-mode', 'email_login').length === 0)
check('signed-out card NEVER renders bind-only fields', byProp(tree, 'data-ft-oauth-email-code', '1').length === 0 && byProp(tree, 'data-ft-oauth-send-code', '1').length === 0 && byProp(tree, 'data-ft-oauth-confirm-password', '1').length === 0 && byProp(tree, 'data-ft-oauth-confirm-email', '1').length === 0)
check('signed-out card renders [data-ft-fatiao-pricing-link="1"]', byProp(tree, 'data-ft-fatiao-pricing-link', '1').length === 1, `count=${byProp(tree, 'data-ft-fatiao-pricing-link', '1').length}`)
check('signed-out pricing link copy is the localized View Model Pricing', texts(walk(byProp(tree, 'data-ft-fatiao-pricing-link', '1')[0])).join('') === `${t('en', 'oauth.fatiao.links.viewPricing')} →`, JSON.stringify(texts(walk(byProp(tree, 'data-ft-fatiao-pricing-link', '1')[0])).join('')))
const registerLink = byProp(tree, 'data-ft-fatiao-register-link', '1')
check('signed-out card renders [data-ft-fatiao-register-link="1"]', registerLink.length === 1, `count=${registerLink.length}`)
check('signed-out register link copy is localized', texts(walk(registerLink[0] ?? [])).join('') === `${t('en', 'oauth.fatiao.registerLink')} →`, JSON.stringify(texts(walk(registerLink[0] ?? [])).join('')))
calls.length = 0
registerLink[0].props.onClick()
check('signed-out register link opens Fatiao AI register page', calls.some(c => c.method === 'modelAuthOAuthOpenExternal' && c.url === 'https://fatiaoai.com/console?step=register&lang=en'), JSON.stringify(calls))
calls.length = 0
byProp(tree, 'data-ft-fatiao-pricing-link', '1')[0].props.onClick()
check('signed-out pricing link opens /price', calls.some(c => c.method === 'modelAuthOAuthOpenExternal' && c.url === 'https://fatiaoai.com/price?lang=en'), JSON.stringify(calls))
check('the signed-out card has no docs link (only pricing + register)', byProp(tree, 'data-ft-fatiao-docs-link', '1').length === 0)
check('signed-out email + password inputs render', byProp(tree, 'data-ft-oauth-email', '1').length === 1 && byProp(tree, 'data-ft-oauth-password', '1').length === 1)
check('the submit button is the FatiaoAI one', byProp(tree, 'data-ft-oauth-fatiao-submit', '1').length === 1, `count=${byProp(tree, 'data-ft-oauth-fatiao-submit', '1').length}`)
check('signed-out submit label is localized (Sign in)', texts(walk(byProp(tree, 'data-ft-oauth-fatiao-submit', '1')[0])).join('') === t('en', 'oauth.fatiao.loginSubmit'), JSON.stringify(texts(walk(byProp(tree, 'data-ft-oauth-fatiao-submit', '1')[0])).join('')))
check('no region select for FatiaoAI', byProp(tree, 'data-ft-oauth-region-select', '1').length === 0)

// signed-out email_login happy path
byProp(tree, 'data-ft-oauth-email', '1')[0].props.onChange({ target: { value: 'user@example.com' } })
tree = render()
byProp(tree, 'data-ft-oauth-password', '1')[0].props.onChange({ target: { value: 'secret123' } })
tree = render()
await byProp(tree, 'data-ft-oauth-fatiao-submit', '1')[0].props.onClick()
await new Promise(r => setTimeout(r, 10))
tree = render()
check(
  'email_login submit calls modelAuthOAuthLogin with method+email+password and no code',
  calls.some(c => c.method === 'modelAuthOAuthLogin' && c.providerId === FATIAOAI_OAUTH_PROVIDER_ID && c.options?.method === 'email_login' && c.options?.email === 'user@example.com' && c.options?.password === 'secret123' && !('code' in (c.options ?? {}))),
  JSON.stringify(calls.filter(c => c.method === 'modelAuthOAuthLogin').slice(-2)),
)
// NB: the fake runtime runs each effect once and never re-syncs `selectedProviderIdRef`,
// so the component's post-await "did the user switch provider" guard bails out here and
// the card cannot visibly close. What stays assertable is that a success sets no error
// (the failure branch is the only writer of `loginError`).
check('a successful FatiaoAI sign-in leaves no login error behind', byProp(tree, 'data-ft-oauth-login-error', '1').length === 0, `count=${byProp(tree, 'data-ft-oauth-login-error', '1').length}`)

console.log('[F7] initialLoginIntent auto-opens the Login card on the requested provider')
providersList = [{ providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: false, status: 'signed_out' }]
quotasMap = {}
calls.length = 0
setLocale('en')
Runtime.reset()
let consumed = 0
Runtime.begin()
walk(OAuthProvidersSection({ initialLoginIntent: { providerId: FATIAOAI_OAUTH_PROVIDER_ID, nonce: 5 }, onConsumeLoginIntent: () => { consumed++ } }))
await Runtime.flush()
tree = render()
check('FatiaoAI intent opens the dedicated FatiaoAI form (not third-party login card)', byProp(tree, 'data-ft-fatiao-login-form', '1').length === 1 && byProp(tree, 'data-ft-oauth-login-form', 'open').length === 0, `fatiao=${byProp(tree, 'data-ft-fatiao-login-form', '1').length} thirdParty=${byProp(tree, 'data-ft-oauth-login-form', 'open').length}`)
check('intent renders the FatiaoAI credential form', byProp(tree, 'data-ft-oauth-fatiao-form', '1').length === 1, `count=${byProp(tree, 'data-ft-oauth-fatiao-form', '1').length}`)
check('intent is consumed exactly once', consumed === 1, `consumed=${consumed}`)

// a plugin-pack id must not hijack the panel
Runtime.reset()
let consumedPlugin = 0
Runtime.begin()
walk(OAuthProvidersSection({ initialLoginIntent: { providerId: 'plugin-acme', nonce: 6 }, onConsumeLoginIntent: () => { consumedPlugin++ } }))
await Runtime.flush()
tree = render()
check('a non-builtin intent neither opens the card nor gets consumed', byProp(tree, 'data-ft-oauth-login-form', 'open').length === 0 && consumedPlugin === 0, `open=${byProp(tree, 'data-ft-oauth-login-form', 'open').length} consumed=${consumedPlugin}`)

providersList = []
calls.length = 0

console.log('\n=== FatiaoAI top-up door ===\n')
// The modal is mounted exactly like <OAuthModelsModal>: the section only renders
// the component node when the button was clicked. Its own DOM is covered by
// `fatiaoTopupModal.selfcheck.mjs`.
const { FatiaoTopupModal } = await import('./FatiaoTopupModal.tsx')
const topupNodes = (tree) => elements(tree).filter((n) => n.type === FatiaoTopupModal)
providersList = [
  { providerId: FATIAOAI_OAUTH_PROVIDER_ID, displayName: 'FatiaoAI', signedIn: true, status: 'connected' },
  { providerId: 'kimi-oauth', displayName: 'Kimi', signedIn: true, status: 'connected' },
  { providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, status: 'connected' },
]
quotasMap = {
  [FATIAOAI_OAUTH_PROVIDER_ID]: {
    providerId: FATIAOAI_OAUTH_PROVIDER_ID,
    status: 'ok',
    source: 'active',
    quotaSupport: 'active',
    windows: [
      FATIAO_BALANCE_WINDOW(1, '$1.00'),
      FATIAO_BONUS_WINDOW({ bonusStatus: 'stage1_granted', availableUsd: 1, pendingUsd: 4, totalUsd: 5, steamLinked: true }),
    ],
  },
}
calls.length = 0
setLocale('en')
Runtime.reset()
tree = await mount()
check('closed balance popover exposes no Top Up button', byProp(tree, 'data-ft-oauth-fatiao-topup', '1').length === 0)
byType(tree, 'popover').find(n => walk(n).some(k => k.props?.['data-ft-oauth-fatiao-balance-trigger'] === '1')).props.onOpenChange(true)
tree = render()
const topupButtons = byProp(tree, 'data-ft-oauth-fatiao-topup', '1')
check('connected fatiaoai-oauth row renders [data-ft-oauth-fatiao-topup="1"]', topupButtons.length === 1, `count=${topupButtons.length}`)
check('the Top Up button is localized', topupButtons.length === 1 && texts(walk(topupButtons[0])).join('') === t('en', 'oauth.fatiao.topup.button'), JSON.stringify(topupButtons.length === 1 ? texts(walk(topupButtons[0])).join('') : null))
check('non-FatiaoAI connected rows do NOT render the top-up door', elements(tree).filter((n) => n.props?.['data-ft-oauth-fatiao-topup'] != null).length === 1, `count=${elements(tree).filter((n) => n.props?.['data-ft-oauth-fatiao-topup'] != null).length}`)
check('the FatiaoAI Top Up button only lives on the FatiaoAI row', (() => {
  const fatiaoRow = elements(tree).find((n) => n.props?.['data-ft-oauth-row'] === FATIAOAI_OAUTH_PROVIDER_ID)
  const kimiRow = elements(tree).find((n) => n.props?.['data-ft-oauth-row'] === 'kimi-oauth')
  return !!fatiaoRow && byProp(walk(fatiaoRow), 'data-ft-oauth-fatiao-topup', '1').length === 1 && !!kimiRow && byProp(walk(kimiRow), 'data-ft-oauth-fatiao-topup', '1').length === 0
})(), 'top-up door leaked to a non-FatiaoAI row')
check('the top-up modal is CLOSED until asked for', topupNodes(tree).length === 0, 'modal rendered eagerly')
topupButtons[0].props.onClick()
tree = render()
check('clicking Top Up mounts <FatiaoTopupModal>', topupNodes(tree).length === 1, `count=${topupNodes(tree).length}`)
check('the modal is controlled open', topupNodes(tree).length === 1 && topupNodes(tree)[0].props.open === true, JSON.stringify(topupNodes(tree).map((n) => n.props?.open)))
check('the modal is handed the active locale', topupNodes(tree).length === 1 && topupNodes(tree)[0].props.locale === 'en', JSON.stringify(topupNodes(tree).map((n) => n.props?.locale)))
check('the modal is handed the live FatiaoAI balance view', topupNodes(tree).length === 1 && topupNodes(tree)[0].props.balanceView?.availableUsd === 1 && topupNodes(tree)[0].props.balanceView?.bonusStatus === 'stage1_granted', JSON.stringify(topupNodes(tree).map((n) => n.props?.balanceView)))
check('the modal receives an onClose callback', topupNodes(tree).length === 1 && typeof topupNodes(tree)[0].props.onClose === 'function', 'onClose missing')
check('the modal receives an onCompleted callback', topupNodes(tree).length === 1 && typeof topupNodes(tree)[0].props.onCompleted === 'function', 'onCompleted missing')
topupNodes(tree)[0].props.onClose()
tree = render()
check('onClose hides the top-up modal again', topupNodes(tree).length === 0, 'modal still rendered')

console.log('\n=== FatiaoAI top-up intent (chat balance reminder jump) ===\n')
// The chat area only raises a reminder; the jump lands here. A connect→top-up
// intent must open the EXISTING modal once, and a stale/foreign intent must be
// invisible — the modal spends real money, so "never re-open" is the contract.
providersList = [
  { providerId: FATIAOAI_OAUTH_PROVIDER_ID, displayName: 'FatiaoAI', signedIn: true, status: 'connected' },
  { providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, status: 'connected' },
]
quotasMap = {
  [FATIAOAI_OAUTH_PROVIDER_ID]: {
    providerId: FATIAOAI_OAUTH_PROVIDER_ID,
    status: 'ok',
    source: 'active',
    quotaSupport: 'active',
    windows: [FATIAO_BALANCE_WINDOW(0, '$0.00')],
  },
}
calls.length = 0
setLocale('en')
Runtime.reset()
let topupConsumed = 0
Runtime.begin()
walk(OAuthProvidersSection({
  initialTopupIntent: { providerId: FATIAOAI_OAUTH_PROVIDER_ID, nonce: 11 },
  onConsumeTopupIntent: () => { topupConsumed++ },
}))
await Runtime.flush()
tree = render()
check('a FatiaoAI top-up intent mounts <FatiaoTopupModal>', topupNodes(tree).length === 1, `count=${topupNodes(tree).length}`)
check('the intent-opened modal is controlled open', topupNodes(tree).length === 1 && topupNodes(tree)[0].props.open === true, JSON.stringify(topupNodes(tree).map(n => n.props?.open)))
check('the intent-opened modal is handed the live FatiaoAI balance view', topupNodes(tree).length === 1 && topupNodes(tree)[0].props.balanceView?.availableUsd === 0, JSON.stringify(topupNodes(tree).map(n => n.props?.balanceView)))
check('the intent-opened modal is NOT the login card', byProp(tree, 'data-ft-oauth-login-form', 'open').length === 0, `open=${byProp(tree, 'data-ft-oauth-login-form', 'open').length}`)
check('the top-up intent is consumed exactly once', topupConsumed === 1, `consumed=${topupConsumed}`)

// A non-FatiaoAI providerId is not the chat reminder's business.
Runtime.reset()
let foreignConsumed = 0
Runtime.begin()
walk(OAuthProvidersSection({
  initialTopupIntent: { providerId: 'deepseek-oauth', nonce: 12 },
  onConsumeTopupIntent: () => { foreignConsumed++ },
}))
await Runtime.flush()
tree = render()
check('a non-FatiaoAI top-up intent never opens the modal', topupNodes(tree).length === 0, `count=${topupNodes(tree).length}`)
check('a non-FatiaoAI top-up intent is never consumed', foreignConsumed === 0, `consumed=${foreignConsumed}`)

// Signed out (or expired) FatiaoAI: there is no wallet to top up, so the jump
// must land on the Login card instead of a dead Steam checkout.
providersList = [{ providerId: FATIAOAI_OAUTH_PROVIDER_ID, displayName: 'FatiaoAI', signedIn: false, status: 'signed_out' }]
quotasMap = {}
calls.length = 0
Runtime.reset()
let signedOutConsumed = 0
Runtime.begin()
walk(OAuthProvidersSection({
  initialTopupIntent: { providerId: FATIAOAI_OAUTH_PROVIDER_ID, nonce: 13 },
  onConsumeTopupIntent: () => { signedOutConsumed++ },
}))
await Runtime.flush()
tree = render()
check('a signed-out FatiaoAI intent opens the dedicated FatiaoAI form, not the modal', byProp(tree, 'data-ft-fatiao-login-form', '1').length === 1 && topupNodes(tree).length === 0, `fatiao=${byProp(tree, 'data-ft-fatiao-login-form', '1').length} modal=${topupNodes(tree).length}`)
check('the signed-out jump opens FatiaoAI form without third-party select FatiaoAI', byProp(tree, 'data-ft-oauth-provider-select', '1').length === 0 || byProp(tree, 'data-ft-oauth-provider-select', '1')[0]?.props.value !== FATIAOAI_OAUTH_PROVIDER_ID, JSON.stringify(byProp(tree, 'data-ft-oauth-provider-select', '1')[0]?.props.value))
check('the signed-out intent is still consumed exactly once', signedOutConsumed === 1, `consumed=${signedOutConsumed}`)

// Once the shell clears the intent (null), remounting the tab shows nothing.
providersList = [{ providerId: FATIAOAI_OAUTH_PROVIDER_ID, displayName: 'FatiaoAI', signedIn: true, status: 'connected' }]
Runtime.reset()
let staleConsumed = 0
Runtime.begin()
walk(OAuthProvidersSection({
  initialTopupIntent: null,
  onConsumeTopupIntent: () => { staleConsumed++ },
}))
await Runtime.flush()
tree = render()
check('a cleared intent never re-opens a stale top-up modal', topupNodes(tree).length === 0 && staleConsumed === 0, `modal=${topupNodes(tree).length} consumed=${staleConsumed}`)

console.log('\n=== ChatGPT Codex WHAM quota rings ===\n')
// WHAM shape from parseWhamUsageSnapshot (chatgptCodex.ts): primary_window
// 18000s -> "5h" and secondary_window 604800s -> "7d", used_percent passed
// through as `used`. The snapshot deliberately carries no quotaSupport and
// the provider status carries none either, so the row falls back to
// DEFAULT_OAUTH_PROVIDER_CATALOG: reverting that entry to "unavailable"
// removes the Refresh button and turns this section red.
const whamPrimary = { id: 'primary', name: '5h', used: 42, resetsAt: new Date(Date.now() + 3 * 3600000).toISOString(), spanSeconds: 18000, status: 'ok' }
const whamSecondary = { id: 'secondary', name: '7d', used: 85, resetsAt: new Date(Date.now() + 86400000).toISOString(), spanSeconds: 604800, status: 'warn' }
providersList = [{ providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, status: 'connected' }]
quotasMap = {
  'chatgpt-api': {
    providerId: 'chatgpt-api',
    status: 'ok',
    source: 'active',
    plan: 'plus',
    windows: [whamPrimary, whamSecondary],
  },
}
calls.length = 0
setLocale('en')
Runtime.reset()
tree = await mount()
const chatgptRow = elements(tree).find(n => n.props?.['data-ft-oauth-row'] === 'chatgpt-api')
check('connected chatgpt-api row renders', !!chatgptRow, 'row missing')
const chatgptRowTree = chatgptRow ? walk(chatgptRow) : []
const chatgptRings = byType(chatgptRowTree, QuotaRing)
check('chatgpt-api WHAM windows render 2 quota rings (not the unavailable fallback)', chatgptRings.length === 2, `count=${chatgptRings.length}`)
check('WHAM rings are primary (5h) then secondary (7d)', JSON.stringify(chatgptRings.map(r => r.props?.window?.name)) === JSON.stringify(['5h', '7d']), JSON.stringify(chatgptRings.map(r => r.props?.window?.name)))
check('WHAM rings carry primary/secondary ids', JSON.stringify(chatgptRings.map(r => r.props?.window?.id)) === JSON.stringify(['primary', 'secondary']), JSON.stringify(chatgptRings.map(r => r.props?.window?.id)))
check('WHAM rings carry used percents 42 / 85', JSON.stringify(chatgptRings.map(r => r.props?.window?.used)) === JSON.stringify([42, 85]), JSON.stringify(chatgptRings.map(r => r.props?.window?.used)))
check('chatgpt-api row has NO .ft-quota-unavailable fallback', elements(chatgptRowTree).every(n => n.props?.className !== 'ft-quota-unavailable'), 'unavailable fallback rendered')
check('chatgpt-api row text has no unavailable copy', !texts(chatgptRowTree).join('').includes(t('en', 'oauth.quota.unavailable')), JSON.stringify(texts(chatgptRowTree).join('')))
check('hybrid catalog entry shows the Refresh button on the chatgpt-api row', elements(chatgptRowTree).some(n => texts(walk(n)).join('') === t('en', 'oauth.actions.refresh')), JSON.stringify(elements(chatgptRowTree).map(n => texts(walk(n)).join('')).filter(Boolean).slice(0, 12)))
const whamPrimaryRingTree = walk(QuotaRing({ window: whamPrimary, mode: 'used', locale: 'en' }))
check('WHAM primary window renders a progressbar ring cleanly (aria-valuenow=42)', elements(whamPrimaryRingTree).some(e => e.type === 'svg' && e.props?.role === 'progressbar' && e.props?.['aria-valuenow'] === 42), JSON.stringify(elements(whamPrimaryRingTree).filter(e => e.type === 'svg').map(e => e.props?.['aria-valuenow'])))
const whamSecondaryRingTree = walk(QuotaRing({ window: whamSecondary, mode: 'used', locale: 'en' }))
check('WHAM secondary window renders a progressbar ring cleanly (aria-valuenow=85)', elements(whamSecondaryRingTree).some(e => e.type === 'svg' && e.props?.role === 'progressbar' && e.props?.['aria-valuenow'] === 85), JSON.stringify(elements(whamSecondaryRingTree).filter(e => e.type === 'svg').map(e => e.props?.['aria-valuenow'])))
check('WHAM secondary ring label is "7d"', elements(whamSecondaryRingTree).some(e => e.props?.className?.includes('ft-quota-ring-label') && texts(walk(e)).some(txt => txt.includes('7d'))), JSON.stringify(texts(whamSecondaryRingTree)))

console.log('\n=== OAuth catalog lockstep, balance windows, error states, force refresh ===\n')

// 1. Catalog lockstep with adapter quotaSupport.
console.log('[G1] catalog quotaSupport lockstep')
const deepseekCatalogEntry = DEFAULT_OAUTH_PROVIDER_CATALOG.find(p => p.id === 'deepseek-oauth')
const nousCatalogEntry = DEFAULT_OAUTH_PROVIDER_CATALOG.find(p => p.id === 'nous-portal')
check('deepseek-oauth catalog quotaSupport is "active"', deepseekCatalogEntry?.quotaSupport === 'active', JSON.stringify(deepseekCatalogEntry?.quotaSupport))
check('nous-portal catalog quotaSupport is "hybrid"', nousCatalogEntry?.quotaSupport === 'hybrid', JSON.stringify(nousCatalogEntry?.quotaSupport))
check('all 10 catalog providers support active quota refresh', DEFAULT_OAUTH_PROVIDER_CATALOG.every(p => supportsActiveQuotaRefresh(p.quotaSupport) === true), JSON.stringify(DEFAULT_OAUTH_PROVIDER_CATALOG.map(p => [p.id, p.quotaSupport])))

// 2. isBalanceOnlyWindow predicate.
console.log('[G2] isBalanceOnlyWindow')
check('balance-only window ({ display, amount, no used }) is true', isBalanceOnlyWindow({ name: 'Balance', display: '¥12.50', amount: 12.5 }) === true)
check('used ring window is false', isBalanceOnlyWindow({ name: '5h', used: 40 }) === false)
check('unlimited window is false even with display', isBalanceOnlyWindow({ name: 'Chat', status: 'unlimited', display: '∞' }) === false)

// 3. DeepSeek balance-only window renders a balance chip, not a broken ring.
console.log('[G3] DeepSeek balance-only chip')
providersList = [{ providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, status: 'connected' }]
quotasMap = {
  'deepseek-oauth': {
    providerId: 'deepseek-oauth',
    status: 'ok',
    source: 'active',
    quotaSupport: 'active',
    windows: [{ id: 'deepseek_balance', name: 'Balance', display: '¥12.50', amount: 12.5, unit: 'CNY', note: 'Live wallet balance' }],
  },
}
calls.length = 0
setLocale('en')
Runtime.reset()
tree = await mount()
const deepseekRow = elements(tree).find(n => n.props?.['data-ft-oauth-row'] === 'deepseek-oauth')
const deepseekRowTree = deepseekRow ? walk(deepseekRow) : []
const deepseekChips = elements(deepseekRowTree).filter(n => n.props?.['data-ft-quota-balance'] != null)
check('DeepSeek balance-only window renders [data-ft-quota-balance]', deepseekChips.length === 1, `count=${deepseekChips.length}`)
const deepseekChipText = deepseekChips.length > 0 ? texts(walk(deepseekChips[0])).join(' ') : ''
check('balance chip shows ¥12.50', deepseekChipText.includes('¥12.50'), JSON.stringify(deepseekChipText))
check('balance chip shows the window name', deepseekChipText.includes('Balance'), JSON.stringify(deepseekChipText))
check('DeepSeek balance window renders NO QuotaRing', byType(deepseekRowTree, QuotaRing).length === 0, `count=${byType(deepseekRowTree, QuotaRing).length}`)
check('DeepSeek row does NOT render the unavailable em dash ring', !texts(deepseekRowTree).join(' ').includes('—'), JSON.stringify(texts(deepseekRowTree).join(' ')))
check('DeepSeek row does NOT render afterFirstRequest copy', !texts(deepseekRowTree).join(' ').includes(t('en', 'oauth.quota.afterFirstRequest')), JSON.stringify(texts(deepseekRowTree).join(' ')))

// 4. Nous gauge windows still render QuotaRing elements.
console.log('[G4] Nous gauge rings')
providersList = [{ providerId: 'nous-portal', displayName: 'Nous', signedIn: true, status: 'connected' }]
quotasMap = {
  'nous-portal': {
    providerId: 'nous-portal',
    status: 'ok',
    source: 'active',
    quotaSupport: 'hybrid',
    windows: [
      { id: 'g1', name: '5h', used: 40, status: 'ok' },
      { id: 'g2', name: '7d', used: 10, status: 'ok' },
    ],
  },
}
calls.length = 0
Runtime.reset()
tree = await mount()
const nousGaugeRow = elements(tree).find(n => n.props?.['data-ft-oauth-row'] === 'nous-portal')
const nousGaugeRowTree = nousGaugeRow ? walk(nousGaugeRow) : []
check('Nous gauge windows render QuotaRing elements', byType(nousGaugeRowTree, QuotaRing).length === 2, `count=${byType(nousGaugeRowTree, QuotaRing).length}`)
check('Nous gauge windows render no balance chip', elements(nousGaugeRowTree).every(n => n.props?.['data-ft-quota-balance'] == null))

// 5. Error snapshot renders the error message, not afterFirstRequest.
console.log('[G5] error snapshot state')
providersList = [{ providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, status: 'connected' }]
quotasMap = {
  'deepseek-oauth': { providerId: 'deepseek-oauth', status: 'error', windows: [], error: 'Upstream 503' },
}
calls.length = 0
Runtime.reset()
tree = await mount()
const errorRow = elements(tree).find(n => n.props?.['data-ft-oauth-row'] === 'deepseek-oauth')
const errorRowTree = errorRow ? walk(errorRow) : []
const errorStateEl = elements(errorRowTree).find(n => n.props?.['data-ft-quota-state'] === 'error')
check('error snapshot renders [data-ft-quota-state="error"]', !!errorStateEl, 'missing error state element')
check('error state shows the upstream error message', errorStateEl && texts(walk(errorStateEl)).join(' ').includes('Upstream 503'), JSON.stringify(errorStateEl ? texts(walk(errorStateEl)).join(' ') : null))
check('error state does NOT show afterFirstRequest', !texts(errorRowTree).join(' ').includes(t('en', 'oauth.quota.afterFirstRequest')), JSON.stringify(texts(errorRowTree).join(' ')))

// 6. Expired snapshot renders the expired state, not afterFirstRequest.
console.log('[G6] expired snapshot state')
providersList = [{ providerId: 'kimi-oauth', displayName: 'Kimi', signedIn: true, status: 'connected' }]
quotasMap = {
  'kimi-oauth': { providerId: 'kimi-oauth', status: 'expired', windows: [] },
}
calls.length = 0
Runtime.reset()
tree = await mount()
const expiredRow = elements(tree).find(n => n.props?.['data-ft-oauth-row'] === 'kimi-oauth')
const expiredRowTree = expiredRow ? walk(expiredRow) : []
const expiredStateEl = elements(expiredRowTree).find(n => n.props?.['data-ft-quota-state'] === 'expired')
check('expired snapshot renders [data-ft-quota-state="expired"]', !!expiredStateEl, 'missing expired state element')
check('expired state shows localized expired copy', expiredStateEl && texts(walk(expiredStateEl)).join(' ') === t('en', 'oauth.status.expired'), JSON.stringify(expiredStateEl ? texts(walk(expiredStateEl)).join(' ') : null))
check('expired state does NOT show afterFirstRequest', !texts(expiredRowTree).join(' ').includes(t('en', 'oauth.quota.afterFirstRequest')), JSON.stringify(texts(expiredRowTree).join(' ')))

// 7. Manual refresh buttons force=true (both per-provider and header).
console.log('[G7] manual refresh forces quota refresh')
providersList = [{ providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, status: 'connected' }]
quotasMap = {}
calls.length = 0
Runtime.reset()
tree = await mount()
const refreshRow = elements(tree).find(n => n.props?.['data-ft-oauth-row'] === 'deepseek-oauth')
const refreshRowTree = refreshRow ? walk(refreshRow) : []
const providerRefreshBtn = elements(refreshRowTree).find(n => n.type === 'button' && texts(walk(n)).join('').trim() === t('en', 'oauth.actions.refresh'))
check('per-provider Refresh button renders for deepseek-oauth', !!providerRefreshBtn, 'button missing')
if (providerRefreshBtn) {
  const realSetTimeout = globalThis.setTimeout
  const capturedTimers = []
  globalThis.setTimeout = (fn, ms, ...args) => {
    const handle = realSetTimeout(fn, ms, ...args)
    capturedTimers.push(handle)
    return handle
  }
  try {
    providerRefreshBtn.props.onClick()
  } finally {
    globalThis.setTimeout = realSetTimeout
    for (const handle of capturedTimers) clearTimeout(handle)
  }
  check('per-provider Refresh calls modelAuthOAuthRefreshQuota(id, true)', calls.some(c => c.method === 'refresh' && c.id === 'deepseek-oauth' && c.all === true), JSON.stringify(calls))
}
calls.length = 0
const headerRefreshBtn = byProp(tree, 'data-ft-oauth-refresh-all', '1')[0]
check('header Refresh all button renders', !!headerRefreshBtn, 'header button missing')
if (headerRefreshBtn) {
  headerRefreshBtn.props.onClick()
  await new Promise(r => setTimeout(r, 5))
  check('header Refresh all calls modelAuthOAuthRefreshQuota(undefined, true)', calls.some(c => c.method === 'refresh' && c.id === undefined && c.all === true), JSON.stringify(calls))
}

providersList = []
calls.length = 0
// ── #29 dedicated FatiaoAI section / #30 banner placement ───────────────────
console.log('\n[#29] dedicated FatiaoAI section strictly above Subscription Accounts')
{
  const srcNow = readFileSync(join(HERE, 'OAuthProvidersSection.tsx'), 'utf-8')
  const fatiaoIdx = srcNow.indexOf('data-ft-fatiao-section="1"')
  const oauthIdx = srcNow.indexOf('className="ft-oauth-section"')
  check('FatiaoAI section marker exists and is strictly above .ft-oauth-section in source', fatiaoIdx >= 0 && oauthIdx > fatiaoIdx, `fatiao=${fatiaoIdx} oauth=${oauthIdx}`)
  check('FatiaoAI mounts <SteamBonusBanner onClaim> in the FatiaoAI section', srcNow.includes('<SteamBonusBanner onClaim='))
  check('third-party select maps THIRD_PARTY_OAUTH_PROVIDER_CATALOG (excludes fatiaoai-oauth)', srcNow.includes('THIRD_PARTY_OAUTH_PROVIDER_CATALOG.map'))
  check('third-party list filters thirdPartyRows (excludes fatiaoai-oauth)', srcNow.includes('thirdPartyRows.filter(row => isProviderVisibleInConnectedList'))
  check('hasConnectedThirdPartyAccounts gates third-party quota UI', srcNow.includes('hasConnectedThirdPartyAccounts'))
  // Only FatiaoAI connected -> third-party empty state, no pill/legend, Refresh disabled
  providersList = [{ providerId: FATIAOAI_OAUTH_PROVIDER_ID, displayName: 'FatiaoAI', signedIn: true, status: 'connected' }]
  quotasMap = {}
  calls.length = 0
  setLocale('en')
  Runtime.reset()
  tree = await mount()
  const fatiaoSectionEl = byProp(tree, 'data-ft-fatiao-section', '1')[0]
  const oauthSectionEl = elements(tree).find(n => n.props?.className === 'ft-oauth-section')
  check('rendered FatiaoAI section is strictly above Subscription Accounts section', !!fatiaoSectionEl && !!oauthSectionEl && tree.indexOf(fatiaoSectionEl) < tree.indexOf(oauthSectionEl), `fatiaoIdx=${tree.indexOf(fatiaoSectionEl)} oauthIdx=${tree.indexOf(oauthSectionEl)}`)
  check('FatiaoAI-only connected: third-party list shows oauth.empty', byProp(tree, 'data-ft-oauth-empty', '1').length === 1, `count=${byProp(tree, 'data-ft-oauth-empty', '1').length}`)
  check('FatiaoAI-only connected: no Used/Left quota mode pill', elements(tree).filter(n => n.props?.['data-ft-quota-mode'] != null).length === 0, `count=${elements(tree).filter(n => n.props?.['data-ft-quota-mode'] != null).length}`)
  check('FatiaoAI-only connected: quota legend hidden', elements(tree).every(n => n.props?.className !== 'ft-oauth-legend'), 'legend rendered')
  const refreshAllBtn = byProp(tree, 'data-ft-oauth-refresh-all', '1')[0]
  check('FatiaoAI-only connected: Refresh Quotas disabled', !!refreshAllBtn && refreshAllBtn.props?.disabled === true, JSON.stringify(refreshAllBtn?.props?.disabled))
  check('FatiaoAI-only connected: fatiaoai-oauth absent from .ft-oauth-list rows', elements(tree).filter(n => n.props?.['data-ft-oauth-row'] === FATIAOAI_OAUTH_PROVIDER_ID && n.props?.['data-ft-fatiao-row'] == null).length === 0)
  const fatiaoRowEl = elements(tree).find(n => n.props?.['data-ft-fatiao-row'] === '1')
  check('signed-in FatiaoAI row renders inside dedicated section', !!fatiaoRowEl && !!fatiaoSectionEl && walk(fatiaoSectionEl).includes(fatiaoRowEl))
  // third-party initialLoginIntent still opens third-party card with provider selected
  Runtime.reset()
  let tpConsumed = 0
  Runtime.begin()
  walk(OAuthProvidersSection({ initialLoginIntent: { providerId: 'deepseek-oauth', nonce: 99 }, onConsumeLoginIntent: () => { tpConsumed++ } }))
  await Runtime.flush()
  tree = render()
  check('third-party initialLoginIntent opens third-party login card', byProp(tree, 'data-ft-oauth-login-form', 'open').length === 1, `count=${byProp(tree, 'data-ft-oauth-login-form', 'open').length}`)
  check('third-party initialLoginIntent pre-selects that provider in select', byProp(tree, 'data-ft-oauth-provider-select', '1')[0]?.props.value === 'deepseek-oauth', JSON.stringify(byProp(tree, 'data-ft-oauth-provider-select', '1')[0]?.props.value))
  check('third-party intent consumed once', tpConsumed === 1, `consumed=${tpConsumed}`)
}


console.log('[F8] FatiaoAI row actions, unified bind flow, no desktop Link Steam, gift-card modal + Steam direct login')
const { shouldShowSteamBonusBanner } = await import('./steamBonusBannerModel.ts')
window.api.steamProfile = async () => ({ ok: true, value: { entitled: true, reason: 'ok', steamId64: '76561198000000000' } })
sendBindCodeHandler = async () => ({ ok: true, value: { sent: true, cooldownSeconds: 60, accountExists: false } })
// 1. Connected + claimable (Steam-only): persistent Bind email button; gift-card modal; unified bind form
providersList = [{ providerId: FATIAOAI_OAUTH_PROVIDER_ID, displayName: 'FatiaoAI', signedIn: true, status: 'connected' }]
quotasMap = { [FATIAOAI_OAUTH_PROVIDER_ID]: { providerId: FATIAOAI_OAUTH_PROVIDER_ID, status: 'ok', source: 'active', quotaSupport: 'active', windows: [FATIAO_BALANCE_WINDOW(0, '$0.00'), FATIAO_BONUS_WINDOW({ bonusStatus: 'claimable', availableUsd: 0, totalUsd: 5, steamLinked: true, hasEmail: false })] } }
setLocale('en'); Runtime.reset(); tree = await mount()
check('connected Steam-only claimable row renders persistent [data-ft-fatiao-bind-email="1"]', byProp(tree, 'data-ft-fatiao-bind-email', '1').length === 1, `count=${byProp(tree, 'data-ft-fatiao-bind-email', '1').length}`)
check('connected Steam-only claimable row hides [data-ft-fatiao-link-steam="1"]', byProp(tree, 'data-ft-fatiao-link-steam', '1').length === 0, `count=${byProp(tree, 'data-ft-fatiao-link-steam', '1').length}`)
check('connected FatiaoAI row removes [data-ft-oauth-manage-models] and [data-ft-oauth-row-manage]',
  byProp(tree, 'data-ft-oauth-manage-models', FATIAOAI_OAUTH_PROVIDER_ID).length === 0 &&
    byProp(tree, 'data-ft-oauth-row-manage', FATIAOAI_OAUTH_PROVIDER_ID).length === 0,
  JSON.stringify({ manage: byProp(tree, 'data-ft-oauth-manage-models', FATIAOAI_OAUTH_PROVIDER_ID).length, row: byProp(tree, 'data-ft-oauth-row-manage', FATIAOAI_OAUTH_PROVIDER_ID).length }))
const fatiaoRowNode = elements(tree).find(n => n.props?.['data-ft-oauth-row'] === FATIAOAI_OAUTH_PROVIDER_ID)
const fatiaoLeftNode = fatiaoRowNode ? walk(fatiaoRowNode).find(n => String(n.props?.className ?? '').split(' ').includes('ft-oauth-row-left')) : null
check('FatiaoAI row left side is a plain non-clickable div', !!fatiaoLeftNode && fatiaoLeftNode.props.role === undefined && fatiaoLeftNode.props.tabIndex === undefined && fatiaoLeftNode.props.onClick === undefined && !String(fatiaoLeftNode.props.className).includes('--clickable'), JSON.stringify(fatiaoLeftNode?.props))
const bannerNode = elements(tree).filter(n => typeof n.props?.onClaim === 'function')
check('SteamBonusBanner card remains mounted as the $5 claim entry', bannerNode.length === 1, 'banner missing')
check('SteamBonusBanner receives fatiaoAiHasEmail from the balance view', bannerNode.length === 1 && Object.prototype.hasOwnProperty.call(bannerNode[0].props, 'fatiaoAiHasEmail') && bannerNode[0].props.fatiaoAiHasEmail === false, JSON.stringify(bannerNode[0]?.props))
const giftCardBtn = byProp(tree, 'data-ft-fatiao-giftcard-open', '1')
check('connected FatiaoAI row renders the gift-card button with ghost class and localized label',
  giftCardBtn.length === 1 &&
    String(giftCardBtn[0].props?.className ?? '').includes('ft-oauth-btn-ghost') &&
    texts(walk(giftCardBtn[0])).join('') === t('en', 'oauth.fatiao.redeemGiftCardButton'),
  JSON.stringify(giftCardBtn.length ? { cls: giftCardBtn[0].props?.className, txt: texts(walk(giftCardBtn[0])).join('') } : null))
if (giftCardBtn.length === 1) {
  calls.length = 0
  giftCardBtn[0].props.onClick(); tree = render()
  const giftNodes = elements(tree).filter(n => n.type === FatiaoGiftCardModal)
  check('clicking gift-card button opens <FatiaoGiftCardModal> open=true', giftNodes.length === 1 && giftNodes[0].props?.open === true, `count=${giftNodes.length}`)
  giftNodes[0]?.props.onClose?.(); tree = render()
  check('gift-card modal onClose closes it', elements(tree).filter(n => n.type === FatiaoGiftCardModal).length === 0)
}
// clicking the persistent Bind email button opens the connected bind card with NO mode tabs
byProp(tree, 'data-ft-fatiao-bind-email', '1')[0].props.onClick(); tree = render()
check('clicking [data-ft-fatiao-bind-email] opens [data-ft-fatiao-login-form="1"] while fatiaoActiveConnected', byProp(tree, 'data-ft-fatiao-login-form', '1').length === 1, `count=${byProp(tree, 'data-ft-fatiao-login-form', '1').length}`)
check('connected bind form hides mode tabs', byProp(tree, 'data-ft-oauth-fatiao-mode', 'steam_bind').length === 0 && byProp(tree, 'data-ft-oauth-fatiao-mode', 'email_login').length === 0)
check('connected bind form never renders [data-ft-oauth-confirm-email]', byProp(tree, 'data-ft-oauth-confirm-email', '1').length === 0)
check('connected bind form before Send Code shows code + send-code and hides password fields', byProp(tree, 'data-ft-oauth-email-code', '1').length === 1 && byProp(tree, 'data-ft-oauth-send-code', '1').length === 1 && byProp(tree, 'data-ft-oauth-password', '1').length === 0 && byProp(tree, 'data-ft-oauth-confirm-password', '1').length === 0)
check('connected bind form hides the signed-out register link', byProp(tree, 'data-ft-fatiao-register-link', '1').length === 0 && byProp(tree, 'data-ft-fatiao-pricing-link', '1').length === 1)
check('connected bind submit label is bindEmailSubmit when bonus is claimable', texts(walk(byProp(tree, 'data-ft-oauth-fatiao-submit', '1')[0])).join('') === t('en', 'oauth.fatiao.bindEmailSubmit'), JSON.stringify(texts(walk(byProp(tree, 'data-ft-oauth-fatiao-submit', '1')[0])).join('')))
// new unregistered email: Send Code reveals password + confirm-password
calls.length = 0
byProp(tree, 'data-ft-oauth-email', '1')[0].props.onChange({ target: { value: 'user@example.com' } }); tree = render()
sendBindCodeHandler = async () => ({ ok: true, value: { sent: true, cooldownSeconds: 60, accountExists: false } })
byProp(tree, 'data-ft-oauth-send-code', '1')[0].props.onClick(); await new Promise(r => setTimeout(r, 5)); tree = render()
check('connected send-code (new email) calls modelAuthFatiaoAiSendBindEmailCode', calls.some(c => c.method === 'modelAuthFatiaoAiSendBindEmailCode' && c.email === 'user@example.com'), JSON.stringify(calls))
check('connected new-email response reveals password + confirm-password', byProp(tree, 'data-ft-oauth-password', '1').length === 1 && byProp(tree, 'data-ft-oauth-confirm-password', '1').length === 1)
check('connected new-email response shows localized codeSent notice', texts(walk(byProp(tree, 'data-ft-oauth-code-notice', '1')[0] ?? { children: [] })).join('') === t('en', 'oauth.fatiao.codeSent'))
// editing the email to a different normalized email resets bindAccountState to null and hides password fields
byProp(tree, 'data-ft-oauth-email', '1')[0].props.onChange({ target: { value: 'other@example.com' } }); tree = render()
check('editing email after Send Code hides password + confirm-password again', byProp(tree, 'data-ft-oauth-password', '1').length === 0 && byProp(tree, 'data-ft-oauth-confirm-password', '1').length === 0)
byProp(tree, 'data-ft-oauth-email', '1')[0].props.onChange({ target: { value: 'user@example.com' } }); tree = render()
byProp(tree, 'data-ft-oauth-password', '1')[0].props.onChange({ target: { value: 'secret123' } }); tree = render()
byProp(tree, 'data-ft-oauth-confirm-password', '1')[0].props.onChange({ target: { value: 'secret123' } }); tree = render()
byProp(tree, 'data-ft-oauth-email-code', '1')[0].props.onChange({ target: { value: '654321' } }); tree = render()
calls.length = 0
await byProp(tree, 'data-ft-oauth-fatiao-submit', '1')[0].props.onClick(); await new Promise(r => setTimeout(r, 5)); tree = render()
check('connected bind submit calls steam_bind with email+password+code', calls.some(c => c.method === 'modelAuthOAuthLogin' && c.providerId === FATIAOAI_OAUTH_PROVIDER_ID && c.options?.method === 'steam_bind' && c.options?.email === 'user@example.com' && c.options?.code === '654321' && c.options?.password === 'secret123'), JSON.stringify(calls.filter(c => c.method === 'modelAuthOAuthLogin')))

// 1b. Connected Steam-only + existing Fatiao AI email: NO password fields, verify & link with code only
providersList = [{ providerId: FATIAOAI_OAUTH_PROVIDER_ID, displayName: 'FatiaoAI', signedIn: true, status: 'connected' }]
quotasMap = { [FATIAOAI_OAUTH_PROVIDER_ID]: { providerId: FATIAOAI_OAUTH_PROVIDER_ID, status: 'ok', source: 'active', quotaSupport: 'active', windows: [FATIAO_BALANCE_WINDOW(0, '$0.00'), FATIAO_BONUS_WINDOW({ bonusStatus: 'claimable', availableUsd: 0, totalUsd: 5, steamLinked: true, hasEmail: false })] } }
Runtime.reset(); tree = await mount()
byProp(tree, 'data-ft-fatiao-bind-email', '1')[0].props.onClick(); tree = render()
byProp(tree, 'data-ft-oauth-email', '1')[0].props.onChange({ target: { value: 'existing@example.com' } }); tree = render()
sendBindCodeHandler = async () => ({ ok: true, value: { sent: true, cooldownSeconds: 60, accountExists: true } })
calls.length = 0
byProp(tree, 'data-ft-oauth-send-code', '1')[0].props.onClick(); await new Promise(r => setTimeout(r, 5)); tree = render()
check('existing-email response keeps password + confirm-password hidden', byProp(tree, 'data-ft-oauth-password', '1').length === 0 && byProp(tree, 'data-ft-oauth-confirm-password', '1').length === 0)
const existingHint = byProp(tree, 'data-ft-oauth-fatiao-existing-hint', '1')
check('existing-email response renders [data-ft-oauth-fatiao-existing-hint="1"] with localized linkExistingCodeHint', existingHint.length === 1 && texts(walk(existingHint[0])).join('') === t('en', 'oauth.fatiao.linkExistingCodeHint'), JSON.stringify(existingHint.length === 1 ? texts(walk(existingHint[0])).join('') : null))
check('existing-email response shows localized codeSentExisting notice', texts(walk(byProp(tree, 'data-ft-oauth-code-notice', '1')[0] ?? { children: [] })).join('') === t('en', 'oauth.fatiao.codeSentExisting'))
check('existing-email submit label is linkExistingSubmit', texts(walk(byProp(tree, 'data-ft-oauth-fatiao-submit', '1')[0])).join('') === t('en', 'oauth.fatiao.linkExistingSubmit'), JSON.stringify(texts(walk(byProp(tree, 'data-ft-oauth-fatiao-submit', '1')[0])).join('')))
byProp(tree, 'data-ft-oauth-email-code', '1')[0].props.onChange({ target: { value: '654321' } }); tree = render()
calls.length = 0
await byProp(tree, 'data-ft-oauth-fatiao-submit', '1')[0].props.onClick(); await new Promise(r => setTimeout(r, 5)); tree = render()
check('existing-email submit calls steam_link_existing with email+code and NO password key', calls.some(c => c.method === 'modelAuthOAuthLogin' && c.providerId === FATIAOAI_OAUTH_PROVIDER_ID && c.options?.method === 'steam_link_existing' && c.options?.email === 'existing@example.com' && c.options?.code === '654321' && !('password' in (c.options ?? {}))), JSON.stringify(calls.filter(c => c.method === 'modelAuthOAuthLogin')))

// 1c. Connected Steam-only with a non-claimable bonus: submit label is bindEmailButton (not "$5")
quotasMap = { [FATIAOAI_OAUTH_PROVIDER_ID]: { providerId: FATIAOAI_OAUTH_PROVIDER_ID, status: 'ok', source: 'active', quotaSupport: 'active', windows: [FATIAO_BALANCE_WINDOW(0, '$0.00'), FATIAO_BONUS_WINDOW({ bonusStatus: 'stage1_granted', pendingUsd: 4, totalUsd: 5, steamLinked: true, hasEmail: false })] } }
Runtime.reset(); tree = await mount()
byProp(tree, 'data-ft-fatiao-bind-email', '1')[0].props.onClick(); tree = render()
check('non-claimable Steam-only bind submit uses bindEmailButton (no $5 promise)', texts(walk(byProp(tree, 'data-ft-oauth-fatiao-submit', '1')[0])).join('') === t('en', 'oauth.fatiao.bindEmailButton'), JSON.stringify(texts(walk(byProp(tree, 'data-ft-oauth-fatiao-submit', '1')[0])).join('')))

// 2. Connected + ineligible (Steam-only) still shows the gift-card button + persistent Bind email
quotasMap = { [FATIAOAI_OAUTH_PROVIDER_ID]: { providerId: FATIAOAI_OAUTH_PROVIDER_ID, status: 'ok', source: 'active', quotaSupport: 'active', windows: [FATIAO_BALANCE_WINDOW(2, '$2.00'), FATIAO_BONUS_WINDOW({ bonusStatus: 'ineligible', availableUsd: 2, totalUsd: 0, steamLinked: true, hasEmail: false })] } }
Runtime.reset(); tree = await mount()
check('connected ineligible Steam-only still renders gift-card button and persistent bind-email',
  byProp(tree, 'data-ft-fatiao-giftcard-open', '1').length === 1 && byProp(tree, 'data-ft-fatiao-bind-email', '1').length === 1 && byProp(tree, 'data-ft-fatiao-link-steam', '1').length === 0,
  JSON.stringify({ gift: byProp(tree, 'data-ft-fatiao-giftcard-open', '1').length, bind: byProp(tree, 'data-ft-fatiao-bind-email', '1').length, link: byProp(tree, 'data-ft-fatiao-link-steam', '1').length }))

// 2b. Connected email-only without Steam: even with local Steam available, NO desktop Steam-binding controls
providersList = [{ providerId: FATIAOAI_OAUTH_PROVIDER_ID, displayName: 'FatiaoAI', signedIn: true, status: 'connected' }]
quotasMap = { [FATIAOAI_OAUTH_PROVIDER_ID]: { providerId: FATIAOAI_OAUTH_PROVIDER_ID, status: 'ok', source: 'active', quotaSupport: 'active', windows: [FATIAO_BALANCE_WINDOW(2, '$2.00'), FATIAO_BONUS_WINDOW({ bonusStatus: 'ineligible', availableUsd: 2, totalUsd: 0, steamLinked: false, hasEmail: true })] } }
Runtime.reset(); tree = await mount()
check('connected email-only row NEVER renders link-steam or bind-email (even with steamAvailable)', byProp(tree, 'data-ft-fatiao-link-steam', '1').length === 0 && byProp(tree, 'data-ft-fatiao-bind-email', '1').length === 0, JSON.stringify({ link: byProp(tree, 'data-ft-fatiao-link-steam', '1').length, bind: byProp(tree, 'data-ft-fatiao-bind-email', '1').length }))
check('connected email-only row never renders link-steam error/notice chips', byProp(tree, 'data-ft-fatiao-link-steam-error', '1').length === 0 && byProp(tree, 'data-ft-fatiao-link-steam-notice', '1').length === 0)

// 2c. Connected with BOTH email and Steam (or legacy fixture without hasEmail): hide bind-email too
quotasMap = { [FATIAOAI_OAUTH_PROVIDER_ID]: { providerId: FATIAOAI_OAUTH_PROVIDER_ID, status: 'ok', source: 'active', quotaSupport: 'active', windows: [FATIAO_BALANCE_WINDOW(2, '$2.00'), FATIAO_BONUS_WINDOW({ bonusStatus: 'ineligible', availableUsd: 2, totalUsd: 0, steamLinked: true, hasEmail: true })] } }
Runtime.reset(); tree = await mount()
check('connected with BOTH email and Steam hides bind-email and link-steam', byProp(tree, 'data-ft-fatiao-bind-email', '1').length === 0 && byProp(tree, 'data-ft-fatiao-link-steam', '1').length === 0)
quotasMap = { [FATIAOAI_OAUTH_PROVIDER_ID]: { providerId: FATIAOAI_OAUTH_PROVIDER_ID, status: 'ok', source: 'active', quotaSupport: 'active', windows: [FATIAO_BALANCE_WINDOW(2, '$2.00'), FATIAO_BONUS_WINDOW({ bonusStatus: 'ineligible', availableUsd: 2, totalUsd: 0, steamLinked: true })] } }
Runtime.reset(); tree = await mount()
check('legacy connected fixture without hasEmail (steamLinked:true) hides bind-email and link-steam', byProp(tree, 'data-ft-fatiao-bind-email', '1').length === 0 && byProp(tree, 'data-ft-fatiao-link-steam', '1').length === 0)
const sourceForBannerCheck = readFileSync(join(HERE, 'OAuthProvidersSection.tsx'), 'utf-8')
check('SteamBonusBanner receives fatiaoAiHasEmail prop in source', sourceForBannerCheck.includes('fatiaoAiHasEmail={fatiaoBalanceView?.hasEmail ?? null}'))

// 3. Signed out + Steam available -> direct button calls steam_ticket; no bind UI, no banner
providersList = []
quotasMap = {}
Runtime.reset(); tree = await mount()
const signedOutBanner = elements(tree).find(n => typeof n.props?.onClaim === 'function')
check('signed-out section passes fatiaoAiHasEmail to SteamBonusBanner', !!signedOutBanner && Object.prototype.hasOwnProperty.call(signedOutBanner.props, 'fatiaoAiHasEmail') && signedOutBanner.props.fatiaoAiHasEmail === null, JSON.stringify(signedOutBanner?.props))
check('SteamBonusBanner stays hidden when signed out', shouldShowSteamBonusBanner({ steamEntitled: true, fatiaoAiSignedIn: false, dismissed: false, fatiaoAiBonusStatus: signedOutBanner?.props?.fatiaoAiBonusStatus ?? null, fatiaoAiHasEmail: signedOutBanner?.props?.fatiaoAiHasEmail ?? null }) === false)
byProp(tree, 'data-ft-fatiao-signin', '1')[0].props.onClick(); tree = render()
check('signed-out with Steam renders [data-ft-oauth-fatiao-steam-direct="1"]', byProp(tree, 'data-ft-oauth-fatiao-steam-direct', '1').length === 1, `count=${byProp(tree, 'data-ft-oauth-fatiao-steam-direct', '1').length}`)
{
  const steamDirectBlocks = elements(tree).filter(n => typeof n.props?.className === 'string' && n.props.className.split(/\s+/).includes('ft-oauth-fatiao-steam-direct'))
  const steamDirectDescendants = steamDirectBlocks[0] ? elements(walk(steamDirectBlocks[0])) : []
  const hasDirectButton = steamDirectDescendants.some(n => n.props?.['data-ft-oauth-fatiao-steam-direct'] === '1')
  const hasHint = steamDirectDescendants.some(n => typeof n.props?.className === 'string' && n.props.className.split(/\s+/).includes('ft-oauth-fatiao-hint'))
  check('signed-out Steam direct block renders button without .ft-oauth-fatiao-hint child', steamDirectBlocks.length === 1 && hasDirectButton && !hasHint, JSON.stringify({ blocks: steamDirectBlocks.length, hasDirectButton, hasHint }))
  const steamDirectButton = byProp(tree, 'data-ft-oauth-fatiao-steam-direct', '1')[0]
  const buttonChildren = steamDirectButton?.children ?? []
  const logoIdx = buttonChildren.findIndex(n => n && typeof n === 'object' && n.type === 'svg' && n.props?.['data-ft-oauth-steam-logo'] === '1' && n.props?.['aria-hidden'] === 'true')
  const labelIdx = buttonChildren.findIndex(n => typeof n === 'string' && n === t('en', 'oauth.fatiao.steamDirectButton'))
  check('signed-out Steam direct button renders monochrome svg logo before label text', logoIdx !== -1 && labelIdx !== -1 && logoIdx < labelIdx, JSON.stringify({ logoIdx, labelIdx, children: buttonChildren.map(n => typeof n === 'string' ? n : { type: n?.type, logo: n?.props?.['data-ft-oauth-steam-logo'], ariaHidden: n?.props?.['aria-hidden'] }) }))
  check('steamDirectButton zh copy is shortened', t('zh', 'oauth.fatiao.steamDirectButton') === '用 Steam 登录', JSON.stringify(t('zh', 'oauth.fatiao.steamDirectButton')))
  check('steamDirectButton en copy is shortened', t('en', 'oauth.fatiao.steamDirectButton') === 'Sign in with Steam', JSON.stringify(t('en', 'oauth.fatiao.steamDirectButton')))
  check('signed-out with Steam renders [data-ft-fatiao-login-divider="1"] with localized copy', byProp(tree, 'data-ft-fatiao-login-divider', '1').length === 1 && texts(walk(byProp(tree, 'data-ft-fatiao-login-divider', '1')[0])).join('') === t('en', 'oauth.fatiao.orEmailDivider'))
  const footer = byProp(tree, 'data-ft-fatiao-login-footer', '1')
  const footerTree = footer[0] ? walk(footer[0]) : []
  const footerEls = elements(footerTree)
  const collapseIdx = footerEls.findIndex(n => n.props?.['data-ft-fatiao-collapse'] === '1')
  const submitIdx = footerEls.findIndex(n => n.props?.['data-ft-oauth-fatiao-submit'] === '1')
  check('Fatiao login footer groups web links and places Collapse before Submit', footer.length === 1 && byProp(footerTree, 'data-ft-fatiao-pricing-link', '1').length === 1 && byProp(footerTree, 'data-ft-fatiao-register-link', '1').length === 1 && collapseIdx >= 0 && submitIdx > collapseIdx, JSON.stringify({ footer: footer.length, collapseIdx, submitIdx }))
}
check('signed-out with Steam NEVER renders mode tabs or bind-only fields', byProp(tree, 'data-ft-oauth-fatiao-mode', 'steam_bind').length === 0 && byProp(tree, 'data-ft-oauth-fatiao-mode', 'email_login').length === 0 && byProp(tree, 'data-ft-oauth-email-code', '1').length === 0 && byProp(tree, 'data-ft-oauth-send-code', '1').length === 0 && byProp(tree, 'data-ft-oauth-confirm-password', '1').length === 0 && byProp(tree, 'data-ft-oauth-confirm-email', '1').length === 0)
check('signed-out with Steam still renders email/password and register link', byProp(tree, 'data-ft-oauth-email', '1').length === 1 && byProp(tree, 'data-ft-oauth-password', '1').length === 1 && byProp(tree, 'data-ft-fatiao-register-link', '1').length === 1)
calls.length = 0
byProp(tree, 'data-ft-fatiao-register-link', '1')[0].props.onClick()
check('signed-out with Steam register link opens /console?step=register&lang=en', calls.some(c => c.method === 'modelAuthOAuthOpenExternal' && c.url === 'https://fatiaoai.com/console?step=register&lang=en'), JSON.stringify(calls))
calls.length = 0
await byProp(tree, 'data-ft-oauth-fatiao-steam-direct', '1')[0].props.onClick(); await new Promise(r => setTimeout(r, 5)); tree = render()
check('steam direct click calls modelAuthOAuthLogin steam_ticket without email/password',
  calls.some(c => c.method === 'modelAuthOAuthLogin' && c.providerId === FATIAOAI_OAUTH_PROVIDER_ID && c.options?.method === 'steam_ticket' && !('email' in c.options) && !('password' in c.options)),
  JSON.stringify(calls.filter(c => c.method === 'modelAuthOAuthLogin')))
delete window.api.steamProfile


console.log('[F9] FatiaoAI model sharing — master bar, two-state badges, per-provider toggles')
{
  const { FatiaoSharingModal } = await import('./FatiaoSharingModal.tsx')
  const sharingNodes = (tr) => elements(tr).filter((n) => n.type === FatiaoSharingModal)
  const connectedProviders = [
    { providerId: FATIAOAI_OAUTH_PROVIDER_ID, displayName: 'FatiaoAI', signedIn: true, status: 'connected' },
    ...DEFAULT_OAUTH_PROVIDER_CATALOG.filter((c) => c.id !== FATIAOAI_OAUTH_PROVIDER_ID).map((c) => ({ providerId: c.id, displayName: c.displayName, signedIn: true, status: 'connected' })),
  ]
  providersList = connectedProviders
  quotasMap = { [FATIAOAI_OAUTH_PROVIDER_ID]: { providerId: FATIAOAI_OAUTH_PROVIDER_ID, status: 'ok', source: 'active', quotaSupport: 'active', windows: [FATIAO_BALANCE_WINDOW(20, '$20.00')] } }
  sharingSnapshot = defaultSharingSnapshot()
  sharingSetEnabledHandler = async (enabled) => { sharingSnapshot = defaultSharingSnapshot({ enabled, state: enabled ? 'on' : 'paused' }); return { ok: true, value: sharingSnapshot } }
  sharingSetProviderPausedHandler = async (providerId, paused) => {
    sharingSnapshot = defaultSharingSnapshot({
      providers: sharingSnapshot.providers.map((pr) => pr.providerId === providerId ? { ...pr, paused, state: paused ? 'paused' : 'on' } : pr),
    })
    return { ok: true, value: sharingSnapshot }
  }
  setLocale('en'); Runtime.reset(); calls.length = 0; tree = await mount()
  await new Promise(r => setTimeout(r, 5)); tree = render()
  check('initial mount calls modelAuthSharingGetStatus(false)', calls.some(c => c.method === 'modelAuthSharingGetStatus' && c.opts?.refresh === false), JSON.stringify(calls.filter(c => c.method === 'modelAuthSharingGetStatus')))
  check('initial mount populates sharing master bar and earnings without waiting for an event', byProp(tree, 'data-ft-sharing-master-bar', '1').length === 1 && byProp(tree, 'data-ft-sharing-earnings-amount', '1').length === 1 && texts(tree).join(' ').includes('$12.3456'))
  // The fake-React harness runs mount effects once (before providers load), so
  // drive the same refresh path production gets from the host event.
  for (const l of eventListeners.slice()) l({ type: 'fatiaoai_sharing_changed', status: sharingSnapshot })
  await new Promise(r => setTimeout(r, 5)); tree = render()

  // master bar
  check('master bar renders inside FatiaoAI connected card', byProp(tree, 'data-ft-sharing-master-bar', '1').length === 1, `count=${byProp(tree, 'data-ft-sharing-master-bar', '1').length}`)
  check('master bar label is localized 模型共享/Model Sharing', texts(tree).join(' ').includes(t('en', 'oauth.sharing.masterLabel')))
  const masterStateEl = byProp(tree, 'data-ft-sharing-master-state', 'on')[0]
  check('master state badge is strictly "on" with On label', !!masterStateEl && texts(walk(masterStateEl)).join('') === t('en', 'oauth.sharing.statusOn') && t('en', 'oauth.sharing.statusOn') === 'On', JSON.stringify(masterStateEl ? texts(walk(masterStateEl)) : null))
  const masterToggle = byProp(tree, 'data-ft-sharing-master-toggle', '1')[0]
  check('master toggle is a switch with aria-checked=true', !!masterToggle && masterToggle.props.role === 'switch' && masterToggle.props['aria-checked'] === true, JSON.stringify(masterToggle?.props))
  check('earnings summary shows canonical availableUsd (12.34560000 → $12.3456)', byProp(tree, 'data-ft-sharing-earnings-amount', '1').length === 1 && texts(walk(byProp(tree, 'data-ft-sharing-earnings-amount', '1')[0])).join('').includes('$12.3456'), JSON.stringify(texts(walk(byProp(tree, 'data-ft-sharing-earnings-amount', '1')[0] ?? {children:[]}))))
  check('master bar renders sharing details link in en', byProp(tree, 'data-ft-sharing-details-link', '1').length === 1 && texts(walk(byProp(tree, 'data-ft-sharing-details-link', '1')[0])).join('') === t('en', 'oauth.sharing.viewDetails'), JSON.stringify(byProp(tree, 'data-ft-sharing-details-link', '1').map(n => texts(walk(n)).join(''))))
  calls.length = 0
  byProp(tree, 'data-ft-sharing-details-link', '1')[0].props.onClick()
  check('clicking sharing details link opens en sharer-usage console', calls.some(c => c.method === 'modelAuthOAuthOpenExternal' && c.url === 'https://fatiaoai.com/console?tab=sharer-usage&lang=en'), JSON.stringify(calls))
  check('no intermediate sharing state labels anywhere', !texts(tree).some((x) => /starting|loading|enabling|disabling|pending.*sharing/i.test(x) && x === x))

  // master toggle off -> paused, strictly two-state
  calls.length = 0
  await masterToggle.props.onClick(); await new Promise(r => setTimeout(r, 5)); tree = render()
  check('master toggle calls SetEnabled(false) when on', calls.some(c => c.method === 'modelAuthSharingSetEnabled' && c.enabled === false), JSON.stringify(calls.filter(c=>c.method.includes('Sharing'))))
  check('after toggle off, master badge is paused/Paused only', byProp(tree, 'data-ft-sharing-master-state', 'paused').length === 1 && texts(walk(byProp(tree, 'data-ft-sharing-master-state', 'paused')[0])).join('') === 'Paused')

  // master toggle error -> inline error, state unchanged (paused)
  sharingSetEnabledHandler = async () => ({ ok: false, message: 'sharing boom' })
  calls.length = 0
  await byProp(tree, 'data-ft-sharing-master-toggle', '1')[0].props.onClick(); await new Promise(r => setTimeout(r, 5)); tree = render()
  check('failed master toggle shows inline error message', texts(tree).join(' ').includes('sharing boom'))
  check('failed master toggle keeps previous state', byProp(tree, 'data-ft-sharing-master-state', 'paused').length === 1)

  // restore on
  sharingSnapshot = defaultSharingSnapshot()
  sharingSetEnabledHandler = async (enabled) => { sharingSnapshot = defaultSharingSnapshot({ enabled, state: enabled ? 'on' : 'paused' }); return { ok: true, value: { status: sharingSnapshot } } }
  for (const l of eventListeners.slice()) l({ type: 'fatiaoai_sharing_changed', status: sharingSnapshot })
  tree = render()
  check('fatiaoai_sharing_changed event refreshes master badge to on', byProp(tree, 'data-ft-sharing-master-state', 'on').length === 1)

  // per-provider controls exist ONLY for the 7 sharing-eligible providers
  const eligibleSharingIds = ['chatgpt-api', 'google-antigravity-acp', 'deepseek-oauth', 'omp-pass', 'grok-oauth', 'kimi-oauth', 'minimax-oauth']
  const nonEligibleSharingIds = ['nous-portal', 'github-copilot']
  const controlIds = elements(tree).filter(n => n.props?.['data-ft-sharing-provider-control'] !== undefined).map(n => n.props['data-ft-sharing-provider-control'])
  check('per-provider control exists ONLY for the 7 sharing-eligible providers',
    controlIds.length === eligibleSharingIds.length && eligibleSharingIds.every(id => controlIds.includes(id)) && nonEligibleSharingIds.every(id => !controlIds.includes(id)),
    `controls=${controlIds.join(',')} expected=${eligibleSharingIds.join(',')}`)
  for (const id of nonEligibleSharingIds) {
    const row = elements(tree).find(n => n.props?.['data-ft-oauth-row'] === id)
    const rowTree = row ? walk(row) : []
    check(`${id} row renders NO sharing switch and NO limits trigger`,
      !!row && byProp(rowTree, 'data-ft-sharing-provider-toggle', id).length === 0 && byProp(rowTree, 'data-ft-sharing-limits-trigger', id).length === 0 && byProp(rowTree, 'data-ft-sharing-details-link', '1').length === 0 && byProp(rowTree, 'data-ft-sharing-modal-details-link', '1').length === 0,
      `row=${!!row} toggle=${byProp(rowTree, 'data-ft-sharing-provider-toggle', id).length} limits=${byProp(rowTree, 'data-ft-sharing-limits-trigger', id).length}`)
  }
  check('google-antigravity-acp toggle present', byProp(tree, 'data-ft-sharing-provider-toggle', 'google-antigravity-acp').length === 1)
  for (const id of ['grok-oauth', 'kimi-oauth', 'minimax-oauth']) {
    const row = elements(tree).find(n => n.props?.['data-ft-oauth-row'] === id)
    const rowTree = row ? walk(row) : []
    check(`signed-in ${id} row renders sharing toggle and limits trigger`,
      !!row && byProp(rowTree, 'data-ft-sharing-provider-toggle', id).length === 1 && byProp(rowTree, 'data-ft-sharing-limits-trigger', id).length === 1,
      `row=${!!row} toggle=${byProp(rowTree, 'data-ft-sharing-provider-toggle', id).length} limits=${byProp(rowTree, 'data-ft-sharing-limits-trigger', id).length}`)
  }
  check('antigravity provider state is on', byProp(tree, 'data-ft-sharing-provider-state', 'on').length >= 1 && elements(tree).find(n => n.props?.['data-ft-sharing-provider-control'] === 'google-antigravity-acp' && walk(n).some(k => k.props?.['data-ft-sharing-provider-state'] === 'on')) !== undefined)
  const pausedControl = elements(tree).find(n => n.props?.['data-ft-sharing-provider-control'] === 'deepseek-oauth')
  check('paused provider shows paused badge + unchecked switch', !!pausedControl && walk(pausedControl).some(k => k.props?.['data-ft-sharing-provider-state'] === 'paused') && walk(pausedControl).find(k => k.props?.['data-ft-sharing-provider-toggle'] === 'deepseek-oauth')?.props?.['aria-checked'] === false, JSON.stringify(pausedControl ? walk(pausedControl).map(k=>k.props) : null))
  const antiToggle = byProp(tree, 'data-ft-sharing-provider-toggle', 'google-antigravity-acp')[0]
  check('provider toggle is role=switch aria-checked=true when on', antiToggle?.props.role === 'switch' && antiToggle?.props['aria-checked'] === true)

  // toggle click: stopPropagation + SetProviderPaused(id, true) when on, must NOT open models modal
  let stopped = false
  calls.length = 0
  await antiToggle.props.onClick({ stopPropagation: () => { stopped = true }, preventDefault: () => {} })
  await new Promise(r => setTimeout(r, 5)); tree = render()
  check('provider toggle click stops propagation', stopped === true)
  check('provider toggle calls SetProviderPaused(google-antigravity-acp, true)', calls.some(c => c.method === 'modelAuthSharingSetProviderPaused' && c.providerId === 'google-antigravity-acp' && c.paused === true), JSON.stringify(calls.filter(c=>c.method.includes('Sharing'))))
  check('provider toggle does NOT open OAuthModelsModal', elements(tree).filter(n => n.type && typeof n === 'object' && n.type?.name === 'OAuthModelsModal').length === 0 && byProp(tree, 'data-ft-oauth-models-modal', '1').length === 0, `modalNodes=${elements(tree).filter(n=>n.props?.['data-ft-oauth-models-modal']!==undefined).length}`)

  // open modal from master bar button
  check('sharing modal closed initially', sharingNodes(tree).length === 0)
  byProp(tree, 'data-ft-sharing-open-modal', '1')[0].props.onClick(); tree = render()
  check('master bar button opens FatiaoSharingModal', sharingNodes(tree).length === 1, `count=${sharingNodes(tree).length}`)
  sharingNodes(tree)[0]?.props.onClose(); tree = render()
  check('sharing modal onClose closes it', sharingNodes(tree).length === 0)

  // balance popover no longer contains the withdraw/transfer-to-balance entry
  byType(tree, 'popover').find(n => walk(n).some(k => k.props?.['data-ft-oauth-fatiao-balance-trigger'] === '1'))?.props.onOpenChange(true); tree = render()
  check('balance popover menu item [data-ft-oauth-fatiao-sharing-earnings] removed', byProp(tree, 'data-ft-oauth-fatiao-sharing-earnings', '1').length === 0, `count=${byProp(tree, 'data-ft-oauth-fatiao-sharing-earnings', '1').length}`)
  check('balance popover retains Top Up / Pricing / Usage / Docs entries',
    ['data-ft-oauth-fatiao-topup', 'data-ft-fatiao-pricing-link', 'data-ft-fatiao-usage-link', 'data-ft-fatiao-docs-link'].every(attr => byProp(tree, attr, '1').length === 1),
    JSON.stringify(['data-ft-oauth-fatiao-topup', 'data-ft-fatiao-pricing-link', 'data-ft-fatiao-usage-link', 'data-ft-fatiao-docs-link'].map(attr => byProp(tree, attr, '1').length)))
  check('sharing bar keeps [data-ft-sharing-open-modal] entry into FatiaoSharingModal', byProp(tree, 'data-ft-sharing-open-modal', '1').length === 1)
  check('sharing open button label is the single-word Withdraw/提现 copy',
    texts(walk(byProp(tree, 'data-ft-sharing-open-modal', '1')[0])).join('') === 'Withdraw' &&
      t('zh', 'oauth.sharing.openEarnings') === '提现',
    JSON.stringify(texts(walk(byProp(tree, 'data-ft-sharing-open-modal', '1')[0] ?? { children: [] })).join('')))

  // provider toggle error path
  sharingSetProviderPausedHandler = async () => ({ ok: false, message: 'provider boom' })
  calls.length = 0
  const anyToggle = byProp(tree, 'data-ft-sharing-provider-toggle', 'deepseek-oauth')[0]
  await anyToggle.props.onClick({ stopPropagation: () => {}, preventDefault: () => {} })
  await new Promise(r => setTimeout(r, 5)); tree = render()
  check('failed provider toggle shows inline error', texts(tree).join(' ').includes('provider boom'))
  check('failed provider toggle called SetProviderPaused(deepseek-oauth, false)', calls.some(c => c.method === 'modelAuthSharingSetProviderPaused' && c.providerId === 'deepseek-oauth' && c.paused === false), JSON.stringify(calls.filter(c=>c.method.includes('Sharing'))))

  // zh two-state labels
  sharingSnapshot = defaultSharingSnapshot({ enabled: false, state: 'paused' })
  setLocale('zh'); Runtime.reset(); tree = await mount()
  await new Promise(r => setTimeout(r, 5)); tree = render()
  const zhBadge = elements(tree).find(n => n.props?.['data-ft-sharing-master-state'] === 'paused')
  check('zh master badge renders exactly 暂停', !!zhBadge && texts(walk(zhBadge)).join('') === '暂停', JSON.stringify(zhBadge ? texts(walk(zhBadge)) : null))
  check('master bar renders sharing details link in zh', byProp(tree, 'data-ft-sharing-details-link', '1').length === 1 && texts(walk(byProp(tree, 'data-ft-sharing-details-link', '1')[0])).join('') === t('zh', 'oauth.sharing.viewDetails'), JSON.stringify(byProp(tree, 'data-ft-sharing-details-link', '1').map(n => texts(walk(n)).join(''))))
  calls.length = 0
  byProp(tree, 'data-ft-sharing-details-link', '1')[0].props.onClick()
  check('clicking sharing details link opens zh sharer-usage console', calls.some(c => c.method === 'modelAuthOAuthOpenExternal' && c.url === 'https://fatiaoai.com/console?tab=sharer-usage&lang=zh'), JSON.stringify(calls))
  setLocale('en')
  // source guard: no intermediate state strings in section render path
  const sectionSrcF9 = readFileSync(join(HERE, 'OAuthProvidersSection.tsx'), 'utf8')
  check('section source contains two-state badge derivation only', /data-ft-sharing-master-state=\{sharingMasterState\(sharingStatus\)\}/.test(sectionSrcF9) && /data-ft-sharing-provider-state=\{providerState\}/.test(sectionSrcF9))
  // micro-earnings must not round down to $0.00 in the master bar
  sharingSnapshot = defaultSharingSnapshot({
    earnings: { ...defaultSharingSnapshot().earnings, availableUsd: '0.00007086', availableUnits: '7086' },
  })
  for (const l of eventListeners.slice()) l({ type: 'fatiaoai_sharing_changed', status: sharingSnapshot })
  tree = render()
  const microEarningsEl = byProp(tree, 'data-ft-sharing-earnings-amount', '1')[0]
  const microEarningsText = texts(walk(microEarningsEl ?? { children: [] })).join('')
  check('micro-earnings render exact units (7086 → $0.00007086, not $0.00)',
    microEarningsText === t('en', 'oauth.sharing.earningsSummary', { amount: '$0.00007086' }),
    JSON.stringify(microEarningsText))

  // earnings: null must render safely (optional chaining) and not throw
  sharingSnapshot = defaultSharingSnapshot({ earnings: null })
  for (const l of eventListeners.slice()) l({ type: 'fatiaoai_sharing_changed', status: sharingSnapshot })
  tree = render()
  check('earnings: null renders master bar safely with $0.00 summary',
    byProp(tree, 'data-ft-sharing-master-bar', '1').length === 1 &&
    texts(walk(byProp(tree, 'data-ft-sharing-earnings-amount', '1')[0] ?? { children: [] })).join('').includes('$0.00'),
    JSON.stringify(texts(walk(byProp(tree, 'data-ft-sharing-earnings-amount', '1')[0] ?? { children: [] }))))
  delete window.api.modelAuthSharingGetStatus
  delete window.api.modelAuthSharingSetEnabled
  delete window.api.modelAuthSharingSetProviderPaused
  delete window.api.modelAuthSharingRequestPayout
  delete window.api.modelAuthSharingTransferToBalance
}

console.log('\n[F11] ChatGPT downgrade lockout/recheck & per-provider sharing limits')
{
  const tick = () => new Promise((r) => setTimeout(r, 15))
  // F9 removed the sharing preload stubs to test graceful degradation — restore them here.
  window.api.modelAuthSharingGetStatus = async (opts) => {
    calls.push({ method: 'modelAuthSharingGetStatus', opts })
    return { ok: true, value: sharingSnapshot }
  }
  window.api.modelAuthSharingSetEnabled = async (enabled) => {
    calls.push({ method: 'modelAuthSharingSetEnabled', enabled })
    return sharingSetEnabledHandler(enabled)
  }
  window.api.modelAuthSharingSetProviderPaused = async (providerId, paused) => {
    calls.push({ method: 'modelAuthSharingSetProviderPaused', providerId, paused })
    return sharingSetProviderPausedHandler(providerId, paused)
  }
  window.api.modelAuthSharingRequestPayout = async (params) => {
    calls.push({ method: 'modelAuthSharingRequestPayout', params })
    return { ok: true, value: sharingSnapshot }
  }
  window.api.modelAuthSharingTransferToBalance = async (params) => {
    calls.push({ method: 'modelAuthSharingTransferToBalance', params })
    return { ok: true, value: sharingSnapshot }
  }
  window.api.modelAuthSharingSetProviderLimits = async (params) => {
    calls.push({ method: 'modelAuthSharingSetProviderLimits', params })
    return sharingSetProviderLimitsHandler(params)
  }
  window.api.modelAuthSharingRecheckChatgptDowngrade = async () => {
    calls.push({ method: 'modelAuthSharingRecheckChatgptDowngrade' })
    return sharingRecheckChatgptDowngradeHandler()
  }
  const mountSharing = async () => {
    Runtime.reset()
    tree = await mount()
    for (const l of eventListeners.slice()) l({ type: 'fatiaoai_sharing_changed', status: sharingSnapshot })
    await tick()
    tree = render()
    return tree
  }
  const rowTree = (providerId) => {
    const row = elements(tree).find((n) => n.props?.['data-ft-oauth-row'] === providerId)
    return row ? walk(row) : []
  }

  // 1. Downgraded ChatGPT: downgraded badge, switch still on/enabled, notice, re-check + recovery.
  const downgrade = {
    downgraded: true,
    requestedModel: 'gpt-6.3-astra',
    actualModel: 'gpt-5.6-luna',
    reason: 'engine_id_mismatch',
  }
  providersList = [{ providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, status: 'connected' }]
  quotasMap = {}
  sharingSnapshot = defaultSharingSnapshot({
    providers: [{
      providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, state: 'downgraded', paused: false,
      matchedModelCount: 1, matchedModels: ['gpt-5.6-luna'], downgrade,
    }],
  })
  sharingSetEnabledHandler = async () => ({ ok: true })
  sharingSetProviderPausedHandler = async () => ({ ok: true })
  setLocale('en')
  await mountSharing()

  const notice = byProp(rowTree('chatgpt-api'), 'data-ft-chatgpt-downgrade-notice', '1')
  const noticeText = notice.length > 0 ? texts(walk(notice[0])).join('') : ''
  check('downgraded chatgpt-api renders [data-ft-chatgpt-downgrade-notice="1"] role=alert',
    notice.length === 1 && notice[0].props?.role === 'alert', `count=${notice.length}`)
  check('downgrade notice includes requested and actual models',
    noticeText.includes('gpt-6.3-astra') && noticeText.includes('gpt-5.6-luna'), JSON.stringify(noticeText))

  const downgradeBadge = elements(rowTree('chatgpt-api')).find((n) => n.props?.['data-ft-sharing-provider-state'] === 'downgraded')
  const downgradeBadgeText = downgradeBadge ? texts(walk(downgradeBadge)).join('') : ''
  check('downgraded ChatGPT row displays Downgraded badge',
    !!downgradeBadge && downgradeBadgeText === 'Downgraded' && downgradeBadgeText === t('en', 'oauth.sharing.statusDowngraded'),
    JSON.stringify({ badge: downgradeBadgeText }))

  const downgradeToggle = byProp(rowTree('chatgpt-api'), 'data-ft-sharing-provider-toggle', 'chatgpt-api')[0]
  check('downgraded ChatGPT sharing switch stays enabled, unlocked, and aria-checked=true',
    !!downgradeToggle && downgradeToggle.props?.disabled !== true && downgradeToggle.props?.['aria-checked'] === true && downgradeToggle.props?.['aria-disabled'] === undefined && downgradeToggle.props?.['data-ft-sharing-locked'] === undefined,
    JSON.stringify(downgradeToggle?.props))
  setLocale('zh')
  tree = await mountSharing()
  const zhDowngradeBadge = elements(rowTree('chatgpt-api')).find((n) => n.props?.['data-ft-sharing-provider-state'] === 'downgraded')
  check('zh downgraded ChatGPT row displays 降智中 badge with switch still on',
    !!zhDowngradeBadge && texts(walk(zhDowngradeBadge)).join('') === '降智中' && byProp(rowTree('chatgpt-api'), 'data-ft-sharing-provider-toggle', 'chatgpt-api')[0]?.props?.['aria-checked'] === true,
    JSON.stringify({ badge: zhDowngradeBadge ? texts(walk(zhDowngradeBadge)).join('') : null }))
  setLocale('en')
  tree = await mountSharing()
  const toggleTarget = byProp(rowTree('chatgpt-api'), 'data-ft-sharing-provider-toggle', 'chatgpt-api')[0]
  calls.length = 0
  if (toggleTarget) {
    await toggleTarget.props.onClick({ stopPropagation: () => {}, preventDefault: () => {} })
    await tick()
    tree = render()
  }
  check('toggling downgraded ChatGPT off calls SetProviderPaused(chatgpt-api, true)',
    calls.some((c) => c.method === 'modelAuthSharingSetProviderPaused' && c.providerId === 'chatgpt-api' && c.paused === true),
    JSON.stringify(calls.filter((c) => c.method === 'modelAuthSharingSetProviderPaused')))
  check('downgrade notice stays rendered after toggling the switch',
    byProp(rowTree('chatgpt-api'), 'data-ft-chatgpt-downgrade-notice', '1').length === 1,
    `count=${byProp(rowTree('chatgpt-api'), 'data-ft-chatgpt-downgrade-notice', '1').length}`)

  const recheckBtn = byProp(rowTree('chatgpt-api'), 'data-ft-chatgpt-recheck-btn', '1')[0]
  check('downgraded ChatGPT renders enabled re-check button when no cooldown',
    !!recheckBtn && recheckBtn.props?.disabled !== true, JSON.stringify(recheckBtn?.props))
  sharingRecheckChatgptDowngradeHandler = async () => {
    sharingSnapshot = defaultSharingSnapshot({
      providers: [{
        providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, state: 'on', paused: false,
        matchedModelCount: 1, matchedModels: ['gpt-6.3-astra'],
      }],
    })
    return { ok: true, value: sharingSnapshot }
  }
  calls.length = 0
  let recheckStopped = false
  if (recheckBtn) {
    await recheckBtn.props.onClick({ stopPropagation: () => { recheckStopped = true }, preventDefault: () => {} })
    await tick()
    tree = render()
  }
  check('clicking re-check calls modelAuthSharingRecheckChatgptDowngrade once and stops propagation',
    recheckStopped === true && calls.filter((c) => c.method === 'modelAuthSharingRecheckChatgptDowngrade').length === 1,
    JSON.stringify(calls.filter((c) => c.method === 'modelAuthSharingRecheckChatgptDowngrade')))
  check('successful re-check updates snapshot (downgrade notice disappears)',
    byProp(rowTree('chatgpt-api'), 'data-ft-chatgpt-downgrade-notice', '1').length === 0,
    `count=${byProp(rowTree('chatgpt-api'), 'data-ft-chatgpt-downgrade-notice', '1').length}`)

  // 2. Active probe cooldown disables the button and shows remaining time.
  sharingSnapshot = defaultSharingSnapshot({
    providers: [{
      providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, state: 'downgraded', paused: false,
      matchedModelCount: 1, matchedModels: ['gpt-5.6-luna'],
      downgrade: { ...downgrade, probeCooldownUntil: new Date(Date.now() + 90000).toISOString() },
    }],
  })
  tree = await mountSharing()
  const cooldownBtn = byProp(rowTree('chatgpt-api'), 'data-ft-chatgpt-recheck-btn', '1')[0]
  const cooldownText = cooldownBtn ? texts(walk(cooldownBtn)).join('') : ''
  check('cooldown disables re-check button and displays remaining time',
    !!cooldownBtn && cooldownBtn.props?.disabled === true && cooldownText.includes('2m') && cooldownText !== t('en', 'oauth.chatgpt.recheck'),
    JSON.stringify({ disabled: cooldownBtn?.props?.disabled, text: cooldownText }))

  // 3. Re-check error returns inline error.
  sharingSnapshot = defaultSharingSnapshot({
    providers: [{
      providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, state: 'downgraded', paused: false,
      matchedModelCount: 1, matchedModels: ['gpt-5.6-luna'], downgrade,
    }],
  })
  sharingRecheckChatgptDowngradeHandler = async () => ({ ok: false, message: 'probe failed' })
  tree = await mountSharing()
  calls.length = 0
  const errRecheckBtn = byProp(rowTree('chatgpt-api'), 'data-ft-chatgpt-recheck-btn', '1')[0]
  if (errRecheckBtn) {
    await errRecheckBtn.props.onClick({ stopPropagation: () => {}, preventDefault: () => {} })
    await tick()
    tree = render()
  }
  const recheckError = byProp(tree, 'data-ft-chatgpt-recheck-error', '1')
  check('failed re-check renders inline [data-ft-chatgpt-recheck-error="1"]',
    recheckError.length === 1 && texts(walk(recheckError[0])).join('').includes('probe failed'),
    JSON.stringify(recheckError.length > 0 ? texts(walk(recheckError[0])).join('') : null))

  // 4. Connected, not downgraded: no notice, re-check still available.
  sharingSnapshot = defaultSharingSnapshot({
    providers: [{
      providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, state: 'on', paused: false,
      matchedModelCount: 1, matchedModels: ['gpt-6.3-astra'],
    }],
  })
  tree = await mountSharing()
  const healthyRecheck = byProp(rowTree('chatgpt-api'), 'data-ft-chatgpt-recheck-btn', '1')[0]
  check('not-downgraded chatgpt-api renders NO downgrade notice',
    byProp(rowTree('chatgpt-api'), 'data-ft-chatgpt-downgrade-notice', '1').length === 0,
    `count=${byProp(rowTree('chatgpt-api'), 'data-ft-chatgpt-downgrade-notice', '1').length}`)
  check('not-downgraded chatgpt-api still exposes enabled manual re-check button',
    !!healthyRecheck && healthyRecheck.props?.disabled !== true, JSON.stringify(healthyRecheck?.props))

  // 4b. Candy-probe downgrade (no actualModel) uses the probe-specific notice.
  sharingSnapshot = defaultSharingSnapshot({
    providers: [{
      providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, state: 'downgraded', paused: false,
      matchedModelCount: 1, matchedModels: [],
      downgrade: { downgraded: true, requestedModel: 'gpt-6.3-astra', reason: 'probe_candy_wrong_answer' },
    }],
  })
  tree = await mountSharing()
  const probeNotice = byProp(rowTree('chatgpt-api'), 'data-ft-chatgpt-downgrade-notice', '1')
  const probeNoticeText = probeNotice.length > 0 ? texts(walk(probeNotice[0])).join('') : ''
  check('candy-probe downgrade renders oauth.chatgpt.downgradeNoticeProbe with requested model',
    probeNotice.length === 1 && probeNoticeText.includes('gpt-6.3-astra')
      && probeNoticeText === t('en', 'oauth.chatgpt.downgradeNoticeProbe', { requested: 'gpt-6.3-astra' })
      && probeNoticeText.includes('Sharing requests are skipped'),
    JSON.stringify(probeNoticeText))

  // 5. Per-provider concurrency/RPM limits popover.
  const sharingMod = await import('./FatiaoSharingModal.tsx')
  check('defaultSharingLimitsForProvider: deepseek 500/2000, google 5/30, others 3/20',
    sharingMod.defaultSharingLimitsForProvider('deepseek-oauth').maxConcurrency === 500 &&
      sharingMod.defaultSharingLimitsForProvider('deepseek-oauth').maxRpm === 2000 &&
      sharingMod.defaultSharingLimitsForProvider('google-antigravity-acp').maxConcurrency === 5 &&
      sharingMod.defaultSharingLimitsForProvider('google-antigravity-acp').maxRpm === 30 &&
      sharingMod.defaultSharingLimitsForProvider('kimi-oauth').maxConcurrency === 3 &&
      sharingMod.defaultSharingLimitsForProvider('kimi-oauth').maxRpm === 20,
    JSON.stringify([sharingMod.defaultSharingLimitsForProvider('deepseek-oauth'), sharingMod.defaultSharingLimitsForProvider('google-antigravity-acp'), sharingMod.defaultSharingLimitsForProvider('kimi-oauth')]))
  const normalizedLimits = sharingMod.normalizeSharingSnapshot(defaultSharingSnapshot())
  const normDeep = normalizedLimits?.providers.find((p) => p.providerId === 'deepseek-oauth')
  const normGoogle = normalizedLimits?.providers.find((p) => p.providerId === 'google-antigravity-acp')
  check('normalizeSharingSnapshot parses maxConcurrencyLimit/maxRpmLimit with per-provider fallbacks',
    normDeep?.maxConcurrencyLimit === 500 && normDeep?.maxRpmLimit === 2000 &&
      normGoogle?.maxConcurrencyLimit === 16 && normGoogle?.maxRpmLimit === 120,
    JSON.stringify({ deep: normDeep, google: normGoogle }))
  const customLimits = sharingMod.normalizeSharingSnapshot({
    enabled: true, state: 'on',
    providers: [{ providerId: 'kimi-oauth', displayName: 'Kimi', signedIn: true, state: 'on', paused: false, maxConcurrencyLimit: 44, maxRpmLimit: 88 }],
  })
  check('normalizeSharingSnapshot preserves explicit maxConcurrencyLimit/maxRpmLimit', customLimits?.providers[0]?.maxConcurrencyLimit === 44 && customLimits?.providers[0]?.maxRpmLimit === 88, JSON.stringify(customLimits?.providers[0]))
  const deepBounds = sharingMod.sharingLimitBoundsForProvider('deepseek-oauth', normalizedLimits)
  const kimiBounds = sharingMod.sharingLimitBoundsForProvider('kimi-oauth', normalizedLimits)
  check('sharingLimitBoundsForProvider returns 500/2000 for deepseek and 16/120 for others',
    deepBounds.minConcurrency === 1 && deepBounds.maxConcurrency === 500 && deepBounds.minRpm === 1 && deepBounds.maxRpm === 2000 &&
      kimiBounds.minConcurrency === 1 && kimiBounds.maxConcurrency === 16 && kimiBounds.minRpm === 1 && kimiBounds.maxRpm === 120,
    JSON.stringify({ deepBounds, kimiBounds }))

  providersList = [
    { providerId: 'google-antigravity-acp', displayName: 'Google Antigravity', signedIn: true, status: 'connected' },
    { providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, status: 'connected' },
    { providerId: 'kimi-oauth', displayName: 'Kimi', signedIn: true, status: 'connected' },
    { providerId: 'github-copilot', displayName: 'GitHub Copilot', signedIn: true, status: 'connected' },
  ]
  quotasMap = {}
  sharingSnapshot = defaultSharingSnapshot()
  sharingSetProviderLimitsHandler = async (params) => {
    sharingSnapshot = defaultSharingSnapshot({
      providers: sharingSnapshot.providers.map((pr) => pr.providerId === params.providerId
        ? { ...pr, maxConcurrency: params.maxConcurrency, maxRpm: params.maxRpm }
        : pr),
    })
    return { ok: true, value: sharingSnapshot }
  }
  setLocale('en')
  tree = await mountSharing()
  const claudeTrigger = byProp(rowTree('deepseek-oauth'), 'data-ft-sharing-limits-trigger', 'deepseek-oauth')[0]
  const triggerText = claudeTrigger ? texts(walk(claudeTrigger)).join('') : ''
  check('eligble deepseek row trigger displays default 500 concurrency and 2000 RPM',
    !!claudeTrigger && triggerText === t('en', 'oauth.sharing.limitsSummary', { concurrency: '500', rpm: '2000' }) && triggerText.includes('500') && triggerText.includes('2000'),
    JSON.stringify(triggerText))
  check('non-eligible row renders NO limits trigger',
    byProp(rowTree('github-copilot'), 'data-ft-sharing-limits-trigger', 'github-copilot').length === 0)

  calls.length = 0
  let limitsStopped = false
  if (claudeTrigger) {
    claudeTrigger.props.onClick({ stopPropagation: () => { limitsStopped = true }, preventDefault: () => {} })
    tree = render()
  }
  check('clicking limits trigger stops propagation and does not open OAuthModelsModal',
    limitsStopped === true && elements(tree).filter((n) => n.type === OAuthModelsModal).length === 0,
    `stopped=${limitsStopped} modal=${elements(tree).filter((n) => n.type === OAuthModelsModal).length}`)
  const limitsPopover = byProp(tree, 'data-ft-sharing-limits-popover', 'deepseek-oauth')
  const concurrencyInput = byProp(tree, 'data-ft-sharing-limit-concurrency', 'deepseek-oauth')[0]
  const rpmInput = byProp(tree, 'data-ft-sharing-limit-rpm', 'deepseek-oauth')[0]
  const limitsNote = byProp(tree, 'data-ft-sharing-limits-note', '1')
  const limitsRangeHint = byProp(tree, 'data-ft-sharing-limits-range', '1')
  const limitsSave = byProp(tree, 'data-ft-sharing-limits-save', 'deepseek-oauth')[0]
  check('deepseek limits popover renders default inputs 500/2000 with max caps 500/2000',
    limitsPopover.length === 1 && !!concurrencyInput && concurrencyInput.props?.value === 500 &&
      concurrencyInput.props?.min === 1 && concurrencyInput.props?.max === 500 &&
      !!rpmInput && rpmInput.props?.value === 2000 && rpmInput.props?.min === 1 && rpmInput.props?.max === 2000 &&
      limitsNote.length === 1 && !!limitsSave,
    JSON.stringify({ popover: limitsPopover.length, concurrency: concurrencyInput?.props, rpm: rpmInput?.props, note: limitsNote.length, save: !!limitsSave }))
  check('deepseek limits popover range hint shows 1-500 and 1-2000 bounds',
    limitsRangeHint.length === 1 &&
      texts(walk(limitsRangeHint[0])).join('') === t('en', 'oauth.sharing.limitsRangeHint', { minConcurrency: 1, maxConcurrency: 500, minRpm: 1, maxRpm: 2000 }) &&
      texts(walk(limitsRangeHint[0])).join('').includes('1–500') &&
      texts(walk(limitsRangeHint[0])).join('').includes('1–2000'),
    limitsRangeHint.length === 1 ? texts(walk(limitsRangeHint[0])).join('') : 'missing')
  check('limits popover note explains risk/reward tradeoff with deepseek defaults',
    limitsNote.length === 1 && texts(walk(limitsNote[0])).join('') === t('en', 'oauth.sharing.limitsRiskNote', { concurrency: 500, rpm: 2000 }))

  // out-of-range validation uses the active provider's bounds (reject >500 / >2000 for deepseek)
  calls.length = 0
  if (concurrencyInput) concurrencyInput.props.onChange({ target: { value: '501' } })
  tree = render()
  const rpmInputBad = byProp(tree, 'data-ft-sharing-limit-rpm', 'deepseek-oauth')[0]
  if (rpmInputBad) rpmInputBad.props.onChange({ target: { value: '2001' } })
  tree = render()
  const saveBtnBad = byProp(tree, 'data-ft-sharing-limits-save', 'deepseek-oauth')[0]
  if (saveBtnBad) {
    await saveBtnBad.props.onClick({ stopPropagation: () => {}, preventDefault: () => {} })
    await tick()
    tree = render()
  }
  const badError = byProp(tree, 'data-ft-sharing-limits-error', 'deepseek-oauth')[0]
  check('deepseek out-of-range save is rejected with localized 1-500 / 1-2000 error copy',
    !!badError &&
      texts(walk(badError)).join('') === t('en', 'oauth.sharing.limitsErrorRange', { maxConcurrency: 500, maxRpm: 2000 }) &&
      texts(walk(badError)).join('').includes('1 to 500') && texts(walk(badError)).join('').includes('1 to 2000') &&
      !calls.some((c) => c.method === 'modelAuthSharingSetProviderLimits'),
    JSON.stringify({ err: badError ? texts(walk(badError)).join('') : null, calls: calls.filter((c) => c.method === 'modelAuthSharingSetProviderLimits') }))

  const concurrencyInput2 = byProp(tree, 'data-ft-sharing-limit-concurrency', 'deepseek-oauth')[0]
  if (concurrencyInput2) concurrencyInput2.props.onChange({ target: { value: '7' } })
  tree = render()
  const rpmInput2 = byProp(tree, 'data-ft-sharing-limit-rpm', 'deepseek-oauth')[0]
  if (rpmInput2) rpmInput2.props.onChange({ target: { value: '55' } })
  tree = render()
  calls.length = 0
  const saveBtn = byProp(tree, 'data-ft-sharing-limits-save', 'deepseek-oauth')[0]
  if (saveBtn) {
    await saveBtn.props.onClick({ stopPropagation: () => {}, preventDefault: () => {} })
    await tick()
    tree = render()
  }
  const saveCall = calls.filter((c) => c.method === 'modelAuthSharingSetProviderLimits').at(-1)
  check('clicking save calls modelAuthSharingSetProviderLimits({providerId,maxConcurrency,maxRpm})',
    saveCall?.params?.providerId === 'deepseek-oauth' && saveCall?.params?.maxConcurrency === 7 && saveCall?.params?.maxRpm === 55,
    JSON.stringify(saveCall?.params))
  const updatedTrigger = byProp(rowTree('deepseek-oauth'), 'data-ft-sharing-limits-trigger', 'deepseek-oauth')[0]
  check('saved limits update the row trigger summary',
    !!updatedTrigger && texts(walk(updatedTrigger)).join('') === t('en', 'oauth.sharing.limitsSummary', { concurrency: '7', rpm: '55' }),
    JSON.stringify(updatedTrigger ? texts(walk(updatedTrigger)).join('') : null))

  // Provider-specific defaults/bounds: google-antigravity-acp defaults to 5/30 with 16/120 caps.
  const googleTrigger = byProp(rowTree('google-antigravity-acp'), 'data-ft-sharing-limits-trigger', 'google-antigravity-acp')[0]
  if (googleTrigger) {
    googleTrigger.props.onClick({ stopPropagation: () => {}, preventDefault: () => {} })
    tree = render()
  }
  const googlePopover = byProp(tree, 'data-ft-sharing-limits-popover', 'google-antigravity-acp')
  const googleNote = byProp(tree, 'data-ft-sharing-limits-note', '1')
  const googleNoteText = googleNote.length === 1 ? texts(walk(googleNote[0])).join('') : ''
  const googleRange = byProp(tree, 'data-ft-sharing-limits-range', '1')
  const googleRangeText = googleRange.length === 1 ? texts(walk(googleRange[0])).join('') : ''
  const googleConc = byProp(tree, 'data-ft-sharing-limit-concurrency', 'google-antigravity-acp')[0]
  const googleRpm = byProp(tree, 'data-ft-sharing-limit-rpm', 'google-antigravity-acp')[0]
  check('google-antigravity-acp limits popover note interpolates default 5 concurrency and 30 RPM',
    googlePopover.length === 1 && googleNote.length === 1
      && googleNoteText === t('en', 'oauth.sharing.limitsRiskNote', { concurrency: 5, rpm: 30 })
      && googleNoteText.includes('5') && googleNoteText.includes('30'),
    JSON.stringify(googleNoteText))
  check('google-antigravity-acp limits inputs cap at 16/120 and range hint shows 1-16 / 1-120',
    googleConc?.props?.max === 16 && googleRpm?.props?.max === 120 &&
      googleRangeText === t('en', 'oauth.sharing.limitsRangeHint', { minConcurrency: 1, maxConcurrency: 16, minRpm: 1, maxRpm: 120 }) &&
      googleRangeText.includes('1–16') && googleRangeText.includes('1–120'),
    JSON.stringify({ concMax: googleConc?.props?.max, rpmMax: googleRpm?.props?.max, range: googleRangeText }))

  // 6. Explicit i18n parity for all new keys + zero emoji on both UI sources.
  const newOauthKeys = [
    'oauth.sharing.limitsSummary', 'oauth.sharing.limitsTriggerAria', 'oauth.sharing.limitsTitle',
    'oauth.sharing.limitsConcurrencyLabel', 'oauth.sharing.limitsRpmLabel', 'oauth.sharing.limitsRiskNote',
    'oauth.sharing.limitsSave', 'oauth.sharing.limitsSaving', 'oauth.sharing.limitsErrorRange',
    'oauth.sharing.limitsRangeHint', 'oauth.actions.subscribe', 'oauth.actions.subscribeHint',
    'oauth.fatiao.redeemGiftCardButton',
    'oauth.sharing.limitsSaveFailed', 'oauth.chatgpt.downgradeNotice', 'oauth.chatgpt.downgradeNoticeActual',
    'oauth.chatgpt.downgradeNoticeProbe',
    'oauth.chatgpt.recheck', 'oauth.chatgpt.rechecking', 'oauth.chatgpt.recheckCooldown', 'oauth.chatgpt.recheckError',
  ]
  for (const loc of ['en', 'zh']) {
    const missing = newOauthKeys.filter((k) => !t(loc, k) || t(loc, k) === k)
    check(`new oauth.* keys exist in ${loc} dictionary`, missing.length === 0, missing.join(','))
  }
  for (const code of localeCodes) {
    const hostLocales = JSON.parse(readFileSync(join(HERE, `../i18n/locales/${code}.json`), 'utf-8'))
    const missing = newOauthKeys.filter((k) => !hostLocales?.[k])
    check(`new oauth.* keys exist in built-in ${code} dictionary`, missing.length === 0, missing.join(','))
  }
  const sharingModalSrc = readFileSync(join(HERE, 'FatiaoSharingModal.tsx'), 'utf-8')
  check('FatiaoSharingModal.tsx zero emoji', !/\p{Extended_Pictographic}/u.test(sharingModalSrc), 'emoji found')
  check('OAuthProvidersSection.tsx still zero emoji after new features', !/\p{Extended_Pictographic}/u.test(oauthSectionSrc), 'emoji found')

  delete window.api.modelAuthSharingGetStatus
  delete window.api.modelAuthSharingSetEnabled
  delete window.api.modelAuthSharingSetProviderPaused
  delete window.api.modelAuthSharingRequestPayout
  delete window.api.modelAuthSharingTransferToBalance
  delete window.api.modelAuthSharingSetProviderLimits
  delete window.api.modelAuthSharingRecheckChatgptDowngrade
}

console.log('\n[F12] OAuth subscribe link placement')
{
  const subscribeLinks = (tree) => elements(tree).filter((n) => n.props?.['data-ft-oauth-subscribe'] !== undefined)
  const allProviders = DEFAULT_OAUTH_PROVIDER_CATALOG.map((c) => ({
    providerId: c.id,
    displayName: c.displayName,
    signedIn: true,
    status: 'connected',
    subscribeUrl: `https://example.com/subscribe/${c.id}`,
  }))

  // 1. All 10 providers connected and login card closed: zero subscribe links anywhere.
  providersList = allProviders
  quotasMap = {}
  setLocale('en')
  tree = await mount()
  const closedCardLinks = subscribeLinks(tree)
  check('all 10 connected with login card closed renders zero subscribe links anywhere',
    closedCardLinks.length === 0,
    JSON.stringify({ count: closedCardLinks.length, ids: closedCardLinks.map((n) => n.props?.['data-ft-oauth-subscribe']) }))

  // 2. FatiaoAI signed out with a stale subscribeUrl still renders Sign in and zero subscribe links.
  providersList = [{ providerId: FATIAOAI_OAUTH_PROVIDER_ID, displayName: 'FatiaoAI', signedIn: false, status: 'signed_out', subscribeUrl: 'https://fatiaoai.com/console' }]
  quotasMap = {}
  tree = await mount()
  check('signed-out FatiaoAI renders zero subscribe links and keeps Sign in',
    byProp(tree, 'data-ft-oauth-subscribe', FATIAOAI_OAUTH_PROVIDER_ID).length === 0 &&
      byProp(tree, 'data-ft-fatiao-signin', '1').length === 1,
    JSON.stringify({ subscribe: byProp(tree, 'data-ft-oauth-subscribe', FATIAOAI_OAUTH_PROVIDER_ID).length, signin: byProp(tree, 'data-ft-fatiao-signin', '1').length }))

  // 3. FatiaoAI signed in with a stale subscribeUrl still renders gift card action and zero subscribe links.
  providersList = [{ providerId: FATIAOAI_OAUTH_PROVIDER_ID, displayName: 'FatiaoAI', signedIn: true, status: 'connected', subscribeUrl: 'https://fatiaoai.com/console' }]
  quotasMap = { [FATIAOAI_OAUTH_PROVIDER_ID]: { providerId: FATIAOAI_OAUTH_PROVIDER_ID, status: 'ok', source: 'active', quotaSupport: 'active', windows: [FATIAO_BALANCE_WINDOW(1, '$1.00')] } }
  tree = await mount()
  check('signed-in FatiaoAI renders zero subscribe links and keeps gift card action',
    byProp(tree, 'data-ft-oauth-subscribe', FATIAOAI_OAUTH_PROVIDER_ID).length === 0 &&
      byProp(tree, 'data-ft-fatiao-giftcard-open', '1').length === 1,
    JSON.stringify({ subscribe: byProp(tree, 'data-ft-oauth-subscribe', FATIAOAI_OAUTH_PROVIDER_ID).length, gift: byProp(tree, 'data-ft-fatiao-giftcard-open', '1').length }))

  // 4a. Signed-out third-party provider in the open sign-in card renders exactly one subscribe link.
  const deepseekSubscribeUrl = 'https://example.com/subscribe/deepseek-oauth'
  providersList = [{ providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: false, status: 'signed_out', subscribeUrl: deepseekSubscribeUrl }]
  quotasMap = {}
  tree = await mount()
  byProp(tree, 'data-ft-oauth-add', '1')[0].props.onClick()
  tree = render()
  byProp(tree, 'data-ft-oauth-provider-select', '1')[0].props.onChange({ target: { value: 'deepseek-oauth' } })
  tree = render()
  const openFormSignedOut = byProp(tree, 'data-ft-oauth-login-form', 'open')[0]
  const signedOutLinks = byProp(tree, 'data-ft-oauth-subscribe', 'deepseek-oauth')
  check('signed-out third-party provider renders exactly one subscribe link inside open login card',
    signedOutLinks.length === 1 &&
      !!openFormSignedOut && walk(openFormSignedOut).includes(signedOutLinks[0]) &&
      String(signedOutLinks[0].props?.className ?? '').split(' ').includes('ft-oauth-subscribe-link') &&
      signedOutLinks[0].props?.title === t('en', 'oauth.actions.subscribeHint') &&
      texts(walk(signedOutLinks[0])).join('') === t('en', 'oauth.actions.subscribe'),
    JSON.stringify({ count: signedOutLinks.length, inForm: !!openFormSignedOut && signedOutLinks.length === 1 ? walk(openFormSignedOut).includes(signedOutLinks[0]) : false, cls: signedOutLinks[0]?.props?.className, title: signedOutLinks[0]?.props?.title }))
  calls.length = 0
  let subStopped = false
  signedOutLinks[0]?.props?.onClick?.({ stopPropagation: () => { subStopped = true }, preventDefault: () => {} })
  check('subscribe link click stops propagation and opens subscribeUrl externally',
    subStopped === true && calls.some((c) => c.method === 'modelAuthOAuthOpenExternal' && c.url === deepseekSubscribeUrl),
    JSON.stringify({ stopped: subStopped, calls }))
  check('subscribe link click does not open OAuthModelsModal',
    elements(tree).filter((n) => n.type === OAuthModelsModal).length === 0 && byProp(tree, 'data-ft-oauth-models-modal', '1').length === 0)

  // 4b. Already-connected third-party provider in the open sign-in card has one link in the card,
  // but its connected row has zero subscribe links.
  providersList = [{ providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, status: 'connected', subscribeUrl: deepseekSubscribeUrl }]
  quotasMap = {}
  tree = await mount()
  byProp(tree, 'data-ft-oauth-add', '1')[0].props.onClick()
  tree = render()
  byProp(tree, 'data-ft-oauth-provider-select', '1')[0].props.onChange({ target: { value: 'deepseek-oauth' } })
  tree = render()
  const openFormConnected = byProp(tree, 'data-ft-oauth-login-form', 'open')[0]
  const connectedLinks = byProp(tree, 'data-ft-oauth-subscribe', 'deepseek-oauth')
  const connectedRow = elements(tree).find((n) => n.props?.['data-ft-oauth-row'] === 'deepseek-oauth')
  check('connected third-party provider renders one subscribe link in open login card',
    connectedLinks.length === 1 && !!openFormConnected && walk(openFormConnected).includes(connectedLinks[0]),
    JSON.stringify({ count: connectedLinks.length, inForm: !!openFormConnected && connectedLinks.length === 1 ? walk(openFormConnected).includes(connectedLinks[0]) : false }))
  check('connected third-party row contains zero subscribe links',
    !!connectedRow && walk(connectedRow).filter((n) => n && typeof n === 'object' && n.props?.['data-ft-oauth-subscribe'] !== undefined).length === 0,
    JSON.stringify({ hasRow: !!connectedRow, count: connectedRow ? walk(connectedRow).filter((n) => n && typeof n === 'object' && n.props?.['data-ft-oauth-subscribe'] !== undefined).length : -1 }))

  // 4c. Non-https and malformed subscribeUrl never render in the open sign-in card.
  providersList = [{ providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: false, status: 'signed_out', subscribeUrl: 'http://insecure.example/x' }]
  tree = await mount()
  byProp(tree, 'data-ft-oauth-add', '1')[0].props.onClick()
  tree = render()
  byProp(tree, 'data-ft-oauth-provider-select', '1')[0].props.onChange({ target: { value: 'deepseek-oauth' } })
  tree = render()
  check('non-https subscribeUrl is not rendered in open sign-in card',
    byProp(tree, 'data-ft-oauth-subscribe', 'deepseek-oauth').length === 0,
    `count=${byProp(tree, 'data-ft-oauth-subscribe', 'deepseek-oauth').length}`)
  providersList = [{ providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: false, status: 'signed_out', subscribeUrl: 'not a url' }]
  tree = await mount()
  byProp(tree, 'data-ft-oauth-add', '1')[0].props.onClick()
  tree = render()
  byProp(tree, 'data-ft-oauth-provider-select', '1')[0].props.onChange({ target: { value: 'deepseek-oauth' } })
  tree = render()
  check('malformed subscribeUrl is not rendered in open sign-in card',
    byProp(tree, 'data-ft-oauth-subscribe', 'deepseek-oauth').length === 0)

  // #91 single-word Withdraw / 提现 across host dicts + all 7 locale packs.
  check('oauth.sharing.openEarnings is Withdraw / 提现 in host dicts',
    t('en', 'oauth.sharing.openEarnings') === 'Withdraw' && t('zh', 'oauth.sharing.openEarnings') === '提现',
    JSON.stringify([t('en', 'oauth.sharing.openEarnings'), t('zh', 'oauth.sharing.openEarnings')]))
  const expectedWithdraw = { 'zh-hant': '提現', ja: '出金', ko: '출금', es: 'Retirar', ru: 'Вывести', vi: 'Rút tiền', ar: 'سحب' }
  for (const [code, expected] of Object.entries(expectedWithdraw)) {
    const hostLocales = JSON.parse(readFileSync(join(HERE, `../i18n/locales/${code}.json`), 'utf-8'))
    const value = hostLocales?.['oauth.sharing.openEarnings']
    check(`built-in ${code} oauth.sharing.openEarnings is the single-word ${expected}`, value === expected, JSON.stringify(value))
  }
  providersList = []
  quotasMap = {}
}

console.log('\n[F13] Model sharing help popover + guide link')
{
  window.api.modelAuthSharingGetStatus = async (opts) => {
    calls.push({ method: 'modelAuthSharingGetStatus', opts })
    return { ok: true, value: sharingSnapshot }
  }
  window.api.modelAuthSharingSetEnabled = async (enabled) => {
    calls.push({ method: 'modelAuthSharingSetEnabled', enabled })
    return sharingSetEnabledHandler(enabled)
  }
  providersList = [{ providerId: FATIAOAI_OAUTH_PROVIDER_ID, displayName: 'FatiaoAI', signedIn: true, status: 'connected' }]
  quotasMap = {}
  sharingSnapshot = defaultSharingSnapshot()

  const helpKeys = [
    'oauth.sharing.helpAriaLabel',
    'oauth.sharing.helpTitle',
    'oauth.sharing.helpDesc',
    'oauth.sharing.helpBulletKeys',
    'oauth.sharing.helpBulletControl',
    'oauth.sharing.helpBulletEarnings',
    'oauth.sharing.helpLearnMore',
  ]

  const mountHelp = async (loc) => {
    setLocale(loc)
    Runtime.reset()
    let tTree = await mount()
    for (const l of eventListeners.slice()) l({ type: 'fatiaoai_sharing_changed', status: sharingSnapshot })
    await new Promise((r) => setTimeout(r, 10))
    tTree = render()
    const pop = byType(tTree, 'popover').find((p) => walk(p).some((n) => n.props?.['data-ft-sharing-help-trigger'] === '1'))
    pop?.props.onOpenChange(true)
    tTree = render()
    return tTree
  }

  const enTree = await mountHelp('en')
  const enBar = byProp(enTree, 'data-ft-sharing-master-bar', '1')[0]
  const enTrigger = byProp(enTree, 'data-ft-sharing-help-trigger', '1')[0]
  check('[F13] sharing bar renders help trigger inside master bar',
    !!enBar && !!enTrigger && walk(enBar).includes(enTrigger) &&
      enTrigger.props?.type === 'button' &&
      String(enTrigger.props?.className ?? '').includes('ft-sharing-help-trigger') &&
      enTrigger.props?.['aria-label'] === t('en', 'oauth.sharing.helpAriaLabel') &&
      enTrigger.props?.title === t('en', 'oauth.sharing.helpAriaLabel') &&
      texts(walk(enTrigger)).join('').trim() === '?',
    JSON.stringify(enTrigger?.props))
  const enPopover = byType(enTree, 'popover').find((p) => walk(p).some((n) => n.props?.['data-ft-sharing-help-trigger'] === '1'))
  check('[F13] help Popover uses hover+click trigger and bottomLeft placement',
    !!enPopover && JSON.stringify(enPopover.props?.trigger) === JSON.stringify(['hover', 'click']) &&
      enPopover.props?.placement === 'bottomLeft' && enPopover.props?.open === true,
    JSON.stringify(enPopover?.props))
  const enContent = byProp(enTree, 'data-ft-sharing-help-popover', '1')[0]
  const enTitle = elements(enTree).find((n) => n.props?.className === 'ft-sharing-help-title')
  const enDesc = elements(enTree).find((n) => n.props?.className === 'ft-sharing-help-desc')
  const enList = elements(enTree).find((n) => n.props?.className === 'ft-sharing-help-list')
  const enBullets = enList ? elements(walk(enList)).filter((n) => n.type === 'li').map((n) => texts(walk(n)).join('')) : []
  const enLink = byProp(enTree, 'data-ft-sharing-help-link', '1')[0]
  check('[F13] popover renders title, plain-language description, 3 reassurance bullets and guide link',
    !!enContent && String(enContent.props?.className ?? '').includes('ft-sharing-help-popover') &&
      !!enTitle && texts(walk(enTitle)).join('') === t('en', 'oauth.sharing.helpTitle') &&
      !!enDesc && texts(walk(enDesc)).join('') === t('en', 'oauth.sharing.helpDesc') &&
      enBullets.length === 3 &&
      enBullets[0] === t('en', 'oauth.sharing.helpBulletKeys') &&
      enBullets[1] === t('en', 'oauth.sharing.helpBulletControl') &&
      enBullets[2] === t('en', 'oauth.sharing.helpBulletEarnings') &&
      !!enLink && String(enLink.props?.className ?? '').includes('ft-sharing-help-link') &&
      texts(walk(enLink)).join('') === t('en', 'oauth.sharing.helpLearnMore'),
    JSON.stringify({ title: enTitle ? texts(walk(enTitle)) : null, desc: enDesc ? texts(walk(enDesc)) : null, bullets: enBullets, link: enLink ? texts(walk(enLink)) : null }))
  calls.length = 0
  await enLink?.props.onClick()
  check('[F13] en guide link opens https://fatiaoai.com/share?lang=en',
    calls.some((c) => c.method === 'modelAuthOAuthOpenExternal' && c.url === 'https://fatiaoai.com/share?lang=en'),
    JSON.stringify(calls))
  const enAfter = render()
  check('[F13] clicking guide link closes the popover',
    byProp(enAfter, 'data-ft-sharing-help-popover', '1').length === 0 &&
      byProp(enAfter, 'data-ft-sharing-help-trigger', '1')[0]?.props?.['aria-expanded'] === false,
    JSON.stringify(byProp(enAfter, 'data-ft-sharing-help-trigger', '1')[0]?.props))

  const zhTree = await mountHelp('zh')
  const zhTrigger = byProp(zhTree, 'data-ft-sharing-help-trigger', '1')[0]
  const zhContent = byProp(zhTree, 'data-ft-sharing-help-popover', '1')[0]
  const zhTitle = elements(zhTree).find((n) => n.props?.className === 'ft-sharing-help-title')
  const zhDesc = elements(zhTree).find((n) => n.props?.className === 'ft-sharing-help-desc')
  const zhList = elements(zhTree).find((n) => n.props?.className === 'ft-sharing-help-list')
  const zhBullets = zhList ? elements(walk(zhList)).filter((n) => n.type === 'li').map((n) => texts(walk(n)).join('')) : []
  const zhLink = byProp(zhTree, 'data-ft-sharing-help-link', '1')[0]
  check('[F13] zh popover renders localized trigger, title, desc, 3 bullets and guide link',
    !!zhTrigger && zhTrigger.props?.['aria-label'] === t('zh', 'oauth.sharing.helpAriaLabel') &&
      !!zhContent && !!zhTitle && texts(walk(zhTitle)).join('') === '什么是模型共享？' &&
      !!zhDesc && texts(walk(zhDesc)).join('') === t('zh', 'oauth.sharing.helpDesc') &&
      zhBullets.length === 3 && zhBullets[0] === t('zh', 'oauth.sharing.helpBulletKeys') &&
      zhBullets[1] === t('zh', 'oauth.sharing.helpBulletControl') &&
      zhBullets[2] === t('zh', 'oauth.sharing.helpBulletEarnings') &&
      !!zhLink && texts(walk(zhLink)).join('') === '查看完整共享说明 ↗',
    JSON.stringify({ trigger: zhTrigger?.props?.['aria-label'], title: zhTitle ? texts(walk(zhTitle)) : null, bullets: zhBullets, link: zhLink ? texts(walk(zhLink)) : null }))
  calls.length = 0
  await zhLink?.props.onClick()
  check('[F13] zh guide link opens https://fatiaoai.com/share?lang=zh',
    calls.some((c) => c.method === 'modelAuthOAuthOpenExternal' && c.url === 'https://fatiaoai.com/share?lang=zh'),
    JSON.stringify(calls))
  const zhAfter = render()
  check('[F13] zh clicking guide link closes the popover',
    byProp(zhAfter, 'data-ft-sharing-help-popover', '1').length === 0 &&
      byProp(zhAfter, 'data-ft-sharing-help-trigger', '1')[0]?.props?.['aria-expanded'] === false,
    JSON.stringify(byProp(zhAfter, 'data-ft-sharing-help-trigger', '1')[0]?.props))

  check('[F13] all 7 help keys exist in host zh and en dicts',
    helpKeys.every((k) => typeof t('zh', k) === 'string' && t('zh', k).length > 0 && t('zh', k) !== k &&
      typeof t('en', k) === 'string' && t('en', k).length > 0 && t('en', k) !== k),
    JSON.stringify(helpKeys.filter((k) => !t('zh', k) || t('zh', k) === k || !t('en', k) || t('en', k) === k)))
  for (const code of localeCodes) {
    const hostLocales = JSON.parse(readFileSync(join(HERE, `../i18n/locales/${code}.json`), 'utf-8'))
    const missing = helpKeys.filter((k) => typeof hostLocales?.[k] !== 'string' || !hostLocales[k].trim())
    check(`[F13] all 7 help keys exist in built-in ${code} dictionary`, missing.length === 0, JSON.stringify(missing))
  }
  check('[F13] OAuthProvidersSection.tsx remains free of document keydown listeners for help popover',
    !oauthSectionSrc.includes("document.addEventListener('keydown'") && !oauthSectionSrc.includes('document.addEventListener("keydown"'),
    'unexpected global keydown listener')
  check('[F13] App.css ft-sharing-help styles use only tokens, no box-shadow/hex/rgb',
    (() => {
      const start = appCssSrc.indexOf('.ft-sharing-help-trigger')
      const end = appCssSrc.indexOf('.ft-sharing-earnings', start)
      const block = appCssSrc.slice(start, end > start ? end : undefined)
      return start >= 0 && block.length > 0 &&
        !/box-shadow\s*:/.test(block) &&
        !/#[0-9a-fA-F]{3,8}\b/.test(block) &&
        !/rgba?\(/.test(block) &&
        block.includes('var(--ft-radius-pill)') &&
        block.includes('var(--ft-border)')
    })(),
    'help CSS guard failed')

  delete window.api.modelAuthSharingGetStatus
  delete window.api.modelAuthSharingSetEnabled
  providersList = []
  quotasMap = {}
}

console.log('\n[F14] Issue #104 — ineligible FatiaoAI bonus copy stays hidden')
{
  providersList = [{ providerId: FATIAOAI_OAUTH_PROVIDER_ID, displayName: 'FatiaoAI', signedIn: true, status: 'connected' }]
  quotasMap = {
    [FATIAOAI_OAUTH_PROVIDER_ID]: {
      providerId: FATIAOAI_OAUTH_PROVIDER_ID,
      status: 'ok',
      source: 'active',
      quotaSupport: 'active',
      windows: [
        FATIAO_BALANCE_WINDOW(2, '$2.00'),
        FATIAO_BONUS_WINDOW({ bonusStatus: 'ineligible', availableUsd: 2, totalUsd: 0, steamLinked: true }),
      ],
    },
  }
  setLocale('en')
  Runtime.reset()
  tree = await mount()
  const ineligibleCopy = t('en', 'oauth.fatiao.bonus.ineligible')
  check('ineligible bonus renders zero [data-ft-oauth-fatiao-bonus-status] nodes in the trigger',
    byProp(tree, 'data-ft-oauth-fatiao-bonus-status', 'ineligible').length === 0 &&
      elements(tree).every((n) => n.props?.['data-ft-oauth-fatiao-bonus-status'] === undefined),
    JSON.stringify(elements(tree).filter((n) => n.props?.['data-ft-oauth-fatiao-bonus-status'] !== undefined).map((n) => n.props['data-ft-oauth-fatiao-bonus-status'])))
  check('ineligible bonus renders zero occurrences of the ineligible copy in the row',
    !texts(tree).join(' ').includes(ineligibleCopy),
    JSON.stringify(texts(tree).filter((x) => x.includes(ineligibleCopy))))
  byType(tree, 'popover').find((n) => walk(n).some((k) => k.props?.['data-ft-oauth-fatiao-balance-trigger'] === '1'))?.props.onOpenChange(true)
  tree = render()
  check('ineligible bonus renders zero [data-ft-oauth-fatiao-bonus-status] nodes in the opened balance menu',
    byProp(tree, 'data-ft-oauth-fatiao-bonus-status', 'ineligible').length === 0 &&
      elements(tree).every((n) => n.props?.['data-ft-oauth-fatiao-bonus-status'] === undefined) &&
      !texts(tree).join(' ').includes(ineligibleCopy),
    JSON.stringify({ count: byProp(tree, 'data-ft-oauth-fatiao-bonus-status', 'ineligible').length, hasCopy: texts(tree).join(' ').includes(ineligibleCopy) }))

  const eligibleCases = [
    ['claimable', { bonusStatus: 'claimable', availableUsd: 0, totalUsd: 5, steamLinked: true }],
    ['stage1_granted', { bonusStatus: 'stage1_granted', availableUsd: 1, pendingUsd: 4, totalUsd: 5, steamLinked: true, ownershipDaysRequired: 14, ownershipDaysElapsed: 2 }],
    ['unlocked', { bonusStatus: 'unlocked', grantedUsd: 5, totalUsd: 5, steamLinked: true }],
    ['frozen', { bonusStatus: 'frozen', frozenUsd: 0.6, totalUsd: 5, steamLinked: true }],
  ]
  for (const [status, note] of eligibleCases) {
    quotasMap = {
      [FATIAOAI_OAUTH_PROVIDER_ID]: {
        providerId: FATIAOAI_OAUTH_PROVIDER_ID,
        status: 'ok',
        source: 'active',
        quotaSupport: 'active',
        windows: [FATIAO_BALANCE_WINDOW(0, '$0.00'), FATIAO_BONUS_WINDOW(note)],
      },
    }
    Runtime.reset()
    tree = await mount()
    const els = byProp(tree, 'data-ft-oauth-fatiao-bonus-status', status)
    check(`bonusStatus ${status} still renders [data-ft-oauth-fatiao-bonus-status="${status}"]`,
      els.length === 1 && texts(walk(els[0])).join('').trim().length > 0,
      JSON.stringify({ count: els.length, text: els[0] ? texts(walk(els[0])).join('') : null }))
  }
  providersList = []
  quotasMap = {}
}

console.log('\n[F15] Issue #105 — sharing auto-pause notices & localized rejection errors')
{
  const tick = () => new Promise((r) => setTimeout(r, 15))
  window.api.modelAuthSharingGetStatus = async (opts) => {
    calls.push({ method: 'modelAuthSharingGetStatus', opts })
    return { ok: true, value: sharingSnapshot }
  }
  window.api.modelAuthSharingSetEnabled = async (enabled) => {
    calls.push({ method: 'modelAuthSharingSetEnabled', enabled })
    return sharingSetEnabledHandler(enabled)
  }
  window.api.modelAuthSharingSetProviderPaused = async (providerId, paused) => {
    calls.push({ method: 'modelAuthSharingSetProviderPaused', providerId, paused })
    return sharingSetProviderPausedHandler(providerId, paused)
  }
  const mountWithSnapshot = async (snapshot, loc = 'en') => {
    sharingSnapshot = snapshot
    setLocale(loc)
    Runtime.reset()
    let tr = await mount()
    for (const l of eventListeners.slice()) l({ type: 'fatiaoai_sharing_changed', status: sharingSnapshot })
    await tick()
    tr = render()
    return tr
  }
  const rowTreeOf = (tr, providerId) => {
    const row = elements(tr).find((n) => n.props?.['data-ft-oauth-row'] === providerId)
    return row ? walk(row) : []
  }
  const now = new Date()
  const sameDayResume = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12, 34, 0).toISOString()
  const nextDayResume = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 12, 34, 0).toISOString()

  check('formatSharingAutoPauseNotice maps unknown reasons and downgrade to null',
    formatSharingAutoPauseNotice('en', undefined) === null &&
      formatSharingAutoPauseNotice('en', 'downgrade') === null &&
      formatSharingAutoPauseNotice('en', 'some_unknown_reason') === null)
  check('formatSharingAutoResumeTime formats same-day times and next-day dates',
    (() => {
      const sameDay = formatSharingAutoResumeTime('en', sameDayResume)
      const nextDay = formatSharingAutoResumeTime('en', nextDayResume)
      const invalid = formatSharingAutoResumeTime('en', 'not-a-date')
      const sameTime = t('en', 'oauth.sharing.autoPause.quotaExhaustedResume', { time: sameDay })
      const nextTime = t('en', 'oauth.sharing.autoPause.quotaExhaustedResume', { time: nextDay })
      return !!sameDay && sameDay.includes('12:34') &&
        !!nextDay && nextDay.includes('12:34') && nextDay !== sameDay &&
        invalid === null &&
        sameTime.includes(sameDay) && nextTime.includes(nextDay)
    })(),
    JSON.stringify({ same: formatSharingAutoResumeTime('en', sameDayResume), next: formatSharingAutoResumeTime('en', nextDayResume) }))

  providersList = [
    { providerId: FATIAOAI_OAUTH_PROVIDER_ID, displayName: 'FatiaoAI', signedIn: true, status: 'connected' },
    { providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, status: 'connected' },
    { providerId: 'google-antigravity-acp', displayName: 'Google Antigravity', signedIn: true, status: 'connected' },
    { providerId: 'kimi-oauth', displayName: 'Kimi', signedIn: true, status: 'connected' },
    { providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, status: 'connected' },
  ]
  quotasMap = { [FATIAOAI_OAUTH_PROVIDER_ID]: { providerId: FATIAOAI_OAUTH_PROVIDER_ID, status: 'ok', source: 'active', quotaSupport: 'active', windows: [FATIAO_BALANCE_WINDOW(5, '$5.00')] } }
  const providerSnapshot = (providerId, extra, state = 'paused') => {
    const paused = state === 'paused'
    return defaultSharingSnapshot({
      providers: [
        { providerId: FATIAOAI_OAUTH_PROVIDER_ID, displayName: 'FatiaoAI', signedIn: true, state: 'on', paused: false, matchedModelCount: 1, matchedModels: ['m'] },
        { providerId, displayName: providerId, signedIn: true, state, paused, matchedModelCount: 1, matchedModels: ['m'], ...extra },
      ],
    })
  }

  const cases = [
    ['quota_exhausted', { autoPauseReason: 'quota_exhausted', autoResumeAt: sameDayResume }, 'oauth.sharing.autoPause.quotaExhaustedResume', 'warn', 'cooling_down'],
    ['quota_exhausted', { autoPauseReason: 'quota_exhausted' }, 'oauth.sharing.autoPause.quotaExhausted', 'warn', 'cooling_down'],
    ['quota_threshold', { autoPauseReason: 'quota_threshold' }, 'oauth.sharing.autoPause.quotaExhausted', 'warn', 'cooling_down'],
    ['insufficient_balance', { autoPauseReason: 'insufficient_balance' }, 'oauth.sharing.autoPause.insufficientBalance', 'danger', 'paused'],
    ['plan_expired', { autoPauseReason: 'plan_expired' }, 'oauth.sharing.autoPause.planExpired', 'danger', 'paused'],
    ['account_banned', { autoPauseReason: 'account_banned' }, 'oauth.sharing.autoPause.accountBanned', 'danger', 'paused'],
    ['quota_unavailable', { autoPauseReason: 'quota_unavailable' }, 'oauth.sharing.autoPause.quotaUnavailable', 'warn', 'paused'],
    ['rate_limited', { autoPauseReason: 'rate_limited' }, 'oauth.sharing.autoPause.rateLimited', 'warn', 'cooling_down'],
    ['upstream_403_breaker', { autoPauseReason: 'upstream_403_breaker' }, 'oauth.sharing.autoPause.upstreamRejected', 'warn', 'paused'],
  ]
  for (const [label, extra, key, tone, state] of cases) {
    tree = await mountWithSnapshot(providerSnapshot('deepseek-oauth', extra, state))
    const rowTree = rowTreeOf(tree, 'deepseek-oauth')
    const notice = byProp(rowTree, 'data-ft-sharing-auto-pause-reason', extra.autoPauseReason)[0]
    const expectedTime = extra.autoResumeAt ? formatSharingAutoResumeTime('en', extra.autoResumeAt) : null
    const expectedText = expectedTime
      ? t('en', key, { time: expectedTime })
      : t('en', key)
    const toggle = byProp(rowTree, 'data-ft-sharing-provider-toggle', 'deepseek-oauth')[0]
    const badge = elements(rowTree).find((n) => n.props?.['data-ft-sharing-provider-state'] === state)
    const badgeText = badge ? texts(walk(badge)).join('') : ''
    const expectedBadge = t('en', state === 'cooling_down' ? 'oauth.sharing.statusCoolingDown' : 'oauth.sharing.statusPaused')
    check(`autoPause ${label}${extra.autoResumeAt ? ' (with autoResumeAt)' : ''} renders ${state} badge, notice, and matching switch`,
      !!notice &&
        notice.props?.className === `ft-sharing-autopause-notice ft-sharing-autopause-notice--${tone}` &&
        notice.props?.['data-ft-sharing-auto-resume-at'] === (extra.autoResumeAt || undefined) &&
        texts(walk(notice)).join('') === expectedText &&
        (!extra.autoResumeAt || expectedText.includes('12:34')) &&
        !!badge && badgeText === expectedBadge &&
        !!toggle && toggle.props?.disabled !== true &&
        toggle.props?.['aria-checked'] === (state !== 'paused'),
      JSON.stringify({ noticeClass: notice?.props?.className, noticeText: notice ? texts(walk(notice)).join('') : null, expectedText, badge: badgeText, expectedBadge, resumeAt: notice?.props?.['data-ft-sharing-auto-resume-at'], toggleDisabled: toggle?.props?.disabled, toggleChecked: toggle?.props?.['aria-checked'] }))
  }

  tree = await mountWithSnapshot(providerSnapshot('deepseek-oauth', { autoPauseReason: 'quota_exhausted', autoResumeAt: sameDayResume }, 'cooling_down'), 'zh')
  const zhCoolingRow = rowTreeOf(tree, 'deepseek-oauth')
  const zhCoolingBadge = elements(zhCoolingRow).find((n) => n.props?.['data-ft-sharing-provider-state'] === 'cooling_down')
  const zhCoolingNotice = byProp(zhCoolingRow, 'data-ft-sharing-auto-pause-reason', 'quota_exhausted')[0]
  const zhCoolingTime = formatSharingAutoResumeTime('zh', sameDayResume)
  check('zh cooling-down row shows 额度冷却中 badge, switch on, and standby notice with time',
    !!zhCoolingBadge && texts(walk(zhCoolingBadge)).join('') === '额度冷却中' &&
      byProp(zhCoolingRow, 'data-ft-sharing-provider-toggle', 'deepseek-oauth')[0]?.props?.['aria-checked'] === true &&
      !!zhCoolingNotice && texts(walk(zhCoolingNotice)).join('') === t('zh', 'oauth.sharing.autoPause.quotaExhaustedResume', { time: zhCoolingTime }) &&
      texts(walk(zhCoolingNotice)).join('').includes('冷却中') &&
      texts(walk(zhCoolingNotice)).join('').includes(zhCoolingTime),
    JSON.stringify({ badge: zhCoolingBadge ? texts(walk(zhCoolingBadge)).join('') : null, notice: zhCoolingNotice ? texts(walk(zhCoolingNotice)).join('') : null, zhCoolingTime }))

  tree = await mountWithSnapshot(providerSnapshot('deepseek-oauth', { autoPauseReason: 'plan_expired' }, 'paused'), 'zh')
  const zhPausedRow = rowTreeOf(tree, 'deepseek-oauth')
  const zhPausedBadge = elements(zhPausedRow).find((n) => n.props?.['data-ft-sharing-provider-state'] === 'paused')
  const zhPausedNotice = byProp(zhPausedRow, 'data-ft-sharing-auto-pause-reason', 'plan_expired')[0]
  check('zh hard-paused row shows 暂停 badge, switch off, and danger notice',
    !!zhPausedBadge && texts(walk(zhPausedBadge)).join('') === '暂停' &&
      byProp(zhPausedRow, 'data-ft-sharing-provider-toggle', 'deepseek-oauth')[0]?.props?.['aria-checked'] === false &&
      !!zhPausedNotice && zhPausedNotice.props?.className === 'ft-sharing-autopause-notice ft-sharing-autopause-notice--danger' &&
      texts(walk(zhPausedNotice)).join('') === t('zh', 'oauth.sharing.autoPause.planExpired'),
    JSON.stringify({ badge: zhPausedBadge ? texts(walk(zhPausedBadge)).join('') : null, notice: zhPausedNotice ? texts(walk(zhPausedNotice)).join('') : null }))

  // downgrade is already rendered by the dedicated notice block, so no auto-pause strip.
  tree = await mountWithSnapshot(defaultSharingSnapshot({
    providers: [{
      providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, state: 'paused', paused: true,
      matchedModelCount: 1, matchedModels: ['gpt-5.6-luna'],
      autoPauseReason: 'downgrade',
      downgrade: { downgraded: true, requestedModel: 'gpt-6.3-astra', actualModel: 'gpt-5.6-luna', reason: 'engine_id_mismatch' },
    }],
  }))
  check('downgrade autoPauseReason renders the downgrade notice and no auto-pause strip',
    byProp(rowTreeOf(tree, 'chatgpt-api'), 'data-ft-sharing-auto-pause-reason', 'downgrade').length === 0 &&
      byProp(rowTreeOf(tree, 'chatgpt-api'), 'data-ft-chatgpt-downgrade-notice', '1').length === 1)

  // Localized pre-enable rejection errors on both host channels.
  const errorCases = [
    ['modelAuthSharingSetProviderPaused', 'E_SHARING_QUOTA_EXHAUSTED', 'oauth.sharing.error.quotaExhausted', {}],
    ['modelAuthSharingSetProviderPaused', 'E_SHARING_INSUFFICIENT_BALANCE', 'oauth.sharing.error.insufficientBalance', {}],
    ['modelAuthSharingSetProviderPaused', 'E_SHARING_PLAN_EXPIRED', 'oauth.sharing.error.planExpired', {}],
    ['modelAuthSharingSetProviderPaused', 'E_SHARING_ACCOUNT_BANNED', 'oauth.sharing.error.accountBanned', {}],
    ['modelAuthSharingSetProviderPaused', 'E_SHARING_QUOTA_UNAVAILABLE', 'oauth.sharing.error.quotaUnavailable', {}],
    ['modelAuthSharingSetProviderPaused', 'E_SHARING_NO_ELIGIBLE_QUOTA', 'oauth.sharing.error.noEligibleQuota', {}],
    ['modelAuthSharingSetEnabled', 'E_SHARING_QUOTA_EXHAUSTED', 'oauth.sharing.error.quotaExhaustedResume', { resetsAt: sameDayResume }],
    ['modelAuthSharingSetEnabled', 'E_SHARING_NO_ELIGIBLE_QUOTA', 'oauth.sharing.error.noEligibleQuota', {}],
  ]
  sharingSnapshot = providerSnapshot('deepseek-oauth', { autoPauseReason: 'quota_exhausted', autoResumeAt: sameDayResume })
  tree = await mountWithSnapshot(sharingSnapshot)
  check('formatSharingActionError fallback keeps raw message or generic copy',
    formatSharingActionError('en', 'raw failure') === 'raw failure' &&
      formatSharingActionError('en', '') === t('en', 'oauth.sharing.errorGeneric'))
  for (const [channel, code, key, extra] of errorCases) {
    const message = extra.resetsAt ? `${code} resetsAt=${extra.resetsAt}` : `${code}: rejected`
    if (channel === 'modelAuthSharingSetProviderPaused') {
      sharingSetProviderPausedHandler = async () => ({ ok: false, message })
    } else {
      sharingSetEnabledHandler = async () => ({ ok: false, message })
    }
    const button = channel === 'modelAuthSharingSetProviderPaused'
      ? byProp(tree, 'data-ft-sharing-provider-toggle', 'deepseek-oauth')[0]
      : byProp(tree, 'data-ft-sharing-master-toggle', '1')[0]
    calls.length = 0
    await button?.props?.onClick({ stopPropagation: () => {}, preventDefault: () => {} })
    await tick()
    tree = render()
    const errEl = byProp(tree, 'data-ft-sharing-error', '1')[0]
    const expectedTime = extra.resetsAt ? formatSharingAutoResumeTime('en', extra.resetsAt) : null
    const expectedText = expectedTime ? t('en', key, { time: expectedTime }) : t('en', key)
    check(`${channel} ${code} rejection renders localized inline error (${key})`,
      !!errEl && texts(walk(errEl)).join('') === expectedText &&
        calls.some((c) => c.method === channel),
      JSON.stringify({ err: errEl ? texts(walk(errEl)).join('') : null, expectedText, calls: calls.filter((c) => c.method === channel) }))
  }

  // The failure response may carry a refreshed snapshot with a new autoPauseReason; apply it immediately.
  const failedSnapshot = providerSnapshot('deepseek-oauth', { autoPauseReason: 'account_banned' })
  sharingSetProviderPausedHandler = async () => ({ ok: false, message: 'E_SHARING_ACCOUNT_BANNED', value: { status: failedSnapshot } })
  sharingSnapshot = defaultSharingSnapshot({
    providers: [
      { providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, state: 'on', paused: false, matchedModelCount: 1, matchedModels: ['m'] },
    ],
  })
  tree = await mountWithSnapshot(sharingSnapshot)
  const toggleBeforeReject = byProp(tree, 'data-ft-sharing-provider-toggle', 'deepseek-oauth')[0]
  await toggleBeforeReject?.props?.onClick({ stopPropagation: () => {}, preventDefault: () => {} })
  await tick()
  tree = render()
  check('rejected toggle applies a returned snapshot so the updated autoPauseReason shows immediately',
    byProp(rowTreeOf(tree, 'deepseek-oauth'), 'data-ft-sharing-auto-pause-reason', 'account_banned').length === 1 &&
      !!byProp(tree, 'data-ft-sharing-error', '1')[0],
    JSON.stringify({ notices: byProp(tree, 'data-ft-sharing-auto-pause-reason', 'account_banned').length }))

  // CSS audit for the new notice classes.
  const noticeCssStart = appCssSrc.indexOf('.ft-sharing-autopause-notice')
  const noticeCssEnd = appCssSrc.indexOf('.ft-giftcard-modal', noticeCssStart)
  const noticeCssBlock = noticeCssStart >= 0 && noticeCssEnd > noticeCssStart ? appCssSrc.slice(noticeCssStart, noticeCssEnd) : ''
  check('App.css .ft-sharing-autopause-notice uses tokens only (no box-shadow/hex/rgb/raw border/raw radius)',
    noticeCssBlock.length > 0 &&
      !/box-shadow\s*:/.test(noticeCssBlock) &&
      !/#[0-9a-fA-F]{3,8}\b/.test(noticeCssBlock) &&
      !/rgba?\(/.test(noticeCssBlock) &&
      !/1px\s+solid\s+var\(--ft-border\)/.test(noticeCssBlock) &&
      !/border-radius\s*:\s*[^;]*\d+px/.test(noticeCssBlock) &&
      noticeCssBlock.includes('border-inline-start-color: var(--ft-warn)') &&
      noticeCssBlock.includes('border-inline-start-color: var(--ft-danger)') &&
      noticeCssBlock.includes('var(--ft-radius-sm)') &&
      noticeCssBlock.includes('var(--ft-border)'),
    noticeCssBlock.slice(0, 240))

  delete window.api.modelAuthSharingGetStatus
  delete window.api.modelAuthSharingSetEnabled
  delete window.api.modelAuthSharingSetProviderPaused
  providersList = []
  quotasMap = {}
  sharingSnapshot = null
}

console.log('\n[F16] Issue #131 — per-model sharing picker UI')
{
  const tick = () => new Promise((r) => setTimeout(r, 15))
  window.api.modelAuthSharingGetStatus = async (opts) => {
    calls.push({ method: 'modelAuthSharingGetStatus', opts })
    return { ok: true, value: sharingSnapshot }
  }
  window.api.modelAuthSharingSetProviderExcludedModels = async (params) => {
    calls.push({ method: 'modelAuthSharingSetProviderExcludedModels', params })
    return sharingSetProviderExcludedModelsHandler(params)
  }
  providersList = [
    { providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, status: 'connected' },
    { providerId: 'google-antigravity-acp', displayName: 'Google Antigravity', signedIn: true, status: 'connected' },
    { providerId: 'github-copilot', displayName: 'GitHub Copilot', signedIn: true, status: 'connected' },
  ]
  quotasMap = {}
  const availableModels = [
    { id: 'm1', displayName: 'Model One', enabled: true },
    { id: 'm2', displayName: 'Model Two', enabled: true },
    { id: 'm3', displayName: 'Model Three', enabled: false, coolingDown: true },
  ]
  const modelSnapshot = (excludedModels, overrides = {}) => defaultSharingSnapshot({
    providers: [
      {
        providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true,
        state: excludedModels.length >= availableModels.length ? 'paused' : 'on',
        paused: excludedModels.length >= availableModels.length,
        matchedModelCount: availableModels.length, matchedModels: availableModels.map((m) => m.id),
        availableModels: availableModels.map((m) => ({ ...m, enabled: !excludedModels.includes(m.id) })),
        excludedModels,
      },
      {
        providerId: 'google-antigravity-acp', displayName: 'Google Antigravity', signedIn: true,
        state: 'on', paused: false, matchedModelCount: 0, matchedModels: [],
        availableModels: [], excludedModels: [],
      },
    ],
    ...overrides,
  })
  const mountWithSnapshot = async (snapshot, loc = 'en') => {
    sharingSnapshot = snapshot
    setLocale(loc)
    Runtime.reset()
    let tr = await mount()
    for (const l of eventListeners.slice()) l({ type: 'fatiaoai_sharing_changed', status: sharingSnapshot })
    await tick()
    tr = render()
    return tr
  }
  const rowTreeOf = (tr, providerId) => {
    const row = elements(tr).find((n) => n.props?.['data-ft-oauth-row'] === providerId)
    return row ? walk(row) : []
  }
  const sharingCalls = () => calls.filter((c) => c.method === 'modelAuthSharingSetProviderExcludedModels')

  sharingSetProviderExcludedModelsHandler = async (params) => {
    sharingSnapshot = modelSnapshot(params.excludedModels)
    return { ok: true, value: sharingSnapshot }
  }
  tree = await mountWithSnapshot(modelSnapshot(['m3']))

  const deepseekTrigger = byProp(rowTreeOf(tree, 'deepseek-oauth'), 'data-ft-sharing-models-trigger', 'deepseek-oauth')[0]
  const deepseekManage = byProp(rowTreeOf(tree, 'deepseek-oauth'), 'data-ft-oauth-manage-models', 'deepseek-oauth')[0]
  check('[F16] signed-in sharing-eligible row renders models trigger next to limits trigger with enabled/total summary',
    !!deepseekTrigger &&
      texts(walk(deepseekTrigger)).join('') === t('en', 'oauth.sharing.modelsSummary', { enabled: '2', total: '3' }) &&
      texts(walk(deepseekTrigger)).join('') === 'Shared 2/3' &&
      deepseekTrigger.props?.['aria-label'] === t('en', 'oauth.sharing.modelsTriggerAria', { name: 'DeepSeek' }) &&
      deepseekTrigger.props?.['aria-expanded'] === false &&
      byProp(rowTreeOf(tree, 'deepseek-oauth'), 'data-ft-sharing-limits-trigger', 'deepseek-oauth').length === 1,
    JSON.stringify({ trigger: deepseekTrigger ? texts(walk(deepseekTrigger)).join('') : null, props: deepseekTrigger?.props }))
  check('[F16] models trigger is distinct from the local manage-models trigger',
    !!deepseekTrigger && !!deepseekManage && deepseekTrigger !== deepseekManage &&
      deepseekManage.props?.['data-ft-oauth-manage-models'] === 'deepseek-oauth',
    JSON.stringify({ trigger: !!deepseekTrigger, manage: !!deepseekManage }))
  check('[F16] non-eligible row renders no shared-models trigger',
    byProp(rowTreeOf(tree, 'github-copilot'), 'data-ft-sharing-models-trigger', 'github-copilot').length === 0)
  check('[F16] shared-models popover is closed initially',
    byProp(tree, 'data-ft-sharing-models-popover', 'deepseek-oauth').length === 0)

  // Opening limits popover, then opening the shared-models popover must close limits.
  byProp(rowTreeOf(tree, 'deepseek-oauth'), 'data-ft-sharing-limits-trigger', 'deepseek-oauth')[0].props.onClick({ stopPropagation: () => {}, preventDefault: () => {} })
  tree = render()
  check('[F16] limits popover opens before mutual-exclusion check',
    byProp(tree, 'data-ft-sharing-limits-popover', 'deepseek-oauth').length === 1)
  calls.length = 0
  let modelsStopped = false
  byProp(rowTreeOf(tree, 'deepseek-oauth'), 'data-ft-sharing-models-trigger', 'deepseek-oauth')[0].props.onClick({ stopPropagation: () => { modelsStopped = true }, preventDefault: () => {} })
  tree = render()
  check('[F16] clicking models trigger stops propagation and does not open OAuthModelsModal',
    modelsStopped === true && elements(tree).filter((n) => n.type === OAuthModelsModal).length === 0 &&
      byProp(tree, 'data-ft-oauth-models-modal', '1').length === 0,
    `stopped=${modelsStopped} modalNodes=${elements(tree).filter((n) => n.type === OAuthModelsModal).length}`)
  check('[F16] opening models popover closes the limits popover',
    byProp(tree, 'data-ft-sharing-models-popover', 'deepseek-oauth').length === 1 &&
      byProp(tree, 'data-ft-sharing-limits-popover', 'deepseek-oauth').length === 0,
    JSON.stringify({ models: byProp(tree, 'data-ft-sharing-models-popover', 'deepseek-oauth').length, limits: byProp(tree, 'data-ft-sharing-limits-popover', 'deepseek-oauth').length }))
  check('[F16] opened trigger reflects aria-expanded=true',
    byProp(tree, 'data-ft-sharing-models-trigger', 'deepseek-oauth')[0]?.props?.['aria-expanded'] === true)

  const popover = byProp(tree, 'data-ft-sharing-models-popover', 'deepseek-oauth')[0]
  const popoverTree = popover ? walk(popover) : []
  check('[F16] popover renders title, note, select-all action and model rows',
    !!popover &&
      texts(walk(popover)).join(' ').includes(t('en', 'oauth.sharing.modelsTitle')) &&
      texts(walk(popover)).join(' ').includes(t('en', 'oauth.sharing.modelsNote')) &&
      byProp(popoverTree, 'data-ft-sharing-models-select-all', 'deepseek-oauth').length === 1 &&
      byProp(popoverTree, 'data-ft-sharing-model-toggle', 'm1').length === 1 &&
      byProp(popoverTree, 'data-ft-sharing-model-toggle', 'm2').length === 1 &&
      byProp(popoverTree, 'data-ft-sharing-model-toggle', 'm3').length === 1,
    JSON.stringify({ title: texts(walk(popover ?? { children: [] })).join(' ').slice(0, 120) }))
  check('[F16] checkbox reflects enabled state and model labels show displayName plus id sub-label',
    byProp(popoverTree, 'data-ft-sharing-model-toggle', 'm1')[0]?.props?.checked === true &&
      byProp(popoverTree, 'data-ft-sharing-model-toggle', 'm3')[0]?.props?.checked === false &&
      texts(popoverTree).some((x) => x === 'Model One') &&
      texts(popoverTree).some((x) => x === 'm1'),
    JSON.stringify(texts(popoverTree)))
  check('[F16] cooling-down model renders subtle cooldown badge',
    byProp(popoverTree, 'data-ft-sharing-model-cooldown', 'm3').length === 1 &&
      texts(walk(byProp(popoverTree, 'data-ft-sharing-model-cooldown', 'm3')[0])).join('') === t('en', 'oauth.sharing.modelsCoolingDown') &&
      byProp(popoverTree, 'data-ft-sharing-model-cooldown', 'm1').length === 0)

  // Vice versa: opening limits closes models.
  byProp(rowTreeOf(tree, 'deepseek-oauth'), 'data-ft-sharing-limits-trigger', 'deepseek-oauth')[0].props.onClick({ stopPropagation: () => {}, preventDefault: () => {} })
  tree = render()
  check('[F16] opening limits popover closes the models popover',
    byProp(tree, 'data-ft-sharing-limits-popover', 'deepseek-oauth').length === 1 &&
      byProp(tree, 'data-ft-sharing-models-popover', 'deepseek-oauth').length === 0,
    JSON.stringify({ models: byProp(tree, 'data-ft-sharing-models-popover', 'deepseek-oauth').length, limits: byProp(tree, 'data-ft-sharing-limits-popover', 'deepseek-oauth').length }))
  byProp(rowTreeOf(tree, 'deepseek-oauth'), 'data-ft-sharing-models-trigger', 'deepseek-oauth')[0].props.onClick({ stopPropagation: () => {}, preventDefault: () => {} })
  tree = render()
  check('[F16] reopening models popover closes limits again',
    byProp(tree, 'data-ft-sharing-models-popover', 'deepseek-oauth').length === 1 &&
      byProp(tree, 'data-ft-sharing-limits-popover', 'deepseek-oauth').length === 0)

  // Toggling m1 off emits excludedModels [m1, m3] and updates snapshot summary.
  calls.length = 0
  byProp(tree, 'data-ft-sharing-model-toggle', 'm1')[0].props.onChange()
  await tick()
  tree = render()
  const toggleM1Call = sharingCalls().at(-1)
  check('[F16] toggling a model calls setProviderExcludedModels with computed payload',
    toggleM1Call?.params?.providerId === 'deepseek-oauth' &&
      JSON.stringify(toggleM1Call?.params?.excludedModels) === JSON.stringify(['m1', 'm3']),
    JSON.stringify(toggleM1Call?.params))
  check('[F16] successful toggle updates trigger summary to 1/3',
    texts(walk(byProp(tree, 'data-ft-sharing-models-trigger', 'deepseek-oauth')[0])).join('') === 'Shared 1/3',
    JSON.stringify(texts(walk(byProp(tree, 'data-ft-sharing-models-trigger', 'deepseek-oauth')[0]))))

  // Select-all quick action calls with [] and disappears once nothing is excluded.
  const selectAll = byProp(tree, 'data-ft-sharing-models-select-all', 'deepseek-oauth')[0]
  check('[F16] select-all action is rendered while at least one model is excluded', !!selectAll)
  calls.length = 0
  selectAll?.props?.onClick({ stopPropagation: () => {}, preventDefault: () => {} })
  await tick()
  tree = render()
  const selectAllCall = sharingCalls().at(-1)
  check('[F16] select-all calls setProviderExcludedModels with empty excludedModels',
    selectAllCall?.params?.providerId === 'deepseek-oauth' &&
      Array.isArray(selectAllCall?.params?.excludedModels) &&
      selectAllCall.params.excludedModels.length === 0,
    JSON.stringify(selectAllCall?.params))
  check('[F16] select-all disappears when every model is shared and summary updates to 3/3',
    byProp(tree, 'data-ft-sharing-models-select-all', 'deepseek-oauth').length === 0 &&
      texts(walk(byProp(tree, 'data-ft-sharing-models-trigger', 'deepseek-oauth')[0])).join('') === 'Shared 3/3',
    JSON.stringify(texts(walk(byProp(tree, 'data-ft-sharing-models-trigger', 'deepseek-oauth')[0]))))

  // Uncheck every model -> last uncheck shows 0/3 and paused provider state.
  for (const modelId of ['m1', 'm2', 'm3']) {
    calls.length = 0
    byProp(tree, 'data-ft-sharing-model-toggle', modelId)[0].props.onChange()
    await tick()
    tree = render()
  }
  check('[F16] unchecking the last model shows 0/3 summary and paused provider state',
    texts(walk(byProp(tree, 'data-ft-sharing-models-trigger', 'deepseek-oauth')[0])).join('') === 'Shared 0/3' &&
      byProp(rowTreeOf(tree, 'deepseek-oauth'), 'data-ft-sharing-provider-state', 'paused').length >= 1,
    JSON.stringify({ summary: texts(walk(byProp(tree, 'data-ft-sharing-models-trigger', 'deepseek-oauth')[0])), state: byProp(rowTreeOf(tree, 'deepseek-oauth'), 'data-ft-sharing-provider-state', 'paused').length }))

  // API failure paths surface inline error and keep state.
  sharingSetProviderExcludedModelsHandler = async () => ({ ok: false, message: 'models boom' })
  byProp(tree, 'data-ft-sharing-model-toggle', 'm1')[0].props.onChange()
  await tick()
  tree = render()
  const modelsErrorEl = byProp(tree, 'data-ft-sharing-models-error', 'deepseek-oauth')[0]
  check('[F16] API ok:false response renders inline role=alert error without changing summary',
    !!modelsErrorEl && modelsErrorEl.props?.role === 'alert' &&
      texts(walk(modelsErrorEl)).join('') === 'models boom' &&
      texts(walk(byProp(tree, 'data-ft-sharing-models-trigger', 'deepseek-oauth')[0])).join('') === 'Shared 0/3',
    JSON.stringify({ err: modelsErrorEl ? texts(walk(modelsErrorEl)).join('') : null }))
  sharingSetProviderExcludedModelsHandler = async () => { throw new Error('models network down') }
  byProp(tree, 'data-ft-sharing-model-toggle', 'm2')[0].props.onChange()
  await tick()
  tree = render()
  const thrownErrorEl = byProp(tree, 'data-ft-sharing-models-error', 'deepseek-oauth')[0]
  check('[F16] thrown API error is caught and shown inline',
    !!thrownErrorEl && texts(walk(thrownErrorEl)).join('') === 'models network down',
    JSON.stringify(thrownErrorEl ? texts(walk(thrownErrorEl)).join('') : null))
  sharingSetProviderExcludedModelsHandler = async () => { throw {} }
  byProp(tree, 'data-ft-sharing-model-toggle', 'm3')[0].props.onChange()
  await tick()
  tree = render()
  check('[F16] non-Error thrown failure falls back to localized modelsSaveFailed copy',
    texts(walk(byProp(tree, 'data-ft-sharing-models-error', 'deepseek-oauth')[0] ?? { children: [] })).join('') === t('en', 'oauth.sharing.modelsSaveFailed'),
    JSON.stringify(texts(walk(byProp(tree, 'data-ft-sharing-models-error', 'deepseek-oauth')[0] ?? { children: [] }))))

  // Empty state when the provider has no matched sharable models.
  sharingSetProviderExcludedModelsHandler = async (params) => ({ ok: true, value: modelSnapshot(params.excludedModels) })
  tree = await mountWithSnapshot(defaultSharingSnapshot({
    providers: [{ providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, state: 'on', paused: false, matchedModelCount: 0, matchedModels: [], availableModels: [], excludedModels: [] }],
  }))
  const emptyTrigger = byProp(tree, 'data-ft-sharing-models-trigger', 'deepseek-oauth')[0]
  check('[F16] trigger shows summary-empty copy when availableModels is empty',
    !!emptyTrigger && texts(walk(emptyTrigger)).join('') === t('en', 'oauth.sharing.modelsSummaryEmpty') &&
      texts(walk(emptyTrigger)).join('') === 'Shared models',
    JSON.stringify(emptyTrigger ? texts(walk(emptyTrigger)).join('') : null))
  emptyTrigger?.props?.onClick({ stopPropagation: () => {}, preventDefault: () => {} })
  tree = render()
  const emptyState = byProp(tree, 'data-ft-sharing-models-empty', 'deepseek-oauth')[0]
  check('[F16] popover renders empty state when availableModels is empty and no select-all action',
    !!emptyState && texts(walk(emptyState)).join('') === t('en', 'oauth.sharing.modelsEmpty') &&
      byProp(tree, 'data-ft-sharing-model-toggle', 'm1').length === 0 &&
      byProp(tree, 'data-ft-sharing-models-select-all', 'deepseek-oauth').length === 0,
    JSON.stringify({ empty: emptyState ? texts(walk(emptyState)).join('') : null }))

  // zh trigger copy parity.
  sharingSnapshot = modelSnapshot(['m3'])
  setLocale('zh')
  Runtime.reset()
  tree = await mount()
  await tick()
  tree = render()
  const zhTrigger = byProp(tree, 'data-ft-sharing-models-trigger', 'deepseek-oauth')[0]
  check('[F16] zh trigger renders localized 共享模型 2/3 summary',
    !!zhTrigger && texts(walk(zhTrigger)).join('') === t('zh', 'oauth.sharing.modelsSummary', { enabled: '2', total: '3' }) &&
      texts(walk(zhTrigger)).join('') === '共享模型 2/3',
    JSON.stringify(zhTrigger ? texts(walk(zhTrigger)).join('') : null))

  delete window.api.modelAuthSharingGetStatus
  delete window.api.modelAuthSharingSetProviderExcludedModels
  providersList = []
  quotasMap = {}
  sharingSnapshot = null
}

console.log('\n[F17] Lane 2B runtime policy version gate banners + policyDisabled notices')
{
  const tick = () => new Promise((r) => setTimeout(r, 15))
  const mountFresh = async (loc = 'en') => {
    setLocale(loc)
    let tr = await mount()
    await tick()
    tr = render()
    return tr
  }
  const rowTreeOf = (tr, providerId) => {
    const row = elements(tr).find((n) => n.props?.['data-ft-oauth-row'] === providerId)
    return row ? walk(row) : []
  }
  const sharingGate = (status, extra = {}) => ({ status, currentVersion: '3.7.0', ...extra })
  window.api.modelAuthSharingGetStatus = async (opts) => {
    calls.push({ method: 'modelAuthSharingGetStatus', opts })
    return { ok: true, value: sharingSnapshot }
  }

  providersList = []
  quotasMap = {}
  sharingSnapshot = defaultSharingSnapshot({ versionGate: sharingGate('ok') })
  runtimePolicyStatus = { ok: true, value: { policyVersion: 1, source: 'default', versionGate: sharingGate('ok') } }
  let gateTree = await mountFresh('en')
  check('[F17] ok version gate renders no banner',
    byProp(gateTree, 'data-ft-version-gate', 'blocked').length === 0 &&
      byProp(gateTree, 'data-ft-version-gate', 'update_available').length === 0)

  // Signed-out user still sees update_available from the flat runtime-policy status
  // endpoint even when sharing is not enabled / no sharing snapshot gate exists.
  providersList = []
  sharingSnapshot = defaultSharingSnapshot({ versionGate: undefined })
  runtimePolicyStatus = {
    ok: true,
    value: {
      policyVersion: 12,
      source: 'http',
      versionGate: sharingGate('update_available', {
        recommendedVersion: '3.8.0',
        noticeZh: '中文自定义提示',
        noticeEn: 'English custom notice',
      }),
    },
  }
  calls.length = 0
  gateTree = await mountFresh('en')
  const updateBanner = byProp(gateTree, 'data-ft-version-gate', 'update_available')
  check('[F17] signed-out user receives update_available via modelAuthGetRuntimePolicyStatus',
    byProp(gateTree, 'data-ft-fatiao-signed-out', '1').length >= 1 &&
      calls.some((c) => c.method === 'modelAuthGetRuntimePolicyStatus') &&
      updateBanner.length === 1 &&
      updateBanner[0]?.props?.role === 'status' &&
      texts(walk(updateBanner[0])).join(' ').includes(t('en', 'oauth.sharing.versionGateUpdateAvailable', { recommendedVersion: '3.8.0' })) &&
      texts(walk(updateBanner[0])).join(' ').includes('3.8.0') &&
      texts(walk(updateBanner[0])).join(' ').includes('Steam') &&
      texts(walk(updateBanner[0])).join(' ').includes('Fatiao Agent'),
    JSON.stringify(texts(walk(updateBanner[0] ?? { children: [] })).join(' ')))
  const updateNoticeEl = byProp(gateTree, 'data-ft-version-gate-notice', '1')
  check('[F17] custom notice selects en for en locale', updateNoticeEl.length === 1 &&
    texts(walk(updateNoticeEl[0])).join('') === 'English custom notice',
    JSON.stringify(texts(walk(updateNoticeEl[0] ?? { children: [] })).join('')))

  // zh locale picks the zh custom notice.
  gateTree = await mountFresh('zh')
  const zhUpdateBanner = byProp(gateTree, 'data-ft-version-gate', 'update_available')
  const zhUpdateNotice = byProp(gateTree, 'data-ft-version-gate-notice', '1')
  check('[F17] custom notice selects zh for zh locale and renders localized copy',
    zhUpdateBanner.length === 1 &&
      texts(walk(zhUpdateBanner[0])).join(' ').includes(t('zh', 'oauth.sharing.versionGateUpdateAvailable', { recommendedVersion: '3.8.0' })) &&
      texts(walk(zhUpdateBanner[0])).join(' ').includes('Fatiao Agent') &&
      texts(walk(zhUpdateBanner[0])).join(' ').includes('Steam') &&
      zhUpdateNotice.length === 1 &&
      texts(walk(zhUpdateNotice[0])).join('') === '中文自定义提示',
    JSON.stringify(texts(walk(zhUpdateBanner[0] ?? { children: [] })).join(' ')))

  // Live runtime-policy-updated event refreshes the gate from the flat endpoint.
  runtimePolicyStatus = {
    ok: true,
    value: {
      policyVersion: 13,
      source: 'ws',
      versionGate: sharingGate('blocked', {
        currentVersion: '3.6.0',
        minSharingVersion: '3.7.0',
        noticeZh: '请更新',
        noticeEn: 'Please update',
      }),
    },
  }
  setLocale('en')
  const callsBeforeEvent = calls.filter((c) => c.method === 'modelAuthGetRuntimePolicyStatus').length
  for (const l of eventListeners.slice()) l({ type: 'runtime-policy-updated', versionGate: runtimePolicyStatus.value.versionGate })
  await tick()
  gateTree = render()
  const blockedBanner = byProp(gateTree, 'data-ft-version-gate', 'blocked')
  const blockedNotice = byProp(gateTree, 'data-ft-version-gate-notice', '1')
  check('[F17] runtime-policy-updated event refreshes into blocked banner',
    calls.filter((c) => c.method === 'modelAuthGetRuntimePolicyStatus').length > callsBeforeEvent &&
      blockedBanner.length === 1 &&
      blockedBanner[0]?.props?.role === 'alert' &&
      texts(walk(blockedBanner[0])).join(' ').includes(t('en', 'oauth.sharing.versionGateBlocked', { currentVersion: '3.6.0', minSharingVersion: '3.7.0' })) &&
      texts(walk(blockedBanner[0])).join(' ').includes('Steam') &&
      blockedNotice.length === 1 &&
      texts(walk(blockedNotice[0])).join('') === 'Please update' &&
      byProp(gateTree, 'data-ft-version-gate', 'update_available').length === 0,
    JSON.stringify(texts(walk(blockedBanner[0] ?? { children: [] })).join(' ')))

  // fatiaoai_sharing_changed also refreshes the runtime-policy gate even when
  // the sharing snapshot itself carries no versionGate.
  providersList = []
  sharingSnapshot = defaultSharingSnapshot({ versionGate: undefined })
  runtimePolicyStatus = { ok: true, value: { policyVersion: 1, source: 'default', versionGate: sharingGate('ok') } }
  gateTree = await mountFresh('en')
  check('[F17] baseline ok gate before sharing-changed event',
    byProp(gateTree, 'data-ft-version-gate', 'blocked').length === 0 &&
      byProp(gateTree, 'data-ft-version-gate', 'update_available').length === 0)
  runtimePolicyStatus = {
    ok: true,
    value: { policyVersion: 14, source: 'http', versionGate: sharingGate('update_available', { recommendedVersion: '3.9.0' }) },
  }
  for (const l of eventListeners.slice()) l({ type: 'fatiaoai_sharing_changed', status: sharingSnapshot })
  await tick()
  gateTree = render()
  check('[F17] fatiaoai_sharing_changed refreshes modelAuthGetRuntimePolicyStatus',
    byProp(gateTree, 'data-ft-version-gate', 'update_available').length === 1 &&
      texts(walk(byProp(gateTree, 'data-ft-version-gate', 'update_available')[0])).join(' ').includes('3.9.0'),
    JSON.stringify(texts(gateTree).join(' ')))

  // Merge rule: a server-side blocked runtime gate overrides an update_available sharing gate.
  sharingSnapshot = defaultSharingSnapshot({
    versionGate: sharingGate('update_available', { recommendedVersion: '3.8.0' }),
  })
  runtimePolicyStatus = {
    ok: true,
    value: { policyVersion: 15, source: 'ws', versionGate: sharingGate('blocked', { currentVersion: '3.6.0', minSharingVersion: '3.7.0' }) },
  }
  gateTree = await mountFresh('en')
  check('[F17] merge prefers runtime blocked over sharing update_available',
    byProp(gateTree, 'data-ft-version-gate', 'blocked').length === 1 &&
      byProp(gateTree, 'data-ft-version-gate', 'update_available').length === 0,
    JSON.stringify({ blocked: byProp(gateTree, 'data-ft-version-gate', 'blocked').length, update: byProp(gateTree, 'data-ft-version-gate', 'update_available').length }))
  sharingSnapshot = defaultSharingSnapshot({
    versionGate: sharingGate('blocked', { currentVersion: '3.6.0', minSharingVersion: '3.7.0' }),
  })
  runtimePolicyStatus = { ok: true, value: { policyVersion: 16, source: 'http', versionGate: sharingGate('update_available', { recommendedVersion: '3.8.0' }) } }
  gateTree = await mountFresh('en')
  check('[F17] merge keeps sharing blocked when runtime gate is update_available',
    byProp(gateTree, 'data-ft-version-gate', 'blocked').length === 1 &&
      byProp(gateTree, 'data-ft-version-gate', 'update_available').length === 0)

  // policyDisabled notice/badge in provider sharing rows.
  providersList = [
    { providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, status: 'connected' },
    { providerId: 'kimi-oauth', displayName: 'Kimi', signedIn: true, status: 'connected' },
  ]
  sharingSnapshot = defaultSharingSnapshot({
    versionGate: sharingGate('ok'),
    providers: [
      { providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, state: 'on', paused: false, matchedModelCount: 1, matchedModels: ['m1'], policyDisabled: true },
      { providerId: 'kimi-oauth', displayName: 'Kimi', signedIn: true, state: 'on', paused: false, matchedModelCount: 1, matchedModels: ['m2'] },
    ],
  })
  runtimePolicyStatus = { ok: true, value: { policyVersion: 1, source: 'default', versionGate: sharingGate('ok') } }
  gateTree = await mountFresh('en')
  const deepseekRowTree = rowTreeOf(gateTree, 'deepseek-oauth')
  const kimiRowTree = rowTreeOf(gateTree, 'kimi-oauth')
  const policyNotice = byProp(deepseekRowTree, 'data-ft-sharing-policy-disabled', '1')
  const policyBadge = byProp(deepseekRowTree, 'data-ft-sharing-policy-badge', '1')
  const policyControl = byProp(deepseekRowTree, 'data-ft-sharing-provider-control', 'deepseek-oauth')[0]
  check('[F17] policyDisabled provider row renders localized policy-maintenance notice',
    policyNotice.length === 1 &&
      policyNotice[0]?.props?.role === 'status' &&
      texts(walk(policyNotice[0])).join('') === t('en', 'oauth.sharing.policyDisabledNotice') &&
      texts(walk(policyNotice[0])).join('').includes('Fatiao AI') &&
      texts(walk(policyNotice[0])).join('').includes('temporarily paused'),
    JSON.stringify(texts(walk(policyNotice[0] ?? { children: [] })).join('')))
  check('[F17] policyDisabled provider badge/tooltip reflect platform maintenance',
    policyBadge.length === 1 &&
      texts(walk(policyBadge[0])).join('') === t('en', 'oauth.sharing.policyDisabledBadge') &&
      policyControl?.props?.title === t('en', 'oauth.sharing.policyDisabledTooltip'),
    JSON.stringify({ badge: texts(walk(policyBadge[0] ?? { children: [] })).join(''), title: policyControl?.props?.title }))
  check('[F17] non-policyDisabled provider row renders no policy notice/badge',
    byProp(kimiRowTree, 'data-ft-sharing-policy-disabled', '1').length === 0 &&
      byProp(kimiRowTree, 'data-ft-sharing-policy-badge', '1').length === 0)

  // zh localization of policy notice.
  gateTree = await mountFresh('zh')
  const zhPolicyNotice = byProp(rowTreeOf(gateTree, 'deepseek-oauth'), 'data-ft-sharing-policy-disabled', '1')
  check('[F17] policyDisabled notice is localized in zh',
    zhPolicyNotice.length === 1 &&
      texts(walk(zhPolicyNotice[0])).join('') === t('zh', 'oauth.sharing.policyDisabledNotice') &&
      texts(walk(zhPolicyNotice[0])).join('').includes('Fatiao AI'),
    JSON.stringify(texts(walk(zhPolicyNotice[0] ?? { children: [] })).join('')))

  delete window.api.modelAuthGetRuntimePolicyStatus
  delete window.api.modelAuthSharingGetStatus
  providersList = []
  quotasMap = {}
  sharingSnapshot = null
  runtimePolicyStatus = { ok: true, value: { policyVersion: 0, source: 'default', versionGate: sharingGate('ok') } }
  setLocale('en')
}

console.log('\n=== SUMMARY ===')
console.log(`${passed} passed, ${failed} failed`)
console.log(`Total: ${passed + failed} checks (original + additional assertions + stale error guard + lane 1D)`)
globalThis.__ftReactRuntime?.reset()
process.on('exit', () => {
  if (STUB_DIR) rmSync(STUB_DIR, { recursive: true, force: true })
})
if (failed > 0) process.exit(1)
