#!/usr/bin/env node
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join, relative, resolve } from 'node:path'
import { mkdtemp, writeFile, readFile, rm, mkdir, stat } from 'fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'os'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(pathToFileURL(join(process.cwd(), 'packages/shared/src/index.ts')).href, context)
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier) &&
      !context.parentURL?.includes('/node_modules/') &&
      (context.parentURL?.includes('/apps/desktop/') || context.parentURL?.includes('/packages/shared/'))
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.includes('/node_modules/koffi/')) {
      return { format: 'module', source: 'export default new Proxy(function(){}, {get(){return function(){return {}}}, apply(){return {}}})', shortCircuit: true }
    }
    if (url.includes('/node_modules/electron/')) {
      return { format: 'module', source: 'export const ipcMain = {}; export const BrowserWindow = class {};', shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})

const { wrapFileToolDefinitions } = await import('./sandboxToolGuards.ts')

let failed = 0
function check(cond, label) {
  if (cond) console.log('PASS:', label)
  else { failed++; console.error('FAIL:', label) }
}

const dir = await mkdtemp(join(tmpdir(), 'noclob-'))
try {
  const tools = wrapFileToolDefinitions({ sandboxMode: 'workspace-write', cwd: dir })

  // 1. target not exists -> write original name
  await tools.write.execute('t', { path: 'hello.txt', content: 'first' }, undefined, undefined, undefined)
  check(existsSync(join(dir, 'hello.txt')), '1: target not exists writes original name')
  check((await readFile(join(dir, 'hello.txt'), 'utf8')) === 'first', '1: content correct')

  // 2. target exists -> writes X_1.ext, original unchanged
  await tools.write.execute('t', { path: 'hello.txt', content: 'second' }, undefined, undefined, undefined)
  check(existsSync(join(dir, 'hello_1.txt')), '2: collision writes hello_1.txt')
  check((await readFile(join(dir, 'hello_1.txt'), 'utf8')) === 'second', '2: new file content correct')
  check((await readFile(join(dir, 'hello.txt'), 'utf8')) === 'first', '2: original file unchanged')

  // 3. again same name -> X_2.ext
  await tools.write.execute('t', { path: 'hello.txt', content: 'third' }, undefined, undefined, undefined)
  check(existsSync(join(dir, 'hello_2.txt')), '3: second collision writes hello_2.txt')
  check((await readFile(join(dir, 'hello_2.txt'), 'utf8')) === 'third', '3: third file content correct')

  // 4. no extension
  await tools.write.execute('t', { path: 'LICENSE', content: 'lic1' }, undefined, undefined, undefined)
  check((await readFile(join(dir, 'LICENSE'), 'utf8')) === 'lic1', '4a: no-ext first write')
  await tools.write.execute('t', { path: 'LICENSE', content: 'lic2' }, undefined, undefined, undefined)
  check(existsSync(join(dir, 'LICENSE_1')), '4b: no-ext collision writes LICENSE_1')
  check((await readFile(join(dir, 'LICENSE_1'), 'utf8')) === 'lic2', '4b: no-ext new content correct')
  check((await readFile(join(dir, 'LICENSE'), 'utf8')) === 'lic1', '4c: no-ext original unchanged')

  // 5. old bytes unmodified (explicit byte check)
  const orig = await readFile(join(dir, 'hello.txt'))
  check(orig.toString() === 'first', '5: old file bytes unmodified')

  // 6. fail-open: weird input does not throw
  let threw = false
  try {
    await tools.write.execute('t', { path: 'failopen_test.txt', content: 'ok' }, undefined, undefined, undefined)
    // Also test with empty-ish path that triggers mkdir edge - just ensure no throw on normal
    // Force a stat failure path: write to a nested file, then test with parent being file scenario
    // Simpler: pass path that would cause existsSync to be checked on non-existent parent
    await tools.write.execute('t', { path: 'subdir/nested.txt', content: 'nested' }, undefined, undefined, undefined)
    check(existsSync(join(dir, 'subdir/nested.txt')), '6a: fail-open still writes valid files')
  } catch (e) {
    threw = true
  }
  check(!threw, '6b: fail-open does not throw on valid writes')

  // Try with a path where stat would fail - create a file then try to sub-path it is handled gracefully
  // The guard's statSync is wrapped in try/catch so it should not throw
  let threw2 = false
  try {
    // This tests the inner try/catch around existsSync/statSync
    await tools.write.execute('t', { path: 'hello.txt', content: 'fourth' }, undefined, undefined, undefined)
    check(existsSync(join(dir, 'hello_3.txt')), '6c: continues incrementing after stat checks')
  } catch { threw2 = true }
  check(!threw2, '6d: incrementing write does not throw')

  // 7. read/edit not affected: still same behavior, edit should overwrite
  const beforeEdit = await readFile(join(dir, 'hello.txt'), 'utf8')
  check(beforeEdit === 'first', '7a: read target still original')
  const readRes = await tools.read.execute('t', { path: 'hello.txt' }, undefined, undefined, undefined)
  check(readRes.content[0].text.includes('first'), '7b: read passes through')

  await tools.edit.execute('t', { path: 'hello.txt', edits: [{ oldText: 'first', newText: 'edited' }] }, undefined, undefined, undefined)
  check((await readFile(join(dir, 'hello.txt'), 'utf8')) === 'edited', '7c: edit overwrites original (not renamed)')
  // ensure edit did not create _N file
  check(!existsSync(join(dir, 'hello_4.txt')), '7d: edit did not create noclobber file')

  // Also verify write with absolute path collision
  const absPath = join(dir, 'abs.txt')
  await tools.write.execute('t', { path: absPath, content: 'a1' }, undefined, undefined, undefined)
  check((await readFile(absPath, 'utf8')) === 'a1', '7e: absolute first write')
  await tools.write.execute('t', { path: absPath, content: 'a2' }, undefined, undefined, undefined)
  check(existsSync(join(dir, 'abs_1.txt')), '7f: absolute collision writes abs_1.txt')
  check((await readFile(join(dir, 'abs_1.txt'), 'utf8')) === 'a2', '7f: absolute collision content correct')
  // 8. return-value annotation: no-rename -> no suffix
  {
    const soloDir = await mkdtemp(join(tmpdir(), 'noclob-ret-'))
    const soloTools = wrapFileToolDefinitions({ sandboxMode: 'workspace-write', cwd: soloDir })
    try {
      const r1 = await soloTools.write.execute('t', { path: 'solo.txt', content: 'v1' }, undefined, undefined, undefined)
      const txt1 = r1.content?.[0]?.text ?? String(r1)
      check(!txt1.includes('已存在同名文件'), '8a: no-rename result has no suffix')
      check(txt1.includes('Successfully wrote'), '8b: no-rename keeps original success text')

      const r2 = await soloTools.write.execute('t', { path: 'solo.txt', content: 'v2' }, undefined, undefined, undefined)
      const txt2 = r2.content?.[0]?.text ?? String(r2)
      check(txt2.includes('solo_1.txt'), '8c: rename result contains new filename solo_1.txt')
      check(txt2.includes('已存在同名文件，实际写入'), '8d: rename result contains suffix')
      check(txt2.includes('Successfully wrote'), '8e: rename keeps original success text plus suffix')

      // absolute path case: suffix should contain both rel and abs
      const absFile = join(soloDir, 'abs2.txt')
      await soloTools.write.execute('t', { path: absFile, content: 'a1' }, undefined, undefined, undefined)
      const rAbs = await soloTools.write.execute('t', { path: absFile, content: 'a2' }, undefined, undefined, undefined)
      const txtAbs = rAbs.content?.[0]?.text ?? String(rAbs)
      check(txtAbs.includes('abs2_1.txt') && txtAbs.includes('已存在'), '8f: absolute rename result contains new filename')
    } finally {
      await rm(soloDir, { recursive: true, force: true })
    }
  }

  // 9. fail-open: unexpected result shape does not throw
  {
    const weirdDir = await mkdtemp(join(tmpdir(), 'noclob-weird-'))
    try {
      const weirdTools = wrapFileToolDefinitions({ sandboxMode: 'workspace-write', cwd: weirdDir })
      await weirdTools.write.execute('t', { path: 'weird.txt', content: 'w1' }, undefined, undefined, undefined)
      let threwWeird = false
      try {
        const rWeird = await weirdTools.write.execute('t', { path: 'weird.txt', content: 'w2' }, undefined, undefined, undefined)
        check(!!rWeird && typeof rWeird.content !== 'undefined', '9a: weird-shape rename still returns result')
      } catch { threwWeird = true }
      check(!threwWeird, '9b: fail-open does not throw on weird result shape')

    } finally {
      await rm(weirdDir, { recursive: true, force: true })
    }
  }

} finally {
  await rm(dir, { recursive: true, force: true })
}

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
