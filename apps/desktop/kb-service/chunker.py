"""Text chunker: recursive separator split + overlapping windows. stdlib only."""

import bisect
import re

_SEPARATORS = ("\n\n", "\n")
_SENTENCE_SPLIT = re.compile(r"(?<=[.!?。！？])(\s+)")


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


def split_text(text, chunk_size=1000, overlap=150):
    """Split text into overlapping chunks, all <= chunk_size chars."""
    if not text or not text.strip():
        return []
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
                if b > start and (b - start) > overlap:
                    end = b
        chunks.append(text[start:end])
        if end >= n:
            break
        start = end - overlap

    return chunks
