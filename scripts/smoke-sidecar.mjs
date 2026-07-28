// Smoke test: spawn sidecar, send sys.ping, verify response.
// Run from repo root: node scripts/smoke-sidecar.mjs
import { spawn } from 'child_process'
import { createInterface } from 'readline'
import { join } from 'path'

const EXE = join('Fatiao.Sidecar', 'bin', 'Debug', 'net10.0-windows', 'fatiao-sidecar.exe')

const proc = spawn(EXE, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })

const rl = createInterface({ input: proc.stdout })

let id = 1
const pending = new Map()

rl.on('line', (line) => {
  const msg = JSON.parse(line)
  const p = pending.get(msg.id)
  if (p) {
    pending.delete(msg.id)
    p.resolve(msg)
  }
})

proc.stderr.on('data', (d) => process.stderr.write(`[sidecar] ${d}`))

function request(method, params = {}) {
  const rid = id++
  const payload = JSON.stringify({ jsonrpc: '2.0', id: rid, method, params })
  return new Promise((resolve, reject) => {
    pending.set(rid, { resolve, reject })
    proc.stdin.write(payload + '\n')
    setTimeout(() => {
      if (pending.has(rid)) {
        pending.delete(rid)
        reject(new Error(`Timeout: ${method}`))
      }
    }, 5000)
  })
}

try {
  const ping = await request('sys.ping')
  console.log('PING:', JSON.stringify(ping.result))
  if (ping.result?.ok !== true) throw new Error('ping not ok')

  const version = await request('sys.version')
  console.log('VERSION:', JSON.stringify(version.result))

  console.log('ALL TESTS PASSED')
} catch (err) {
  console.error('FAIL:', err.message)
  process.exit(1)
} finally {
  proc.kill()
}
