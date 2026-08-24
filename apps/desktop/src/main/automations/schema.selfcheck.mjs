#!/usr/bin/env node
/**
 * P9 permissionConfig selfcheck — run:
 *   node apps/desktop/src/main/automations/schema.selfcheck.mjs
 *
 * Exercises the REAL upsertAutomation + resolveAutomationPermission via Node
 * typeless ESM, same resolve-hook mechanism as schedulerMigration.selfcheck.mjs.
 * automationsStore + scheduler stay electron-free at module top level.
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { setAutomationsDataRoot, upsertAutomation } = await import('./automationsStore.ts')
const { resolveAutomationPermission } = await import('./scheduler.ts')

const tmp = mkdtempSync(join(tmpdir(), 'fatiao-schema-'))
setAutomationsDataRoot(tmp)

let failed = 0

function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

// {dfa,never} hard-blocked at write time.
let rejected = false
try {
  upsertAutomation({
    id: 't_dfa_never',
    name: 't',
    goal: 'g',
    permissionConfig: { sandbox: 'danger-full-access', approval: 'never' },
  })
} catch {
  rejected = true
}
check(rejected, '{danger-full-access,never} rejected')

// {wsw,never} accepted.
const wswNever = upsertAutomation({
  id: 't_wsw_never',
  name: 't',
  goal: 'g',
  permissionConfig: { sandbox: 'workspace-write', approval: 'never' },
})
check(
  wswNever.permissionConfig?.sandbox === 'workspace-write' && wswNever.permissionConfig?.approval === 'never',
  '{workspace-write,never} ok',
)

// {wsw,ask} accepted.
const wswAsk = upsertAutomation({
  id: 't_wsw_ask',
  name: 't',
  goal: 'g',
  permissionConfig: { sandbox: 'workspace-write', approval: 'ask' },
})
check(
  wswAsk.permissionConfig?.sandbox === 'workspace-write' && wswAsk.permissionConfig?.approval === 'ask',
  '{workspace-write,ask} ok',
)

// Omit leaves unchanged.
const updated = upsertAutomation({ id: 't_wsw_ask', name: 'renamed' })
check(
  updated.permissionConfig?.approval === 'ask',
  'omit permissionConfig leaves existing value unchanged',
)

// resolveAutomationPermission is constant: unattended = approval-free.
const legacy = resolveAutomationPermission({})
check(
  legacy.approval === 'never' && !('sandbox' in legacy),
  'resolve → { approval: never }, no sandbox key',
)

const storedAsk = resolveAutomationPermission({ permissionConfig: { approval: 'ask' } })
check(
  storedAsk.approval === 'never' && !('sandbox' in storedAsk),
  'resolve → always never even for stored ask',
)

// ── Plugin job schema (C3 schedule capability) ──
const {
  validatePluginJob,
  upsertPluginJob,
  getPluginJob,
  MIN_PLUGIN_INTERVAL_MS,
} = await import('./schema.ts')
const { firePluginJob } = await import('./scheduler.ts')

const goodSchedule = { kind: 'interval', intervalMs: 120_000 }

// pluginSlug must be a safe slug
check(
  validatePluginJob({ id: 'pj1', kind: 'plugin', pluginSlug: 'Bad Slug!', toolName: 't', schedule: goodSchedule, enabled: true }) === null,
  'bad pluginSlug rejected',
)
// toolName must be a safe slug
check(
  validatePluginJob({ id: 'pj2', kind: 'plugin', pluginSlug: 'good', toolName: 'bad name', schedule: goodSchedule, enabled: true }) === null,
  'bad toolName rejected',
)
// only plugin kind is accepted
check(
  validatePluginJob({ id: 'pj3', kind: 'agent', pluginSlug: 'good', toolName: 't', schedule: goodSchedule, enabled: true }) === null,
  'non-plugin kind rejected',
)
// interval floor: <60s clamped up to 60s
const floored = validatePluginJob({ id: 'pj4', kind: 'plugin', pluginSlug: 'good', toolName: 'tool', schedule: { kind: 'interval', intervalMs: 30_000 }, enabled: true })
check(
  !!floored && floored.schedule.kind === 'interval' && floored.schedule.intervalMs === MIN_PLUGIN_INTERVAL_MS,
  'interval <60s clamped to 60s floor',
)
// args object preserved
const withArgs = validatePluginJob({ id: 'pj5', kind: 'plugin', pluginSlug: 'good', toolName: 'tool', schedule: { kind: 'once', at: '2030-01-01T00:00' }, enabled: true, args: { x: 1 } })
check(!!withArgs && withArgs.args && withArgs.args.x === 1, 'args object preserved')
// args must be an object when present
check(
  validatePluginJob({ id: 'pj6', kind: 'plugin', pluginSlug: 'good', toolName: 'tool', schedule: goodSchedule, enabled: true, args: 'nope' }) === null,
  'non-object args rejected',
)
// missing args allowed
const noArgs = validatePluginJob({ id: 'pj7', kind: 'plugin', pluginSlug: 'good', toolName: 'tool', schedule: { kind: 'once', at: '2030-01-01T00:00' }, enabled: true })
check(!!noArgs && noArgs.args === undefined, 'missing args allowed')

// missing tool → warn + skip, no crash
const warnings = []
const origWarn = console.warn
console.warn = (...a) => { warnings.push(a.map(String).join(' ')) }
try {
  const job = upsertPluginJob({ id: 'pj_missing', pluginSlug: 'nope', toolName: 'ghost', schedule: goodSchedule, enabled: true })
  check(!!job, 'upsertPluginJob creates job')
  await firePluginJob('pj_missing')
  const after = getPluginJob('pj_missing')
  check(after?.lastStatus === 'skipped', 'missing tool → lastStatus skipped')
  check(after?.runs?.some((r) => r.status === 'skipped') === true, 'missing tool → skipped run recorded')
  check(warnings.some((w) => /not found/i.test(w)), 'missing tool warns (no crash)')
} finally {
  console.warn = origWarn
}

rmSync(tmp, { recursive: true, force: true })
console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
