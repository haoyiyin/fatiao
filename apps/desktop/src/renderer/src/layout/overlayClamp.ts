/**
 * QA-174 §4 — the chat column floor (pure, no React / no DOM).
 *
 * The only user-adjustable width in the shell is the artifact-panel overlay
 * (`layout/AppShell.tsx`, driven by `.ft-output-overlay-handle`). Its percentage
 * (`splitterSizes[1]`, 20…70) is applied as a percentage of the **chat host**, so on a
 * narrow window 70% can squeeze the composer into an unusable sliver: at an 800px-wide
 * window the host is 560px and 70% leaves the chat 168px.
 *
 * The floor is **420px** (`CHAT_COLUMN_MIN_PX`, mirrored in `App.css` as
 * `--ft-chat-min`). Two independent places enforce it:
 *   1. `App.css` — `padding-right: min(var(--ft-overlay-w, 0px), calc(100% - var(--ft-chat-min)))`
 *      so the rendered column can never be squeezed past the floor. **This is the
 *      load-bearing part**: the handle is absolutely positioned inside the host, so a
 *      state clamp cannot see the live window size on its own.
 *   2. `clampOverlayPct(pct, hostWidth)` here — refuses a percentage that would leave
 *      fewer than `CHAT_COLUMN_MIN_PX` for the chat, so the persisted `splitterSizes`
 *      percentage is not a lie about the geometry the user actually got.
 *
 * Host width = `innerWidth - SIDER_WIDTH_PX` (antd `Sider width={240} trigger={null}`;
 * collapsedWidth 52 only ever makes the host wider, so it never matters for the floor).
 */

/** Hard floor for the chat column (composer included). Mirrored by `--ft-chat-min` in App.css. */
export const CHAT_COLUMN_MIN_PX = 420

/** antd `Sider width={240}` — fixed, not user-resizable. */
export const SIDER_WIDTH_PX = 240

/** Overlay drag range, unchanged by the floor (the floor can only lower the ceiling). */
export const OVERLAY_MIN_PCT = 20
export const OVERLAY_MAX_PCT = 70

/** Fallback overlay width when the persisted value is missing/garbage. */
export const DEFAULT_OVERLAY_PCT = 30

/** Chat host width for a given window width (the sider is fixed). */
export function hostWidthForWindow(innerWidth: number, siderWidth: number = SIDER_WIDTH_PX): number {
  if (!Number.isFinite(innerWidth) || innerWidth <= 0) return 0
  const sider = Number.isFinite(siderWidth) && siderWidth > 0 ? siderWidth : SIDER_WIDTH_PX
  return Math.max(0, innerWidth - sider)
}

/** Widest overlay (px) that still leaves `CHAT_COLUMN_MIN_PX` for the chat. Never negative. */
export function maxOverlayPx(hostWidth: number): number {
  if (!Number.isFinite(hostWidth) || hostWidth <= 0) return 0
  return Math.max(0, hostWidth - CHAT_COLUMN_MIN_PX)
}

/** The same ceiling as a percentage of the host, capped by `OVERLAY_MAX_PCT`. */
export function maxOverlayPct(hostWidth: number): number {
  if (!Number.isFinite(hostWidth) || hostWidth <= 0) return OVERLAY_MAX_PCT
  const pct = (maxOverlayPx(hostWidth) / hostWidth) * 100
  return Math.min(OVERLAY_MAX_PCT, Math.max(0, pct))
}

/**
 * Clamp an overlay percentage into [OVERLAY_MIN_PCT, OVERLAY_MAX_PCT] **and** under the
 * chat-column floor when the host width is known. A non-finite/absent host width keeps
 * the static clamp only (the CSS floor still holds at paint time).
 */
export function clampOverlayPct(pct: number, hostWidth?: number | null): number {
  if (!Number.isFinite(pct)) return DEFAULT_OVERLAY_PCT
  const clamped = Math.min(OVERLAY_MAX_PCT, Math.max(OVERLAY_MIN_PCT, pct))
  if (typeof hostWidth !== 'number' || !Number.isFinite(hostWidth) || hostWidth <= 0) return clamped
  return Math.min(clamped, maxOverlayPct(hostWidth))
}

/** Overlay width (px) that a clamped percentage actually paints, floor included. */
export function overlayPxForPct(pct: number, hostWidth: number): number {
  if (!Number.isFinite(hostWidth) || hostWidth <= 0) return 0
  const requested = (clampOverlayPct(pct, hostWidth) / 100) * hostWidth
  return Math.min(requested, maxOverlayPx(hostWidth))
}

/** Chat column width (px) left after the overlay — what the CSS `min()` produces. */
export function chatWidthForPct(pct: number, hostWidth: number): number {
  if (!Number.isFinite(hostWidth) || hostWidth <= 0) return 0
  return Math.max(0, hostWidth - overlayPxForPct(pct, hostWidth))
}

/** True when the requested percentage keeps the chat at or above the floor (no clamping). */
export function overlayPctKeepsFloor(pct: number, hostWidth: number): boolean {
  if (!Number.isFinite(pct) || !Number.isFinite(hostWidth) || hostWidth <= 0) return false
  const requested = (Math.max(0, pct) / 100) * hostWidth
  return hostWidth - Math.min(requested, hostWidth) >= CHAT_COLUMN_MIN_PX - 1e-6
}
