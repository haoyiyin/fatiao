#!/usr/bin/env node
/**
 * shellFloorLocale selfcheck — run:
 *   node --import tsx apps/desktop/src/main/agent/shellFloorLocale.selfcheck.mjs
 *
 * W3-A: EN UI must not show the Chinese shell-floor. Strings live in
 * shellLadder.ts / bashGuard.ts; the sandboxed worker cannot import tray.ts
 * (electron), so locale reaches it via FATIAO_UI_LOCALE + <dataRoot>/ui-locale.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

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
})

globalThis.__filename = fileURLToPath(new URL('./bashGuard.ts', import.meta.url))
globalThis.__dirname = fileURLToPath(new URL('.', import.meta.url))

const {
  buildShellFloorText,
  buildShellSwitchText,
  shellNote,
  resolveFloorLocale,
} = await import('./shellLadder.ts')
const {
  buildMsysFallbackText,
  buildMsysFallbackCrashText,
  buildFailStopText,
  readUiLocale,
} = await import('./bashGuard.ts')

const here = dirname(fileURLToPath(import.meta.url))
const CJK = /[\u4e00-\u9fff]/

let failed = 0
function check(cond, label) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

// ── resolveFloorLocale ──
check(resolveFloorLocale() === 'zh', 'omitted locale defaults to zh')
check(resolveFloorLocale(null) === 'zh', 'null locale defaults to zh')
check(resolveFloorLocale('') === 'zh', 'empty locale defaults to zh')
check(resolveFloorLocale('zh') === 'zh', 'zh stays zh')
check(resolveFloorLocale('zh-CN') === 'zh', 'zh-CN is zh')
check(resolveFloorLocale('zh-hant') === 'zh', 'zh-hant is zh')
check(resolveFloorLocale('en') === 'en', 'en is en')
check(resolveFloorLocale('en-US') === 'en', 'en-US is en')
check(resolveFloorLocale('ja') === 'en', 'non-zh UI is en')

// ── floor text ──
const zhFloor = buildShellFloorText('cmd')
const zhFloorExplicit = buildShellFloorText('cmd', 'zh')
const enFloor = buildShellFloorText('cmd', 'en')
check(zhFloor.includes('本机没有 bash'), 'buildShellFloorText(cmd) still contains 本机没有 bash')
check(zhFloorExplicit.includes('本机没有 bash'), 'buildShellFloorText(cmd, zh) still contains 本机没有 bash')
check(enFloor.includes('Git Bash'), 'en-floor-contains-Git-Bash')
check(enFloor.includes('cmd.exe'), 'en-floor-contains-cmd.exe')
check(!CJK.test(enFloor), 'en-floor-has-no-CJK')
check(!enFloor.includes('本机没有 bash'), 'en-floor-is-not-the-zh-string')
check(buildShellFloorText('powershell', 'en').includes('Windows PowerShell 5.1'), 'en floor names the 5.1 label')

// ── notes: default zh pins, en has the same syntax facts, no CJK ──
check(shellNote('git-bash') === '', 'bash hosts get no shell note')
check(shellNote('powershell').includes('字面目录名') || shellNote('powershell').includes('不会被展开'), 'zh 5.1 note still names the literal-dir failure')
check(shellNote('powershell').includes('$env:') && shellNote('powershell').includes('%VAR%'), 'zh 5.1 note maps %VAR% → $env:VAR')
const en51 = shellNote('powershell', 'en')
const enPwsh = shellNote('pwsh', 'en')
const enCmd = shellNote('cmd', 'en')
check(!CJK.test(en51), 'en 5.1 note has no CJK')
check(!CJK.test(enPwsh), 'en pwsh note has no CJK')
check(!CJK.test(enCmd), 'en cmd note has no CJK')
check(en51.includes('$env:') && en51.includes('%VAR%'), 'en 5.1 note maps %VAR% → $env:VAR')
check(en51.includes('-Encoding UTF8'), 'en 5.1 note teaches -Encoding UTF8')
check(en51.includes('BOM') && en51.includes('WriteAllText'), 'en 5.1 note names the BOM-free idioms')
check(enPwsh.includes('$env:') && enPwsh.includes('%VAR%'), 'en pwsh note maps %VAR% → $env:VAR')
check(enCmd.includes('%VAR%') && enCmd.includes('$env:'), 'en cmd note keeps %VAR% and warns $env: is PowerShell-only')
check(enCmd.includes('dir') && enCmd.includes('POSIX'), 'en cmd note teaches cmd vs POSIX')

// ── switch / msys / fail-stop ──
const enSwitch = buildShellSwitchText('pwsh', 'cmd', 'en')
check(!CJK.test(enSwitch), 'en switch text has no CJK')
check(enSwitch.includes('PowerShell 7') && enSwitch.includes('cmd.exe'), 'en switch names both shells')
check(buildShellSwitchText('pwsh', 'cmd').includes('启动失败'), 'zh switch keeps 启动失败')
check(buildMsysFallbackText().includes('cmd 语法'), 'zh msys fallback has cmd 语法')
check(buildMsysFallbackText().includes('自动改用 cmd.exe'), 'zh msys fallback has 自动改用 cmd.exe')
check(!CJK.test(buildMsysFallbackText('en')), 'en msys fallback has no CJK')
check(buildMsysFallbackText('en').includes('cmd.exe'), 'en msys fallback has cmd.exe')
check(buildMsysFallbackCrashText().includes('设置 → 沙箱'), 'zh crash text names the sandbox setting')
check(!CJK.test(buildMsysFallbackCrashText('en')), 'en crash text has no CJK')
check(buildMsysFallbackCrashText('en').includes('Settings → Sandbox'), 'en crash text names Settings → Sandbox')
check(buildFailStopText().includes('命令已连续失败'), 'zh fail-stop keeps 命令已连续失败')
check(!CJK.test(buildFailStopText('en')), 'en fail-stop has no CJK')
check(buildFailStopText('en').includes('8 times'), 'en fail-stop names the failure cap')

// ── readUiLocale: file > env > default ──
const prevDr = process.env.FATIAO_DATA_ROOT
const prevLoc = process.env.FATIAO_UI_LOCALE
const tmp = mkdtempSync(join(tmpdir(), 'fatiao-floor-locale-'))
try {
  delete process.env.FATIAO_DATA_ROOT
  delete process.env.FATIAO_UI_LOCALE
  check(readUiLocale() === 'zh', 'readUiLocale defaults to zh')
  process.env.FATIAO_UI_LOCALE = 'en'
  check(readUiLocale() === 'en', 'readUiLocale-env-en')
  process.env.FATIAO_DATA_ROOT = tmp
  writeFileSync(join(tmp, 'ui-locale'), 'zh-CN', 'utf8')
  check(readUiLocale() === 'zh-CN', 'readUiLocale-file-beats-env')
  writeFileSync(join(tmp, 'ui-locale'), 'en', 'utf8')
  check(readUiLocale() === 'en', 'readUiLocale-file-en')
} finally {
  if (prevDr === undefined) delete process.env.FATIAO_DATA_ROOT
  else process.env.FATIAO_DATA_ROOT = prevDr
  if (prevLoc === undefined) delete process.env.FATIAO_UI_LOCALE
  else process.env.FATIAO_UI_LOCALE = prevLoc
  rmSync(tmp, { recursive: true, force: true })
}

// ── wiring: worker must not import tray; tray must persist locale; allowlist forwards env ──
const traySrc = readFileSync(join(here, '..', 'tray.ts'), 'utf8')
const guardSrc = readFileSync(join(here, 'bashGuard.ts'), 'utf8')
const spawnSrc = readFileSync(join(here, 'sandbox', 'spawnSandboxedWorker.ts'), 'utf8')
check(/export function getTrayLocale\(/.test(traySrc), 'tray exports getTrayLocale')
check(traySrc.includes("process.env.FATIAO_UI_LOCALE = loc"), 'tray persistUiLocale writes FATIAO_UI_LOCALE')
check(traySrc.includes("join(dr, 'ui-locale')"), 'tray persistUiLocale writes <dataRoot>/ui-locale')
check(traySrc.includes('persistUiLocale(loc)'), 'setTrayLocale calls persistUiLocale')
check(!/from ['"]\.\/tray['"]/.test(guardSrc) && !/from ['"]\.\.\/tray['"]/.test(guardSrc), 'bashGuard-does-not-import-tray')
check(guardSrc.includes('buildShellFloorText(cand.kind, loc())'), 'bashGuard passes locale into floor text')
check(guardSrc.includes("buildFailStopText(readUiLocale())"), 'bashGuard fail-stop uses readUiLocale')
check(spawnSrc.includes("'FATIAO_UI_LOCALE'"), 'spawn-allowlist-forwards-FATIAO_UI_LOCALE')

if (failed) {
  console.error(`shellFloorLocale.selfcheck FAILED (${failed})`)
  process.exit(1)
}
console.log('shellFloorLocale.selfcheck PASSED')
