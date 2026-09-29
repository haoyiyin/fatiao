#!/usr/bin/env python3
"""Lint an html-deck HTML file against ONLY the HARD rules (H1–H8).

Fails closed: exit 0 iff the file passes every check; non-zero otherwise.

What is checked (exactly; nothing else):
  H1  gradient-text / background-clip:text, in SLIDE MARKUP only (inline and via a class)
  H2  box-shadow | backdrop-filter | mix-blend-mode | <canvas> | http(s) img src, in SLIDE MARKUP only
      (the img `src` is read in every quote spelling — double/single quoted or unquoted)
  H3  export-safe type (a) font-size >=48px needs line-height >=1.15,
      (b) letter-spacing no tighter than -0.04em,
      (c) no non-zero min-width inside a slide (a literal zero passes),
      (d) no inline position on <section class="slide"> itself
  H4  raw hex #[0-9a-f]{3,8} literal inside any <section class="slide">…</section>, or declared by a
      single-class CSS rule that a slide element actually wears (a character reference such as
      `&#8212;` is not a hex literal)
  H5  the pages live in a <div class="deck"> canvas
  H6  font-family whitelist: only the families the skill ships/imports (assets/fonts.css) plus
      generic/system fallbacks; scanned in <style> blocks (including `@import`), `style="…"`
      attributes, SVG `font-family="…"` presentation attributes (quoted or unquoted) and
      stylesheet `<link href>` — a violation names the closest metric-compatible shipped family,
      and visible slide text or a stray attribute/URL that merely CONTAINS the text `family=X`
      is never read as a declaration (only an `@import url(…)` / stylesheet link is an import)
  H7  no hand-drawn charts: >=3 ADJACENT sibling <div>/<span> that carry no text and no child
      elements, whose styles differ only in the size axis (height/min-height/width/min-width,
      inline style or the classes/chains they wear) and carry no data-chart marker. Only the
      offset properties (`top`/`left`/`right`/`bottom`, plus the `inset` shorthand expanded into
      them) separate groups — a per-bar padding,
      `order`, `display`, `overflow`, `flex-*`, `aspect-ratio`, colour or border is not a shape
      difference — a caption/axis/legend sibling does not hide the bars, and a slide that ships
      the values in a real, rendered `<table>` (one with cell text, not `hidden`/`display:none`/
      `visibility:hidden` and not an `&nbsp;`-only cell) is exempt — comments,
      `<script>`/`<style>` bodies and inert `<template>` content are stripped before the table is
      even looked for, so a commented-out or embedded table never counts, and a content-free
      single-child wrapper chain is folded whole (no depth cap). Charts are inline SVG
      from references/graphics.md, with real values
  H8  slot-contract capacity: a page that uses a `templates/slots/<family>.json` contract
      (`data-slot` elements, e.g. anything `slotfit.fill()` produced) whose copy breaks the
      contract — missing required slot, `max_chars` / `max_lines` overrun, kind mismatch or the
      family fill band. The rules are `slotfit.validate()`'s; this lint only maps them (blocker /
      major fail, minor advises). It is the same seam `slotfit.deck_problems()` exposes.

H3/H4 also cover the CSS rules a slide element actually matches — element-only (`h1{…}`),
single-class (`.big{…}`), compound (`.a.b{…}`), id (`#big{…}`), attribute (`[data-big]{…}`),
plain-pseudo (`.big:hover{…}`) and functional pseudo-classes with simple arguments (`:is(.big)`,
`:not(.nope).big`, `:nth-child(2)`) selectors — so a violation cannot hide from the inline-only
scan (issue #7 F08, re-audited in R10); every attribute the matcher reads — the class attribute,
the `<section class="slide">` scan itself, `id` and attribute-selector values — is matched
case-insensitively, with either quote style (plus the unquoted `class=slide` spelling) and with
HTML entities decoded (`class="&#115;lide"`, `id="b&#105;g"` and `data-x="&#121;es"` are
`slide`, `big` and `yes` to Chromium), as HTML requires, and the tag scan is quote-aware (a `>` inside a quoted
attribute value does not truncate the tag) with `style=…` read in the unquoted spelling too
(issue #7 R10 verifier); CSS escapes are decoded the way a browser parses them (`font-s\69 ze` is
`font-size`, `.b\69 g` is `.big`, `font-family:\49 nter` is the shipped `Inter`),
`var(--…)` is resolved against the document's own custom properties **and the element's own
`--x` declarations** (element-local: `style="--h:40px;height:var(--h)"` differs per bar, and the
fallback literal counts: `var(--fs, 96px)` is 96px even when `--fs` is never declared), in the
longhands and in the `font:` shorthand (`font:700 var(--fz, 48px)/1.0 …` is a 48px/1.0 shorthand).
Rules inside a `@media` query the fixed 1920x1080 canvas can never satisfy are skipped (only
width/height are modelled; @supports/@container and any query that can hold are evaluated,
fail-closed). Declarations are merged the way CSS resolves them: `!important` first, then specificity
(inline `(1,0,0,0)`; a selector `(ids, classes+attrs+pseudo-classes, tags)`), then source order —
merging by source order alone let `#big{font-size:96px}` lose to a later `.big{font-size:24px}`, and
`.big{font-size:96px!important}` lose to `.small{font-size:24px}`. `font-size` is converted from
px/pt/rem, so `4rem` / `48pt` cannot hide a 64px violation. The listed ceilings are descendant/child
chains (`.hero h1`; not attributed for H3/H4 because the shipped single-page templates deliberately
style covers/captions/steps through them — H7 answers the different question "which declarations
land on this bar?" and does resolve chains, including the document ancestors outside the section:
`.deck .bar{…}` / `body .chart > .bar{…}`), `:has()` and functional pseudo-classes whose arguments
carry combinators, and `em`/`%`/`vw` font sizes. The deck shell is not checked: fonts.css/base.css are the design system's
own rules, and flagging them made every template-generated deck fail. The inlined design system that
assemble_deck.py writes carries the `html-ppt ::` banner and is skipped wholesale.
See references/constraints.md for the WHY behind each rule.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from html import unescape
from pathlib import Path

try:  # same directory; direct invocation also puts it on sys.path[0]
    from runner import reconfigure_stdio

    import slotfit

except ImportError:  # pragma: no cover - defensive only
    def reconfigure_stdio() -> None:  # type: ignore[misc]
        pass

    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import slotfit  # noqa: E402

# Reusable regexes
# One element's attribute text, quote-aware: a quoted value may legally contain `>`
# (`<section data-note="a>b" class="slide">`), and a `[^>]*` scan truncated the tag there — the
# section matcher then found no slide at all and every slide-scoped rule (H3a–H3d, H4, H5, H7)
# skipped silently (issue #7 R10 verifier). Shared by the tag scans so no spelling truncates one.
ATTRS_SPAN = r'''(?:[^>"']|"[^"]*"|'[^']*')'''
# The section matcher is spelling-agnostic: HTML allows `class="slide"`, `class='slide'`,
# `class = "slide"` and `class=slide`, and the old single-spelling SLIDE_RE made every slide-scoped
# rule skip silently when the author wrote any other spelling (issue #7 R10 second re-audit).
# The close tag is found from the open tag's end.
SECTION_OPEN_RE = re.compile(r"<section\b(" + ATTRS_SPAN + r"*?)>", re.S | re.I)
SECTION_CLOSE_RE = re.compile(r"</section\s*>", re.I)
# `style=…` in every HTML spelling: double/single quoted and the unquoted form
# (`<h1 style=font-size:96px>` is valid HTML and Chromium applies it) (issue #7 R10 verifier).
# An unquoted value may contain `=` (HTML keeps it), so URLs and declarations survive whole.
# The lookbehind keeps `data-style=…` from being read as a `style` attribute.
STYLE_ATTR_RE = re.compile(
    r'''(?<![\w-])style\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+))''', re.I)
# `class=…` with either quote style AND the unquoted HTML spelling; the section matcher and every
# class reader share this, so no spelling hides an element's classes.
CLASS_ATTR_RE = re.compile(
    r'''class\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+))''', re.I)
ANY_TAG_RE = re.compile(r"<[a-zA-Z]" + ATTRS_SPAN + r"*>", re.S)
# `<img>` start tag (quote-aware) for the H2 remote-src check.
IMG_TAG_RE = re.compile(r"<img\b(" + ATTRS_SPAN + r"*?)>", re.I)

def _attr_value(m: re.Match[str]) -> str:
    """First non-None group of a quote-style-agnostic attribute match (double quote first)."""
    for group in m.groups():
        if group is not None:
            return group
    return ""

def _first_group(m: re.Match[str]) -> tuple[int, str]:
    """(group index, value) of the first group that participated in the match."""
    for i in range(1, m.re.groups + 1):
        if m.group(i) is not None:
            return i, m.group(i)
    return 0, ""

def _class_names(value: str) -> list[str]:
    """Class tokens of a class attribute value, HTML entities decoded first.

    `class="&#115;lide"` IS `class="slide"` to the HTML parser (Chromium's `className` returns
    `slide`), so a spelling-agnostic reader has to decode entities too: the encoded spelling used to
    skip every slide-scoped rule, and a valid `class="dec&#107;"` canvas raised a false H5 (issue #7
    R10 third re-audit). `_attribute_regions`/`document_font_issues` already unescape their values
    for the same reason.
    """
    return unescape(value).split()

def _has_class(markup: str, name: str) -> bool:
    """True when any element's class attribute lists `name` (any quote style, unquoted included)."""
    for m in ANY_TAG_RE.finditer(markup):
        cm = CLASS_ATTR_RE.search(m.group(0))
        if cm and name in _class_names(_attr_value(cm)):
            return True
    return False

def _class_attr(attrs: str) -> list[str]:
    """Class names of an element start tag; HTML attribute names are case-insensitive."""
    m = CLASS_ATTR_RE.search(attrs)
    return _class_names(_attr_value(m)) if m else []
# A hex colour literal, but not the tail of a character reference: `&#8212;` (em dash) and
# `&#10003;` are valid slide text and their `#8212` / `#10003` used to be reported as raw hex
# (issue #7 R10 third re-audit: the entity-decoded class reader made that false positive visible).
HEX_RE = re.compile(r'(?<!&)#[0-9a-fA-F]{3,8}\b')
# For H3 letter-spacing interpretation
EM_RE = re.compile(r'^\s*(-?[0-9.]+)em\s*$', re.I)
PX_RE = re.compile(r'^\s*(-?[0-9.]+)px\s*$', re.I)

GRADIENT_TEXT_RE = re.compile(r'\bgradient-text\b', re.I)
BG_CLIP_TEXT_RE = re.compile(r'background-clip\s*:\s*text', re.I)


def parse_html(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def extract_slides(html: str) -> list[tuple[str, int]]:
    """Return list of (slide_outer_html, start_index) for every `<section class="slide">`.

    The class attribute is read by `CLASS_ATTR_RE`: double/single quoted, spaced `=` and unquoted
    spellings all count, so a slide written as `<section class='slide'>` cannot escape every
    slide-scoped rule (issue #7 R10 second re-audit).
    """
    out: list[tuple[str, int]] = []
    for m in SECTION_OPEN_RE.finditer(html):
        cm = CLASS_ATTR_RE.search(m.group(1))
        if not cm or "slide" not in _class_names(_attr_value(cm)):
            continue
        close = SECTION_CLOSE_RE.search(html, m.end())
        if close is None:
            continue
        out.append((html[m.start():close.end()], m.start()))
    return out


def clip_text_classes(html: str) -> set[str]:
    """Class names whose rule declares background-clip:text, read from the document's own CSS.

    H1 only matched the literal declaration inside slide markup, so a title wearing a class from the
    inlined animations.css (anim-gradient-flow) passed the lint - while Chromium's print pipeline
    still painted the stray gradient strip above it. Deriving the names from the CSS keeps this
    honest when the stylesheet changes.
    """
    names: set[str] = set()
    for block in re.findall(r"<style[^>]*>([\s\S]*?)</style>", html, re.I):
        block = CSS_COMMENT_RE.sub(" ", block)
        dead = _dead_media_spans(block)
        for rule in re.finditer(r"([^{}]+)\{([^}]*)\}", block):
            if _in_dead_span(rule.start(), dead):
                continue
            if not re.search(r"(?:-webkit-)?background-clip\s*:\s*text",
                             _css_unescape(rule.group(2)), re.I):
                continue
            for cls in re.findall(r"\.([A-Za-z][\w-]*)", _css_unescape(rule.group(1))):
                names.add(cls)
    return names

# ---------------------------------------------------------------------------
# R10: CSS-class-aware H3/H4, the H6 font whitelist and the H7 chart-data rule.
# ---------------------------------------------------------------------------

STYLE_BLOCK_RE = re.compile(r"<style[^>]*>([\s\S]*?)</style>", re.I)
CSS_COMMENT_RE = re.compile(r"/\*[\s\S]*?\*/")
CSS_RULE_RE = re.compile(r"([^{}]+)\{([^{}]*)\}")
CSS_DECL_RE = re.compile(r"([A-Za-z-]+)\s*:\s*([^;{}]+)")
# assemble_deck._style_block() inlines fonts.css/base.css/theme with this banner; that block is the
# shipped design system, and the design system is deliberately exempt (see the module docstring).
DESIGN_SYSTEM_BANNER = "html-ppt ::"
HTML_TAG_RE = re.compile(r"<(/?)([a-zA-Z][\w:-]*)\b(" + ATTRS_SPAN + r"*?)(/?)>", re.S)
VOID_HTML_TAGS = frozenset({
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link",
    "meta", "param", "source", "track", "wbr",
})


def author_style_blocks(html: str) -> list[str]:
    """<style> blocks a human/agent wrote, i.e. everything that is not the inlined design system."""
    return [b for b in STYLE_BLOCK_RE.findall(html) if DESIGN_SYSTEM_BANNER not in b]


# One CSS escape: a hex escape (`\69`, consuming one terminating whitespace) or `\` + any char.
_CSS_ESCAPE_RE = re.compile(r"\\([0-9a-fA-F]{1,6})[ \t\n\r\f]?|\\(.)", re.S)

def _css_unescape(text: str) -> str:
    """Decode CSS escapes the way a browser parses them (`font-s\\69 ze` IS `font-size`).

    Chrome resolves identifier/string escapes before matching, so the raw reader skipped whole
    rules: `font-s\\69 ze:96px`, `\\66 ont-family:Lobster`, `.b\\69 g{…}` and `.br\\61 nd{…}` all
    passed the lint while applying in the browser (issue #7 R10 fourth re-audit). A hex escape
    consumes one terminating whitespace; `\\` + any other char is that char; `\\0` and
    out-of-range codepoints become U+FFFD, as CSS specifies.
    """
    def replace(m: re.Match[str]) -> str:
        if m.group(1) is not None:
            code = int(m.group(1), 16)
            if code == 0 or code > 0x10FFFF:
                return "\ufffd"
            return chr(code)
        return m.group(2)
    return _CSS_ESCAPE_RE.sub(replace, text)

def _unescape_padded(text: str) -> str:
    """HTML-entity decode keeping the length (space padding; offsets stay valid)."""
    if "&" not in text:
        return text
    decoded = unescape(text)
    return decoded + " " * max(0, len(text) - len(decoded))

def _css_unescape_padded(text: str) -> str:
    """CSS-escape decode keeping the length (space padding; offsets stay valid)."""
    if "\\" not in text:
        return text
    decoded = _css_unescape(text)
    return decoded + " " * max(0, len(text) - len(decoded))

def css_declarations(body: str) -> dict[str, str]:
    """property -> value for one declaration block (later declarations win, as in CSS).

    Escapes are decoded first, because the declaration body is CSS: `font-s\\69 ze:96px` is a
    96px `font-size` and `font-family:\\49 nter` is `Inter` to Chromium (issue #7 R10 fourth
    re-audit). Callers reading an HTML attribute decode entities before calling in.
    """
    body = _css_unescape(body)
    return {m.group(1).strip().lower(): m.group(2).strip() for m in CSS_DECL_RE.finditer(body)}



def _author_custom_properties(html: str) -> dict[str, str]:
    """Custom properties (`--fs:96px`) the author declares, for `var(--…)` resolution.

    A declaration hidden behind a variable is still the declaration the element resolves to:
    `.big{font-size:var(--fs);line-height:var(--lh)}` rendered at 96px/1.0 used to pass H3a.
    """
    custom: dict[str, str] = {}
    masked = re.sub(r"<script[\s\S]*?</script>|<!--[\s\S]*?-->",
                    lambda m: " " * len(m.group(0)), html, flags=re.I)
    bodies = list(author_style_blocks(masked))
    bodies += [unescape(_attr_value(m)) for m in STYLE_ATTR_RE.finditer(masked)]
    for body in bodies:
        for name, value in css_declarations(CSS_COMMENT_RE.sub(" ", body)).items():
            if name.startswith("--"):
                custom[name] = value
    return custom

# One compound selector is a run of tag/#id/.class/[attr]/:pseudo tokens. The attribute part
# accepts `[attr]`, `[attr=value]` and the CSS word/list/substring operators; the pseudo part
# reads plain pseudo-classes and the functional ones (`:is(.a)` / `:nth-child(2)`).
COMPOUND_ITEM_RE = re.compile(
    r"(?P<tag>[A-Za-z][\w-]*)"
    r"|(?P<star>\*)"
    r"|#(?P<id>[A-Za-z_][\w-]*)"
    r"|\.(?P<cls>[A-Za-z_][\w-]*)"
    r"|\[(?P<attr>[A-Za-z][\w:-]*)(?:\s*(?P<op>[~|^$*]?=)\s*(?P<val>\"[^\"]*\"|'[^']*'|[^\]\s]+))?\]"
    r"|(?P<pseudo>::?[A-Za-z-][\w-]*(?:\([^()]*(?:\([^()]*\)[^()]*)*\))?)"
)
PSEUDO_RE = re.compile(r"^(::?)([A-Za-z-][\w-]*)(?:\((.*)\))?$", re.S)
# Attribute name/value pairs of one start tag (`disabled`, `class="a b"`, `data-x='y'`).
ELEMENT_ATTR_RE = re.compile(
    r'''([A-Za-z][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+)))?'''
)
# Pseudo-classes that describe a live state (`:hover` matches "while the state holds") — the element
# still carries the declarations, so a rule rewritten as `.big:hover{…}` is not a hiding place.
STATE_PSEUDOS = frozenset({
    "hover", "focus", "focus-within", "focus-visible", "active", "visited", "link", "target",
    "target-within", "checked", "disabled", "enabled", "required", "optional", "read-only",
    "read-write", "placeholder-shown", "autofill", "default", "indeterminate", "valid", "invalid",
    "in-range", "out-of-range", "user-valid", "user-invalid", "defined", "scope", "fullscreen",
    "modal", "picture-in-picture", "playing", "paused", "muted", "volume-locked", "open", "closed",
    "popover-open", "user-error", "blank", "current", "past", "future", "local-link", "any-link",
})
# Pseudo-elements the element still owns the declarations for (`.big::before{…}` was a working
# evasion before R10 inferred selectors; the docs promise this shape is read).
PSEUDO_ELEMENTS = frozenset({
    "before", "after", "first-line", "first-letter", "marker", "selection", "placeholder",
    "backdrop", "file-selector-button", "cue",
})

def _split_top_level_commas(text: str) -> list[str]:
    """Split on commas that are not inside quotes or parentheses (`:is(.a,.b)`, `rgb(…, …)`)."""
    out: list[str] = []
    current = ""
    depth = 0
    quote: str | None = None
    for ch in text:
        if quote:
            current += ch
            if ch == quote:
                quote = None
            continue
        if ch in "\"'":
            quote = ch
            current += ch
        elif ch == "(":
            depth += 1
            current += ch
        elif ch == ")":
            depth = max(0, depth - 1)
            current += ch
        elif ch == "," and depth == 0:
            out.append(current)
            current = ""
        else:
            current += ch
    out.append(current)
    return out

# The deck canvas is fixed 1920x1080, so a `@media` width/height condition the canvas cannot
# satisfy never applies and its rules must not be attributed to an element (a `.big{font-size:96px}`
# inside `@media (max-width:100px)` used to fail H3a although Chromium computes 32px; issue #7 R10
# fourth re-audit). Only width/height are modelled; @supports/@container and any query we cannot
# prove false are evaluated (fail-closed). `em`/`rem` in a media query use the initial font size
# (16px), not the document root.
CANVAS_WIDTH_PX = 1920.0
CANVAS_HEIGHT_PX = 1080.0
MEDIA_SIZE_RE = re.compile(
    r"\(\s*(min|max)-(width|height)\s*:\s*([0-9.]+)\s*(px|pt|em|rem)?\s*\)", re.I)

def _media_query_may_apply(query: str) -> bool:
    """False only when the query is provably false on the fixed 1920x1080 canvas."""
    if re.search(r"\bor\b|\bnot\b", query, re.I):
        return True  # a composed condition we cannot evaluate: fail closed
    sizes = list(MEDIA_SIZE_RE.finditer(query))
    if not sizes:
        return True  # `print`, `(prefers-color-scheme: dark)` … may hold: evaluate the rules
    for m in sizes:
        kind, axis = m.group(1).lower(), m.group(2).lower()
        number, unit = float(m.group(3)), (m.group(4) or "px").lower()
        limit = {"px": number, "pt": number * 96.0 / 72.0,
                 "em": number * 16.0, "rem": number * 16.0}[unit]
        canvas = CANVAS_WIDTH_PX if axis == "width" else CANVAS_HEIGHT_PX
        if kind == "max" and limit < canvas:
            return False
        if kind == "min" and limit > canvas:
            return False
    return True

def _media_may_apply(prelude: str) -> bool:
    """Can any comma-separated (OR-ed) media query hold on the fixed canvas?"""
    return any(_media_query_may_apply(query) for query in _split_top_level_commas(prelude))

def _matching_brace(text: str, open_index: int) -> int:
    """End index (exclusive) of the block that starts at `open_index` (a `{`)."""
    depth = 0
    for i in range(open_index, len(text)):
        if text[i] == "{":
            depth += 1
        elif text[i] == "}":
            depth -= 1
            if depth == 0:
                return i + 1
    return len(text)

def _dead_media_spans(body: str) -> list[tuple[int, int]]:
    """Spans of `@media` bodies that can never apply on the fixed 1920x1080 canvas."""
    spans: list[tuple[int, int]] = []
    for m in re.finditer(r"@media\b([^{};]*)\{", body, re.I):
        if _media_may_apply(m.group(1)):
            continue
        spans.append((m.start(), _matching_brace(body, m.end() - 1)))
    return spans

def _in_dead_span(pos: int, spans: list[tuple[int, int]]) -> bool:
    return any(start <= pos < end for start, end in spans)

def _mask_dead_media(html: str) -> str:
    """Same-length copy with every never-applying `@media` body blanked (H6 sees no declaration)."""
    out = list(html)
    for block in STYLE_BLOCK_RE.finditer(html):
        base = block.start(1)
        for start, end in _dead_media_spans(block.group(1)):
            for j in range(base + start, base + end):
                if out[j] not in "\n":
                    out[j] = " "
    return "".join(out)

def _parse_pseudo(text: str) -> tuple[str, str | None, list[object] | None] | None:
    """(`name`, raw arg, parsed comma-separated args) for one `:pseudo`/`::pseudo` token."""
    m = PSEUDO_RE.match(text)
    if not m:
        return None
    name = m.group(2).lower()
    arg = m.group(3)
    args: list[object] | None = None
    if arg is not None:
        args = []
        for piece in _split_top_level_commas(arg):
            parsed = _parse_selector(piece)
            args.append(parsed[0][1] if parsed is not None and len(parsed) == 1 else None)
    return (name, arg, args)

def _parse_compound(text: str) -> dict[str, object] | None:
    """One compound selector as {tag, classes, ids, attrs, pseudos}; None when unparseable."""
    tag: str | None = None
    ids: list[str] = []
    classes: list[str] = []
    attrs: list[tuple[str, str | None, str | None]] = []
    pseudos: list[tuple[str, str | None, list[object] | None]] = []
    pos = 0
    while pos < len(text):
        m = COMPOUND_ITEM_RE.match(text, pos)
        if not m or m.end() == pos:
            return None
        if m.group("tag"):
            if tag is not None:  # two tag names in one compound (`h1 p`) is not a compound
                return None
            tag = m.group("tag").lower()
        elif m.group("star"):
            pass  # the universal selector matches every element and adds no specificity
        elif m.group("id"):
            ids.append(m.group("id"))
        elif m.group("cls"):
            classes.append(m.group("cls"))
        elif m.group("attr") is not None:
            value = m.group("val")
            if value and len(value) >= 2 and value[0] in "\"'" and value[-1] == value[0]:
                value = value[1:-1]
            attrs.append(((m.group("attr") or "").lower(), m.group("op"), value))
        else:
            pseudo = _parse_pseudo(m.group("pseudo") or "")
            if pseudo is None:
                return None
            pseudos.append(pseudo)
        pos = m.end()
    return {"tag": tag, "classes": frozenset(classes), "ids": frozenset(ids),
            "attrs": tuple(attrs), "pseudos": tuple(pseudos)}

def _parse_selector(sel: str) -> list[tuple[str | None, dict[str, object]]] | None:
    """A selector as [(combinator, compound), …] (rightmost last); None when unparseable.

    Combinators (descendant, `>`, `+`, `~`) are kept: the element tree is known when rules are
    matched, so `.bars > .bar` and `.hero .caption` resolve against the real ancestry instead of
    being attributed to the first class (issue #7 R10 verifier: element-only and child rules were a
    working evasion), and functional pseudo-classes are evaluated per element (`:is()`/`:where()`/
    `:not()` with simple arguments, the structural `:nth-child()` family). Ceilings that remain:
    `:has()`, functional pseudo-classes whose arguments carry combinators, and em/%/vw font sizes.
    """
    sel = sel.strip()
    if not sel:
        return None
    parts: list[tuple[str | None, str]] = []
    buf = ""
    combinator: str | None = None
    depth = 0
    quote: str | None = None
    for ch in sel:
        if quote:
            buf += ch
            if ch == quote:
                quote = None
            continue
        if ch in "\"'":
            quote = ch
            buf += ch
        elif ch == "(":
            depth += 1
            buf += ch
        elif ch == ")":
            depth = max(0, depth - 1)
            buf += ch
        elif depth == 0 and ch in ">+~":
            if buf.strip():
                parts.append((combinator, buf.strip()))
                buf = ""
            combinator = ch
        elif depth == 0 and ch.isspace():
            if buf.strip():
                parts.append((combinator, buf.strip()))
                buf = ""
                combinator = " "
        else:
            buf += ch
    if quote or depth or (combinator in (">", "+", "~") and not buf.strip()):
        return None
    if buf.strip():
        parts.append((combinator, buf.strip()))
    if not parts:
        return None
    parsed: list[tuple[str | None, dict[str, object]]] = []
    for index, (comb, text) in enumerate(parts):
        compound = _parse_compound(text)
        if compound is None:
            return None
        parsed.append((None if index == 0 else comb, compound))
    return parsed

def _nth_matches(expr: str, index: int | None) -> bool | None:
    """Evaluate an `An+B` expression (`2n+1`, `odd`, `-n+3`) against a 1-based position."""
    if index is None or not expr:
        return None
    e = expr.strip().lower().replace(" ", "")
    if e == "odd":
        return index % 2 == 1
    if e == "even":
        return index % 2 == 0
    if re.fullmatch(r"[+-]?\d+", e):
        return index == int(e)
    m = re.fullmatch(r"([+-]?)(\d*)n([+-]\d+)?", e)
    if not m:
        return None
    a = (-1 if m.group(1) == "-" else 1) * (int(m.group(2)) if m.group(2) else 1)
    b = int(m.group(3)) if m.group(3) else 0
    diff = index - b
    if a == 0:
        return diff == 0
    if a > 0:
        return diff >= 0 and diff % a == 0
    return diff <= 0 and (-diff) % (-a) == 0

def _pseudo_matches(name: str, arg: str | None, args: list[object] | None,
                    node: dict[str, object]) -> bool:
    """One pseudo-class against the real element (`:nth-child` family, `:is()`, `:not()`)."""
    if name in STATE_PSEUDOS:
        return True
    if name in PSEUDO_ELEMENTS:
        return True
    if name == "root":
        return False
    if name == "first-child":
        return int(node["index"]) == 1  # type: ignore[arg-type]
    if name == "last-child":
        return int(node["index"]) == int(node["sibling_count"])  # type: ignore[arg-type]
    if name == "only-child":
        return int(node["sibling_count"]) == 1  # type: ignore[arg-type]
    if name == "first-of-type":
        return int(node["type_index"]) == 1  # type: ignore[arg-type]
    if name == "last-of-type":
        return int(node["type_index"]) == int(node["type_count"])  # type: ignore[arg-type]
    if name == "only-of-type":
        return int(node["type_count"]) == 1  # type: ignore[arg-type]
    if name in ("nth-child", "nth-of-type", "nth-last-child", "nth-last-of-type"):
        if name in ("nth-child", "nth-last-child"):
            index = int(node["index"]) if name == "nth-child" else (  # type: ignore[arg-type]
                int(node["sibling_count"]) - int(node["index"]) + 1)  # type: ignore[arg-type]
        else:
            index = int(node["type_index"]) if name == "nth-of-type" else (  # type: ignore[arg-type]
                int(node["type_count"]) - int(node["type_index"]) + 1)  # type: ignore[arg-type]
        return _nth_matches(arg or "", index) is True
    if name in ("is", "where", "matches", "any"):
        if not args:
            return False
        return any(compound is not None and _compound_matches(compound, node)  # type: ignore[arg-type]
                   for compound in args)
    if name == "not":
        if not args or any(compound is None for compound in args):
            return False  # an argument we cannot parse: the negative cannot be proven
        return not any(_compound_matches(compound, node) for compound in args)  # type: ignore[arg-type]
    return False  # :has(), :lang(), unknown functional pseudo-classes: declared ceiling

def _compound_matches(compound: dict[str, object], node: dict[str, object]) -> bool:
    tag = compound["tag"]
    if tag is not None and tag != node["tag"]:
        return False
    if not compound["classes"].issubset(node["classes"]):  # type: ignore[arg-type]
        return False
    ids = compound["ids"]
    if ids and not ids.issubset({node["attrs_map"].get("id", "")}):  # type: ignore[union-attr]
        return False
    if not _attrs_match(compound["attrs"], node["attrs_map"]):  # type: ignore[arg-type]
        return False
    for name, arg, args in compound["pseudos"]:  # type: ignore[misc]
        if not _pseudo_matches(name, arg, args, node):
            return False
    return True

def _specificity(compound: dict[str, object]) -> tuple[int, int, int]:
    """CSS specificity (ids, classes+attrs+pseudo-classes, tags) of one compound selector."""
    a = len(compound["ids"])  # type: ignore[arg-type]
    b = len(compound["classes"]) + len(compound["attrs"])  # type: ignore[arg-type]
    c = 1 if compound["tag"] else 0
    for name, _arg, args in compound["pseudos"]:  # type: ignore[misc]
        if name == "where":
            continue
        if name in ("is", "not", "matches", "any", "has") and args:
            inner = [_specificity(p) for p in args if p is not None]
            if inner:
                best = max(inner)
                a += best[0]
                b += best[1]
                c += best[2]
            continue
        b += 1
    return (a, b, c)

def _parse_element_attrs(raw: str) -> dict[str, str]:
    """Attribute name (lower) -> value (`""` for a bare attribute) from a start tag's attribute text.

    Values are HTML-entity decoded, like the class reader and Chromium itself: `id="b&#105;g"` IS
    `id="big"`, so an `#big{…}`/`[data-x="yes"]{…}` rule still matches the element (a raw value
    let an encoded `id`/attribute value skip every selector-driven H3/H4 rule; issue #7 R10 third
    re-audit).
    """
    out: dict[str, str] = {}
    for m in ELEMENT_ATTR_RE.finditer(raw):
        value = m.group(2) if m.group(2) is not None else (
            m.group(3) if m.group(3) is not None else (m.group(4) or ""))
        out[m.group(1).lower()] = unescape(value)
    return out

def _remote_image_tags(html: str) -> list[tuple[int, int]]:
    """(start, end) of every `<img>` start tag whose real `src` is an http(s) URL.

    H2 is a blocker, so the spelling must not matter: `src='…'` and `src=…` are valid HTML and
    Chromium loads them (issue #7 R10 verifier). The `src` is read from the parsed attribute map
    of a quote-aware tag scan, so `data-src=`, `srcset=` and an `src=` spelled inside another
    attribute value are not the image source.
    """
    out: list[tuple[int, int]] = []
    for tag in IMG_TAG_RE.finditer(html):
        if re.match(r"https?://", _parse_element_attrs(tag.group(0)).get("src", ""), re.I):
            out.append((tag.start(), tag.end()))
    return out

def _attr_value_matches(op: str, expected: str, actual: str) -> bool:
    if op == "=":
        return actual == expected
    if op == "~=":
        return expected in actual.split()
    if op == "|=":
        return actual == expected or actual.startswith(expected + "-")
    if op == "^=":
        return actual.startswith(expected)
    if op == "$=":
        return actual.endswith(expected)
    if op == "*=":
        return expected in actual
    return False

def _attrs_match(requirements: tuple[tuple[str, str | None, str | None], ...],
                 attrs: dict[str, str]) -> bool:
    for name, op, value in requirements:
        if name not in attrs:
            return False
        if op and value is not None and not _attr_value_matches(op, value, attrs[name]):
            return False
    return True

def css_class_rules(html: str) -> list[dict[str, object]]:
    """Author-CSS rules as {parsed, spec, decls, order, selector}, in source order.

    `clip_text_classes()` already proved that reading class names out of the document's own CSS is
the only honest way to catch the class route for H1; the same trick generalises here. Every
selector is parsed into compound parts and **every** rule is kept — including element-only rules
(`h1{…}`): a plain `h1{}` matches every `<h1>` element unambiguously, so treating it as "a static
pass cannot know which element wins" was wrong (issue #7 R10 verifier). Matching happens later
against the real element tree, so descendant/child chains and structural pseudo-classes resolve to
the element that actually wins instead of the first class in the selector.
    """
    rules: list[dict[str, object]] = []
    order = 0
    for block in author_style_blocks(html):
        stripped = CSS_COMMENT_RE.sub(" ", block)
        dead = _dead_media_spans(stripped)
        for rule in CSS_RULE_RE.finditer(stripped):
            if _in_dead_span(rule.start(), dead):
                continue  # a query the fixed 1920x1080 canvas never satisfies (issue #7 R10 4th)
            order += 1
            decls = css_declarations(rule.group(2))
            if not decls:
                continue
            for sel in _split_top_level_commas(rule.group(1)):
                parsed = _parse_selector(_css_unescape(sel))
                if parsed is None:
                    continue
                rules.append({"parsed": parsed, "spec": _specificity(parsed[-1][1]),
                              "decls": decls, "order": order, "selector": sel.strip()})
    return rules

def _element_matches(parsed: list[tuple[str | None, dict[str, object]]],
                     node: dict[str, object]) -> bool:
    """Right-to-left selector match against the element's real tree position."""
    if not _compound_matches(parsed[-1][1], node):
        return False
    current = node
    for i in range(len(parsed) - 1, 0, -1):
        combinator = parsed[i][0]
        target = parsed[i - 1][1]
        if combinator == ">":
            parent = current["parent"]
            if parent is None or not _compound_matches(target, parent):  # type: ignore[arg-type]
                return False
            current = parent  # type: ignore[assignment]
        elif combinator == "+":
            sibling = _previous_sibling(current)
            if sibling is None or not _compound_matches(target, sibling):
                return False
            current = sibling
        elif combinator == "~":
            sibling = _previous_sibling(current)
            while sibling is not None and not _compound_matches(target, sibling):
                sibling = _previous_sibling(sibling)
            if sibling is None:
                return False
            current = sibling
        else:  # descendant
            ancestor = current["parent"]
            while ancestor is not None and not _compound_matches(target, ancestor):  # type: ignore[arg-type]
                ancestor = ancestor["parent"]  # type: ignore[union-attr]
            if ancestor is None:
                return False
            current = ancestor  # type: ignore[assignment]
    return True

def _previous_sibling(node: dict[str, object]) -> dict[str, object] | None:
    parent = node["parent"]
    if parent is None:
        return None
    children = parent["children"]  # type: ignore[index]
    for i, child in enumerate(children):  # type: ignore[arg-type]
        if child is node:
            return children[i - 1] if i else None  # type: ignore[index]
    return None

def _matching_rules(rules: list[dict[str, object]], node: dict[str, object],
                    chains: bool = False) -> list[dict[str, object]]:
    """Rules whose selector matches this element (class/id/attr/tag/pseudo/combinator).

    `chains=False` keeps the documented H3/H4 ceiling: rules that combine several compounds
    (`.hero h1`, `.bars > .bar`) are not attributed. The shipped single-page templates style their
    covers/captions/steps through exactly those chains, and the H3/H4 contract has always named
    descendant/child chains as out of scope; H7 asks the opposite question ("which declarations
    land on this bar?") and passes `chains=True`, resolving the selector against the real ancestry
    (issue #7 R10 verifier wanted `.bars > .bar` counted for charts).
    """
    if chains:
        return [rule for rule in rules if _element_matches(rule["parsed"], node)]  # type: ignore[arg-type]
    return [rule for rule in rules
            if len(rule["parsed"]) == 1  # type: ignore[arg-type]
            and _compound_matches(rule["parsed"][0][1], node)]  # type: ignore[index,arg-type]

def _split_important(value: str) -> tuple[str, bool]:
    """`96px !important` -> (`96px`, True); CSS importance, stripped for value comparisons."""
    m = re.search(r"!\s*important\s*$", value, re.I)
    if not m:
        return value.strip(), False
    return value[: m.start()].strip(), True

def _merged_declarations(node: dict[str, object], rules: list[dict[str, object]],
                         inline: dict[str, str], custom: dict[str, str] | None = None,
                         chains: bool = False) -> dict[str, tuple[str, str]]:
    """property -> (value, "class"|"inline") after merging every rule the element matches.

    CSS precedence, not source order alone: `!important` first, then specificity (an inline style
    scores (1,0,0,0); a selector scores (ids, classes+attrs+pseudo-classes, tags)), then source
    order. Ordering by source order alone let `#big{font-size:96px}` lose to a later
    `.big{font-size:24px}` although the id selector wins in CSS, and `.a.b` lose to a later `.c`
    (issue #7 R10 verifier). Resolvable `var(--…)` values are substituted from the document's own
    custom properties.
    """
    best: dict[str, tuple[str, str, tuple]] = {}
    custom = custom or {}
    for rule in _matching_rules(rules, node, chains):
        for prop, value in dict(rule["decls"]).items():  # type: ignore[arg-type]
            clean, important = _split_important(str(value))
            key = (1 if important else 0, (0, *rule["spec"]), int(rule["order"]))  # type: ignore[arg-type]
            current = best.get(prop)
            if current is None or key >= current[2]:
                best[prop] = (clean, "class", key)
    for prop, value in inline.items():
        clean, important = _split_important(value)
        key = (1 if important else 0, (1, 0, 0, 0), 1 << 30)  # inline style: any selector loses
        current = best.get(prop)
        if current is None or key >= current[2]:
            best[prop] = (clean, "inline", key)
    merged = {prop: (value, src) for prop, (value, src, _key) in best.items()}
    # A custom property declared on the element itself is the one `var()` resolves to: Chromium
    # computes `style="--h:40px;height:var(--h)"` per element, so bars sized through an element-local
    # variable used to read as one size (issue #7 R10 fourth re-audit). The element's own `--x`
    # declarations are layered over the document-level map before resolution.
    local = dict(custom)
    for prop, (value, _src) in merged.items():
        if prop.startswith("--"):
            local[prop] = _strip_important(value)
    for prop, (value, src) in list(merged.items()):
        if "var(" in value:
            # The fallback literal counts: `var(--x, 96px)` is 96px even when the document never
            # declares `--x`. Gating resolution on a non-empty custom map let that hide a 96px
            # font-size (issue #7 R10 second re-audit).
            resolved = _resolve_custom_prop(value, local)
            if resolved is not None:
                merged[prop] = (resolved, src)
    return merged

def _rule_label(rule: dict[str, object]) -> str:
    """`.big` prints as `big` (the pre-R10 message); a compound prints as written (`.big.a`)."""
    selector = str(rule["selector"])
    m = re.fullmatch(r"\.([A-Za-z][\w-]*)", selector)
    return m.group(1) if m else selector


def _owning_label(node: dict[str, object], rules: list[dict[str, object]], prop: str) -> str | None:
    """Honest name of the winning rule for `prop` (same precedence as the merge)."""
    best_rule: dict[str, object] | None = None
    best_key: tuple | None = None
    for rule in _matching_rules(rules, node):
        decls = dict(rule["decls"])  # type: ignore[arg-type]
        if prop not in decls:
            continue
        _clean, important = _split_important(str(decls[prop]))
        key = (1 if important else 0, (0, *rule["spec"]), int(rule["order"]))  # type: ignore[arg-type]
        if best_key is None or key >= best_key:
            best_key = key
            best_rule = rule
    return _rule_label(best_rule) if best_rule is not None else None

def _class_rule_hexes(rules: list[dict[str, object]],
                      node: dict[str, object]) -> list[tuple[str, str]]:
    """(label, hex) for every matching rule's declarations, in rule order, deduped."""
    out: list[tuple[str, str]] = []
    for rule in _matching_rules(rules, node):
        label = _rule_label(rule)
        for value in dict(rule["decls"]).values():  # type: ignore[arg-type]
            for m in HEX_RE.finditer(str(value)):
                pair = (label, m.group(0))
                if pair not in out:
                    out.append(pair)
    return out

def _element_declarations(node: dict[str, object], rules: list[dict[str, object]],
                          custom: dict[str, str] | None = None, chains: bool = False
                          ) -> tuple[dict[str, tuple[str, str]], str]:
    """Effective declarations of one element (inline + every matching rule) plus the raw style attr."""
    raw = _style_attr(str(node["attrs"]))
    inline = css_declarations(raw) if raw else {}
    return _merged_declarations(node, rules, inline, custom, chains), raw

# H7 group key: ONLY the offset properties separate groups. Every other declaration — padding,
# `order`, `display`, `overflow`, `flex-*`, `align-self`, `aspect-ratio`, colours, borders,
# transforms, transitions, custom properties — is ignored. The previous key was an enumerated
# denylist, so it was always one property behind: per-bar `padding-top:1/2/3px`, `order:1/2/3`,
# `display:block|inline-block|flex`, `overflow:hidden|visible|auto`, `flex-grow:0/1/2`,
# `align-self:flex-start|center|flex-end` and `aspect-ratio:1/2/3` each split the bars into
# singletons and the figure walked through H7 (issue #7 R10 third re-audit). `top`/`left`/`right`/
# `bottom` stay in the key: a composition of differently-placed decoration blocks (the shipped
# `bleed-image.html`) is not a bar chart, and merging it in produced a false H7. The `inset`
# shorthand expands to the same four longhands, so `inset:10% 0 auto 5%` separates groups exactly
# like `top:10%;right:0;bottom:auto;left:5%` (issue #7 R10 fourth re-audit: the shorthand spelling
# used to merge the composition into one group and fire H7).
_GROUP_PROPS = ("top", "left", "right", "bottom")

def _inset_longhands(value: str) -> dict[str, str]:
    """`inset: a b c d` -> top/right/bottom/left, as CSS expands the shorthand (1-4 values)."""
    parts = _strip_important(value).split()
    if not 1 <= len(parts) <= 4:
        return {}
    if len(parts) == 1:
        top = right = bottom = left = parts[0]
    elif len(parts) == 2:
        top = bottom = parts[0]
        right = left = parts[1]
    elif len(parts) == 3:
        top, right, bottom = parts
        left = parts[1]
    else:
        top, right, bottom, left = parts
    return {"top": top, "right": right, "bottom": bottom, "left": left}

def _shape_of(decls: dict[str, tuple[str, str]]) -> str:
    """Group key of the offset properties only; a per-bar presentation property never splits one."""
    offsets: dict[str, str] = {}
    if "inset" in decls:
        offsets.update(_inset_longhands(decls["inset"][0]))
    for prop in _GROUP_PROPS:  # an explicit longhand wins over the shorthand it overrides
        if prop in decls:
            offsets[prop] = decls[prop][0]
    return "|".join(f"{prop}:{offsets[prop]}" for prop in _GROUP_PROPS if prop in offsets)

def _declared_sizes(decls: dict[str, tuple[str, str]],
                    props: tuple[str, ...]) -> set[str]:
    """Every non-empty declared value across `props` (`height` and `min-height` are one axis)."""
    return {decls[prop][0] for prop in props if props and decls.get(prop, (None,))[0]}

# A literal zero in any length unit is the one allowed `min-width` value; `0.0px` / `0.00px` are
# zero too (the old regex only accepted bare `0`, `0px`, `0em`, `0rem`, `0%` -> false H3c,
# issue #7 R10 second re-audit).
_MIN_WIDTH_ZERO_RE = re.compile(r"^\s*([+-]?[0-9.]+)\s*(?:px|pt|em|rem|%|vh|vw|vmin|vmax)?\s*$", re.I)

def _min_width_is_bad(raw: str) -> bool:
    """Fail-closed: anything that is not a provable literal zero is bad."""
    m = _MIN_WIDTH_ZERO_RE.match(_strip_important(raw))
    if m is None:
        return True
    try:
        return float(m.group(1)) != 0.0
    except ValueError:  # pragma: no cover - the regex only admits numbers
        return True

def _strip_important(value: str) -> str:
    return re.sub(r"!\s*important\s*$", "", value, flags=re.I).strip()

# 1rem = the CSS default root font-size; a deck that changes html{font-size} is outside the model.
ROOT_FONT_PX = 16.0

def _font_size_px(value: str | None) -> float | None:
    """font-size in px for the units that are well-defined without the cascade (px/pt/rem).

    `4rem` and `48pt` are real 64px H3a violations but only `Npx` used to be converted, so both
    spellings walked through the lint (issue #7 R10 verifier). em/%/vw need the parent font-size or
    the viewport: declared ceiling, documented in references/constraints.md.
    """
    if not value:
        return None
    m = re.match(r"\s*(-?[0-9.]+)\s*(px|pt|rem)\s*$", _strip_important(value), re.I)
    if not m:
        return None
    number, unit = float(m.group(1)), m.group(2).lower()
    if unit == "px":
        return number
    if unit == "pt":
        return number * 96.0 / 72.0
    return number * ROOT_FONT_PX

def _line_height_ratio(value: str | None, font_size_px: float | None) -> float | None:
    """line-height as the unitless ratio the OOXML renderer compares against 1.15.

    Unitless and `em` are ratios; `px`/`pt`/`rem` are lengths divided by the font size; `%` is
    divided by 100. A value that is not one of those (`normal`, `calc(…)`) returns None: the box
    cannot be static-checked.
    """
    if not value:
        return None
    m = re.match(r"\s*(-?[0-9.]+)\s*(px|pt|em|rem|%)?\s*$", _strip_important(value), re.I)
    if not m or not font_size_px:
        return None
    number, unit = float(m.group(1)), (m.group(2) or "").lower()
    if unit in ("", "em"):
        return number
    if unit == "px":
        return number / font_size_px
    if unit == "pt":
        return (number * 96.0 / 72.0) / font_size_px
    if unit == "rem":
        return (number * ROOT_FONT_PX) / font_size_px
    if unit == "%":
        return number / 100.0
    return None


# Report/summary order. H1-H5 always print (the pre-R10 output stays byte-identical on the existing
# corpus); H6/H7/H8 are appended so a run without those hits is unchanged.
RULE_ORDER = ["H1", "H2", "H3a", "H3b", "H3c", "H3d", "H4", "H5", "H6", "H7", "H8"]


# --- H6: font whitelist ------------------------------------------------------
# ONE table, mirrored in references/constraints.md. `shipped` = assets/fonts.css @imports; the
# system/generic entries are the fallbacks the design system itself already names. Anything else is a
# font the export pipeline cannot load, so it is fail-closed and gets a metric-compatible suggestion.
FONT_WHITELIST: dict[str, str] = {
    # shipped by assets/fonts.css
    "inter": "sans",
    "noto sans sc": "CJK sans",
    "noto serif sc": "CJK serif",
    "jetbrains mono": "mono",
    "playfair display": "serif display",
    "space grotesk": "sans display",
    "ibm plex mono": "mono",
    "archivo black": "display",
    # generic CSS keywords
    "serif": "generic", "sans-serif": "generic", "monospace": "generic", "cursive": "generic",
    "fantasy": "generic", "system-ui": "generic", "ui-serif": "generic", "ui-sans-serif": "generic",
    "ui-monospace": "generic", "ui-rounded": "generic", "math": "generic", "emoji": "generic",
    "fangsong": "generic",
    # platform fallbacks already named by the design system
    "-apple-system": "system", "blinkmacsystemfont": "system", "segoe ui": "system",
    "helvetica": "system", "helvetica neue": "system", "arial": "system", "georgia": "system",
    "times new roman": "system", "tahoma": "system", "verdana": "system",
    "trebuchet ms": "system", "courier new": "system", "menlo": "system",
    "sfmono-regular": "system", "sf mono": "system", "pingfang sc": "system",
    "hiragino sans gb": "system", "microsoft yahei": "system", "simsun": "system",
}

FONT_SUGGESTIONS: dict[str, str] = {
    "roboto": "Inter", "open sans": "Inter", "montserrat": "Inter", "poppins": "Inter",
    "lato": "Inter", "nunito": "Inter", "nunito sans": "Inter", "work sans": "Inter",
    "rubik": "Inter", "dm sans": "Inter", "manrope": "Inter", "karla": "Inter",
    "mulish": "Inter", "ubuntu": "Inter", "source sans pro": "Inter", "source sans 3": "Inter",
    "noto sans": "Inter", "helvetica lt std": "Inter", "segoe ui variable": "Inter",
    "merriweather": "Playfair Display", "lora": "Playfair Display",
    "eb garamond": "Noto Serif SC", "libre baskerville": "Playfair Display",
    "cormorant garamond": "Playfair Display", "source serif pro": "Noto Serif SC",
    "bebas neue": "Archivo Black", "oswald": "Archivo Black", "anton": "Archivo Black",
    "barlow": "Archivo Black", "barlow condensed": "Archivo Black", "archivo": "Archivo Black",
    "fjalla one": "Archivo Black", "impact": "Archivo Black", "lobster": "Archivo Black",
    "fira code": "JetBrains Mono", "fira mono": "JetBrains Mono",
    "source code pro": "JetBrains Mono", "roboto mono": "JetBrains Mono",
    "ubuntu mono": "JetBrains Mono", "cascadia code": "JetBrains Mono", "consolas": "JetBrains Mono",
    "source han sans sc": "Noto Sans SC", "noto sans cjk sc": "Noto Sans SC",
    "harmonyos sans": "Noto Sans SC", "misans": "Noto Sans SC", "alibaba puhuiti": "Noto Sans SC",
}
DEFAULT_FONT_SUGGESTION = "Inter"


def _split_families(value: str) -> list[str]:
    """Split a font-family value on top-level commas, keeping quoted names intact."""
    out: list[str] = []
    current = ""
    depth = 0
    quote: str | None = None
    for ch in value:
        if quote:
            current += ch
            if ch == quote:
                quote = None
            continue
        if ch in "\"'":
            quote = ch
            current += ch
        elif ch == "(":
            depth += 1
            current += ch
        elif ch == ")":
            depth = max(0, depth - 1)
            current += ch
        elif ch == "," and depth == 0:
            out.append(current)
            current = ""
        else:
            current += ch
    out.append(current)
    return out


def _resolve_custom_prop(value: str, custom: dict[str, str], depth: int = 0) -> str | None:
    """Resolve `var(--name)` from the document's own custom properties (fallback included)."""
    if depth > 3:
        return None
    m = re.fullmatch(r"\s*var\(\s*(--[A-Za-z][\w-]*)\s*(?:,\s*([\s\S]*))?\)\s*", value)
    if not m:
        return None
    resolved = custom.get(m.group(1).lower())
    if resolved is None:
        resolved = (m.group(2) or "").strip() or None
    if resolved and "var(" in resolved:
        return _resolve_custom_prop(resolved, custom, depth + 1)
    return resolved


def _shipped_font_families() -> set[str]:
    """Families the skill itself ships or imports, read from its own assets and templates.

    The canonical list is derived, not hand-kept: fonts.css @imports plus every family named in the
    base/themes CSS and the shipped templates. A theme that names a display face in a --font-*
    stack (academic-paper names 'Latin Modern Roman', news-broadcast names 'Oswald') is still part
    of the design system, so a deck rendered in that theme must not fail H6 on it.
    """
    root = Path(__file__).resolve().parent.parent
    files = [root / "assets" / "fonts.css", root / "assets" / "base.css",
             *sorted((root / "assets" / "themes").glob("*.css")),
             *sorted((root / "templates").rglob("*.css")),
             *sorted((root / "templates").rglob("*.html"))]
    families: set[str] = set()
    for path in files:
        try:
            text = path.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        for m in re.finditer(r"family=([^&'\")\s]+)", text):
            for part in m.group(1).split("|"):
                families.add(part.replace("+", " ").split(":")[0].strip().lower())
        for m in re.finditer(r"(?:font-family|--font[\w-]*)\s*:\s*([^;{}]+)", text, re.I):
            for token in _split_families(m.group(1)):
                token = token.strip().strip("\"'")
                if token and not token.lower().startswith("var(") and not token.startswith("--"):
                    families.add(token.lower())
    return families


FONT_WHITELIST.update({name: "shipped (theme)" for name in _shipped_font_families()
                       if name not in FONT_WHITELIST})


# Font declarations in an attribute: `style="…"`, `font-family="…"` (presentation attribute),
# `<link href="…family=…">` (a real stylesheet import). The lookbehind keeps `data-style=…`
# from being read as a `style` attribute.
DECL_STYLE_ATTR_RE = re.compile(
    r'''(?<![\w-])style\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+))''', re.I)
# The presentation attribute counts with or without quotes: `font-family=Lobster` is valid HTML and
# used to walk past the quoted-only scan (issue #7 R10 second re-audit).
FONT_FAMILY_ATTR_RE = re.compile(
    r'''(?<![\w-])font-family\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+))''', re.I)
HREF_ATTR_RE = re.compile(
    r'''(?<![\w-])href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+))''', re.I)

def _import_family_regions(html: str) -> str:
    """Same-length copy keeping only `@import` statements and stylesheet `<link href>` values.

    `family=` names a font only there: a declaration value or URL that merely contains the text
    (`background:url(…?family=Roboto)`, `content:"…family=Roboto"`, `image-set("…family=Roboto")`,
    a favicon link) is not a font declaration (issue #7 R10 second re-audit). Offsets survive, so
    every message still points at the original file.
    """
    n = len(html)
    keep = [False] * n

    def mark(a: int, b: int) -> None:
        for j in range(max(a, 0), min(b, n)):
            keep[j] = True

    for block in STYLE_BLOCK_RE.finditer(html):
        body, base = block.group(1), block.start(1)
        for m in re.finditer(r"@import\b[^;{}]*", body, re.I):
            mark(base + m.start(), base + m.end())
    for m in HTML_TAG_RE.finditer(html):
        tag = m.group(0)
        if not re.match(r"<\s*link\b", tag, re.I):
            continue
        if "stylesheet" not in _parse_element_attrs(tag).get("rel", "").lower().split():
            continue
        hm = HREF_ATTR_RE.search(tag)
        if hm is None:
            continue
        gi, _value = _first_group(hm)
        mark(m.start() + hm.start(gi), m.start() + hm.end(gi))
    return "".join(ch if keep[j] else ("\n" if ch == "\n" else " ")
                   for j, ch in enumerate(html))

def _declaration_regions(html: str) -> str:
    """Same-length copy keeping only regions where a CSS declaration can actually live.

    A declaration lives in a `<style>` body or in an attribute that carries a value:
    `style="…"`, the SVG presentation attribute `font-family="…"`, and a font stylesheet
    `<link href="…">`. The previous scan kept whole start tags, so every attribute value was
    read as CSS — an anchor whose *URL* contained `family=Roboto` and a
    `<p data-note="font-family: Lobster is banned">` were both reported as font violations
    (issue #7 R10 re-audit, finding H6). Text nodes are blanked and offsets survive, so every
    message still points at the original file.
    """
    n = len(html)
    keep = [False] * n

    def mark(a: int, b: int) -> None:
        for j in range(max(a, 0), min(b, n)):
            keep[j] = True

    def mark_attr_value(tag: str, tag_start: int, pattern: re.Pattern[str],
                        include_name: bool = False) -> None:
        for m in pattern.finditer(tag):
            if include_name:  # keep `font-family="…"` whole so the attribute regex can see the name
                mark(tag_start + m.start(), tag_start + m.end())
                continue
            group = next(i for i in range(1, m.re.groups + 1) if m.group(i) is not None)
            mark(tag_start + m.start(group), tag_start + m.end(group))

    tags: list[tuple[int, str]] = []
    i = 0
    inside_tag = False
    quote: str | None = None
    tag_start = 0
    style_body_start = -1
    while i < n:
        ch = html[i]
        if not inside_tag:
            if ch == "<":
                inside_tag = True
                quote = None
                tag_start = i
            i += 1
            continue
        if quote is not None:
            if ch == quote:
                quote = None
        elif ch in "\"'":
            quote = ch
        elif ch == ">":
            tag = html[tag_start:i + 1]
            tags.append((tag_start, tag))
            m = re.match(r"<\s*(/?)\s*([A-Za-z][\w:-]*)", tag)
            name = m.group(2).lower() if m else ""
            if name == "style":
                if m and m.group(1):
                    if style_body_start >= 0:
                        mark(style_body_start, tag_start)
                        style_body_start = -1
                elif not tag.rstrip().endswith("/>"):
                    style_body_start = i + 1
            inside_tag = False
        i += 1
    if style_body_start >= 0:  # unterminated <style>: keep what is there
        mark(style_body_start, n)

    for tag_start, tag in tags:
        if tag.startswith("</") or tag.startswith("<!"):
            continue
        mark_attr_value(tag, tag_start, DECL_STYLE_ATTR_RE)
        mark_attr_value(tag, tag_start, FONT_FAMILY_ATTR_RE, include_name=True)
        if re.match(r"<\s*link\b", tag, re.I):
            # Only a stylesheet import carries font declarations: a favicon / preload URL that
            # happens to contain `family=Roboto` is not a font declaration (issue #7 R10 verifier).
            if "stylesheet" in _parse_element_attrs(tag).get("rel", "").lower().split():
                mark_attr_value(tag, tag_start, HREF_ATTR_RE)
    return "".join(ch if keep[j] else ("\n" if ch == "\n" else " ")
                   for j, ch in enumerate(html))

# One `font:` size token: a literal length, or `var(--name[, fallback])`. A variable resolves at
# computed-value time, so `font:700 var(--fz, 48px)/1.0 Lobster` is a 48px/1.0 Lobster; the
# literal-only parse let both H3a and H6 walk through (issue #7 R10 third re-audit). The fallback
# may itself be one `var()` (`var(--fz, var(--x, 48px))`, which Chromium resolves the same way);
# deeper nesting is the documented ceiling and is not guessed.
FONT_SIZE_TOKEN = (r"(?:var\(\s*--[A-Za-z][\w-]*\s*(?:,(?:[^()]|var\([^()]*\))*)?\)"
                   r"|[0-9.]+(?:px|pt|em|rem|%))")

def _parse_font_shorthand(value: str, custom: dict[str, str] | None = None
                          ) -> tuple[float | None, str | None, str | None]:
    """(size_px, raw line-height, family) out of a `font:` shorthand; None where absent.

    The longhands were the only parsed route, so `font:700 48px/1.0 Lobster` carried both a giant
    line-height violation and a non-shipped family straight through the lint (issue #7 R10 review),
    and `font:700 3rem/1.0 Inter` hid a 48px size behind a unit that was never converted (verifier).
    The size may also be a `var(--…)`: its fallback (or the document's own declaration) is resolved,
    so `font:700 var(--fz, 48px)/1.0 Lobster` is the same 48px/1.0 Lobster (third re-audit), and a
    fallback that is itself one `var()` (`var(--fz, var(--x, 48px))`) resolves one level deep.
    """
    m = re.search(r"(?<![\w.])(?P<size>" + FONT_SIZE_TOKEN + r")"
                  r"(?:\s*/\s*(?P<lh>[0-9.]+)\s*(?P<lhu>px|pt|em|rem|%)?)?\s+(?P<family>.+)$",
                  value)
    if not m:
        return None, None, None
    size = _font_size_px(m.group("size"))
    if size is None and m.group("size").lower().startswith("var("):
        resolved = _resolve_custom_prop(m.group("size"), custom or {})
        if resolved:
            size = _font_size_px(resolved)
    line_height = (m.group("lh") + (m.group("lhu") or "")) if m.group("lh") else None
    family = re.sub(r"!\s*important\s*$", "", m.group("family"), flags=re.I).strip()
    return size, line_height, family or None


def _type_values(merged: dict[str, tuple[str, str]],
                 custom: dict[str, str] | None = None) -> dict[str, tuple[str, str]]:
    """font-size / line-height / letter-spacing as (raw value, source), folding `font:` in."""
    out = {prop: merged[prop] for prop in ("font-size", "line-height", "letter-spacing")
           if prop in merged}
    shorthand = merged.get("font")
    if shorthand:
        size, line_height, _family = _parse_font_shorthand(shorthand[0], custom)
        if size is not None and "font-size" not in out:
            out["font-size"] = (f"{size:g}px", shorthand[1])
        if line_height is not None and "line-height" not in out:
            out["line-height"] = (line_height, shorthand[1])
    return out

def document_font_issues(html: str) -> list[tuple[str, int, str]]:
    """H6 hits as (family, offset, message) from every font-family declaration in the document."""
    scan = html
    for pattern in (r"<script[\s\S]*?</script>", r"<!--[\s\S]*?-->", r"/\*[\s\S]*?\*/"):
        # Mask instead of deleting: offsets must keep pointing at the original file.
        scan = re.sub(pattern, lambda m: " " * len(m.group(0)), scan, flags=re.I)
    import_scan = _import_family_regions(scan)  # `family=` counts only in a real font import
    scan = _mask_dead_media(scan)  # a @media the fixed 1920x1080 canvas never applies: not a rule
    scan = _declaration_regions(scan)  # only <style>, style= and font attrs are declarations
    # Declarations are read in the browser spelling: HTML entities and CSS escapes are decoded into
    # the same-length scan, so `font-f\61 mily:Lobster` and `font-family:\49 nter` are read as they
    # are by Chromium (issue #7 R10 fourth re-audit).
    scan = _css_unescape_padded(_unescape_padded(scan))
    # A declaration value may contain quoted family names; stop at the declaration/attribute end.
    value_body = r"((?:&[A-Za-z#0-9]+;|[^;{}\"']|'[^']*'|\"[^\"]*\")+)"
    custom = {m.group(1).lower(): unescape(m.group(2)).strip()
              for m in re.finditer(r"(--[A-Za-z][\w-]*)\s*:\s*" + value_body, scan)}
    issues: list[tuple[str, int, str]] = []
    seen: set[tuple[str, int]] = set()

    def check(name: str, offset: int) -> None:
        family = name.strip().strip("\"'")
        key = family.lower()
        if not family or key in FONT_WHITELIST or key.startswith("var(") or key in {
                "inherit", "initial", "unset", "revert", "revert-layer"}:
            return
        if (key, offset) in seen:
            return
        seen.add((key, offset))
        suggestion = FONT_SUGGESTIONS.get(key, DEFAULT_FONT_SUGGESTION)
        kind = FONT_WHITELIST.get(suggestion.lower(), "sans")
        ctx = scan[max(0, offset - 60): offset + len(family) + 60].replace("\n", " ")
        issues.append((family, offset,
                       f'font "{family}" is not shipped or imported by this skill at offset {offset}: '
                       f'…{ctx}…; use "{suggestion}" instead (metric-compatible {kind})'))

    def check_families(value: str, offset: int) -> None:
        for token in _split_families(value):
            token = token.strip()
            if not token:
                continue
            if token.lower().startswith("var("):
                resolved = _resolve_custom_prop(token, custom)
                if resolved is None:
                    continue  # unresolvable custom property: cannot prove it wrong, so allow it
                for inner in _split_families(resolved):
                    check(inner, offset)
                continue
            check(token, offset)

    for m in re.finditer(r"family=([^&'\")\s]+)", import_scan):
        for part in unescape(m.group(1)).split("|"):
            check(part.replace("+", " ").split(":")[0], m.start(1))
    for m in re.finditer(r"font-family\s*:\s*" + value_body, scan, re.I):
        # `style="font-family:&quot;Inter&quot;"` is the same declaration spellable in HTML: decode
        # the entities first or the family reads as the junk token `&quot` (issue #7 R10 verifier).
        check_families(unescape(m.group(1)), m.start(1))
    for m in FONT_FAMILY_ATTR_RE.finditer(scan):
        # SVG presentation attribute: `font-family="Lobster"` has no colon, so the longhand regex
        # above never sees it; the unquoted spelling (`font-family=Lobster`) counts too.
        _gi, value = _first_group(m)
        check_families(unescape(value), m.start(_gi))
    for m in re.finditer(r"\bfont\s*:\s*" + value_body, scan, re.I):
        _size, _line_height, family = _parse_font_shorthand(unescape(m.group(1)), custom)
        if family:
            check_families(family, m.start(1))
    return issues


# --- H7: hand-drawn charts ----------------------------------------------------

def _style_attr(attrs: str) -> str:
    """The element's `style` value, entity-decoded: `style="font-size:&#57;6px"` is 96px to Chrome."""
    m = STYLE_ATTR_RE.search(attrs)
    return unescape(_attr_value(m)) if m else ""

def _decode_style_values(markup: str) -> str:
    """Same-length copy with every `style=…` value entity/CSS-decoded (a declaration in any spelling).

    `style="box-sh\\61 dow:0"` and `style="font-size:&#57;6px"` are declarations to Chromium, so the
    literal H1/H2 scans and the raw-hex scan read this view; only style-attribute values are
    rewritten (tag structure elsewhere is untouched) and the decoded text is padded with spaces, so
    every offset still points at the original file.
    """
    if "style" not in markup:
        return markup
    out = list(markup)
    for m in STYLE_ATTR_RE.finditer(markup):
        for i in range(1, m.re.groups + 1):
            if m.group(i) is None:
                continue
            value = _css_unescape(unescape(m.group(i)))
            start, end = m.start(i), m.end(i)
            out[start:end] = list((value + " " * (end - start))[: end - start])
            break
    return "".join(out)


def _open_ancestors(html: str, offset: int) -> list[tuple[str, str]]:
    """(tag, attrs) of every element still open at `offset`, outermost first.

    `_element_nodes` parses one `<section>` with a synthetic root, so a selector written from the
    canvas outward (`.deck .b1{…}`, `body .chart > .bar{…}`) could never match — the real ancestors
    live outside the section (issue #7 R10 second re-audit). Comments/scripts/styles are blanked
    first (same length, so a stray tag in a comment cannot desynchronise the stack), then the open
    elements are replayed.
    """
    prefix = html[:offset]
    for pattern in (r"<!--[\s\S]*?-->", r"<script[\s\S]*?</script>", r"<style[\s\S]*?</style>"):
        prefix = re.sub(pattern, lambda m: " " * len(m.group(0)), prefix, flags=re.I)
    stack: list[tuple[str, str]] = []
    for m in HTML_TAG_RE.finditer(prefix):
        closing, tag, attrs, selfclose = m.group(1), m.group(2).lower(), m.group(3), m.group(4)
        if closing:
            for i in range(len(stack) - 1, -1, -1):
                if stack[i][0] == tag:
                    del stack[i:]
                    break
            continue
        if not selfclose and tag not in VOID_HTML_TAGS:
            stack.append((tag, attrs))
    return stack

def _element_nodes(slide_html: str,
                   ancestors: list[tuple[str, str]] | None = None) -> dict[str, object]:
    """Tiny stack-based element tree of one slide (regex, no parser dependency).

    Nodes carry what the selector matcher needs: the real class/id/attribute map, the 1-based
    sibling and per-tag positions (for `:nth-child()` / `:nth-of-type()`), and tag offsets, so a
    violation can be attributed to the element that actually matches (issue #7 R10 verifier).
    `ancestors` (outermost first) are the real enclosing elements of the document; they hang above
    the synthetic root so chains like `.deck .b1{…}` resolve, but they are never traversed as
    slide content.
    """
    root: dict[str, object] = {"tag": "", "attrs": "", "start": 0, "open_end": 0,
                               "close_start": len(slide_html), "parent": None, "children": [],
                               "html": slide_html, "class_list": [], "classes": frozenset(),
                               "attrs_map": {}, "index": 0, "type_index": 0,
                               "sibling_count": 0, "type_count": 0}
    if ancestors:
        parent: dict[str, object] | None = None
        for tag, attrs in ancestors:
            parent = {"tag": tag, "attrs": attrs, "start": 0, "open_end": 0, "close_start": 0,
                      "parent": parent, "children": [], "html": "",
                      "class_list": _class_attr(attrs), "classes": frozenset(_class_attr(attrs)),
                      "attrs_map": _parse_element_attrs(attrs),
                      "index": 1, "type_index": 1, "sibling_count": 1, "type_count": 1}
        root["parent"] = parent
    stack: list[dict[str, object]] = [root]
    for m in HTML_TAG_RE.finditer(slide_html):
        closing, tag, attrs, selfclose = m.group(1), m.group(2).lower(), m.group(3), m.group(4)
        if closing:
            for i in range(len(stack) - 1, 0, -1):
                if stack[i]["tag"] == tag:
                    node = stack[i]
                    if "close_start" not in node:
                        node["close_start"] = m.start()
                    del stack[i:]
                    break
            continue
        node: dict[str, object] = {"tag": tag, "attrs": attrs, "start": m.start(),
                                   "open_end": m.end(), "parent": stack[-1], "children": [],
                                   "html": slide_html, "class_list": _class_attr(attrs),
                                   "classes": frozenset(_class_attr(attrs)),
                                   "attrs_map": _parse_element_attrs(attrs)}
        stack[-1]["children"].append(node)  # type: ignore[union-attr]
        if not selfclose and tag not in VOID_HTML_TAGS:
            stack.append(node)
    _number_nodes(root)
    return root

def _number_nodes(node: dict[str, object]) -> None:
    """1-based sibling and per-tag positions, used by the structural pseudo-classes."""
    children = list(node["children"])  # type: ignore[arg-type]
    counts: dict[str, int] = {}
    for index, child in enumerate(children, 1):
        child["index"] = index
        tag = str(child["tag"])
        counts[tag] = counts.get(tag, 0) + 1
        child["type_index"] = counts[tag]
        child["sibling_count"] = len(children)
        child["type_count"] = sum(1 for c in children if c["tag"] == tag)
    for child in children:
        _number_nodes(child)

def _has_text(node: dict[str, object]) -> bool:
    """True when the element's own region carries non-whitespace text (cards have content)."""
    html = str(node["html"])
    start = int(node["open_end"])  # type: ignore[arg-type]
    end = int(node.get("close_start", len(html)))  # type: ignore[arg-type]
    return bool(re.sub(r"<" + ATTRS_SPAN + "*>", "", html[start:end]).strip())

def _has_content(node: dict[str, object]) -> bool:
    """True when the element carries text OR child elements (a card has content, a bar does not).

    The documented card exemption is "a block that carries text or two or more child elements is a
    card, not a bar" (references/constraints.md): a 3-card row whose cards hold only markup
    (`<svg>` + `<span>`, `<img>` + an overlay div) carries no text yet is still a card row, and the
    text-only test flagged it (issue #7 R10 third re-audit). Content-free single-child wrappers are
    folded before this test, so a wrapped bar still reads as a bar (and it is why the doc calls a
    block with **text or two or more children** a card). Ceiling: a card whose only child is one
    content-free `<div>`/`<span>` wrapper chain ending in an empty element reads as that bar — the
    same trade-off the wrapped-bar shape forced.
    """
    return _has_text(node) or bool(node["children"])

# A real `<table>` with shipped values, not merely the tag: the H7 exemption exists because the
# numbers reach the export in an editable table (the shipped chart-line.html), so an empty,
# commented-out or value-less table must not buy it (issue #7 R10 third re-audit), and neither may a
# table Chromium never paints (`hidden`, `display:none`, `visibility:hidden`, on the table or an
# ancestor) nor a cell holding only `&nbsp;` (issue #7 R10 fourth re-audit).
TABLE_RE = re.compile(r"<table\b(" + ATTRS_SPAN + r"*?)>([\s\S]*?)</table\s*>", re.I)

def _element_hidden(attrs: str) -> bool:
    """True when an element's own attributes make Chromium not render it (H7 table exemption)."""
    parsed = _parse_element_attrs(attrs)
    if "hidden" in parsed:
        return True
    style = parsed.get("style", "")
    if not style:
        return False
    decls = css_declarations(style)
    return (_strip_important(decls.get("display", "")).lower() == "none"
            or _strip_important(decls.get("visibility", "")).lower() in ("hidden", "collapse"))

def _ships_table_values(slide_html: str) -> bool:
    """True when the slide carries a rendered <table> whose cells hold real text.

    Comments, `<script>`/`<style>` bodies and inert `<template>` content are blanked (same length)
    before the search, so a commented-out, script-embedded or template-hidden table counts no
    matter how many cells it names, and so do a table the browser never paints (`<table hidden>`,
    `<table style="display:none">`, `visibility:hidden`, or such an ancestor) and a cell that only
    holds `&nbsp;` / zero-width characters: the exemption needs values Chromium actually renders.
    """
    masked = re.sub(
        r"<script[\s\S]*?</script>|<style[\s\S]*?</style>|<!--[\s\S]*?-->"
        r"|<template\b[\s\S]*?</template\s*>",
        lambda m: " " * len(m.group(0)), slide_html, flags=re.I)
    for m in TABLE_RE.finditer(masked):
        if _element_hidden(m.group(1)):
            continue
        if any(_element_hidden(attrs)
               for _tag, attrs in _open_ancestors(masked, m.start())):
            continue
        cells = unescape(re.sub(r"<" + ATTRS_SPAN + r"*>", " ", m.group(2)))
        cells = re.sub(r"[\u200b\ufeff\u00ad]", "", cells)
        if cells.strip():
            return True
    return False

def _flatten_bars(node: dict[str, object], rules: list[dict[str, object]],
                  custom: dict[str, str] | None = None
                  ) -> list[tuple[dict[str, object], dict[str, tuple[str, str]]]]:
    """(element, effective declarations) for the children, transparent wrappers folded in.

    A chart wrapped as `<div class="w"><div class="bar" style="height:40px"></div></div>` per bar
    still reads as three sibling bars once the content-free single-child wrappers are skipped, and
    a wrapper that carries the size itself (`<div class="w" style="height:40px">` around an empty
    bar) contributes its declarations instead of being dropped (issue #7 R10 verifier).
    """
    items: list[tuple[dict[str, object], dict[str, tuple[str, str]]]] = []
    for child in list(node["children"]):  # type: ignore[arg-type]
        chain: list[dict[str, object]] = [child]  # type: ignore[list-item]
        current: dict[str, object] = child  # type: ignore[assignment]
        # Fold the whole content-free single-child wrapper chain. A fixed depth of 8 let a 9-deep
        # wrapper ring walk through H7 (issue #7 R10 fourth re-audit); the element tree is finite
        # and acyclic, so the walk terminates without a cap.
        while (current["tag"] in ("div", "span") and len(current["children"]) == 1  # type: ignore[arg-type]
               and not _has_text(current)):
            current = current["children"][0]  # type: ignore[index,assignment]
            chain.append(current)
        merged: dict[str, tuple[str, str]] = {}
        for element in chain:  # outer first; the inner element wins when both declare a property
            decls, _raw = _element_declarations(element, rules, custom, chains=True)
            merged.update(decls)
        items.append((current, merged))
    return items

def hand_drawn_chart_issues(slides: list[tuple[str, int]],
                            rules: list[dict[str, object]],
                            custom: dict[str, str] | None = None,
                            html: str | None = None
                            ) -> list[tuple[int, int, str, str]]:
    """H7 hits as (slide number, file offset, message, excerpt).

    Sizes are read from the element's *effective* declarations (inline plus every rule it matches,
    with `var(--…)` resolved), so moving bar heights into `.b1{height:40px}`,
    `.bar:nth-child(2){height:90px}`, `.bars > .bar{…}` or `.deck .bar{…}` does not hide the figure:
    the selector matcher resolves the real element and its real ancestors (issue #7 R10 verifier).
    Bars are `<div>`/`<span>` siblings (content-free single-child wrappers are folded, carrying
    their own size; a wrapper that holds the height is the bar). A block that carries text OR child
    elements is a card, not a bar — a 3-card row with one taller featured card is not a hand-drawn
    chart, whether the cards carry text or only markup (issue #7 R10 third re-audit) — and a
    sibling that is not a candidate (a caption `<h3>`, an axis label, a legend) is ignored instead
    of hiding the bars (issue #7 R10 second re-audit: one such sibling suppressed the whole rule).
    """
    bar_tags = frozenset({"div", "span"})
    hits: list[tuple[int, int, str, str]] = []
    for slide_no, (slide_html, slide_start) in enumerate(slides, 1):
        slide_html = re.sub(r"<!--[\s\S]*?-->", " ", slide_html)
        # A slide that already ships the values in a real <table> is not the failure R10 targets:
        # the numbers reach the export as an editable table, and the div bars are illustration (the
        # shipped chart-line.html is exactly this shape: table + div bars, unmarked). The rule is
        # about figures whose numbers exist nowhere in an exportable form, so the exemption needs a
        # table that actually holds cell text — a raw substring test let a commented-out
        # `<!-- <table></table> -->` (or an empty `<table></table>`) buy it (issue #7 R10 third
        # re-audit).
        if _ships_table_values(slide_html):
            continue
        ancestors = _open_ancestors(html, slide_start) if html else []
        todo = [_element_nodes(slide_html, ancestors)]
        while todo:
            node = todo.pop()
            todo.extend(node["children"])  # type: ignore[arg-type]
            # A bar chart's bars are ADJACENT siblings; other siblings (a caption <h3>, an axis
            # label, a legend) are ignored instead of vetoing the rule (issue #7 R10 second
            # re-audit: one such sibling suppressed everything). The run requirement is what keeps
            # a meter list out: chart-pie.html interleaves each percentage meter with its legend
            # row, so no three candidates are adjacent. Ceiling: bars deliberately interleaved
            # with sibling labels read as a meter list and are left alone.
            run: list[tuple[dict[str, object], dict[str, tuple[str, str]]]] = []
            runs: list[list[tuple[dict[str, object], dict[str, tuple[str, str]]]]] = []
            for kid, decls in _flatten_bars(node, rules, custom):
                if kid["tag"] in bar_tags and not _has_content(kid):
                    run.append((kid, decls))
                else:
                    if run:
                        runs.append(run)
                    run = []
            if run:
                runs.append(run)
            for children in runs:
                if len(children) < 3:
                    continue
                chain = ""
                ancestor: dict[str, object] | None = node
                inside_svg = False
                while ancestor is not None:
                    inside_svg = inside_svg or ancestor["tag"] == "svg"
                    chain += str(ancestor["attrs"])
                    ancestor = ancestor["parent"]  # type: ignore[assignment]
                if inside_svg or "data-chart" in chain:
                    continue  # sanctioned: an SVG chart, or a deliberate non-chart marker
                groups: dict[str, list[tuple[dict[str, tuple[str, str]], dict[str, object]]]] = {}
                for kid, decls in children:
                    groups.setdefault(_shape_of(decls), []).append((decls, kid))
                for group in groups.values():
                    if len(group) < 3:
                        continue
                    heights = set().union(*(_declared_sizes(decls, ("height", "min-height"))
                                            for decls, _k in group))
                    widths = set().union(*(_declared_sizes(decls, ("width", "min-width"))
                                           for decls, _k in group))
                    if len(heights) >= 2 or len(widths) >= 2:
                        first = group[0][1]
                        first_attrs = str(first["attrs"])
                        bar_tag = str(first["tag"])
                        inline_sample = _style_attr(first_attrs)
                        if inline_sample:
                            where = f'style="{inline_sample[:80]}"'
                        else:
                            where = f'class="{" ".join(_class_attr(first_attrs))}"'
                        hits.append((slide_no, slide_start + int(node["start"]),  # type: ignore[arg-type]
                                     f"slide at {slide_start}: {len(group)} sibling <{bar_tag}> differ "
                                     f"only in height/width and carry no data-chart — a hand-drawn chart "
                                     f"cannot carry verifiable values ({where})",
                                     f"{len(group)}x <{bar_tag}>: {where}"))
                        break  # one hit per parent
    return hits

# Severity + prescription tables (issue #7 R02). The ONLY place fix advice lives:
# an automated fixer must be able to act on fields, not on prose it re-interprets
# (LandPPT's lesson: scanning free text for "major" rewrote pages that were fine).
SEVERITY_OF = {
    "H1": "blocker", "H2": "blocker", "H3d": "blocker", "H5": "blocker", "H6": "blocker",
    "H3a": "major", "H3b": "major", "H3c": "major", "H4": "major", "H7": "major", "H8": "major",
}
FIX_CLASS_OF = {
    "H1": "markup", "H2": "markup", "H3a": "type", "H3b": "type",
    "H3c": "layout", "H3d": "layout", "H4": "color", "H5": "layout",
    "H6": "type", "H7": "markup", "H8": "type",
}
FIX_HINTS = {
    "H1": "remove the gradient text (background-clip:text) and use one solid token colour, e.g. style=\"color:var(--fg)\"",
    "H2": "drop the effect: no box-shadow / backdrop-filter / mix-blend-mode / <canvas>, and inline local images as data URLs",
    "H3a": "raise line-height to >=1.15 on that element (a large box height that assumes line-height x font-size cannot survive the OOXML renderer)",
    "H3b": "loosen letter-spacing to >= -0.04em",
    "H3c": "drop min-width; pad the label with padding-right:0.12em if it must stay on one line",
    "H3d": "remove the inline position on <section class=\"slide\">; the .slide rule already owns position/inset",
    "H4": "replace the raw hex literal with a theme token (var(--fg) / var(--accent) / ...)",
    "H5": 'wrap the pages in <div class="deck"> (fixed 1920x1080); without it the measured geometry is relative to the whole document',
    "H6": 'use a family this skill ships (Inter / Noto Sans SC / Noto Serif SC / JetBrains Mono / Playfair Display / Space Grotesk / IBM Plex Mono / Archivo Black) or a platform fallback; the message names the closest metric-compatible one',
    "H7": 'replace the div bars with the inline <svg> chart from references/graphics.md and keep the real values; add a data-chart marker only when the element is deliberately not a chart',
    "H8": 'shrink the type first; if it still overflows shorten the copy; if the claim needs the words pick a different family - never resize the template boxes (slotfit.validate rules: max_chars / max_lines / required / kind / fill band)',
}

def _authored_slide_of(slides: list[tuple[str, int]], joined_offset: int) -> int:
    """Slide number (1-based) that a position in the joined authored text belongs to."""
    pos = 0
    for i, (s, _start) in enumerate(slides, 1):
        if joined_offset < pos + len(s):
            return i
        pos += len(s) + 1  # the '\n' join
    return len(slides) or 1

def _file_slide_of(slides: list[tuple[str, int]], file_offset: int) -> int:
    """Slide number (1-based) for an offset in the ORIGINAL file."""
    last = 1
    for i, (_s, start) in enumerate(slides, 1):
        if file_offset >= start:
            last = i
        else:
            break
    return last

def lint_records(html: str, filename: str) -> list[dict[str, object]]:
    """Structured lint findings: {rule, severity, slide, offset, message, fix_class, suggested_fix}.

    `message` is the exact string the human/report output always printed; the extra fields are
    what `--json` / `--fix-plan` expose. Kept in one traversal so the two views cannot drift.
    """
    slides = extract_slides(html)
    recs: list[dict[str, object]] = []
    custom = _author_custom_properties(html)  # `var(--…)` resolution for the inline and class routes

    def add(rule: str, message: str, slide: int, offset: int, excerpt: str = "") -> None:
        recs.append({
            "rule": rule,
            "severity": SEVERITY_OF.get(rule, "major"),
            "slide": slide,
            "offset": int(offset),
            "excerpt": excerpt or message,
            "message": message,
            "fix_class": FIX_CLASS_OF.get(rule, "layout"),
            "suggested_fix": FIX_HINTS.get(rule, ""),
        })

    authored = "\n".join(s for s, _ in slides) if slides else html
    if slides and not _has_class(html, "deck"):
        add("H5",
            "no .deck canvas: <section class=slide> pages sit directly in <body>; wrap them in "
            '<div class="deck"> (fixed 1920x1080) or the measured geometry is relative to the whole document',
            1, 0)
    authored = re.sub(r"<!--[\s\S]*?-->", "", authored)
    # The literal H1/H2 scans and the raw-hex scan read the browser spelling of declarations too:
    # `style="box-sh\61 dow:0"` / `style="font-size:&#57;6px"` are declarations to Chromium.
    decoded = _decode_style_values(authored)

    def joined_ctx(start: int, end: int) -> str:
        return authored[max(0, start - 60): end + 60].replace("\n", " ")

    # H1: gradient-text / background-clip:text (literal), then the class-based route.
    for pat, label in [(GRADIENT_TEXT_RE, "gradient-text"), (BG_CLIP_TEXT_RE, "background-clip:text")]:
        for m in pat.finditer(decoded):
            ctx = joined_ctx(m.start(), m.end())
            add("H1", f"{label} at offset {m.start()}: …{ctx}…",
                _authored_slide_of(slides, m.start()), m.start(), f"{label}: …{ctx}…")
    for cls in sorted(clip_text_classes(html)):
        for m in CLASS_ATTR_RE.finditer(authored):
            if cls in _class_names(_attr_value(m)):
                ctx = joined_ctx(m.start(), m.end())
                add("H1",
                    f'class "{cls}" sets background-clip:text (Chromium print paints a stray strip) at offset {m.start()}: …{ctx}…',
                    _authored_slide_of(slides, m.start()), m.start(), f'class "{cls}": …{ctx}…')

    # H2: five patterns
    h2_patterns = [
        (re.compile(r'box-shadow\s*:', re.I), "box-shadow"),
        (re.compile(r'backdrop-filter\s*:', re.I), "backdrop-filter"),
        (re.compile(r'mix-blend-mode\s*:', re.I), "mix-blend-mode"),
        (re.compile(r'<canvas\b', re.I), "<canvas>"),
    ]
    for pat, label in h2_patterns:
        for m in pat.finditer(decoded):
            ctx = joined_ctx(m.start(), m.end())
            add("H2", f"{label} at offset {m.start()}: …{ctx}…",
                _authored_slide_of(slides, m.start()), m.start(), f"{label}: …{ctx}…")
    for tag_start, tag_end in _remote_image_tags(authored):
        ctx = joined_ctx(tag_start, tag_end)
        add("H2", f"http(s) img src at offset {tag_start}: …{ctx}…",
            _authored_slide_of(slides, tag_start), tag_start, f"http(s) img src: …{ctx}…")

    # H3/H4 are slide-scoped
    for slide_html, slide_start in slides:
        open_tag_m = SECTION_OPEN_RE.match(slide_html)
        slide_no = _file_slide_of(slides, slide_start)
        if open_tag_m:
            open_tag = open_tag_m.group(0)
            for sm in STYLE_ATTR_RE.finditer(open_tag):
                style_val = unescape(_attr_value(sm))
                if "position" in css_declarations(style_val):
                    add("H3d",
                        f'slide at offset {slide_start}: <section> has inline position ({style_val[:80]})',
                        slide_no, slide_start + sm.start(), f'<section style="{style_val[:80]}">')
        for sm in STYLE_ATTR_RE.finditer(slide_html):
            style_val = unescape(_attr_value(sm))
            offset = slide_start + sm.start()
            inline_decls = css_declarations(style_val)
            inline_custom = dict(custom or {})
            for p, v in inline_decls.items():
                if p.startswith("--"):
                    inline_custom[p] = v
            inline_decls = {p: (_resolve_custom_prop(v, inline_custom) or v)
                            for p, v in inline_decls.items()}
            metrics = _type_values({p: (v, "inline") for p, v in inline_decls.items()}, inline_custom)
            fs_val, _fs_src = metrics.get("font-size", (None, None))
            fs = _font_size_px(fs_val)
            if fs is not None and fs >= 48:
                lh_val, _lh_src = metrics.get("line-height", (None, None))
                lh = _line_height_ratio(lh_val, fs)
                if lh is not None and lh < 1.15 - 1e-9:
                    add("H3a",
                        f"slide at {slide_start}: font-size:{fs}px with line-height:{lh} < 1.15 (style=\"{style_val[:80]}\")",
                        slide_no, offset, f"font-size:{fs}px line-height:{lh}")
                ls_val, _ls_src = metrics.get("letter-spacing", (None, None))
                if ls_val:
                    ls_raw = (ls_val.strip().rstrip(";").split() or [""])[0]
                    em_m = EM_RE.match(ls_raw)
                    px_m = PX_RE.match(ls_raw)
                    if em_m:
                        em_val = float(em_m.group(1))
                        if em_val < -0.04 - 1e-9:
                            add("H3b",
                                f"slide at {slide_start}: font-size:{fs}px letter-spacing:{ls_raw} tighter than -0.04em (style=\"{style_val[:80]}\")",
                                slide_no, offset, f"letter-spacing:{ls_raw} at {fs}px")
                    elif px_m:
                        px_val = float(px_m.group(1))
                        em_equiv = px_val / fs if fs else 0
                        if em_equiv < -0.04 - 1e-9:
                            add("H3b",
                                f"slide at {slide_start}: font-size:{fs}px letter-spacing:{ls_raw} (~{em_equiv:.3f}em) tighter than -0.04em",
                                slide_no, offset, f"letter-spacing:{ls_raw} (~{em_equiv:.3f}em)")
                        elif px_val < -7.9:
                            add("H3b",
                                f"slide at {slide_start}: font-size:{fs}px letter-spacing:{ls_raw} tighter than -0.04em (px heuristic)",
                                slide_no, offset, f"letter-spacing:{ls_raw} (px heuristic)")
            mw_val = inline_decls.get("min-width")
            if mw_val and _min_width_is_bad(mw_val):
                add("H3c", f'slide at {slide_start}: min-width in style="{style_val[:80]}"',
                    slide_no, offset, f"min-width:{mw_val}")
        for hm in HEX_RE.finditer(_decode_style_values(slide_html)):
            ctx = slide_html[max(0, hm.start() - 40): hm.end() + 40].replace("\n", " ")
            add("H4", f"raw hex {hm.group(0)} at slide offset {slide_start + hm.start()}: …{ctx}…",
                slide_no, slide_start + hm.start(), f"{hm.group(0)}: …{ctx}…")

    # R10: a violation cannot hide in the deck's own CSS (issue #7 F08, re-audited in R10). Every
    # combinator-free rule the element matches (tag / class / compound / id / attribute / pseudo) is
    # resolved against the real element tree and merged into its effective declarations with real
    # CSS precedence (`!important`, then specificity, then source order, then inline) and resolvable
    # `var(--…)` values; descendant/child chains stay a declared ceiling here (see `_matching_rules`),
    # and the inline-only pass above already reported the pure inline cases (byte-identical
    # messages), so these only add the ones the inline scan cannot see.
    class_rules = css_class_rules(html)
    if class_rules:
        reported_hex: set[tuple[int, str, str]] = set()
        for slide_html, slide_start in slides:
            slide_no = _file_slide_of(slides, slide_start)
            todo = [_element_nodes(slide_html)]
            while todo:
                node = todo.pop()
                todo.extend(node["children"])  # type: ignore[arg-type]
                if not node["tag"] or not _matching_rules(class_rules, node):
                    continue
                inline = css_declarations(_style_attr(str(node["attrs"])))
                merged = _merged_declarations(node, class_rules, inline, custom)
                metrics = _type_values(merged, custom)
                offset = slide_start + int(node["start"])
                classes = list(node["class_list"])  # type: ignore[arg-type]

                fs_val, fs_src = metrics.get("font-size", (None, None))
                fs = _font_size_px(fs_val)
                if fs is not None and fs >= 48:
                    lh_val, lh_src = metrics.get("line-height", (None, None))
                    lh = _line_height_ratio(lh_val, fs)
                    if lh is not None and lh < 1.15 - 1e-9 and (fs_src == "class" or lh_src == "class"):
                        owner = _owning_label(node, class_rules, "font-size") \
                            or _owning_label(node, class_rules, "line-height") \
                            or (classes[0] if classes else str(node["tag"]))
                        add("H3a",
                            f'slide at {slide_start}: class "{owner}" sets font-size:{fs_val} with line-height:{lh_val} < 1.15 at offset {offset}',
                            slide_no, offset, f'class "{owner}": font-size:{fs_val} line-height:{lh_val}')
                    ls_val, ls_src = metrics.get("letter-spacing", (None, None))
                    if ls_val and (fs_src == "class" or ls_src == "class"):
                        ls_raw = ls_val.strip().rstrip(";")
                        tight = False
                        detail = ls_raw
                        em_m = EM_RE.match(ls_raw)
                        px_m = PX_RE.match(ls_raw)
                        if em_m:
                            tight = float(em_m.group(1)) < -0.04 - 1e-9
                        elif px_m:
                            px_val = float(px_m.group(1))
                            em_equiv = px_val / fs if fs else 0
                            tight = em_equiv < -0.04 - 1e-9 or px_val < -7.9
                            detail = f"{ls_raw} (~{em_equiv:.3f}em)"
                        if tight:
                            owner = _owning_label(node, class_rules, "letter-spacing") \
                                or (classes[0] if classes else str(node["tag"]))
                            add("H3b",
                                f'slide at {slide_start}: class "{owner}" sets font-size:{fs_val} letter-spacing:{ls_raw} tighter than -0.04em at offset {offset}',
                                slide_no, offset, f'class "{owner}": letter-spacing:{detail} at {fs_val}')
                mw_val, mw_src = merged.get("min-width", (None, None))
                if mw_val and mw_src == "class" and _min_width_is_bad(mw_val):
                    owner = _owning_label(node, class_rules, "min-width") \
                        or (classes[0] if classes else str(node["tag"]))
                    add("H3c",
                        f'slide at {slide_start}: class "{owner}" sets min-width:{mw_val} at offset {offset}',
                        slide_no, offset, f'class "{owner}": min-width:{mw_val}')
                for cls, hex_literal in _class_rule_hexes(class_rules, node):
                    key = (slide_no, cls, hex_literal)
                    if key in reported_hex:
                        continue
                    reported_hex.add(key)
                    ctx = html[max(0, offset - 60): offset + 60].replace("\n", " ")
                    add("H4",
                        f'raw hex {hex_literal} at slide offset {offset}: class "{cls}" declares it: …{ctx}…',
                        slide_no, offset, f'class "{cls}": {hex_literal}')

    # H6 is document-scoped: @import + font-family anywhere in the file (R10 (2)).
    for family, font_offset, message in document_font_issues(html):
        add("H6", message, _file_slide_of(slides, font_offset) if slides else 1,
            font_offset, f'font "{family}"')

    # H7: the bare-div bar/line chart (R10 (4)).
    for chart_slide, chart_offset, chart_message, chart_excerpt in hand_drawn_chart_issues(
            slides, class_rules, custom, html):
        add("H7", chart_message, chart_slide, chart_offset, chart_excerpt)

    # H8: slot-contract capacity (issue #7 R06). `slotfit.deck_problems` owns the rules
    # (same `validate()` findings fill()/tests use); the lint only maps them. Minor
    # findings (fill_min / unknown key) stay advisory in the engine - the lint gate is
    # blocker/major, exactly what a capacity overrun reports.
    for page in slotfit.deck_problems(html):
        slide_no = int(page["section"])
        offset = slides[slide_no - 1][1] if 0 < slide_no <= len(slides) else 0
        for problem in page["problems"]:
            if problem.severity == "minor":
                continue
            add("H8",
                f'slide {slide_no} ({page["family"]}) {problem.rule} {problem.slot}: '
                f'{problem.description} - fix: {problem.suggested_fix}',
                slide_no, offset, f'{problem.rule} {problem.slot}')
    return recs

def lint_file(html: str, filename: str) -> dict[str, list[str]]:
    """Return map rule_id -> list of messages. Empty map = pass (same view as before --json)."""
    hits: dict[str, list[str]] = {}
    for rec in lint_records(html, filename):
        hits.setdefault(str(rec["rule"]), []).append(str(rec["message"]))
    return hits


def mask_non_markup(html: str) -> str:
    """Blank out <style>/<script>/comments so a text scan only sees real markup.

    The deck's inlined runtime.js and the inlined base.css both document the canvas override as a
    literal `<div class="deck" data-w=".." data-h="..">` example. A naive scan matches that
    comment first, so a real 16:9 deck looks portrait — the exact trap that already broke
    deckCanvasSize and the editor's detectCanvas. Mask before scanning.
    """
    out = re.sub(r"<!--[\s\S]*?-->", "", html)
    out = re.sub(r"<style[\s\S]*?</style>", "", out, flags=re.I)
    out = re.sub(r"<script[\s\S]*?</script>", "", out, flags=re.I)
    return out

def advisories(html: str) -> list[str]:
    """Non-fatal composition notes. NEVER affects the exit code — only H1–H4 fail.

    A deck whose pages are all the same shape reads as generated even when every hard rule passes,
    and that is the failure mode users actually complain about. These notes say it out loud.
    Guidance, not a gate: see SKILL.md §Composition.
    """
    markup = mask_non_markup(html)
    slides = extract_slides(markup)

    # Scope check, independent of page count: this skill makes slide decks, so the canvas must stay
    # 16:9 at 1920×1080. `data-w`/`data-h` on `.deck` is how a deck silently becomes a portrait
    # 小红书/海报 page — a real session shipped a 3:4 deck to a user who asked for slides.
    notes: list[str] = []
    deck_tag = re.search(r'<div[^>]*\bclass="[^"]*\bdeck\b[^"]*"[^>]*>', markup, re.I)
    if deck_tag:
        tag = deck_tag.group(0)
        w = re.search(r'data-w="(\d+)"', tag)
        h = re.search(r'data-h="(\d+)"', tag)
        if (w and w.group(1) != '1920') or (h and h.group(1) != '1080'):
            notes.append(
                f'canvas is set to {w.group(1) if w else "?"}x{h.group(1) if h else "?"} — a slide deck is '
                f'16:9 1920x1080; portrait/poster output is outside this skill (remove data-w/data-h)'
            )

    if len(slides) < 3:
        return notes

    def shape(s: str) -> tuple[str, ...]:
        toks: list[str] = []
        for m in re.finditer(r'class="([^"]*)"', s):
            toks.extend(m.group(1).split())
        return tuple(sorted(toks))

    groups: dict[tuple[str, ...], list[int]] = {}
    for i, (slide_html, _start) in enumerate(slides, 1):
        sh = shape(slide_html)
        if sh:
            groups.setdefault(sh, []).append(i)
    for pages in groups.values():
        if len(pages) >= 2:
            notes.append(
                f"pages {', '.join(str(p) for p in pages)} share one identical layout signature "
                f"— repeating a layout is what makes a deck read as generated (one family per page)"
            )

    grid_pages = [i for i, (s, _) in enumerate(slides, 1) if re.search(r'class="grid g\d', s)]
    if len(grid_pages) >= 2:
        notes.append(
            f"equal-card grid on pages {', '.join(str(p) for p in grid_pages)} "
            f"— use it at most once per deck, and never on page 2"
        )

    kickers = [i for i, (s, _) in enumerate(slides, 1) if re.search(r'class="(kicker|eyebrow)"', s)]
    if len(kickers) == len(slides):
        notes.append("a kicker/eyebrow on every page — one or two per deck reads better")
    return notes


def _json_result(path: Path, html: str) -> dict[str, object]:
    records = lint_records(html, str(path))
    notes = [{"rule": "note", "severity": "minor", "description": n} for n in advisories(html)]
    issues = [
        {
            "rule": r["rule"],
            "severity": r["severity"],
            "slide": r["slide"],
            "anchor": {"offset": r["offset"], "excerpt": r["excerpt"]},
            "description": r["message"],
            "suggested_fix": r["suggested_fix"],
            "fix_class": r["fix_class"],
        }
        for r in records
    ]
    return {"file": str(path), "pass": not issues, "issues": issues, "notes": notes}

def main() -> None:
    reconfigure_stdio()
    ap = argparse.ArgumentParser(description="Lint an html-deck file against H1-H8 (fail-closed)")
    ap.add_argument("files", nargs="+", type=Path, help="HTML file(s) to lint")
    ap.add_argument("--limit", type=int, default=0, help="max files to report per rule (0=10)")
    ap.add_argument("--json", action="store_true",
                    help="machine-readable report: {file, pass, issues[{rule,severity,slide,anchor,description,suggested_fix,fix_class}], notes}")
    ap.add_argument("--fix-plan", action="store_true",
                    help="compact non-minor issue list for the next repair round (no notes)")
    args = ap.parse_args()

    if args.json:
        results = []
        for fp in args.files:
            if not fp.is_file():
                results.append({"file": str(fp), "pass": False, "issues": [{
                    "rule": "IO", "severity": "blocker", "slide": 0,
                    "anchor": {"offset": 0, "excerpt": "not a file"},
                    "description": f"SKIP {fp} (not a file)", "suggested_fix": "", "fix_class": "layout"}], "notes": []})
                continue
            results.append(_json_result(fp, parse_html(fp)))
        totals = {"files": len(results), "issues": 0, "blocker": 0, "major": 0, "minor": 0}
        for r in results:
            totals["issues"] += len(r["issues"])
            for issue in r["issues"]:
                totals[issue["severity"]] = int(totals[issue["severity"]]) + 1
            totals["minor"] += len(r["notes"])
        print(json.dumps({"files": results, "totals": totals}, ensure_ascii=False, indent=2))
        sys.exit(1 if totals["issues"] else 0)

    if args.fix_plan:
        plan: list[str] = []
        for fp in args.files:
            if not fp.is_file():
                plan.append(f"SKIP {fp} (not a file)")
                continue
            records = lint_records(parse_html(fp), str(fp))
            for r in records:
                if r["severity"] == "minor":
                    continue
                plan.append(f"[{r['rule']}:{r['severity']}] slide {r['slide']} - {r['excerpt']}")
                plan.append(f"    fix: {r['suggested_fix']}")
        if plan:
            print("\n".join(plan))
            print(f"--- fix plan: {sum(1 for line in plan if line.startswith('['))} issue(s)")
        else:
            print("fix plan: nothing to fix")
        sys.exit(1 if plan else 0)

    total_hits = 0
    for fp in args.files:
        if not fp.is_file():
            print(f"SKIP {fp} (not a file)", file=sys.stderr)
            continue
        html = parse_html(fp)
        hits = lint_file(html, str(fp))
        n = sum(len(v) for v in hits.values())
        total_hits += n
        notes = advisories(html)
        if not hits:
            print(f"PASS {fp}")
        else:
            print(f"FAIL {fp} ({n} hit(s))")
            for rule in RULE_ORDER:
                msgs = hits.get(rule)
                if not msgs:
                    continue
                limit = args.limit if args.limit else 10
                for msg in msgs[:limit]:
                    print(f"  [{rule}] {msg}")
                if len(msgs) > limit:
                    print(f"  [{rule}] … +{len(msgs)-limit} more")
        # Notes print for PASS files too: monotony and a portrait canvas are exactly the problems a
        # deck has when every H1-H7 rule passes, so gating them on failure hid them when they mattered.
        for _note in notes:
            print(f"  [note] {_note}")

    # Per-rule summary across all files
    # Re-compute summary counts
    summary: dict[str, int] = {r: 0 for r in RULE_ORDER}
    for fp in args.files:
        if not fp.is_file():
            continue
        html = parse_html(fp)
        hits = lint_file(html, str(fp))
        for k, msgs in hits.items():
            summary[k] += len(msgs)
    print("--- summary (per rule) ---")
    for r in ["H1", "H2", "H3a", "H3b", "H3c", "H3d", "H4", "H5"]:
        print(f"  {r}: {summary[r]}")
    for r in ["H6", "H7", "H8"]:
        if summary[r]:
            print(f"  {r}: {summary[r]}")
    print(f"total files: {len(args.files)}  total hits: {total_hits}")
    if summary["H6"] or summary["H7"] or summary["H8"]:
        print("(H1-H8 are the only failures; [note] lines are composition guidance)")
    else:
        print("(H1-H5 are the only failures; [note] lines are composition guidance)")

    sys.exit(1 if total_hits else 0)


if __name__ == "__main__":
    main()
