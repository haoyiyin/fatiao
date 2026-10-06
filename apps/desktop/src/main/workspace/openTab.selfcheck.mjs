/**
 * Run: node apps/desktop/src/main/workspace/openTab.selfcheck.mjs
 *
 * Locks the contract that killed the CPU-spinning retry loop: a LIVE tab is only
 * navigated — a failed navigation returns a readable error and NEVER triggers
 * "destroy + recreate the same URL". `openTab.ts` is pure (host injected), so the
 * call counts are asserted directly.
 *
 * Negative control: `FATIAO_OPENTAB_NEGCTL=1` inverts the no-recreate assertion,
 * so the gate turns red if the loop ever returns.
 */
import { openProjectTab, sameUrl } from './openTab.ts'

let failed = 0
function check(cond, label) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

const NEGCTL = process.env.FATIAO_OPENTAB_NEGCTL === '1'

function makeHost({ live = true, navOk = true, createOk = true } = {}) {
  const calls = { navigate: 0, create: 0 }
  return {
    calls,
    host: {
      isLive: () => live,
      navigate: async () => {
        calls.navigate++
        return navOk ? { ok: true } : { ok: false, message: 'ERR_ABORTED landed nowhere' }
      },
      create: () => {
        calls.create++
        return createOk ? { ok: true, tabId: 'new-1' } : { ok: false, message: 'Too many browser tabs' }
      },
    },
  }
}

// existing live tab + ok navigation → reuse the same id, never create
{
  const { host, calls } = makeHost()
  const res = await openProjectTab(host, 'tab-1', 'http://localhost:5173/s/x')
  check(res.ok && res.tabId === 'tab-1', 'live tab is navigated, same id reused')
  check(calls.navigate === 1 && calls.create === 0, 'live tab + ok nav: navigate 1, create 0')
}

// existing live tab + FAILED navigation → fail closed, tab NOT recreated (the loop)
{
  const { host, calls } = makeHost({ navOk: false })
  const res = await openProjectTab(host, 'tab-1', 'http://localhost:5173/s/x')
  check(res.ok === false, 'live tab + failed nav → error result (fail-closed)')
  check(calls.navigate === 1, 'live tab + failed nav: navigate called exactly once')
  check((calls.create === 0) !== NEGCTL, 'live tab + failed nav: tab is NOT recreated (create count == 0)')
}

// no existing tab → create exactly one
{
  const { host, calls } = makeHost()
  const res = await openProjectTab(host, undefined, 'http://localhost:5173/s/x')
  check(res.ok && res.tabId === 'new-1', 'no tab → create returns the new id')
  check(calls.create === 1 && calls.navigate === 0, 'no tab: create 1, navigate 0')
}

// dead tab id (not live) → create once, never navigate a stale id
{
  const { host, calls } = makeHost({ live: false })
  const res = await openProjectTab(host, 'tab-dead', 'http://localhost:5173/s/x')
  check(res.ok && res.tabId === 'new-1', 'dead tab → create once')
  check(calls.navigate === 0 && calls.create === 1, 'dead tab: navigate 0, create 1')
}

// create failure surfaces a readable error
{
  const { host } = makeHost({ createOk: false })
  const res = await openProjectTab(host, undefined, 'http://localhost:5173/s/x')
  check(res.ok === false && /too many/i.test(res.message), 'create failure surfaces the readable error')
}

// URL comparison ignores the trailing slash Electron/the dev server may add
check(sameUrl('http://localhost:5173/s/x', 'http://localhost:5173/s/x/') === true, 'sameUrl ignores a trailing slash')
check(sameUrl('http://localhost:5173/s/x', 'http://localhost:5173/s/y') === false, 'sameUrl distinguishes different slide ids')
check(sameUrl('http://localhost:5173/s/x', 'http://localhost:5174/s/x') === false, 'sameUrl distinguishes different ports')
check(sameUrl(undefined, '') === true, 'sameUrl treats undefined/empty as equal')

if (failed > 0) {
  console.error(`\nopenTab.selfcheck: ${failed} failed`)
  process.exit(1)
}
console.log('\nopenTab.selfcheck: all passed')
