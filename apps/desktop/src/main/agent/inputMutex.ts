/** Serialize mouse/key tools across concurrent agent runs (shared cursor/keyboard). */

let chain: Promise<void> = Promise.resolve()

export function isInputTool(name: string): boolean {
  return name.startsWith('mouse.') || name.startsWith('key.') || name === 'window.clickClient' || name === 'vision.clickPic'
}

/** Run fn exclusively with other input-tool invocations. */
export async function withInputMutex<T>(fn: () => T | Promise<T>): Promise<T> {
  let release!: () => void
  const gate = new Promise<void>((r) => {
    release = r
  })
  const prev = chain
  chain = prev.then(() => gate)
  await prev
  try {
    return await fn()
  } finally {
    release()
  }
}
