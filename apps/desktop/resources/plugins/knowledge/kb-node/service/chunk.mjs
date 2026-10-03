// kb-node/service/chunk.mjs — text chunker, ported 1:1 from kb-service/chunker.py.
//
// Recursive separator split (paragraph → line → sentence → hard wrap) with
// overlapping windows. The adaptive chunk size keeps the chunk count near
// _TARGET_CHUNKS so a 5 MiB upload cannot fan out into hundreds of slow
// embedding calls.
//
// ponytail: string indices are UTF-16 code units, Python's are code points.
// Identical for every BMP character (all CJK, all Latin); only astral-plane
// input (emoji) can put a boundary one code unit off. Upgrade path: index an
// Array.from(text) once if the difference ever matters.
export const MIN_CHUNK_SIZE = 2000
export const MAX_CHUNK_SIZE = 8000
export const TARGET_CHUNKS = 100

const SEPARATORS = ['\n\n', '\n']
const SENTENCE_SPLIT = /(?<=[.!?。！？])(\s+)/

/** Split on `sep`, keeping the separator as its own piece (concat === text). */
function splitKeep(text, sep) {
  const parts = text.split(sep)
  const out = []
  for (let i = 0; i < parts.length; i++) {
    if (i) out.push(sep)
    out.push(parts[i])
  }
  return out
}

/** Leaf pieces whose concatenation equals the original text. */
function recursiveSplit(text, chunkSize, level = 0) {
  if (text.length <= chunkSize) return [text]
  if (level < SEPARATORS.length) {
    const pieces = splitKeep(text, SEPARATORS[level])
    if (pieces.length > 1) {
      const result = []
      for (const piece of pieces) for (const p of recursiveSplit(piece, chunkSize, level + 1)) result.push(p)
      return result
    }
    return recursiveSplit(text, chunkSize, level + 1)
  }
  if (level === SEPARATORS.length) {
    const pieces = text.split(SENTENCE_SPLIT)
    if (pieces.length > 1) {
      const result = []
      for (const piece of pieces) for (const p of recursiveSplit(piece, chunkSize, level + 1)) result.push(p)
      return result
    }
    return recursiveSplit(text, chunkSize, level + 1)
  }
  // Hard-wrap: no separator found, cut at chunk_size.
  const out = []
  for (let i = 0; i < text.length; i += chunkSize) out.push(text.slice(i, i + chunkSize))
  return out
}

/** bisect.bisect_right: count of elements <= x. */
function bisectRight(arr, x) {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (arr[mid] <= x) lo = mid + 1
    else hi = mid
  }
  return lo
}

/**
 * Split `text` into overlapping chunks, each <= chunkSize chars.
 *
 * chunkSize omitted → adaptive to the text length (clamped to
 * [MIN_CHUNK_SIZE, MAX_CHUNK_SIZE]); overlap omitted → min(200, size/6).
 * @param {string} text
 * @param {number} [chunkSize]
 * @param {number} [overlap]
 * @returns {string[]}
 */
export function splitText(text, chunkSize, overlap) {
  if (!text || !text.trim()) return []
  if (chunkSize === undefined || chunkSize === null) {
    chunkSize = Math.max(MIN_CHUNK_SIZE, Math.min(MAX_CHUNK_SIZE, Math.ceil(text.length / TARGET_CHUNKS)))
  }
  if (overlap === undefined || overlap === null) {
    overlap = Math.min(200, Math.floor(chunkSize / 6))
  }
  if (overlap >= chunkSize) throw new Error('overlap must be < chunk_size')
  if (text.length <= chunkSize) return [text]

  const pieces = recursiveSplit(text, chunkSize)
  const boundaries = []
  let pos = 0
  for (const piece of pieces) {
    pos += piece.length
    boundaries.push(pos)
  }

  const chunks = []
  let start = 0
  const n = text.length
  while (start < n) {
    const targetEnd = start + chunkSize
    let end
    if (targetEnd >= n) {
      end = n
    } else {
      end = targetEnd
      // Prefer a piece boundary, but only if it still guarantees progress.
      const i = bisectRight(boundaries, targetEnd) - 1
      if (i >= 0) {
        const b = boundaries[i]
        if (b > start && b - start >= Math.max(overlap + 1, Math.floor(chunkSize / 2))) end = b
      }
    }
    chunks.push(text.slice(start, end))
    if (end >= n) break
    start = end - overlap
  }
  return chunks
}
