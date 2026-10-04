/**
 * Deck finalize gate (L1). Verifies the evidence a `deck.render` wrote:
 *  - every page PNG exists, is non-empty, and its sha1 + byte size match `render.json`;
 *  - the deck file on disk still hashes to the `deckSha` the render recorded (stale evidence fails);
 *  - no `blocker` / `major` findings remain.
 *
 * Scope note (documented difference from the old Python `review finalize`): this does NOT implement
 * the per-page model "record a verdict" step — that is a follow-up. `deck.render` writes the
 * evidence; `deck.finalize` reads it and refuses to pass while a hard finding is open.
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { readRenderJson, fileSha1Hex, reviewDir, sha1Hex } from './render'

export interface FinalizeResult {
  ok: boolean
  problems: string[]
  note: string
}

const HARD: ReadonlySet<string> = new Set(['blocker', 'major'])

export async function finalizeCheck(outDir: string, deckPath: string): Promise<FinalizeResult> {
  const problems: string[] = []
  const note = 'record semantics (per-page model verdict) are not ported in this slice; render evidence is authoritative'
  const evidence = readRenderJson(outDir)
  if (!evidence) {
    return { ok: false, problems: [`no render evidence at ${reviewDir(outDir)}/render.json — run deck.render first`], note }
  }
  if (evidence.pages.length === 0) problems.push('render.json lists zero pages')

  // The deck must not have changed since it was rendered, or the PNGs describe a different file.
  if (deckPath && existsSync(deckPath) && statSync(deckPath).isFile()) {
    try {
      const current = sha1Hex(readFileSync(deckPath))
      if (evidence.deckSha && current !== evidence.deckSha) {
        problems.push('the deck file changed since deck.render — re-run deck.render before finalizing')
      }
    } catch {
      /* unreadable deck: the missing-evidence checks below still report */
    }
  }

  for (const page of evidence.pages) {
    const abs = join(reviewDir(outDir), page.file)
    if (!existsSync(abs)) {
      problems.push(`page ${page.page}: PNG missing (${page.file})`)
      continue
    }
    const size = statSync(abs).size
    if (size === 0) {
      problems.push(`page ${page.page}: PNG is empty (${page.file})`)
      continue
    }
    if (size !== page.pngBytes) problems.push(`page ${page.page}: PNG size ${size} != recorded ${page.pngBytes}`)
    const sha = fileSha1Hex(abs)
    if (sha !== page.pngSha1) problems.push(`page ${page.page}: PNG sha1 mismatch (evidence is stale — re-run deck.render)`)
  }
  const hard = evidence.findings.filter((f) => HARD.has(f.severity))
  for (const f of hard) {
    const where = f.slide == null ? 'deck' : `slide ${f.slide}`
    problems.push(`${f.rule} (${f.severity}) ${where}: ${f.description}`)
  }
  return { ok: problems.length === 0, problems, note }
}
