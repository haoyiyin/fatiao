"""Coalesce adjacent, identically-formatted runs in a DOCX.

Original work for the Fatiao desktop app.
Copyright (C) 2026 haoyiyin
SPDX-License-Identifier: AGPL-3.0-only

Word splits paragraph text across many ``<w:r>`` elements (revision ids,
proofing markers, editing history), so a find-and-replace over
``word/document.xml`` misses text that is visually continuous. This script
merges neighbouring runs whose ``<w:rPr>`` is byte-identical, drops ``rsid``
attributes, removes ``proofErr`` markers, and joins the resulting ``<w:t>``
(and ``<w:delText>``) children.

It preserves what a renderer sees: an element without ``xml:space="preserve"``
has its edge whitespace trimmed, so ``<w:t>Hello </w:t><w:t>world</w:t>`` reads
"Helloworld" and merges to exactly that. Runs that sit inside different
``<w:ins>``/``<w:del>`` wrappers are never merged — that would rewrite tracked
revision structure.

Only ``word/document.xml`` is rewritten (not headers, footers, footnotes).

Usage:
    python merge_runs.py unpacked/
    python merge_runs.py document.docx
    python merge_runs.py document.docx -o out.docx
"""

from __future__ import annotations

import argparse
import sys
import tempfile
import zipfile
from pathlib import Path

import defusedxml.minidom

from office.helpers import XML_SPACE, rendered_text, rezip, safe_extract

WORDML_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"


def merge_runs(input_dir: str) -> tuple[int, str]:
    """Merge runs in ``<input_dir>/word/document.xml``; returns ``(count, message)``."""
    document = Path(input_dir) / "word" / "document.xml"
    if not document.exists():
        return 0, f"Error: {document} not found"

    try:
        dom = defusedxml.minidom.parseString(document.read_text(encoding="utf-8"))
        root = dom.documentElement
        run_names = _run_tag_names(root)

        _drop_elements(root, "proofErr")

        runs = _find_runs(root, run_names)
        _drop_rsid_attributes(runs)

        merged = 0
        parents = {run.parentNode for run in runs}
        for parent in parents:
            merged += _merge_children(parent, run_names)

        document.write_bytes(dom.toxml(encoding="UTF-8"))
        return merged, f"Merged {merged} runs"
    except Exception as exc:  # keep the CLI contract: errors come back as text
        return 0, f"Error: {exc}"


# ── element predicates ────────────────────────────────────────────────────────


def _local_name(node) -> str:
    return node.localName or node.tagName


def _is_element(node, local: str) -> bool:
    name = _local_name(node)
    return name == local or name.endswith(f":{local}")


def _run_tag_names(root) -> set[str]:
    """Which tag spellings mean ``w:r`` in this document (prefix may differ)."""
    names = set()
    for attribute in root.attributes.values():
        if attribute.value != WORDML_NS:
            continue
        if attribute.name == "xmlns":
            names.add("r")
        elif attribute.name.startswith("xmlns:"):
            names.add(attribute.name.split(":", 1)[1] + ":r")
    return names or {"w:r", "r"}


def _descendants(root, local: str) -> list:
    found = []

    def walk(node):
        if node.nodeType == node.ELEMENT_NODE:
            if _is_element(node, local):
                found.append(node)
            for child in node.childNodes:
                walk(child)

    walk(root)
    return found


def _find_runs(root, run_names: set[str]) -> list:
    return [element for element in _descendants(root, "r") if element.tagName in run_names]


def _children(parent, local: str) -> list:
    return [
        child
        for child in parent.childNodes
        if child.nodeType == child.ELEMENT_NODE and _is_element(child, local)
    ]


def _first_child(parent, local: str):
    return next(iter(_children(parent, local)), None)


def _drop_elements(root, local: str) -> None:
    for element in _descendants(root, local):
        if element.parentNode:
            element.parentNode.removeChild(element)


def _drop_rsid_attributes(runs: list) -> None:
    for run in runs:
        for attribute in list(run.attributes.values()):
            if "rsid" in attribute.name.lower():
                run.removeAttribute(attribute.name)


# ── merging ───────────────────────────────────────────────────────────────────


def _next_element(node):
    sibling = node.nextSibling
    while sibling:
        if sibling.nodeType == sibling.ELEMENT_NODE:
            return sibling
        sibling = sibling.nextSibling
    return None


def _first_run_child(container, run_names: set[str]):
    for child in container.childNodes:
        if child.nodeType == child.ELEMENT_NODE and child.tagName in run_names:
            return child
    return None


def _next_run_sibling(node, run_names: set[str]):
    sibling = node.nextSibling
    while sibling:
        if sibling.nodeType == sibling.ELEMENT_NODE and sibling.tagName in run_names:
            return sibling
        sibling = sibling.nextSibling
    return None


def _merge_children(container, run_names: set[str]) -> int:
    merged = 0
    run = _first_run_child(container, run_names)
    while run:
        while True:
            following = _next_element(run)
            if not (following and following.tagName in run_names and _mergeable(run, following)):
                break
            _absorb(run, following)
            container.removeChild(following)
            merged += 1
        _join_text(run)
        run = _next_run_sibling(run, run_names)
    return merged


def _mergeable(left, right) -> bool:
    left_format = _first_child(left, "rPr")
    right_format = _first_child(right, "rPr")
    if (left_format is None) != (right_format is None):
        return False
    if left_format is None:
        return True
    return left_format.toxml() == right_format.toxml()


def _absorb(target, source) -> None:
    """Move every non-format child of ``source`` onto the end of ``target``."""
    for child in list(source.childNodes):
        if child.nodeType != child.ELEMENT_NODE:
            continue
        name = _local_name(child)
        if name == "rPr":
            continue
        target.appendChild(child)


# ── text consolidation ────────────────────────────────────────────────────────


def _raw_text(element) -> str:
    return "".join(
        child.data
        for child in element.childNodes
        if child.nodeType in (child.TEXT_NODE, child.CDATA_SECTION_NODE)
    )


def _preserved(element) -> bool:
    return element.getAttribute("xml:space") == "preserve"


def _joined_text(element) -> str:
    return rendered_text(_raw_text(element), _preserved(element))


def _adjacent(left, right) -> bool:
    node = left.nextSibling
    while node:
        if node is right:
            return True
        if node.nodeType == node.ELEMENT_NODE:
            return False
        if node.nodeType == node.TEXT_NODE and node.data.strip(XML_SPACE):
            return False
        node = node.nextSibling
    return False


def _join_text(run) -> None:
    for local in ("t", "delText"):
        _join_text_children(run, local)


def _join_text_children(run, local: str) -> None:
    texts = _children(run, local)
    for index in range(len(texts) - 1, 0, -1):
        current, previous = texts[index], texts[index - 1]
        if not _adjacent(previous, current):
            continue

        combined = _joined_text(previous) + _joined_text(current)
        keep_space = _preserved(previous) or _preserved(current)

        # Non-text children survive and move in document order.
        for node in list(previous.childNodes):
            if node.nodeType in (node.TEXT_NODE, node.CDATA_SECTION_NODE):
                previous.removeChild(node)
            else:
                run.insertBefore(node, current)
        previous.appendChild(run.ownerDocument.createTextNode(combined))
        for node in list(current.childNodes):
            if node.nodeType not in (node.TEXT_NODE, node.CDATA_SECTION_NODE):
                run.insertBefore(node, current)

        if combined != combined.strip(XML_SPACE) or keep_space:
            previous.setAttribute("xml:space", "preserve")
        elif previous.hasAttribute("xml:space"):
            previous.removeAttribute("xml:space")

        run.removeChild(current)


# ── CLI ────────────────────────────────────────────────────────────────────────


def _merge_or_exit(path: Path) -> str:
    _, message = merge_runs(str(path))
    if message.startswith("Error"):
        print(message, file=sys.stderr)
        raise SystemExit(1)
    return message


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        description="Merge adjacent identically-formatted runs in a DOCX."
    )
    parser.add_argument("input", help="Unpacked DOCX directory OR a .docx/.dotx file")
    parser.add_argument(
        "-o",
        "--output",
        help="Output .docx path (only for .docx input; default: overwrite input)",
    )
    args = parser.parse_args(argv)

    source = Path(args.input)
    try:
        if source.is_dir():
            if args.output:
                parser.error(
                    "--output is only valid for .docx input; directory input is modified in place"
                )
            print(_merge_or_exit(source))
        elif source.is_file() and source.suffix.lower() in (".docx", ".dotx"):
            destination = Path(args.output) if args.output else source
            with tempfile.TemporaryDirectory() as tmp:
                work = Path(tmp)
                with zipfile.ZipFile(source) as archive:
                    safe_extract(archive, work)
                message = _merge_or_exit(work)
                rezip(work, destination)
            print(f"{message}; wrote {destination}")
        else:
            print(
                f"Error: {source} is neither a directory nor a .docx/.dotx file",
                file=sys.stderr,
            )
            return 1
    except (OSError, ValueError, zipfile.BadZipFile) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
