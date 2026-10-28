#!/usr/bin/env node
/**
 * scripts/afterPackSigning.selfcheck.mjs — QA-1028 plan §6 (lane F) 的门：
 * macOS 包必须带一个**绑到 bundle id 的** ad-hoc 签名，否则 Notification Center
 * 会把后台 run 的通知静默丢弃（#186 用户第 6 条，macbook 实测）。
 *
 * run（仓库根）：node apps/desktop/scripts/afterPackSigning.selfcheck.mjs
 *
 * 为什么这能当门：真签名要 macOS + 证书，本机（Linux）做不到，也不许碰真机
 * （§0 规则 2）。但 `after-pack.cjs` 的 darwin 分支只是 argv 构造，注入一个 exec
 * spy 就能把「调了哪个命令、参数顺序、在 Info.plist 定稿之后」全部钉死 ——
 * 一个 codesign 都不执行（spy 收下就返回 status 0）。
 *
 * 实测前提（本 lane 记录在报告里）：`node_modules/app-builder-lib/out/macPackager.js`
 * 里 `identity === null` 直接 `skipped macOS code signing` 返回 —— electron-builder
 * **不能**表达「ad-hoc 用真 bundle id 签」，所以这一步只能落在 afterPack。
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const here = dirname(fileURLToPath(import.meta.url))
const desktop = join(here, '..')
const repoRoot = join(desktop, '..', '..')
const require = createRequire(import.meta.url)

let failures = 0
const check = (name, cond, detail) => {
  if (cond) {
    console.log(`PASS ${name}`)
  } else {
    failures += 1
    console.error(`FAIL ${name}${detail === undefined ? '' : ` — ${String(detail).slice(0, 400)}`}`)
  }
}

// ── 装配：真 after-pack.cjs + exec spy + 临时 app bundle ────────────────────
const afterPackMod = require(join(desktop, 'scripts', 'after-pack.cjs'))
const afterPack = typeof afterPackMod === 'function' ? afterPackMod : afterPackMod.afterPack

check('after-pack.cjs exports a callable afterPack', typeof afterPack === 'function', typeof afterPack)

const roots = []
const makeBundle = ({ withPlist = true } = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'fatiao-afterpack-'))
  roots.push(root)
  const appPath = join(root, 'Fatiao.app')
  mkdirSync(join(appPath, 'Contents'), { recursive: true })
  if (withPlist) writeFileSync(join(appPath, 'Contents', 'Info.plist'), '<plist/>', 'utf8')
  return { root, appPath }
}

function makeExec({ throwOnSign = false, failOnSign = false, failOnVerify = false } = {}) {
  const calls = []
  const warn = []
  const run = (cmd, args) => {
    calls.push({ cmd, args: [...args] })
    if (cmd === 'codesign' && args.includes('--sign')) {
      if (throwOnSign) throw new Error('codesign exploded')
      if (failOnSign) return { status: 1, stdout: '', stderr: 'code object is not signed at all' }
    }
    if (cmd === 'codesign' && args.includes('-dv')) {
      return { status: 0, stdout: '', stderr: 'Executable=/x Identifier=Electron Signature=adhoc' }
    }
    if (cmd === 'codesign' && args.includes('--verify')) {
      if (failOnVerify) return { status: 1, stdout: '', stderr: 'invalid signature (code or signature have been modified)' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  const ctx = (over = {}) => ({
    electronPlatformName: 'darwin',
    appOutDir: over.root,
    packager: { projectDir: over.root, appInfo: { productFilename: 'Fatiao' } },
    __exec: run,
    ...over,
  })
  return { calls, ctx, warns: warn }
}

const signCalls = (calls) => calls.filter((c) => c.cmd === 'codesign' && c.args.includes('--sign'))
const dvCalls = (calls) => calls.filter((c) => c.cmd === 'codesign' && c.args.includes('-dv'))
const verifyCalls = (calls) => calls.filter((c) => c.cmd === 'codesign' && c.args.includes('--verify'))

try {
  // ── ① darwin：签，argv 顺序钉死 ─────────────────────────────────────────
  {
    const { root, appPath } = makeBundle()
    const { calls, ctx } = makeExec()
    await afterPack(ctx({ root }))
    const signs = signCalls(calls)
    check('darwin: the app bundle is re-signed exactly once', signs.length === 1, JSON.stringify(calls))
    check(
      'darwin: codesign argv is exactly --force --deep --sign - <App.app>',
      signs.length === 1 && signs[0].args.join('\u0000') === ['--force', '--deep', '--sign', '-', appPath].join('\u0000'),
      JSON.stringify(signs[0]?.args),
    )
    const dvs = dvCalls(calls)
    check('darwin: the signature is logged before AND after signing', dvs.length === 2, JSON.stringify(calls))
    check(
      'darwin: the signature diagnostic reads the bundle path (codesign -dv <App.app>)',
      dvs.every((c) => c.args[c.args.length - 1] === appPath),
      JSON.stringify(dvs.map((c) => c.args)),
    )
    const firstSignIdx = calls.findIndex((c) => c.cmd === 'codesign' && c.args.includes('--sign'))
    const firstDvIdx = calls.findIndex((c) => c.cmd === 'codesign' && c.args.includes('-dv'))
    const lastDvIdx = calls.map((c) => c.args.includes('-dv')).lastIndexOf(true)
    check(
      'darwin: the before/after diagnostics straddle the signing call',
      firstDvIdx !== -1 && firstDvIdx < firstSignIdx && lastDvIdx > firstSignIdx,
      JSON.stringify({ firstDvIdx, firstSignIdx, lastDvIdx }),
    )
    // QA-1028 §5：签完必须自证。Electron 44 的 macOS 通知走 UNUserNotificationCenter，
    // d.ts 写明 Notification.getHistory()「requires the application to be code-signed」，
    // 而 `--deep` + ad-hoc 正是可能产出「验不过的签名」的组合。构建日志里必须有这条。
    const verifies = verifyCalls(calls)
    check(
      'darwin: the fresh signature is verified with codesign --verify --strict',
      verifies.length === 1 && verifies[0].args.join('\u0000') === ['--verify', '--strict', '--verbose=2', appPath].join('\u0000'),
      JSON.stringify(verifies.map((c) => c.args)),
    )
    const verifyIdx = calls.findIndex((c) => c.cmd === 'codesign' && c.args.includes('--verify'))
    check('darwin: the verify step runs AFTER signing, never before', verifyIdx > firstSignIdx, JSON.stringify({ firstSignIdx, verifyIdx }))
  }

  // ── ①b 签完验不过 ⇒ 只 warn，构建继续（坏的包也比没包好）─────────────
  {
    const { root } = makeBundle()
    const { calls, ctx } = makeExec({ failOnVerify: true })
    let threw = null
    try {
      await afterPack(ctx({ root }))
    } catch (err) {
      threw = err
    }
    check('darwin: a signature that fails verification does not fail the build', threw === null, threw)
    check('darwin: a broken seal is still reported once (verify runs exactly once)', verifyCalls(calls).length === 1, JSON.stringify(verifyCalls(calls).map((c) => c.args)))
  }

  // ── ② Info.plist 未定稿 ⇒ 绝不签（顺序就是语义）────────────────────────
  {
    const { root } = makeBundle({ withPlist: false })
    const { calls, ctx } = makeExec()
    await afterPack(ctx({ root }))
    check(
      'darwin: a bundle whose Info.plist is not final is never signed',
      signCalls(calls).length === 0,
      JSON.stringify(calls),
    )
  }

  // ── ③ 签名失败/抛错 ⇒ 只 warn，构建继续（坏构建比未签名更糟）───────────
  {
    const { root } = makeBundle()
    const { calls, ctx } = makeExec({ failOnSign: true })
    let threw = null
    try {
      await afterPack(ctx({ root }))
    } catch (err) {
      threw = err
    }
    check('darwin: a non-zero codesign exit does not fail the build', threw === null, threw)
    check('darwin: a failed codesign is attempted exactly once', signCalls(calls).length === 1, JSON.stringify(calls))
    check(
      'darwin: a failed codesign skips the after-diagnostic (no misleading log line)',
      dvCalls(calls).length === 1,
      JSON.stringify(dvCalls(calls)),
    )
    check(
      'darwin: an unsigned bundle is not verified (nothing to verify)',
      verifyCalls(calls).length === 0,
      JSON.stringify(verifyCalls(calls).map((c) => c.args)),
    )
  }
  {
    const { root } = makeBundle()
    const { ctx } = makeExec({ throwOnSign: true })
    let threw = null
    try {
      await afterPack(ctx({ root }))
    } catch (err) {
      threw = err
    }
    check('darwin: a throwing codesign (spawn error) does not fail the build', threw === null, threw)
  }

  // ── ④ 其它平台一律不碰 codesign ────────────────────────────────────────
  {
    const { root } = makeBundle()
    const { calls, ctx } = makeExec()
    await afterPack(ctx({ root, electronPlatformName: 'win32' }))
    check('win32: no codesign call at all', calls.length === 0, JSON.stringify(calls))
  }
  {
    const { root } = makeBundle()
    const { calls, ctx } = makeExec()
    await afterPack(ctx({ root, electronPlatformName: 'linux' }))
    check('linux: no codesign call at all', calls.length === 0, JSON.stringify(calls))
  }

  // ── ⑤ 源码形状：darwin 分支存在且不是死代码路径 ───────────────────────
  {
    const src = readFileSync(join(desktop, 'scripts', 'after-pack.cjs'), 'utf8')
    const code = src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1 ')
    check(
      'after-pack.cjs has an explicit darwin branch',
      /electronPlatformName\s*===\s*'darwin'/.test(code),
      'no electronPlatformName === darwin branch',
    )
    check(
      'the darwin branch signs with the bundle id (codesign --sign -), not a Developer ID',
      /'--sign'/.test(code) && /'--force'/.test(code),
      'codesign argv constants missing',
    )
    check(
      'signing is guarded by the Info.plist existence check (it must run after the plist is final)',
      (() => {
        const i = code.indexOf('function signDarwinBundle(')
        const j = code.indexOf('module.exports = async function afterPack(')
        const body = i !== -1 && j > i ? code.slice(i, j) : ''
        const guard = body.indexOf("Info.plist'")
        const sign = body.indexOf('[...SIGN_ARGS, appPath]')
        return guard !== -1 && sign > guard && /if \(!existsSync\(join\(appPath, 'Contents', 'Info\.plist'\)\)\)/.test(body)
      })(),
      'the plist guard does not precede the signing call',
    )
    check(
      'a codesign failure warns instead of throwing',
      /console\.warn\(/.test(code) && !/throw new Error\([^)]*codesign/i.test(code),
      'after-pack.cjs throws on a signing error',
    )
  }

  // ── ⑥ 两份 electron-builder 配置：mac 块仍逐字节相同 + 通知样式键 ──────
  {
    const ymls = ['electron-builder.yml', 'electron-builder.arm64.yml']
    const macBlocks = ymls.map((name) => {
      const s = readFileSync(join(desktop, name), 'utf8')
      const i = s.indexOf('\nmac:')
      const j = s.indexOf('\nlinux:')
      return i >= 0 && j > i ? s.slice(i, j) : ''
    })
    check('both builder configs still carry a non-empty mac: block', macBlocks.every((b) => b.length > 1), macBlocks.map((b) => b.length).join(','))
    check(
      'the two mac: blocks stay byte-identical',
      macBlocks[0] === macBlocks[1],
      'the mac: block drifted between electron-builder.yml and .arm64.yml',
    )
    for (const [k, name] of ymls.entries()) {
      const mac = macBlocks[k]
      check(
        `${name}: mac.extendInfo declares NSUserNotificationAlertStyle=alert`,
        /^ {4}NSUserNotificationAlertStyle:\s*['"]?alert['"]?\s*$/m.test(mac),
        mac.slice(0, 200),
      )
      check(
        `${name}: identity is still null (electron-builder cannot express ad-hoc; afterPack signs)`,
        /identity:\s*null/.test(mac),
        mac.slice(0, 200),
      )
    }
  }
} finally {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
}

if (failures > 0) {
  console.error(`\n${failures} FAILED`)
  process.exit(1)
}
console.log('\nall good')
