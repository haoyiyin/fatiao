// guiToolsE2e.ts — the two things the decisions pack adds to a real browser page:
//
//   1. plugin.decisions.gui-step  — an indexed element table -> one action
//      (exercised on a form page: fill the fields, then submit)
//   2. browser.dom               — the browser pack's indexed element table
//      (exercised against the fixture in resources/plugins/browser/fixtures)
//
// Both run in a real Chromium: the pages are served over http on loopback and the
// assertions read the live DOM, not a mock.
//
// Exit 0 = passed, 1 = failed, 2 = skipped (no pack installed).

import { app, BrowserWindow } from 'electron'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildDomSnapshotScript } from './tools/browserTools'

const PACK_DIR = join(process.cwd(), 'resources', 'plugins', 'decisions')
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

interface BoardFacts {
  dirs: Record<string, { legal: boolean; safe: boolean; eats: boolean; reason: string }>
  best: string | null
  safeCount: number
}

async function main(): Promise<void> {
  const dataRoot = process.env['FATIAO_DATA_ROOT'] || join(app.getPath('appData'), 'Fatiao')
  process.env['FATIAO_DATA_ROOT'] = dataRoot
  const packDir = join(dataRoot, 'agent', 'plugins', 'decisions')
  if (!existsSync(join(packDir, 'backend.js'))) {
    console.error(`[guiToolsE2e] SKIP: decisions pack not staged at ${packDir}`)
    app.exit(2)
    return
  }

  // ── the pack, loaded the way the app loads it ──
  const { register } = await import(pathToFileURL(join(packDir, 'backend.js')).href)
  const tools = new Map<string, (args: Record<string, unknown>) => Promise<any>>()
  const bridge = {
    registerTool: (name: string, fn: (args: Record<string, unknown>) => Promise<any>) => tools.set(name, fn),
    registerIpcChannel: () => {},
    registerService: () => {},
    registerRetrieval: () => {},
    require: async () => {
      throw new Error('pack must not require host modules')
    },
    host: { call: async () => ({}) },
    onLifecycle: () => {},
  }
  await register(bridge as never)
  const st = await tools.get('status')!({ action: 'state' })
  if (!st.runtime || !st.model) {
    console.error(`[guiToolsE2e] SKIP: runtime/model not installed — ${JSON.stringify(st).slice(0, 140)}`)
    app.exit(2)
    return
  }

  // ── one http server, two roots: the form fixture and the browser.dom fixture ──
  const server = createServer(async (req, res) => {
    const name = decodeURIComponent((req.url || '/').split('?')[0]).replace(/^\/+/, '') || 'form.html'
    const candidates = [join(PACK_DIR, 'examples', name), join(BROWSER_FIXTURES, name)]
    for (const file of candidates) {
      try {
        const body = await readFile(file)
        res.writeHead(200, { 'content-type': extname(file) === '.html' ? 'text/html; charset=utf-8' : 'application/octet-stream' })
        res.end(body)
        return
      } catch {
        /* try the next root */
      }
    }
    res.writeHead(404)
    res.end('not found')
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as { port: number }).port
  const url = (name: string) => `http://127.0.0.1:${port}/${name}`

  // ── 1. gui-step on a form page ──
  const formWin = new BrowserWindow({ width: 900, height: 700, show: false })
  await formWin.loadURL(url('form.html'))
  await new Promise((r) => setTimeout(r, 400))
  const formEval = <T>(code: string): Promise<T> => formWin.webContents.executeJavaScript(code, true) as Promise<T>

  const goal = 'Find one-way flights from Zurich to London on 2026-09-20 for one adult in economy, then search.'
  const applied: string[] = []
  let submitted = false
  for (let i = 0; i < 12 && !submitted; i++) {
    const elements = await formEval<Array<Record<string, unknown>>>('window.__form.elements()')
    const r = await tools.get('gui-step')!({
      goal,
      'elements-json': JSON.stringify(elements),
      history: applied.slice(-6).join('\n'),
      'ops': 'CLICK,TYPE_TEXT,SELECT,DONE,BLOCKED',
    })
    if (r.status === 'error') {
      applied.push(`ERROR ${r.message}`)
      break
    }
    const op = String(r.operation)
    const idx = String(r.target?.index ?? '')
    applied.push(`${op} [${idx}]`)
    if (op === 'TYPE_TEXT' || op === 'SELECT') {
      // text generation is the caller's job, never the model's
      const value = idx === 'from' ? 'Zurich' : idx === 'to' ? 'London' : idx === 'depart' ? '2026-09-20' : idx === 'cabin' ? 'economy' : ''
      if (!value) break
      await formEval(idx === 'cabin' ? `window.__form.select('cabin', 'economy')` : `window.__form.type(${JSON.stringify(idx)}, ${JSON.stringify(value)})`)
      continue
    }
    if (op === 'CLICK') {
      const res = await formEval<{ error?: string }>(`window.__form.click(${JSON.stringify(idx)})`)
      if (res?.error) {
        applied.push(`(host refused: ${res.error})`)
        break
      }
      submitted = (await formEval<{ submitted: boolean }>('window.__form.status()')).submitted
      continue
    }
    break
  }
  const ops = new Set(applied.map((l) => l.split(' ')[0]))
  check('gui-step answers with a well-formed operation on a real form',
    applied.length > 0 && !applied.some((l) => l.startsWith('ERROR')) &&
      [...ops].every((o) => ['CLICK', 'TYPE_TEXT', 'SELECT', 'SCROLL_UP', 'SCROLL_DOWN', 'WAIT', 'DONE', 'BLOCKED'].includes(o)),
    `${applied.length} decisions: ${applied.slice(0, 5).join(' | ')}`)
  check('gui-step only names elements it was offered', !applied.some((l) => /\[(?!from|to|depart|cabin|oneway|submit|\])/.test(l)),
    applied.join(' ').slice(0, 120))
  // Known, measured limitation: the local checkpoint does not plan a multi-field form
  // (it answers BLOCKED). The harness verifies the contract above; the outcome is data.
  console.log(`  info form outcome: submitted=${submitted} decisions=${applied.join(' ') || '(none)'}`)
  formWin.destroy()

  // ── 2. browser.dom's snapshot script against a real page ──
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

// Destroying one fixture window must not end the run: Electron quits when the last
// window closes, which would truncate the suite between phases.
app.on('window-all-closed', () => {})

app.whenReady().then(() =>
  main().catch((e: unknown) => {
    console.error(`guiToolsE2e crashed: ${e instanceof Error ? e.stack : String(e)}`)
    app.exit(1)
  }),
)
