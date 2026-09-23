// stdin contract shared by the worker-host write path and the spawn adapters.
//
// `write` is the only guaranteed method. The POSIX adapter wraps a real stream
// and also exposes the stream events backpressure needs (`once`/
// `removeListener` + `writable`/`destroyed`); the restricted/Seatbelt adapter
// writes synchronously and always returns true, so it has no events at all.
// Callers must feature-detect via stdinSupportsDrain() instead of assuming a
// NodeJS.WritableStream — doing otherwise crashed main with
// "TypeError: stdin.removeListener is not a function" (errors.log, 2026-09-23).
export interface SandboxStdin {
  write: (data: string) => boolean
  writable?: boolean
  destroyed?: boolean
  once?: (event: string, cb: (...a: unknown[]) => void) => void
  removeListener?: (event: string, cb: (...a: unknown[]) => void) => void
}

export interface DrainableStdin extends SandboxStdin {
  once: (event: string, cb: (...a: unknown[]) => void) => void
  removeListener: (event: string, cb: (...a: unknown[]) => void) => void
}

/** True when the handle can wait for 'drain'/'error' (i.e. it is stream-backed). */
export function stdinSupportsDrain(s: SandboxStdin | undefined | null): s is DrainableStdin {
  return !!s && typeof s.once === 'function' && typeof s.removeListener === 'function'
}
