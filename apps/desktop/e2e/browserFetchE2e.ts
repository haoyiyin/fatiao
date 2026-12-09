// browserFetch anti-bot fallback smoke: verify hidden-BrowserWindow fetch
// works in the real Electron runtime. Run:
//   E2E_ENTRY=browserFetchE2e node scripts/run-agent-run-e2e.mjs
import { app } from 'electron'
import { join } from 'path'
import { homedir } from 'os'

const DR = process.env['FATIAO_DATA_ROOT'] || join(process.env['APPDATA'] || '', 'Fatiao')

app.whenReady().then(async () => {
  // Hidden BrowserWindow destroys fire window-all-closed → default app.quit() kills mid-run
  app.on('window-all-closed', () => { /* keep alive until checks finish */ })
  let fail = 0
  const check = (name: string, pass: boolean, detail: string): void => {
    if (!pass) fail++
    console.log(`${pass ? 'PASS' : 'FAIL'} ${name} | ${detail}`)
  }
  try {
    process.env['FATIAO_DATA_ROOT'] = DR
    const { fetchWithBrowser } = await import('../src/main/tools/browserFetch')
    const { WEB_FETCH_TOOL, looksBlocked } = await import('../src/main/tools/webTools')

    // 1. hidden browser render (the fallback path)
    const b = await fetchWithBrowser('https://example.com/', 15_000)
    check('browserFetch.render', b.html.length > 0 && b.html.toLowerCase().includes('example domain'), `len=${b.html.length}`)

    // 2. web.fetch main path (example.com never blocks → plain fetch)
    const r = (await WEB_FETCH_TOOL.fn({ url: 'https://example.com/', timeoutMs: 15_000 })) as { ok?: boolean; value?: { title?: string } }
    check('webFetch.mainPath', r.ok === true && (r.value as { title?: string })?.title === 'Example Domain', `ok=${r.ok}`)

    // 3. looksBlocked unit
    check('looksBlocked.403', looksBlocked('<html></html>', 403) === true, 'status 403 → true')
    check('looksBlocked.200-ok', looksBlocked('<html><body>fine</body></html>', 200) === false, 'normal page → false')
    check('looksBlocked.cloudflare', looksBlocked('<html><title>Just a moment...</title><div class="cf-chl"></div></html>', 200) === true, 'cf challenge → true')
    check('looksBlocked.captcha', looksBlocked('Please verify you are human captcha', 200) === true, 'captcha text → true')

    // 4. file:// (and javascript: if present) remain denied; http/private no longer SSRF (Slice 2)
    // former https://127.0.0.1/secret SSRF case removed — private loopback now allowed through (Slice 1)
    const bad = await fetchWithBrowser('file:///etc/passwd', 5_000).then(() => null, (e: unknown) => e)
    check('browserFetch.deny', bad !== null, `file:// rejected=${bad !== null}`)
  } catch (e) {
    console.error('CRASH', e instanceof Error ? e.message : String(e))
    fail++
  }
  console.log(`=== SUMMARY pass=${fail === 0 ? 'all' : 'some'} fail=${fail}`)
  app.exit(fail === 0 ? 0 : 1)
})
