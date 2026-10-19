#!/usr/bin/env node
// Plain-node selfcheck: the Windows pack registers zero tools off win32 and
// familyTools drops its declarations, while keeping its manifest/config page.
// Run: node apps/desktop/resources/plugins/windows/platformGate.selfcheck.mjs
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(pathToFileURL(join(process.cwd(), 'packages/shared/src/index.ts')).href, context)
    }
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const here = dirname(fileURLToPath(import.meta.url))
const manifest = JSON.parse(readFileSync(join(here, 'plugin.json'), 'utf8'))
assert.ok(manifest.bricks.includes('ui'), 'the Windows-only explanation needs the ui brick')
const client = readFileSync(join(here, 'ui', 'client.js'), 'utf8')
assert.ok(client.includes("t('plugin.windows.config.windowsOnly')"), 'config page owns the explanation')
const locales = JSON.parse(readFileSync(join(here, 'locales.json'), 'utf8'))
assert.ok(locales.zh['config.windowsOnly'] && locales.en['config.windowsOnly'], 'explanation is translated')
const backend = await import(pathToFileURL(join(here, 'backend.js')).href)
const tools = []
const services = []
const bridge = {
  require: async () => ({}),
  registerTool: (name) => tools.push(name),
  registerService: (name) => services.push(name),
}
backend.register(bridge)
if (process.platform !== 'win32') {
  assert.equal(tools.length, 0, 'off win32 the pack must expose zero tools')
  assert.equal(services.length, 0, 'off win32 the pack must expose zero Windows services')
}

const { readFamilyDecls } = await import(pathToFileURL(join(process.cwd(), 'apps/desktop/src/main/tools/familyTools.ts')).href)
const root = mkdtempSync(join(tmpdir(), 'windows-gate-'))
try {
  const pack = join(root, 'agent', 'plugins', 'windows')
  mkdirSync(pack, { recursive: true })
  copyFileSync(join(here, 'plugin.json'), join(pack, 'plugin.json'))
  copyFileSync(join(here, 'tools.json'), join(pack, 'tools.json'))
  const decls = readFamilyDecls(root)
  if (process.platform === 'win32') {
    assert.ok(decls.some((d) => d.cap === 'windowsOps'), 'win32 keeps the family declarations')
  } else {
    assert.equal(decls.filter((d) => d.cap === 'windowsOps').length, 0, 'off win32 familyTools declares zero windowsOps')
  }
  console.log(`PASS: windows family gated (${process.platform}: ${tools.length} registered tools)`)
} finally {
  rmSync(root, { recursive: true, force: true })
}
