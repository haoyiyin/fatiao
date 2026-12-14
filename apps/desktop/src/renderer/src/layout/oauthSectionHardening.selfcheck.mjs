#!/usr/bin/env node
/**
 * Settings Escape + OAuth/CustomModels hardening gate.
 * Run: node --import tsx apps/desktop/src/renderer/src/layout/oauthSectionHardening.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installTsHooks } from '../../../../scripts/selfcheckHarness.mjs'
installTsHooks()

const { shouldCloseSettingsOnEscape } = await import('./settingsEscape.ts')
const here = dirname(fileURLToPath(import.meta.url))
const read = (f) => readFileSync(join(here, f), 'utf8')
const oauth = read('OAuthProvidersSection.tsx')
const custom = read('CustomModelsSection.tsx')
const modal = read('OAuthModelsModal.tsx')
const main = read('../main.tsx')
const boundary = read('GlobalErrorBoundary.tsx')
const panel = read('SettingsPanel.tsx')

let pass = 0, fail = 0
const check = (name, fn) => { try { fn(); pass++ } catch (e) { fail++; console.log(`FAIL ${name}: ${e.message}`) } }

const none = { querySelector: () => null }
check('defaultPrevented event blocks settings close', () => assert.equal(shouldCloseSettingsOnEscape({ tagName: 'BODY' }, none, { defaultPrevented: true }), false))
check('defaultPrevented on target blocks settings close', () => assert.equal(shouldCloseSettingsOnEscape({ tagName: 'BODY', defaultPrevented: true }, none), false))
check('open [role=dialog] blocks settings close', () => {
  const root = { querySelector: (sel) => sel.includes('[role="dialog"]') ? { tagName: 'DIV' } : null }
  assert.equal(shouldCloseSettingsOnEscape({ tagName: 'BODY' }, root), false)
})
check('oauth backdrop blocks settings close', () => {
  const root = { querySelector: (sel) => sel.includes('ft-oauth-models-backdrop') ? {} : null }
  assert.equal(shouldCloseSettingsOnEscape({ tagName: 'BODY' }, root), false)
})
check('inline custom-model form blocks settings close', () => {
  const root = { querySelector: (sel) => sel.includes('data-ft-model-form') ? {} : null }
  assert.equal(shouldCloseSettingsOnEscape({ tagName: 'BODY' }, root), false)
})
check('NEG: plain body still closes settings', () => assert.equal(shouldCloseSettingsOnEscape({ tagName: 'BODY' }, none), true))

check('CustomModelsSection handleSave uses try/finally setSaving(false)', () => {
  assert.match(custom, /modelAuthUpsertCustomModel[\s\S]{0,400}finally\s*\{[\s\S]{0,80}setSaving\(false\)/)
})
check('CustomModelsSection Enter ignores <button>', () => assert.match(custom, /tag === 'BUTTON'/))
check('CustomModelsSection Enter ignores <textarea>', () => assert.match(custom, /tag === 'TEXTAREA'/))
check('CustomModelsSection Enter ignores combobox', () => assert.match(custom, /role === 'combobox'/))
check('CustomModelsSection Escape preventDefault+stopPropagation', () => {
  const at = custom.indexOf("if (e.key === 'Escape')")
  const slice = custom.slice(at, at + 300)
  assert.match(slice, /preventDefault\(\)/)
  assert.match(slice, /stopPropagation\(\)/)
})
check('CustomModelsSection closes the form on a document-level Escape while formOpen', () => {
  // The add button lives outside the form, so Escape pressed right after clicking
  // it never reaches the form's own onKeyDown. A capture-phase document listener
  // closes the form once, before SettingsPanel's bubble listener can be blocked by
  // `[data-ft-model-form="open"]`.
  const at = custom.indexOf("document.addEventListener('keydown'")
  assert.ok(at >= 0, 'no document keydown listener')
  const before = custom.slice(Math.max(0, at - 900), at)
  assert.match(before, /if \(!formOpen\) return/, 'listener must be gated on formOpen')
  assert.match(before, /e\.key !== 'Escape' \|\| e\.defaultPrevented/, 'must ignore defaultPrevented Escape')
  assert.match(before, /ant-select-dropdown:not\(\.ant-select-dropdown-hidden\)/, 'must skip open antd dropdown')
  assert.match(before, /ant-modal-wrap/, 'must skip an open antd modal')
  assert.match(before, /closeForm\(\)/, 'must close the inline form')
  assert.match(custom.slice(Math.max(0, at - 120), at + 200), /document\.addEventListener\('keydown', onKeyDown, true\)/, 'must listen in capture phase')
  assert.match(custom.slice(at, at + 300), /document\.removeEventListener\('keydown', onKeyDown, true\)/, 'must remove the listener on cleanup')
})

check('OAuthModelsModal focuses dialog on open', () => assert.match(modal, /dialogRef\.current\?\.focus\(\)/))
check('OAuthModelsModal Escape preventDefault before stopPropagation', () => {
  const at = modal.indexOf('const handleKeyDown')
  const slice = modal.slice(at, at + 400)
  assert.ok(slice.indexOf('preventDefault()') < slice.indexOf('stopPropagation()'))
  assert.match(slice, /onClose\(\)/)
})

check('OAuthProvidersSection sets activeLoginProviderRef on auth_url', () => {
  const at = oauth.indexOf("ev.type === 'auth_url'")
  assert.match(oauth.slice(at, at + 300), /activeLoginProviderRef\.current = ev\.providerId/)
})
check('OAuthProvidersSection sets activeLoginProviderRef on prompt', () => {
  const at = oauth.indexOf('onModelAuthPrompt')
  assert.match(oauth.slice(at, at + 800), /activeLoginProviderRef\.current = pid/)
})
check('OAuthProvidersSection gates 1s interval on active cooldowns', () => {
  assert.match(oauth, /hasActiveCooldowns/)
  assert.match(oauth, /Object\.keys\(cooldowns\)\.length > 0/)
  assert.match(oauth, /if \(!hasActiveCooldowns\) return/)
})
check('OAuthProvidersSection awaits single-row refresh BEFORE fetchProviders', () => {
  const at = oauth.indexOf('modelAuthOAuthRefreshQuota(row.id!')
  const slice = oauth.slice(Math.max(0, at - 200), at + 1200)
  const awaitIdx = slice.indexOf('await window.api.modelAuthOAuthRefreshQuota')
  const fetchIdx = slice.indexOf('await fetchProviders()')
  assert.ok(awaitIdx >= 0 && fetchIdx > awaitIdx, `await=${awaitIdx} fetch=${fetchIdx}`)
})
check('OAuthProvidersSection tracks+clears cooldown timeouts', () => {
  assert.match(oauth, /cooldownTimeoutsRef/)
  assert.match(oauth, /clearTimeout\(existingTimer\)/)
  assert.match(oauth, /for \(const handle of cooldownTimeoutsRef\.current\.values\(\)\) clearTimeout\(handle\)/)
})
check('OAuthProvidersSection RefreshAll guard + seq + error surface', () => {
  assert.match(oauth, /refreshingAll/)
  assert.match(oauth, /refreshAllSeqRef/)
  assert.match(oauth, /setRefreshError/)
  assert.match(oauth, /disabled=\{!hasConnectedAccounts \|\| refreshingAll\}/)
})
check('OAuthProvidersSection empty state disables mode toggle, hides legend', () => {
  assert.match(oauth, /disabled=\{!hasConnectedAccounts\}/)
  assert.match(oauth, /\{hasConnectedAccounts && \(/)
  assert.match(oauth, /ft-oauth-legend/)
})
check('OAuthProvidersSection omits the Used %/Left % toggle when 0 accounts are connected', () => {
  // With no connected subscription accounts the toggle is a dead control; rendering
  // it active next to the primary Sign in CTA competes for visual hierarchy. It must
  // sit behind the same `hasConnectedAccounts` gate as the quota legend.
  const at = oauth.indexOf('ft-quota-mode-pill')
  assert.ok(at >= 0, 'quota mode toggle markup not found')
  assert.match(oauth.slice(Math.max(0, at - 200), at), /\{hasConnectedAccounts && \(/, 'toggle must be gated on hasConnectedAccounts')
  const after = oauth.slice(at, at + 700)
  assert.match(after, /data-ft-quota-mode="used"/)
  assert.match(after, /data-ft-quota-mode="left"/)
  assert.match(after, /disabled=\{!hasConnectedAccounts\}/)
})
check('OAuthProvidersSection stale error/expired indicator with windows', () => {
  assert.match(oauth, /data-ft-oauth-quota-error/)
  assert.match(oauth, /data-ft-quota-state=\{snapshot\.status\}/)
})
check('OAuthProvidersSection dropdown distinguishes expired/action_required', () => {
  assert.match(oauth, /oauth\.status\.expired/)
  assert.match(oauth, /oauth\.status\.actionRequired/)
})
check('QuotaRing key uses idx not constant -1', () => {
  assert.match(oauth, /key=\{w\.id \?\? w\.name \?\? idx\}/)
  assert.doesNotMatch(oauth, /\?\? -1/)
})
check('unlimited legend dot aligned (flex 0 0 8px, alignSelf center)', () => assert.match(oauth, /ft-legend-dot--unlimited" style=\{\{[^}]*flex: '0 0 8px'/))

check('main.tsx wraps SettingsProvider+ThemedApp INSIDE GlobalErrorBoundary', () => {
  assert.match(main, /<GlobalErrorBoundary>\s*<SettingsProvider>\s*<ThemedApp \/>/)
})
check('main.tsx registers unhandledrejection logger', () => assert.match(main, /addEventListener\('unhandledrejection'/))
check('main.tsx uses normalizeLocale for antdLocale', () => assert.match(main, /normalizeLocale\(settings\.locale\)/))
check('GlobalErrorBoundary uses normalizeLocale', () => assert.match(boundary, /normalizeLocale\(getCurrentLocale\(\)\)/))
check('GlobalErrorBoundary has reset-settings escape hatch', () => {
  assert.match(boundary, /global\.errorResetSettings/)
  assert.match(boundary, /fatiao\.settings\.v1/)
  assert.match(boundary, /location\.reload\(\)/)
})
check('SettingsPanel mic settings .catch', () => assert.match(panel, /settingsOpenMicrophoneSettings\?\.\(\)\.catch\(\(\) => \{\}\)/))
check('SettingsPanel uses marginInlineStart not marginLeft:8', () => {
  assert.match(panel, /marginInlineStart: 8/)
  assert.doesNotMatch(panel, /marginLeft: 8/)
})
check('SettingsPanel handleEscape checks defaultPrevented', () => assert.match(panel, /e\.defaultPrevented/))

console.log(`${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
