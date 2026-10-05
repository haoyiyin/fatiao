#!/usr/bin/env python3
"""Lint an html-deck HTML file against ONLY the HARD rules (H1–H8) and the quality gates (Q1–Q15).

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
  Q1  contrast: resolved text colour vs resolved background >=4.5:1 (>=3:1 at >=32px), gradients
      sampled at the worst stop; captions/chrome are exempt.
  Q2  type scale: body copy >=16px, captions >=12px (the theme's `--fs-body` may raise the body
      floor).
  Q3  diversity/density (decks of >=3 pages): no repeated or adjacent-twin layout family, at most
      one equal-card grid (never on page 2), <=2 kickers, neighbours must differ in density.
  Q4  content lint: empty filler words, an unsourced decimal growth figure, >=3 same-shape bullets,
      a topic-label title.
  Q5  CJK body line-height: a page with Chinese must set body copy line-height >= 1.5 (the
      declared, inherited value; an undeclared value cannot be proven and is allowed).
  Q6  CJK title tracking: a Chinese title below 48px must not be negatively tracked (>=48px
      display titles defer to H3b, which already caps them at -0.04em).
  Q7  CJK body stack: body copy on a page with Chinese must name a Chinese family, otherwise
      the OS picks the fallback and the theme's font choice is lost across platforms.
  Q8  CJK/Latin autospace: a >28px run that joins Chinese and Latin without a space needs
      `text-autospace: normal` (the design system sets it; this is the regression guard).
  Q9  uniform bullets: >=3 consecutive pages whose whole content is a bullet list with the same
      item count (the "every page is the same list" tell).
  Q10 density monotony: >=3 consecutive pages whose static richness differs by <10% at every step.
  Q11 eyebrow overuse: a page with >2 `.kicker/.eyebrow` labels, or a deck with more labels than
      pages (Q3 owns the <=2 page budget; this gate counts elements, so they never double-count).
  Q12 accent overuse: >3 elements on one page wearing the resolved `--accent` colour
      (the 60-30-10 rule as a per-page element budget; `<svg>` internals and captions are exempt).
  Q13 type levels: fewer than 3 distinct resolved font sizes on a page.
  Q14 grid conformance: an author margin/padding/gap value that is not on the 8pt grid
      {4,8,12,16,24,32,40,48,64,80,96,128,160} (the inlined design system is not judged).
  Q15 safe margin: an absolutely positioned text block whose edge lands inside the 1920x1080 safe
      margins (>=96px left/right, >=72px top, >=40px clear at the bottom).
  Q1-Q15 print under their own ids and never move the H totals (check_consistency derives the doc
  range from RULE_ORDER, which stays H1-H8). Q9-Q15 run only on an assembled deck (the inlined
  design system carries the `html-ppt ::` banner): a bare template's cascade and tokens are not
  resolvable, so it is left to check_consistency.py, exactly like Q8.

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
CSS_DECL_RE = re.compile(r"([A-Za-z0-9_-]+)\s*:\s*([^;{}]+)")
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

def css_class_rules(html: str, include_design_system: bool = False) -> list[dict[str, object]]:
    """CSS rules as {parsed, spec, decls, order, selector}, in source order.

    `include_design_system=True` also parses the inlined `html-ppt ::` block. H3/H4/H6 keep the
default (author rules only) because the shipped design system is deliberately exempt; the quality
gates need the design system's own class rules (`.kicker{color:var(--accent)}`) to compute an
element's real colour, so they opt in.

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
    blocks = STYLE_BLOCK_RE.findall(html) if include_design_system else author_style_blocks(html)
    for block in blocks:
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

def deck_variant(html: str) -> str:
    """The `data-variant` value on the deck canvas that wraps the slides (`""` when unset).

    Read from the real `<div class="deck">` that encloses the **first** slide, via the same
    open-element replay H7 uses, so a `data-variant` written on an unrelated element (or inside a
    comment / the stylesheet) is not mistaken for the canvas's own. The value and its spelling are
    kept as written; the selector matcher decodes entities itself.
    """
    slides = extract_slides(html)
    if not slides:
        return ""
    for tag, attrs in reversed(_open_ancestors(html, slides[0][1])):
        if tag == "div" and "deck" in _class_attr(attrs):
            return _parse_element_attrs(attrs).get("data-variant", "")
    return ""

def canvas_ancestors(variant: str = "") -> list[tuple[str, str]]:
    """The synthetic document ancestors above a parsed `<section>`, `data-variant` included.

    `_element_nodes` parses one `<section>`, so a selector written from the canvas outward
    (`.deck .b1{…}`, `[data-variant="editorial"] .lede{…}`) matches only when the real enclosing
    elements hang above it. The chain is `body > div.deck` exactly as before; the canvas's REAL
    `data-variant` (from `deck_variant`) is appended so attribute-selector rules resolve. A deck
    that declares no `data-variant` gets the bare ancestor, so no variant rule can match out of
    thin air (the fixed claim of the P4-bis delivery: the no-variant hit-set is byte-identical
    before/after).
    """
    attrs = 'class="deck"'
    if variant:
        quote = "'" if '"' in variant else '"'
        attrs += f" data-variant={quote}{variant}{quote}"
    return [("body", ""), ("div", attrs)]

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
# numbers reach the export in an editable table (a div-bar page that also ships a real table is
# exactly that shape), so an empty,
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
        # the numbers reach the export as an editable table, and the div bars are illustration (a
        # legacy div-bar page that also ships a real table is exactly this shape: table + div bars,
        # unmarked). The rule is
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
            # a meter list out: a meter list interleaves each percentage meter with its legend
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

# ---------------------------------------------------------------------------
# Quality gates (Q1-Q15): aesthetics and Chinese typography as checkable numbers.
#
# Same fail-closed contract as H1-H8, but a different question (is the page readable, and does it
# read as generated?), so they print under their own Q ids and never move the H1-H8 totals. They
# resolve declarations through the same anti-evasion machinery the H rules use (CSS escapes,
# HTML entities, !important, specificity, element-local `var()` chains): a gate reads the computed
# declaration, never a raw regex. Ceilings are documented in references/constraints.md.
# ---------------------------------------------------------------------------

QUALITY_RULE_ORDER = ["Q1", "Q2", "Q3", "Q4", "Q5", "Q6", "Q7", "Q8",
                      "Q9", "Q10", "Q11", "Q12", "Q13", "Q14", "Q15"]

# Roles that legitimately sit below body size (captions, chrome, chart labels). A gate that flagged
# these would punish every shipped template, so they are exempt from the body-size floor and from
# the contrast gate (which the spec scopes to body copy and headings).
_CAPTION_CLASSES = frozenset({
    "eyebrow", "kicker", "pill", "pill-accent", "dim", "dim2", "mono", "img-cap",
    "img-tag", "deck-header", "deck-footer", "slide-number", "progress-bar", "badge",
    "tag", "label", "caption", "meta", "source", "unit", "axis", "legend", "tick",
    "footnote", "note", "small", "chip", "hint", "timestamp", "date", "author",
    "cite", "ref", "index", "num", "step-number", "card-label", "kbd", "code",
    "quote-mark", "watermark",
})
_CAPTION_TAGS = frozenset({"small", "sub", "sup", "code", "pre", "kbd", "samp", "time",
                           "footer", "figcaption"})
_CAPTION_ANCESTORS = frozenset({"figure", "table", "svg", "pre", "code", "figcaption",
                                "blockquote"})
_CAPTION_SLOTS = frozenset({"source", "caption", "label", "eyebrow", "kicker", "unit",
                            "axis", "legend", "note", "meta", "footnote", "tick",
                            "card-label", "support"})
_DECORATIVE_CLASSES = frozenset({"decorative", "watermark", "bg-number", "bg-num", "ghost"})
# A rule that styles a generated `::before`/`::after` box is not the element's own box: the H3/H4
# anti-evasion contract deliberately reads it as "the element still owns these declarations", but a
# `background`/`color` in `.slide::before` paints a pseudo-element, and counting it as the element's
# background produced a false Q1 on the news-broadcast theme (`.slide::before{background:var(--accent)}`).
_PSEUDO_ELEMENT_RE = re.compile(
    r"::?(?:before|after|marker|placeholder|selection|first-line|first-letter|backdrop|"
    r"file-selector-button|cue)\b", re.I)


def _targets_pseudo_element(rule: dict[str, object]) -> bool:
    return bool(_PSEUDO_ELEMENT_RE.search(str(rule.get("selector", ""))))

NAMED_COLORS: dict[str, tuple[float, float, float, float]] = {
    "white": (255.0, 255.0, 255.0, 1.0),
    "black": (0.0, 0.0, 0.0, 1.0),
    "red": (255.0, 0.0, 0.0, 1.0),
    "green": (0.0, 128.0, 0.0, 1.0),
    "blue": (0.0, 0.0, 255.0, 1.0),
    "gray": (128.0, 128.0, 128.0, 1.0),
    "grey": (128.0, 128.0, 128.0, 1.0),
}


def _all_custom_properties(html: str) -> dict[str, str]:
    """Every custom property in the document (design system included); later declarations win.

    H4/H6 deliberately ignore the inlined design-system block (its rules are the shipped system's
    own), but the quality gates need the theme's real token values, so this reader keeps every
    `<style>` block in source order: the theme's `:root{}` lands after base.css and wins, exactly
    as in the browser.
    """
    custom: dict[str, str] = {}
    masked = re.sub(r"<script[\s\S]*?</script>", lambda m: " " * len(m.group(0)), html, flags=re.I)
    for body in STYLE_BLOCK_RE.findall(masked):
        for name, value in css_declarations(CSS_COMMENT_RE.sub(" ", body)).items():
            if name.startswith("--"):
                custom[name] = value
    for m in STYLE_ATTR_RE.finditer(masked):
        for name, value in css_declarations(unescape(_attr_value(m))).items():
            if name.startswith("--"):
                custom[name] = value
    return custom


def _parse_css_color(value: str | None, custom: dict[str, str], depth: int = 0
                     ) -> tuple[float, float, float, float] | None:
    """`#rgb/#rrggbb/#rrggbbaa`, `rgb()/rgba()`, a small named set and `var()` chains.

    Returns None for everything it cannot resolve (`color-mix()`, `currentColor`, an unresolvable
    `var()`): a value the gate cannot prove is never used to fail a page (the same fail-open rule
    H6 uses for unknown variables).
    """
    if value is None or depth > 4:
        return None
    v = _strip_important(value).strip()
    if not v:
        return None
    low = v.lower()
    if low == "transparent":
        return (0.0, 0.0, 0.0, 0.0)
    if low in ("currentcolor", "inherit", "initial", "unset", "revert", "auto"):
        return None
    m = re.fullmatch(r"var\(\s*(--[A-Za-z][\w-]*)\s*(?:,\s*([\s\S]*))?\)", v)
    if m:
        inner = custom.get(m.group(1).lower())
        if inner is None:
            inner = (m.group(2) or "").strip() or None
        return _parse_css_color(inner, custom, depth + 1) if inner else None
    if low in NAMED_COLORS:
        return NAMED_COLORS[low]
    m = re.fullmatch(r"#([0-9a-fA-F]{3,8})", v)
    if m:
        h = m.group(1)
        if len(h) == 3:
            h = "".join(ch * 2 for ch in h)
        if len(h) == 6:
            return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), 1.0)
        if len(h) == 8:
            return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16),
                    int(h[6:8], 16) / 255.0)
        return None
    m = re.fullmatch(
        r"rgba?\(\s*([0-9.]+)\s*[ ,/]\s*([0-9.]+)\s*[ ,/]\s*([0-9.]+)"
        r"(?:\s*[ ,/]\s*([0-9.]+%?))?\s*\)", v)
    if m:
        vals = [float(m.group(i)) for i in (1, 2, 3)]
        raw_alpha = m.group(4)
        if raw_alpha is None:
            alpha = 1.0
        elif raw_alpha.endswith("%"):
            alpha = float(raw_alpha[:-1]) / 100.0
        else:
            alpha = float(raw_alpha)
        return (vals[0], vals[1], vals[2], max(0.0, min(1.0, alpha)))
    return None


def _gradient_colors(value: str | None, custom: dict[str, str]
                     ) -> list[tuple[float, float, float, float]]:
    """The worst-case colour stops of a gradient background (spec: sample the worst point)."""
    if not value or "gradient(" not in value.lower():
        return []
    out: list[tuple[float, float, float, float]] = []
    for m in re.finditer(r"#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|var\(\s*--[A-Za-z][\w-]*\s*\)",
                         value):
        c = _parse_css_color(m.group(0), custom)
        if c is not None and c[3] > 0:
            out.append(c)
    return out


def _composite(fg: tuple[float, float, float, float],
               bg: tuple[float, float, float, float]) -> tuple[float, float, float, float]:
    a = fg[3]
    return (fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a),
            fg[2] * a + bg[2] * (1 - a), 1.0)


def _luminance(c: tuple[float, float, float, float]) -> float:
    def channel(x: float) -> float:
        x = x / 255.0
        return x / 12.92 if x <= 0.03928 else ((x + 0.055) / 1.055) ** 2.4
    return 0.2126 * channel(c[0]) + 0.7152 * channel(c[1]) + 0.0722 * channel(c[2])


def _contrast(a: tuple[float, float, float, float],
              b: tuple[float, float, float, float]) -> float:
    la, lb = _luminance(a), _luminance(b)
    hi, lo = max(la, lb), min(la, lb)
    return (hi + 0.05) / (lo + 0.05)


def _hex_color(c: tuple[float, float, float, float]) -> str:
    return "#%02x%02x%02x" % (int(round(c[0])), int(round(c[1])), int(round(c[2])))


def _iter_nodes(node: dict[str, object]):
    yield node
    for child in node["children"]:  # type: ignore[union-attr]
        yield from _iter_nodes(child)  # type: ignore[arg-type]


def _text_leaf(node: dict[str, object]) -> bool:
    if not _has_text(node):
        return False
    return not any(_has_text(child) for child in node["children"])  # type: ignore[union-attr]


def _is_caption(node: dict[str, object]) -> bool:
    """True for a role the spec does not test (captions, chrome, chart labels)."""
    if set(node["class_list"]) & _CAPTION_CLASSES:  # type: ignore[arg-type]
        return True
    if str(node["tag"]).lower() in _CAPTION_TAGS:
        return True
    slot = str(node["attrs_map"].get("data-slot", "")).lower()  # type: ignore[union-attr]
    if slot in _CAPTION_SLOTS:
        return True
    cur = node["parent"]
    while cur is not None:
        if str(cur["tag"]).lower() in _CAPTION_ANCESTORS:  # type: ignore[union-attr]
            return True
        cur = cur["parent"]  # type: ignore[union-attr]
    return False


def _is_decorative(node: dict[str, object], merged: dict[str, tuple[str, str]]) -> bool:
    if set(node["class_list"]) & _DECORATIVE_CLASSES:  # type: ignore[arg-type]
        return True
    attrs = node["attrs_map"]  # type: ignore[assignment]
    if "data-decorative" in attrs or str(attrs.get("aria-hidden", "")).lower() == "true":  # type: ignore[union-attr]
        return True
    opacity = merged.get("opacity", (None, None))[0]
    if opacity:
        try:
            if float(_strip_important(opacity)) <= 0.4:
                return True
        except ValueError:
            pass
    return False


def _decls_of(node: dict[str, object], rules: list[dict[str, object]],
              custom: dict[str, str]) -> dict[str, tuple[str, str]]:
    raw = _style_attr(str(node["attrs"]))
    inline = css_declarations(unescape(raw)) if raw else {}
    return _merged_declarations(node, rules, inline, custom, chains=True)


def _font_size_of(node: dict[str, object], rules: list[dict[str, object]],
                  custom: dict[str, str]) -> float | None:
    """Inherited font-size in px: walk up until a declaration resolves.

    `font-size` inherits, so a `<span style="color:var(--accent)">` inside a 72px heading is large
    text even though the span itself declares no size; reading only the element's own declarations
    treated it as body text and applied the 4.5:1 floor (a false positive the midcentury theme
    exposed).
    """
    cur = node
    while cur is not None:
        merged = _decls_of(cur, rules, custom)
        fs_val, _src = _type_values(merged, custom).get("font-size", (None, None))
        fs = _font_size_px(fs_val)
        if fs is not None:
            return fs
        cur = cur["parent"]  # type: ignore[assignment]
    return None


def _text_color_of(node: dict[str, object], rules: list[dict[str, object]],
                   custom: dict[str, str]) -> tuple[float, float, float, float] | None:
    """The inherited text colour, or None when it cannot be proven (gradient text)."""
    cur = node
    while cur is not None:
        merged = _decls_of(cur, rules, custom)
        fill = merged.get("-webkit-text-fill-color", (None, None))[0]
        if fill and str(fill).strip().lower() == "transparent":
            return None
        raw = merged.get("color", (None, None))[0]
        if raw:
            c = _parse_css_color(raw, custom)
            if c is not None:
                return c if c[3] > 0 else None
        cur = cur["parent"]  # type: ignore[assignment]
    return None


def _background_layers(node: dict[str, object], rules: list[dict[str, object]],
                       custom: dict[str, str]
                       ) -> list[list[tuple[float, float, float, float]]]:
    """Backgrounds from the element outward, stopping at the first opaque one."""
    layers: list[list[tuple[float, float, float, float]]] = []
    cur = node
    while cur is not None:
        merged = _decls_of(cur, rules, custom)
        bgimage = merged.get("background-image", (None, None))[0]
        bg = merged.get("background", (None, None))[0]
        bgcolor = merged.get("background-color", (None, None))[0]
        grad = None
        if bgimage and "gradient(" in str(bgimage).lower():
            grad = _gradient_colors(bgimage, custom)
        elif bg and "gradient(" in str(bg).lower():
            grad = _gradient_colors(bg, custom)
        solid = None
        for cand in (bgcolor, bg):
            if cand:
                parsed = _parse_css_color(cand, custom)
                if parsed is not None:
                    solid = parsed
                    break
        if grad:
            layers.append(grad)
            if all(stop[3] >= 0.999 for stop in grad):
                return layers
        elif solid is not None:
            layers.append([solid])
            if solid[3] >= 0.999:
                return layers
        cur = cur["parent"]  # type: ignore[assignment]
    return layers


def _background_options(node: dict[str, object], rules: list[dict[str, object]],
                        custom: dict[str, str], fallback):
    layers = _background_layers(node, rules, custom)
    if not layers:
        return [fallback] if fallback else None
    if layers[-1][0][3] < 0.999:
        if fallback is None:
            return None
        layers.append([fallback])
    options = list(layers[-1])
    for top in reversed(layers[:-1]):
        combined = []
        for top_color in top:
            for base in options:
                combined.append(_composite(top_color, base))
        options = combined
    if any(opt[3] < 0.999 for opt in options):
        return None
    return options


def _contrast_findings(slides: list[tuple[str, int]], custom: dict[str, str],
                       rules: list[dict[str, object]], fallback,
                       variant: str = "") -> list[dict[str, object]]:
    out: list[dict[str, object]] = []
    for idx, (slide_html, slide_start) in enumerate(slides, 1):
        root = _element_nodes(slide_html, ancestors=canvas_ancestors(variant))
        seen: set[tuple] = set()
        for node in _iter_nodes(root):
            if str(node["tag"]).lower() in ("style", "script", "template"):
                continue
            if not _text_leaf(node):
                continue
            merged = _decls_of(node, rules, custom)
            if _is_caption(node) or _is_decorative(node, merged):
                continue
            fs = _font_size_of(node, rules, custom)
            fg = _text_color_of(node, rules, custom)
            if fg is None:
                continue
            bg_opts = _background_options(node, rules, custom, fallback)
            if not bg_opts:
                continue
            worst = min(_contrast(_composite(fg, bg), bg) for bg in bg_opts)
            need = 3.0 if (fs is not None and fs >= 32) else 4.5
            if worst + 1e-9 >= need:
                continue
            bg_worst = min(bg_opts, key=lambda bg: _contrast(_composite(fg, bg), bg))
            key = (round(worst, 2), _hex_color(fg), _hex_color(bg_worst), need)
            if key in seen:
                continue
            seen.add(key)
            fs_text = f"{fs:g}px" if fs is not None else "unknown size"
            kind = "large-text" if need < 4.5 else "body"
            out.append({
                "rule": "Q1", "slide": idx, "offset": slide_start + int(node["start"]),
                "excerpt": f"contrast {worst:.2f}:1 ({_hex_color(fg)} on {_hex_color(bg_worst)})",
                "message": (f"slide {idx}: {_hex_color(fg)} on {_hex_color(bg_worst)} is {worst:.2f}:1, "
                            f"below the {need:.1f}:1 {kind} floor (font-size {fs_text})"),
                "measured": {"ratio": round(worst, 2), "required": need,
                             "fg": _hex_color(fg), "bg": _hex_color(bg_worst),
                             "font_size": fs},
            })
    return out


def _type_findings(slides: list[tuple[str, int]], custom: dict[str, str],
                   rules: list[dict[str, object]], has_bg: bool,
                   variant: str = "") -> list[dict[str, object]]:
    out: list[dict[str, object]] = []
    scale: dict[str, float] = {}
    for name in ("--fs-display", "--fs-h1", "--fs-h2", "--fs-h3", "--fs-body", "--fs-caption"):
        raw = custom.get(name)
        if raw is None:
            continue
        resolved = _resolve_custom_prop(raw, custom) if "var(" in raw else raw
        px = _font_size_px(resolved)
        if px is not None:
            scale[name] = px
    if not has_bg and not scale:
        return out
    # Absolute floors from the spec (body >= 16px, captions >= 12px). The theme's `--fs-body` may
    # raise the body floor but never lower it; `--fs-caption` is reported in `measured` for the
    # theme's own reference, not used as the floor: the shipped scaffold uses 12px captions and the
    # spec's legibility floor is 12px.
    body_floor = max(16.0, scale.get("--fs-body", 16.0))
    caption_floor = 12.0
    for idx, (slide_html, slide_start) in enumerate(slides, 1):
        root = _element_nodes(slide_html, ancestors=canvas_ancestors(variant))
        seen: set[tuple] = set()
        for node in _iter_nodes(root):
            if str(node["tag"]).lower() in ("style", "script", "template"):
                continue
            if not _text_leaf(node):
                continue
            merged = _decls_of(node, rules, custom)
            fs_val, _src = _type_values(merged, custom).get("font-size", (None, None))
            fs = _font_size_px(fs_val) if fs_val else _font_size_of(node, rules, custom)
            if fs is None:
                continue
            caption = _is_caption(node)
            key = (round(fs, 2), "caption" if caption else "body")
            if key in seen:
                continue
            seen.add(key)
            offset = slide_start + int(node["start"])
            measured = {"font_size": fs, "role": "caption" if caption else "body",
                        "caption_floor": caption_floor, "body_floor": body_floor,
                        "scale": sorted(scale.values())}
            if fs < caption_floor - 0.01:
                out.append({
                    "rule": "Q2", "slide": idx, "offset": offset,
                    "excerpt": f"font-size {fs:g}px below caption floor {caption_floor:g}px",
                    "message": (f"slide {idx}: font-size {fs:g}px is below the {caption_floor:g}px "
                                f"caption floor (too small to read)"),
                    "measured": measured})
                continue
            if not caption and fs < body_floor - 0.01:
                out.append({
                    "rule": "Q2", "slide": idx, "offset": offset,
                    "excerpt": f"body copy {fs:g}px below body floor {body_floor:g}px",
                    "message": (f"slide {idx}: body copy at {fs:g}px is below the {body_floor:g}px "
                                f"body floor"),
                    "measured": measured})
                continue
    return out


def _node_text(node: dict[str, object]) -> str:
    """Visible text inside an element's own region (tags stripped, entities decoded)."""
    html = str(node["html"])
    start = int(node["open_end"])  # type: ignore[arg-type]
    end = int(node.get("close_start", len(html)))  # type: ignore[arg-type]
    text = re.sub(r"<[^>]+>", " ", html[start:end])
    return re.sub(r"\s+", " ", unescape(text)).strip()

# ---------------------------------------------------------------------------
# Q5-Q8: Chinese/Latin mixed typography (L4). They resolve the *inherited*
# declaration (font-size / line-height / letter-spacing / font-family /
# text-autospace) the way Chromium does, so a rule moved into an ancestor, a
# class, a `var()` chain or an `!important` is still the declaration the gate
# reads. A page without a single hanzi is never touched. The thresholds and
# their rationale live in references/typography.md.
# ---------------------------------------------------------------------------

_CJK_CHAR_RE = re.compile(r"[\u3400-\u9fff\uf900-\ufaff]")
# A hanzi directly touching a Latin letter or digit (no space / punctuation between).
_CJK_ADJACENT_RE = re.compile(
    r"[\u3400-\u9fff\uf900-\ufaff][A-Za-z0-9]|[A-Za-z0-9][\u3400-\u9fff\uf900-\ufaff]")
_HEADING_TAGS = frozenset({"h1", "h2", "h3", "h4", "h5", "h6"})
_HEADING_CLASSES = frozenset({
    "h1", "h2", "h3", "h4", "title", "display", "hero", "headline", "stat",
    "bignum", "big-number", "bignumber", "metric", "kpi", "quote"})
# Families that actually carry Simplified/Traditional Chinese glyphs. A stack with
# none of them renders Chinese in whatever the OS happens to pick (PingFang SC on
# macOS, Microsoft YaHei on Windows), so the theme's font choice is not shipped.
_CJK_FAMILIES = frozenset({
    "noto sans sc", "noto serif sc", "noto sans cjk sc", "noto serif cjk sc",
    "source han sans sc", "source han serif sc", "source han sans tc",
    "pingfang sc", "pingfang tc", "hiragino sans gb", "hiragino sans tc",
    "microsoft yahei", "microsoft jhenghei", "simsun", "nsimsun", "songti sc",
    "heiti sc", "stheiti", "lihei pro", "wenquanyi micro hei", "sarasa gothic sc",
})
_CJK_BODY_MAX_PX = 32.0   # above this the copy is display text (Q1 uses the same boundary)
_CJK_TITLE_MAX_PX = 48.0  # display titles defer their tracking to H3b
_CJK_MIN_CHARS = 2        # one hanzi is a unit label, not a Chinese phrase
_CJK_DEFAULT_BODY_PX = 16.0  # the browser default / base.css --fs-body, when nothing declares one
_AUTOSPACE_OK = frozenset({"normal", "auto"})

def _inherited_decl(node: dict[str, object], rules: list[dict[str, object]],
                    custom: dict[str, str], prop: str) -> str | None:
    """The inherited value of `prop` from the element outward, or None when undeclared.

    `font-size` already has `_font_size_of`; line-height / font-family / text-autospace all
    inherit too, so Q5/Q7/Q8 need the same walk or a value declared on `.slide`/`body`
    would read as absent and the gate would silently pass.
    """
    cur: dict[str, object] | None = node
    while cur is not None:
        merged = _decls_of(cur, rules, custom)
        if prop in merged:
            value = merged[prop][0]
            if value and "var(" in value:
                # The declaration may be `line-height:var(--lh-body)`: resolve it or the
                # gate reads a token it cannot parse and silently passes (fail-open hole).
                resolved = _resolve_custom_prop(value, custom)
                if resolved is not None:
                    return resolved
            return value
        cur = cur["parent"]  # type: ignore[assignment]
    return None

def _resolved_families(value: str | None, custom: dict[str, str]) -> list[str] | None:
    """The family names of a font stack with `var(--…)` resolved, or None when unprovable."""
    if not value:
        return None
    if "var(" in value:
        resolved = _resolve_custom_prop(value, custom)
        if resolved is None:
            return None  # an unresolvable theme token: cannot prove the stack wrong
        value = resolved
    return [t.strip().strip("\"'").lower() for t in _split_families(value) if t.strip()]

def _letter_spacing_em(raw: str | None, fs: float | None) -> float | None:
    """letter-spacing normalised to em (px values divide by the font size)."""
    if not raw:
        return None
    token = (_strip_important(raw).strip().rstrip(";").split() or [""])[0]
    m = EM_RE.match(token)
    if m:
        return float(m.group(1))
    m = PX_RE.match(token)
    if m:
        return float(m.group(1)) / fs if fs else None
    return None

def _is_heading_text(node: dict[str, object], fs: float | None) -> bool:
    """True for a heading / display run: Q5/Q7 own body copy; Q6 owns small titles."""
    if str(node["tag"]).lower() in _HEADING_TAGS:
        return True
    if set(node["class_list"]) & _HEADING_CLASSES:  # type: ignore[arg-type]
        return True
    return fs is not None and fs >= _CJK_BODY_MAX_PX

def _cjk_findings(slides: list[tuple[str, int]], custom: dict[str, str],
                  rules: list[dict[str, object]], author_rules: list[dict[str, object]],
                  html: str, variant: str = "") -> list[dict[str, object]]:
    """Q5-Q8 in one pass over the pages that contain Chinese."""
    out: list[dict[str, object]] = []
    # Q8 only fires on an assembled deck (the inlined design system carries the banner):
    # a bare template links base.css instead, so its cascade is not resolvable and the
    # autospace declaration cannot be seen. See references/typography.md.
    assembled = DESIGN_SYSTEM_BANNER in html
    for idx, (slide_html, slide_start) in enumerate(slides, 1):
        root = _element_nodes(slide_html, ancestors=canvas_ancestors(variant))
        seen: set[tuple] = set()
        for node in _iter_nodes(root):
            tag = str(node["tag"]).lower()
            if tag in VOID_HTML_TAGS or tag in ("style", "script", "template"):
                continue
            if not _text_leaf(node):
                continue
            text = _node_text(node)
            if not _CJK_CHAR_RE.search(text):
                continue
            merged = _decls_of(node, rules, custom)
            if _is_caption(node) or _is_decorative(node, merged):
                continue
            fs = _font_size_of(node, rules, custom)
            heading = _is_heading_text(node, fs)
            cjk_count = len(_CJK_CHAR_RE.findall(text))
            offset = slide_start + int(node["start"])
            fs_text = f"{fs:g}px" if fs is not None else "unknown size"

            # Q5: Chinese body line-height. Only a *declared* value can be proven; when it
            # inherits from body (1.6 by default) the walk finds it. `line-height:normal`
            # resolves to None and is allowed (fail-open, like the contrast gate).
            if not heading:
                lh_raw = _inherited_decl(node, rules, custom, "line-height")
                # A `px`/`%` line-height needs the font size to become a ratio; when the page
                # declares none, fall back to the 16px body default instead of dropping the check.
                lh = _line_height_ratio(lh_raw, fs if fs is not None else _CJK_DEFAULT_BODY_PX)
                if lh is not None and lh < 1.5 - 1e-9:
                    key = ("Q5", round(lh, 3))
                    if key not in seen:
                        seen.add(key)
                        out.append({
                            "rule": "Q5", "slide": idx, "offset": offset,
                            "excerpt": f"Chinese body line-height {lh:g} below 1.5",
                            "message": (f"slide {idx}: Chinese body copy at {fs_text} has line-height "
                                        f"{lh:g} - below the 1.5 floor (Chinese needs looser leading "
                                        f"than Latin)"),
                            "measured": {"line_height": round(lh, 3), "required": 1.5,
                                         "font_size": fs, "role": "body"}})

            # Q6: a Chinese title must not be negatively tracked. Display titles (>=48px) are
            # left to H3b, which already rejects tracking tighter than -0.04em; the shipped
            # catalog uses a mild -0.03em there. Only the deck's OWN rules count (the design
            # system's --tracking-display is what base.css resets for `lang="zh*"`).
            if heading and fs is not None and fs < _CJK_TITLE_MAX_PX and cjk_count >= _CJK_MIN_CHARS:
                inline = css_declarations(unescape(_style_attr(str(node["attrs"]))))
                own = _merged_declarations(node, author_rules, inline, custom, chains=True)
                ls_raw = _type_values(own, custom).get("letter-spacing", (None, None))[0]
                em = _letter_spacing_em(ls_raw, fs)
                if em is not None and em < -1e-9:
                    key = ("Q6", round(em, 4))
                    if key not in seen:
                        seen.add(key)
                        out.append({
                            "rule": "Q6", "slide": idx, "offset": offset,
                            "excerpt": f"Chinese title letter-spacing {em:g}em (negative)",
                            "message": (f"slide {idx}: Chinese title at {fs_text} is tracked at "
                                        f"{em:g}em - negative tracking collides hanzi; reset it to 0 "
                                        f"(--tracking-display-cjk) and tighten Latin only"),
                            "measured": {"em": round(em, 4), "font_size": fs, "role": "title"}})

            # Q7: body copy must name a Chinese family. A Latin-only stack (Inter, Arial, ...)
            # drops hanzi to an OS fallback; the theme's face is then not what ships.
            if not heading:
                fam = _inherited_decl(node, rules, custom, "font-family")
                fams = _resolved_families(fam, custom)
                if fams is not None and not (set(fams) & _CJK_FAMILIES):
                    key = ("Q7", tuple(sorted(fams)))
                    if key not in seen:
                        seen.add(key)
                        label = ", ".join(fams[:3])
                        out.append({
                            "rule": "Q7", "slide": idx, "offset": offset,
                            "excerpt": f"Chinese body stack has no Chinese family: {label}",
                            "message": (f"slide {idx}: the body stack ({label}) names no Chinese family, "
                                        f"so hanzi falls back to whatever the OS picks - add "
                                        f"'Noto Sans SC' (var(--font-body) already carries it)"),
                            "measured": {"families": fams, "role": "body"}})

            # Q8: mixed CJK/Latin at display size needs text-autospace. The design system sets
            # `text-autospace:normal` on body; this catches a regression or an explicit
            # `no-autospace` override on the mixed run.
            if assembled and fs is not None and fs > 28 and _CJK_ADJACENT_RE.search(text):
                ta_raw = _inherited_decl(node, rules, custom, "text-autospace")
                ta_val = _strip_important(ta_raw).strip().lower() if ta_raw else None
                if ta_val not in _AUTOSPACE_OK:
                    key = ("Q8", ta_val)
                    if key not in seen:
                        seen.add(key)
                        shown = ta_val or "not declared"
                        out.append({
                            "rule": "Q8", "slide": idx, "offset": offset,
                            "excerpt": f"mixed CJK/Latin at {fs_text} without CJK/Latin autospacing ({shown})",
                            "message": (f"slide {idx}: a {fs_text} run joins Chinese and Latin with no gap "
                                        f"and text-autospace is {shown} - keep the design system's "
                                        f"text-autospace:normal (or space the two scripts explicitly)"),
                            "measured": {"font_size": fs, "text_autospace": ta_val,
                                         "required": "normal"}})
    return out

def _family_of(slide_html: str) -> str:
    m = re.search(r'data-family\s*=\s*(["\'])(.*?)\1', slide_html, re.I | re.S)
    if m:
        return "family:" + unescape(m.group(2)).strip()
    toks: set[str] = set()
    for cm in CLASS_ATTR_RE.finditer(slide_html):
        toks.update(_class_names(_attr_value(cm)))
    return "sig:" + ",".join(sorted(toks))


def _equal_card_grid(slide_html: str) -> bool:
    """A `.grid.gN` laid out over equal `.card` tiles (the spec's anti-pattern).

    A grid of anything else (icons, images, stats) is not the "three identical cards" tell, so the
    gate needs both a grid and a card in the page; that keeps the shipped catalog from firing on a
    plain `grid g4` of tiles.
    """
    has_grid = False
    for m in CLASS_ATTR_RE.finditer(slide_html):
        classes = set(_class_names(_attr_value(m)))
        if "grid" in classes and (classes & {"g2", "g3", "g4"}):
            has_grid = True
            break
    if not has_grid:
        return False
    return any(_has_class(slide_html, name)
               for name in ("card", "card-soft", "card-outline", "card-accent"))


def _density(slide_html: str) -> tuple[int, int]:
    blocks = len(ANY_TAG_RE.findall(slide_html))
    lines = (len(re.findall(r"<br\b", slide_html, re.I))
             + len(re.findall(r">[^<>]+<", slide_html)))
    return (blocks, lines)


def _static_richness(slide_html: str) -> int:
    """Static visual-event estimate per page (text runs + svg/img marks + cards/pills).

    The rendered richness (`review render`) is authoritative; this is the cheap static reading that
    rides `lint --json` so an agent can see a page is all-text or all-cards without a browser.
    """
    runs = len(re.findall(r">[^<>]+<", slide_html))
    marks = len(re.findall(r"<(?:svg|rect|circle|path|polyline|line|img|figure)\b", slide_html, re.I))
    cards = sum(1 for m in CLASS_ATTR_RE.finditer(slide_html)
                if set(_class_names(_attr_value(m)))
                & {"card", "card-soft", "card-outline", "card-accent", "pill", "pill-accent"})
    return runs + marks + cards


def _diversity_findings(slides: list[tuple[str, int]]) -> list[dict[str, object]]:
    out: list[dict[str, object]] = []
    if len(slides) < 3:
        return out
    fams = [_family_of(s) for s, _ in slides]
    by_family: dict[str, list[int]] = {}
    for i, fam in enumerate(fams, 1):
        by_family.setdefault(fam, []).append(i)
    for fam, pages in by_family.items():
        if len(pages) > 1:
            label = fam.split(":", 1)[1] or fam
            out.append({
                "rule": "Q3", "slide": pages[1], "offset": 0,
                "excerpt": f"pages {','.join(str(p) for p in pages)} share family {label}",
                "message": (f"pages {', '.join(str(p) for p in pages)} share one layout family "
                            f"({label}) - one family per page, no repeats"),
                "measured": {"family": label, "pages": pages}})
    for i in range(1, len(fams)):
        if fams[i] == fams[i - 1]:
            label = fams[i].split(":", 1)[1] or fams[i]
            out.append({
                "rule": "Q3", "slide": i + 1, "offset": 0,
                "excerpt": f"pages {i} and {i + 1} are the same family ({label})",
                "message": (f"pages {i} and {i + 1} are adjacent and share one layout family "
                            f"({label}) - rotate families so neighbours differ"),
                "measured": {"family": label, "pages": [i, i + 1]}})
    grids = [i for i, (s, _) in enumerate(slides, 1) if _equal_card_grid(s)]
    if len(grids) > 1:
        out.append({
            "rule": "Q3", "slide": grids[1], "offset": 0,
            "excerpt": f"equal-card grid on pages {','.join(str(p) for p in grids)}",
            "message": (f"equal-card grid used on pages {', '.join(str(p) for p in grids)} - "
                        f"at most once per deck"),
            "measured": {"pages": grids, "budget": 1}})
    if 2 in grids:
        out.append({
            "rule": "Q3", "slide": 2, "offset": 0,
            "excerpt": "equal-card grid on page 2",
            "message": "an equal-card grid on page 2 is the classic generated-deck tell - move it later or drop it",
            "measured": {"page": 2}})
    kickers = [i for i, (s, _) in enumerate(slides, 1)
               if _has_class(s, "kicker") or _has_class(s, "eyebrow")]
    if len(kickers) > 2:
        out.append({
            "rule": "Q3", "slide": kickers[2], "offset": 0,
            "excerpt": f"kicker/eyebrow on pages {','.join(str(p) for p in kickers)}",
            "message": (f"kicker/eyebrow on pages {', '.join(str(p) for p in kickers)} - "
                        f"budget is 2 per deck"),
            "measured": {"pages": kickers, "budget": 2}})
    density = [_density(s) for s, _ in slides]
    for i in range(1, len(density)):
        if density[i] == density[i - 1]:
            out.append({
                "rule": "Q3", "slide": i + 1, "offset": 0,
                "excerpt": f"pages {i} and {i + 1} have identical density {density[i]}",
                "message": (f"pages {i} and {i + 1} have identical density (blocks={density[i][0]}, "
                            f"text runs={density[i][1]}) - vary the rhythm between neighbours"),
                "measured": {"density": list(density[i]), "pages": [i, i + 1]}})
    return out


_AI_FILLER = ("赋能", "抓手", "闭环", "全方位", "颗粒度", "拉通", "势能", "组合拳",
              "底层逻辑", "顶层设计", "降本增效", "提质增效", "形成合力", "多点开花")
_SOURCE_HINT = re.compile(r"来源|source|出处|引用|样本|数据|n\s*=|据\s")
# A decimal percentage only reads as "fake precision" when it is attached to a change claim (the
# spec's example is "增长 37.2%"); a KPI cell, a chart label or a target value is real data and
# must not be flagged (the rule is deliberately narrow: miss rather than misfire).
_FAKE_GROWTH = re.compile(r"(?:增长|提升|提高|上升|上涨|增加|下降|降低|减少|下跌|涨幅|增幅)[^。；;，,]{0,12}"
                          r"\d+\.\d+\s*%|\d+\.\d+\s*%[^。；;，,]{0,12}"
                          r"(?:的增长|的提升|的上升|的下降)")


def _visible_text(slide_html: str) -> str:
    s = re.sub(r"<style[\s\S]*?</style>|<script[\s\S]*?</script>", " ", slide_html, flags=re.I)
    s = re.sub(r"<!--[\s\S]*?-->", " ", s)
    s = re.sub(r"<[^>]+>", " ", s)
    return re.sub(r"\s+", " ", unescape(s)).strip()


def _content_findings(slides: list[tuple[str, int]]) -> list[dict[str, object]]:
    out: list[dict[str, object]] = []
    for idx, (slide_html, slide_start) in enumerate(slides, 1):
        text = _visible_text(slide_html)
        for word in _AI_FILLER:
            if word in text:
                out.append({
                    "rule": "Q4", "slide": idx, "offset": slide_start,
                    "excerpt": f'empty filler word "{word}"',
                    "message": (f'slide {idx}: empty filler word "{word}" - say the concrete '
                                f'claim instead'),
                    "measured": {"word": word}})
        if _FAKE_GROWTH.search(text) and not _SOURCE_HINT.search(text):
            out.append({
                "rule": "Q4", "slide": idx, "offset": slide_start,
                "excerpt": "precise percentage without a source",
                "message": (f"slide {idx}: a percentage with a decimal point but no source on the "
                            f"page - rounded numbers or a named source read as data, not decoration"),
                "measured": {"pattern": "decimal_percent_no_source"}})
        for ul in re.finditer(r"<(ul|ol)\b[\s\S]*?</\1>", slide_html, re.I):
            items = [unescape(re.sub(r"<[^>]+>", "", li)).strip()
                     for li in re.findall(r"<li\b[\s\S]*?</li>", ul.group(0), re.I)]
            if len(items) >= 3 and len({len(x) for x in items}) == 1 \
                    and len(items[0]) >= 6 and len({x[:1] for x in items}) == 1:
                out.append({
                    "rule": "Q4", "slide": idx, "offset": slide_start,
                    "excerpt": f"{len(items)} bullets share length and opening",
                    "message": (f"slide {idx}: {len(items)} consecutive bullets share the same length "
                                f"and opening character - a templated list, vary the shape"),
                    "measured": {"count": len(items)}})
        for m in re.finditer(r"<(h[1-4])\b[^>]*>([^<]{1,40})</\1>", slide_html, re.I):
            title = re.sub(r"\s+", "", unescape(m.group(2)))
            if re.fullmatch(r"(关于|有关).{1,24}", title) or (
                    re.search(r"(介绍|概述|简介|说明)$", title) and len(title) <= 16):
                out.append({
                    "rule": "Q4", "slide": idx, "offset": slide_start + m.start(),
                    "excerpt": f'topic-label title "{title}"',
                    "message": (f'slide {idx}: the title "{title}" is a topic label - write the '
                                f'claim the page makes'),
                    "measured": {"title": title}})
    return out

# ---------------------------------------------------------------------------
# Q9-Q15: the "AI-tell" numeric gates.
#
# Thresholds are the ones measured for the fixed 1920x1080 canvas in wsC (8pt grid,
# safe margins, the 60-30-10 accent budget, >=3 type levels), and the rule names are the
# SlideSpeak family wsB lists (uniform-bullets / density-monotony / eyebrow-overuse).
# Each gate answers "does this page read as generated?" with a number, and every hit
# carries that number in `measured` so a false positive is visible without re-deriving
# it by hand.
#
# They run on a generated deck, not on the skill's own `templates/` catalog. A bare
# template links `assets/base.css` instead of inlining it, so its real cascade and its
# colour tokens are not resolvable here (the same reason Q8 stays quiet on a bare
# template), and the catalog's own accounting belongs to `check_consistency.py`. A
# generated deck is always assembled, so the gates run exactly where they matter.
# ---------------------------------------------------------------------------

# 8pt grid (wsC 3.1: Carbon / Radix spacing tokens). 0 is always allowed; 1-2px optical
# corrections are not in the set but are only reachable through a border/stroke, which
# this gate never reads (it reads margin/padding/gap only).
GRID_8PT = frozenset({4, 8, 12, 16, 24, 32, 40, 48, 64, 80, 96, 128, 160})
_SPACE_PROPS = (
    "margin", "margin-top", "margin-right", "margin-bottom", "margin-left",
    "margin-block", "margin-block-start", "margin-block-end",
    "margin-inline", "margin-inline-start", "margin-inline-end",
    "padding", "padding-top", "padding-right", "padding-bottom", "padding-left",
    "padding-block", "padding-block-start", "padding-block-end",
    "padding-inline", "padding-inline-start", "padding-inline-end",
    "gap", "row-gap", "column-gap",
)
# One length token: the sign/decimals are kept, and the reader works off resolved values
# rather than a name-only regex, so it never skips a custom property whose name carries a
# digit (`--text-1`, `--fs-h1`, `--accent-2` - a trap this repo has hit before).
_PX_TOKEN_RE = re.compile(r"(?<![\w.%-])(-?\d+(?:\.\d+)?)(px|rem)\b", re.I)
# A value carrying any of these is not one grid number, so it is skipped, not guessed.
_UNPROVABLE_LENGTH = ("auto", "calc(", "%", "var(", "fit-content", "min(", "max(", "clamp(")
_ACCENT_PROPS = ("background", "background-color", "color", "border-color",
                 "border-top-color", "border-right-color", "border-bottom-color",
                 "border-left-color", "fill", "stroke")
# Chart internals are not layout "accent elements": a coloured bar or dot inside an inline
# <svg> is one accent use, not a dozen.
_SVG_INTERNAL_TAGS = frozenset({"svg", "circle", "rect", "path", "line", "polyline",
                                "polygon", "ellipse", "g", "defs", "text", "tspan", "use"})
# Safe margins, fixed 1920x1080 (wsC 3.4). The `.slide` box already pads 72px/96px
# (assets/base.css), so an absolutely positioned text block adds its own offset on top of
# that padding; the bottom zone keeps 40px clear for the page number / source line.
SAFE_MARGIN_LEFT = 96.0
SAFE_MARGIN_TOP = 72.0
SAFE_MARGIN_RIGHT = 96.0
SAFE_MARGIN_BOTTOM = 40.0
_SLIDE_PAD_X = 96.0   # assets/base.css `.slide{padding:72px 96px}`
_SLIDE_PAD_Y = 72.0
_CANVAS_W, _CANVAS_H = 1920.0, 1080.0


def _px_tokens(value: str | None) -> list[float]:
    """The px magnitudes of a length value, or [] when it cannot be proven.

    `rem` converts at 16px (ROOT_FONT_PX). `auto` / `calc()` / `%` / an unresolved `var()`
    is not a single grid number, so it is skipped rather than guessed - the same fail-open
    contract the contrast gate uses for values it cannot resolve.
    """
    if not value:
        return []
    raw = _strip_important(value)
    if any(token in raw for token in _UNPROVABLE_LENGTH):
        return []
    out: list[float] = []
    for m in _PX_TOKEN_RE.finditer(raw):
        n = float(m.group(1))
        if m.group(2).lower() == "rem":
            n *= ROOT_FONT_PX
        out.append(n)
    return out


def _first_px(value: str | None) -> float | None:
    tokens = _px_tokens(value)
    return tokens[0] if tokens else None


def _content_nodes(root: dict[str, object]):
    for node in _iter_nodes(root):
        tag = str(node["tag"]).lower()
        if not tag or tag in ("style", "script", "template"):
            continue
        yield node


def _color_wears(value: str | None, target: tuple[float, float, float, float],
                 custom: dict[str, str]) -> bool:
    """True when a declaration value resolves to the target colour (gradient stops included)."""
    if not value:
        return False
    if "gradient(" in value.lower():
        colors = _gradient_colors(value, custom)
    else:
        c = _parse_css_color(value, custom)
        colors = [c] if c is not None else []
    for c in colors:
        if c[3] > 0 and all(abs(c[i] - target[i]) <= 1.0 for i in range(3)):
            return True
    return False


def _uniform_bullet_findings(slides: list[tuple[str, int]]) -> list[dict[str, object]]:
    """Q9: >=3 consecutive pages that are nothing but a bullet list of the same length.

    A page counts only when its whole visible content is `<ul>/<ol><li>` (no heading, no
    media, no stray text outside the list) - the tell is "every page is the same bulleted
    list", not a titled page that happens to use bullets.
    """
    out: list[dict[str, object]] = []
    pages: list[tuple[bool, int]] = []
    for slide_html, _start in slides:
        markup = re.sub(r"<style[\s\S]*?</style>|<script[\s\S]*?</script>|<!--[\s\S]*?-->",
                        " ", slide_html, flags=re.I)
        lists = re.findall(r"<(?:ul|ol)\b[\s\S]*?</(?:ul|ol)>", markup, re.I)
        without_lists = re.sub(r"<(?:ul|ol)\b[\s\S]*?</(?:ul|ol)>", "", markup, flags=re.I)
        has_media = bool(re.search(r"<(?:img|svg|figure|table|canvas|video)\b", markup, re.I))
        leftover = re.sub(r"<[^>]+>", " ", without_lists)
        leftover = unescape(leftover).strip()
        li_count = sum(len(re.findall(r"<li\b", block, re.I)) for block in lists)
        bullet_only = bool(lists) and not has_media and not leftover
        pages.append((bullet_only, li_count))
    i = 0
    while i < len(pages):
        if not pages[i][0]:
            i += 1
            continue
        j = i + 1
        while j < len(pages) and pages[j][0] and pages[j][1] == pages[i][1]:
            j += 1
        if j - i >= 3:
            run = list(range(i + 1, j + 1))
            out.append({
                "rule": "Q9", "slide": i + 1, "offset": 0,
                "excerpt": f"pages {','.join(str(p) for p in run)} are the same {pages[i][1]}-item bullet list",
                "message": (f"pages {', '.join(str(p) for p in run)} are each nothing but a "
                            f"{pages[i][1]}-item bullet list - the same shape repeated reads as "
                            f"generated; give the pages a diagram, a metric or a claim"),
                "measured": {"pages": run, "items": pages[i][1], "min_run": 3}})
        i = j
    return out


def _density_monotony_findings(slides: list[tuple[str, int]]) -> list[dict[str, object]]:
    """Q10: >=3 consecutive pages with no meaningful density step (<10% within the run).

    Density is the static richness estimate `lint --json` already exposes per page, so the
    number a hit reports here is the same one the metrics block prints.
    """
    out: list[dict[str, object]] = []
    values = [_static_richness(s) for s, _ in slides]
    i = 0
    while i < len(values) - 1:
        j = i + 1
        while j < len(values):
            hi = max(values[j - 1], values[j])
            diff = abs(values[j] - values[j - 1]) / hi if hi else 0.0
            if diff >= 0.10:
                break
            j += 1
        if j - i >= 3:
            run = list(range(i + 1, j + 1))
            spread = 0.0
            for k in range(i, j - 1):
                hi = max(values[k], values[k + 1])
                spread = max(spread, abs(values[k + 1] - values[k]) / hi if hi else 0.0)
            out.append({
                "rule": "Q10", "slide": i + 1, "offset": 0,
                "excerpt": f"pages {','.join(str(p) for p in run)} barely change density",
                "message": (f"pages {', '.join(str(p) for p in run)} have almost the same "
                            f"richness ({', '.join(str(values[k]) for k in range(i, j))}; "
                            f"max step {spread * 100:.0f}%) - vary the visual weight page to page"),
                "measured": {"pages": run, "richness": [values[k] for k in range(i, j)],
                             "max_spread_pct": round(spread * 100, 1), "threshold_pct": 10}})
        i = j
    return out


def _eyebrow_overuse_findings(slides: list[tuple[str, int]]) -> list[dict[str, object]]:
    """Q11: `.kicker/.eyebrow` element counts, not the Q3 page budget.

    Q3 already caps the number of *pages* carrying a kicker (<=2). Q11 answers the other
    question - a single page stacking several small labels (>2), or the deck carrying more
    labels in total than it has pages - so the two gates do not double-count.
    """
    out: list[dict[str, object]] = []
    per_page: list[int] = []
    for slide_html, _start in slides:
        n = 0
        for m in CLASS_ATTR_RE.finditer(slide_html):
            if set(_class_names(_attr_value(m))) & {"kicker", "eyebrow"}:
                n += 1
        per_page.append(n)
    for idx, n in enumerate(per_page, 1):
        if n > 2:
            out.append({
                "rule": "Q11", "slide": idx, "offset": 0,
                "excerpt": f"{n} kicker/eyebrow labels on one page",
                "message": (f"slide {idx} carries {n} kicker/eyebrow labels - at most 2 per page; "
                            f"one small label is a signal, several are decoration"),
                "measured": {"count": n, "per_page_budget": 2}})
    total = sum(per_page)
    if total > len(slides):
        out.append({
            "rule": "Q11", "slide": 1, "offset": 0,
            "excerpt": f"{total} kicker/eyebrow labels across {len(slides)} pages",
            "message": (f"the deck carries {total} kicker/eyebrow labels over {len(slides)} pages - "
                        f"more labels than pages; drop some so the pattern does not read as a template"),
            "measured": {"total": total, "pages": len(slides)}})
    return out


# Q12 reads the caption contract with `figure` removed: a plain `<figure>` used to be an
# implicit chart exemption (any accent wall could hide inside one). The chart exemption is now
# an explicit opt-in — a `data-chart` / `data-graphic` subtree — so Q1/Q2 keep the shipped
# caption contract while Q12 stops treating `<figure>` as a chart marker.
_CAPTION_ANCESTORS_Q12 = _CAPTION_ANCESTORS - frozenset({"figure"})

def _is_caption_q12(node: dict[str, object]) -> bool:
    """The caption exemption for Q12, minus the `<figure>` implicit chart exemption."""
    if set(node["class_list"]) & _CAPTION_CLASSES:  # type: ignore[arg-type]
        return True
    if str(node["tag"]).lower() in _CAPTION_TAGS:
        return True
    slot = str(node["attrs_map"].get("data-slot", "")).lower()  # type: ignore[union-attr]
    if slot in _CAPTION_SLOTS:
        return True
    cur = node["parent"]
    while cur is not None:
        if str(cur["tag"]).lower() in _CAPTION_ANCESTORS_Q12:  # type: ignore[union-attr]
            return True
        cur = cur["parent"]  # type: ignore[union-attr]
    return False

def _explicit_chart_root(node: dict[str, object]) -> dict[str, object] | None:
    """Nearest self-or-ancestor carrying the explicit `data-chart` / `data-graphic` opt-in."""
    cur: dict[str, object] | None = node
    while cur is not None:
        attrs = cur["attrs_map"]  # type: ignore[union-attr]
        if "data-chart" in attrs or "data-graphic" in attrs:  # type: ignore[operator]
            return cur
        cur = cur["parent"]  # type: ignore[assignment]
    return None

def _wears_accent(node: dict[str, object], rules: list[dict[str, object]],
                  custom: dict[str, str], accent: tuple[float, float, float, float]) -> bool:
    """True when the element's own declarations paint the resolved accent token."""
    merged = _decls_of(node, rules, custom)
    return any(_color_wears(merged.get(prop, (None, None))[0], accent, custom)
               for prop in _ACCENT_PROPS)

def _accent_overuse_findings(slides: list[tuple[str, int]], rules: list[dict[str, object]],
                             custom: dict[str, str],
                             variant: str = "") -> list[dict[str, object]]:
    """Q12: more than 3 accent units on a page (wsC 4.1).

    The accent is the resolved `--accent` token; a gradient stop counts. An explicit
    `data-chart` / `data-graphic` subtree is ONE accent unit no matter how many nodes (or inline
    `<svg>` internals) it paints: the opt-in is the only chart exemption, a bare `<figure>` is
    not one. Captions and decorative nodes are exempt, exactly as the contrast gate exempts
    them, except that `<figure>` no longer stands in for a chart marker.
    """
    out: list[dict[str, object]] = []
    accent = _parse_css_color(custom.get("--accent"), custom)
    if accent is None:
        return out
    for idx, (slide_html, _start) in enumerate(slides, 1):
        root = _element_nodes(slide_html, ancestors=canvas_ancestors(variant))
        count = 0
        counted_charts: set[int] = set()
        for node in _content_nodes(root):
            chart = _explicit_chart_root(node)
            if chart is not None:
                key = id(chart)
                if key in counted_charts:
                    continue
                counted_charts.add(key)
                if any(_wears_accent(n, rules, custom, accent) for n in _iter_nodes(chart)):
                    count += 1
                continue
            if str(node["tag"]).lower() in _SVG_INTERNAL_TAGS:
                continue
            merged = _decls_of(node, rules, custom)
            if _is_caption_q12(node) or _is_decorative(node, merged):
                continue
            if _wears_accent(node, rules, custom, accent):
                count += 1
        if count > 3:
            out.append({
                "rule": "Q12", "slide": idx, "offset": 0,
                "excerpt": f"{count} accent elements on one page",
                "message": (f"slide {idx} paints {count} elements with the accent colour - the "
                            f"60-30-10 rule keeps the accent to <=3 per page; keep it for the one "
                            f"thing that matters"),
                "measured": {"accent": _hex_color(accent), "count": count, "budget": 3}})
    return out


def _type_level_findings(slides: list[tuple[str, int]], rules: list[dict[str, object]],
                         custom: dict[str, str],
                         variant: str = "") -> list[dict[str, object]]:
    """Q13: fewer than 3 distinct font sizes on a page (wsC 2.2).

    Distinct resolved sizes of the page's text leaves. A two-level page (title + body) is
    the classic generated tell; the type scale wants display / subhead / body / caption. A
    page that declares no font-size of its own (every leaf inherits one value) is skipped: its
    type levels cannot be judged here - the same fail-open rule the contrast gate uses for an
    unresolvable colour.
    """
    out: list[dict[str, object]] = []
    for idx, (slide_html, _start) in enumerate(slides, 1):
        root = _element_nodes(slide_html, ancestors=canvas_ancestors(variant))
        sizes: set[float] = set()
        declared = 0
        for node in _content_nodes(root):
            if not _text_leaf(node):
                continue
            merged = _decls_of(node, rules, custom)
            fs_val, _src = _type_values(merged, custom).get("font-size", (None, None))
            own = bool(fs_val)
            fs = _font_size_px(fs_val) if fs_val else _font_size_of(node, rules, custom)
            if fs is not None:
                sizes.add(round(fs, 2))
            if own:
                declared += 1
        if declared and sizes and len(sizes) < 3:
            out.append({
                "rule": "Q13", "slide": idx, "offset": 0,
                "excerpt": f"only {len(sizes)} distinct font size(s) on the page",
                "message": (f"slide {idx} uses just {len(sizes)} distinct font size(s) "
                            f"({', '.join(f'{s:g}px' for s in sorted(sizes))}) - build a type scale "
                            f"with at least 3 levels (display / subhead / body)"),
                "measured": {"sizes": sorted(sizes), "count": len(sizes), "required": 3}})
    return out


def _grid_conformance_findings(slides: list[tuple[str, int]],
                               author_rules: list[dict[str, object]],
                               custom: dict[str, str],
                               variant: str = "") -> list[dict[str, object]]:
    """Q14: an author margin/padding/gap that is not on the 8pt grid (wsC 3.1).

    Only the deck's OWN spacing is read (inline styles + the author's `<style>` blocks);
    the inlined design system is excluded, so the gate judges the generated content, not
    `assets/base.css`. A value that is not a single provable length (auto/calc/%/var) is
    skipped rather than guessed.
    """
    out: list[dict[str, object]] = []
    allowed = sorted(GRID_8PT)
    for idx, (slide_html, _start) in enumerate(slides, 1):
        root = _element_nodes(slide_html, ancestors=canvas_ancestors(variant))
        offenders: list[dict[str, object]] = []
        for node in _content_nodes(root):
            inline = css_declarations(unescape(_style_attr(str(node["attrs"]))))
            merged = _merged_declarations(node, author_rules, inline, custom, chains=True)
            for prop in _SPACE_PROPS:
                value, src = merged.get(prop, (None, None))
                if not value:
                    continue
                for n in _px_tokens(value):
                    if n and n not in GRID_8PT:
                        offenders.append({"property": prop, "value": _strip_important(value),
                                          "px": n, "source": src})
        if offenders:
            sample = offenders[:6]
            shown = ", ".join(f"{o['property']}:{o['value']}" for o in sample)
            out.append({
                "rule": "Q14", "slide": idx, "offset": 0,
                "excerpt": f"{len(offenders)} off-grid spacing value(s): {shown}",
                "message": (f"slide {idx} sets {len(offenders)} margin/padding/gap value(s) off the "
                            f"8pt grid ({shown}) - snap them to {{4, 8, 12, 16, 24, 32, 40, 48, 64, "
                            f"80, 96, 128, 160}}"),
                "measured": {"count": len(offenders), "values": sample, "grid": allowed}})
    return out


def _offset_parent(node: dict[str, object], rules: list[dict[str, object]],
                   custom: dict[str, str]) -> dict[str, object] | None:
    """The nearest ancestor that establishes a containing block (position != static), or None.

    An absolutely positioned element resolves `top/left` against its nearest positioned ancestor,
    not against the slide, so Q15 must find that ancestor before it can turn an offset into a
    canvas coordinate. A node whose offset parent is an inner box (`.step`, a card, ...) is skipped:
    its pixels are relative to that box and the safe-margin maths would be wrong.
    """
    cur = node.get("parent")
    while cur is not None:
        tag = str(cur["tag"]).lower()
        if not tag:
            return None  # the synthetic root / document: no positioned box
        pos = str(_decls_of(cur, rules, custom).get("position", (None, None))[0]
                  or "").strip().lower()
        if pos in ("absolute", "relative", "fixed", "sticky"):
            return cur
        cur = cur.get("parent")
    return None


def _safe_margin_findings(slides: list[tuple[str, int]], rules: list[dict[str, object]],
                          custom: dict[str, str],
                          variant: str = "") -> list[dict[str, object]]:
    """Q15: an absolutely positioned text block enters the safe margin (wsC 3.4).

    `.slide{position:absolute;inset:0;padding:72px 96px}` is the containing block for a direct
    child, so the block's own offset is measured on top of that padding. Only a node whose offset
    parent *is* the slide is measured (an inner positioned box makes the maths wrong); pixels the
    gate cannot prove (percentage / auto / unresolved var) are not guessed, and a `::before`/
    `::after` rule is never read as the element's own box: the pseudo-element rules are filtered
    out of `rules` before this walk (see `_targets_pseudo_element`).
    """
    out: list[dict[str, object]] = []
    for idx, (slide_html, _start) in enumerate(slides, 1):
        root = _element_nodes(slide_html, ancestors=canvas_ancestors(variant))
        section = next((c for c in root["children"]  # type: ignore[arg-type]
                        if str(c["tag"]).lower() == "section"), None)
        if section is None:
            continue
        for node in _content_nodes(root):
            if node is section or not _text_leaf(node):
                continue
            if _offset_parent(node, rules, custom) is not section:
                continue
            merged = _decls_of(node, rules, custom)
            pos = str(merged.get("position", (None, None))[0] or "").strip().lower()
            if pos not in ("absolute", "fixed"):
                continue
            left = _first_px(merged.get("left", (None, None))[0])
            right = _first_px(merged.get("right", (None, None))[0])
            top = _first_px(merged.get("top", (None, None))[0])
            bottom = _first_px(merged.get("bottom", (None, None))[0])
            height = _first_px(merged.get("height", (None, None))[0])
            margin_left = _first_px(merged.get("margin-left", (None, None))[0]) or 0.0
            margin_top = _first_px(merged.get("margin-top", (None, None))[0]) or 0.0
            checks: list[tuple[str, float, float]] = []  # (axis, measured, required)
            if left is not None:
                checks.append(("left", _SLIDE_PAD_X + left + margin_left, SAFE_MARGIN_LEFT))
            elif right is not None:
                checks.append(("right", _SLIDE_PAD_X + right, SAFE_MARGIN_RIGHT))
            if top is not None:
                y = _SLIDE_PAD_Y + top + margin_top
                checks.append(("top", y, SAFE_MARGIN_TOP))
                if height is not None:
                    checks.append(("bottom", _CANVAS_H - y - height, SAFE_MARGIN_BOTTOM))
            elif bottom is not None:
                checks.append(("bottom", _SLIDE_PAD_Y + bottom, SAFE_MARGIN_BOTTOM))
            for axis, measured, required in checks:
                if axis == "left" and measured < required - 0.5:
                    out.append({
                        "rule": "Q15", "slide": idx, "offset": 0,
                        "excerpt": f"text block left edge at {measured:g}px (< {required:g}px)",
                        "message": (f"slide {idx}: an absolutely positioned text block sits "
                                    f"{measured:g}px from the left edge, inside the {required:g}px "
                                    f"safe margin - keep text out of the edge zone"),
                        "measured": {"axis": axis, "position_px": round(measured, 1),
                                     "required_px": required,
                                     "overflow_px": round(required - measured, 1)}})
                elif axis == "top" and measured < required - 0.5:
                    out.append({
                        "rule": "Q15", "slide": idx, "offset": 0,
                        "excerpt": f"text block top edge at {measured:g}px (< {required:g}px)",
                        "message": (f"slide {idx}: an absolutely positioned text block sits "
                                    f"{measured:g}px from the top edge, inside the {required:g}px "
                                    f"safe margin - keep text out of the edge zone"),
                        "measured": {"axis": axis, "position_px": round(measured, 1),
                                     "required_px": required,
                                     "overflow_px": round(required - measured, 1)}})
                elif axis == "right" and measured < required - 0.5:
                    out.append({
                        "rule": "Q15", "slide": idx, "offset": 0,
                        "excerpt": f"text block right offset {measured:g}px (< {required:g}px)",
                        "message": (f"slide {idx}: an absolutely positioned text block leaves only "
                                    f"{measured:g}px to the right edge, inside the {required:g}px safe "
                                    f"margin"),
                        "measured": {"axis": axis, "position_px": round(measured, 1),
                                     "required_px": required,
                                     "overflow_px": round(required - measured, 1)}})
                elif axis == "bottom" and measured < required - 0.5:
                    out.append({
                        "rule": "Q15", "slide": idx, "offset": 0,
                        "excerpt": f"text block bottom gap {measured:g}px (< {required:g}px)",
                        "message": (f"slide {idx}: an absolutely positioned text block keeps only "
                                    f"{measured:g}px to the bottom edge, inside the {required:g}px "
                                    f"safe zone"),
                        "measured": {"axis": axis, "position_px": round(measured, 1),
                                     "required_px": required,
                                     "overflow_px": round(required - measured, 1)}})
    return out


def _design_gate_findings(html: str, slides: list[tuple[str, int]], custom: dict[str, str],
                          rules: list[dict[str, object]],
                          author_rules: list[dict[str, object]],
                          variant: str = "") -> list[dict[str, object]]:
    """Q9-Q15 in one pass (pseudo-element rules already filtered out by the caller)."""
    out: list[dict[str, object]] = []
    out.extend(_uniform_bullet_findings(slides))
    out.extend(_density_monotony_findings(slides))
    out.extend(_eyebrow_overuse_findings(slides))
    out.extend(_accent_overuse_findings(slides, rules, custom, variant))
    out.extend(_type_level_findings(slides, rules, custom, variant))
    out.extend(_grid_conformance_findings(slides, author_rules, custom, variant))
    out.extend(_safe_margin_findings(slides, rules, custom, variant))
    return out


def quality_findings(html: str, slides: list[tuple[str, int]], custom: dict[str, str],
                     rules: list[dict[str, object]], is_template: bool = False,
                     author_rules: list[dict[str, object]] | None = None) -> list[dict[str, object]]:
    """Run the Q1-Q15 gates in one pass. Empty list = every quality gate passed.

    `is_template=True` (a file under the skill's own `templates/` corpus) skips **Q3** and the
    Q9-Q15 design gates: the shipped catalog examples are reference material the design system
    ships, and `check_consistency.py` already owns their accounting through the
    `[H1-VIOLATION]` marker. Q1/Q2 (legibility) and Q4 (content) still run on them; a generated
    deck is never under `templates/`, so Q3 still gates real output.

    The Q9-Q15 gates additionally require the deck to be *assembled* (the inlined design system
    carries the `html-ppt ::` banner). A bare single-page file links `assets/base.css`, so its
    cascade and colour tokens are not resolvable here; that is the same allow-list Q8 uses, and it
    keeps the catalog accounting with `check_consistency.py`.
    """
    out: list[dict[str, object]] = []
    if not slides:
        return out
    variant = deck_variant(html)
    # Quality gates ask "what paints in the element's own box"; pseudo-element rules are filtered so a
    # `::before` decoration is never read as the element's background/text colour (the H rules keep
    # them for anti-evasion - see `_targets_pseudo_element`).
    rules = [r for r in rules if not _targets_pseudo_element(r)]
    author = author_rules if author_rules is not None else css_class_rules(html)
    fallback = _parse_css_color(custom.get("--bg"), custom)
    has_bg = fallback is not None
    if has_bg:
        out.extend(_contrast_findings(slides, custom, rules, fallback, variant))
    out.extend(_type_findings(slides, custom, rules, has_bg, variant))
    if not is_template:
        out.extend(_diversity_findings(slides))
        # Q9-Q15 (aesthetic thresholds): only on an assembled deck, where the design-system
        # tokens and the real cascade are present. A bare template is left to check_consistency.
        if DESIGN_SYSTEM_BANNER in html:
            out.extend(_design_gate_findings(html, slides, custom, rules, author, variant))
    out.extend(_content_findings(slides))
    # Q5-Q8: Chinese/Latin typography. They run on templates too: a raw template cannot
    # resolve the linked base.css, so the gates stay quiet there on their own, while an
    # inline Chinese violation in the file itself is still caught.
    out.extend(_cjk_findings(slides, custom, rules, author, html, variant))
    return out


# Severity + prescription tables (issue #7 R02). The ONLY place fix advice lives:
# an automated fixer must be able to act on fields, not on prose it re-interprets
# (LandPPT's lesson: scanning free text for "major" rewrote pages that were fine).
SEVERITY_OF = {
    "H1": "blocker", "H2": "blocker", "H3d": "blocker", "H5": "blocker", "H6": "blocker",
    "H3a": "major", "H3b": "major", "H3c": "major", "H4": "major", "H7": "major", "H8": "major",
    "Q1": "major", "Q2": "major", "Q3": "major", "Q4": "major",
    "Q5": "major", "Q6": "major", "Q7": "major", "Q8": "major",
    "Q9": "major", "Q10": "major", "Q11": "major", "Q12": "major",
    "Q13": "major", "Q14": "major", "Q15": "major",
}
FIX_CLASS_OF = {
    "H1": "markup", "H2": "markup", "H3a": "type", "H3b": "type",
    "H3c": "layout", "H3d": "layout", "H4": "color", "H5": "layout",
    "H6": "type", "H7": "markup", "H8": "type",
    "Q1": "color", "Q2": "type", "Q3": "layout", "Q4": "content",
    "Q5": "type", "Q6": "type", "Q7": "type", "Q8": "type",
    "Q9": "layout", "Q10": "layout", "Q11": "content", "Q12": "color",
    "Q13": "type", "Q14": "layout", "Q15": "layout",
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
    "Q1": "raise the contrast: pick a token pair with enough luminance difference (var(--text-2) on var(--surface) instead of on var(--bg-soft)); large text (>=32px) only needs 3:1",
    "Q2": "use the theme's type scale (var(--fs-body) >= 16px, var(--fs-caption) >= 12px); do not invent a size between scale steps",
    "Q3": "rotate layout families (no repeats, no adjacent twins), move or drop the equal-card grid, cut kickers to <=2, and vary the density between neighbouring pages",
    "Q4": "replace the filler/fake precision/topic-label with a concrete, sourced claim (a number with a named source, or a verb that says what changed)",
    "Q5": "raise the Chinese body line-height to 1.5-1.75 (line-height:var(--lh-body) inherits 1.6); tight leading is for Latin display faces, not hanzi",
    "Q6": "drop the negative letter-spacing on the Chinese title (letter-spacing:var(--tracking-display-cjk) resets it to 0); tighten Latin only, or use weight/size for emphasis",
    "Q7": "add a Chinese family to the body stack (var(--font-body) already carries 'Noto Sans SC'); a Latin-only stack lets each OS pick its own Chinese fallback",
    "Q8": "let text-autospace add the CJK/Latin gap (the design system sets text-autospace:normal on body); do not override it with no-autospace on a mixed >28px run",
    "Q9": "break the run: turn at least one of the pages into a claim, a diagram or a metric page so three consecutive pages are not the same bullet list",
    "Q10": "introduce a density step (a hero number, a full-bleed figure, a short statement page) so neighbouring pages differ by more than 10% richness",
    "Q11": "keep at most 2 kicker/eyebrow labels per page and no more labels than pages - one small label is a signal, several are decoration",
    "Q12": "keep the accent to <=3 elements per page (60-30-10): paint the one thing that matters and let the rest use --text-2 / --border",
    "Q13": "add type levels (display / subhead / body / caption) using the theme scale (var(--fs-h1) / --fs-body / --fs-caption); two sizes on a page is the generated tell",
    "Q14": "snap every margin/padding/gap to the 8pt grid {4, 8, 12, 16, 24, 32, 40, 48, 64, 80, 96, 128, 160} (1-2px is only for borders)",
    "Q15": "move the absolutely positioned text block inside the safe margins (>=96px left/right, >=72px top, >=40px clear at the bottom)",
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
    """Structured lint findings: {rule, severity, slide, offset, message, fix_class, suggested_fix,
    measured}.

    `message` is the exact string the human/report output always printed; the extra fields are
    what `--json` / `--fix-plan` expose (`measured` carries the numbers the Q1-Q15 gates computed,
    e.g. the contrast ratio and both hex colours). Kept in one traversal so the two views cannot
    drift.
    """
    slides = extract_slides(html)
    recs: list[dict[str, object]] = []
    custom = _author_custom_properties(html)  # `var(--…)` resolution for the inline and class routes

    def add(rule: str, message: str, slide: int, offset: int, excerpt: str = "",
            measured: dict[str, object] | None = None) -> None:
        recs.append({
            "rule": rule,
            "severity": SEVERITY_OF.get(rule, "major"),
            "slide": slide,
            "offset": int(offset),
            "excerpt": excerpt or message,
            "message": message,
            "fix_class": FIX_CLASS_OF.get(rule, "layout"),
            "suggested_fix": FIX_HINTS.get(rule, ""),
            "measured": measured,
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

    # Q1-Q15: the aesthetic gates (contrast / type scale / diversity / AI-filler), the numeric
    # design thresholds (Q9-Q15) and the CJK
    # typography gates (Q5-Q8). They share the
    # anti-evasion declarations reader, so a violation moved into a class, a CSS escape, an HTML
    # entity or a `!important` is still the declaration the gate reads.
    if slides:
        qcustom = _all_custom_properties(html)
        qrules = css_class_rules(html, include_design_system=True)
        normalized = filename.replace("\\", "/")
        is_template = "/templates/" in normalized or normalized.startswith("templates/")
        for q in quality_findings(html, slides, qcustom, qrules, is_template, class_rules):
            add(str(q["rule"]), str(q["message"]), int(q["slide"]), int(q["offset"]),
                str(q.get("excerpt", "")), q.get("measured") if isinstance(q.get("measured"), dict) else None)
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
    """Remaining non-fatal notes: the canvas shape only.

    The composition notes (repeated family, equal-card grid, kicker budget) used to live here; the
    quality gates promote them to hard Q3 rules (fail-closed), so they are no longer advisory. The
    portrait-canvas note stays advisory because H5 only requires a `.deck` canvas, not its aspect
    ratio - but a 3:4 "slides" deck is outside this skill and worth saying out loud.
    """
    markup = mask_non_markup(html)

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
    return notes


def _json_result(path: Path, html: str) -> dict[str, object]:
    records = lint_records(html, str(path))
    notes = [{"rule": "note", "severity": "minor", "description": n} for n in advisories(html)]
    slides = extract_slides(html)
    metrics = [{"slide": i, "richness": _static_richness(s), "density": list(_density(s))}
               for i, (s, _start) in enumerate(slides, 1)]
    issues = [
        {
            "rule": r["rule"],
            "severity": r["severity"],
            "slide": r["slide"],
            "anchor": {"offset": r["offset"], "excerpt": r["excerpt"]},
            "description": r["message"],
            "suggested_fix": r["suggested_fix"],
            "fix_class": r["fix_class"],
            **({"measured": r["measured"]} if r.get("measured") else {}),
        }
        for r in records
    ]
    return {"file": str(path), "pass": not issues, "issues": issues, "notes": notes,
            "metrics": metrics}

def main() -> None:
    reconfigure_stdio()
    ap = argparse.ArgumentParser(description="Lint an html-deck file against H1-H8 and Q1-Q15 (fail-closed)")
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
            for rule in RULE_ORDER + QUALITY_RULE_ORDER:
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
    summary: dict[str, int] = {r: 0 for r in RULE_ORDER + QUALITY_RULE_ORDER}
    for fp in args.files:
        if not fp.is_file():
            continue
        html = parse_html(fp)
        hits = lint_file(html, str(fp))
        for k, msgs in hits.items():
            summary[k] = summary.get(k, 0) + len(msgs)
    print("--- summary (per rule) ---")
    for r in ["H1", "H2", "H3a", "H3b", "H3c", "H3d", "H4", "H5"]:
        print(f"  {r}: {summary[r]}")
    for r in ["H6", "H7", "H8", *QUALITY_RULE_ORDER]:
        if summary[r]:
            print(f"  {r}: {summary[r]}")
    print(f"total files: {len(args.files)}  total hits: {total_hits}")
    optional = ["H6", "H7", "H8", *QUALITY_RULE_ORDER]
    if any(summary[r] for r in optional):
        print("(H1-H8 and the quality gates are the only failures; [note] lines are composition guidance)")
    else:
        print("(H1-H5 are the only failures; [note] lines are composition guidance)")

    sys.exit(1 if total_hits else 0)


if __name__ == "__main__":
    main()
