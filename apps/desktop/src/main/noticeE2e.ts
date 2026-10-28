/**
 * noticeE2e — packaged-run probe for QA-1028 #6.
 *
 * Why this exists: on macOS, "`new Notification()` did not throw" proves nothing.
 * Electron 44 maps notifications to UNUserNotificationCenter, and `getHistory()`
 * is the only observable that a notice actually reached Notification Center. A
 * packaged app cannot execute `scripts/notifyProbe.mjs`, so the LIVE half has to be
 * a bundled entry that runs inside the real bundle — exactly like the existing
 * `packagedExportE2e` / `rendererClicksE2e` smokes.
 *
 * It calls the PRODUCT's own notifier (`notify/backgroundNotice`) with the real
 * platform, so the verdict printed here is `notifyRunDone`'s own
 * `notified / delivered / degraded` — not a re-implementation.
 *
 * Run: FATIAO_E2E_ENTRY=noticeE2e "/Applications/Fatiao.app/Contents/MacOS/Fatiao"
 * Prints one `[noticeE2e] {...}` JSON line, then exits 0.
 */
import { app } from 'electron'
import { createBackgroundNotifier } from './notify/backgroundNotice'

const main = async () => {
  await app.whenReady()
  const notifier = createBackgroundNotifier({ platform: process.platform })
  const out: Record<string, unknown> = {
    platform: process.platform,
    isPackaged: app.isPackaged,
    exe: app.getPath('exe'),
  }
  try {
    out.result = await notifier.notifyRunDone({
      sessionId: 'main',
      title: 'Fatiao 后台任务完成',
      ok: true,
      turnId: `noticeE2e-${Date.now()}`,
    })
  } catch (err) {
    out.error = err instanceof Error ? err.message : String(err)
  }
  // Give the system a beat to register the request before we exit.
  await new Promise((r) => setTimeout(r, 1500))
  console.log(`[noticeE2e] ${JSON.stringify(out)}`)
  app.exit(0)
}

void main()
