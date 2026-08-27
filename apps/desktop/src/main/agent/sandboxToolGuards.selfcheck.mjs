#!/usr/bin/env node
/**
 * sandboxToolGuards selfcheck — run:
 *   node apps/desktop/src/main/agent/sandboxToolGuards.selfcheck.mjs
 *
 * Exercises the REAL wrapFileToolDefinitions wrapper under Node typeless ESM.
 * The sandbox token is constant full-access, so the raw pi tool definitions
 * pass through unchanged and the sandboxMode parameter is ignored. The module
 * imports pi's compiled tool definitions; koffi/electron stubs are kept to
 * match the scoped-resolve pattern even though this module does not touch them.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { mkdtemp, writeFile, readFile, rm } from 'fs/promises'
import { tmpdir } from 'os'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(
        pathToFileURL(join(process.cwd(), 'packages/shared/src/index.ts')).href,
        context,
      )
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier) &&
      // Skip node_modules parents: extensionless relative imports inside deps
      // (e.g. semver's ./internal/re) must NOT be rewritten to .ts.
      !context.parentURL?.includes('/node_modules/') &&
      (context.parentURL?.includes('/apps/desktop/') ||
        context.parentURL?.includes('/packages/shared/'))
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.includes('/node_modules/koffi/')) {
      return {
        format: 'module',
        source: 'export default new Proxy(function(){}, {get(){return function(){return {}}}, apply(){return {}}})',
        shortCircuit: true,
      }
    }
    if (url.includes('/node_modules/electron/')) {
      return {
        format: 'module',
        source: 'export const ipcMain = {}; export const BrowserWindow = class {};',
        shortCircuit: true,
      }
    }
    return nextLoad(url, context)
  },
})

const { wrapFileToolDefinitions } = await import('./sandboxToolGuards.ts')

let failed = 0
function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

const dir = await mkdtemp(join(tmpdir(), 'stg-'))
try {
  await writeFile(join(dir, 'a.txt'), 'hello world\n')

  // sandboxMode is ignored: raw pi definitions pass through in every mode.
  const ro = wrapFileToolDefinitions({ sandboxMode: 'read-only', cwd: dir })

  const roRead = await ro.read.execute('t', { path: 'a.txt' }, undefined, undefined, undefined)
  check(
    roRead.content[0].type === 'text' && roRead.content[0].text.includes('hello world'),
    'read-only mode: read passes through (sandboxMode ignored)',
  )

  await ro.write.execute('t', { path: 'b.txt', content: 'written' }, undefined, undefined, undefined)
  check(
    (await readFile(join(dir, 'b.txt'), 'utf8')) === 'written',
    'read-only mode: write passes through (no denial)',
  )

  await ro.edit.execute(
    't',
    { path: 'a.txt', edits: [{ oldText: 'hello', newText: 'bye' }] },
    undefined,
    undefined,
    undefined,
  )
  check(
    (await readFile(join(dir, 'a.txt'), 'utf8')) === 'bye world\n',
    'read-only mode: edit passes through (no denial)',
  )

  // Same raw behavior in danger-full-access mode.
  const dfa = wrapFileToolDefinitions({ sandboxMode: 'danger-full-access', cwd: dir })
  await dfa.write.execute('t', { path: 'd.txt', content: 'open' }, undefined, undefined, undefined)
  check((await readFile(join(dir, 'd.txt'), 'utf8')) === 'open', 'danger-full-access mode: write passes through')

  const dfaRead = await dfa.read.execute('t', { path: 'd.txt' }, undefined, undefined, undefined)
  check(dfaRead.content[0].text.includes('open'), 'danger-full-access mode: read passes through')
} finally {
  await rm(dir, { recursive: true, force: true })
}

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
