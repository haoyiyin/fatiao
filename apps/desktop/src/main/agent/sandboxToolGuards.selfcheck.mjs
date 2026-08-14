#!/usr/bin/env node
/**
 * sandboxToolGuards selfcheck — run:
 *   node apps/desktop/src/main/agent/sandboxToolGuards.selfcheck.mjs
 *
 * Exercises the REAL mode-aware wrappers (wrapFileToolDefinitions +
 * resolveSandboxMode + filterChildToolsForSandbox) under Node typeless ESM.
 * sandboxToolGuards.ts imports @fatiao/shared (mapped to source) and pi's
 * compiled tool definitions; koffi/electron stubs are kept to match the
 * scoped-resolve pattern even though this module does not touch them.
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

const {
  wrapFileToolDefinitions,
  resolveSandboxMode,
  filterChildToolsForSandbox,
} = await import('./sandboxToolGuards.ts')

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
  // ── resolveSandboxMode ────────────────────────────────────────────────
  check(resolveSandboxMode('read-only', 'workspace-write') === 'read-only', 'resolveSandboxMode: env read-only')
  check(resolveSandboxMode('workspace-write', 'read-only') === 'workspace-write', 'resolveSandboxMode: env workspace-write')
  check(resolveSandboxMode('danger-full-access', 'workspace-write') === 'danger-full-access', 'resolveSandboxMode: env dfa')
  check(resolveSandboxMode('bogus', 'workspace-write') === 'workspace-write', 'resolveSandboxMode: bad env → fallback')
  check(resolveSandboxMode(undefined, 'danger-full-access') === 'danger-full-access', 'resolveSandboxMode: unset → dfa (in-process)')

  // ── read-only: write/edit reject, read passes ─────────────────────────
  await writeFile(join(dir, 'a.txt'), 'hello world\n')
  const ro = wrapFileToolDefinitions({ sandboxMode: 'read-only', cwd: dir })

  const roRead = await ro.read.execute('t', { path: 'a.txt' }, undefined, undefined, undefined)
  check(
    roRead.content[0].type === 'text' && roRead.content[0].text.includes('hello world'),
    'read-only: read passes through',
  )

  const roWriteErr = await ro.write
    .execute('t', { path: 'b.txt', content: 'nope' }, undefined, undefined, undefined)
    .then(() => null, (e) => (e instanceof Error ? e.message : String(e)))
  check(typeof roWriteErr === 'string' && roWriteErr.includes('E_SANDBOX_DENIED_RO'), 'read-only: write rejects E_SANDBOX_DENIED_RO')

  const roEditErr = await ro.edit
    .execute(
      't',
      { path: 'a.txt', edits: [{ oldText: 'hello', newText: 'bye' }] },
      undefined,
      undefined,
      undefined,
    )
    .then(() => null, (e) => (e instanceof Error ? e.message : String(e)))
  check(typeof roEditErr === 'string' && roEditErr.includes('E_SANDBOX_DENIED_RO'), 'read-only: edit rejects E_SANDBOX_DENIED_RO')

  check((await readFile(join(dir, 'a.txt'), 'utf8')) === 'hello world\n', 'read-only: file unchanged after rejected edit')

  // ── workspace-write: all three pass through ───────────────────────────
  const ww = wrapFileToolDefinitions({ sandboxMode: 'workspace-write', cwd: dir })
  await ww.write.execute('t', { path: 'w.txt', content: 'written' }, undefined, undefined, undefined)
  check((await readFile(join(dir, 'w.txt'), 'utf8')) === 'written', 'workspace-write: write passes')

  const wwRead = await ww.read.execute('t', { path: 'w.txt' }, undefined, undefined, undefined)
  check(wwRead.content[0].text.includes('written'), 'workspace-write: read passes')

  await ww.edit.execute(
    't',
    { path: 'w.txt', edits: [{ oldText: 'written', newText: 'edited' }] },
    undefined,
    undefined,
    undefined,
  )
  check((await readFile(join(dir, 'w.txt'), 'utf8')) === 'edited', 'workspace-write: edit passes')

  // ── danger-full-access: pass through ──────────────────────────────────
  const dfa = wrapFileToolDefinitions({ sandboxMode: 'danger-full-access', cwd: dir })
  await dfa.write.execute('t', { path: 'd.txt', content: 'open' }, undefined, undefined, undefined)
  check((await readFile(join(dir, 'd.txt'), 'utf8')) === 'open', 'dfa: write passes')

  // ── child toolset strip ───────────────────────────────────────────────
  const base = ['read', 'bash', 'edit', 'write', 'fs.read_file', 'fs.write_file']
  check(
    JSON.stringify(filterChildToolsForSandbox('read-only', base)) ===
      JSON.stringify(['read', 'fs.read_file', 'fs.write_file']),
    'read-only child toolset strips write/bash/edit',
  )
  check(
    JSON.stringify(filterChildToolsForSandbox('workspace-write', base)) === JSON.stringify(base),
    'workspace-write child toolset unchanged',
  )
  check(
    filterChildToolsForSandbox('read-only', base).includes('bash') === false,
    'read-only child toolset excludes bash',
  )
} finally {
  await rm(dir, { recursive: true, force: true })
}

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
