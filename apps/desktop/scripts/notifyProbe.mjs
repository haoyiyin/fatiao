#!/usr/bin/env node
/**
 * scripts/notifyProbe.mjs — QA-1028 §5 的真机取证器（macOS 后台 run 通知）。
 *
 *   node apps/desktop/scripts/notifyProbe.mjs [--app /path/to/Fatiao.app] [--json]
 *   npx electron apps/desktop/scripts/notifyProbe.mjs [--app ...]      # 活的半边
 *
 * 为什么需要它：用户连着两次在 MacBook 上报「后台任务跑完没有通知」，而开发侧**没有
 * 任何观测点**——`show()` 不抛就什么都不知道。Electron 44 把 macOS 通知改成了
 * UNUserNotificationCenter（`node_modules/electron/electron.d.ts`：`id` 映射
 * `UNNotificationRequest.identifier`），d.ts 对 `Notification.getHistory()` 写得很死：
 *
 *   > Like all macOS notification APIs, this method requires the application to be
 *   > code-signed. In unsigned development builds, notifications are not delivered to
 *   > Notification Center and this method will resolve with an empty array.
 *
 * 所以一次运行必须同时抖出两层证据，缺一层就无法判定：
 *   静态（plain node）：`codesign -dv` 的 Identifier / Info.plist 是否被签名覆盖 /
 *     `CFBundleIdentifier` / `codesign --verify --strict` / 指定要求（designated
 *     requirement）。「Identifier=Electron」或「Info.plist=not bound」= 这个包永远
 *     不会有 toast，无论代码怎么写。
 *   活的（Electron main）：`Notification.isSupported()`、真实 `getHistory()` 里有没有
 *     我们那条 id、`createBackgroundNotifier` 的真实返回值（notified/reason/degraded/
 *     delivered）、窗口焦点、以及 `app.getPath('exe')` 是否真的在某个 `.app` 里。
 *
 * 它**不修改系统状态**：不装/不删通知权限，不 `killall usernotificationsd`，只在
 * 需要重注册时把那条命令打印出来（§5 要求「report WITHOUT doing it silently」）。
 *
 * 非 darwin（Linux/Windows 开发机、CI）：第一行打印 `not darwin ⇒ nothing to probe`
 * 后退出 0，自检在哪儿都能跑完。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const argv = process.argv.slice(2)
const asJson = argv.includes('--json')
const appArgIdx = argv.indexOf('--app')
const appArg = appArgIdx >= 0 ? argv[appArgIdx + 1] : undefined

/** 收集到的所有观测点（`--json` 时原样输出）。 */
const report = { platform: process.platform, darwin: process.platform === 'darwin', bundle: {}, live: {}, verdict: [] }
const lines = []
const say = (line = '') => {
  lines.push(line)
  if (!asJson) console.log(line)
}
const field = (k, v) => {
  say(`  ${k}: ${v === undefined ? '(unknown)' : typeof v === 'string' ? v : JSON.stringify(v)}`)
}

function sh(cmd, args) {
  // `codesign -dv` writes its report to **stderr** and still exits 0, so a
  // stdout-only capture silently yields `(unknown)` for every field on a REAL
  // Mac (measured 2026-10-28: Identifier/Signature/TeamIdentifier all unknown
  // while `--verify --strict` said OK). Both streams are merged here so the
  // parse sees the report regardless of which one the tool chose.
  const r = spawnSync(cmd, args, { encoding: 'utf8' })
  const out = `${r.stdout || ''}${r.stderr || ''}`
  return { status: typeof r.status === 'number' ? r.status : -1, out }
}

/** `codesign -dv --verbose=4` 把报告写到 stderr：`Key=value` 一行一个。 */
export function parseCodesignDv(text) {
  const map = {}
  for (const line of `${text || ''}`.split(/\r?\n/)) {
    const m = /^([A-Za-z][A-Za-z0-9 .-]*?)=(.*)$/.exec(line.trim())
    if (m) map[m[1].trim()] = m[2].trim()
  }
  return map
}

/** Info.plist 里我们要的那几个键（`plutil -convert json` 输出的是扁平 JSON）。 */
export const PLIST_KEYS = ['CFBundleIdentifier', 'CFBundleExecutable', 'CFBundleName', 'LSUIElement', 'NSUserNotificationAlertStyle']

export function readPlist(plistPath) {
  const r = sh('plutil', ['-convert', 'json', '-o', '-', plistPath])
  if (r.status !== 0) return { error: r.out.trim().split(/\r?\n/)[0] || 'plutil failed' }
  try {
    const json = JSON.parse(r.out)
    const picked = {}
    for (const k of PLIST_KEYS) if (json[k] !== undefined) picked[k] = json[k]
    return picked
  } catch (err) {
    return { error: `plist is not JSON: ${err instanceof Error ? err.message : String(err)}` }
  }
}

/** `app.getPath('exe')` → 它所在的 `.app` 根（不在 bundle 里 ⇒ undefined）。 */
export function bundleRootOfExe(exe) {
  const m = /^(.*\.app)\/Contents\/MacOS\/[^/]+$/.exec(typeof exe === 'string' ? exe : '')
  return m ? m[1] : undefined
}

/** 没给 --app 时的候选：打包产物目录里最可能的那个。 */
export function guessBundle(desktopDir) {
  const candidates = [
    join(desktopDir, 'dist-electron', 'mac-arm64', 'Fatiao.app'),
    join(desktopDir, 'dist-electron', 'mac', 'Fatiao.app'),
    join(desktopDir, 'dist-electron', 'mac-universal', 'Fatiao.app'),
  ]
  return candidates.find((p) => existsSync(p))
}

function probeBundle(appPath) {
  if (!appPath) {
    say('bundle: (not found) — pass --app /path/to/Fatiao.app')
    report.bundle = { found: false }
    return
  }
  const plistPath = join(appPath, 'Contents', 'Info.plist')
  report.bundle = { path: appPath, exists: existsSync(appPath), plist: existsSync(plistPath) }
  say(`bundle: ${appPath}`)
  if (!report.bundle.plist) {
    say('bundle: no Contents/Info.plist — not an .app bundle')
    return
  }
  const plist = readPlist(plistPath)
  report.bundle.plist = plist
  const dv = parseCodesignDv(sh('codesign', ['-dv', '--verbose=4', appPath]).out)
  report.bundle.codesign = dv
  const verify = sh('codesign', ['--verify', '--strict', '--verbose=2', appPath])
  report.bundle.verifyStrict = { status: verify.status, output: verify.out.trim() }
  const reqs = sh('codesign', ['-d', '--requirements', '-', appPath])
  report.bundle.designatedRequirement = reqs.out.trim()

  say('── signature / bundle identity ──')
  field('CFBundleIdentifier (Info.plist)', plist.CFBundleIdentifier)
  field('codesign Identifier', dv.Identifier)
  field('codesign Signature', dv.Signature)
  field('codesign TeamIdentifier', dv.TeamIdentifier)
  field('codesign Info.plist (sealed?)', dv['Info.plist'] || dv['Info.plist entries'])
  field('codesign Authority', dv.Authority)
  field('codesign --verify --strict', verify.status === 0 ? 'OK' : `FAILED (status ${verify.status}) ${verify.out.trim()}`)
  field('LSUIElement', plist.LSUIElement)
  field('NSUserNotificationAlertStyle', plist.NSUserNotificationAlertStyle)
  field('designated requirement', report.bundle.designatedRequirement || '(none)')

  const id = plist.CFBundleIdentifier
  const sigId = dv.Identifier
  if (!sigId || sigId !== id) {
    report.verdict.push(
      `signature identifier (${sigId || 'none'}) does not match CFBundleIdentifier (${id || 'none'}) — ` +
        'usernotificationsd will not attribute a delivered notification to this app. Re-run the packaging ' +
        'step (scripts/after-pack.cjs re-signs) and re-probe.',
    )
  }
  if (/not bound/i.test(dv['Info.plist'] || '')) {
    report.verdict.push(
      'codesign reports "Info.plist=not bound" — the signature was produced BEFORE Info.plist was final ' +
        '(or by a tool that does not seal it). Notifications are dropped for such a bundle.',
    )
  }
  if (/^Electron$/.test(sigId || '') || /^Electron$/.test(id || '')) {
    report.verdict.push(
      'this is the Electron DEV binary (Identifier=Electron) — it can never show a toast under the product ' +
        'name/bundle id. Probe the packaged Fatiao.app instead: --app /path/to/Fatiao.app',
    )
  }
  if (verify.status !== 0) {
    report.verdict.push(
      'codesign --verify --strict FAILED — an invalid signature is the documented reason macOS drops ' +
        'notifications (electron.d.ts, Notification.getHistory). Fix the signature before blaming the code.',
    )
  }
}

async function probeLive() {
  const { app, BrowserWindow, Notification } = await import('electron')
  await app.whenReady()
  const exe = app.getPath('exe')
  const bundleRoot = bundleRootOfExe(exe)
  const windows = BrowserWindow.getAllWindows()
  const focused = windows.length > 0 ? windows[0].isFocused() === true : null
  report.live = {
    electron: process.versions.electron,
    node: process.versions.node,
    exe,
    bundleRoot: bundleRoot || null,
    packaged: Boolean(bundleRoot),
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
    windowCount: windows.length,
    windowFocused: focused,
    isSupported: typeof Notification.isSupported === 'function' ? Notification.isSupported() : undefined,
  }
  say('── live (Electron main) ──')
  field('electron / node', `${report.live.electron} / ${report.live.node}`)
  field('app.getPath(exe)', exe)
  field('packaged .app root', bundleRoot || '(NOT in a .app bundle)')
  field('app.getAppPath()', report.live.appPath)
  field('windows / first window focused', `${windows.length} / ${focused}`)
  field('Notification.isSupported()', report.live.isSupported)
  if (!bundleRoot) {
    report.verdict.push(
      'running outside a .app bundle (dev `npx electron`): macOS notification APIs need a code-signed ' +
        'bundle, so the live half below can only prove the CODE path, never delivery. Static half on the ' +
        'real Fatiao.app is the delivery evidence.',
    )
  }

  // 真的跑一遍产品的 notifier：焦点强制成「不在前台」，否则前台闸门会直接跳过。
  let result
  try {
    // dev（npx electron）能直接吃 TS 源；打包版里没有 src/*.ts ⇒ 走下面的 fallback。
    const mod = await import('../src/main/notify/backgroundNotice.ts')
    const notifier = mod.createBackgroundNotifier({
      isWindowFocused: () => false,
      getWindow: () => windows[0],
      locale: () => app.getLocale(),
      platform: process.platform,
    })
    result = await notifier.notifyRunDone({
      sessionId: 'notify-probe',
      title: 'notifyProbe',
      ok: true,
      turnId: `probe-${Date.now().toString(36)}`,
    })
    report.live.resultSource = 'src/main/notify/backgroundNotice.ts'
  } catch (err) {
    // 打包版没有 TS 源码：用同样的选项直接发一条，证明 Electron 这半边。
    const n = new Notification({
      title: 'notifyProbe',
      body: 'fatiao notify probe',
      id: `fatiao-probe-${Date.now().toString(36)}`,
      groupId: 'fatiao.probe',
    })
    n.show()
    result = { notified: true, note: 'raw Notification fallback (product module not importable here)' }
    report.live.resultSource = `raw Notification — ${err instanceof Error ? err.message : String(err)}`
  }
  report.live.notifyResult = result
  say('── notify result (product notifier, focus forced to background) ──')
  field('source', report.live.resultSource)
  field('notified', result?.notified)
  field('reason', result?.reason)
  field('delivered', result?.delivered)
  field('degraded', result?.degraded)

  // 独立的第二证据：Notification Center 里现在到底有什么。
  let history = null
  try {
    if (typeof Notification.getHistory === 'function') {
      const list = await Notification.getHistory()
      history = Array.isArray(list) ? list.map((n) => ({ id: n.id, title: n.title })) : []
    }
  } catch (err) {
    history = { error: err instanceof Error ? err.message : String(err) }
  }
  report.live.history = history
  say('── Notification Center history (delivered & still there) ──')
  field('entries', Array.isArray(history) ? history.length : history)

  if (Array.isArray(history)) {
    const delivered = result?.delivered === true
    if (!bundleRoot) {
      report.verdict.push('history is meaningless outside a signed .app (see above) — expected to be empty.')
    } else if (delivered) {
      report.verdict.push(
        'the notice IS in Notification Center (delivered:true). If you saw no banner: Focus/Do Not Disturb, ' +
          'or System Settings ▸ Notifications ▸ Fatiao is off / on "None".',
      )
    } else {
      report.verdict.push(
        'show() was accepted but the notice is NOT in Notification Center. Order of suspicion: (1) System ' +
          'Settings ▸ Notifications ▸ Fatiao missing or off, (2) stale usernotificationsd registration for ' +
          'this bundle id from an earlier ad-hoc/Electron build. For (2): quit the app, run `killall ' +
          'usernotificationsd`, relaunch, re-run this probe. NOT executed by this script.',
      )
    }
  }
}

/** 只有被直接执行时才做探测：selfcheck 会 import 这个文件拿纯函数（不能跑副作用）。 */
const invokedDirectly = (() => {
  try {
    return fileURLToPath(import.meta.url) === realpathSync(process.argv[1] ?? '')
  } catch {
    return false
  }
})()

async function main() {
  if (!report.darwin) {
    say('not darwin ⇒ nothing to probe')
  } else {
    say('── static (bundle on disk) ──')
    probeBundle(appArg || guessBundle(join(here, '..')) || undefined)
  }

  if (report.darwin && process.versions.electron) {
    try {
      await probeLive()
    } catch (err) {
      report.verdict.push(`live probe failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  } else if (report.darwin) {
    say('── live (Electron main) ──')
    say('  skipped: run the same file under Electron to get isSupported()/notifyResult/history:')
    say(`    npx electron apps/desktop/scripts/notifyProbe.mjs${appArg ? ` --app ${appArg}` : ''}`)
    say('  (a packaged Fatiao.app cannot execute this file; trigger a real background run instead and read')
    say('   the "[notice] darwin" log line + the notifyRunDone result, which now carries delivered.)')
  }

  say('')
  say('── verdict ──')
  if (report.verdict.length === 0) say('  nothing conclusive — attach the lines above to the report')
  else for (const v of report.verdict) say(`  • ${v}`)

  if (asJson) console.log(JSON.stringify(report, null, 2))
  process.exitCode = 0
}

if (invokedDirectly) await main()
