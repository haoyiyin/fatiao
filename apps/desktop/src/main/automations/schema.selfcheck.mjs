#!/usr/bin/env node
/**
 * schema.selfcheck — S1 plugin-job schema (agent job variant). Run:
 *   node apps/desktop/src/main/automations/schema.selfcheck.mjs
 *
 * Exercises the REAL validatePluginJob / upsertPluginJob / patchPluginJob /
 * removePluginJob from schema.ts via Node typeless ESM. schema.ts is
 * electron-free at module top level, so no electron is loaded. The resolve hook
 * maps extensionless relative specifiers to `.ts` (same mechanism as
 * schedulerMigration.selfcheck.mjs).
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

const {
  validatePluginJob,
  upsertPluginJob,
  getPluginJob,
  patchPluginJob,
  removePluginJob,
  MIN_PLUGIN_INTERVAL_MS,
} = await import('./schema.ts')

const tmp = mkdtempSync(join(tmpdir(), 'fatiao-schema-'))
const { setPluginJobsDataRoot } = await import('./schema.ts')
setPluginJobsDataRoot(tmp)

let failed = 0
function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

const daily = { kind: 'daily', dailyAt: '09:00' }
const onceAt = '2030-01-01T00:00'

// ── plugin kind (unchanged behavior) ──
check(
  validatePluginJob({ id: 'pj1', kind: 'plugin', pluginSlug: 'Bad Slug!', toolName: 't', schedule: daily, enabled: true }) === null,
  'bad pluginSlug rejected',
)
check(
  validatePluginJob({ id: 'pj2', kind: 'plugin', pluginSlug: 'good', toolName: 'bad name', schedule: daily, enabled: true }) === null,
  'bad toolName rejected',
)
check(
  validatePluginJob({ id: 'pj3', kind: 'plugin', pluginSlug: 'good', toolName: 't', schedule: daily, enabled: true, args: 'nope' }) === null,
  'non-object args rejected',
)
check(
  validatePluginJob({ id: 'pj4', kind: 'plugin', pluginSlug: 'good', toolName: 'tool', schedule: { kind: 'once', at: onceAt }, enabled: true, args: { x: 1 } })?.args?.x === 1,
  'args object preserved',
)

// old plugin row without name/sessionId valid
const oldRow = validatePluginJob({ id: 'pj_old', kind: 'plugin', pluginSlug: 'good', toolName: 'tool', schedule: { kind: 'once', at: onceAt }, enabled: true })
check(!!oldRow && oldRow.kind === 'plugin', 'old plugin row without name/sessionId valid')

// plugin row with goal field present → still valid (ignored)
const pluginWithGoal = validatePluginJob({ id: 'pj_g', kind: 'plugin', pluginSlug: 'good', toolName: 'tool', schedule: { kind: 'once', at: onceAt }, enabled: true, goal: 'ignored' })
check(!!pluginWithGoal && pluginWithGoal.kind === 'plugin', 'plugin row with goal field present → valid (ignored)')

// interval 30s clamped to 60s (plugin + agent)
const plugFloored = validatePluginJob({ id: 'pj_f', kind: 'plugin', pluginSlug: 'good', toolName: 'tool', schedule: { kind: 'interval', intervalMs: 30_000 }, enabled: true })
check(!!plugFloored && plugFloored.schedule.kind === 'interval' && plugFloored.schedule.intervalMs === MIN_PLUGIN_INTERVAL_MS, 'plugin interval <60s clamped to 60s floor')
const agentFloored = validatePluginJob({ id: 'ag_f', kind: 'agent', pluginSlug: 'good', goal: 'g', schedule: { kind: 'interval', intervalMs: 30_000 }, enabled: true })
check(!!agentFloored && agentFloored.schedule.kind === 'interval' && agentFloored.schedule.intervalMs === MIN_PLUGIN_INTERVAL_MS, 'agent interval <60s clamped to 60s floor')

// ── agent kind ──
const agentGood = validatePluginJob({ id: 'ag1', kind: 'agent', pluginSlug: 'good', goal: 'do the thing', schedule: daily, enabled: true })
check(!!agentGood && agentGood.kind === 'agent' && agentGood.goal === 'do the thing', 'agent row valid')

// agent missing goal → null
check(
  validatePluginJob({ id: 'ag2', kind: 'agent', pluginSlug: 'good', schedule: daily, enabled: true }) === null,
  'agent row missing goal → null',
)
// agent empty goal → null
check(
  validatePluginJob({ id: 'ag2b', kind: 'agent', pluginSlug: 'good', goal: '', schedule: daily, enabled: true }) === null,
  'agent empty goal → null',
)
// agent toolName present → rejected
check(
  validatePluginJob({ id: 'ag3', kind: 'agent', pluginSlug: 'good', goal: 'g', toolName: 't', schedule: daily, enabled: true }) === null,
  'agent row with toolName → rejected',
)
// agent args present → rejected
check(
  validatePluginJob({ id: 'ag4', kind: 'agent', pluginSlug: 'good', goal: 'g', args: {}, schedule: daily, enabled: true }) === null,
  'agent row with args → rejected',
)
// agent bad skillSlug → null
check(
  validatePluginJob({ id: 'ag5', kind: 'agent', pluginSlug: 'good', goal: 'g', skillSlug: 'Bad Slug!', schedule: daily, enabled: true }) === null,
  'agent bad skillSlug → null',
)
// agent bad modelOverride → null
check(
  validatePluginJob({ id: 'ag6', kind: 'agent', pluginSlug: 'good', goal: 'g', modelOverride: { providerId: 1 }, schedule: daily, enabled: true }) === null,
  'agent bad modelOverride → null',
)
// agent valid skillSlug + modelOverride round-trips
const agentFull = validatePluginJob({ id: 'ag7', kind: 'agent', pluginSlug: 'good', name: 'Run', goal: 'g', skillSlug: 'summarize', modelOverride: { providerId: 'p', modelId: 'm' }, schedule: daily, enabled: true })
check(
  !!agentFull && agentFull.kind === 'agent' && agentFull.skillSlug === 'summarize' && agentFull.modelOverride?.providerId === 'p' && agentFull.modelOverride?.modelId === 'm' && agentFull.name === 'Run',
  'agent skillSlug + modelOverride + name round-trips',
)

// run parse keeps sessionId
const withSess = validatePluginJob({ id: 'ag8', kind: 'agent', pluginSlug: 'good', goal: 'g', schedule: daily, enabled: true, runs: [{ at: 100, status: 'ok', sessionId: 'sess_1' }] })
check(!!withSess && withSess.runs?.[0]?.sessionId === 'sess_1', 'run parse keeps sessionId')

// runs capped at 50
const manyRuns = Array.from({ length: 70 }, (_, i) => ({ at: i + 1, status: 'ok' }))
const capped = validatePluginJob({ id: 'ag9', kind: 'agent', pluginSlug: 'good', goal: 'g', schedule: daily, enabled: true, runs: manyRuns })
check(!!capped && capped.runs?.length === 50, 'runs capped at 50')

// ── upsert / patch / remove ──
const upsAgent = upsertPluginJob({ id: 'uag', kind: 'agent', pluginSlug: 'good', goal: 'scheduled goal', schedule: { kind: 'once', at: onceAt }, enabled: false, lastRunAt: 12345 })
check(upsAgent.kind === 'agent' && upsAgent.goal === 'scheduled goal' && upsAgent.lastRunAt === 12345, 'upsert agent job')
const upsPlug = upsertPluginJob({ id: 'upj', kind: 'plugin', pluginSlug: 'good', toolName: 'tool', schedule: { kind: 'once', at: onceAt }, enabled: true })
check(upsPlug.kind === 'plugin' && upsPlug.toolName === 'tool', 'upsert plugin job (kind default)')

// once re-enable clears lastRunAt (mirrors setAutomationEnabled)
const reenabled = patchPluginJob('uag', { enabled: true })
check(reenabled?.enabled === true && reenabled?.lastRunAt === null, 'once re-enable clears lastRunAt')

// removePluginJob
check(removePluginJob('upj') === true, 'removePluginJob returns true for existing')
check(removePluginJob('upj') === false, 'removePluginJob returns false when absent')
check(getPluginJob('upj') === undefined, 'removed job no longer found')

rmSync(tmp, { recursive: true, force: true })
console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
