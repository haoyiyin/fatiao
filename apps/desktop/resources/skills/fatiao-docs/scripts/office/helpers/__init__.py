"""Small shared helpers for reading and rewriting OOXML packages.

Original work for the Fatiao desktop app.
Copyright (C) 2026 haoyiyin
SPDX-License-Identifier: AGPL-3.0-only

An OOXML file is a zip whose parts are named by POSIX paths. Every relationship
target therefore has to be resolved against the part that declared it, and no
resolution is allowed to climb out of the package. That rule is the reason this
module exists: the callers (comment.py, merge_runs.py) edit archives supplied by
the user, so the resolver is also a guard.
"""

from __future__ import annotations

import os
import posixpath
import re
import stat
import tempfile
import urllib.parse
import zipfile
from pathlib import Path

# Extensions that hold an OOXML package and the family each one belongs to.
OOXML_FAMILY = {
    ".docx": "docx",
    ".dotx": "docx",
    ".pptx": "pptx",
    ".potx": "pptx",
    ".xlsx": "xlsx",
    ".xltx": "xlsx",
}

# A leading URI scheme means the target is not a part of this package.
_SCHEME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.\-]*:")

# Relationship type used by the slide parts of a .pptx.
SLIDE_REL_TYPE = (
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide"
)

# Whitespace that an OOXML text element keeps only when xml:space="preserve".
XML_SPACE = " \t\r\n"


def opc_target(target: str, source_part: str, target_mode: str = "") -> str | None:
    """Resolve a relationship target to a package part name.

    Returns ``None`` when the target is not a part of this package (empty, an
    external mode, or an absolute URI). Raises ``ValueError`` when a relative
    target would escape the package root or cannot be expressed as a POSIX part
    name — both mean the archive is malformed or hostile.
    """
    if not target:
        return None
    if target_mode and target_mode.lower() == "external":
        return None
    if _SCHEME_RE.match(target):
        return None

    target = urllib.parse.unquote(target)

    if "\\" in target:
        raise ValueError(f"relationship target is not a POSIX part name: {target!r}")

    if target.startswith("/"):
        joined = target[1:]
    else:
        joined = posixpath.join(posixpath.dirname(source_part), target)

    resolved: list[str] = []
    for segment in posixpath.normpath(joined).split("/"):
        if segment in ("", "."):
            continue
        if segment == "..":
            if not resolved:
                raise ValueError(
                    f"relationship target escapes the package: {target!r}"
                )
            resolved.pop()
        else:
            resolved.append(segment)

    if not resolved:
        raise ValueError(f"relationship target resolves to nothing: {target!r}")
    return "/".join(resolved)


def rels_source_part(rels_file: Path, unpacked_dir: Path) -> str:
    """The part a ``_rels/*.rels`` file describes (e.g. ``word/document.xml``)."""
    owner_dir = rels_file.parent.parent.relative_to(unpacked_dir)
    stem = rels_file.name[: -len(".rels")] if rels_file.name.endswith(".rels") else rels_file.name
    return posixpath.join(owner_dir.as_posix(), stem).lstrip("./")


def part_text(data: bytes) -> str:
    """Decode a package part without losing bytes that are not valid UTF-8."""
    return data.decode("utf-8", "surrogateescape")


def rendered_text(text: str, preserve: bool) -> str:
    """The text as a renderer sees it: edge whitespace survives only on preserve."""
    return text if preserve else text.strip(XML_SPACE)


def safe_extract(zf: zipfile.ZipFile, dest: Path) -> None:
    """Extract every entry, refusing symlinks and any path that leaves ``dest``."""
    root = dest.resolve()
    for member in zf.infolist():
        if stat.S_ISLNK(member.external_attr >> 16):
            raise ValueError(f"symlink archive entry not allowed: {member.filename!r}")
        target = (root / member.filename).resolve()
        if not target.is_relative_to(root):
            raise ValueError(f"unsafe archive entry: {member.filename!r}")
        zf.extract(member, root)


def rezip(src_dir: Path, out_path: Path) -> None:
    """Write ``src_dir`` back out as a deterministic OOXML zip.

    ``[Content_Types].xml`` stays stored (some consumers read it first) and is
    written before the rest. The file is assembled next to the destination and
    swapped into place, so a reader never sees a half-written package.
    """
    parts = sorted(path for path in src_dir.rglob("*") if path.is_file())
    content_types = src_dir / "[Content_Types].xml"
    fd, temp_name = tempfile.mkstemp(
        prefix=out_path.name + ".", suffix=".tmp", dir=out_path.parent
    )
    temp_out = Path(temp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            with zipfile.ZipFile(handle, "w", zipfile.ZIP_DEFLATED) as archive:
                if content_types.exists():
                    archive.write(
                        content_types,
                        content_types.relative_to(src_dir),
                        compress_type=zipfile.ZIP_STORED,
                    )
                for part in parts:
                    if part == content_types:
                        continue
                    archive.write(part, part.relative_to(src_dir))

        if out_path.exists():
            mode = out_path.stat().st_mode & 0o777
        else:
            umask = os.umask(0)
            os.umask(umask)
            mode = 0o666 & ~umask
        os.chmod(temp_out, mode)
        os.replace(temp_out, out_path)
    finally:
        if temp_out.exists():
            temp_out.unlink()
