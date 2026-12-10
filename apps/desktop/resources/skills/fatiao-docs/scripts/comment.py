"""Add a comment (or a reply) to a DOCX.

Original work for the Fatiao desktop app.
Copyright (C) 2026 haoyiyin
SPDX-License-Identifier: AGPL-3.0-only

Input is either an unpacked DOCX directory (the satellite parts are written in
place) or a `.docx`/`.dotx` file (extracted to a temp dir, edited, rezipped).

    python comment.py unpacked/ "Comment text"
    python comment.py unpacked/ "Reply text" --parent 0
    python comment.py contract.docx "This cap is too low" -o annotated.docx
    python comment.py contract.docx "Comment" --id 5

The comment id defaults to ``max(existing) + 1``. Text is XML-escaped unless
``--raw`` is given. This script defines the comment; to make it visible, add the
range markers it prints to ``word/document.xml`` (they must be direct children
of a ``w:p``, never inside a ``w:r``).
"""

from __future__ import annotations

import argparse
import random
import shutil
import sys
import tempfile
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from xml.parsers.expat import ExpatError
from xml.sax.saxutils import escape as xml_escape

import defusedxml.minidom

from office.helpers import opc_target, rezip as _rezip, safe_extract as _safe_extract

TEMPLATE_DIR = Path(__file__).parent / "templates"

NAMESPACES = {
    "w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    "w14": "http://schemas.microsoft.com/office/word/2010/wordml",
    "w15": "http://schemas.microsoft.com/office/word/2012/wordml",
    "w16cid": "http://schemas.microsoft.com/office/word/2016/wordml/cid",
    "w16cex": "http://schemas.microsoft.com/office/word/2018/wordml/cex",
}

COMMENT_XML = """\
<w:comment w:id="{id}" w:author="{author}" w:date="{date}" w:initials="{initials}">
  <w:p w14:paraId="{para_id}" w14:textId="77777777">
    <w:r>
      <w:rPr><w:rStyle w:val="CommentReference"/></w:rPr>
      <w:annotationRef/>
    </w:r>
    <w:r>
      <w:rPr>
        <w:color w:val="000000"/>
        <w:sz w:val="20"/>
        <w:szCs w:val="20"/>
      </w:rPr>
      <w:t xml:space="preserve">{text}</w:t>
    </w:r>
  </w:p>
</w:comment>"""

MARKER_HINT = """
Add to word/document.xml (markers must be direct children of w:p, never inside w:r):
  <w:commentRangeStart w:id="{cid}"/>
  <w:r>...</w:r>
  <w:commentRangeEnd w:id="{cid}"/>
  <w:r><w:rPr><w:rStyle w:val="CommentReference"/></w:rPr><w:commentReference w:id="{cid}"/></w:r>"""

REPLY_HINT = """
Nest the reply markers inside parent {pid}'s markers (direct children of w:p, never inside w:r):
  <w:commentRangeStart w:id="{pid}"/><w:commentRangeStart w:id="{cid}"/>
  <w:r>...</w:r>
  <w:commentRangeEnd w:id="{cid}"/><w:commentRangeEnd w:id="{pid}"/>
  <w:r><w:rPr><w:rStyle w:val="CommentReference"/></w:rPr><w:commentReference w:id="{pid}"/></w:r>
  <w:r><w:rPr><w:rStyle w:val="CommentReference"/></w:rPr><w:commentReference w:id="{cid}"/></w:r>"""

SMART_QUOTES = {
    "\u201c": "&#x201C;",
    "\u201d": "&#x201D;",
    "\u2018": "&#x2018;",
    "\u2019": "&#x2019;",
}

# Satellite parts a comment needs, with their relationship type and content type.
COMMENT_RELATIONSHIPS = [
    (
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments",
        "comments.xml",
    ),
    (
        "http://schemas.microsoft.com/office/2011/relationships/commentsExtended",
        "commentsExtended.xml",
    ),
    (
        "http://schemas.microsoft.com/office/2016/09/relationships/commentsIds",
        "commentsIds.xml",
    ),
    (
        "http://schemas.microsoft.com/office/2018/08/relationships/commentsExtensible",
        "commentsExtensible.xml",
    ),
]
COMMENT_CONTENT_TYPES = [
    (
        "/word/comments.xml",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml",
    ),
    (
        "/word/commentsExtended.xml",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.commentsExtended+xml",
    ),
    (
        "/word/commentsIds.xml",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.commentsIds+xml",
    ),
    (
        "/word/commentsExtensible.xml",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.commentsExtensible+xml",
    ),
]


def _hex_id() -> str:
    return f"{random.randint(0, 0x7FFFFFFE):08X}"


def _encode_smart_quotes(text: str) -> str:
    for char, entity in SMART_QUOTES.items():
        text = text.replace(char, entity)
    return text


def _parse(path: Path):
    return defusedxml.minidom.parseString(path.read_text(encoding="utf-8"))


def _append_element(xml_path: Path, root_tag: str, fragment: str) -> None:
    """Append one XML fragment under the document's ``root_tag`` element."""
    dom = _parse(xml_path)
    root = dom.getElementsByTagName(root_tag)[0]
    declarations = " ".join(f'xmlns:{k}="{v}"' for k, v in NAMESPACES.items())
    wrapper = defusedxml.minidom.parseString(f"<wrapper {declarations}>{fragment}</wrapper>")
    for child in wrapper.documentElement.childNodes:
        if child.nodeType == child.ELEMENT_NODE:
            root.appendChild(dom.importNode(child, True))
    xml_path.write_text(
        _encode_smart_quotes(dom.toxml(encoding="UTF-8").decode("utf-8")),
        encoding="utf-8",
    )


def _paragraph_id(comments_path: Path, comment_id: int) -> str | None:
    dom = _parse(comments_path)
    for comment in dom.getElementsByTagName("w:comment"):
        if comment.getAttribute("w:id") != str(comment_id):
            continue
        for paragraph in comment.getElementsByTagName("w:p"):
            para_id = paragraph.getAttribute("w14:paraId")
            if para_id:
                return para_id
    return None


def _next_comment_id(comments_path: Path) -> int:
    if not comments_path.exists():
        return 0
    dom = _parse(comments_path)
    ids = []
    for comment in dom.getElementsByTagName("w:comment"):
        try:
            ids.append(int(comment.getAttribute("w:id")))
        except ValueError:
            continue
    return max(ids) + 1 if ids else 0


def _next_relationship_id(rels_path: Path) -> int:
    dom = _parse(rels_path)
    highest = 0
    for rel in dom.getElementsByTagName("Relationship"):
        rid = rel.getAttribute("Id")
        if rid.startswith("rId"):
            try:
                highest = max(highest, int(rid[3:]))
            except ValueError:
                continue
    return highest + 1


def _ensure_relationships(unpacked_dir: Path) -> None:
    rels_path = unpacked_dir / "word" / "_rels" / "document.xml.rels"
    if not rels_path.exists():
        return
    dom = _parse(rels_path)
    root = dom.documentElement
    wanted = {rel_type for rel_type, _ in COMMENT_RELATIONSHIPS}
    present = set()
    for rel in dom.getElementsByTagName("Relationship"):
        if rel.getAttribute("Type") not in wanted:
            continue
        part = opc_target(
            rel.getAttribute("Target"),
            "word/document.xml",
            rel.getAttribute("TargetMode"),
        )
        if part is not None:
            present.add(part)

    next_id = _next_relationship_id(rels_path)
    changed = False
    for rel_type, target in COMMENT_RELATIONSHIPS:
        if opc_target(target, "word/document.xml") in present:
            continue
        rel = dom.createElement("Relationship")
        rel.setAttribute("Id", f"rId{next_id}")
        rel.setAttribute("Type", rel_type)
        rel.setAttribute("Target", target)
        root.appendChild(rel)
        next_id += 1
        changed = True
    if changed:
        rels_path.write_bytes(dom.toxml(encoding="UTF-8"))


def _ensure_content_types(unpacked_dir: Path) -> None:
    content_path = unpacked_dir / "[Content_Types].xml"
    if not content_path.exists():
        return
    dom = _parse(content_path)
    root = dom.documentElement
    present = {
        override.getAttribute("PartName")
        for override in dom.getElementsByTagName("Override")
    }
    changed = False
    for part_name, content_type in COMMENT_CONTENT_TYPES:
        if part_name in present:
            continue
        override = dom.createElement("Override")
        override.setAttribute("PartName", part_name)
        override.setAttribute("ContentType", content_type)
        root.appendChild(override)
        changed = True
    if changed:
        content_path.write_bytes(dom.toxml(encoding="UTF-8"))


def add_comment(
    unpacked_dir: Path | str,
    text: str,
    comment_id: int | None = None,
    author: str = "Claude",
    initials: str = "C",
    parent_id: int | None = None,
    raw: bool = False,
) -> tuple[int, str, str]:
    """Define one comment; returns ``(comment_id, paragraph_id, message)``."""
    unpacked_dir = Path(unpacked_dir)
    if not raw:
        text = xml_escape(text)
    author = xml_escape(author, {'"': "&quot;"})
    initials = xml_escape(initials, {'"': "&quot;"})

    word = unpacked_dir / "word"
    if not word.exists():
        raise FileNotFoundError(f"{word} not found (not an unpacked .docx?)")

    comments = word / "comments.xml"
    if comment_id is None:
        comment_id = _next_comment_id(comments)

    parent_para = None
    if parent_id is not None:
        parent_para = _paragraph_id(comments, parent_id) if comments.exists() else None
        if not parent_para:
            raise ValueError(f"parent comment {parent_id} not found")

    para_id, durable_id = _hex_id(), _hex_id()
    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    if not comments.exists():
        shutil.copy(TEMPLATE_DIR / "comments.xml", comments)
    _ensure_relationships(unpacked_dir)
    _ensure_content_types(unpacked_dir)
    _append_element(
        comments,
        "w:comments",
        COMMENT_XML.format(
            id=comment_id,
            author=author,
            date=stamp,
            initials=initials,
            para_id=para_id,
            text=text,
        ),
    )

    extended = word / "commentsExtended.xml"
    if not extended.exists():
        shutil.copy(TEMPLATE_DIR / "commentsExtended.xml", extended)
    parent_attr = f' w15:paraIdParent="{parent_para}"' if parent_para else ""
    _append_element(
        extended,
        "w15:commentsEx",
        f'<w15:commentEx w15:paraId="{para_id}"{parent_attr} w15:done="0"/>',
    )

    ids = word / "commentsIds.xml"
    if not ids.exists():
        shutil.copy(TEMPLATE_DIR / "commentsIds.xml", ids)
    _append_element(
        ids,
        "w16cid:commentsIds",
        f'<w16cid:commentId w16cid:paraId="{para_id}" w16cid:durableId="{durable_id}"/>',
    )

    extensible = word / "commentsExtensible.xml"
    if not extensible.exists():
        shutil.copy(TEMPLATE_DIR / "commentsExtensible.xml", extensible)
    _append_element(
        extensible,
        "w16cex:commentsExtensible",
        f'<w16cex:commentExtensible w16cex:durableId="{durable_id}" w16cex:dateUtc="{stamp}"/>',
    )

    kind = "reply" if parent_id is not None else "comment"
    return comment_id, para_id, f"Added {kind} id={comment_id} (paraId={para_id})"


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        description="Add a comment to a DOCX (directory or .docx file)."
    )
    parser.add_argument("input", help="Unpacked DOCX directory OR a .docx/.dotx file")
    parser.add_argument("text", help="Comment text (XML-escaped unless --raw)")
    parser.add_argument(
        "--raw", action="store_true", help="Treat text as pre-escaped XML"
    )
    parser.add_argument(
        "--id",
        type=int,
        dest="comment_id",
        help="Comment ID (default: max existing + 1)",
    )
    parser.add_argument("--author", default="Claude", help="Author name")
    parser.add_argument("--initials", default="C", help="Author initials")
    parser.add_argument(
        "--parent", type=int, help="Parent comment ID (makes this a reply)"
    )
    parser.add_argument(
        "-o",
        "--output",
        help="Output .docx path (only for a .docx input; default: overwrite input)",
    )
    args = parser.parse_args(argv)

    source = Path(args.input)
    try:
        if source.is_dir():
            if args.output:
                print("Warning: --output ignored for directory input", file=sys.stderr)
            comment_id, _, message = add_comment(
                source,
                args.text,
                comment_id=args.comment_id,
                author=args.author,
                initials=args.initials,
                parent_id=args.parent,
                raw=args.raw,
            )
            print(message)
        elif source.is_file() and source.suffix.lower() in (".docx", ".dotx"):
            destination = Path(args.output) if args.output else source
            with tempfile.TemporaryDirectory() as tmp:
                work = Path(tmp)
                with zipfile.ZipFile(source) as archive:
                    _safe_extract(archive, work)
                comment_id, _, message = add_comment(
                    work,
                    args.text,
                    comment_id=args.comment_id,
                    author=args.author,
                    initials=args.initials,
                    parent_id=args.parent,
                    raw=args.raw,
                )
                _rezip(work, destination)
            print(message)
            print(
                f"Wrote {destination} (comment defined; add markers to "
                "word/document.xml to make it visible)"
            )
        else:
            print(
                f"Error: {source} is neither a directory nor a .docx/.dotx file",
                file=sys.stderr,
            )
            return 1
    except (FileNotFoundError, ValueError, zipfile.BadZipFile, ExpatError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    if args.parent is not None:
        print(REPLY_HINT.format(pid=args.parent, cid=comment_id))
    else:
        print(MARKER_HINT.format(cid=comment_id))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
