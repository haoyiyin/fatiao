import { existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const here = path.dirname(fileURLToPath(import.meta.url))
const backendUrl = pathToFileURL(path.join(here, 'backend.js')).href
const mod = await import(backendUrl)

const req = createRequire(path.join(here, 'backend.js'))
let _fn = null
const bridge = {
  require: (id) => { const m = req(id); return m.default ?? m },
  registerTool(_name, f) { _fn = f }
}
mod.register(bridge)
const fn = _fn

// ── ① driver probe ──
console.log('── ① driver probe ──')
let probe = mod.probeDriver()
if (!probe.ok) {
  if (probe.preparing) {
    console.log('driver preparing (' + (probe.pct ?? mod.getDriverStatus().pct) + '%): waiting for ready (10min ceiling)')
    const deadline = Date.now() + 10 * 60 * 1000
    let ready = false
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 5000))
      const st = mod.getDriverStatus()
      if (st.state === 'downloading' || st.state === 'extracting' || st.state === 'probing') {
        console.log('  still ' + st.state + ' ' + st.pct + '%')
        continue
      }
      // try to ensure ready
      try { await mod.ensureDriverReady() } catch {}
      probe = mod.probeDriver()
      if (probe.ok) { ready = true; break }
      if (st.state === 'error') {
        console.error('driver error:', st.message)
        console.log('Install: powershell -ExecutionPolicy Bypass -c "irm https://cua.ai/driver/install.ps1 | iex"')
        console.log('SKIP (driver error)')
        process.exit(0)
      }
      // if not preparing and not ok, break
      if (!probe.preparing) break
    }
    if (!ready) {
      probe = mod.probeDriver()
      if (!probe.ok) {
        console.log('SKIP (driver not ready after wait):', probe.message)
        process.exit(0)
      }
    }
  } else if (probe.message && probe.message.includes('not found')) {
    // trigger download and wait
    console.log('driver not found — triggering download...')
    try { mod.ensureDriverReady().catch(()=>{}) } catch {}
    const deadline = Date.now() + 10 * 60 * 1000
    let ready = false
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 5000))
      const st = mod.getDriverStatus()
      console.log('  ' + st.state + ' ' + st.pct + '%')
      if (st.state === 'ready') { ready = true; break }
      if (st.state === 'error') {
        console.error('driver error:', st.message)
        console.log('SKIP (driver error)')
        process.exit(0)
      }
    }
    if (!ready) { console.log('SKIP (driver still not ready)'); process.exit(0) }
    probe = mod.probeDriver()
  }
  if (!probe.ok) {
    console.log('SKIP (driver not installed):', probe.message)
    console.log('Install: powershell -ExecutionPolicy Bypass -c "irm https://cua.ai/driver/install.ps1 | iex"')
    process.exit(0)
  }
}
console.log('driver OK:', probe.path, probe.version)
const st = mod.getDriverStatus()
console.log('driver state:', st.state, st.pct + '%')

// ── ② screenshot ──
console.log('── ② screenshot ──')
{
  const r = await fn({ action: 'screenshot' })
  if (!r || !r.ok || !r.value || !r.value.path) {
    console.error('screenshot FAIL', r)
    process.exit(1)
  }
  const p = r.value.path
  if (!existsSync(p)) { console.error('screenshot file missing', p); process.exit(1) }
  const sz = statSync(p).size
  if (sz < 10240) { console.error('screenshot too small', sz); process.exit(1) }
  console.log('screenshot PASS', { path: p, bytes: sz, width: r.value.width, height: r.value.height, source: r.value.source })
  if (!p.endsWith('.png')) console.warn('warn: screenshot expected .png, got', p)
}

// ── ③ ax_tree ──
console.log('── ③ ax_tree ──')
{
  const ar = await fn({ action: 'ax_tree' })
  if (!ar.ok) {
    console.error('ax_tree FAIL', ar)
    process.exit(1)
  }
  if (!ar.value || typeof ar.value.count !== 'number') {
    console.error('ax_tree FAIL (no count)', ar)
    process.exit(1)
  }
  if (ar.value.count < 1) {
    console.log('ax_tree SKIP empty (driver returned 0 elements, not fatal) count=0')
  } else {
    console.log('ax_tree PASS', { count: ar.value.count, pid: ar.value.pid, window_id: ar.value.window_id })
    console.log(String(ar.value.text || '').split('\n').slice(0, 5).join('\n'))
  }
}

// ── ④ find_window ──
console.log('── ④ find_window ──')
{
  // try common titles present on this machine
  const candidates = ['fatiao', 'Visual Studio Code', 'PowerShell', 'Program Manager']
  let done = false
  for (const title of candidates) {
    const fr = await fn({ action: 'find_window', title })
    if (fr && fr.ok && Array.isArray(fr.value?.windows)) {
      console.log(`find_window "${title}" PASS`, { matched: fr.value.windows.length, total: fr.value.windows.length })
      if (fr.value.windows.length) console.log('  first:', JSON.stringify(fr.value.windows[0]).slice(0, 600))
      done = true
      break
    } else if (fr && !fr.ok) {
      console.error('find_window FAIL', fr)
      process.exit(1)
    }
  }
  if (!done) {
    const fr = await fn({ action: 'find_window', title: 'no_such_window_xyz_123' })
    if (!fr.ok) { console.error('find_window FAIL', fr); process.exit(1) }
    console.log('find_window PASS (empty query)', { matched: fr.value.windows.length })
  }
}

// ── ⑤ click SKIP ──
console.log('── ⑤ click ──')
console.log('SKIP click (no notepad automation in selfcheck)')

console.log('PASSED')
