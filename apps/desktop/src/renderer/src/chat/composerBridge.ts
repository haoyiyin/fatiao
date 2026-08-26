// composerBridge.ts — module-level wiring between ChatComposer state and the
// capability-gated composer IPC. The plugin UI runs same-world with host chrome,
// so this is a thin ref (no store): ChatComposer calls composerReportDraft on
// every text change (which mirrors to main), and registers setters that the
// main→renderer setDraft / pushAttachment pushes invoke.

import type { Attachment } from '../types/session'

// Live draft mirror (renderer side). Kept current by composerReportDraft so
// the gated main-side getDraft cache stays roughly fresh.
let liveDraft = ''
let applySetDraft: ((text: string) => void) | null = null
let applyPushAttachment: ((a: Attachment) => void) | null = null

/** Called by ChatComposer on each draft text change — mirrors to main. */
export function composerReportDraft(text: string): void {
  liveDraft = text
  const api = (window as unknown as { api?: { pluginComposerReportDraft?: (t: string) => Promise<unknown> } }).api
  void api?.pluginComposerReportDraft?.(text)
}

/** Called by ChatComposer on mount to wire its state setters. */
export function composerRegister(handlers: {
  setDraft: (text: string) => void
  pushAttachment: (a: Attachment) => void
}): () => void {
  applySetDraft = handlers.setDraft
  applyPushAttachment = handlers.pushAttachment
  return () => {
    // Only clear if the unmounting registrant is still the current one. A
    // transient unmount/remount overlap could otherwise null out a newer
    // registrant, silently dropping setDraft/pushAttachment pushes.
    if (applySetDraft === handlers.setDraft && applyPushAttachment === handlers.pushAttachment) {
      applySetDraft = null
      applyPushAttachment = null
    }
  }
}

/** Invoked from the main→renderer setDraft push. */
export function composerApplySetDraft(text: string): void {
  applySetDraft?.(text)
}

/** Invoked from the main→renderer attachment push. */
export function composerApplyPushAttachment(a: Attachment): void {
  applyPushAttachment?.(a)
}
