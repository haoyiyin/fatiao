import assert from 'node:assert/strict'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '../../../..')

for (const rel of [
  'apps/desktop/src/main/artifact/exportDialogMessage.ts',
  'apps/desktop/src/main/artifact/exportDialogTitle.ts',
]) {
  const src = readFileSync(join(repoRoot, rel), 'utf8')
  assert.ok(!/^\s*import\b[^;\n]*['"][^'"]*bashGuard['"]/m.test(src), `${rel} must not import bashGuard`)
  assert.ok(/^\s*import\b[^;\n]*['"][^'"]*uiLocale['"]/m.test(src), `${rel} must import uiLocale`)
}
for (const rel of [
  'apps/desktop/src/main/agent/sandbox/hostRunner.ts',
  'apps/desktop/src/main/agent/sandbox/workerHost.ts',
]) {
  const src = readFileSync(join(repoRoot, rel), 'utf8')
  assert.ok(!/^\s*import\b[^;\n]*['"][^'"]*piTools['"]/m.test(src), `${rel} must not import piTools`)
  assert.ok(/^\s*import\b[^;\n]*['"][^'"]*piToolNames['"]/m.test(src), `${rel} must import piToolNames`)
}
for (const rel of [
  'apps/desktop/src/main/agent/uiLocale.ts',
  'apps/desktop/src/main/agent/piToolNames.ts',
]) {
  const src = readFileSync(join(repoRoot, rel), 'utf8')
  assert.ok(!src.includes('@earendil-works/pi-coding-agent'), `${rel} must not reference pi-coding-agent`)
}

const { toApiToolName, fromApiToolName, isMcpToolName, MEMORY_TOOL_NAMES } = await import('./agent/piToolNames.ts')
assert.equal(toApiToolName('mouse.moveTo'), 'mouse_moveTo')
assert.equal(fromApiToolName('mouse_moveTo'), 'mouse.moveTo')
assert.equal(toApiToolName('plugin.weather.get-forecast'), 'plugin_weather_get-forecast')
assert.equal(fromApiToolName('plugin_weather_get-forecast'), 'plugin.weather.get-forecast')
assert.equal(toApiToolName('mcp__srv__tool'), 'mcp__srv__tool')
assert.equal(fromApiToolName('mcp__srv__tool'), 'mcp__srv__tool')
assert.equal(isMcpToolName('mcp__srv__tool'), true)
assert.ok(MEMORY_TOOL_NAMES.includes('memory'))
assert.equal(typeof toApiToolName('skill.author'), 'string')
assert.equal(toApiToolName('skill.author'), 'skill_author')

const { readPluginManifestFile, readPluginManifestFailure } = await import('./pluginManifest.ts')
const tmp = join(tmpdir(), `fatiao-boot-peel-${process.pid}-${Date.now()}`)
try {
  mkdirSync(tmp, { recursive: true })
  const p = join(tmp, 'plugin.json')
  const valid = JSON.stringify({ id: 'test-cache', name: 'Test', version: '1.0.0', api: 2, bricks: ['tools'] })
  writeFileSync(p, valid, 'utf8')
  const a = readPluginManifestFile(tmp)
  const b = readPluginManifestFile(tmp)
  assert.ok(a && b)
  assert.equal(a.name, 'Test')
  assert.notEqual(a, b, 'cached manifest must be cloned')
  a.name = 'MUTATED'
  const c = readPluginManifestFile(tmp)
  assert.equal(c.name, 'Test', 'caller mutation must not poison cache')
  assert.equal(readPluginManifestFailure(tmp), null)
  writeFileSync(p, '{broken', 'utf8')
  assert.notEqual(readPluginManifestFailure(tmp), null)
  assert.equal(readPluginManifestFile(tmp), null)
  writeFileSync(p, valid, 'utf8')
  assert.equal(readPluginManifestFile(tmp)?.id, 'test-cache')
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

console.log('bootPeel.selfcheck: PASS')
