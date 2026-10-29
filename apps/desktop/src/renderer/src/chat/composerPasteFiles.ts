/**
 * QA-1029b lane D — clipboard files on their way to the composer's ONE upload path.
 *
 * The paste handler in `KbChipInput` stays upload-agnostic: it hands the raw
 * `clipboardData.files` to its caller and this module decides which of them are
 * attachable. Kept out of the .tsx so the plain-node selfcheck can import it.
 */

const EXT_BY_TYPE: Record<string, string> = { 'image/jpeg': 'jpg', 'image/svg+xml': 'svg' }

/** Extension from a MIME type; `image/png` → `png`. Falls back to png. */
function extOf(type: string): string {
  const mapped = EXT_BY_TYPE[type.toLowerCase()]
  if (mapped) return mapped
  const sub = (type.split('/')[1] ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
  return sub || 'png'
}

/**
 * Attachable clipboard files: images only, and every image gets a usable name.
 * A clipboard image may arrive with `name === ''` (Chromium does that for some
 * screenshot sources); ingest cannot store an unnamed file, so it becomes
 * `pasted-<HHMMSS>.<ext>`. A real name is kept verbatim (CJK included) — the
 * reserved-name and length guards live in `main/session/ingest.ts`, not here.
 */
export function pastedFileList(files: ArrayLike<File>, now: number = Date.now()): File[] {
  const out: File[] = []
  const used = new Set<string>()
  const stamp = new Date(now).toTimeString().slice(0, 8).replace(/:/g, '')
  for (const file of Array.from(files)) {
    if (!String(file.type).startsWith('image/')) continue
    if (file.name.trim()) {
      out.push(file)
      continue
    }
    const base = `pasted-${stamp}`
    // ponytail: dedupe is per paste; two pastes in the same second can still collide
    // and ingest renames the second one. Upgrade only if a real file is overwritten.
    let name = `${base}.${extOf(file.type)}`
    for (let n = 2; used.has(name); n++) name = `${base}-${n}.${extOf(file.type)}`
    used.add(name)
    out.push(new File([file], name, { type: file.type, lastModified: now }))
  }
  return out
}
