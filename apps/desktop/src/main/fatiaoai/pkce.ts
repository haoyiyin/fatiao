/**
 * pkce.ts — RFC 7636 (S256) verifier + challenge for the website sign-in, plus the
 * in-memory registry of sign-in flows that are waiting for a `fatiao://auth/callback`.
 *
 * Why the registry exists: the callback arrives from the OS, not as the return value
 * of the browser hand-off, so an inbound code must be matched to the `code_verifier`
 * that some earlier click generated. Without that link a link anyone can fabricate
 * would be exchanged — and a verifier chosen by the callback itself would prove
 * nothing. The registry is bounded (max entries) and wall-clock expiring, lives only
 * in main, and is cleared on every terminal outcome (success, failure, logout, quit).
 *
 * Nothing here imports electron, so `pkce.selfcheck.mjs` drives it in plain node.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

/** How long a browser tab may take before its flow is considered dead (server: 10 min). */
export const PKCE_FLOW_TTL_MS = 10 * 60_000

/** At most this many pending flows; a second sign-in click evicts the oldest. */
export const PKCE_MAX_PENDING_FLOWS = 4

/** Raw verifier bytes. 32 bytes ⇒ 43 base64url chars, inside RFC 7636's 43–128. */
export const PKCE_VERIFIER_BYTES = 32

/** RFC 7636 §4.2 digest length in base64url characters. */
export const PKCE_CHALLENGE_LENGTH = 43

export type PkcePair = { verifier: string; challenge: string; method: 'S256' }

/** 32 random bytes as base64url — the `code_verifier`. Generated in main only. */
export function createCodeVerifier(): string {
  return randomBytes(PKCE_VERIFIER_BYTES).toString('base64url')
}

/** `BASE64URL(SHA256(verifier))` — the S256 `code_challenge`. */
export function challengeForVerifier(verifier: string): string {
  return createHash('sha256').update(verifier, 'utf8').digest('base64url')
}

export function createPkcePair(): PkcePair {
  const verifier = createCodeVerifier()
  return { verifier, challenge: challengeForVerifier(verifier), method: 'S256' }
}

const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/
const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/

export function isCodeChallenge(value: unknown): value is string {
  return typeof value === 'string' && CHALLENGE_RE.test(value)
}

export function isCodeVerifier(value: unknown): value is string {
  return typeof value === 'string' && VERIFIER_RE.test(value)
}

/** Constant-time equality of two same-length strings (a length mismatch is `false`). */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ab.length !== bb.length) return false
  return timingSafeEqual(ab, bb)
}

/** One in-flight sign-in: the verifier main keeps and the challenge we already sent. */
export type PendingFlow = {
  /**
   * Local opaque id. The shipped backend does NOT echo a client state on the
   * callback (it sends `?code=` alone), so this only matches a callback that
   * happens to carry the same `state`; a state-less callback claims the newest
   * flow. It is never sent to the backend as a PKCE input.
   */
  state: string
  verifier: string
  challenge: string
  createdAtMs: number
}

export type PendingFlowStore = {
  /** Register a freshly generated flow (evicting the oldest past the cap). */
  begin: (nowMs?: number) => PendingFlow
  /** Claim the flow a callback belongs to; the entry is removed on every path. */
  claim: (state: string | undefined, nowMs?: number) => PendingFlow | undefined
  /** Drop a flow by id — used when handing the URL to the OS fails. */
  drop: (state: string) => void
  /** Forget everything (logout / quit / any terminal outcome). */
  clear: () => void
  /** Pending, unexpired flows. Diagnostics + selfchecks. */
  size: (nowMs?: number) => number
}

/**
 * Bounded, expiring registry of pending sign-ins. Expiry is wall-clock, checked on
 * access — no timers, so a suspended laptop cannot leave a stale verifier behind
 * past its TTL.
 *
 * `claim` accepts:
 *   · a callback carrying `state` → only the flow with that exact state (constant
 *     time compare), so a link minted for another flow is refused;
 *   · a state-less callback (what the shipped backend sends: it mints the code for
 *     the state IT created and the callback carries `?code=` alone) → the NEWEST
 *     pending flow, because the last click is the browser tab the user just
 *     completed. No pending flow at all ⇒ `undefined`, and the callback is dropped
 *     before any network call.
 */
export function createPendingFlowStore(
  now: () => number = () => Date.now(),
  ttlMs = PKCE_FLOW_TTL_MS,
  maxEntries = PKCE_MAX_PENDING_FLOWS,
  stateFactory: () => string = () => randomBytes(16).toString('base64url'),
): PendingFlowStore {
  const flows = new Map<string, PendingFlow>()

  function prune(at: number): void {
    for (const [key, flow] of flows) {
      if (at - flow.createdAtMs > ttlMs) flows.delete(key)
    }
  }

  function live(at: number): PendingFlow[] {
    prune(at)
    return [...flows.values()]
  }

  return {
    begin(nowMs) {
      const at = nowMs ?? now()
      prune(at)
      if (flows.size >= maxEntries) {
        // A click supersedes the previous browser tab; drop the oldest flow so the
        // map cannot grow and a stale verifier cannot outlive its TTL.
        const oldest = flows.keys().next()
        if (!oldest.done) flows.delete(oldest.value)
      }
      const pair = createPkcePair()
      const state = stateFactory()
      const flow: PendingFlow = { state, verifier: pair.verifier, challenge: pair.challenge, createdAtMs: at }
      flows.set(state, flow)
      return flow
    },

    claim(state, nowMs) {
      const at = nowMs ?? now()
      prune(at)
      if (typeof state === 'string' && state.length > 0) {
        const exact = live(at).find((flow) => safeEqual(flow.state, state))
        if (!exact) return undefined
        flows.delete(exact.state)
        return exact
      }
      const pending = live(at)
      const newest = pending[pending.length - 1]
      if (!newest) return undefined
      flows.delete(newest.state)
      return newest
    },

    drop(state) {
      flows.delete(state)
    },

    clear() {
      flows.clear()
    },

    size(nowMs) {
      return live(nowMs ?? now()).length
    },
  }
}
