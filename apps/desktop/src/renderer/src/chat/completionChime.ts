/**
 * Host completion chime — the native replacement for the retired
 * `three-tone-chime` plugin. Plays a C5 → E5 → G5 sine arpeggio through WebAudio
 * when an agent run finishes (`kind: 'done'`), gated by the persisted
 * `settings.completionChime` toggle.
 */

export const CHIME_FREQUENCIES = [523.25, 659.25, 783.99] as const

export interface ChimeAudioParamLike {
  value: number
  setValueAtTime: (value: number, time: number) => void
  exponentialRampToValueAtTime: (value: number, time: number) => void
}

export interface ChimeOscillatorLike {
  type: string
  frequency: ChimeAudioParamLike
  connect: (node: unknown) => void
  start: (time: number) => void
  stop: (time: number) => void
}

export interface ChimeGainLike {
  gain: ChimeAudioParamLike
  connect: (node: unknown) => void
}

export interface ChimeAudioContextLike {
  state: string
  currentTime: number
  destination: unknown
  resume?: () => Promise<void> | void
  createOscillator: () => ChimeOscillatorLike
  createGain: () => ChimeGainLike
}

type AudioContextCtor = new () => ChimeAudioContextLike

let cachedContext: ChimeAudioContextLike | null = null

function defaultAudioContextFactory(): ChimeAudioContextLike | null {
  const g = globalThis as unknown as {
    AudioContext?: AudioContextCtor
    webkitAudioContext?: AudioContextCtor
  }
  const Ctor = g.AudioContext ?? g.webkitAudioContext
  if (typeof Ctor !== 'function') return null
  try {
    return new Ctor()
  } catch {
    return null
  }
}

function playNow(ctx: ChimeAudioContextLike): void {
  if (!ctx || ctx.state !== 'running') return
  try {
    const t0 = ctx.currentTime + 0.02
    CHIME_FREQUENCIES.forEach((freq, i) => {
      const t = t0 + i * 0.15
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.value = freq
      gain.gain.setValueAtTime(0.0001, t)
      gain.gain.exponentialRampToValueAtTime(0.35, t + 0.02)
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.3)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(t)
      osc.stop(t + 0.32)
    })
  } catch {
    /* Audio is best-effort; never let a chime break an agent run. */
  }
}

/**
 * Play the completion chime. Tests may inject an `AudioContext` factory; when
 * absent the host `AudioContext`/`webkitAudioContext` is used. A suspended
 * context is resumed once and the arpeggio plays after it reaches `running`.
 */
export function playCompletionChime(
  audioCtxFactory?: () => ChimeAudioContextLike | null | undefined,
): void {
  let ctx: ChimeAudioContextLike | null | undefined
  try {
    if (audioCtxFactory) {
      ctx = audioCtxFactory()
    } else {
      if (!cachedContext) cachedContext = defaultAudioContextFactory()
      ctx = cachedContext
    }
  } catch {
    return
  }
  if (!ctx) return
  try {
    if (ctx.state === 'running') {
      playNow(ctx)
      return
    }
    if (typeof ctx.resume !== 'function') return
    const resumed = ctx.resume()
    if (resumed && typeof (resumed as Promise<void>).then === 'function') {
      ;(resumed as Promise<void>)
        .then(() => {
          try {
            if (ctx && ctx.state === 'running') playNow(ctx)
          } catch {
            /* ignore */
          }
        })
        .catch(() => {
          /* ignore */
        })
    }
  } catch {
    /* ignore */
  }
}

export interface CompletionChimeEvent {
  kind?: string
  runId?: unknown
}

/**
 * Build an agent-log listener for the chime. Plays only on `kind === 'done'`
 * with a truthy `runId`, dedupes duplicate deliveries of the same run, and
 * stays silent without consuming the run when the setting is off.
 */
export function createCompletionChimeListener(opts: {
  isEnabled: () => boolean
  play?: () => void
}): (event: unknown) => void {
  let lastRunId: unknown = null
  const play = opts.play ?? (() => playCompletionChime())
  return (event: unknown): void => {
    try {
      if (!opts.isEnabled()) return
      const ev = event as CompletionChimeEvent | null | undefined
      if (!ev || ev.kind !== 'done') return
      const runId = ev.runId
      if (!runId || runId === lastRunId) return
      lastRunId = runId
      play()
    } catch {
      /* listener must never throw into the agent event stream */
    }
  }
}
