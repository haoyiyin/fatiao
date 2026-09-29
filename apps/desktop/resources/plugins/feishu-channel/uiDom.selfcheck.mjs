// feishu/uiDom.selfcheck.mjs — real-DOM QR regression for ui/client.js.
//
// The renderer half must be proven in a REAL browser, not only in the stub hook
// runtime of ui.selfcheck.mjs: the QR is drawn from a `{size, rows}` matrix and
// a StrictMode remount once silently dropped the whole panel (see ui.selfcheck's
// StrictMode block for the unit-level lock).
//
// This check:
//   1. loads REAL React (development build — StrictMode double-invokes effects
//      in dev only) + real antd UMD into headless Chrome,
//   2. mounts the REAL `ui/client.js` through the same `new Function('React',
//      'antd', src)` wrapper the host uses,
//   3. answers `ctx.host.call` from a CAPTURED real pairStart response
//      (`fixtures/pair-start.json`, recorded from the live begin endpoint —
//      the user code is public, the device code never leaves the backend),
//   4. drives 新增机器人 → 扫码创建应用 and asserts the QR svg is in the DOM.
//
// Needs Google Chrome and the repo node_modules (react/antd/dayjs UMD builds).
// When either is missing the check prints SKIP and exits 0 — the pack still runs
// fully offline and npm-less in the dataRoot copy. No network is used.
//
// Run: node apps/desktop/resources/plugins/feishu-channel/uiDom.selfcheck.mjs
// Force a browser: FATIAO_CHROME=/path/to/chrome

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { inflateSync } from 'node:zlib'

const PACK_DIR = dirname(fileURLToPath(import.meta.url))

function findChrome() {
  const env = String(process.env.FATIAO_CHROME || '').trim()
  const candidates = [
    env,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ]
  for (const c of candidates) if (c && existsSync(c)) return c
  for (const name of ['google-chrome', 'chromium', 'chromium-browser', 'chrome']) {
    try {
      const p = execFileSync('which', [name], { encoding: 'utf8' }).trim()
      if (p) return p
    } catch {
      /* not on PATH */
    }
  }
  return ''
}

/** Repo root = nearest ancestor with pnpm-workspace.yaml (node_modules lives there). */
function findRepoRoot(start) {
  let dir = start
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return ''
}

const chrome = findChrome()
const repoRoot = String(process.env.FATIAO_REPO_ROOT || '').trim() || findRepoRoot(PACK_DIR)
const umd = repoRoot ? join(repoRoot, 'node_modules') : ''
const UMDS = {
  react: join(umd, 'react/umd/react.development.js'),
  reactDom: join(umd, 'react-dom/umd/react-dom.development.js'),
  dayjs: join(umd, 'dayjs/dayjs.min.js'),
  antd: join(umd, 'antd/dist/antd.min.js'),
}
const missing = Object.entries(UMDS).filter(([, p]) => !existsSync(p)).map(([k]) => k)

if (!chrome || missing.length > 0) {
  console.log(
    `SKIP uiDom.selfcheck: ${!chrome ? 'no Chrome found (set FATIAO_CHROME)' : `missing UMD builds: ${missing.join(', ')}`}`,
  )
  console.log('uiDom.selfcheck: skipped')
  process.exit(0)
}

const fixture = JSON.parse(readFileSync(join(PACK_DIR, 'fixtures', 'pair-start.json'), 'utf8'))
const clientSrc = readFileSync(join(PACK_DIR, 'ui', 'client.js'), 'utf8')
assert.ok(fixture.qr && fixture.qr.size > 0 && fixture.qr.rows.length === fixture.qr.size, 'captured fixture is a QR matrix')

const STATUS = {
  enabled: true,
  replyProgress: 'verbose',
  queue: 0,
  bots: [{ id: 'bot-a', label: '工作助理', brand: 'feishu', enabled: true, appId: 'cli_a', appSecret: '••••', state: 'off', lastError: '' }],
}

const work = mkdtempSync(join(tmpdir(), 'fatiao-feishu-uidom-'))
const htmlPath = join(work, 'harness.html')
const screenshot = join(work, 'qr.png')
const outPath = join(work, 'result.json')

const html = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<div id="root"></div><pre id="result">pending</pre>
<script src="file://${UMDS.react}"></script>
<script src="file://${UMDS.reactDom}"></script>
<script src="file://${UMDS.dayjs}"></script>
<script src="file://${UMDS.antd}"></script>
<script>
window.__events = [];
// Mirrors pluginUiLoader's ctx.host.call: the IPC envelope is unwrapped here.
window.__ipc = async (method) => {
  window.__events.push(method);
  if (method === 'pairStart') return { ok: true, value: ${JSON.stringify(fixture)} };
  if (method === 'pairPoll') return { ok: true, value: { status: 'polling', userCode: ${JSON.stringify(fixture.userCode)} } };
  if (method === 'status') return { ok: true, value: ${JSON.stringify(STATUS)} };
  return { ok: true, value: { ok: true } };
};
const finish = (dump) => { document.getElementById('result').textContent = JSON.stringify(dump); };
try {
  const registered = new Map();
  const ctx = {
    slots: { register(meta, comp) { registered.set(meta.name, { meta, comp }); return () => {}; } },
    t: (k) => k,
    chrome: { get: () => true },
    settings: { locale: 'zh' },
    host: {
      call: async (method, args) => {
        const res = await window.__ipc(method, args);
        if (!res || res.ok !== true) throw new Error((res && res.message) || 'host.call failed');
        return res.value;
      },
    },
  };
  const half = new Function('React', 'antd', ${JSON.stringify(clientSrc)})(React, antd);
  half(ctx);
  const Page = registered.get('shell.main.plugin').comp;
  const root = ReactDOM.createRoot(document.getElementById('root'));
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const clickByText = (txt) => {
    const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').includes(txt));
    if (!btn) return false;
    btn.click();
    return true;
  };
  (async () => {
    // StrictMode: the development React build double-invokes effects on mount.
    root.render(React.createElement(React.StrictMode, null, React.createElement(Page)));
    for (let i = 0; i < 5; i++) await flush();
    const step1 = clickByText('新增机器人');
    for (let i = 0; i < 5; i++) await flush();
    const step2 = clickByText('扫码创建应用');
    for (let i = 0; i < 80; i++) await new Promise((r) => setTimeout(r, 25));
    const svgs = [...document.querySelectorAll('svg')];
    const qrSvg = svgs.find((s) => (s.getAttribute('viewBox') || '') === '0 0 ${fixture.qr.size} ${fixture.qr.size}');
    // The first rect is the white background covering exactly the module area:
    // its client rect maps every module to pixels in the screenshot.
    const bgRect = qrSvg ? qrSvg.querySelector('rect') : null;
    const mod = bgRect ? bgRect.getBoundingClientRect() : null;
    const darkRects = qrSvg
      ? [...qrSvg.querySelectorAll('g rect')].reduce((n, r) => n + Number(r.getAttribute('width') || 0), 0)
      : 0;
    finish({
      step1, step2,
      events: window.__events,
      svgCount: svgs.length,
      qrFound: Boolean(qrSvg),
      qrRects: qrSvg ? qrSvg.querySelectorAll('rect').length : 0,
      darkRects,
      dpr: window.devicePixelRatio,
      mod: mod ? { x: mod.x, y: mod.y, w: mod.width, h: mod.height } : null,
      bodyText: document.body.innerText.slice(0, 200),
    });
  })().catch((e) => finish({ asyncError: String((e && e.stack) || e) }));
} catch (e) { finish({ bootError: String((e && e.stack) || e) }); }
</script></body></html>`

let failed = 0
function ok(cond, label) {
  if (cond) console.log(`ok - ${label}`)
  else {
    failed++
    console.error(`FAIL - ${label}`)
  }
}

/**
 * Chrome 154 headless sometimes keeps the browser process alive after it has
 * written the dump (stuck crashpad/shared state): waiting for `close` would
 * burn the whole timeout. The dump is complete once `</html>` arrives, so the
 * runner kills the browser as soon as it sees the closing tag (hard timeout
 * keeps a broken Chrome from hanging the gate).
 */
function runChrome(chrome, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(chrome, args, { stdio: ['ignore', 'pipe', 'ignore'] })
    let out = ''
    let done = false
    const finish = (err) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        child.kill('SIGKILL')
      } catch {
        /* already gone */
      }
      if (err) reject(err)
      else resolve(out)
    }
    const timer = setTimeout(() => finish(new Error('chrome timed out')), 30_000)
    child.stdout.on('data', (chunk) => {
      out += chunk
      if (out.includes('</html>')) finish()
    })
    child.on('error', finish)
    child.on('close', () => finish())
  })
}

/** Minimal 8-bit RGB/RGBA PNG decoder (zlib only): Chrome screenshots. */
function decodePng(bytes) {
  let off = 8
  let ihdr = null
  const idat = []
  while (off < bytes.length) {
    const len = bytes.readUInt32BE(off)
    const type = bytes.slice(off + 4, off + 8).toString('latin1')
    const data = bytes.slice(off + 8, off + 8 + len)
    if (type === 'IHDR') ihdr = data
    if (type === 'IDAT') idat.push(data)
    off += 12 + len
  }
  assert.ok(ihdr, 'PNG IHDR present')
  const width = ihdr.readUInt32BE(0)
  const height = ihdr.readUInt32BE(4)
  const depth = ihdr[8]
  const color = ihdr[9]
  assert.equal(depth, 8, 'screenshot bit depth 8')
  assert.ok(color === 2 || color === 6, `screenshot color type ${color}`)
  const bpp = color === 6 ? 4 : 3
  const stride = width * bpp
  const raw = inflateSync(Buffer.concat(idat))
  const out = Buffer.alloc(width * height * bpp)
  let prev = Buffer.alloc(stride)
  const paeth = (a, b, c) => {
    const p = a + b - c
    const pa = Math.abs(p - a)
    const pb = Math.abs(p - b)
    const pc = Math.abs(p - c)
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
  }
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    const line = raw.slice(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    const cur = Buffer.alloc(stride)
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0
      const b = prev[i]
      const c = i >= bpp ? prev[i - bpp] : 0
      let v = line[i]
      if (filter === 1) v = (v + a) & 255
      else if (filter === 2) v = (v + b) & 255
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 255
      else if (filter === 4) v = (v + paeth(a, b, c)) & 255
      cur[i] = v
    }
    cur.copy(out, y * stride)
    prev = cur
  }
  return { width, height, bpp, data: out }
}

try {
  writeFileSync(htmlPath, html, 'utf8')
  const dumped = await runChrome(chrome, [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--allow-file-access-from-files',
    '--force-device-scale-factor=1',
    `--user-data-dir=${join(work, 'chrome-profile')}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-translate',
    '--disable-remote-fonts',
    '--host-resolver-rules=MAP * ~NOTFOUND',
    '--virtual-time-budget=20000',
    '--window-size=1000,1200',
    `--screenshot=${screenshot}`,
    '--dump-dom',
    `file://${htmlPath}`,
  ])
  writeFileSync(outPath, dumped, 'utf8')
  const m = dumped.match(/<pre id="result">([\s\S]*?)<\/pre>/)
  const dump = m ? JSON.parse(m[1]) : null
  ok(Boolean(dump), 'the harness reported a result')
  if (dump) {
    ok(dump.step1 === true && dump.step2 === true, 'the form opened and the scan started')
    ok(dump.events.includes('pairStart'), 'pairStart was invoked')
    ok(dump.qrFound === true, `the QR svg is in the real DOM (${dump.svgCount} svg nodes)`)
    ok(dump.qrRects > 500, `the matrix became rects (${dump.qrRects})`)
    ok(!dump.bodyText.includes('扫码创建应用'), 'the page is past the start screen (QR view on screen)')

    // The DOM must carry exactly the fixture's dark modules (run-length rects
    // expand back to one unit per dark cell).
    const expectedDark = fixture.qr.rows.reduce((n, row) => n + [...String(row)].filter((c) => c === '1').length, 0)
    ok(dump.darkRects === expectedDark, `the DOM renders every dark module (${dump.darkRects} / ${expectedDark})`)

    // The SCREENSHOT must look like a scannable QR: sample each module centre in
    // real pixels and check the three finder patterns (7x7 ring/eye at the
    // corners) are physically on screen.
    const mod = dump.mod
    ok(Boolean(mod) && mod.w > 0 && mod.h > 0, 'the module area reported a client rect')
    if (mod) {
      const png = decodePng(readFileSync(screenshot))
      const dpr = Number(dump.dpr) || 1
      const size = fixture.qr.size
      const lum = (x, y) => {
        const px = Math.round((mod.x + (x + 0.5) * (mod.w / size)) * dpr)
        const py = Math.round((mod.y + (y + 0.5) * (mod.h / size)) * dpr)
        assert.ok(px >= 0 && py >= 0 && px < png.width && py < png.height, `module ${x},${y} is inside the screenshot`)
        const i = (py * png.width + px) * png.bpp
        return (png.data[i] + png.data[i + 1] + png.data[i + 2]) / 3
      }
      const isDark = (x, y) => lum(x, y) < 128
      const checkFinder = (cx, cy, label) => {
        let bad = 0
        for (let dy = -3; dy <= 3; dy++) {
          for (let dx = -3; dx <= 3; dx++) {
            const d = Math.max(Math.abs(dx), Math.abs(dy))
            const want = d !== 2 && d !== 4
            if (isDark(cx + dx, cy + dy) !== want) bad++
          }
        }
        ok(bad === 0, `screenshot: ${label} finder pattern is dark/white at the right modules (${bad} off)`)
      }
      checkFinder(3, 3, 'top-left')
      checkFinder(size - 4, 3, 'top-right')
      checkFinder(3, size - 4, 'bottom-left')
      // The same sampling must reproduce the fixture matrix, prove the screenshot
      // is the QR and not some other black-and-white glyph.
      let mismatches = 0
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          if (isDark(x, y) !== (fixture.qr.rows[y][x] === '1')) mismatches++
        }
      }
      ok(mismatches === 0, `screenshot: every module matches the captured matrix (${mismatches} off)`)
    }
    if (failed) console.error('dump:', JSON.stringify(dump))
  }
  console.log(`uiDom.selfcheck: screenshot ${screenshot}`)
} catch (err) {
  failed++
  console.error('FAIL - harness run:', err && err.message ? err.message : err)
} finally {
  if (failed === 0) rmSync(work, { recursive: true, force: true })
}

console.log(`uiDom.selfcheck: ${failed === 0 ? 'ok' : `${failed} failed`}`)
process.exit(failed === 0 ? 0 : 1)
