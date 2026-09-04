"""Text chunker: recursive separator split + overlapping windows. stdlib only."""

import bisect
import math
import re

_SEPARATORS = ("\n\n", "\n")
_SENTENCE_SPLIT = re.compile(r"(?<=[.!?。！？])(\s+)")

# Hard caps for the adaptive chunk size: keep the chunk count bounded so a
# 5MB upload can't fan out into hundreds of slow GGUF embedding calls.
# ~2000 chars/chunk keeps retrieval granularity reasonable while cutting the
# CPU embedding time roughly in half vs 1000-char chunks.
_MIN_CHUNK_SIZE = 2000
_MAX_CHUNK_SIZE = 8000
_TARGET_CHUNKS = 100


def _split_keep(text, sep):
    """Split on sep, keeping sep as its own piece (concat reconstructs text)."""
    parts = text.split(sep)
    out = []
    for i, part in enumerate(parts):
        if i:
            out.append(sep)
        out.append(part)
    return out


def _recursive_split(text, chunk_size, level=0):
    """Split into leaf pieces; concatenation of pieces == original text."""
    if len(text) <= chunk_size:
        return [text]
    if level < len(_SEPARATORS):
        pieces = _split_keep(text, _SEPARATORS[level])
        if len(pieces) > 1:
            result = []
            for piece in pieces:
                result.extend(_recursive_split(piece, chunk_size, level + 1))
            return result
        return _recursive_split(text, chunk_size, level + 1)
    if level == len(_SEPARATORS):
        pieces = _SENTENCE_SPLIT.split(text)
        if len(pieces) > 1:
            result = []
            for piece in pieces:
                result.extend(_recursive_split(piece, chunk_size, level + 1))
            return result
        return _recursive_split(text, chunk_size, level + 1)
    # Hard-wrap: no separator found, cut at chunk_size.
    return [text[i:i + chunk_size] for i in range(0, len(text), chunk_size)]


def split_text(text, chunk_size=None, overlap=None):
    """Split text into overlapping chunks, all <= chunk_size chars.

    When chunk_size is omitted it adapts to the text length so the total chunk
    count stays around _TARGET_CHUNKS (clamped to [_MIN_CHUNK_SIZE,
    _MAX_CHUNK_SIZE]). Overlap follows proportionally with a 150-char cap.
    """
    if not text or not text.strip():
        return []
    if chunk_size is None:
        chunk_size = max(_MIN_CHUNK_SIZE, min(_MAX_CHUNK_SIZE, math.ceil(len(text) / _TARGET_CHUNKS)))
    if overlap is None:
        overlap = min(200, chunk_size // 6)
    if overlap >= chunk_size:
        raise ValueError("overlap must be < chunk_size")
    if len(text) <= chunk_size:
        return [text]

    pieces = _recursive_split(text, chunk_size)
    boundaries = []
    pos = 0
    for piece in pieces:
        pos += len(piece)
        boundaries.append(pos)

    chunks = []
    start = 0
    n = len(text)
    while start < n:
        target_end = start + chunk_size
        if target_end >= n:
            end = n
        else:
            # Prefer a piece boundary, but only if it still guarantees progress.
            end = target_end
            i = bisect.bisect_right(boundaries, target_end) - 1
            if i >= 0:
                b = boundaries[i]
                # Snap only if the resulting chunk is usefully large.
                # (b - start) > overlap alone lets hard-wrap leftovers become
                # ~400-char crumbs (8000, 8000, 400, ...) and explode chunk count.
                if b > start and (b - start) >= max(overlap + 1, chunk_size // 2):
                    end = b
        chunks.append(text[start:end])
        if end >= n:
            break
        start = end - overlap

    return chunks
