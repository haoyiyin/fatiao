#!/usr/bin/env python3
"""Block-model JSON emit/render for the fatiao-slides skill (issue #7 R08).

`references/blocks.md` described a structured block model that no script produced or
consumed - the document itself said "(future)". This module is that path:

    emit_json(deck.html, measured=None) -> the block document
    render_from_json(document)          -> deck.html

Emission (HTML -> JSON): one slide entry per `<section class="slide">` (any HTML
spelling of the class attribute), `family` from
`data-family` (else the class signature / slugified `data-title`). Blocks are the
`data-slot` elements when the section declares any (a filled contract supplies their
`kind`), else the direct children. Kind: `text`, `shape`, `image`, `table`, `chart`;
tables carry `rows/cols/cells`, charts carry `series[{label,value}]`.

Geometry `x/y/w/h` is **percent of the canvas**, first source wins: an explicit mark
(`data-x/y/w/h` or inline `left/top/width/height`, what a previous render wrote), then
the DOM measurement in a `review.py` render state (matched by browser DOM index - a
parser-inserted `<tbody>` counts, so a bare `<table><tr>` cannot shift the mapping),
then `null`. Nothing is invented.

Rendering (JSON -> HTML): shell/CSS come from the document itself (`shell` + per-slide
`prefix`). A page with `source` is patched in place: only the slot texts whose content
changed are spliced, so an untouched page is byte-identical (entities, `<br/>`, and
markup the family contract does not name all survive); a slot page is addressable only
by its `data-slot` ids, so a block that names no slot of that page is refused with the
mismatch listed instead of being patched positionally (which garbled nested-slot pages).
A `source`-less JSON (written by hand) is built from the family template when the family
has a contract, or from the blocks otherwise; a source-less slide must name a shipped layout slug (or the emitted
`unknown` sentinel) - a typo fails closed instead of rendering a bare section.
`render_from_json(emit_json(x))` is byte-identical to `x` when every
section already carries `data-page` (a deck assembled by `assemble_deck.py`) or the
document is a single no-`data-page` page; every attribute this module reads (`data-page`,
`class`, `style`, `data-theme`, geometry marks) is matched in every HTML spelling **and
entity-decoded** like the browser reads it, so an unquoted `data-page = 3` or an
entity-encoded `data-page="&#51;"` is neither lost by emit nor duplicated by the page
stamp. A multi-page source with no `data-page` (the
shipped `templates/full-decks/*` corpus) gets `data-page="N"` stamped on pages 2..N,
the only delta, because the filmstrip and `review.py` address `section[data-page]`.
An edited page leaves every other page byte-identical (all verified in tests). Only
**text** slots are fillable: an edit to a non-text slot element (image `mediaRef`,
table cells, chart series, shape fill) is refused with the block named, instead of
being accepted by the text-only splice and dropped silently (`references/slots.md`).

    python scripts/deckjson.py emit deck.html [--measured .review/render.json] [--out deck.json]
    python scripts/deckjson.py render --from-json deck.json --out deck.html
"""

from __future__ import annotations

import argparse
import hashlib
import html as html_mod
import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import slotfit  # noqa: E402  (pulls in assemble_deck's section helpers)
from assemble_deck import THEMES, listed_layouts  # noqa: E402

VERSION = 2
CANVAS = (1920, 1080)
KINDS = ("text", "shape", "image", "table", "chart")
UNKNOWN_FAMILY = "unknown"

# The section and slot scanners live in slotfit.py and are quote-agnostic (the four HTML
# spellings of `class=…slide…` and `data-slot=…`), so a page written in any of them is
# emitted, patched and measured by the same contract as the linter (review NEW-1/NEW-2).
OPEN_TAG_RE = re.compile(r"<section\b[^>]*>", re.I)
# Every attribute this module reads is matched in **every HTML spelling** (double quote,
# single quote, unquoted, whitespace around `=`) - the same rule the section/slot
# scanners follow (review NEW-1). A page written `data-page = 3` or `class='slide'`
# used to be invisible to half of the engine: emit lost the page number, `_fix_page`
# stamped a duplicate attribute (round trip no longer byte-identical), and a
# single-quoted `style` hid the block from `_visible`/geometry. Read the value with
# `slotfit.attr_value` (double-quoted group first, same order as the html parser).
ATTR_VALUE = r'(?:"([^"]*)"|\'([^\']*)\'|([^\s"\'>`]+))'
PAGE_RE = re.compile(r"\bdata-page\s*=\s*" + ATTR_VALUE, re.I)
CLASS_RE = re.compile(r"\bclass\s*=\s*" + ATTR_VALUE, re.I)
STYLE_RE = re.compile(r"\bstyle\s*=\s*" + ATTR_VALUE, re.I)
THEME_RE = re.compile(r"\bdata-theme\s*=\s*" + ATTR_VALUE, re.I)
TR_RE = re.compile(r"<tr\b[^>]*>(.*?)</tr>", re.S | re.I)
CELL_RE = re.compile(r"<t[dh]\b[^>]*>(.*?)</t[dh]>", re.S | re.I)
ELEMENT_RE = re.compile(
    r"<(?P<close>/?)(?P<tag>[a-zA-Z][\w:.-]*)"
    r'(?P<attrs>(?:"[^"]*"|\'[^\']*\'|[^>"\'])*?)(?P<self>/?)>',
    re.S,
)
VOID_TAGS = {"img", "br", "hr", "input", "meta", "link", "source", "area", "base",
             "col", "embed", "track", "wbr"}
RAW_TEXT_TAGS = {"script", "style", "textarea", "title"}
BR_RE = re.compile(r"<br\b[^>]*>", re.I)
CHART_RE = re.compile(r'\bdata-chart\s*=\s*(?:"[^"]*"|\'[^\']*\'|[^\s>]+)', re.I)
SERIES_RE = re.compile(r'\bdata-series\s*=\s*(?:"[^"]*"|\'[^\']*\'|[^\s>]+)', re.I)
PERCENT_PROPS = {"left": "x", "top": "y", "width": "w", "height": "h"}
GEOM_KEYS = ("x", "y", "w", "h")
ROW_GROUPS = {"tbody", "thead", "tfoot"}
CELLS = {"td", "th"}
TABLE_FIRST = ("caption", "colgroup", "col", "table")

# ── small helpers ─────────────────────────────────────────────────────────

def sha1_file(path: Path) -> str:
    h = hashlib.sha1()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 16), b""):
            h.update(chunk)
    return h.hexdigest()

def _fmt(value: float) -> str:
    """A percent for an HTML attribute: fixed decimals, no scientific notation."""
    text = f"{value:.6f}".rstrip("0").rstrip(".")
    return text or "0"

def _num(raw: str, total: float) -> float | None:
    """A length from an inline style: `%` passes through, `px` converts via the canvas."""
    m = re.match(r"^\s*(-?[0-9.]+)\s*(%|px)?\s*$", raw or "")
    if not m:
        return None
    value = float(m.group(1))
    unit = m.group(2) or "%"
    return round(value if unit == "%" else value / total * 100.0, 6)

# ── element scanner (index-compatible with review.py's DOM probe) ─────────

def scan_elements(html: str) -> list[dict]:
    """Every element inside `html`, in document order, with depth and span.

    Mirrors review.py's DOM probe `slide.querySelectorAll('*')`: `dom_i` is the
    element's index in that browser list, so a measured `rect` matches its element
    exactly. The HTML parser inserts a `tbody` around a bare `<tr>` (and a `tr` around
    a bare cell); those elements have no source bytes but still occupy a DOM index, so
    they are counted in `dom_i`. `i` is the source-order index (the scanned root is 0,
    and virtual elements are not in the list). Known mismatches: foster-parented table
    content and `<template>` bodies - neither appears in the families.
    """
    out: list[dict] = []
    stack: list[dict] = []
    pos = 0
    dom_i = 0
    while pos < len(html):
        lt = html.find("<", pos)
        if lt < 0:
            break
        if html.startswith("<!--", lt):
            end = html.find("-->", lt + 4)
            pos = len(html) if end < 0 else end + 3
            continue
        if html.startswith("<!", lt) or html.startswith("<?", lt):
            end = html.find(">", lt + 2)
            pos = len(html) if end < 0 else end + 1
            continue
        m = ELEMENT_RE.match(html, lt)
        if not m:
            pos = lt + 1
            continue
        pos = m.end()
        tag = m.group("tag").lower()
        if m.group("close"):
            # Pop down to the matching open tag (browsers close unbalanced markup the
            # same way); virtual elements never carry close offsets.
            for index in range(len(stack) - 1, -1, -1):
                if stack[index]["tag"] == tag:
                    for above in stack[index:]:
                        if not above.get("virtual"):
                            above["close_start"], above["close_end"] = lt, m.end()
                            above.pop("row_group_pending", None)
                    del stack[index:]
                    break
            else:
                if stack:
                    ent = stack.pop()
                    if not ent.get("virtual"):
                        ent["close_start"], ent["close_end"] = lt, m.end()
                        ent.pop("row_group_pending", None)
            continue
        if (stack and stack[-1]["tag"] == "table" and stack[-1].get("row_group_pending")
                and tag not in TABLE_FIRST):
            if tag in ROW_GROUPS:
                stack[-1]["row_group_pending"] = False
            elif tag == "tr" or tag in CELLS:
                stack[-1]["row_group_pending"] = False
                stack.append({"tag": "tbody", "virtual": True, "depth": len(stack) + 1,
                              "dom_i": dom_i})
                dom_i += 1
        if stack and stack[-1]["tag"] in ROW_GROUPS and tag in CELLS:
            stack.append({"tag": "tr", "virtual": True, "depth": len(stack) + 1,
                          "dom_i": dom_i})
            dom_i += 1
        is_root = not out
        entry = {
            "i": len(out),
            "dom_i": None if is_root else dom_i,
            "tag": tag,
            "depth": len(stack) + 1,
            "open_start": lt,
            "open_end": m.end(),
            "attrs": m.group("attrs"),
        }
        if tag == "table":
            entry["row_group_pending"] = True
        if not is_root:
            dom_i += 1
        out.append(entry)
        if tag in RAW_TEXT_TAGS:
            close = re.search(r"</%s\s*>" % re.escape(tag), html[pos:], re.I)
            end = pos + close.end() if close else len(html)
            entry["close_start"] = pos + close.start() if close else end
            entry["close_end"] = end
            pos = end
            continue
        if tag in VOID_TAGS or m.group("self"):
            entry["close_start"] = entry["close_end"] = entry["open_end"]
            continue
        stack.append(entry)
    for ent in stack:  # unclosed tags still measure
        if not ent.get("virtual"):
            ent["close_start"] = ent["close_end"] = len(html)
    return out

def _attr_spans(attrs: str) -> list[tuple[int, int, str, str | None]]:
    """`(start, end, name, value)` for every attribute of an attribute string.

    A quote/boundary-aware tokeniser, not a pattern search: the name `src` inside
    another attribute's quoted value (`alt="use src='fake.png' here"`) is copy, an
    HTML5 unquoted value (`src=real.png`) is an attribute like the browser reads it,
    and `<div data-chart='{"kind": "bars"}'>` keeps its single-quoted JSON intact.
    `start`/`end` span the whole `name=value` (just the name for a boolean attribute),
    so a rewrite replaces the attribute in place instead of adding a duplicate the
    browser would ignore (first occurrence wins).
    """
    out: list[tuple[int, int, str, str | None]] = []
    i, n = 0, len(attrs)
    while i < n:
        while i < n and (attrs[i].isspace() or attrs[i] == "/"):
            i += 1
        if i >= n:
            break
        start = i
        while i < n and not attrs[i].isspace() and attrs[i] not in "=/>":
            i += 1
        name = attrs[start:i]
        if not name:
            i += 1
            continue
        j = i
        while j < n and attrs[j].isspace():
            j += 1
        if j < n and attrs[j] == "=":
            j += 1
            while j < n and attrs[j].isspace():
                j += 1
            if j < n and attrs[j] in "\"'":
                quote = attrs[j]
                end = attrs.find(quote, j + 1)
                value = attrs[j + 1:end if end >= 0 else n]
                i = end + 1 if end >= 0 else n
            else:
                end = j
                while end < n and not attrs[end].isspace() and attrs[end] != ">":
                    end += 1
                value = attrs[j:end]
                i = end
            out.append((start, i, name.lower(), value))
        else:
            i = start + len(name)  # boolean attribute (`disabled`), no value
            out.append((start, i, name.lower(), None))
    return out

def _attr(attrs: str, name: str) -> str | None:
    """One attribute's **decoded** value, or None when absent.

    Parsed as attributes, not matched as text: a `src` inside another attribute's
    value is not an attribute, and an unquoted `src=real.png` is read. First
    occurrence wins, the same way a browser resolves a duplicate attribute.
    HTML character references are decoded **once**, exactly like the browser decodes an
    attribute value before it reads it (`data-x="&#53;"` is 5, `class="sli&#100;e"` is a
    slide, review B-NEW1/B-NEW5/B-NEW7); callers must not unescape again.
    """
    lowered = name.lower()
    for _start, _end, attr_name, value in _attr_spans(attrs):
        if attr_name == lowered:
            return html_mod.unescape(value)
    return None

# ── family / geometry ─────────────────────────────────────────────────────

def _family_of(section_html: str) -> str:
    """`data-family`, else the class signature, else the slugified `data-title`.

    Older single-page templates carry only `data-title="Cover — Split"`; its slug is
    the family slug they were built from.
    """
    m = OPEN_TAG_RE.match(section_html.lstrip())
    open_tag = m.group(0) if m else section_html[:400]
    found = slotfit.family_attr(open_tag)
    if found:
        return found
    classes = CLASS_RE.search(open_tag)
    if classes:
        for token in slotfit.attr_value(classes).split():
            if token not in ("slide", "is-active", "active", "deck"):
                return token
    title = _attr(open_tag, "data-title")
    if title:
        slug = re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")
        if slug:
            return slug
    return UNKNOWN_FAMILY

def _declared_geometry(entry: dict, canvas: tuple[float, float]) -> dict:
    """x/y/w/h already present on the element (`data-*` stamps or inline style)."""
    out: dict[str, float | None] = {key: None for key in GEOM_KEYS}
    for key in GEOM_KEYS:
        raw = _attr(entry["attrs"], f"data-{key}")
        if raw is not None:
            value = _num(raw, canvas[0] if key in ("x", "w") else canvas[1])
            if value is not None:
                out[key] = value
    style = STYLE_RE.search(entry["attrs"])
    if style:
        for part in slotfit.attr_value(style).split(";"):
            if ":" not in part:
                continue
            prop, value = part.split(":", 1)
            prop = prop.strip().lower()
            if prop in PERCENT_PROPS:
                total = canvas[0] if PERCENT_PROPS[prop] in ("x", "w") else canvas[1]
                parsed = _num(value.strip(), total)
                if parsed is not None:
                    out[PERCENT_PROPS[prop]] = parsed
    return out

def _measured_percent(block: dict, canvas: tuple[float, float]) -> dict:
    rect = block.get("rect") or {}
    out: dict[str, float | None] = {}
    for key, span in (("x", canvas[0]), ("w", canvas[0]), ("y", canvas[1]), ("h", canvas[1])):
        value = rect.get(key)
        out[key] = round(float(value) / span * 100.0, 4) if isinstance(value, (int, float)) else None
    return out

def _geometry(entry: dict, measured_block: dict | None, canvas: tuple[float, float]) -> tuple[dict, str]:
    """(x/y/w/h, geom_source). Declared marks win so a round trip cannot drift."""
    declared = _declared_geometry(entry, canvas)
    measured = _measured_percent(measured_block, canvas) if measured_block else {}
    values: dict[str, float | None] = {}
    for key in GEOM_KEYS:
        if declared.get(key) is not None:
            values[key] = declared[key]
        elif measured.get(key) is not None:
            values[key] = measured[key]
        else:
            values[key] = None
    source = "inline" if any(declared.get(k) is not None for k in GEOM_KEYS) else (
        "measured" if any(measured.get(k) is not None for k in GEOM_KEYS) else "unknown")
    return values, source

# ── block content ─────────────────────────────────────────────────────────

def element_inner(entry: dict, html: str) -> str:
    return html[entry["open_end"]:entry["close_start"]]

def plain_lines(inner: str) -> list[str]:
    """Visible lines: `<br>` separated, tags stripped, entities decoded."""
    return [line for line in (slotfit.slot_text(part) for part in BR_RE.split(inner))]

def _parse_table(inner: str) -> dict | None:
    # Cells carry the **data**: tags are stripped first (a decoded `&lt;b&gt;` must stay
    # literal text, not turn into markup), then entities are decoded - the same data
    # shape `_parse_chart` and the text path emit. `_content_markup` escapes once on the
    # way back, so an edited table cannot double-escape the cells it did not change.
    rows = [[html_mod.unescape(re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", cell))).strip()
             for cell in CELL_RE.findall(row)] for row in TR_RE.findall(inner)]
    rows = [row for row in rows if row]
    if not rows:
        return None
    cols = max(len(row) for row in rows)
    return {"rows": len(rows), "cols": cols,
            "cells": [row + [""] * (cols - len(row)) for row in rows]}

def _parse_chart(entry: dict, inner: str) -> dict:
    raw = _attr(entry["attrs"], "data-chart") or ""
    kind, label, series = raw, "", []
    if raw.strip().startswith("{"):
        try:
            payload = json.loads(raw)
            kind = str(payload.get("kind") or "bars")
            label = str(payload.get("label") or "")
            series = payload.get("series") or []
        except ValueError:
            series = []
    else:
        label = slotfit.slot_text(inner)[:80]
    raw_series = _attr(entry["attrs"], "data-series")
    if raw_series:
        try:
            parsed = json.loads(raw_series)
        except ValueError:
            parsed = None
        if isinstance(parsed, list):
            series = parsed
    clean = []
    for item in series if isinstance(series, list) else []:
        if isinstance(item, dict):
            clean.append({"label": str(item.get("label", "")), "value": item.get("value")})
        elif isinstance(item, list) and len(item) == 2:
            clean.append({"label": str(item[0]), "value": item[1]})
    return {"kind": kind or "bars", "label": label, "series": clean}

def _media_ref(text: str) -> tuple[str | None, str]:
    """`(src, alt)` of an `<img>`, decoded **once** - the same data shape `_parse_table`
    and `_parse_chart` emit.

    Read via `_attr` (quote-backreference, so `alt="R&amp;D's share"` is not truncated at
    the apostrophe; the value is entity-decoded once there), so `_content_markup`'s single
    `html.escape` round trips: entities cannot compound, and an edit cannot rewrite a
    truncated value.
    """
    src, alt = _attr(text, "src"), _attr(text, "alt")
    return src, alt if alt is not None else ""

def content_of(entry: dict, html: str, kind: str) -> dict:
    """The content fields of one block, used by emit and by render's change check."""
    inner = element_inner(entry, html)
    if kind == "text":
        return {"lines": plain_lines(inner), "paras": []}
    if kind == "image":
        media, alt = _media_ref(entry["attrs"] + inner)
        return {"lines": [], "paras": [], "mediaRef": media, "alt": alt}
    if kind == "table":
        return {"lines": [], "paras": [], "table": _parse_table(inner) or {"rows": 0, "cols": 0, "cells": []}}
    if kind == "chart":
        return {"lines": [], "paras": [], "chart": _parse_chart(entry, inner)}
    return {"lines": [], "paras": []}

def _content_key(block: dict) -> str:
    fields = {key: block.get(key) for key in
              ("lines", "paras", "table", "mediaRef", "alt", "chart")}
    return json.dumps(fields, sort_keys=True, ensure_ascii=False)

def infer_kind(tag: str, attrs: str, inner: str) -> str:
    if tag == "table":
        return "table"
    if tag == "img":
        return "image"
    if CHART_RE.search(attrs) or re.search(r"\bsvg\b", tag):
        return "chart" if (CHART_RE.search(attrs) or SERIES_RE.search(attrs)) else "shape"
    return "text" if slotfit.slot_text(inner) else "shape"

def _visible(entry: dict, kind: str, content: dict) -> bool:
    """Empty decoration without a box is layout noise, not a block."""
    if entry["tag"] in ("script", "style") or entry["tag"] in VOID_TAGS:
        return entry["tag"] == "img"
    if content.get("lines") or content.get("table") or content.get("mediaRef") is not None:
        return True
    if kind == "chart":
        return True
    style = STYLE_RE.search(entry["attrs"])
    return bool(style and re.search(r"\b(background|border)\b", slotfit.attr_value(style)))

# ── emit ──────────────────────────────────────────────────────────────────

def _sections(html: str) -> list[dict]:
    """Every `<section class="slide">` in document order, any HTML spelling.

    Comments are masked first (same-length, so the offsets still slice the original):
    a commented-out `<section class="slide">` is not a page - the linter already masks
    it, and emit used to add a phantom slide the linter never saw (review B-NEW4).
    """
    masked = slotfit.mask_comments(html)
    out = []
    for m in slotfit.SECTION_OPEN_RE.finditer(masked):
        cm = slotfit.CLASS_ATTR_RE.search(m.group(1))
        if not cm or "slide" not in slotfit.attr_value(cm).split():
            continue
        close = slotfit.SECTION_CLOSE_RE.search(masked, m.end())
        if close is None:
            continue
        section = html[m.start():close.end()]
        page = PAGE_RE.search(section)
        page_value = slotfit.attr_value(page) if page else None
        out.append({
            "start": m.start(),
            "end": close.end(),
            "html": section,
            "page": int(page_value) if page_value and page_value.strip().isdigit() else None,
            "family": _family_of(section),
        })
    return out

def _detect_theme(head: str) -> str | None:
    found = THEME_RE.search(head)
    if found:
        return slotfit.attr_value(found)
    # The `id` and `href` values are decoded before they are compared/used, like the
    # browser: `id="&#116;heme-link"` is `theme-link` (review B-NEW7 guard: every
    # attribute of a real template must read in the entity-encoded spelling).
    link = re.search(
        r'''\bid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"'`=]+))'''
        r'''[^>]*?\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>"']+))''', head, re.I)
    if link:
        identity = next((g for g in link.groups()[:3] if g is not None), "")
        href = next((g for g in link.groups()[3:] if g is not None), None)
        if html_mod.unescape(identity) == "theme-link" and href is not None:
            return Path(html_mod.unescape(href)).stem
    for css in sorted(THEMES.glob("*.css")):
        text = css.read_text(encoding="utf-8")
        if text in head or text.strip() in head:
            return css.stem
    return None

def _canvas_of(html: str) -> tuple[int, int] | None:
    """The `.deck` `data-w`/`data-h`, or None; scoped to the deck tag like review.py
    (the stylesheet/runtime contain `data-w`-shaped text). The class and the numeric
    attributes are read with the quote-agnostic tokenizer, so `class='deck'` or
    `data-w=1920` counts like the browser counts it.
    """
    for m in re.finditer(r"<div\b[^>]*>", html, re.I):
        tag = m.group(0)
        if "deck" not in (_attr(tag, "class") or "").split():
            continue
        found, other = _attr(tag, "data-w"), _attr(tag, "data-h")
        if found and other:
            try:
                return int(float(found)), int(float(other))
            except ValueError:
                return None
        return None
    return None

def _measured_pages(measured, deck: Path | None) -> tuple[dict, tuple[int, int]]:
    """The render.json payload (path / JSON text / dict) -> {page: measured page}."""
    if measured is None:
        return {}, CANVAS
    if isinstance(measured, dict):
        payload = measured
    else:
        text = str(measured)
        if not isinstance(measured, Path) and text.lstrip().startswith("{"):
            payload = json.loads(text)
        else:
            path = Path(measured)
            if not path.is_file():
                raise SystemExit(f"--measured file not found: {path}")
            payload = json.loads(path.read_text(encoding="utf-8"))
    if "pages" not in payload:
        raise SystemExit("--measured is not a review.py render state (no `pages`) - "
                         "run: review.py render <deck.html> --out .review/")
    if deck is not None and payload.get("deck_sha") and deck.is_file():
        if payload["deck_sha"] != sha1_file(deck):
            raise SystemExit(f"--measured is stale: it was rendered from a different {deck} - "
                             f"re-run: review.py render {deck} --out .review/")
    canvas = payload.get("canvas") or {}
    size = (int(canvas.get("w") or CANVAS[0]), int(canvas.get("h") or CANVAS[1]))
    return {p.get("page"): p for p in payload["pages"]}, size

def _block_for(entry: dict, section_html: str, measured: dict | None,
               canvas: tuple[float, float], block_id: str, contract_kind: str | None = None) -> dict | None:
    kind = contract_kind or infer_kind(entry["tag"], entry["attrs"], element_inner(entry, section_html))
    if kind not in KINDS:
        kind = "text"
    content = content_of(entry, section_html, kind)
    if contract_kind is None and not _visible(entry, kind, content):
        return None
    geometry, geom_source = _geometry(entry, measured, canvas)
    block = {
        "id": block_id,
        "kind": kind,
        **geometry,
        "geom_source": geom_source,
        "lines": content.get("lines", []),
        "paras": content.get("paras", []),
        "fill": _fill_of(entry["attrs"]),
        "line": _line_of(entry["attrs"]),
        "geom": _rect_kind(entry["attrs"]),
    }
    for extra in ("table", "mediaRef", "alt", "chart"):
        if extra in content:
            block[extra] = content[extra]
    return block

def _fill_of(attrs: str) -> dict:
    style = STYLE_RE.search(attrs)
    if not style:
        return {"kind": "none"}
    decls = _decls(slotfit.attr_value(style))
    value = decls.get("background") or decls.get("background-color") or ""
    if not value or value.strip().lower() in ("none", "transparent"):
        return {"kind": "none"}
    if "gradient" in value.lower():
        return {"kind": "gradient", "css": value.strip()}
    if "url(" in value.lower():
        return {"kind": "picture", "css": value.strip()}
    return {"kind": "solid", "color": value.strip()}

def _line_of(attrs: str) -> dict:
    style = STYLE_RE.search(attrs)
    if not style:
        return {"none": True}
    decls = _decls(slotfit.attr_value(style))
    value = decls.get("border") or decls.get("border-color") or ""
    if not value or value.strip().lower() in ("none", "0", "transparent"):
        return {"none": True}
    width = re.search(r"([0-9.]+)\s*px", value)
    color = value
    for pattern in (r"^[0-9.]+\s*px\s*", r"^(?:solid|dashed|dotted|double)\s+",
                    r"\s+(?:solid|dashed|dotted|double)$"):
        color = re.sub(pattern, "", color, flags=re.I).strip()
    return {"color": color or value.strip(), "width": float(width.group(1)) if width else 1.0}

def _rect_kind(attrs: str) -> str:
    style = STYLE_RE.search(attrs)
    if not style:
        return "rect"
    radius = _decls(slotfit.attr_value(style)).get("border-radius", "")
    if not radius:
        return "rect"
    if radius.strip().startswith("50%"):
        return "ellipse"
    return "roundRect" if any(ch.isdigit() and ch != "0" for ch in radius) else "rect"

def _decls(style: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for part in style.split(";"):
        if ":" in part:
            key, value = part.split(":", 1)
            out[key.strip().lower()] = value.strip()
    return out

def _duplicate_slot_ids(section_html: str) -> list[str]:
    """`data-slot` ids used more than once in one section (malformed: no stable id).

    Comment-masked and entity-decoded like the slot scan: a duplicate that exists only
    inside `<!-- … -->` is not part of the page, and `data-slot="met&#114;ic"` is a
    second `metric` (review B-NEW1/B-NEW4).
    """
    seen: dict[str, int] = {}
    for match in slotfit.SLOT_ATTR_RE.finditer(slotfit.mask_comments(section_html)):
        slot = slotfit.slot_id_of(match)
        if not slot:
            continue
        seen[slot] = seen.get(slot, 0) + 1
    return [slot for slot, count in seen.items() if count > 1]

def blocks_of(section_html: str, family: str, measured: dict | None,
              canvas: tuple[float, float]) -> list[dict]:
    """The section's blocks; `measured` is a review.py page whose block `i` is the
    browser DOM index (`scan_elements`' `dom_i`), not the source-order index.
    """
    entries = scan_elements(section_html)
    if not entries:
        return []
    section = entries[0]
    by_offset = {entry["open_start"]: entry for entry in entries}
    measured_blocks = {b.get("i"): b for b in (measured or {}).get("blocks", [])}

    has_contract = family in slotfit.family_names()
    # `data-slot` elements are the block model's declarative surface whether or not the
    # family has a filled contract yet (cover-split carries slots; only hero-number and
    # asym-2-1 have a contract). Without this, a slot page emitted one flattened block.
    # Comment-masked: a `data-slot` that exists only inside a comment is not an element
    # (review B-NEW4), and offsets still slice the original markup.
    slot_matches = list(slotfit.SLOT_ATTR_RE.finditer(slotfit.mask_comments(section_html)))
    if slot_matches:
        contract = ({s["id"]: s for s in slotfit.family_spec(family)["slots"]}
                    if has_contract else {})
        out: list[dict] = []
        for n, match in enumerate(slot_matches, 1):
            entry = by_offset.get(match.start())
            if entry is None:
                continue
            slot_id = slotfit.slot_id_of(match)
            slot = contract.get(slot_id, {})
            block = _block_for(entry, section_html, measured_blocks.get(entry["dom_i"]),
                               canvas, slot_id, slot.get("kind"))
            if block is not None:
                out.append(block)
        return out

    base = section["depth"]
    children = [e for e in entries[1:] if e["depth"] == base + 1]
    out = []
    for n, entry in enumerate(children, 1):
        block = _block_for(entry, section_html, measured_blocks.get(entry["dom_i"]),
                           canvas, f"b_{n}")
        if block is not None:
            out.append(block)
    return out

def emit_json(deck, measured=None) -> dict:
    """HTML -> block document. `measured` is a review.py render state, optional."""
    if isinstance(deck, Path) or (isinstance(deck, str) and "\n" not in deck and "<section" not in deck):
        path = Path(deck)
        if not path.is_file():
            raise SystemExit(f"no such deck: {path}")
        html = path.read_text(encoding="utf-8")
        deck_path: Path | None = path
    else:
        html = str(deck)
        deck_path = None
    sections = _sections(html)
    if not sections:
        raise SystemExit("no <section class=\"slide\"> pages found - cannot emit a block document "
                         "(see references/lint H5: pages live inside <div class=\"deck\">)")
    measured_pages, measured_canvas = _measured_pages(measured, deck_path)
    canvas = _canvas_of(html) or measured_canvas or CANVAS
    theme = _detect_theme(html)
    slides = []
    previous_end = sections[0]["start"]
    for index, section in enumerate(sections, 1):
        duplicates = _duplicate_slot_ids(section["html"])
        if duplicates:
            raise SystemExit(
                f"slide {index} ({section['family']}): duplicate data-slot id(s) "
                f"{', '.join(duplicates)} - slot ids must be unique per slide; a duplicated "
                f"slot has no stable block id and the round trip would silently lose its geometry")
        page = section["page"] or index
        slides.append({
            "id": f"s_{index:03d}",
            "page": page,
            "family": section["family"],
            "prefix": html[previous_end:section["start"]],
            "source": section["html"],
            "blocks": blocks_of(section["html"], section["family"],
                                measured_pages.get(page), canvas),
        })
        previous_end = section["end"]
    return {
        "version": VERSION,
        "width": canvas[0],
        "height": canvas[1],
        "theme": theme,
        "shell": {"head": html[:sections[0]["start"]], "tail": html[sections[-1]["end"]:]},
        "slides": slides,
    }

# ── render ────────────────────────────────────────────────────────────────

def _style_with(open_tag: str, props: dict[str, str], drop: tuple[str, ...] = ()) -> str:
    """A full `<...>` tag with `props` merged into (or removed from) its style."""
    if not open_tag.endswith(">"):
        open_tag += ">"
    existing = STYLE_RE.search(open_tag)
    if not props and not drop:
        return open_tag
    decls = _decls(slotfit.attr_value(existing)) if existing else {}
    for key in drop:
        decls.pop(key, None)
    decls.update(props)
    body = open_tag[:-1].rstrip()
    if existing:
        body = body[:existing.start()].rstrip() + body[existing.end():]
    style = ";".join(f"{key}:{value}" for key, value in decls.items())
    return f'{body.rstrip()} style="{style}">' if style else body.rstrip() + ">"

def _geometry_style(block: dict) -> dict[str, str]:
    if any(block.get(key) is None for key in GEOM_KEYS):
        return {}
    return {"position": "absolute", "margin": "0",
            "left": f"{_fmt(block['x'])}%", "top": f"{_fmt(block['y'])}%",
            "width": f"{_fmt(block['w'])}%", "height": f"{_fmt(block['h'])}%"}

def _stamp_geometry(open_tag: str, block: dict) -> str:
    """`data-x/y/w/h` on a slot element: geometry travels, layout does not move."""
    props = {f"data-{key}": _fmt(block[key]) for key in GEOM_KEYS if block.get(key) is not None}
    if not props:
        return open_tag
    return _set_attrs(open_tag, props)

def _attr_text(name: str, value: str) -> str:
    """One attribute; values containing `"` move to single quotes (HTML entity escaped)."""
    escaped = html_mod.escape(str(value), quote=True)
    return f'{name}="{escaped}"' if '"' not in str(value) else f"{name}='{escaped}'"

def _set_attrs(open_tag: str, pairs: dict[str, str]) -> str:
    """A full `<...>` tag with `pairs` replaced **in place** (or added when absent).

    Tokeniser-based: an existing attribute is rewritten wherever it sits and in
    whatever form it has (quoted or HTML5-unquoted). The old remove-then-append
    regex only knew quoted forms, so `<img src=real.png alt=myalt>` grew
    `src="" alt="new"` duplicates - the browser keeps the first occurrence, so the
    edit silently did nothing.
    """
    body = open_tag[:-1] if open_tag.endswith(">") else open_tag
    selfclose = body.rstrip().endswith("/")
    if selfclose:
        body = body.rstrip()[:-1]
    head = re.match(r"<\s*[^\s/>]+", body)
    prefix = head.group(0) if head else body
    attrs = body[len(prefix):]
    wanted = {name.lower(): (name, value) for name, value in pairs.items()}
    replacements: list[tuple[int, int, str]] = []
    placed: set[str] = set()
    for start, end, attr_name, _value in _attr_spans(attrs):
        if attr_name in wanted and attr_name not in placed:
            placed.add(attr_name)
            name, value = wanted[attr_name]
            replacements.append((start, end, _attr_text(name, value)))
    for lower, (name, value) in wanted.items():
        if lower not in placed:
            replacements.append((len(attrs), len(attrs), " " + _attr_text(name, value)))
    out = attrs
    for start, end, text in sorted(replacements, reverse=True):
        out = out[:start] + text + out[end:]
    return prefix + out.rstrip() + ("/>" if selfclose else ">")

def _chart_attrs(block: dict) -> dict[str, str]:
    chart = block.get("chart") or {}
    return {
        "data-chart": str(chart.get("kind") or "bars"),
        "data-series": json.dumps(chart.get("series", []), ensure_ascii=False),
    }

def _content_markup(block: dict) -> str:
    """The block's **inner** markup, rebuilt from the JSON content fields."""
    kind = block.get("kind", "text")
    if kind in ("image",):
        return ""
    if kind == "table":
        table = block.get("table") or {}
        return "".join("<tr>" + "".join(f"<td>{html_mod.escape(str(cell))}</td>" for cell in row)
                       + "</tr>" for row in table.get("cells", []))
    if kind == "chart":
        return html_mod.escape(str((block.get("chart") or {}).get("label") or ""))
    if block.get("paras"):
        parts = []
        for para in block["paras"]:
            runs = "".join(
                '<span style="%s">%s</span>' % (
                    ";".join(f"{k}:{v}" for k, v in (
                        ("color", run.get("color")), ("font-size", f'{run["size"]}px' if run.get("size") else None),
                        ("font-weight", "700" if run.get("bold") else None),
                        ("font-style", "italic" if run.get("italic") else None)) if v),
                    html_mod.escape(str(run.get("text", ""))))
                for run in para.get("runs", []))
            align = {"l": "left", "c": "center", "r": "right"}.get(para.get("align", "l"))
            parts.append(f'<p style="text-align:{align}">{runs}</p>' if align else f"<p>{runs}</p>")
        return "".join(parts)
    return "<br>".join(html_mod.escape(str(line)) for line in block.get("lines", []))

def _element_markup(block: dict) -> str:
    """A whole element for a block that has no source child (new/extra block)."""
    kind = block.get("kind", "text")
    if kind == "image":
        return (f"<img {_attr_text('src', block.get('mediaRef') or '')} "
                f"{_attr_text('alt', block.get('alt') or '')}>")
    if kind == "table":
        return f"<table>{_content_markup(block)}</table>"
    if kind == "chart":
        attrs = " ".join(_attr_text(name, value) for name, value in _chart_attrs(block).items())
        return f"<div {attrs}>{_content_markup(block)}</div>"
    style = ";".join(f"{k}:{v}" for k, v in _geometry_style(block).items())
    style_attr = f" {_attr_text('style', style)}" if style else ""
    return f"<div{style_attr}>{_content_markup(block)}</div>"

def _render_child(span_html: str, entry: dict, block: dict, section_html: str,
                  canvas: tuple[float, float]) -> str:
    """One generic block: keep the source markup unless content/geometry was edited."""
    kind = block.get("kind", "text")
    source_content = content_of(entry, section_html, kind if kind in KINDS else "text")
    open_tag = span_html[:entry["open_end"] - entry["open_start"]]
    inner = element_inner(entry, section_html)
    close = section_html[entry["close_start"]:entry["close_end"]]
    if _content_key({"kind": kind, **source_content}) != _content_key(block):
        if kind == "image":
            open_tag = _set_attrs(open_tag, {"src": block.get("mediaRef") or "",
                                             "alt": block.get("alt") or ""})
        elif kind == "chart":
            open_tag = _set_attrs(open_tag, _chart_attrs(block))
        inner = _content_markup(block)
    declared, _ = _geometry(entry, None, canvas)
    # Only write geometry when the JSON disagrees with what the element already declares:
    # an untouched element keeps its exact attributes (byte-identical round trip).
    if not all(block.get(key) is not None and declared.get(key) == block.get(key)
               for key in GEOM_KEYS):
        open_tag = _style_with(open_tag, _geometry_style(block))
    return open_tag + inner + close

def _patch_section(source: str, blocks: list[dict], page: int,
                   canvas: tuple[float, float]) -> str:
    entries = scan_elements(source)
    if not entries:
        return _build_section(blocks, page)
    base = entries[0]["depth"]
    children = [e for e in entries[1:] if e["depth"] == base + 1]
    kept = []
    for child in children:
        kind = infer_kind(child["tag"], child["attrs"], element_inner(child, source))
        content = content_of(child, source, kind)
        if _visible(child, kind, content):
            kept.append(child)
    replacements: list[tuple[int, int, str]] = []
    for child, block in zip(kept, blocks):
        old = source[child["open_start"]:child["close_end"]]
        new = _render_child(old, child, block, source, canvas)
        if new != old:
            replacements.append((child["open_start"], child["close_end"], new))
    for child in kept[len(blocks):]:
        replacements.append((child["open_start"], child["close_end"], ""))
    extra = "".join(_element_markup(block) for block in blocks[len(kept):])
    out = source
    for start, end, text in reversed(replacements):
        out = out[:start] + text + out[end:]
    if extra:
        close_at = out.rfind("</section>")
        out = out[:close_at] + extra + out[close_at:]
    return _fix_page(out, page)

def _fix_page(section: str, page: int) -> str:
    """Stamp the page number; a section already carrying it is left byte-identical.

    A source with no `data-page` at all (a `templates/single-page/*.html` used
directly) is only stamped once it is not page 1, so an untouched single page
round trips.
    """
    current = PAGE_RE.search(section)
    if current and slotfit.attr_value(current) == str(page):
        return section
    if current is None and page == 1:
        return section
    out = re.sub(r"\s*data-page\s*=\s*(?:\"[^\"]*\"|'[^']*'|[^\s>]+)", "", section, count=1)
    out = out.replace("<section", f'<section data-page="{page}"', 1)
    if page != 1:
        out = out.replace(" is-active", "", 1)
    return out

def _build_section(blocks: list[dict], page: int, family: str = UNKNOWN_FAMILY) -> str:
    body = "".join(_element_markup(block) for block in blocks)
    return (f'<section class="slide" data-page="{page}" data-family="{family}">{body}</section>')

def _stamp_slots(section: str, blocks: list[dict], canvas: tuple[float, float]) -> str:
    by_id = {block["id"]: block for block in blocks}
    entries = {entry["open_start"]: entry for entry in scan_elements(section)}
    out, last = [], 0
    for match in slotfit.SLOT_ATTR_RE.finditer(slotfit.mask_comments(section)):
        slot_id = slotfit.slot_id_of(match)
        block = by_id.get(slot_id)
        if block is None:
            continue
        entry = entries.get(match.start())
        if entry is not None:
            declared = _declared_geometry(entry, canvas)
            # Already on the element: do not rewrite it (an untouched page keeps its
            # exact bytes; an inline-marked slot does not grow data-* copies).
            if all(block.get(key) is not None and declared.get(key) == block.get(key)
                   for key in GEOM_KEYS):
                continue
        stamped = _stamp_geometry(match.group(0), block)
        if stamped == match.group(0):
            continue
        out.append(section[last:match.start()])
        out.append(stamped)
        last = match.end()
    out.append(section[last:])
    return "".join(out)

def _slot_entries(source: str) -> dict[str, dict]:
    """{slot id: element} for every `data-slot` element of `source` (comments masked,
    attribute values entity-decoded - the same view `slotfit.scan_slots` takes)."""
    by_offset = {entry["open_start"]: entry for entry in scan_elements(source)}
    out: dict[str, dict] = {}
    for match in slotfit.SLOT_ATTR_RE.finditer(slotfit.mask_comments(source)):
        entry = by_offset.get(match.start())
        slot_id = slotfit.slot_id_of(match)
        if entry is not None and slot_id:
            out.setdefault(slot_id, entry)
    return out

def _block_text(block: dict) -> str:
    """The block's plain text: `paras` when present (they replace `lines`), else `lines`."""
    paras = block.get("paras") or []
    if paras:
        return "\n".join("".join(str(run.get("text", "")) for run in para.get("runs", []))
                          for para in paras)
    return "\n".join(block.get("lines") or [])

def _slot_values(blocks: list[dict], source: str = "") -> dict[str, str]:
    """Text for the slots the render would actually change.

    A slot whose source markup already holds the block's text is left alone: only
    changed slots are spliced, so an untouched page round trips byte-for-byte
    (`&nbsp;` / `<br/>` keep their exact spelling). With no source (a hand-written
    JSON) every non-empty text block is a value.
    """
    entries = _slot_entries(source) if source else {}
    out: dict[str, str] = {}
    for block in blocks:
        if block.get("kind", "text") != "text":
            continue
        text = _block_text(block)
        if not text.strip():
            continue  # empty copy keeps the source/template placeholder
        entry = entries.get(block.get("id"))
        if entry is not None:
            current = content_of(entry, source, "text")
            if (current.get("lines") == block.get("lines")
                    and (current.get("paras") or []) == (block.get("paras") or [])):
                continue
        out[block["id"]] = text
    return out

def _slot_edit_key(block: dict) -> str:
    """Content + paint a slot page can carry: everything except `x/y/w/h`, which the
    renderer stamps (`_stamp_slots`), so a geometry edit is applied, not dropped."""
    return json.dumps({key: block.get(key) for key in
                       ("lines", "paras", "table", "mediaRef", "alt", "chart",
                        "fill", "line", "geom")},
                      sort_keys=True, ensure_ascii=False)

def _basis_slot_block(entry: dict, basis: str) -> dict:
    """The page element's own block, in the shape `blocks_of` emits."""
    kind = infer_kind(entry["tag"], entry["attrs"], element_inner(entry, basis))
    return {"kind": kind, **content_of(entry, basis, kind),
            "fill": _fill_of(entry["attrs"]), "line": _line_of(entry["attrs"]),
            "geom": _rect_kind(entry["attrs"])}

def _unfillable_slot_blocks(blocks: list[dict], basis: str) -> list[tuple[str, str, str]]:
    """`(id, block kind, page kind)` for every block the text splice would drop.

    A slot page renders through `slotfit.splice_section`, which replaces text nodes only.
    A block that changes its element's kind, or edits a non-text slot (image `mediaRef`,
    table cells, chart series, shape fill), used to be accepted and then vanish with no
    error; `references/slots.md` calls those kinds "reserved ... and not fillable yet",
    so the block model refuses the edit instead (review NEW-3).
    """
    entries = _slot_entries(basis) if basis else {}
    bad: list[tuple[str, str, str]] = []
    for block in blocks:
        wanted = str(block.get("kind", "text"))
        entry = entries.get(str(block.get("id")))
        if entry is None:
            if wanted != "text":  # a non-text block with no element to render into
                bad.append((str(block.get("id")), wanted, "-"))
            continue
        current = _basis_slot_block(entry, basis)
        if wanted != current["kind"] or (wanted != "text"
                                         and _slot_edit_key(block) != _slot_edit_key(current)):
            bad.append((str(block.get("id")), wanted, current["kind"]))
    return bad

def _refuse_unfillable_slots(index: int, family: str, blocks: list[dict], basis: str) -> None:
    bad = _unfillable_slot_blocks(blocks, basis)
    if not bad:
        return
    listed = ", ".join(f"{bid} (block kind={wanted}, page kind={current})"
                       for bid, wanted, current in bad[:8])
    raise SystemExit(
        f"slide {index} ({family}): block(s) {listed} cannot be rendered on this slot "
        f"page - only text slots are fillable yet (references/slots.md reserves "
        f"shape/image/table/chart), so the text splice would accept the edit and drop it "
        f"silently. Revert the block, edit that element in the page markup, or use a text slot")

def _render_slide(slide: dict, index: int, canvas: tuple[float, float]) -> str:
    family = slide.get("family") or UNKNOWN_FAMILY
    blocks = slide.get("blocks") or []
    page = slide.get("page") or index
    source = slide.get("source") or ""
    # The slot route applies when the source really carries `data-slot` elements and the
    # blocks name them. A page whose family has a contract but whose markup has no slots
    # (e.g. a hand-built section tagged `data-family="hero-number"`) emits generic `b_1`
    # blocks and is patched generically. A slot page is only addressable by its slot ids:
    # a block that names none of them is refused with the mismatch listed. Falling
    # through to `_patch_section` instead pairs the section's direct children by position,
    # and on a nested-slot page (asym-2-1, cover-split) that pair-up replaces the wrapper
    # elements and silently deletes every slot; appending the unknown block would create
    # an element no later emit can name back (slot pages emit one block per data-slot).
    # Blocks the text splice cannot carry (non-text slots, kind changes) are refused too,
    # instead of silently dropping the edit (`_refuse_unfillable_slots`). A malformed slot
    # element is refused for the same reason: an unclosed element cannot be spliced
    # (review B-NEW3) and nested elements make the outer splice replace the inner one
    # (review B-NEW6). Comment-masked and entity-decoded like `slotfit.scan_slots`.
    masked = slotfit.mask_comments(source) if source else ""
    declared = {slotfit.slot_id_of(m) for m in slotfit.SLOT_ATTR_RE.finditer(masked)} - {""}
    if source and declared:
        unclosed = set(slotfit.unclosed_slot_ids(source))
        bad = [str(b.get("id")) for b in blocks if str(b.get("id")) in unclosed]
        if bad:
            raise SystemExit(
                f"slide {index} ({family}): data-slot element(s) {', '.join(dict.fromkeys(bad))} "
                f"are never closed (no matching close tag) - the text splice cannot address "
                f"them and the edit would be dropped silently; close the element in the page "
                f"markup, or drop its data-slot")
        nested = slotfit.nested_slot_ids(source)
        if nested:
            raise SystemExit(
                f"slide {index} ({family}): data-slot element(s) {', '.join(nested)} are "
                f"nested inside another data-slot element - the outer splice replaces the "
                f"inner element, so an inner edit would be dropped silently; do not nest "
                f"data-slot elements")
        unknown = [b for b in blocks if b.get("id") not in declared]
        if unknown:
            raise SystemExit(
                f"slide {index} ({family}): block id(s) "
                f"{', '.join(str(b.get('id')) for b in unknown[:8])} name no data-slot of this "
                f"page (its slots: {', '.join(sorted(declared))}) - a slot page's block ids "
                f"are its slot ids; re-emit the deck, or use a slot id as the block id")
        _refuse_unfillable_slots(index, family, blocks, source)
        # Patch the emitted markup in place: only the changed slot texts are spliced, so
        # unchanged text keeps its exact bytes and markup the contract does not name is
        # preserved. The splicer is slotfit's (never `assemble_deck.fill_slots`, which also
        # does a family-wide `{{key}}` replace and deletes leftover `{{...}}` - that ate
        # braces in supplied copy and interpolated one slot into another). `slotfit.fill`
        # rebuilds from the family template only when there is no source at all (a
        # hand-written JSON document).
        section = slotfit.splice_section(_fix_page(source, page), _slot_values(blocks, source))
        return _stamp_slots(section, blocks, canvas)
    if source:
        return _patch_section(source, blocks, page, canvas)
    if family in slotfit.family_names():
        _refuse_unfillable_slots(index, family, blocks, slotfit.template_section(family))
        section = slotfit.fill(family, _slot_values(blocks)).html
        return _stamp_slots(_fix_page(section, page), blocks, canvas)
    return _fix_page(_build_section(blocks, page, family), page)

def _validate(doc: dict) -> None:
    if not isinstance(doc, dict) or doc.get("version") != VERSION:
        raise SystemExit(f"block document version must be {VERSION} "
                         f"(got {doc.get('version') if isinstance(doc, dict) else type(doc).__name__})")
    if not isinstance(doc.get("slides"), list) or not doc["slides"]:
        raise SystemExit("block document has no slides")
    # A slide with no `source` has no markup to patch: its `family` decides what the
    # renderer builds, so a slug that names no shipped layout (a typo like `hero-numbr`)
    # must fail instead of silently emitting a generic section. `unknown` is the emitted
    # sentinel for a section with no family signal and stays legal; a slide that carries
    # its `source` is patched in place, so its family is informational (the full-decks
    # corpus uses per-page slugs like `kpis` that are no layout).
    layouts = set(listed_layouts()) | {UNKNOWN_FAMILY}
    for index, slide in enumerate(doc["slides"], 1):
        if not isinstance(slide, dict) or not slide.get("family"):
            raise SystemExit(f"slide {index} has no family")
        if not slide.get("source") and slide["family"] not in layouts:
            raise SystemExit(f"slide {index}: family {slide['family']!r} is not a shipped layout "
                             f"(and the slide has no source to patch); use a layout slug from "
                             f"references/layouts.md, or '{UNKNOWN_FAMILY}' to build from the blocks")
        if not isinstance(slide.get("blocks"), list):
            raise SystemExit(f"slide {index} has no blocks list")
        seen_ids: set[str] = set()
        for block in slide["blocks"]:
            if not isinstance(block, dict) or block.get("kind") not in KINDS:
                raise SystemExit(f"slide {index}: bad block kind "
                                 f"{block.get('kind')!r} (want one of {KINDS})")
            if not block.get("id"):
                raise SystemExit(f"slide {index}: a block has no id")
            if block["id"] in seen_ids:
                raise SystemExit(f"slide {index}: duplicate block id {block['id']!r} - "
                                 f"ids must be unique per slide")
            seen_ids.add(block["id"])

def render_from_json(doc, out=None) -> str:
    """Block document -> HTML. Returns the markup; writes it when `out` is given."""
    if isinstance(doc, Path):
        if not doc.is_file():
            raise SystemExit(f"no such block document: {doc}")
        doc = json.loads(doc.read_text(encoding="utf-8"))
    elif isinstance(doc, str):
        if "\n" not in doc and "<" not in doc:
            path = Path(doc)
            if not path.is_file():
                raise SystemExit(f"no such block document: {path}")
            doc = json.loads(path.read_text(encoding="utf-8"))
        else:
            doc = json.loads(doc)
    _validate(doc)
    shell = doc.get("shell") or {}
    canvas = (float(doc.get("width") or CANVAS[0]), float(doc.get("height") or CANVAS[1]))
    parts = [shell.get("head", "<!doctype html>\n<html>\n<head>\n<meta charset=\"utf-8\">\n"
                                  "<title>Slides</title>\n</head>\n<body>\n<div class=\"deck\">\n")]
    for index, slide in enumerate(doc["slides"], 1):
        parts.append(slide.get("prefix") or "")
        parts.append(_render_slide(slide, index, canvas))
    parts.append(shell.get("tail", "\n</div>\n</body>\n</html>\n"))
    html = "".join(parts)
    if out is not None:
        path = Path(out)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(html, encoding="utf-8")
        print(f"wrote {path} ({path.stat().st_size} bytes)")
    return html

# ── CLI ───────────────────────────────────────────────────────────────────

def main() -> None:
    try:
        from runner import reconfigure_stdio
        reconfigure_stdio()
    except Exception:  # pragma: no cover - console hygiene only
        pass
    ap = argparse.ArgumentParser(prog="deckjson.py", description="block JSON emit / render (issue #7 R08)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    p_emit = sub.add_parser("emit", help="HTML -> block document")
    p_emit.add_argument("deck", type=Path)
    p_emit.add_argument("--measured", default=None, metavar="render.json",
                        help="review.py render state to take the geometry from")
    p_emit.add_argument("--out", type=Path, default=None)
    p_render = sub.add_parser("render", help="block document -> HTML")
    p_render.add_argument("doc", nargs="?", type=Path, default=None)
    p_render.add_argument("--from-json", dest="from_json", type=Path, default=None)
    p_render.add_argument("--out", type=Path, required=True)
    args = ap.parse_args()
    if args.cmd == "emit":
        doc = emit_json(args.deck, args.measured)
        payload = json.dumps(doc, ensure_ascii=False, indent=2) + "\n"
        if args.out:
            args.out.parent.mkdir(parents=True, exist_ok=True)
            args.out.write_text(payload, encoding="utf-8")
            print(f"wrote {args.out} ({args.out.stat().st_size} bytes, "
                  f"{len(doc['slides'])} slides, {sum(len(s['blocks']) for s in doc['slides'])} blocks)")
        else:
            sys.stdout.buffer.write(payload.encode("utf-8"))
        return
    source = args.from_json or args.doc
    if source is None:
        raise SystemExit("render needs --from-json <deck.json>")
    render_from_json(source, args.out)

if __name__ == "__main__":
    main()
