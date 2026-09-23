import type { ContextUsage } from '../types/session'

/** 16px gauge geometry. r=6.5 → circumference ≈ 40.84. */
export const RING_RADIUS = 6.5
export const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

export type RingLevel = 'idle' | 'ok' | 'warn' | 'over'

export interface RingView {
  /** 0 = no ring at all (model window unknown). */
  window: number
  tokens: number | null
  /** 0..n — may exceed 100 when the context outgrows a just-switched window. */
  percent: number
  level: RingLevel
  /** stroke-dasharray length for the progress arc. */
  dash: number
}

/**
 * Pure gauge math — kept out of the component so it can be self-checked.
 *
 * The denominator is the *selected* model's window (aggregated providers like
 * freeai declare the lower bound of their pool), so switching to a smaller model
 * re-scales the ring immediately, before the run starts.
 */
export function contextRingView(
  usage: ContextUsage | null | undefined,
  selectedWindow?: number,
): RingView {
  const window = selectedWindow && selectedWindow > 0 ? selectedWindow : usage?.contextWindow ?? 0
  if (window <= 0) return { window: 0, tokens: null, percent: 0, level: 'idle', dash: 0 }
  const tokens =
    typeof usage?.tokens === 'number' && Number.isFinite(usage.tokens) ? usage.tokens : null
  const percent = tokens === null ? 0 : (tokens / window) * 100
  return {
    window,
    tokens,
    percent,
    level: tokens === null ? 'idle' : percent >= 90 ? 'over' : percent >= 70 ? 'warn' : 'ok',
    dash: tokens === null ? 0 : Math.min(1, percent / 100) * RING_CIRCUMFERENCE,
  }
}

/**
 * Whether the gauge renders at all: no declared window = no ring. Kept here
 * (not inline in the component) so the renderer selfcheck locks the
 * custom-model declared-default → ring path that regressed.
 */
export function ringVisible(view: RingView): boolean {
  return view.window > 0
}

export function compactTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}
