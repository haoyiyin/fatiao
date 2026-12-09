// guiToolsE2e.ts — the browser pack's `browser.dom` indexed element table, exercised
// against a real Chromium page.
//
//   browser.dom — the browser tools' DOM snapshot script
//                 (fixture: resources/plugins/browser/fixtures/dom-snapshot.html)
//
// The page is served over http on loopback and the assertions read the live DOM, not a mock.
//
// WHAT THIS FILE USED TO CARRY, AND WHY IT IS GONE
// It also drove `plugin.decisions.gui-step` (the decisions pack's one-action-per-step tool) over a
// flight-search form fixture. The decisions pack was deleted (2026-10-02) together with the
// `typed-decisions` skill, so that half had no tool to call and no fixture to serve; the gui-step
// contract assertions went with it. `browser.dom` never depended on the pack and is kept as-is.
//
// Exit 0 = passed, 1 = failed.

import { app, BrowserWindow } from 'electron'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { buildDomSnapshotScript } from '../src/main/tools/browserTools'

const BROWSER_FIXTURES = join(process.cwd(), 'resources', 'plugins', 'browser', 'fixtures')

let passed = 0
const failures: string[] = []
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) {
    passed++
    console.log(`  ok   ${name}${detail ? ` — ${detail}` : ''}`)
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`)
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

async function main(): Promise<void> {
  // ── the fixture root, served over loopback ──
  const server = createServer(async (req, res) => {
    const name = decodeURIComponent((req.url || '/').split('?')[0]).replace(/^\/+/, '') || 'dom-snapshot.html'
    const file = join(BROWSER_FIXTURES, name)
    try {
      const body = await readFile(file)
      res.writeHead(200, { 'content-type': extname(file) === '.html' ? 'text/html; charset=utf-8' : 'application/octet-stream' })
      res.end(body)
    } catch {
      res.writeHead(404)
      res.end('not found')
    }
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as { port: number }).port
  const url = (name: string) => `http://127.0.0.1:${port}/${name}`

  // ── browser.dom's snapshot script against a real page ──
  const domWin = new BrowserWindow({ width: 900, height: 700, show: false })
  await domWin.loadURL(url('dom-snapshot.html'))
  await new Promise((r) => setTimeout(r, 400))
  const domEval = <T>(code: string): Promise<T> => domWin.webContents.executeJavaScript(code, true) as Promise<T>
  const script = buildDomSnapshotScript({ maxNodes: 120 })
  type Snap = { count: number; nodes: Array<{ ref: string; role: string; name: string; selector: string }>; note?: string }
  const snap1 = await domEval<Snap>(script)
  const snap2 = await domEval<Snap>(script)
  const byName = (s: Snap, n: string) => s.nodes.find((x) => x.name === n)
  check('dom snapshot finds the fixture controls', snap1.count >= 5, `${snap1.count} nodes: ${snap1.nodes.map((n) => n.name).slice(0, 6).join(' | ')}`)
  check('refs are stable across snapshots (same element, same ref)',
    !!byName(snap1, 'Save changes') && byName(snap1, 'Save changes')!.ref === byName(snap2, 'Save changes')!.ref,
    `save=${byName(snap1, 'Save changes')?.ref}`)
  const pageOwned = await domEval<string | null>("document.getElementById('delete').getAttribute('data-fatiao-ref')")
  check('page-owned data-fatiao-ref is never touched', pageOwned === 'server-record-42', `value=${pageOwned}`)
  await domEval("window.__rename('Save changes (renamed)')")
  const snap3 = await domEval<Snap>(script)
  check('a changed element gets a different ref (stale refs cannot silently match)',
    byName(snap3, 'Save changes (renamed)')?.ref !== byName(snap1, 'Save changes')?.ref,
    `${byName(snap1, 'Save changes')?.ref} -> ${byName(snap3, 'Save changes (renamed)')?.ref}`)
  check('shadow / iframe / canvas limits are reported',
    /shadow root/.test(snap1.note || '') && /iframe/.test(snap1.note || '') && /canvas/.test(snap1.note || ''),
    (snap1.note || '(no note)').slice(0, 140))
  check('shadow-DOM control is not silently listed as addressable', !byName(snap1, 'Shadow button'), 'shadow button absent')
  domWin.destroy()

  console.log(`\nguiToolsE2e: ${passed} passed, ${failures.length} failed`)
  for (const f of failures) console.log(`  - ${f}`)
  server.close()
  app.exit(failures.length ? 1 : 0)
}

// Destroying the fixture window must not end the run: Electron quits when the last
// window closes, which would truncate the suite.
app.on('window-all-closed', () => {})

app.whenReady().then(() =>
  main().catch((e: unknown) => {
    console.error(`guiToolsE2e crashed: ${e instanceof Error ? e.stack : String(e)}`)
    app.exit(1)
  }),
)
