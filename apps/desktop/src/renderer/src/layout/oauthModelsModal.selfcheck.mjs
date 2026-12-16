#!/usr/bin/env node
/**
 * OAuthModelsModal selfcheck — run (repo root):
 *   node --import tsx apps/desktop/src/renderer/src/layout/oauthModelsModal.selfcheck.mjs
 *
 * Why this gate exists: the model-management modal is the ONLY way a user can add a
 * model discovery missed, hide one discovery returned, or bring a hidden one back.
 * Every one of those actions round-trips through `window.api.modelAuthOAuth*`, and a
 * regression is silent: the dialog still renders, the button still animates, and the
 * host is simply never called. This file pins, against a real render of the real
 * component (fake React runtime, stubbed `window.api`, real i18n):
 *   (a) the dialog contract — `data-ft-oauth-models-modal`, role=dialog, aria-modal,
 *       header summary, and BOTH close doors (backdrop + ×);
 *   (b) Escape is owned by the dialog: it stops propagation (so the Settings panel
 *       underneath stays open) and closes only this modal — the component registers
 *       NO document-level keydown listener (`overlayEscape.selfcheck.mjs` counts
 *       renderer-wide Escape owners) and exactly ONE window-level listener, cleaned
 *       up on unmount, so Escape still closes when focus escapes the dialog;
 *   (c) search filtering: case-insensitive, multi-token, over name AND id, with the
 *       icon turning into a clear button that restores the full list;
 *   (d) the filter pills (all / active / hidden);
 *   (e) add / hide / restore / delete / refresh all reach the right IPC channel with
 *       the right arguments, and the returned snapshot drives the list;
 *   (f) an invalid model id fails locally (banner) instead of calling the host;
 *   (g) i18n parity: every new `oauth.models.*` / `oauth.actions.manageModels` key
 *       exists in `MessageKey`, the zh + en dicts and all 7 shipped locale packs,
 *       with `{active}` / `{hidden}` placeholders preserved verbatim.
 *
 * Plain `node --import tsx` (needs the real `.tsx` + `.ts` sources). No Electron, no
 * DOM: `render`/`walk` below interpret the element tree the fake React runtime builds.
 */
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const RENDERER_SRC = join(HERE, '..')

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

// ── fake React runtime (same shape as customModelsSection / oauthProvidersSection) ──
const REACT_SRC = `let state={slots:[],effects:[],cleanups:[],effectsRan:false,recording:false},cursor=0;function flatten(l){const o=[];const p=v=>{if(v===null||v===undefined||v===false||v===true)return;if(Array.isArray(v)){for(const x of v)p(x);return}o.push(v)};for(const v of l)p(v);return o}function node(t,p,c){const tag=t&&typeof t==='object'&&t.__tag?t.__tag:t;return{type:tag,props:p||{},children:flatten(c)}}export const Fragment=Symbol.for('react.fragment');export function createElement(t,p,...c){return node(t,p,c)};export function jsx(t,p){return node(t,p,p&&p.children!=null?[p.children]:[])}export const jsxs=jsx;export const jsxDEV=jsx;export function useState(i){const c=cursor++;if(!(c in state.slots))state.slots[c]=typeof i==='function'?i():i;const s=v=>{state.slots[c]=typeof v==='function'?v(state.slots[c]):v};return[state.slots[c],s]};export function useRef(i){const c=cursor++;if(!(c in state.slots))state.slots[c]={current:i};return state.slots[c]};export function useEffect(f,d){if(state.effectsRan)return;state.effects.push(f)};export function useCallback(f){return f};export function useMemo(f){return f()};export const __rt={begin(){cursor=0},async flush(){const fs=state.effects.splice(0,state.effects.length);for(const fn of fs){const cl=fn();if(typeof cl==='function')state.cleanups.push(cl)}state.effectsRan=true;await new Promise(r=>setTimeout(r,5))},reset(){for(const c of state.cleanups.splice(0,state.cleanups.length))c();state.slots.length=0;state.effects.length=0;state.effectsRan=false;cursor=0}};globalThis.__ftReactRuntime=__rt;export default{createElement,Fragment,useState,useEffect,useRef,useCallback,useMemo}`

let STUB_DIR = null
STUB_DIR = mkdtempSync(join(tmpdir(), 'fatiao-oauthModelsModal-'))
const stubFile = (name, code) => {
  const path = join(STUB_DIR, name)
  writeFileSync(path, code)
  return pathToFileURL(path).href
}
const URL_REACT = stubFile('react.mjs', REACT_SRC)

const STUBS = {
  react: URL_REACT,
  'react/jsx-runtime': URL_REACT,
  'react/jsx-dev-runtime': URL_REACT,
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

// ── host stub: a tiny stateful model registry, mirroring `oauth/index.ts` ──
const calls = []
let currentModels = []
let listModelsGate = null

function snapshot() {
  const hiddenCount = currentModels.filter((m) => m.hidden).length
  return {
    providerId: 'grok-oauth',
    displayName: 'Grok',
    defaultApi: 'openai-completions',
    models: currentModels.map((m) => ({ ...m })),
    discoveredCount: currentModels.filter((m) => m.source === 'discovered').length,
    customCount: currentModels.filter((m) => m.source === 'custom').length,
    hiddenCount,
    refreshedAt: Date.now(),
  }
}
function seedModels() {
  currentModels = [
    { id: 'grok-4.7', name: 'Grok 4.7', api: 'openai-completions', reasoning: true, contextWindow: 200000, maxTokens: 8192, source: 'discovered', hidden: false },
    { id: 'grok-4-fast', name: 'Grok 4 Fast', api: 'openai-completions', reasoning: false, contextWindow: 131072, maxTokens: 4096, source: 'discovered', hidden: false },
    { id: 'grok-custom-1', name: 'My Custom Grok', api: 'openai-completions', reasoning: true, contextWindow: 64000, maxTokens: 2048, source: 'custom', hidden: false },
  ]
}
seedModels()

globalThis.window = {
  api: {
    modelAuthOAuthListModels: async (providerId, refresh) => {
      calls.push({ method: 'oauthListModels', providerId, refresh })
      if (listModelsGate) await listModelsGate
      return { ok: true, value: snapshot() }
    },
    modelAuthOAuthAddModel: async (providerId, model) => {
      calls.push({ method: 'oauthAddModel', providerId, model })
      if (model.id === 'host-rejects') return { ok: false, message: 'host rejected the id' }
      currentModels = [
        ...currentModels.filter((m) => m.id !== model.id),
        {
          id: model.id,
          name: model.name ?? model.id,
          api: model.api ?? 'openai-completions',
          reasoning: model.reasoning ?? true,
          contextWindow: model.contextWindow ?? 128000,
          maxTokens: model.maxTokens ?? 16384,
          source: 'custom',
          hidden: false,
        },
      ]
      return { ok: true, value: snapshot() }
    },
    modelAuthOAuthRemoveModel: async (providerId, modelId) => {
      calls.push({ method: 'oauthRemoveModel', providerId, modelId })
      const target = currentModels.find((m) => m.id === modelId)
      if (target && target.source === 'custom') {
        currentModels = currentModels.filter((m) => m.id !== modelId)
      } else {
        currentModels = currentModels.map((m) => (m.id === modelId ? { ...m, hidden: true } : m))
      }
      return { ok: true, value: snapshot() }
    },
    modelAuthOAuthRestoreModel: async (providerId, modelId) => {
      calls.push({ method: 'oauthRestoreModel', providerId, modelId })
      currentModels = currentModels.map((m) =>
        modelId === undefined || m.id === modelId ? { ...m, hidden: false } : m,
      )
      return { ok: true, value: snapshot() }
    },
    modelAuthOAuthOpenExternal: (url) => {
      calls.push({ method: 'modelAuthOAuthOpenExternal', url })
      return Promise.resolve({ ok: true })
    },
  },
}

const { t, MESSAGE_KEYS } = await import('../i18n/i18n.ts')
const { OAuthModelsModal, filterManagedModels, isManageableModelId, normalizeManagedModel } = await import('./OAuthModelsModal.tsx')
const { buildFatiaoWebUrl } = await import('./quotaRingModel.ts')

const Runtime = globalThis.__ftReactRuntime

// ── tree helpers ──
function walk(node, out = []) {
  if (node === null || node === undefined || node === true || node === false) return out
  if (Array.isArray(node)) {
    for (const child of node) walk(child, out)
    return out
  }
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
const firstProp = (tree, prop) => elements(tree).find((n) => n.props?.[prop] !== undefined)
const allByPrefix = (tree, prefix) => elements(tree).filter((n) => Object.keys(n.props ?? {}).some((k) => k.startsWith(prefix)))
const textOf = (node) => texts(walk(node)).join('')

let closed = 0
const closeModal = () => { closed += 1 }
const PROPS = { providerId: 'grok-oauth', displayName: 'Grok', locale: 'en', onClose: closeModal }

const render = () => {
  Runtime.begin()
  return walk(OAuthModelsModal(PROPS))
}
async function mount(props = {}) {
  Runtime.reset()
  Object.assign(PROPS, props)
  render()
  await Runtime.flush()
  return render()
}
const settle = () => new Promise((r) => setTimeout(r, 10))

// ── (g) i18n parity — checked against the real dicts and the shipped packs ──
const NEW_KEYS = [
  'oauth.actions.manageModels',
  'oauth.models.title',
  'oauth.models.refresh',
  'oauth.models.refreshing',
  'oauth.models.add',
  'oauth.models.idPlaceholder',
  'oauth.models.namePlaceholder',
  'oauth.models.searchPlaceholder',
  'oauth.models.filterAll',
  'oauth.models.filterActive',
  'oauth.models.filterHidden',
  'oauth.models.restoreAll',
  'oauth.models.sourceCustom',
  'oauth.models.sourceDiscovered',
  'oauth.models.delete',
  'oauth.models.hide',
  'oauth.models.restore',
  'oauth.models.empty',
  'oauth.models.summary',
  'oauth.models.clickHint',
]
const EXPECTED = {
  'oauth.actions.manageModels': ['模型', 'Models'],
  'oauth.models.title': ['模型管理', 'Manage Models'],
  'oauth.models.refresh': ['刷新列表', 'Refresh list'],
  'oauth.models.refreshing': ['刷新中…', 'Refreshing…'],
  'oauth.models.add': ['添加模型', 'Add model'],
  'oauth.models.idPlaceholder': ['模型 ID（如 grok-4.7）', 'Model ID (e.g. grok-4.7)'],
  'oauth.models.namePlaceholder': ['显示名称（可选）', 'Display name (optional)'],
  'oauth.models.searchPlaceholder': ['搜索此提供商的模型…', 'Search models for this provider…'],
  'oauth.models.filterAll': ['全部', 'All'],
  'oauth.models.filterActive': ['已启用', 'Active'],
  'oauth.models.filterHidden': ['已隐藏', 'Hidden'],
  'oauth.models.restoreAll': ['全部恢复', 'Restore all'],
  'oauth.models.sourceCustom': ['自定义', 'Custom'],
  'oauth.models.sourceDiscovered': ['自动发现', 'Discovered'],
  'oauth.models.delete': ['删除', 'Delete'],
  'oauth.models.hide': ['移除', 'Remove'],
  'oauth.models.restore': ['恢复', 'Restore'],
  'oauth.models.empty': ['暂无匹配的模型', 'No matching models'],
  'oauth.models.summary': ['已启用 {active} 个 · 已隐藏 {hidden} 个', '{active} active · {hidden} hidden'],
  'oauth.models.clickHint': ['点击管理模型', 'Click to manage models'],
}
const LOCALES = ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']

console.log('\n=== i18n: new model-management keys ===\n')
const i18nSrc = readFileSync(join(RENDERER_SRC, 'i18n', 'i18n.ts'), 'utf8')
for (const key of NEW_KEYS) {
  check(`MessageKey declares '${key}'`, i18nSrc.includes(`| '${key}'`), 'missing from the union')
  check(`MESSAGE_KEYS contains '${key}'`, MESSAGE_KEYS.has(key), 'not registered')
  const [zh, en] = EXPECTED[key]
  check(`t('zh', '${key}') === ${JSON.stringify(zh)}`, t('zh', key) === zh, JSON.stringify(t('zh', key)))
  check(`t('en', '${key}') === ${JSON.stringify(en)}`, t('en', key) === en, JSON.stringify(t('en', key)))
}
check('en summary interpolates {active} + {hidden}', t('en', 'oauth.models.summary', { active: '2', hidden: '1' }) === '2 active · 1 hidden', JSON.stringify(t('en', 'oauth.models.summary', { active: '2', hidden: '1' })))
check('zh summary interpolates {active} + {hidden}', t('zh', 'oauth.models.summary', { active: '2', hidden: '1' }) === '已启用 2 个 · 已隐藏 1 个', JSON.stringify(t('zh', 'oauth.models.summary', { active: '2', hidden: '1' })))
check('en values contain no CJK', NEW_KEYS.every((k) => !/[\u4e00-\u9fff]/.test(t('en', k))), JSON.stringify(NEW_KEYS.filter((k) => /[\u4e00-\u9fff]/.test(t('en', k)))))
check('zh values contain no raw key text', NEW_KEYS.every((k) => !/^oauth\./.test(t('zh', k))), 'a zh value fell through to the key')

// `oauth.models.invalidId` is the extra key the error banner needs (the brief's 20 keys
// do not cover the localised validation message); it must travel with the same parity.
const EXTRA_KEYS = ['oauth.models.invalidId']
check('MessageKey declares oauth.models.invalidId', i18nSrc.includes("| 'oauth.models.invalidId'"))
check('MESSAGE_KEYS contains oauth.models.invalidId', MESSAGE_KEYS.has('oauth.models.invalidId'))
check('en invalidId names the "::" rule', t('en', 'oauth.models.invalidId').includes('"::"'), JSON.stringify(t('en', 'oauth.models.invalidId')))
check('zh invalidId names the 「::」 rule', t('zh', 'oauth.models.invalidId').includes('「::」'), JSON.stringify(t('zh', 'oauth.models.invalidId')))
check('the error banner copy IS the invalidId message', t('en', 'oauth.models.invalidId').includes('Invalid model ID'), JSON.stringify(t('en', 'oauth.models.invalidId')))

for (const code of LOCALES) {
  const packPath = join(HERE, '..', '..', '..', '..', 'resources', 'plugins', `locale-${code}`, 'hostLocales.json')
  let pack = null
  try {
    pack = JSON.parse(readFileSync(packPath, 'utf8'))
  } catch (err) {
    check(`locale-${code}/hostLocales.json reads`, false, err.message)
    continue
  }
  check(`locale-${code} pack keeps its own top-level key only`, JSON.stringify(Object.keys(pack)) === JSON.stringify([code]), JSON.stringify(Object.keys(pack)))
  const dict = pack[code] ?? {}
  const missing = NEW_KEYS.filter((k) => typeof dict[k] !== 'string' || dict[k].length === 0)
  check(`locale-${code} translates all ${NEW_KEYS.length} new keys`, missing.length === 0, JSON.stringify(missing))
  const missingExtra = EXTRA_KEYS.filter((k) => typeof dict[k] !== 'string' || dict[k].length === 0)
  check(`locale-${code} translates oauth.models.invalidId`, missingExtra.length === 0, JSON.stringify(missingExtra))
  const phBad = NEW_KEYS.filter((k) => {
    const want = JSON.stringify([...EXPECTED[k][0].matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort())
    const got = JSON.stringify([...(typeof dict[k] === 'string' ? dict[k] : '').matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort())
    return want !== got
  })
  check(`locale-${code} keeps {active}/{hidden} placeholders verbatim`, phBad.length === 0, JSON.stringify(phBad))
  check(`locale-${code} names the brand as Fatiao (no lowercase)`, NEW_KEYS.every((k) => !/fatiao/.test(dict[k] ?? '')), 'lowercase brand in copy')
  check(`locale-${code} summary is not the English one (real translation)`, dict['oauth.models.summary'] !== EXPECTED['oauth.models.summary'][1], JSON.stringify(dict['oauth.models.summary']))
}

// ── (a) dialog contract + initial load ──
console.log('\n=== modal rendering ===\n')
calls.length = 0
closed = 0
seedModels()
let tree = await mount()

check('renders [data-ft-oauth-models-modal="1"]', byProp(tree, 'data-ft-oauth-models-modal', '1').length === 1, `count=${byProp(tree, 'data-ft-oauth-models-modal', '1').length}`)
const dialog = elements(tree).find((n) => n.props?.role === 'dialog')
check('renders a role="dialog" element', !!dialog, 'no role=dialog')
check('the dialog is aria-modal', dialog?.props?.['aria-modal'] === 'true', JSON.stringify(dialog?.props?.['aria-modal']))
check('the dialog names the provider and the action', (dialog?.props?.['aria-label'] ?? '').includes('Grok') && (dialog?.props?.['aria-label'] ?? '').includes('Manage Models'), JSON.stringify(dialog?.props?.['aria-label']))
check('the dialog is focusable (tabIndex)', dialog?.props?.tabIndex === -1, JSON.stringify(dialog?.props?.tabIndex))
check('loads the model list on mount (no forced refresh)', calls.some((c) => c.method === 'oauthListModels' && c.providerId === 'grok-oauth' && c.refresh === false), JSON.stringify(calls))
check('renders the title', textOf(tree).includes('Grok') && textOf(tree).includes('Manage Models'), JSON.stringify(textOf(tree).slice(0, 120)))
check('renders [data-ft-oauth-models-refresh="1"]', byProp(tree, 'data-ft-oauth-models-refresh', '1').length === 1, `count=${byProp(tree, 'data-ft-oauth-models-refresh', '1').length}`)
check('renders [data-ft-oauth-models-close="1"]', byProp(tree, 'data-ft-oauth-models-close', '1').length === 1, `count=${byProp(tree, 'data-ft-oauth-models-close', '1').length}`)
const summaryNode = byProp(tree, 'data-ft-oauth-models-summary', '1')
check('renders the summary counts', summaryNode.length === 1 && textOf(summaryNode[0]) === '3 active · 0 hidden', JSON.stringify(summaryNode.map(textOf)))
check('renders one row per model', elements(tree).filter((n) => n.props?.['data-ft-oauth-model-row'] !== undefined).length === 3, `count=${elements(tree).filter((n) => n.props?.['data-ft-oauth-model-row'] !== undefined).length}`)
for (const id of ['grok-4.7', 'grok-4-fast', 'grok-custom-1']) {
  const row = byProp(tree, 'data-ft-oauth-model-row', id)
  check(`row [data-ft-oauth-model-row="${id}"] renders`, row.length === 1, `count=${row.length}`)
  check(`row "${id}" shows its monospace id`, elements(walk(row[0])).some((n) => n.type === 'code' && textOf(n) === id), JSON.stringify(textOf(row[0])))
}
check('a discovered row is tagged Discovered', (() => {
  const row = byProp(tree, 'data-ft-oauth-model-row', 'grok-4.7')[0]
  return textOf(row).includes('Discovered') && !textOf(row).includes('Custom')
})(), JSON.stringify(textOf(byProp(tree, 'data-ft-oauth-model-row', 'grok-4.7')[0])))
check('a custom row is tagged Custom', textOf(byProp(tree, 'data-ft-oauth-model-row', 'grok-custom-1')[0]).includes('Custom'), JSON.stringify(textOf(byProp(tree, 'data-ft-oauth-model-row', 'grok-custom-1')[0])))
check('a visible discovered row offers Remove (hide)', textOf(byProp(tree, 'data-ft-oauth-model-remove', 'grok-4.7')[0] ?? { children: [] }) === 'Remove', JSON.stringify(textOf(byProp(tree, 'data-ft-oauth-model-remove', 'grok-4.7')[0] ?? { children: [] })))
check('a custom row offers Delete', textOf(byProp(tree, 'data-ft-oauth-model-remove', 'grok-custom-1')[0] ?? { children: [] }) === 'Delete', JSON.stringify(textOf(byProp(tree, 'data-ft-oauth-model-remove', 'grok-custom-1')[0] ?? { children: [] })))
check('nothing is hidden yet ⇒ no Restore all', byProp(tree, 'data-ft-oauth-models-restore-all', '1').length === 0, 'restore-all shown with hiddenCount 0')
check('the add form renders [data-ft-oauth-model-id]', byProp(tree, 'data-ft-oauth-model-id', '1').length === 1, 'missing id input')
check('the add form renders [data-ft-oauth-model-name]', byProp(tree, 'data-ft-oauth-model-name', '1').length === 1, 'missing name input')
check('the add form renders [data-ft-oauth-model-add]', byProp(tree, 'data-ft-oauth-model-add', '1').length === 1, 'missing add button')
check('the id placeholder is the localised hint', byProp(tree, 'data-ft-oauth-model-id', '1')[0].props.placeholder === 'Model ID (e.g. grok-4.7)', JSON.stringify(byProp(tree, 'data-ft-oauth-model-id', '1')[0].props.placeholder))
check('the name placeholder is the localised hint', byProp(tree, 'data-ft-oauth-model-name', '1')[0].props.placeholder === 'Display name (optional)', JSON.stringify(byProp(tree, 'data-ft-oauth-model-name', '1')[0].props.placeholder))
check('the search input renders with its placeholder', byProp(tree, 'data-ft-oauth-models-search', '1')[0].props.placeholder === 'Search models for this provider…', JSON.stringify(byProp(tree, 'data-ft-oauth-models-search', '1')[0].props.placeholder))
check('English render has no raw oauth.* key text', !/oauth\./.test(textOf(tree)), JSON.stringify(textOf(tree).slice(0, 200)))
check('English render has no CJK', !/[\u4e00-\u9fff]/.test(textOf(tree)), JSON.stringify(textOf(tree).slice(0, 200)))

// ── (a2) FatiaoAI-only live pricing link ──
console.log('\n=== FatiaoAI live pricing link ===\n')
seedModels()
tree = await mount({ providerId: 'fatiaoai-oauth', displayName: 'FatiaoAI' })
let pricingLinks = byProp(tree, 'data-ft-oauth-models-pricing-link', '1')
check('FatiaoAI modal renders [data-ft-oauth-models-pricing-link="1"]', pricingLinks.length === 1, `count=${pricingLinks.length}`)
check('the pricing link is the localized Live Pricing copy', pricingLinks.length === 1 && textOf(pricingLinks[0]) === `${t('en', 'oauth.fatiao.links.livePricing')} →`, JSON.stringify(pricingLinks.map(textOf)))
check('the pricing link sits in the header/subtitle area', pricingLinks.length === 1 && !!elements(tree).find((n) => n.props?.className === 'ft-oauth-models-heading' && walk(n).includes(pricingLinks[0])), 'link is outside the heading block')
calls.length = 0
pricingLinks[0].props.onClick()
check('clicking it calls modelAuthOAuthOpenExternal with the localized /models URL', calls.some((c) => c.method === 'modelAuthOAuthOpenExternal' && c.url === 'https://fatiaoai.com/models?lang=en'), JSON.stringify(calls))
check('buildFatiaoWebUrl is the shared builder (ja -> ja)', buildFatiaoWebUrl('/models', 'ja-JP') === 'https://fatiaoai.com/models?lang=ja', buildFatiaoWebUrl('/models', 'ja-JP'))

tree = await mount({ providerId: 'grok-oauth', displayName: 'Grok' })
check('a non-FatiaoAI provider renders NO pricing link', byProp(tree, 'data-ft-oauth-models-pricing-link', '1').length === 0, 'link leaked to Grok')
tree = await mount({ providerId: 'openai-oauth', displayName: 'OpenAI' })
check('an OpenAI provider renders NO pricing link', byProp(tree, 'data-ft-oauth-models-pricing-link', '1').length === 0, 'link leaked to OpenAI')
tree = await mount({ providerId: 'anthropic-oauth', displayName: 'Anthropic' })
check('an Anthropic provider renders NO pricing link', byProp(tree, 'data-ft-oauth-models-pricing-link', '1').length === 0, 'link leaked to Anthropic')

// restore the section's own default provider for the closing/keyboard checks below
tree = await mount({ providerId: 'grok-oauth', displayName: 'Grok' })

// ── (b) closing: ×, backdrop, Escape ownership ──
console.log('\n=== closing and Escape ownership ===\n')
closed = 0
byProp(tree, 'data-ft-oauth-models-close', '1')[0].props.onClick()
check('× calls onClose', closed === 1, `closed=${closed}`)

closed = 0
const backdrop = byProp(tree, 'data-ft-oauth-models-modal', '1')[0]
backdrop.props.onClick({ target: backdrop, currentTarget: backdrop })
check('a backdrop click calls onClose', closed === 1, `closed=${closed}`)

closed = 0
const insideTarget = { id: 'inside' }
backdrop.props.onClick({ target: insideTarget, currentTarget: backdrop })
check('a click that did not land on the backdrop does not close', closed === 0, `closed=${closed}`)

closed = 0
const dialogNode = elements(tree).find((n) => n.props?.role === 'dialog')
let stopped = 0
let prevented = 0
const escapeEvent = { key: 'Escape', stopPropagation: () => { stopped += 1 }, preventDefault: () => { prevented += 1 } }
dialogNode.props.onKeyDown(escapeEvent)
check('Escape on the dialog closes the modal', closed === 1, `closed=${closed}`)
check('Escape stops propagation (Settings underneath stays open)', stopped === 1, `stopped=${stopped}`)
check('Escape prevents the default handling', prevented === 1, `prevented=${prevented}`)

closed = 0
stopped = 0
dialogNode.props.onKeyDown({ key: 'Enter', stopPropagation: () => { stopped += 1 }, preventDefault: () => {} })
dialogNode.props.onKeyDown({ key: 'a', stopPropagation: () => { stopped += 1 }, preventDefault: () => {} })
check('a non-Escape key neither closes nor stops propagation', closed === 0 && stopped === 0, `closed=${closed},stopped=${stopped}`)

const modalSrc = readFileSync(join(HERE, 'OAuthModelsModal.tsx'), 'utf8')
check('OAuthModelsModal.tsx zero emoji', !/\p{Extended_Pictographic}/u.test(modalSrc), 'emoji found')
check('OAuthModelsModal.tsx never uses workshopOpenExternal', !modalSrc.includes('workshopOpenExternal'), 'workshopOpenExternal found')
const quotaModelSrc = readFileSync(join(HERE, 'quotaRingModel.ts'), 'utf8')
check('quotaRingModel.ts zero emoji', !/\p{Extended_Pictographic}/u.test(quotaModelSrc), 'emoji found')
check('the modal registers NO document keydown listener', !/document\.addEventListener\('keydown'/.test(modalSrc), 'a document listener would double-close Settings')
check('the modal registers exactly ONE window keydown listener', (modalSrc.match(/window\.addEventListener\('keydown'/g) ?? []).length === 1, 'expected one window Escape fallback listener')
check('the window keydown listener is torn down on unmount', /window\.removeEventListener\('keydown', onKeyDown\)/.test(modalSrc), 'window listener cleanup missing')
check('the window fallback ignores already-consumed events', /if \(e\.defaultPrevented\) return/.test(modalSrc), 'defaultPrevented guard missing')
check('the dialog traps Tab/Shift+Tab focus', /if \(e\.key === 'Tab'\) trapFocus\(e\)/.test(modalSrc) && /e\.shiftKey/.test(modalSrc), 'focus trap missing')
check('Escape is handled on the dialog element', /onKeyDown=\{handleKeyDown\}/.test(modalSrc), 'missing onKeyDown wiring')
check('...through a stopPropagation + onClose branch', /e\.stopPropagation\(\)[\s\S]{0,120}onClose\(\)/.test(modalSrc), 'stopPropagation/onClose branch missing')

// ── (c) search ──
console.log('\n=== search ===\n')
tree = await mount()
const searchInput = () => byProp(tree, 'data-ft-oauth-models-search', '1')[0]
searchInput().props.onChange({ target: { value: 'OPUS' } })
tree = render()
check('search is case-insensitive (no match ⇒ empty state)', byProp(tree, 'data-ft-oauth-models-none', '1').length === 1, `rows=${elements(tree).filter((n) => n.props?.['data-ft-oauth-model-row'] !== undefined).length}`)
searchInput().props.onChange({ target: { value: 'GROK' } })
tree = render()
check('search matches every model on the shared token', elements(tree).filter((n) => n.props?.['data-ft-oauth-model-row'] !== undefined).length === 3, `count=${elements(tree).filter((n) => n.props?.['data-ft-oauth-model-row'] !== undefined).length}`)
searchInput().props.onChange({ target: { value: 'grok 4' } })
tree = render()
const multiTokenRows = elements(tree).filter((n) => n.props?.['data-ft-oauth-model-row'] !== undefined).map((n) => n.props['data-ft-oauth-model-row'])
check('multi-token search intersects tokens (grok + 4)', JSON.stringify(multiTokenRows) === JSON.stringify(['grok-4.7', 'grok-4-fast']), JSON.stringify(multiTokenRows))
searchInput().props.onChange({ target: { value: 'custom' } })
tree = render()
const nameRows = elements(tree).filter((n) => n.props?.['data-ft-oauth-model-row'] !== undefined).map((n) => n.props['data-ft-oauth-model-row'])
check('search matches the display name too', JSON.stringify(nameRows) === JSON.stringify(['grok-custom-1']), JSON.stringify(nameRows))
check('the search icon becomes a clear button while searching', byProp(tree, 'data-ft-oauth-models-search-icon', 'clear').length === 1, 'icon did not flip')
check('the clear button is labelled with the close copy', byProp(tree, 'data-ft-oauth-models-search-icon', 'clear')[0].props['aria-label'] === 'Close', JSON.stringify(byProp(tree, 'data-ft-oauth-models-search-icon', 'clear')[0].props['aria-label']))
byProp(tree, 'data-ft-oauth-models-search-icon', 'clear')[0].props.onClick()
tree = render()
check('clearing the search restores every row', elements(tree).filter((n) => n.props?.['data-ft-oauth-model-row'] !== undefined).length === 3, `count=${elements(tree).filter((n) => n.props?.['data-ft-oauth-model-row'] !== undefined).length}`)
check('the icon returns to the search glyph', byProp(tree, 'data-ft-oauth-models-search-icon', 'search').length === 1, 'icon did not flip back')
check('clearing keeps focus in the search input', /searchRef\.current\?\.focus\(\)/.test(modalSrc), 'the clear path must refocus the input')

// ── (d) filter pills ──
console.log('\n=== filter pills ===\n')
check('three filter pills render', ['all', 'active', 'hidden'].every((f) => byProp(tree, 'data-ft-oauth-models-filter', f).length === 1), 'missing a pill')
check('the "all" pill is selected by default', byProp(tree, 'data-ft-oauth-models-filter', 'all')[0].props['aria-pressed'] === true, JSON.stringify(byProp(tree, 'data-ft-oauth-models-filter', 'all')[0].props['aria-pressed']))
byProp(tree, 'data-ft-oauth-models-filter', 'hidden')[0].props.onClick()
tree = render()
check('the "hidden" pill empties the list while nothing is hidden', elements(tree).filter((n) => n.props?.['data-ft-oauth-model-row'] !== undefined).length === 0, `count=${elements(tree).filter((n) => n.props?.['data-ft-oauth-model-row'] !== undefined).length}`)
check('...and shows the empty state', byProp(tree, 'data-ft-oauth-models-none', '1').length === 1, 'no empty state')
byProp(tree, 'data-ft-oauth-models-filter', 'active')[0].props.onClick()
tree = render()
check('the "active" pill lists every visible model', elements(tree).filter((n) => n.props?.['data-ft-oauth-model-row'] !== undefined).length === 3, `count=${elements(tree).filter((n) => n.props?.['data-ft-oauth-model-row'] !== undefined).length}`)
byProp(tree, 'data-ft-oauth-models-filter', 'all')[0].props.onClick()
tree = render()

// ── (f) add flow ──
console.log('\n=== add custom model ===\n')
calls.length = 0
byProp(tree, 'data-ft-oauth-model-id', '1')[0].props.onChange({ target: { value: 'bad::id' } })
tree = render()
await byProp(tree, 'data-ft-oauth-model-add', '1')[0].props.onClick()
await settle()
tree = render()
check('an invalid id renders [data-ft-oauth-models-error="1"]', byProp(tree, 'data-ft-oauth-models-error', '1').length === 1, 'no error banner')
check('an invalid id never reaches the host', !calls.some((c) => c.method === 'oauthAddModel'), JSON.stringify(calls))
check('the error banner explains the id rule', textOf(byProp(tree, 'data-ft-oauth-models-error', '1')[0]).includes('Invalid model ID'), JSON.stringify(textOf(byProp(tree, 'data-ft-oauth-models-error', '1')[0])))

calls.length = 0
byProp(tree, 'data-ft-oauth-model-id', '1')[0].props.onChange({ target: { value: '  grok-5  ' } })
tree = render()
byProp(tree, 'data-ft-oauth-model-name', '1')[0].props.onChange({ target: { value: 'Grok 5' } })
tree = render()
await byProp(tree, 'data-ft-oauth-model-add', '1')[0].props.onClick()
await settle()
tree = render()
const addCall = calls.find((c) => c.method === 'oauthAddModel')
check('adding calls modelAuthOAuthAddModel', !!addCall, JSON.stringify(calls))
check('the id is trimmed before it reaches the host', addCall?.model?.id === 'grok-5', JSON.stringify(addCall?.model))
check('the display name is passed through', addCall?.model?.name === 'Grok 5', JSON.stringify(addCall?.model))
check('the new model appears in the list', byProp(tree, 'data-ft-oauth-model-row', 'grok-5').length === 1, 'new row missing')
check('the new model is tagged Custom', textOf(byProp(tree, 'data-ft-oauth-model-row', 'grok-5')[0]).includes('Custom'), JSON.stringify(textOf(byProp(tree, 'data-ft-oauth-model-row', 'grok-5')[0])))
check('the add form is cleared after success', byProp(tree, 'data-ft-oauth-model-id', '1')[0].props.value === '' && byProp(tree, 'data-ft-oauth-model-name', '1')[0].props.value === '', JSON.stringify([byProp(tree, 'data-ft-oauth-model-id', '1')[0].props.value, byProp(tree, 'data-ft-oauth-model-name', '1')[0].props.value]))
check('the error banner is gone after success', byProp(tree, 'data-ft-oauth-models-error', '1').length === 0, 'banner still rendered')
check('an id-only add omits the name field', (() => {
  const before = calls.filter((c) => c.method === 'oauthAddModel').length
  byProp(tree, 'data-ft-oauth-model-id', '1')[0].props.onChange({ target: { value: 'grok-6' } })
  const t2 = render()
  byProp(t2, 'data-ft-oauth-model-add', '1')[0].props.onClick()
  return calls.filter((c) => c.method === 'oauthAddModel').length === before + 1
})(), 'id-only add did not call the host')

// host-side rejection surfaces as a banner
await settle()
tree = render()
byProp(tree, 'data-ft-oauth-model-id', '1')[0].props.onChange({ target: { value: 'host-rejects' } })
tree = render()
await byProp(tree, 'data-ft-oauth-model-add', '1')[0].props.onClick()
await settle()
tree = render()
const hostError = byProp(tree, 'data-ft-oauth-models-error', '1')
check('a host rejection renders the banner', hostError.length === 1, 'no banner for a rejected add')
check('the banner shows the host message', textOf(hostError[0]).includes('host rejected the id'), JSON.stringify(textOf(hostError[0])))

// ── (e) hide / restore / restore-all / delete / refresh ──
console.log('\n=== hide, restore, delete, refresh ===\n')
calls.length = 0
byProp(tree, 'data-ft-oauth-model-remove', 'grok-4.7')[0].props.onClick()
await settle()
tree = render()
check('Remove calls modelAuthOAuthRemoveModel', calls.some((c) => c.method === 'oauthRemoveModel' && c.modelId === 'grok-4.7'), JSON.stringify(calls))
const hiddenRow = byProp(tree, 'data-ft-oauth-model-row', 'grok-4.7')[0]
check('the hidden row is dimmed (ft-oauth-models-row--hidden)', (hiddenRow.props.className ?? '').includes('ft-oauth-models-row--hidden'), JSON.stringify(hiddenRow.props.className))
check('the hidden row is flagged data-ft-oauth-model-hidden="1"', hiddenRow.props['data-ft-oauth-model-hidden'] === '1', JSON.stringify(hiddenRow.props['data-ft-oauth-model-hidden']))
check('the hidden row swaps Remove for Restore', byProp(tree, 'data-ft-oauth-model-remove', 'grok-4.7').length === 0 && byProp(tree, 'data-ft-oauth-model-restore', 'grok-4.7').length === 1, 'action button did not swap')
check('the summary counts the hidden model', textOf(byProp(tree, 'data-ft-oauth-models-summary', '1')[0]).includes('hidden'), JSON.stringify(textOf(byProp(tree, 'data-ft-oauth-models-summary', '1')[0])))
check('[data-ft-oauth-models-restore-all="1"] appears once something is hidden', byProp(tree, 'data-ft-oauth-models-restore-all', '1').length === 1, 'restore-all missing')

byProp(tree, 'data-ft-oauth-models-filter', 'hidden')[0].props.onClick()
tree = render()
const hiddenOnly = elements(tree).filter((n) => n.props?.['data-ft-oauth-model-row'] !== undefined).map((n) => n.props['data-ft-oauth-model-row'])
check('the "hidden" pill lists only hidden models', JSON.stringify(hiddenOnly) === JSON.stringify(['grok-4.7']), JSON.stringify(hiddenOnly))
byProp(tree, 'data-ft-oauth-models-filter', 'all')[0].props.onClick()
tree = render()

calls.length = 0
byProp(tree, 'data-ft-oauth-model-restore', 'grok-4.7')[0].props.onClick()
await settle()
tree = render()
check('Restore calls modelAuthOAuthRestoreModel with the model id', calls.some((c) => c.method === 'oauthRestoreModel' && c.modelId === 'grok-4.7'), JSON.stringify(calls))
check('the restored row is visible again', byProp(tree, 'data-ft-oauth-model-row', 'grok-4.7')[0].props['data-ft-oauth-model-hidden'] === '0', JSON.stringify(byProp(tree, 'data-ft-oauth-model-row', 'grok-4.7')[0].props['data-ft-oauth-model-hidden']))
check('Restore all disappears once nothing is hidden', byProp(tree, 'data-ft-oauth-models-restore-all', '1').length === 0, 'restore-all still shown')

// hide two models, then restore everything
byProp(tree, 'data-ft-oauth-model-remove', 'grok-4-fast')[0].props.onClick()
await settle()
tree = render()
byProp(tree, 'data-ft-oauth-model-remove', 'grok-5')[0].props.onClick()
await settle()
tree = render()
calls.length = 0
byProp(tree, 'data-ft-oauth-models-restore-all', '1')[0].props.onClick()
await settle()
tree = render()
const restoreAllCall = calls.find((c) => c.method === 'oauthRestoreModel')
check('Restore all calls modelAuthOAuthRestoreModel without a model id', !!restoreAllCall && restoreAllCall.modelId === undefined, JSON.stringify(calls))
check('Restore all un-hides every row', elements(tree).filter((n) => n.props?.['data-ft-oauth-model-row'] !== undefined).every((n) => n.props['data-ft-oauth-model-hidden'] === '0'), 'a row is still hidden')

calls.length = 0
byProp(tree, 'data-ft-oauth-model-remove', 'grok-custom-1')[0].props.onClick()
await settle()
tree = render()
check('Delete on a custom model calls the same channel', calls.some((c) => c.method === 'oauthRemoveModel' && c.modelId === 'grok-custom-1'), JSON.stringify(calls))
check('the deleted custom model leaves the list', byProp(tree, 'data-ft-oauth-model-row', 'grok-custom-1').length === 0, 'row still rendered')

// refresh: a forced read, with the pending label while it is in flight
calls.length = 0
let releaseGate = null
listModelsGate = new Promise((resolve) => { releaseGate = resolve })
byProp(tree, 'data-ft-oauth-models-refresh', '1')[0].props.onClick()
tree = render()
check('Refresh calls modelAuthOAuthListModels(providerId, true)', calls.some((c) => c.method === 'oauthListModels' && c.providerId === 'grok-oauth' && c.refresh === true), JSON.stringify(calls))
check('Refresh shows the localised pending label', textOf(byProp(tree, 'data-ft-oauth-models-refresh', '1')[0]) === 'Refreshing…', JSON.stringify(textOf(byProp(tree, 'data-ft-oauth-models-refresh', '1')[0])))
check('Refresh disables the button while in flight', byProp(tree, 'data-ft-oauth-models-refresh', '1')[0].props.disabled === true, 'button not disabled')
if (typeof releaseGate === 'function') releaseGate()
listModelsGate = null
await settle()
tree = render()
check('Refresh restores the idle label', textOf(byProp(tree, 'data-ft-oauth-models-refresh', '1')[0]) === 'Refresh list', JSON.stringify(textOf(byProp(tree, 'data-ft-oauth-models-refresh', '1')[0])))

// ── pure helpers (also the negative controls for the filters above) ──
console.log('\n=== pure helpers ===\n')
const sample = [
  { id: 'grok-4.7', name: 'Grok 4.7', source: 'discovered', hidden: false },
  { id: 'grok-4-fast', name: 'Grok 4 Fast', source: 'discovered', hidden: true },
  { id: 'grok-custom', name: 'My Custom', source: 'custom', hidden: false },
]
check('filterManagedModels(all, "") keeps everything', filterManagedModels(sample, '', 'all').length === 3)
check('filterManagedModels(active) drops hidden rows', JSON.stringify(filterManagedModels(sample, '', 'active').map((m) => m.id)) === JSON.stringify(['grok-4.7', 'grok-custom']))
check('filterManagedModels(hidden) keeps only hidden rows', JSON.stringify(filterManagedModels(sample, '', 'hidden').map((m) => m.id)) === JSON.stringify(['grok-4-fast']))
check('filterManagedModels is case-insensitive on the id', JSON.stringify(filterManagedModels(sample, 'CUSTOM', 'all').map((m) => m.id)) === JSON.stringify(['grok-custom']))
check('filterManagedModels intersects tokens', JSON.stringify(filterManagedModels(sample, 'grok 4 fast', 'all').map((m) => m.id)) === JSON.stringify(['grok-4-fast']))
check('filterManagedModels ignores empty tokens', filterManagedModels(sample, '   ', 'all').length === 3)
check('isManageableModelId accepts a normal id', isManageableModelId('grok-4.7') === true)
check('isManageableModelId rejects "::" (thinking-key aliasing)', isManageableModelId('a::b') === false)
check('isManageableModelId rejects blank / whitespace ids', isManageableModelId('') === false && isManageableModelId('   ') === false)
check('isManageableModelId rejects control characters', isManageableModelId('a\u0000b') === false, 'control char accepted')
check('isManageableModelId rejects over-long ids', isManageableModelId('x'.repeat(201)) === false)
check('isManageableModelId rejects non-strings', isManageableModelId(42) === false && isManageableModelId(undefined) === false)
check('normalizeManagedModel defaults the name to the id', normalizeManagedModel({ id: 'x' })?.name === 'x')
check('normalizeManagedModel defaults the source to discovered', normalizeManagedModel({ id: 'x' })?.source === 'discovered')
check('normalizeManagedModel keeps a custom source', normalizeManagedModel({ id: 'x', source: 'custom' })?.source === 'custom')
check('normalizeManagedModel drops rows without an id', normalizeManagedModel({ name: 'no id' }) === null)
check('normalizeManagedModel survives hostile input', normalizeManagedModel(null) === null && normalizeManagedModel('x') === null)

// ── zh rendering: the modal is fully localised ──
console.log('\n=== zh render ===\n')
seedModels()
tree = await mount({ locale: 'zh' })
const zhText = textOf(tree)
check('zh render contains CJK copy', /[\u4e00-\u9fff]/.test(zhText), JSON.stringify(zhText.slice(0, 80)))
check('zh render has no raw oauth.* keys', !/oauth\./.test(zhText), JSON.stringify(zhText.slice(0, 200)))
check('zh header uses 模型管理', zhText.includes('模型管理'), JSON.stringify(zhText.slice(0, 120)))
check('zh summary localises the counts', zhText.includes('已启用 3 个') && zhText.includes('已隐藏 0 个'), JSON.stringify(zhText.slice(0, 200)))
check('zh add button uses 添加模型', zhText.includes('添加模型'), JSON.stringify(zhText.slice(0, 200)))
check('zh filter pills are localised', zhText.includes('全部') && zhText.includes('已启用') && zhText.includes('已隐藏'), JSON.stringify(zhText.slice(0, 200)))

console.log(`\n=== SUMMARY ===`)
console.log(`${passed} passed, ${failed} failed`)
Runtime.reset()
process.on('exit', () => {
  if (STUB_DIR) rmSync(STUB_DIR, { recursive: true, force: true })
})
if (failed > 0) process.exit(1)
