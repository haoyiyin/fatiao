/**
 * Serialize mouse/key tools across concurrent agent runs (shared cursor/keyboard),
 * and yield to the USER while they hold the desktop view in Take Over mode (#254).
 *
 * #254 seam: `desktopView/controller.ts#takeOver()` turns the takeover gate on; while
 * it is on no agent GUI input starts or continues — `withInputMutex` waits BEFORE it
 * claims the serialization slot AND again after claiming it (so the boundary race
 * between "decided to run" and "user clicked Take Over" cannot slip a click through).
 * `handBack()` turns the gate off and every waiter resumes at once: no timer, no
 * polling loop left behind.
 *
 * Takeover inactive => `withInputMutex` is the same promise chain as before
 * (`waitWhileUserTakeover()` is an already-resolved promise, and the whole tail after
 * `await prev` is a single synchronous continuation, so FIFO and mutual exclusion are
 * unchanged).
 */

let chain: Promise<void> = Promise.resolve()

let userTakeover = false
let takeoverWaiters: Array<() => void> = []

export function isInputTool(name: string): boolean {
  return (
    name.startsWith('mouse.') ||
    name.startsWith('key.') ||
    name.startsWith('browser.') ||
    name.startsWith('desktop.') ||
    name === 'window.clickClient' ||
    name === 'vision.clickPic'
  )
}

export function setUserTakeoverActive(active: boolean): void {
  userTakeover = active
  if (active) return
  // Hand Back (or teardown) releases every paused agent input at once.
  const waiters = takeoverWaiters
  takeoverWaiters = []
  for (const resolve of waiters) resolve()
}

export function isUserTakeoverActive(): boolean {
  return userTakeover
}

/** Resolve once the user has handed control back. Synchronous fast path when inactive. */
export function waitWhileUserTakeover(signal?: AbortSignal): Promise<void> {
  if (!userTakeover) return Promise.resolve()
  // If already aborted before waiting, reject cleanly
  if (signal?.aborted) {
    throw new Error('Aborted while waiting for user takeover')
  }
  // ponytail: no ceiling on the wait — every path that leaves Take Over
  // (handBack / disconnect / teardownSession / teardownAll) calls
  // setUserTakeoverActive(false), so a stuck waiter would be a bug elsewhere.
  return new Promise<void>((resolve, reject) => {
    const resolveFn = () => {
      if (signal) signal.removeEventListener('abort', rejectFn)
      resolve()
    }
    const rejectFn = () => {
      const idx = takeoverWaiters.indexOf(resolveFn)
      if (idx >= 0) takeoverWaiters.splice(idx, 1)
      reject(new Error('Aborted while waiting for user takeover'))
    }
    if (signal) {
      signal.addEventListener('abort', rejectFn, { once: true })
    }
    takeoverWaiters.push(resolveFn)
  })
}

/** Run fn exclusively with other input-tool invocations, deferring to the user's takeover. */
export async function withInputMutex<T>(fn: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
  // Wait OUTSIDE the slot: a paused agent input must not hold the chain while the
  // user drives the desktop. The slot is only claimed once this resolves.
  await waitWhileUserTakeover(signal)

  // Claim the slot without parking on `prev` inside it (pre-#254 `await prev` here
  // let a paused call hold the chain, which deadlocked every other agent input).
  const prev = chain
  let release!: () => void
  chain = new Promise<void>((r) => {
    release = r
  })
  await prev
  // Re-check inside the slot: Take Over may have landed between the wait above and
  // the slot becoming free. Waits OUTSIDE too — `release()` first, claim after.
  if (userTakeover) {
    release()
    await waitWhileUserTakeover(signal)
    return await withInputMutex(fn, signal)
  }
  try {
    return await fn()
  } finally {
    release()
  }
}
