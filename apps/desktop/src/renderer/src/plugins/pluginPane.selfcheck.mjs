/**
 * Run: node --import tsx apps/desktop/src/renderer/src/plugins/pluginPane.selfcheck.mjs
 *
 * Why: QA-1027 L7 — uninstalling a plugin from the list parked the user on that
 * plugin's config page showing only "Failed to load settings" (`plugins.configLoadError`),
 * with no toast and no way back. Root cause is the row's uninstall Popconfirm: it
 * renders in a portal but still re-enters the React tree, so confirming it ALSO
 * runs the row's `onClick` and sets `selectedId` to the pack that is being
 * deleted. `pluginsList()` itself was fine (44 rows, the chime pack gone).
 *
 * The gate pins both halves of the seam the pane now routes through:
 *   (1) a successful uninstall clears the selection — asserted behaviourally by
 *       simulating the portal-bubble selection the popconfirm causes,
 *   (2) a failed uninstall (ok:false / removed:false / throw) does NOT clear it,
 *   (3) `pluginMissing`/`loadFailureAction` say "back" only when plugins:list
 *       actually answered without the id; an unreadable list keeps the page,
 *   (4) static wiring: the panel feeds `clearSelection: () => setSelectedId(null)`
 *       into runUninstall, and the config page consults loadFailureAction and
 *       calls onBack() on 'back' — the seam being unit-tested must be the one the
 *       product actually uses.
 *
 * Node only, no React/antd/jsdom: this file imports the pure module.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createJiti } from 'jiti'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)

let pass = 0
function check(cond, label) {
  assert.ok(cond, label)
  pass += 1
  console.log('PASS:', label)
}
function eq(actual, expected, label) {
  assert.equal(actual, expected, label)
  pass += 1
  console.log('PASS:', label)
}

const { runUninstall, pluginMissing, loadFailureAction } = await jiti.import('./pluginPane.ts')

const COPY = { success: 'Uninstalled', error: 'Uninstall failed' }

/** Deps recorder. `selection` mimics PluginsPanel's selectedId state. */
function harness(res, { selection = 'three-tone-chime' } = {}) {
  const state = { selection, calls: [], successes: [], errors: [], reloads: 0, refreshes: 0 }
  const deps = {
    remove: async (pluginId) => {
      state.calls.push(`remove:${pluginId}`)
      if (res instanceof Error) throw res
      return res
    },
    clearSelection: () => {
      state.calls.push('clearSelection')
      state.selection = null
    },
    reloadUi: () => {
      state.calls.push('reloadUi')
      state.reloads += 1
    },
    refresh: async () => {
      state.calls.push('refresh')
      state.refreshes += 1
    },
    notify: {
      success: (m) => {
        state.calls.push('success')
        state.successes.push(m)
      },
      error: (m) => {
        state.calls.push('error')
        state.errors.push(m)
      },
    },
    copy: COPY,
  }
  return { state, deps }
}

// (1) happy path: selection is cleared, toast + reload + refresh all happen.
{
  // The popconfirm's confirm click already bubbled into the row's onClick, so by
  // the time the IPC resolves `selection` is the plugin being removed — exactly
  // the state the tester was stuck in.
  const { state, deps } = harness({ ok: true, value: { removed: true } })
  eq(state.selection, 'three-tone-chime', 'precondition: row click selected the doomed plugin')
  const removed = await runUninstall('three-tone-chime', deps)
  eq(removed, true, 'successful uninstall resolves true')
  eq(state.selection, null, 'after successful uninstall selectedPluginId is cleared')
  check(!state.calls.includes('error'), 'no error toast on the success path')
  eq(state.successes.join('|'), COPY.success, 'uninstall success toast fires')
  eq(state.reloads, 1, 'plugin UI reloaded once after uninstall')
  eq(state.refreshes, 1, 'list re-read after uninstall')
  check(
    state.calls.indexOf('clearSelection') < state.calls.indexOf('refresh'),
    'selection is dropped before the list refresh (no dead page renders in between)',
  )
}

// (2) failures never clear the selection — the user stays where they were.
for (const [label, res] of [
  ['ok:false with message', { ok: false, message: 'E_BUSY' }],
  ['removed:false', { ok: true, value: { removed: false, message: 'E_LOCKED' } }],
  ['thrown', new Error('ipc exploded')],
]) {
  const { state, deps } = harness(res)
  const removed = await runUninstall('three-tone-chime', deps)
  eq(removed, false, `${label}: resolves false`)
  eq(state.selection, 'three-tone-chime', `${label}: selection untouched`)
  eq(state.refreshes, 0, `${label}: no list refresh`)
  eq(state.errors.length, 1, `${label}: one error toast`)
  check(!state.successes.length, `${label}: no success toast`)
}
{
  const { state, deps } = harness({ ok: false, message: 'E_BUSY' })
  await runUninstall('x', deps)
  eq(state.errors[0], 'E_BUSY', 'main-side message wins over the generic copy')
}
{
  const { state, deps } = harness(new Error('ipc exploded'))
  await runUninstall('x', deps)
  eq(state.errors[0], COPY.error, 'thrown IPC falls back to the generic copy')
}

// (3) "is it gone?" classification. Only a real answer that lacks the id is a
// removal; a hiccup must not eject the user.
const LIST = { ok: true, value: [{ pluginId: 'agents' }, { pluginId: 'ask' }] }
eq(pluginMissing(LIST, 'three-tone-chime'), true, 'answered list without the id ⇒ missing')
eq(pluginMissing(LIST, 'agents'), false, 'answered list with the id ⇒ present')
eq(pluginMissing({ ok: true, value: [] }, 'three-tone-chime'), true, 'empty list ⇒ missing')
eq(pluginMissing({ ok: false, message: 'E_IPC' }, 'three-tone-chime'), false, 'failed list ⇒ not missing')
eq(pluginMissing({ ok: true, value: 'nope' }, 'three-tone-chime'), false, 'non-array value ⇒ not missing')
eq(pluginMissing(null, 'three-tone-chime'), false, 'null list ⇒ not missing')
eq(pluginMissing(undefined, 'three-tone-chime'), false, 'undefined list ⇒ not missing')
eq(loadFailureAction(LIST, 'three-tone-chime'), 'back', 'config load failure for a vanished plugin leaves the page')
eq(loadFailureAction(LIST, 'agents'), 'showError', 'config load failure for a live plugin shows the error in place')
eq(loadFailureAction(null, 'three-tone-chime'), 'showError', 'unreadable list keeps the page')

// (4) static wiring: the product must use the seam under test.
const panelSrc = readFileSync(join(here, 'PluginsPanel.tsx'), 'utf-8')
const configSrc = readFileSync(join(here, 'PluginConfigPage.tsx'), 'utf-8')
check(
  /import \{[^}]*\brunUninstall\b[^}]*\} from '\.\/pluginPane'/.test(panelSrc),
  'PluginsPanel imports runUninstall from ./pluginPane',
)
check(
  /clearSelection:\s*\(\)\s*=>\s*setSelectedId\(null\)/.test(panelSrc),
  'PluginsPanel wires clearSelection to setSelectedId(null)',
)
check(/await runUninstall\(row\.pluginId, \{/.test(panelSrc), 'PluginsPanel handleRemove routes through runUninstall')
check(
  /if \(loadFailureAction\(listed, pluginId\) === 'back'\) \{\s*onBack\(\)/.test(configSrc),
  'PluginConfigPage calls onBack() when loadFailureAction says the plugin is gone',
)
eq(
  (configSrc.match(/await leaveIfGone\(\)/g) ?? []).length,
  2,
  'both plugins:get failure paths (result and throw) run the vanished check',
)
check(!/pluginsRemove\(\{ pluginId \}\)\) as \{\s*ok: boolean/.test(panelSrc), 'no bypass of runUninstall left in the panel')

console.log(`\n${pass} passed, 0 failed`)
