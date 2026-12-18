#!/usr/bin/env node
/**
 * Lane 6 renderer UI regression gate (C1, C8, C9, C12, C13, C14, C15, C17, C20).
 *
 * Run (repo root):
 *   node --import tsx apps/desktop/src/renderer/src/layout/hostUiFixes.selfcheck.mjs
 *
 * Why this gate exists: these nine fixes are source-level safety properties across
 * the renderer's auth/top-up/model-management surfaces. Most of them are silent when
 * reverted — the UI still renders and the failure only shows up under a stale async
 * reply, a cross-card switch, a right-to-left locale, or an Escape ownership clash.
 * This file pins each one with an executable source guard and a negative control
 * (a deliberately broken copy MUST make the guard fail).
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installTsHooks } from '../../../../scripts/selfcheckHarness.mjs'

installTsHooks()
const { ANTD_OVERLAY_SELECTOR, hasOpenAntdOverlay, shouldCloseSettingsOnEscape } = await import('./settingsEscape.ts')

const HERE = dirname(fileURLToPath(import.meta.url))
const read = (...parts) => readFileSync(join(HERE, ...parts), 'utf8')

const appCss = read('..', 'App.css')
const i18nSrc = read('..', 'i18n', 'i18n.ts')
const oauthSection = read('OAuthProvidersSection.tsx')
const settingsPanel = read('SettingsPanel.tsx')
const settingsEscapeSrc = read('settingsEscape.ts')
const topupModal = read('FatiaoTopupModal.tsx')
const customModels = read('CustomModelsSection.tsx')
const oauthModels = read('OAuthModelsModal.tsx')
const botRail = read('BotRail.tsx')
const thinkingLevel = read('..', 'chat', 'ThinkingLevelPicker.tsx')
const modelPicker = read('..', 'chat', 'ModelPicker.tsx')
const searchPanel = read('..', 'search', 'SearchPanel.tsx')

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`  ok   ${name}`)
  } catch (err) {
    failed += 1
    console.log(`  FAIL ${name}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

const countOf = (text, needle) => text.split(needle).length - 1

/** Swap one needle for its replacement; asserts the needle exists (mutation proof). */
function mutate(source, needle, replacement) {
  assert.ok(typeof needle === 'string' && needle.length > 0, 'mutate: empty needle')
  assert.ok(source.includes(needle), `mutate: needle not found: ${JSON.stringify(needle.slice(0, 80))}`)
  const next = source.split(needle).join(replacement)
  assert.notStrictEqual(next, source, `mutate: replacement changed nothing: ${needle.slice(0, 80)}`)
  return next
}

/** Guard passes on the shipped source. */
function expectGreen(label, guard) {
  const failures = guard()
  assert.deepEqual(failures, [], `green ${label} failed: ${failures.join(' | ')}`)
  passed += 1
  console.log(`  ok   green: ${label}`)
}

/** Negative control: feeding the guard a broken copy MUST report at least one failure. */
function expectRed(label, brokenSource, guard) {
  const failures = guard(brokenSource)
  assert.ok(failures.length > 0, `negative control did not trip: ${label}`)
  passed += 1
  console.log(`  ok   red: ${label}`)
}

// ── C1 — FatiaoAI expired/action_required keeps re-login reachable ─────────
function c1Failures(src = oauthSection) {
  const failures = []
  if (!/const fatiaoNeedsRelogin = Boolean\([\s\S]{0,220}status === 'expired'[\s\S]{0,140}status === 'action_required'/.test(src)) {
    failures.push('fatiaoNeedsRelogin no longer treats expired/action_required as needing re-login')
  }
  if (!/data-ft-fatiao-reauth="1"[\s\S]{0,180}onClick=\{\(\) => openFatiaoLogin\(\)\}/.test(src)) {
    failures.push('visible re-login action for expired/action_required is missing or unwired')
  }
  // The login card must render when the account needs re-login AND while a connected
  // account is binding Steam (`fatiaoMode === 'steam_bind'`). Dropping the Steam-bind leg
  // hides the bind form for signed-in accounts, which was the regression this pins.
  if (!/\{fatiaoLoginOpen && \(!fatiaoActiveConnected \|\| fatiaoMode === 'steam_bind'\) && \(/.test(src)) {
    failures.push('Fatiao login card no longer renders for an expired/action_required account (or a signed-in Steam bind)')
  }
  // Expired/action_required accounts must count as NOT connected, otherwise the
  // `!fatiaoActiveConnected` leg above can never open the login card for them.
  if (!/const fatiaoActiveConnected = Boolean\([\s\S]{0,240}status !== 'expired'[\s\S]{0,120}status !== 'action_required'/.test(src)) {
    failures.push('expired/action_required still counts as connected, so the login card can never reopen')
  }
  const at = src.indexOf('const topupIntentNonceRef')
  const slice = src.slice(at, at + 2600)
  if (!/fatiao\?\.signedIn === true && fatiao\?\.status !== 'expired' && fatiao\?\.status !== 'action_required'/.test(slice)) {
    failures.push('chat Top-up intent no longer excludes expired/action_required from "connected"')
  }
  if (!/if \(connected\) \{[\s\S]{0,120}setTopupOpen\(true\)[\s\S]{0,100}\} else openLoginCard\(FATIAOAI_OAUTH_PROVIDER_ID\)/.test(slice)) {
    failures.push('chat Top-up intent no longer falls back to opening the Fatiao login card')
  }
  return failures
}
expectGreen('C1 FatiaoAI re-login action + login card/top-up intent fallback', c1Failures)
expectRed('C1 removed re-login action', mutate(oauthSection, 'data-ft-fatiao-reauth="1"', 'data-ft-fatiao-reauth="0"'), c1Failures)
expectRed(
  'C1 login card drops the Steam-bind branch (hides bind form while signed in)',
  mutate(
    oauthSection,
    "{fatiaoLoginOpen && (!fatiaoActiveConnected || fatiaoMode === 'steam_bind') && (",
    '{fatiaoLoginOpen && !fatiaoActiveConnected && (',
  ),
  c1Failures,
)
expectRed(
  'C1 login card no longer gates on fatiaoLoginOpen',
  mutate(
    oauthSection,
    "{fatiaoLoginOpen && (!fatiaoActiveConnected || fatiaoMode === 'steam_bind') && (",
    "{(!fatiaoActiveConnected || fatiaoMode === 'steam_bind') && (",
  ),
  c1Failures,
)
check('C1 re-login label is localised in zh + en', () => {
  assert.match(i18nSrc, /'oauth\.actions\.reauth': '重新授权'/)
  assert.match(i18nSrc, /'oauth\.actions\.reauth': 'Re-authorize'/)
})

// ── C8 — FatiaoTopupModal stale async / unmount / succeeded guard ──────────
function c8Failures(src = topupModal) {
  const failures = []
  // #44 split the old single cleanup into two effects: the open/deps effect resets
  // openRef in its cleanup, and a mount-only effect cancels any live order on unmount.
  // Both halves must stay — the reset prevents a stale reply from rendering after
  // close, the cancel releases the host's 5-minute lockout when the modal unmounts
  // mid-order.
  if (
    !/useEffect\(\(\) => \{\s*openRef\.current = open\s*attemptSeqRef\.current \+= 1[\s\S]{0,200}return \(\) => \{\s*openRef\.current = false\s*\}\s*\}, \[/.test(
      src,
    )
  ) {
    failures.push('modal cleanup no longer marks openRef false on close/unmount')
  }
  if (
    !/useEffect\(\(\) => \(\) => \{[\s\S]{0,240}const currentPhase = phaseRef\.current[\s\S]{0,140}currentPhase === 'succeeded' \|\| currentPhase === 'cancelled'[\s\S]{0,360}cancel\(orderId\)/.test(
      src,
    )
  ) {
    failures.push('unmount no longer cancels a live order (only succeeded/cancelled may skip cancel)')
  }
  if (!/const attemptSeqRef = useRef\(0\)/.test(src) || !/attemptSeqRef\.current \+= 1/.test(src)) {
    failures.push('attempt sequence is not declared/reset')
  }
  if (countOf(src, 'attempt !== attemptSeqRef.current') < 3) {
    failures.push('stale attempts are not rejected across select/cancel/finalize')
  }
  const at = src.indexOf('const cancelOrder = useCallback')
  const end = src.indexOf('const handleCancel = useCallback', at)
  const cancelSlice = src.slice(at, end)
  const succeededAt = cancelSlice.indexOf("if (phaseRef.current === 'succeeded') return")
  const cancelledAt = cancelSlice.indexOf("setPhaseTracked('cancelled')")
  if (!(succeededAt >= 0 && cancelledAt > succeededAt)) {
    failures.push('cancelOrder can overwrite a succeeded phase')
  }
  if (!/const attempt = \+\+attemptSeqRef\.current[\s\S]{0,700}if \(!openRef\.current \|\| attempt !== attemptSeqRef\.current\) return/.test(cancelSlice)) {
    failures.push('cancelOrder no longer checks closure + attempt sequence')
  }
  return failures
}
expectGreen('C8 top-up modal unmount/attempt/terminal-phase guards', c8Failures)
expectRed('C8 unmount cleanup leaves openRef true', mutate(topupModal, 'openRef.current = false', 'openRef.current = true'), c8Failures)
expectRed(
  'C8 unmount stops cancelling a live order',
  mutate(topupModal, 'void cancel(orderId)', 'void orderId'),
  c8Failures,
)
expectRed(
  'C8 cancel overwrites succeeded',
  mutate(topupModal, "if (phaseRef.current === 'succeeded') return", 'if (false) return'),
  c8Failures,
)

// ── C9 — Settings Escape guards open popover + picker overlays ─────────────
function c9PanelFailures(src = settingsPanel) {
  const failures = []
  if (!/import \{[^}]*hasOpenAntdOverlay[^}]*\} from '\.\/settingsEscape'/.test(src)) {
    failures.push('SettingsPanel no longer shares hasOpenAntdOverlay')
  }
  if (!/if \(hasOpenAntdOverlay\(document\)\) \{\s*return\s*\}/.test(src)) {
    failures.push('SettingsPanel Escape no longer delegates to hasOpenAntdOverlay')
  }
  if (/\.ant-select-dropdown/.test(src)) {
    failures.push('SettingsPanel grew a local overlay selector again')
  }
  return failures
}
expectGreen('C9 SettingsPanel Escape delegates to shared overlay guard', c9PanelFailures)
expectRed('C9 SettingsPanel stops guarding overlays', mutate(settingsPanel, 'hasOpenAntdOverlay(document)', 'false'), c9PanelFailures)
check('C9 shared selector includes popover + picker hidden exclusions', () => {
  for (const sel of [
    '.ant-popover:not(.ant-popover-hidden)',
    '.ant-picker-dropdown:not(.ant-picker-dropdown-hidden)',
    '.ant-select-dropdown:not(.ant-select-dropdown-hidden)',
    '.ant-dropdown:not(.ant-dropdown-hidden)',
  ]) {
    assert.ok(ANTD_OVERLAY_SELECTOR.includes(sel), `missing selector ${sel}`)
  }
  assert.match(settingsEscapeSrc, /\.ant-popover:not\(\.ant-popover-hidden\)/)
  assert.match(settingsEscapeSrc, /\.ant-picker-dropdown:not\(\.ant-picker-dropdown-hidden\)/)
})
check('C9 popover/picker roots block Settings Escape and plain body closes', () => {
  const popoverRoot = { querySelector: (sel) => (sel.includes('.ant-popover:not(.ant-popover-hidden)') ? {} : null) }
  const pickerRoot = { querySelector: (sel) => (sel.includes('.ant-picker-dropdown:not(.ant-picker-dropdown-hidden)') ? {} : null) }
  const none = { querySelector: () => null }
  assert.equal(hasOpenAntdOverlay(popoverRoot), true)
  assert.equal(hasOpenAntdOverlay(pickerRoot), true)
  assert.equal(shouldCloseSettingsOnEscape({ tagName: 'BODY' }, popoverRoot), false)
  assert.equal(shouldCloseSettingsOnEscape({ tagName: 'BODY' }, pickerRoot), false)
  assert.equal(shouldCloseSettingsOnEscape({ tagName: 'BODY' }, none), true)
})

// ── C12 — isolated Fatiao/third-party login state + cancel on switch/unmount ─
function c12Failures(src = oauthSection) {
  const failures = []
  if (!/const \[fatiaoLoginInFlight, setFatiaoLoginInFlight\] = useState\(false\)/.test(src)) {
    failures.push('fatiaoLoginInFlight state missing')
  }
  if (!/const \[loginInFlight, setLoginInFlight\] = useState\(false\)/.test(src)) {
    failures.push('third-party loginInFlight state missing')
  }
  if (!/const \[fatiaoLoginError, setFatiaoLoginError\] = useState<string \| null>\(null\)/.test(src)) {
    failures.push('fatiaoLoginError state missing')
  }
  if (!/const \[loginError, setLoginError\] = useState<string \| null>\(null\)/.test(src)) {
    failures.push('third-party loginError state missing')
  }
  const fatiaoAt = src.indexOf('const handleFatiaoLogin = async')
  const fatiaoSlice = src.slice(fatiaoAt, src.indexOf('const handleStartLogin = async', fatiaoAt))
  if (/setLoginInFlight|setLoginError/.test(fatiaoSlice)) {
    failures.push('FatiaoAI login writes the third-party in-flight/error state')
  }
  if (!/setFatiaoLoginInFlight\(true\)/.test(fatiaoSlice) || !/setFatiaoLoginInFlight\(false\)/.test(fatiaoSlice)) {
    failures.push('FatiaoAI login no longer drives its own in-flight state')
  }
  const startAt = src.indexOf('const handleStartLogin = async')
  const startSlice = src.slice(startAt, src.indexOf('const handleSignOut', startAt))
  if (/setFatiaoLoginInFlight|setFatiaoLoginError/.test(startSlice)) {
    failures.push('third-party login writes the FatiaoAI in-flight/error state')
  }
  if (!/disabled=\{fatiaoLoginInFlight\}/.test(src)) {
    failures.push('Fatiao submit no longer disabled by fatiaoLoginInFlight')
  }
  if (!/const cancelActiveProviderLogin = useCallback[\s\S]{0,350}window\.api\.modelAuthOAuthCancel\(prevProviderId\)/.test(src)) {
    failures.push('cancelActiveProviderLogin no longer cancels the active provider')
  }
  if (!/useEffect\(\(\) => \(\) => \{[\s\S]{0,220}window\.api\.modelAuthOAuthCancel\(prevProviderId\)[\s\S]{0,120}activeLoginProviderRef\.current = null[\s\S]{0,20}\}, \[\]\)/.test(src)) {
    failures.push('unmount cleanup no longer cancels the active provider login')
  }
  const openFatiao = src.slice(src.indexOf('const openFatiaoLogin = useCallback'), src.indexOf('const closeFatiaoLogin', src.indexOf('const openFatiaoLogin = useCallback')))
  const openLoginAt = src.indexOf('const openLoginCard = useCallback')
  const openLogin = src.slice(openLoginAt, src.indexOf('// Banner / sidebar jump', openLoginAt))
  const toggleAt = src.indexOf('const handleToggleLogin = () =>')
  const toggle = src.slice(toggleAt, src.indexOf('useEffect(() => () => {', toggleAt))
  for (const [label, slice] of [['openFatiaoLogin', openFatiao], ['openLoginCard', openLogin], ['handleToggleLogin', toggle]]) {
    if (!slice.includes('cancelActiveProviderLogin(')) {
      failures.push(`${label} no longer cancels an active provider login on cross-card switch`)
    }
  }
  return failures
}
expectGreen('C12 isolated OAuth login state + cancellation on switch/unmount', c12Failures)
expectRed(
  'C12 Fatiao submit gated on third-party in-flight state',
  mutate(oauthSection, 'disabled={fatiaoLoginInFlight}', 'disabled={loginInFlight}'),
  c12Failures,
)

// ── C13 — CustomModelsSection savingRef + outer try/finally probe/save ─────
function c13Failures(src = customModels) {
  const failures = []
  const at = src.indexOf('async function handleSave')
  const end = src.indexOf('async function handleRemove', at)
  const slice = src.slice(at, end)
  if (!slice.includes('savingRef.current = true') || !/savingRef\.current = true\s*\n\s*setSaving\(true\)\s*\n\s*try \{/.test(slice)) {
    failures.push('handleSave no longer sets savingRef before the outer try')
  }
  if (countOf(src, 'if (saving || savingRef.current) return') < 2) {
    failures.push('handleSave/closeForm re-entrancy guards lost savingRef')
  }
  if (countOf(slice, 'await probeLimits(6000)') !== 1 || !/try \{\s*\n\s*const v = await probeLimits\(6000\)[\s\S]{0,400}\} catch \{/.test(slice)) {
    failures.push('limit probe is no longer inside its own best-effort try/catch')
  }
  if (!slice.includes('await api().modelAuthUpsertCustomModel(input)')) {
    failures.push('upsert call missing from handleSave')
  }
  if (!/\} finally \{\s*\n\s*savingRef\.current = false\s*\n\s*setSaving\(false\)\s*\n\s*\}/.test(slice)) {
    failures.push('outer finally no longer clears savingRef + saving together')
  }
  if (countOf(slice, 'setSaving(false)') !== 1) {
    failures.push('setSaving(false) escaped the single outer finally')
  }
  return failures
}
expectGreen('C13 CustomModelsSection probe/save try-finally + savingRef', c13Failures)
expectRed('C13 savingRef never set', mutate(customModels, 'savingRef.current = true', 'savingRef.current = false'), c13Failures)

// ── C14 — roving tab stop: triggerTabIndex + ModelPicker passes 0/-1 ───────
function c14Failures(levelSrc = thinkingLevel, pickerSrc = modelPicker) {
  const failures = []
  if (!/triggerTabIndex\?: number/.test(levelSrc)) failures.push('ThinkingLevelType prop triggerTabIndex missing')
  if (!/triggerTabIndex = 0,/.test(levelSrc)) failures.push('triggerTabIndex default missing')
  if (!/tabIndex=\{triggerTabIndex\}/.test(levelSrc)) failures.push('level trigger no longer consumes triggerTabIndex')
  if (!pickerSrc.includes('triggerTabIndex: index === active ? 0 : -1')) {
    failures.push('ModelPicker no longer maps active row to tabIndex 0 and others to -1')
  }
  if (!/isValidElement\(trailingRaw\)[\s\S]{0,260}cloneElement\([\s\S]{0,220}triggerTabIndex/.test(pickerSrc)) {
    failures.push('ModelPicker no longer clones the trailing control with the roving tab stop')
  }
  return failures
}
expectGreen('C14 ThinkingLevelRowControl triggerTabIndex wired by ModelPicker', c14Failures)
expectRed(
  'C14 ModelPicker gives every row the same tab stop',
  mutate(modelPicker, 'triggerTabIndex: index === active ? 0 : -1', 'triggerTabIndex: 0'),
  (broken) => c14Failures(thinkingLevel, broken),
)

// ── C15 — OAuthModelsModal monotonic ops, addingRef, focus trap + window Esc ─
function c15Failures(src = oauthModels) {
  const failures = []
  if (!/const opSeqRef = useRef\(0\)/.test(src) || !/const mySeq = \+\+opSeqRef\.current/.test(src)) {
    failures.push('op sequence guard missing')
  }
  if (!/if \(opSeqRef\.current !== mySeq\) return null/.test(src) || !/if \(opSeqRef\.current === mySeq\)/.test(src)) {
    failures.push('stale responses no longer checked against op sequence')
  }
  if (!/if \(addingRef\.current\) return/.test(src) || !/addingRef\.current = true[\s\S]{0,600}finally \{\s*\n\s*addingRef\.current = false/.test(src)) {
    failures.push('addingRef single-flight guard missing')
  }
  if (!/const trapFocus = useCallback/.test(src) || !/if \(e\.key === 'Tab'\) trapFocus\(e\)/.test(src) || !/e\.shiftKey/.test(src)) {
    failures.push('Tab/Shift+Tab focus trap missing')
  }
  if (!/window\.addEventListener\('keydown', onKeyDown\)/.test(src) || !/window\.removeEventListener\('keydown', onKeyDown\)/.test(src)) {
    failures.push('window Escape fallback listener is not registered/cleaned up')
  }
  if (/document\.addEventListener\('keydown'/.test(src)) {
    failures.push('document keydown listener crept back in')
  }
  if (!/if \(e\.defaultPrevented\) return/.test(src)) {
    failures.push('window fallback no longer yields to already-consumed events')
  }
  if (!/e\.preventDefault\(\)\s*\n\s*e\.stopPropagation\(\)\s*\n\s*onClose\(\)/.test(src)) {
    failures.push('dialog Escape branch missing preventDefault/stopPropagation/onClose')
  }
  return failures
}
expectGreen('C15 OAuthModelsModal op-seq + addingRef + focus trap + window Escape', c15Failures)
expectRed(
  'C15 window listener registered on wrong event',
  mutate(oauthModels, "window.addEventListener('keydown', onKeyDown)", "window.addEventListener('keyup', onKeyDown)"),
  c15Failures,
)

// ── C17 — logical CSS properties for thinking/brand; RTL-aware rail tooltip ─
function cssRule(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))
  return match ? match[1] : ''
}
function c17CssFailures(css = appCss) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const failures = []
  const darwinBrand = cssRule(clean, 'html[data-platform="darwin"] .ft-sidebar-brand')
  if (!/padding-inline-start:\s*16px;/.test(darwinBrand) || /padding-left:/.test(darwinBrand)) {
    failures.push('darwin brand clearance is not logical padding-inline-start: 16px')
  }
  const thinkScroll = cssRule(clean, '.ft-assistant-thinking-scroll')
  if (!/padding-block:\s*2px;/.test(thinkScroll) || !/padding-inline:\s*10px 6px;/.test(thinkScroll) || !/border-inline-start:\s*2px solid/.test(thinkScroll)) {
    failures.push('thinking scroll rule lost logical padding/border properties')
  }
  if (/border-left:|padding:\s*2px 6px 2px 10px/.test(thinkScroll)) {
    failures.push('thinking scroll rule uses physical properties again')
  }
  const fullMatch = clean.match(/\.ft-assistant-thinking-full,\s*\.ft-assistant-thinking-expanded\s*\{([^}]*)\}/)
  const full = fullMatch ? fullMatch[1] : ''
  if (!/padding-block:\s*2px;/.test(full) || !/padding-inline:\s*10px 6px;/.test(full) || !/border-inline-start:\s*2px solid/.test(full)) {
    failures.push('thinking expanded rule lost logical padding/border properties')
  }
  if (/border-left:|padding:\s*2px 6px 2px 10px/.test(full)) {
    failures.push('thinking expanded rule uses physical properties again')
  }
  const toggle = cssRule(clean, '.ft-thinking-step-toggle')
  if (!/text-align:\s*start;/.test(toggle) || /text-align:\s*left;/.test(toggle)) {
    failures.push('thinking toggle text-align is not logical start')
  }
  const duration = cssRule(clean, '.ft-thinking-step-duration')
  if (!/margin-inline-start:\s*auto;/.test(duration) || /margin-left:/.test(duration)) {
    failures.push('thinking duration margin is not logical margin-inline-start')
  }
  if (!/\[dir='rtl'\] \.ft-heatmap-body/.test(clean) || !cssRule(clean, '.ft-heatmap-scroll').includes('overflow-x: auto')) {
    failures.push('heatmap LTR pin/scroller rules changed unexpectedly')
  }
  return failures
}
expectGreen('C17 App.css logical thinking/brand rules + untouched heatmap', () => c17CssFailures())
expectRed(
  'C17 thinking rule reverted to border-left',
  mutate(appCss, 'border-inline-start: 2px solid var(--ft-flow-node-border);', 'border-left: 2px solid var(--ft-flow-node-border);'),
  c17CssFailures,
)

function c17RailFailures(src = botRail) {
  const failures = []
  if (!/import \{[^}]*isRtlLocale[^}]*\} from '\.\.\/i18n\/i18n'/.test(src)) {
    failures.push('BotRail no longer imports isRtlLocale')
  }
  if (!/const isRtl =[\s\S]{0,260}isRtlLocale\(locale\)/.test(src)) {
    failures.push('BotRail no longer detects RTL from locale/document')
  }
  if (!src.includes("const tooltipPlacement = isRtl ? 'left' : 'right'")) {
    failures.push('BotRail tooltip placement is not RTL-aware')
  }
  if (!/<Tooltip[\s\S]{0,260}placement=\{tooltipPlacement\}/.test(src)) {
    failures.push('Tooltip no longer consumes tooltipPlacement')
  }
  return failures
}
expectGreen('C17 BotRail tooltip flips placement for RTL', c17RailFailures)
expectRed(
  'C17 BotRail tooltip pinned to right',
  mutate(botRail, "const tooltipPlacement = isRtl ? 'left' : 'right'", "const tooltipPlacement = 'right'"),
  c17RailFailures,
)

// ── C20 — Search expand failure handling + single-row refresh error path ───
function c20SearchFailures(src = searchPanel) {
  const failures = []
  const at = src.indexOf('const loadOlder = useCallback')
  const slice = src.slice(at, src.indexOf('const onResultsScroll = useCallback', at))
  if (!slice.includes('const seq = ++seqRef.current')) failures.push('expand request lost its seq guard')
  if (!/if \(!r\.ok\) \{[\s\S]{0,180}setHasMore\(false\)[\s\S]{0,120}setState\('error'\)[\s\S]{0,120}setMessage\(r\.message\)/.test(slice)) {
    failures.push('expand ok:false result no longer surfaces error + stops pagination')
  }
  if (!/\.catch\(\(err: unknown\) => \{[\s\S]{0,160}if \(seq !== seqRef\.current\) return[\s\S]{0,180}setHasMore\(false\)[\s\S]{0,120}setState\('error'\)/.test(slice)) {
    failures.push('expand rejection no longer guards seq and surfaces error')
  }
  if (!/\.finally\(\(\) => \{[\s\S]{0,100}if \(seq === seqRef\.current\) setExpanding\(false\)/.test(slice)) {
    failures.push('finally no longer guards seq before clearing expanding')
  }
  return failures
}
expectGreen('C20 SearchPanel expand result/rejection seq-guarded errors', c20SearchFailures)
expectRed('C20 expand ok:false treated as success', mutate(searchPanel, 'if (!r.ok) {', 'if (r.ok) {'), c20SearchFailures)

function c20OAuthFailures(src = oauthSection) {
  const failures = []
  if (countOf(src, 'resObj?.ok === false') < 2) {
    failures.push('single-row refreshes no longer check res?.ok === false')
  }
  const blocks = src.match(/const res = await window\.api\.modelAuthOAuthRefreshQuota\((?:row\.id!|FATIAOAI_OAUTH_PROVIDER_ID), true\)\s*\n\s*const resObj[\s\S]{0,1600}?await fetchProviders\(\)/g) ?? []
  if (blocks.length < 2) {
    failures.push(`expected both single-row refresh handlers to await fetchProviders, found ${blocks.length}`)
  }
  for (const block of blocks) {
    const errAt = block.indexOf('if (resObj?.ok === false)')
    const elseAt = block.indexOf('} else {')
    const coolAt = block.indexOf('setCooldowns(prev')
    const fetchAt = block.indexOf('await fetchProviders()')
    if (!(errAt >= 0 && elseAt > errAt && coolAt > elseAt && fetchAt > coolAt)) {
      failures.push('single-row refresh sets cooldown outside the success branch or skips fetchProviders')
    }
    if (!/if \(resObj\?\.ok === false\) \{\s*\n\s*setRefreshError\(/.test(block)) {
      failures.push('single-row refresh failure no longer surfaces refreshError')
    }
  }
  return failures
}
expectGreen('C20 OAuthProvidersSection single-row refresh error skips cooldown, still refreshes', c20OAuthFailures)
expectRed(
  'C20 single-row refresh ignores ok:false',
  mutate(oauthSection, 'if (resObj?.ok === false)', 'if (false)'),
  c20OAuthFailures,
)

console.log(`\nhostUiFixes selfcheck: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
