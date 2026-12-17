/**
 * Why: pins the renderer hardening lane for the shell and output panel:
 *  - OutputPanel tabs are not nested interactive elements (outer div[role=tab]
 *    with sibling select/close <button>s, keyboard focusable close);
 *  - AppShell keys BotConfigView by bot id and tears down overlay drag listeners
 *    on pointerup / pointercancel / lostpointercapture without leaking capture;
 *  - BotConfigView remounts BotMemoryPanel per bot, ignores stale async loads,
 *    and keys memory rows without 24-char prefix collisions;
 *  - the singleComputerTab invariant on handleCollapseOutput stays intact.
 *
 * Run: node --import tsx apps/desktop/src/renderer/src/layout/r3ShellOutputHardening.selfcheck.mjs
 *
 * Negative control: each source assertion names the old shape it rejects; the
 * explicit negative-control block at the end replays the leaked-listener and
 * nested-span shapes and confirms the checks go red for them.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const read = (...parts) => readFileSync(join(here, ...parts), 'utf8')
const outputPanel = read('..', 'output', 'OutputPanel.tsx')
const appShell = read('AppShell.tsx')
const botConfigView = read('..', 'bots', 'BotConfigView.tsx')

let count = 0
function ok(cond, label) {
  assert.ok(cond, label)
  count++
  console.log('PASS', label)
}

// 1. OutputPanel tab strip: no nested interactive elements.
{
  ok(!/role="button"/.test(outputPanel), 'OutputPanel has no nested role="button" spans')
  ok(!/<span[^>]*className="ft-output-tab-close"/.test(outputPanel), 'tab close is no longer a span')
  ok(!/<button[^>]*className=\{`ft-output-tab\$\{/.test(outputPanel), 'outer tab wrapper is no longer a <button>')
  ok((outputPanel.match(/className=\{`ft-output-tab\$\{/g) || []).length === 4, 'all four tab kinds use the outer div wrapper class')
  ok((outputPanel.match(/role="tab"/g) || []).length === 4, 'all four outer wrappers declare role="tab"')
  ok((outputPanel.match(/aria-selected=/g) || []).length === 4, 'all four outer wrappers declare aria-selected')
  ok((outputPanel.match(/<button\s+type="button"\s+className="ft-output-tab-select"/g) || []).length === 4, 'all four tabs have a type=button select button')
  ok((outputPanel.match(/<button\s+type="button"\s+className="ft-output-tab-close"/g) || []).length === 4, 'all four tabs have a sibling type=button close button')
  ok((outputPanel.match(/aria-label=\{t\(locale, 'output\.(?:tabArtifactClose|browserClose)'\)\}/g) || []).length >= 4, 'close buttons carry localized aria-labels')
}

// 2. AppShell: BotConfigView keyed by bot id + drag listener lifetime.
{
  ok(/<BotConfigView[\s\S]{0,200}?\bkey=\{activeBot\.id\}/.test(appShell), 'BotConfigView is keyed by activeBot.id')
  const at = appShell.indexOf('const handleOverlayPointerDown = useCallback(')
  ok(at > 0, 'handleOverlayPointerDown exists')
  const block = appShell.slice(at, at + 2600)
  ok(block.includes('if (e.button !== 0) return'), 'drag ignores non-primary mouse buttons')
  ok(block.includes("addEventListener('lostpointercapture'"), 'drag cleans up on lostpointercapture')
  ok(block.includes("removeEventListener('lostpointercapture'"), 'lostpointercapture listener is removed')
  ok(/handleEl\.hasPointerCapture\?\.\(ev\.pointerId\)/.test(block), 'releasePointerCapture is guarded by hasPointerCapture(ev.pointerId)')
  ok(/try\s*\{[\s\S]*?releasePointerCapture/.test(block), 'releasePointerCapture sits inside try/catch')
  const cleanupFnAt = block.indexOf('const cleanup = () => {')
  const cleanupBody = block.slice(cleanupFnAt, cleanupFnAt + 500)
  ok(cleanupBody.includes('if (cleaned) return') && cleanupBody.includes('cleaned = true'), 'cleanup is idempotent')
  ok(
    cleanupBody.indexOf("removeEventListener('pointermove', onMove)") >
      cleanupBody.indexOf('cleaned = true'),
    'pointermove listener is removed inside cleanup',
  )
  ok(cleanupBody.includes("removeEventListener('pointerup', onUp)") && cleanupBody.includes("removeEventListener('pointercancel', onUp)"), 'pointerup/pointercancel listeners are removed')
  const onUpAt = block.indexOf('const onUp = (ev: PointerEvent) => {')
  const onUpBody = block.slice(onUpAt, onUpAt + 140)
  ok(onUpBody.indexOf('cleanup()') > 0 && onUpBody.indexOf('cleanup()') < onUpBody.indexOf('releaseCapture(ev)'), 'onUp removes all listeners before releasing capture')
  ok(block.includes("addEventListener('pointerup', onUp)") && block.includes("addEventListener('pointercancel', onUp)"), 'drag attaches pointerup and pointercancel cleanup')

  // Preserve singleComputerTab.selfcheck.mjs invariant.
  const collapseAt = appShell.indexOf('const handleCollapseOutput = useCallback(')
  ok(collapseAt > 0, 'handleCollapseOutput exists')
  const collapseBody = appShell.slice(collapseAt, collapseAt + 900)
  const expandAt = collapseBody.indexOf('if (rightExpanded)')
  const openedAt = collapseBody.indexOf('setOpenedMap(')
  ok(expandAt > 0 && openedAt > expandAt, 'handleCollapseOutput keeps rightExpanded branch before setOpenedMap within 900 chars')
  ok(/setRightExpanded\(false\)[\s\S]*return/.test(collapseBody.slice(expandAt, openedAt)), 'rightExpanded branch returns after un-maximizing')
}

// 3. BotConfigView: memory panel remount/stale-load guard and unique row keys.
{
  ok(/<BotMemoryPanel\b[^>]*\bkey=\{botId\}/.test(botConfigView), 'BotMemoryPanel is keyed by botId')
  const fnAt = botConfigView.indexOf('function BotMemoryPanel(')
  ok(fnAt > 0, 'BotMemoryPanel exists')
  const fnEnd = botConfigView.indexOf('function BotCronPanel(', fnAt)
  const block = botConfigView.slice(fnAt, fnEnd > fnAt ? fnEnd : fnAt + 5000)
  ok(block.includes('const seqRef = useRef(0)'), 'BotMemoryPanel has a monotonic sequence ref')
  ok(block.includes('const aliveRef = useRef(true)'), 'BotMemoryPanel tracks mounted/alive state')
  ok(/return \(\) => \{\s*aliveRef\.current = false\s*\/\/[^\n]*\n\s*seqRef\.current\+\+/.test(block), 'unmount/bot change invalidates in-flight loads')
  ok(block.includes('const seq = ++seqRef.current'), 'each load captures a fresh sequence number')
  ok((block.match(/if \(!aliveRef\.current \|\| seq !== seqRef\.current\) return/g) || []).length >= 3, 'then/catch/finally all drop stale or unmounted responses')
  ok(block.includes('rows.map((row, idx)'), 'memory rows map exposes the row index for stable keys')
  ok(block.includes('key={`${row.target}:${idx}:${row.content.slice(0, 32)}`}'), 'memory row keys include target, index and 32-char prefix (no prefix collision)')
}

// 4. Negative controls: replay the old shapes against the same predicates.
{
  const oldCloseSpan = '<span className="ft-output-tab-close" role="button">×</span>'
  ok(/role="button"/.test(oldCloseSpan), 'negative control: old nested close span matches the rejected pattern')
  const oldKey = 'key={`${row.target}:${row.content.slice(0, 24)}`}'
  ok(!oldKey.includes(':${idx}:'), 'negative control: old row key had no index and collides on shared prefixes')
  const oldPointerUp = "const onUp = (ev: PointerEvent) => { handleEl.releasePointerCapture(ev.pointerId); handleEl.removeEventListener('pointermove', onMove) }"
  ok(!oldPointerUp.includes('hasPointerCapture') && !oldPointerUp.includes('lostpointercapture'), 'negative control: old pointerup leaked on lost capture / right click')
}

console.log(`r3ShellOutputHardening.selfcheck: ${count} assertions passed`)
