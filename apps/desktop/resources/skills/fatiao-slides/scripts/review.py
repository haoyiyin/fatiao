#!/usr/bin/env python3
"""Render -> record -> finalize delivery gate for the fatiao-slides skill (issue #7 R07).

Why this exists (F03/F04/F05): the old flow "self-checked" by screenshotting pages
through a URL parameter the screenshot API ignored, so eight different pages produced
eight byte-identical PNGs, and the only real gate before `artifact.import` was a pure
text lint. This module turns delivery into a state machine with evidence on disk:

    review.py render  deck.html --out .review/    # real Chromium, one PNG + DOM measurements per page
    review.py record  --slide 2 --verdict pass|fail|unjudgeable --summary "..." [--issues issues.json]
    review.py finalize [--after-export]           # fail-closed: exit 0 only when every page is fresh-pass

State lives in the SESSION cwd (`.review/`), never in the skill folder: the skill
directory is not writable at delivery time and per-session evidence must not leak
between decks.

Renderer: a real Chromium found on this machine (env `FATIAO_SLIDES_CHROME`, then the
standard app paths, then PATH). No CDP client, no npm install, no 600MB python runtime:
headless `--screenshot` + `--dump-dom` + `--virtual-time-budget`, with a probe <script>
injected into a TEMP copy of the deck that

  a) forces the requested page visible with `!important` CSS, so the page is selected by
     the copy on disk and not by a URL parameter / hash the renderer may ignore (F03),
  b) awaits `document.fonts.ready` with a bounded timeout (a CDN that never answers must
     not hang the render - F06),
  c) writes per-page DOM measurements (getBoundingClientRect + scrollWidth/Height for
     every element) as base64 JSON into a marker element read back from `--dump-dom`.

Invalidation rules (`shared_hash` = sha1 of the shared CSS + stylesheet links + the
hashes of every inline data: image):
  * the deck file changes after a render  -> the render is stale, re-render;
  * the shared CSS/fonts/images change    -> every page review is void (`finalize` lists them);
  * a page's rendered PNG changes         -> that page's review is void.

Fail-closed at both ends: every live `section.slide` must be addressable by its own
unique numeric `data-page` (otherwise it would never be rendered/measured/reviewed, so
`render` and `finalize` both refuse the deck), a `<section data-page=N>` that is not a
live `section.slide` is refused and named as well (the probe would never measure it, but
it still paints into another page's screenshot), every local reference the static scan
knows must be inlined (the imported artifact is one HTML file, and an un-inlined `<img>`,
SVG `<image>`/`<feImage>`, `<video poster>`, legacy `background=`, `data-logo`, local
`<link rel=stylesheet>`/`<script src>`, a `url()` in a style attribute, a style block or
an SVG presentation attribute (`filter=`, `clip-path=`, `mask=`, ...), an `@import`
(quoted or `url()`, comments between tokens and a CSS-escaped at-keyword included) or an
`image-set('pic.png' 1x)` quoted candidate renders as a broken glyph or an empty box with
no geometry finding),
and a stalled headless launch is retried once before the render gives up. `finalize`
re-derives the findings and the page coverage from the deck and the recorded blocks
instead of trusting render.json's stored lists, and refuses a deck with nothing
addressable to cover. Findings are measured geometry only: clipping, a box or its content
past the canvas edge, text-on-text overlap.

The review contract is PPTAgent's `validate_review()`: verdict in {pass, fail,
unjudgeable}; each issue needs a positive slide + description + suggested_fix; and
`verdict=pass` must not coexist with a blocker/major issue.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
from html.parser import HTMLParser
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))

try:
    from runner import reconfigure_stdio
except ImportError:  # pragma: no cover - defensive only
    def reconfigure_stdio() -> None:  # type: ignore[misc]
        pass

DEFAULT_OUT = Path(".review")
DEFAULT_CANVAS = (1920, 1080)
MAX_BLOCKS = 600
TEXT_LEN = 60              # probe text snippet (`text.slice(0, TEXT_LEN)`); a snippet of
                           # this length may be cut, so text containment cannot be trusted
FINDING_TOL = 2.0          # px of slack before "outside the canvas" counts
OVERLAP_MIN_PX2 = 400.0    # ignore hairline touches between two text blocks
OVERLAP_RATIO = 0.15       # ...and require 15% of the smaller block to be covered
EMPTY_CARD_MIN_RATIO = 0.04  # a border-only card must cover >=4% of the canvas to count
SPARSE_BAND_RATIO = 0.40     # a blank band between text bands counts past 40% of the height
SPARSE_BAND_MIN_BLOCKS = 3   # ...and only on a page with at least three text blocks
SEVERITIES = ("blocker", "major", "minor")
VERDICTS = ("pass", "fail", "unjudgeable")

CHROME_ENV = "FATIAO_SLIDES_CHROME"
CHROME_TIMEOUT = 60        # seconds per headless launch; a loaded machine can stall one
CHROME_ATTEMPTS = 2        # intermittent stalls are retried once (verifier finding, issue #7)
CHROME_RETRY_PAUSE = 1.0   # seconds between attempts

# ── markup helpers ───────────────────────────────────────────────────────

DATA_URL_RE = re.compile(r"data:[^\"'\s)]+")
MARKER_RE = re.compile(r'id="fatiao-review-data"[^>]*>(.*?)</script>', re.S)
CSS_URL_RE = re.compile(r"""url\(\s*(?P<q>['\"]?)(?P<target>[^'\"\n)]*?)(?P=q)\s*\)""", re.I)
# `@import` is read as a token, not a literal: `@import/*c*/"theme.css"`, a comment inside
# `url(/*c*/...)` and the CSS-escaped at-keyword `@\69 mport "theme.css"` are valid CSS
# Chrome applies like the plain form, but none of them match `@import\s*["']` (verifier
# finding). CSS comments are stripped first (quote-aware), then the at-keyword is unescaped.
CSS_AT_KEYWORD_RE = re.compile(r"@((?:\\[0-9a-fA-F]{1,6}\s?|\\.|[A-Za-z0-9_-])+)")
# `image-set('bg.png' 1x)` / `-webkit-image-set("bg.png" 1x)`: Chrome resolves a quoted
# candidate to a real file URL even though there is no `url()` token to scan, so the CSS
# url()/`@import` scan alone leaks a live local reference (verifier finding).
IMAGE_SET_RE = re.compile(r"(?:-webkit-)?image-set\s*\(", re.I)
CSS_STRING_RE = re.compile(r"""(['"])([^'"\n]*)\1""")
# An `image-set(...)` whose candidate is built from a CSS custom property
# (`image-set(var(--u) 1x)`): Chrome substitutes `--u` at computed-value time and fetches
# the file (`image-set(url("file:///…/vbg.png") 1dppx)`, probed), while the literal scan
# sees only `var(`. The property can be declared anywhere in the document (or not at all),
# so the call site alone cannot prove the reference self-contained - refused conservatively
# (verifier finding). `url(var(--x))`, by contrast, is a url-token Chrome cannot substitute
# into and computes to `none` (probed) - not a reference, so it is deliberately not
# refused.
IMAGE_SET_CALL_RE = re.compile(r"(?:-webkit-)?image-set\s*\(", re.I)
VAR_ENV_RE = re.compile(r"\b(?:var|env)\s*\(", re.I)
# A `<iframe srcdoc>` is markup Chrome parses and resolves relative references in, but
# `html.parser` hands it over as an opaque attribute value (verifier finding). Recursion
# through nested srcdoc markup is bounded.
SRCDOC_MAX_DEPTH = 4
PLACEHOLDER_REFS = ("", "…", "...", "#")
NON_LOCAL_REF_PREFIXES = ("data:", "http://", "https://", "//", "about:", "blob:", "var(", "{")

# Every attribute that can point at a file the single-file artifact must carry itself.
# `<img src>` and CSS `url()` were the first two; an SVG `<image href>`/`xlink:href`, a
# `<video poster>`, a legacy `<body background>`, an `<input type=image src>` and a local
# `<link rel=stylesheet>`/`<script src>` all leave the same hole - the imported one-file
# deck shows a broken or empty box with no geometry finding (verifier finding).
REF_ATTRS: dict[str, tuple[str, ...]] = {
    "img": ("src", "srcset"),
    "image": ("src", "href", "xlink:href"),  # SVG <image> (and the obsolete HTML alias)
    "feimage": ("href", "xlink:href"),      # SVG filter primitive image
    "use": ("href", "xlink:href"),           # SVG sprite reference: sprite.svg#icon
    "input": ("src",),                       # only <input type="image">
    "video": ("src", "poster"),
    "audio": ("src",),
    "source": ("src", "srcset"),
    "track": ("src",),
    "embed": ("src",),
    "iframe": ("src", "srcdoc"),  # srcdoc is markup Chrome resolves local refs in
    "object": ("data",),
    "script": ("src",),
    "body": ("background",),
    "table": ("background",),
    "tr": ("background",),
    "td": ("background",),
    "th": ("background",),
}

# SVG presentation attributes that take a `url(...)` value. `filter="url(pic.svg#f)"` is a
# local file reference with no `style=` and no `REF_ATTRS` tag, so it shipped a broken
# filter/clip/mask shape with no geometry finding at all (verifier finding).
URL_ATTRS = ("filter", "clip-path", "mask", "fill", "stroke",
             "marker-start", "marker-mid", "marker-end", "cursor")

class _MarkupScan(HTMLParser):
    """One stdlib parse of the deck for sections, canvas size, CSS and asset refs.

    Regexes over raw HTML have two holes that valid HTML walks into: an unquoted
    attribute value (`<section class=slide>`) and a `>` inside a quoted value
    (`<section data-note="Revenue > Costs" class="slide">`) both truncate `[^>]*`
    early, so the section silently stops counting as a live page and neither render nor
    finalize ever sees it (verifier finding). html.parser parses quoting correctly and
    never reports tags inside comments or `<script>`/`<style>` bodies (the shipped
    starters inline runtime.js, whose comments contain the literal text
    `<section class="slide" data-no-logo>`).
    """

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.sections: list[list[tuple[str, str | None]]] = []
        self.deck_attrs: list[tuple[str, str | None]] | None = None
        self.stylesheet_hrefs: list[str] = []
        self.style_blocks: list[tuple[bool, str]] = []   # (inside a slide, text)
        self.style_attrs: list[str] = []                 # every style="..." value
        self.url_attrs: list[str] = []                   # every url()-bearing presentation attr
        self.asset_refs: list[tuple[str, str, str]] = []  # (tag, attr, value) for img/source
        self._slide_depth = 0
        self._style_depth = 0
        self._style_buf: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag == "section":
            self.sections.append(attrs)
            if "slide" in _class_words(attrs):
                self._slide_depth += 1
        elif tag == "div" and self.deck_attrs is None and "deck" in _class_words(attrs):
            self.deck_attrs = attrs
        elif tag == "style":
            self._style_depth += 1
            # the opening tag's attributes are part of what the block does (media=…),
            # so they travel with the text into shared_hash
            self._style_buf = ["<style " + " ".join(f'{k}="{v}"' for k, v in attrs) + ">"]
        elif tag in REF_ATTRS:
            # `<input>` only references a file when it is type=image.
            if tag != "input" or any(k == "type" and (v or "").strip().lower() == "image"
                                     for k, v in attrs):
                for key, value in attrs:
                    if value and key in REF_ATTRS[tag]:
                        self.asset_refs.append((tag, key, value))
        for key, value in attrs:
            if key == "style" and value:
                self.style_attrs.append(value)
            if key in URL_ATTRS and value:
                self.url_attrs.append(value)
            # `data-logo="logo.svg"` (on <body>/<html>, turned into `.deck-logo` by the
            # runtime) is a file reference like any other; the `data-logo-position` /
            # `data-logo-size` knobs that share the prefix are values, not files.
            if key == "data-logo" and value:
                self.asset_refs.append((tag, key, value))
            if tag == "link" and key == "rel" and value and "stylesheet" in value.lower().split():
                href = next((v for k, v in attrs if k == "href" and v), None)
                if href:
                    self.asset_refs.append((tag, "href", href))  # local CSS does not travel
                    if self._slide_depth == 0:
                        self.stylesheet_hrefs.append(href)

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.handle_starttag(tag, attrs)
        self.handle_endtag(tag)

    def handle_endtag(self, tag: str) -> None:
        if tag == "section":
            if self._slide_depth > 0:
                self._slide_depth -= 1
        elif tag == "style" and self._style_depth > 0:
            self._style_depth -= 1
            self.style_blocks.append((self._slide_depth > 0, "".join(self._style_buf)))
            self._style_buf = []

    def handle_data(self, data: str) -> None:
        if self._style_depth > 0:
            self._style_buf.append(data)

def _class_words(attrs: list[tuple[str, str | None]]) -> set[str]:
    for key, value in attrs:
        if key == "class" and value:
            return {word.lower() for word in value.split()}
    return set()

def _scan(html: str) -> _MarkupScan:
    scan = _MarkupScan()
    scan.feed(html)
    scan.close()
    return scan

def _data_page(attrs: list[tuple[str, str | None]]) -> int | None:
    for key, value in attrs:
        if key == "data-page" and value is not None:
            raw = value.strip()
            if raw.isdigit() and int(raw) >= 1:
                return int(raw)
    return None


def sha1(text: str) -> str:
    return hashlib.sha1(text.encode("utf-8", "surrogateescape")).hexdigest()


def launcher() -> str:
    """The skill launcher the target machine can actually run (issue #7 F01: no python on PATH)."""
    return "deck.ps1" if os.name == "nt" else "deck.sh"

def prescribe(args: str) -> str:
    """A copy-pasteable review command: launcher + subcommand, never a bare python interpreter."""
    return f"{launcher()} {args}"

def sha1_file(path: Path) -> str:
    h = hashlib.sha1()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 16), b""):
            h.update(chunk)
    return h.hexdigest()


def deck_pages(html: str) -> list[int]:
    """1-based page numbers from `data-page` on live `<section class="slide">` tags.

    The slide class is the runtime contract, not cosmetic: the probe addresses pages with
    `section.slide[data-page=N]` (the same selector the inventory reasons over), so a
    stray `<section data-page="2">` without the class must neither count as page 2 nor
    shadow the real slide 2 in document order - `page_inventory_problem()` refuses such a
    deck outright (verifier finding: the stray section was measured and screenshotted
    while the real slide was never covered, and `finalize` still printed OK).

    Comments, `<script>`/`<style>` bodies and quote style do not matter: a commented-out
    `<section data-page="9">` must not send the renderer hunting for page 9, and
    `data-page=2` (unquoted, valid HTML) is parsed like the browser parses it.
    """
    pages: set[int] = set()
    for attrs in _scan(html).sections:
        if "slide" not in _class_words(attrs):
            continue
        value = _data_page(attrs)
        if value is not None:
            pages.add(value)
    return sorted(pages)

def section_page_numbers(html: str) -> list[int | None]:
    """`data-page` of every live `<section class="slide">`, document order, duplicates kept.

    The class must be a real `slide` token on a parsed `<section>` tag: quote style,
    unquoted values and `>` inside a quoted attribute cannot hide a section, while tags
    inside comments or script/style bodies (the inlined runtime.js quotes one) do not
    count. This is the list `page_inventory_problem` reasons over.
    """
    return [_data_page(attrs) for attrs in _scan(html).sections if "slide" in _class_words(attrs)]

def page_inventory_problem(html: str) -> str | None:
    """Explain why the deck's pages cannot all be rendered, or None when they can.

    Two fail-closed rules, both checkable from the parsed sections alone:

    * every live `<section class="slide">` needs its own unique numeric `data-page`;
      otherwise it would never be screenshotted, measured or reviewed (verifier finding:
      3 sections, 2 named -> 2 pages rendered and `finalize` still printed OK while the
      third stayed invisible; the same for a duplicated `data-page`, where only the first
      section is ever selected).
    * a `<section data-page=N>` that is NOT a live slide is refused outright and named.
      The probe and `assets/runtime.js` address pages with
      `section.slide[data-page=N]`, so such a section is never measured - yet it still
      paints, so left in the deck it lands in another page's screenshot (verifier
      finding: a stray `<section data-page="2">` was measured/screenshotted as page 2
      while the real slide 2 was never covered and `finalize` still printed OK).
    """
    scan = _scan(html)
    problems: list[str] = []
    for idx, attrs in enumerate(scan.sections, 1):
        if "slide" in _class_words(attrs):
            continue
        if any(key == "data-page" for key, _value in attrs):
            value = _data_page(attrs)
            label = f'<section data-page="{value}">' if value is not None else "<section data-page>"
            problems.append(f"{label} (section #{idx}) is not a live slide - give it "
                            f'class="slide" or drop data-page')
    values = section_page_numbers(html)
    for idx, value in enumerate(values, 1):
        if value is None:
            problems.append(f"section #{idx} has no numeric data-page")
    named = [v for v in values if v is not None]
    dupes = sorted({v for v in named if named.count(v) > 1})
    if dupes:
        problems.append("data-page used twice: " + ", ".join(str(v) for v in dupes))
    if not problems:
        return None
    return (f"the deck cannot be rendered fail-closed ({len(values)} live "
            f"<section class=\"slide\"> page(s); {'; '.join(problems)}) - the renderer "
            f"selects pages with section.slide[data-page=N], so a section that is not an "
            f"addressable live slide would never get a screenshot, measurements or a review")


def canvas_size(html: str) -> tuple[int, int]:
    deck_attrs = _scan(html).deck_attrs
    if not deck_attrs:
        return DEFAULT_CANVAS
    w, h = DEFAULT_CANVAS
    for key, value in deck_attrs:
        if value is None:
            continue
        try:
            number = int(float(value))
        except ValueError:
            continue
        if number <= 0:
            continue
        if key == "data-w":
            w = number
        elif key == "data-h":
            h = number
    return w, h


def shared_hash(html: str) -> str:
    """sha1 of everything that is NOT per-page markup: CSS, stylesheet links, inline images.

    Editing shared CSS (theme tokens, base rules) makes the hash move and voids every
    page review; editing one page's copy does not. Style blocks inside a slide section
    are per-page markup and are left out, like the old section-stripping did.
    """
    scan = _scan(html)
    css = "\n".join(text for in_slide, text in scan.style_blocks if not in_slide)
    links = "\n".join(scan.stylesheet_hrefs)
    images = "\n".join(sorted({sha1(u) for u in DATA_URL_RE.findall(html)}))
    return sha1("\n".join([css, links, images]))

SRCSET_DESCRIPTOR_RE = re.compile(r"\d+(?:\.\d+)?[wx]?$")

def _srcset_targets(value: str) -> list[str]:
    """URL candidates of a srcset, split like the HTML spec splits it.

    A candidate URL is a run of non-whitespace characters (a data: URL carries its own
    commas), trailing separator commas are not part of it, and `2x` / `640w` are
    descriptors, not URLs.
    """
    out: list[str] = []
    for token in value.split():
        token = token.strip(",")
        if token and not SRCSET_DESCRIPTOR_RE.match(token):
            out.append(token)
    return out

def _is_local_asset(target: str) -> bool:
    """True for a path that must be inlined to travel inside the single HTML file."""
    stripped = target.strip()
    if stripped in PLACEHOLDER_REFS or stripped.startswith("#"):
        return False  # a fragment is a paint server / in-page id, not a file
    return not stripped.lower().startswith(NON_LOCAL_REF_PREFIXES)

def _image_set_candidates(text: str) -> list[str]:
    """Quoted URL candidates of every `image-set()` / `-webkit-image-set()` call.

    Scans to the matching `)`, quote-aware, so a `)` inside a candidate or a nested
    `url(...)` does not truncate the list. ponytail: plain quoted runs, no CSS escape
    decoding - an escaped quote inside a filename is out of scope.
    """
    out: list[str] = []
    for match in IMAGE_SET_RE.finditer(text):
        i, depth, quote = match.end() - 1, 0, ""
        while i < len(text):
            char = text[i]
            if quote:
                i += 1
                if char == "\\":
                    i += 1
                elif char == quote:
                    quote = ""
                continue
            if char in "'\"":
                quote = char
            elif char == "(":
                depth += 1
            elif char == ")":
                depth -= 1
                if depth == 0:
                    break
            i += 1
        for string_match in CSS_STRING_RE.finditer(text[match.end():i]):
            out.append(string_match.group(2))
    return out

def _call_inner(text: str, open_paren: int) -> tuple[str, int]:
    """The text between `text[open_paren] == '('` and its matching `)`, quote-aware.

    Returns `(inner, close_index)`; an unterminated call yields the rest of the text and
    `len(text)`. Nested parens (`var(--u)`, `url(...)`) and a `)` inside a string do not
    end the call early.
    """
    start = open_paren + 1
    i, depth, quote = open_paren, 0, ""
    while i < len(text):
        char = text[i]
        if quote:
            i += 1
            if char == "\\":
                i += 1
            elif char == quote:
                quote = ""
            continue
        if char in "'\"":
            quote = char
        elif char == "(":
            depth += 1
        elif char == ")":
            depth -= 1
            if depth == 0:
                return text[start:i], i
        i += 1
    return text[start:], len(text)

def _var_indirected_refs(text: str) -> list[str]:
    """`image-set()` calls whose candidate is built from `var()`/`env()`.

    `:root{--u:"vbg.png"} .s{background-image:image-set(var(--u) 1x)}` is resolved by
    Chrome into `image-set(url("file:///…/vbg.png") 1dppx)` and fetched (probed), while
    the literal scan sees only `var(--u)`. The custom property may be declared anywhere
    (or nowhere), so the reference cannot be proven self-contained - refuse it.
    `url(var(--x))` is not scanned: Chrome cannot substitute into a url-token there and
    computes the whole declaration to `none` (probed), so it is not a reference.
    Quoted strings are removed before the `var(` search, so a candidate literally named
    `var(--x).png` is not misread as an indirection.
    """
    out: list[str] = []
    for match in IMAGE_SET_CALL_RE.finditer(text):
        inner, end = _call_inner(text, match.end() - 1)
        if not VAR_ENV_RE.search(CSS_STRING_RE.sub("", inner)):
            continue
        snippet = " ".join(text[match.start():min(end + 1, len(text))].split())
        out.append(snippet[:80] + ("…" if len(snippet) > 80 else ""))
    return out

def _strip_css_comments(text: str) -> str:
    """Remove CSS comments, quote-aware, so the ref scans see what Chrome parses.

    `@import/*c*/"theme.css"` and `url(/*c*/"bg.png")` are valid CSS that Chrome applies,
    but the comment between the at-keyword/`url(` and the string made every regex miss
    the reference (verifier finding). Quoted values are copied verbatim: a `/*` inside a
    string is data, not a comment.
    """
    out: list[str] = []
    i, n = 0, len(text)
    while i < n:
        char = text[i]
        if char in "\"'":
            j = i + 1
            while j < n:
                if text[j] == "\\":
                    j += 2
                    continue
                if text[j] == char:
                    j += 1
                    break
                j += 1
            out.append(text[i:min(j, n)])
            i = min(j, n)
            continue
        if text.startswith("/*", i):
            end = text.find("*/", i + 2)
            i = n if end == -1 else end + 2
            continue
        out.append(char)
        i += 1
    return "".join(out)

def _css_unescape(text: str) -> str:
    """CSS identifier/string escapes -> the characters Chrome sees (`\69` -> `i`).

    Hex escapes consume up to six hex digits and one optional terminating whitespace;
    any other backslash escapes the next character. Out-of-range code points become
    U+FFFD like the CSS spec says (they are only compared against `import`, anyway).
    """
    out: list[str] = []
    i, n = 0, len(text)
    while i < n:
        char = text[i]
        if char != "\\" or i + 1 >= n:
            out.append(char)
            i += 1
            continue
        j = i + 1
        k = j
        while k < n and k - j < 6 and text[k] in "0123456789abcdefABCDEF":
            k += 1
        if k > j:
            code = int(text[j:k], 16)
            out.append(chr(code) if code <= 0x10FFFF else "\ufffd")
            i = k + (1 if k < n and text[k] in " \t\n\r\f" else 0)
        else:
            out.append(text[j])
            i = j + 1
    return "".join(out)

def _css_import_targets(text: str) -> list[str]:
    """Quoted targets of every `@import`, tolerant of comments and CSS escapes.

    `@import url(...)` is left to the `url()` scan; comments must already be stripped by
    `_strip_css_comments`, and the at-keyword is unescaped before it is compared, so
    `@\69 mport "theme.css"` reads as an import instead of silently shipping without the
    stylesheet (verifier finding).
    """
    out: list[str] = []
    for match in CSS_AT_KEYWORD_RE.finditer(text):
        if _css_unescape(match.group(1)).lower() != "import":
            continue
        i = match.end()
        while i < len(text) and text[i].isspace():
            i += 1
        if i >= len(text) or text[i] not in "\"'":
            continue
        quote, j = text[i], i + 1
        raw: list[str] = []
        while j < len(text):
            if text[j] == "\\" and j + 1 < len(text):
                raw.append(text[j:j + 2])
                j += 2
                continue
            if text[j] == quote:
                break
            raw.append(text[j])
            j += 1
        out.append(_css_unescape("".join(raw)))
    return out

def _local_refs(html: str, depth: int = 0) -> tuple[list[str], list[str]]:
    """(named local references, unverifiable var()/env() references) in one document.

    `depth` bounds `<iframe srcdoc>` recursion: the value is markup Chrome parses and
    resolves relative references in, so it is scanned like any other markup instead of
    being read as an opaque attribute value (verifier finding).
    """
    scan = _scan(html)
    refs: list[str] = []
    var_refs: list[str] = []
    for tag, attr, value in scan.asset_refs:
        if tag == "iframe" and attr == "srcdoc":
            if depth < SRCDOC_MAX_DEPTH:
                nested, nested_var = _local_refs(value, depth + 1)
                refs.extend(f"iframe srcdoc > {r}" for r in nested)
                var_refs.extend(f"iframe srcdoc > {r}" for r in nested_var)
            else:
                # A browser still resolves refs that deep into this markup, so refusing is
                # the only honest answer (the ceiling is documented, and flattening the
                # nesting is the fix).
                refs.append(f"iframe srcdoc nested deeper than {SRCDOC_MAX_DEPTH} levels "
                            f"(not scanned - flatten it)")
            continue
        targets = _srcset_targets(value) if attr == "srcset" else [value]
        refs.extend(f'{tag} {attr}="{t}"' for t in targets if _is_local_asset(t))
    css_texts = ([block for _in_slide, block in scan.style_blocks]
                 + scan.style_attrs + scan.url_attrs)
    for raw in css_texts:
        text = _strip_css_comments(raw)
        for match in CSS_URL_RE.finditer(text):
            if _is_local_asset(match.group("target")):
                refs.append(f"url('{match.group('target')}')")
        for target in _css_import_targets(text):
            if _is_local_asset(target):
                refs.append(f'@import "{target}"')
        for target in _image_set_candidates(text):
            if _is_local_asset(target):
                refs.append(f"image-set('{target}')")
        var_refs.extend(_var_indirected_refs(text))
    return refs, var_refs

def local_asset_problem(html: str) -> str | None:
    """Local, non-inlined asset references, or None when the deck is self-contained.

    `artifact.import` ships one HTML file and the renderer runs from `.review/tmp/`, so
    `<img src="pic.png">` measures a broken glyph and a CSS `url('bg.png')` paints an
    empty box - neither leaves a geometry finding, so a deck full of assets nobody will
    ever see could pass `finalize` (verifier finding). `REF_ATTRS` covers the reference
    kinds beyond `<img>` (SVG `<image>`/`<feImage>`, `<video poster>`, `<input type=image>`,
    legacy `background=`, local `<link rel=stylesheet>`/`<script src>`, ...); `data-logo`
    (the documented logo path) is read directly, `URL_ATTRS` covers a `url()` in an SVG
    presentation attribute (`filter=`/`clip-path=`/`mask=`/... - no `style=`, no tag to
    look up), and the CSS scan covers `url(...)`, `@import` (quoted, comments between
    tokens, CSS-escaped at-keyword) and the quoted candidates of
    `image-set()`/`-webkit-image-set()` in style blocks and style attributes.

    Two shapes a browser honours but a literal scan cannot resolve are refused instead
    of resolved: an `image-set()` candidate built from a `var()`/`env()` custom property,
    and a local reference inside `<iframe srcdoc>` markup. Both are live local fetches for
    Chrome (probed), so "cannot verify" must mean "refuse" - the ceiling is documented in
    references/review.md §3.
    """
    refs, var_refs = _local_refs(html)
    uniq = list(dict.fromkeys(refs))  # de-dupe, keep order
    unverifiable = list(dict.fromkeys(var_refs))
    parts: list[str] = []
    if uniq:
        shown = "; ".join(uniq[:5]) + ("; …" if len(uniq) > 5 else "")
        parts.append(f"the deck references {len(uniq)} local file(s) that are not inlined "
                     f"and would not travel inside the imported HTML: {shown}")
    if unverifiable:
        shown = "; ".join(unverifiable[:3]) + ("; …" if len(unverifiable) > 3 else "")
        parts.append(f"{len(unverifiable)} image-set() candidate(s) resolve through a "
                     f"var()/env() custom property, so whether they name a local file "
                     f"cannot be verified (Chrome substitutes the property and fetches "
                     f"it): {shown}")
    return "; ".join(parts) or None


# ── chromium discovery ───────────────────────────────────────────────────

def chrome_candidates() -> list[Path]:
    out: list[Path] = []
    env = os.environ.get(CHROME_ENV)
    if env:
        out.append(Path(env))
    home = Path.home()
    mac_apps = [Path("/Applications"), home / "Applications"]
    app_bundles = [
        "Google Chrome.app/Contents/MacOS/Google Chrome",
        "Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
        "Chromium.app/Contents/MacOS/Chromium",
        "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        "Brave Browser.app/Contents/MacOS/Brave Browser",
    ]
    for apps in mac_apps:
        for rel in app_bundles:
            out.append(apps / rel)
    for env_var in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"):
        base = os.environ.get(env_var)
        if base:
            out.append(Path(base) / "Google/Chrome/Application/chrome.exe")
            out.append(Path(base) / "Microsoft/Edge/Application/msedge.exe")
    out += [
        Path("/usr/bin/google-chrome"),
        Path("/usr/bin/google-chrome-stable"),
        Path("/usr/bin/chromium"),
        Path("/usr/bin/chromium-browser"),
        Path("/usr/bin/microsoft-edge"),
        Path("/snap/bin/chromium"),
        Path("/opt/homebrew/bin/chromium"),
    ]
    for name in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome", "msedge"):
        found = shutil.which(name)
        if found:
            out.append(Path(found))
    uniq: list[Path] = []
    seen: set[str] = set()
    for p in out:
        key = str(p)
        if key not in seen:
            seen.add(key)
            uniq.append(p)
    return uniq


def find_chrome() -> Path | None:
    for cand in chrome_candidates():
        try:
            if cand.is_file() and os.access(cand, os.X_OK):
                return cand
        except OSError:
            continue
    return None


def chrome_report() -> str:
    lines = [f"  set {CHROME_ENV}=<path> to override", "  searched:"]
    for cand in chrome_candidates():
        try:
            mark = "ok" if cand.is_file() else "-"
        except OSError:
            mark = "-"
        lines.append(f"    [{mark}] {cand}")
    lines.append("  install Chrome/Chromium/Edge, or point FATIAO_SLIDES_CHROME at one")
    return "\n".join(lines)


# ── the injected probe ───────────────────────────────────────────────────

PROBE_CSS = """<style data-fatiao-review="injected">
html, body { margin: 0 !important; padding: 0 !important; }
section.slide { opacity: 0 !important; visibility: hidden !important;
                transition: none !important; animation: none !important; }
section.slide[data-page="__PAGE__"] { opacity: 1 !important; visibility: visible !important;
                                      transform: none !important; animation: none !important;
                                      transition: none !important; }
</style>
"""

PROBE_JS = """<script data-fatiao-review="injected">
(function () {
  var PAGE = __PAGE__, CANVAS_W = __CANVAS_W__, CANVAS_H = __CANVAS_H__, MAX_BLOCKS = __MAX_BLOCKS__;
  function post(payload) {
    var el = document.getElementById('fatiao-review-data');
    if (!el) {
      el = document.createElement('script');
      el.type = 'application/json';
      el.id = 'fatiao-review-data';
      (document.body || document.documentElement).appendChild(el);
    }
    el.textContent = btoa(unescape(encodeURIComponent(JSON.stringify(payload))));
  }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function raf(n) {
    return new Promise(function (r) {
      var i = 0;
      function step() { if (++i >= n) { r(); } else { requestAnimationFrame(step); } }
      requestAnimationFrame(step);
    });
  }
  function rect(r, cr, scale) {
    function px(v) { return Math.round((v / scale) * 100) / 100; }
    return { x: px(r.left - cr.left), y: px(r.top - cr.top), w: px(r.width), h: px(r.height) };
  }
  function forceSlideVisible(slide) {
    // Hiding inactive pages with `display:none` and switching the active one with
    // `.slide.is-active{display:block}` is a valid contract (SKILL.md). Forcing only
    // opacity/visibility left those pages as 0x0 rectangles with blank screenshots, so
    // the page is switched on the same way the runtime does, then given the display
    // mode the deck itself uses for a visible page (block, grid, flex, ...).
    slide.classList.add('is-active');
    var display = '', i, all = document.querySelectorAll('section.slide');
    for (i = 0; i < all.length; i++) {
      var d = getComputedStyle(all[i]).display;
      if (d && d !== 'none') { display = d; break; }
    }
    if (!display) { display = 'block'; }
    slide.style.display = display;
    if (getComputedStyle(slide).display === 'none') {
      slide.style.setProperty('display', 'block', 'important');
    }
  }
  function measure() {
    var deck = document.querySelector('.deck');
    if (!deck) {
      return { error: 'no .deck canvas: wrap the pages in <div class="deck"> (H5) - without it ' +
                      'every measurement is relative to the whole document instead of the canvas' };
    }
    var slide = document.querySelector('section.slide[data-page="' + PAGE + '"]');
    if (!slide) { return { error: 'no section.slide[data-page="' + PAGE + '"] in the rendered DOM', page: PAGE }; }
    forceSlideVisible(slide);
    var cr = deck.getBoundingClientRect();
    var sr = slide.getBoundingClientRect();
    var scale = (cr.width / CANVAS_W) || 1;
    var blocks = [], truncated = false, all = slide.querySelectorAll('*'), i;
    var indexOf = new WeakMap();
    for (i = 0; i < all.length; i++) {
      if (blocks.length >= MAX_BLOCKS) { truncated = true; break; }
      var el = all[i];
      if (el.id === 'fatiao-review-data' || el.hasAttribute('data-fatiao-review')) { continue; }
      var r = el.getBoundingClientRect();
      if (r.width <= 0 && r.height <= 0) { continue; }
      var cs = getComputedStyle(el);
      var text = (el.textContent || '').replace(/\\s+/g, ' ').trim();
      // R09 needs the truth about line boxes: after the font swap the exported file
      // re-wraps on its own, and only the DOM knows how many lines the page really uses.
      var line_boxes = null;
      if (text.length) {
        try {
          var rg = document.createRange();
          rg.selectNodeContents(el);
          var rects = rg.getClientRects(), tops = {}, n = 0, ri;
          for (ri = 0; ri < rects.length; ri++) {
            if (rects[ri].width <= 0 && rects[ri].height <= 0) { continue; }
            var top = Math.round(rects[ri].top);
            if (!tops[top]) { tops[top] = 1; n++; }
          }
          line_boxes = n || null;
        } catch (e) { line_boxes = null; }
      }
      var depth = 0, p = el.parentNode;
      while (p && p !== slide) { depth++; p = p.parentNode; }
      // nearest RECORDED ancestor: depth alone cannot rebuild containment when a
      // zero-size wrapper in between was skipped, so the index is recorded (R07).
      var parent_i = -1;
      p = el.parentNode;
      while (p && p !== slide) {
        if (indexOf.has(p)) { parent_i = indexOf.get(p); break; }
        p = p.parentNode;
      }
      blocks.push({
        i: i,
        parent: parent_i,
        depth: depth,
        tag: el.tagName.toLowerCase(),
        cls: String(el.className || '').slice(0, 80),
        slot: el.getAttribute && el.getAttribute('data-slot') ? String(el.getAttribute('data-slot')).slice(0, 60) : null,
        text: text.slice(0, __TEXT_LEN__),
        has_text: text.length > 0,
        line_boxes: line_boxes,
        rect: rect(r, cr, scale),
        scroll: { w: el.scrollWidth, h: el.scrollHeight },
        client: { w: el.clientWidth, h: el.clientHeight },
        overflow: cs.overflowX + '/' + cs.overflowY,
        font_size: parseFloat(cs.fontSize) || 0,
        child_count: el.children.length,
        clipped: ((el.scrollWidth - el.clientWidth > 2 && cs.overflowX !== 'visible') ||
                  (el.scrollHeight - el.clientHeight > 2 && cs.overflowY !== 'visible'))
      });
      indexOf.set(el, i);
    }
    return {
      page: PAGE,
      canvas: { w: CANVAS_W, h: CANVAS_H },
      scale: Math.round(scale * 1000) / 1000,
      slide: rect(sr, cr, scale),
      blocks: blocks,
      truncated: truncated,
      element_count: all.length,
      overflow_blocks: blocks.filter(function (b) { return b.clipped; }).map(function (b) { return b.i; })
    };
  }
  (function () {
    var fontsOk = true, hasFonts = !!(document.fonts && document.fonts.ready);
    var ready = hasFonts ? Promise.race([document.fonts.ready, sleep(700).then(function () { fontsOk = false; })])
                         : Promise.resolve();
    ready.catch(function () { fontsOk = false; }).then(function () {
      return Promise.race([raf(2), sleep(300)]);
    }).then(function () {
      var payload;
      try { payload = measure(); }
      catch (e) { payload = { error: String((e && e.stack) || e), page: PAGE }; }
      payload.fonts_ready = fontsOk;
      payload.font_status = (document.fonts && document.fonts.status) || 'unknown';
      post(payload);
    });
  })();
})();
</script>
"""


def inject_probe(html: str, page: int, canvas: tuple[int, int]) -> str:
    """Return a copy of the deck with the probe CSS/JS baked in for `page`.

    The page number is written into the copy: nothing is passed through the URL, so a
    renderer that ignores parameters/hashes still cannot hand back page 1 for page 4.
    """
    css = (PROBE_CSS.replace("__PAGE__", str(page)))
    js = (PROBE_JS
          .replace("__PAGE__", str(page))
          .replace("__CANVAS_W__", str(canvas[0]))
          .replace("__CANVAS_H__", str(canvas[1]))
          .replace("__MAX_BLOCKS__", str(MAX_BLOCKS))
          .replace("__TEXT_LEN__", str(TEXT_LEN)))
    head_at = html.rfind("</head>")
    out = html[:head_at] + css + html[head_at:] if head_at != -1 else css + html
    body_at = out.rfind("</body>")
    return out[:body_at] + js + out[body_at:] if body_at != -1 else out + js


# ── chromium run ─────────────────────────────────────────────────────────

def _run_chrome_once(chrome: Path, page_html: Path, png: Path, canvas: tuple[int, int],
                     timeout: int) -> tuple[str, str]:
    """One headless launch. Returns (dump, stderr_tail); a timeout is a returned error."""
    png.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        str(chrome),
        "--headless=new",
        "--disable-gpu", "--no-sandbox", "--hide-scrollbars",
        "--force-device-scale-factor=1",
        "--disable-lcd-text", "--mute-audio",
        "--no-first-run", "--no-default-browser-check", "--disable-extensions",
        "--disable-background-networking", "--disable-sync", "--disable-translate",
        "--disable-remote-fonts",
        "--host-resolver-rules=MAP * ~NOTFOUND",
        f"--window-size={canvas[0]},{canvas[1]}",
        "--virtual-time-budget=5000",
        f"--screenshot={png}",
        "--dump-dom",
        page_html.resolve().as_uri(),
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True,
                              encoding="utf-8", errors="replace", timeout=timeout)
    except subprocess.TimeoutExpired:
        return "", f"chromium timed out after {timeout}s: {chrome}"
    dump = proc.stdout
    tail = proc.stderr.strip().splitlines()
    return dump, "\n".join(tail[-4:])

def run_chrome(chrome: Path, page_html: Path, png: Path, canvas: tuple[int, int],
               timeout: int = CHROME_TIMEOUT,
               attempts: int = CHROME_ATTEMPTS) -> tuple[str, str]:
    """Headless screenshot + DOM dump in ONE launch, retried once on timeout.

    Deliberately NO `--user-data-dir`: headless mode already runs on a throwaway profile,
    and passing one makes this Chrome build write its output and then never exit (measured
    on Chrome 154/macOS: the old code sat in the 120s timeout on every page).

    Headless Chrome stalls intermittently on a loaded machine (verifier measured 1/12
    renders stuck past 120s, concurrently with other agents). A stall is transient and
    fail-closed (nothing in the previous state is touched), so the SAME page copy is
    launched once more; the timeout per attempt is short enough that two attempts cost no
    more than one old attempt. The caller keeps the error text when both fail, and the
    docs say a manual re-run is always safe (state only lands after every page rendered).
    """
    dump, err = "", ""
    for attempt in range(1, max(1, attempts) + 1):
        dump, err = _run_chrome_once(chrome, page_html, png, canvas, timeout)
        if not err.startswith("chromium timed out"):
            return dump, err
        if attempt < attempts:
            print(f"warn: chromium timed out after {timeout}s - retrying the same page "
                  f"(headless Chrome stalls intermittently on loaded machines)", file=sys.stderr)
            time.sleep(CHROME_RETRY_PAUSE)
    if attempts > 1:
        return dump, f"chromium timed out after {timeout}s on {attempts} attempts: {chrome}"
    return dump, err


def parse_marker(dump: str) -> dict | None:
    m = MARKER_RE.search(dump)
    if not m:
        return None
    raw = m.group(1).strip()
    if not raw:
        return None
    try:
        return json.loads(base64.b64decode(raw).decode("utf-8"))
    except Exception:
        return None


# ── measurements -> findings ─────────────────────────────────────────────

def _text_blocks(page: dict) -> list[dict]:
    """Blocks that carry text and do not themselves contain another text block.

    DOM ancestry decides containment, not geometry: a clipped container is physically
    *smaller* than the text overflowing out of it, so a rect test would call both of them
    leaves and report the page as one big text-on-text overlap on top of the clipping it
    already reported.

    The probe records, for every block, its nearest RECORDED ancestor (`parent`, -1 when
    none) - depth alone inverts containment when a zero-size wrapper in between was
    skipped, so payloads without that field (older renders, hand-built fixtures) fall
    back to the preorder depth stack and distrust the inference whenever the supposed
    ancestor's text cannot contain the descendant's.
    """
    all_blocks = page.get("blocks", [])
    blocks = [b for b in all_blocks if b.get("has_text")]
    if not blocks:
        return []
    ancestors: dict[int, set[int]] = {}
    if any("parent" in b for b in all_blocks):
        parent_of: dict[int, int | None] = {}
        for b in all_blocks:
            parent = b.get("parent")
            parent_of[b["i"]] = parent if isinstance(parent, int) and parent >= 0 else None
        for b in all_blocks:
            chain: set[int] = set()
            seen: set[int] = set()
            parent = parent_of.get(b["i"])
            while parent is not None and parent not in seen:  # cycle guard for bad payloads
                seen.add(parent)
                chain.add(parent)
                parent = parent_of.get(parent)
            ancestors[b["i"]] = chain
    else:
        stack: list[tuple[int, int, str]] = []
        for b in all_blocks:
            depth = b.get("depth")
            if depth is None:
                continue
            while stack and stack[-1][1] >= depth:
                stack.pop()
            while stack and not _text_could_contain(stack[-1][2], b.get("text", "")):
                stack.pop()  # the supposed ancestor cannot be one: drop it and its parents
            ancestors[b["i"]] = {entry[0] for entry in stack}
            stack.append((b["i"], depth, b.get("text", "")))
    leaves: list[dict] = []
    for b in blocks:
        contained = any(other is not b and b["i"] in ancestors.get(other["i"], ()) for other in blocks)
        if not contained:
            leaves.append(b)
    return leaves

def _text_could_contain(ancestor_text: str, child_text: str) -> bool:
    """Necessary condition for DOM containment: a descendant's normalized textContent is
    a substring of its ancestor's. Untrustworthy when either snippet was cut at TEXT_LEN,
    so never disqualify then (keeps the pre-parent probe payloads at old behaviour)."""
    if len(ancestor_text) >= TEXT_LEN or len(child_text) >= TEXT_LEN:
        return True
    return child_text in ancestor_text


def _label(block: dict) -> str:
    cls = " ." + block["cls"].split()[0] if block.get("cls") else ""
    return f"<{block['tag']}{cls}>"


def _content_overflow(page: dict, b: dict, r: dict, cw: int, ch: int, scale: float) -> dict | None:
    """Ink that keeps painting past the canvas edge although the element's box fits.

    `scrollWidth/Height` on an `overflow:visible` box measures the content that paints
    outside it; `.deck`/`section.slide` are `overflow:hidden`, so that ink is cut at the
    canvas edge even though the box itself sits inside (verifier fixture: a nowrap <p>
    whose box ends at 1700px but whose text runs far past 1920px passed with findings []).
    Only a `visible` axis paints outside its box; `hidden`/`clip`/`auto`/`scroll` are
    already reported by `clipped`. Payloads without an `overflow` string keep the old
    behaviour (nothing to trust, nothing to report).
    """
    overflow = str(b.get("overflow") or "")
    if not overflow:
        return None
    axes = overflow.split("/")
    scroll, client = b.get("scroll") or {}, b.get("client") or {}
    def raw(payload: dict, key: str) -> float:
        try:
            return float(payload.get(key, 0) or 0)
        except (TypeError, ValueError):
            return 0.0
    extra_w = max(0.0, raw(scroll, "w") - raw(client, "w"))
    extra_h = max(0.0, raw(scroll, "h") - raw(client, "h"))
    spill_x = extra_w / scale if axes and axes[0].strip() == "visible" else 0.0
    spill_y = extra_h / scale if len(axes) > 1 and axes[1].strip() == "visible" else 0.0
    right = r["x"] + r["w"] + spill_x
    bottom = r["y"] + r["h"] + spill_y
    over = max(0.0, right - cw, bottom - ch)
    if over <= FINDING_TOL:
        return None
    edge = "right" if right - cw >= bottom - ch else "bottom"
    return {
        "kind": "content_overflow", "severity": "major", "page": page.get("page"),
        "detail": (f"{_label(b)} {b.get('text', '')[:40]!r} paints content {over:.0f}px past the "
                   f"{edge} edge of the {cw}x{ch} canvas (box ends at "
                   f"x={r['x'] + r['w']:.0f} y={r['y'] + r['h']:.0f}, content reaches "
                   f"x={right:.0f} y={bottom:.0f}; overflow {overflow})"),
        "prescription": ("the box fits but its text/glyphs do not: let the copy wrap (drop "
                         "white-space:nowrap), lower the font-size or widen the box; .deck and "
                         "section.slide clip at the canvas edge, so the excess is silently cut"
                         " in every export"),
    }

def _intersection(a: dict, b: dict) -> float:
    w = min(a["x"] + a["w"], b["x"] + b["w"]) - max(a["x"], b["x"])
    h = min(a["y"] + a["h"], b["y"] + b["h"]) - max(a["y"], b["y"])
    return w * h if (w > 0 and h > 0) else 0.0


def page_findings(page: dict, canvas: tuple[int, int] | None = None) -> list[dict]:
    """Hard geometry evidence measured in the browser: clipping, out-of-canvas, content
    spilled past the canvas edge, text overlap.

    These findings do not need a model verdict: the rendering either fits the canvas or it
    does not. `finalize` blocks on blocker/major, so a page that clips its own text cannot
    be delivered just because someone recorded `pass`.
    """
    if page.get("error"):
        return [{
            "kind": "render", "severity": "blocker", "page": page.get("page"),
            "detail": str(page["error"]),
            "prescription": "the page did not render: check the deck markup and re-run render",
        }]
    cw, ch = canvas or (page.get("canvas", {}).get("w", DEFAULT_CANVAS[0]),
                        page.get("canvas", {}).get("h", DEFAULT_CANVAS[1]))
    found: list[dict] = []
    try:
        scale = float(page.get("scale") or 1.0) or 1.0
    except (TypeError, ValueError):
        scale = 1.0
    slide = page.get("slide")
    if isinstance(slide, dict) and (slide.get("w", 0) <= 0 or slide.get("h", 0) <= 0):
        # Fail-closed backstop for the display-hiding regression: if the page still has no
        # visible box after the probe forced it on, nothing on it was measurable and a
        # blank screenshot must never count as evidence.
        found.append({
            "kind": "render", "severity": "blocker", "page": page.get("page"),
            "detail": (f"the page measured {slide.get('w', 0):.0f}x{slide.get('h', 0):.0f}px - "
                       "the slide has no visible box, so nothing on it could be checked"),
            "prescription": ("make the page visible through the deck's own switch (`class=slide` + "
                             "`.is-active`, or the display rule the other pages use); review.py "
                             "already forces the page on, so a 0-sized slide means it is hidden "
                             "by some other rule - fix that, then re-render"),
        })
    for b in page.get("blocks", []):
        r = b["rect"]
        if b.get("clipped"):
            dx = max(0.0, b["scroll"]["w"] - b["client"]["w"])
            dy = max(0.0, b["scroll"]["h"] - b["client"]["h"])
            found.append({
                "kind": "clipped", "severity": "major", "page": page.get("page"),
                "detail": (f"{_label(b)} {b.get('text', '')[:40]!r} is clipped inside its own box "
                           f"(overflow {b['overflow']}, {dx:.0f}x{dy:.0f}px hidden)"),
                "prescription": ("shorten the copy, raise the box height or lower the font-size; "
                                 "do NOT unlock overflow on .deck or section.slide - only leaf text "
                                 "containers may drop overflow:hidden"),
            })
        out = max(0.0, -r["x"], r["x"] + r["w"] - cw, -r["y"], r["y"] + r["h"] - ch)
        if out > FINDING_TOL:
            found.append({
                "kind": "out_of_canvas", "severity": "major", "page": page.get("page"),
                "detail": (f"{_label(b)} sits {out:.0f}px outside the {cw}x{ch} canvas "
                           f"(x={r['x']:.0f} y={r['y']:.0f} w={r['w']:.0f} h={r['h']:.0f})"),
                "prescription": (f"move it back inside the canvas or resize it; the deck is {cw}x{ch} "
                                 "and .slide clips at the edge"),
            })
            continue  # the box already left the canvas; do not double-report its ink
        spill = _content_overflow(page, b, r, cw, ch, scale)
        if spill:
            found.append(spill)
    leaves = _text_blocks(page)
    # The probe records each block's nearest RECORDED ancestor. When that field is present
    # the real parent/child pairs are already gone from `leaves`, so two prefixes here are
    # two independent DOM subtrees painting the same copy; suppressing them would hide a
    # real overlap (verifier fixture: `Q3` vs `Q3 results`, both parent=-1, 75k px2 deep).
    # Only the depth-stack fallback (no `parent` in the payload) has to guess containment.
    containment_known = any("parent" in b for b in page.get("blocks", []))
    for i in range(len(leaves)):
        for j in range(i + 1, len(leaves)):
            a, b = leaves[i], leaves[j]
            if a.get("clipped") or b.get("clipped"):
                continue  # already reported as clipping; the child text is not a second defect
            ta, tb = a.get("text", ""), b.get("text", "")
            if not containment_known and ta and tb and (ta.startswith(tb) or tb.startswith(ta)):
                continue  # same copy painted twice by a parent/child pair the probe skipped
            inter = _intersection(a["rect"], b["rect"])
            smaller = min(a["rect"]["w"] * a["rect"]["h"], b["rect"]["w"] * b["rect"]["h"])
            if smaller <= 0 or inter < OVERLAP_MIN_PX2 or inter < smaller * OVERLAP_RATIO:
                continue
            found.append({
                "kind": "overlap", "severity": "major", "page": page.get("page"),
                "detail": (f"text {_label(a)} {a.get('text', '')[:24]!r} overlaps "
                           f"{_label(b)} {b.get('text', '')[:24]!r} by {inter:.0f}px2"),
                "prescription": ("separate the two text blocks (move or resize one) or make the page a "
                                 "single-block layout; overlapping text is unreadable in every export"),
            })
    found.extend(_occupancy_findings(page, cw, ch))
    return found


def _text_band_metrics(page: dict, cw: int, ch: int) -> dict:
    """Sparse-band / occupancy numbers for one page, all in canvas pixels."""
    blocks = page.get("blocks", [])
    texts = [b for b in blocks if b.get("has_text") and isinstance(b.get("rect"), dict)]
    texts.sort(key=lambda b: b["rect"]["y"])
    bands: list[list[float]] = []
    for b in texts:
        r = b["rect"]
        top, bottom = r["y"], r["y"] + r["h"]
        if bands and top <= bands[-1][1]:
            bands[-1][1] = max(bands[-1][1], bottom)
        else:
            bands.append([top, bottom])
    max_gap = 0.0
    for i in range(len(bands) - 1):
        max_gap = max(max_gap, bands[i + 1][0] - bands[i][1])
    area = 0.0
    for b in texts:
        r = b["rect"]
        area += max(0.0, r["w"]) * max(0.0, r["h"])
    denom = float(cw * ch) or 1.0
    return {
        "text_blocks": len(texts),
        "bands": len(bands),
        "max_blank_band_px": round(max_gap, 1),
        "max_blank_band_ratio": round(min(1.0, max_gap / (ch or 1)), 4),
        "text_area_ratio": round(min(1.0, area / denom), 4),
    }


def richness_metrics(page: dict) -> int:
    """Visual events on the page (text blocks + svg/img marks + cards/pills).

    A number the model can steer on: a page that is all text (low richness) and a page that is all
    decoration (a card on every slot) both read as generated. Reported in render.json and the
    `render --json` output, never a gate on its own.
    """
    count = 0
    for b in page.get("blocks", []):
        tag = str(b.get("tag", "")).lower()
        classes = set(str(b.get("cls") or "").split())
        if b.get("has_text"):
            count += 1
        if tag in ("svg", "rect", "circle", "path", "polyline", "line", "img", "figure"):
            count += 1
        if classes & {"card", "card-soft", "card-outline", "card-accent", "pill", "pill-accent"}:
            count += 1
    return count


def _card_like(cls: str) -> bool:
    return bool(set(cls.split()) & {"card", "card-soft", "card-outline", "card-accent"})


def _occupancy_findings(page: dict, cw: int, ch: int) -> list[dict]:
    """Whitespace defects a screenshot alone tends to miss: an empty card, a dead middle band.

    Deliberately conservative so a title slide or a single-block page never fires: an empty card
    only counts when it covers >=4% of the canvas, and a blank band only on a page with at least
    three text blocks (so the ordinary cover/lede page is untouched).
    """
    found: list[dict] = []
    denom = float(cw * ch) or 1.0
    for b in page.get("blocks", []):
        cls = str(b.get("cls") or "")
        if not _card_like(cls):
            continue
        if b.get("has_text") or int(b.get("child_count") or 0) > 0:
            continue
        r = b.get("rect") or {}
        area = max(0.0, r.get("w", 0)) * max(0.0, r.get("h", 0))
        if area < denom * EMPTY_CARD_MIN_RATIO:
            continue
        found.append({
            "kind": "empty_card", "severity": "major", "page": page.get("page"),
            "detail": (f"{_label(b)} is an empty card ({r.get('w', 0):.0f}x{r.get('h', 0):.0f}px, "
                       f"no text and no children) - a hollow surface reads as generated"),
            "prescription": ("put real content in the card, drop the border, or delete it; an "
                             "outline with nothing inside is the classic AI-slide placeholder"),
        })
    metrics = _text_band_metrics(page, cw, ch)
    if metrics["text_blocks"] >= SPARSE_BAND_MIN_BLOCKS \
            and metrics["max_blank_band_px"] > ch * SPARSE_BAND_RATIO:
        found.append({
            "kind": "sparse_band", "severity": "major", "page": page.get("page"),
            "detail": (f"a {metrics['max_blank_band_px']:.0f}px blank band "
                       f"({metrics['max_blank_band_ratio'] * 100:.0f}% of the canvas) sits between "
                       f"two blocks of text - the page is split in half"),
            "prescription": ("move the two groups together, add the missing middle content, or "
                             "split the page; a deliberate single-block cover has only one band "
                             "and never fires"),
        })
    return found


def truncation_problem(page: dict) -> str | None:
    """Why a page that hit the block cap cannot be delivered, or None when it measured all.

    The probe stops recording at `MAX_BLOCKS` elements and sets `truncated`; everything
    after the cap - a clipped box, an overlap, a spill - is never measured, so `findings`
    can be empty for a page with real defects (verifier finding: 700 leading spans hid a
    clipped text block and `finalize` still printed OK). A partial geometry reading can
    never prove a page clean, so `render` fails such a page and `finalize` blocks a
    `render.json` that carries one (defense in depth, like the page-inventory check).
    """
    if not page.get("truncated"):
        return None
    measured = len(page.get("blocks") or [])
    total = page.get("element_count")
    return (f"page {page.get('page')} has more than the {MAX_BLOCKS}-block measurement cap "
            f"({measured} of {total} element(s) measured) - the geometry readings are "
            f"partial, so a defect after the cap (a clipped box, an overlap, a spill) "
            f"would never be found")

# ── state files ──────────────────────────────────────────────────────────

def out_dir(raw: str | Path) -> Path:
    path = Path(raw)
    resolved = (Path.cwd() / path).resolve() if not path.is_absolute() else path.resolve()
    try:
        resolved.relative_to(ROOT.resolve())
    except ValueError:
        return resolved
    raise SystemExit(f"refusing to write review state inside the skill folder ({resolved}); "
                     f"use a .review/ directory in the session cwd")


def load_render(review_dir: Path) -> dict:
    path = review_dir / "render.json"
    if not path.is_file():
        raise SystemExit(f"no render state at {path} - run: "
                         f"{prescribe(f'review render <deck.html> --out {review_dir}')}")
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        raise SystemExit(f"{path} is not readable JSON ({exc}) - re-run render")


def read_reviews(review_dir: Path) -> list[dict]:
    path = review_dir / "reviews.jsonl"
    if not path.is_file():
        return []
    rows: list[dict] = []
    for lineno, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        line = line.strip()
        if not line:
            continue
        try:
            rows.append(json.loads(line))
        except Exception:
            print(f"warn: {path}:{lineno} is not valid JSON - ignored", file=sys.stderr)
    return rows


def append_review(review_dir: Path, name: str, row: dict) -> None:
    review_dir.mkdir(parents=True, exist_ok=True)
    with (review_dir / name).open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(row, ensure_ascii=False) + "\n")


# ── render ───────────────────────────────────────────────────────────────

def cmd_render(args: argparse.Namespace) -> int:
    deck = Path(args.deck)
    if not deck.is_file():
        print(f"FAIL no such deck: {deck}", file=sys.stderr)
        return 1
    review_dir = out_dir(args.out)
    html = deck.read_text(encoding="utf-8", errors="replace")
    problem = page_inventory_problem(html)
    if problem:
        print(f"FAIL {problem}", file=sys.stderr)
        print('  fix: every page is <section class="slide" data-page="N"> (1..N); a '
              "<section data-page> without the slide class must be given the class or have "
              "its data-page removed (references/review.md §3), then re-run render",
              file=sys.stderr)
        return 1
    asset = local_asset_problem(html)
    if asset:
        print(f"FAIL {asset}", file=sys.stderr)
        print("  fix: a deck ships as ONE self-contained HTML file - `deck.py inline <file>` "
              "rewrites <img src>, srcset, SVG <image href>, data-logo and a CSS url() in "
              "<style>/style=; everything else (CSS @import, <link rel=stylesheet>, "
              "<script src>, <video src|poster>, <input type=image src>, legacy "
              "background=, <iframe src|srcdoc>, and any image-set() whose target "
              "comes from var()/env()) must be dropped or turned into a data: URL by "
              "hand, then re-run render", file=sys.stderr)
        return 1
    pages = deck_pages(html)
    if not pages:
        print("FAIL no <section data-page=N> pages found in " + str(deck), file=sys.stderr)
        return 1
    canvas = canvas_size(html)
    chrome = find_chrome()
    if chrome is None:
        print(f"no Chromium/Chrome found for rendering ({CHROME_ENV} is not set)", file=sys.stderr)
        print(chrome_report(), file=sys.stderr)
        return 2
    review_dir.mkdir(parents=True, exist_ok=True)
    # Everything goes through tmp/ until every page rendered: the previous render.json and
    # pages/*.png are only replaced once there are no problems, so a failed run leaves the
    # old evidence intact (references/review.md §1) instead of half-overwriting it.
    tmp = review_dir / "tmp"
    shutil.rmtree(tmp, ignore_errors=True)  # leftovers of a crashed run
    tmp.mkdir(parents=True, exist_ok=True)
    staged = tmp / "pages"
    started = time.time()
    infos: list[dict] = []
    problems: list[str] = []
    for n in pages:
        page_html = tmp / f"page-{n}.html"
        page_html.write_text(inject_probe(html, n, canvas), encoding="utf-8")
        png = staged / f"page-{n}.png"
        dump, err_tail = run_chrome(chrome, page_html, png, canvas)
        payload = parse_marker(dump)
        if payload is None:
            problems.append(
                f"page {n}: probe payload missing from the DOM dump - the deck may block scripts "
                f"or Chromium failed. chrome said: {err_tail or '(nothing)'}"
            )
            continue
        if payload.get("error"):
            problems.append(f"page {n}: {payload['error']}")
            continue
        if not png.is_file():
            problems.append(f"page {n}: chromium wrote no screenshot ({err_tail or 'no stderr'})")
            continue
        info = {
            "page": n,
            "png": f"pages/page-{n}.png",
            "png_sha1": sha1_file(png),
            "png_bytes": png.stat().st_size,
            "fonts_ready": bool(payload.get("fonts_ready")),
            "font_status": payload.get("font_status"),
            "scale": payload.get("scale"),
            "slide": payload.get("slide"),
            "blocks": payload.get("blocks", []),
            "truncated": bool(payload.get("truncated")),
            "element_count": payload.get("element_count"),
            "overflow_blocks": payload.get("overflow_blocks", []),
            "measure_seconds": round(time.time() - started, 2),
        }
        metrics = _text_band_metrics(info, canvas[0], canvas[1])
        metrics["richness"] = richness_metrics(info)
        info["occupancy"] = metrics
        info["findings"] = page_findings(info, canvas)
        truncated = truncation_problem(info)
        if truncated:
            problems.append(truncated + ". Split or simplify the page so it stays under the "
                                     "cap, then re-run render")
            continue
        infos.append(info)
    if problems:
        for p in problems:
            print(f"FAIL {p}", file=sys.stderr)
        shutil.rmtree(tmp, ignore_errors=True)
        return 1
    # Every page rendered: commit. PNGs move into pages/ first, then render.json is
    # rewritten; a crash between the two leaves new PNGs against the old render.json,
    # which finalize already refuses ("evidence missing ... is gone or changed").
    pages_dir = review_dir / "pages"
    pages_dir.mkdir(parents=True, exist_ok=True)
    for n in pages:
        os.replace(staged / f"page-{n}.png", pages_dir / f"page-{n}.png")
    render = {
        "deck": str(deck),
        "deck_sha": sha1_file(deck),
        "shared_hash": shared_hash(html),
        "canvas": {"w": canvas[0], "h": canvas[1]},
        "chromium": str(chrome),
        "rendered_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "seconds": round(time.time() - started, 2),
        "pages": infos,
    }
    (review_dir / "render.json").write_text(json.dumps(render, ensure_ascii=False, indent=1), encoding="utf-8")
    shutil.rmtree(tmp, ignore_errors=True)
    if getattr(args, "json", False):
        print(json.dumps(render, ensure_ascii=False, indent=1))
        return 0
    print(f"wrote {review_dir / 'render.json'} ({len(infos)} pages, {(review_dir / 'render.json').stat().st_size} bytes)")
    for info in infos:
        n_find = len(info["findings"])
        worst = ""
        if n_find:
            worst = " - " + "; ".join(f"{f['kind']}({f['severity']})" for f in info["findings"][:3])
        print(f"  page {info['page']}: {info['png']} ({info['png_bytes']} bytes, "
              f"{'fonts ready' if info['fonts_ready'] else 'FONTS NOT READY'}, "
              f"{len(info['blocks'])} blocks, richness={info['occupancy']['richness']}, "
              f"blank={info['occupancy']['max_blank_band_ratio'] * 100:.0f}%){worst}")
    return 0


# ── record ───────────────────────────────────────────────────────────────

def load_issues(raw: str | None) -> list[dict]:
    if not raw:
        return []
    text = raw
    if not raw.lstrip().startswith(("[", "{")):
        path = Path(raw)
        if not path.is_file():
            raise SystemExit(f"--issues file not found: {path}")
        text = path.read_text(encoding="utf-8")
    try:
        data = json.loads(text)
    except Exception as exc:
        raise SystemExit(f"--issues is not valid JSON: {exc}")
    if isinstance(data, dict):
        data = data.get("issues", [])
    if not isinstance(data, list):
        raise SystemExit("--issues must be a JSON list of issues (or {\"issues\": [...]})")
    out: list[dict] = []
    for idx, item in enumerate(data, 1):
        if not isinstance(item, dict):
            raise SystemExit(f"issue #{idx} is not an object")
        for field in ("severity", "description", "suggested_fix"):
            if not str(item.get(field, "")).strip():
                raise SystemExit(f"issue #{idx} is missing `{field}` (every issue needs "
                                 f"severity + description + suggested_fix)")
        sev = str(item["severity"]).strip().lower()
        if sev not in SEVERITIES:
            raise SystemExit(f"issue #{idx} severity {sev!r} not in {SEVERITIES}")
        slide = item.get("slide")
        if not isinstance(slide, int) or isinstance(slide, bool) or slide < 0:
            raise SystemExit(f"issue #{idx} needs `slide` as a non-negative integer "
                             f"(0 = whole deck, 1..N = page)")
        keep = {k: item[k] for k in ("severity", "slide", "description", "suggested_fix") if k in item}
        for extra in ("kind", "rule", "detail"):
            if extra in item:
                keep[extra] = item[extra]
        keep["severity"] = sev
        out.append(keep)
    return out


def issue_slide_problem(issues: list[dict], rendered: set[int]) -> str | None:
    """An issue may anchor to the whole deck (0) or to a page the render produced.

    `load_issues` only validates the type; an anchor for a page this render never had
    (verifier: `slide: 5` on a 3-page render) would otherwise ride into a record and
    point whoever reads it at a nonexistent page.
    """
    for idx, issue in enumerate(issues, 1):
        slide = issue.get("slide")
        if slide == 0 or slide in rendered:
            continue
        known = ", ".join(str(n) for n in sorted(rendered)) or "none"
        return (f"issue #{idx} anchors to slide {slide}, which the last render does not have "
                f"(rendered pages: {known}; use 0 for the whole deck)")
    return None

def cmd_record(args: argparse.Namespace) -> int:
    review_dir = out_dir(args.out)
    render = load_render(review_dir)
    if args.verdict not in VERDICTS:
        print(f"FAIL verdict {args.verdict!r} not in {VERDICTS}", file=sys.stderr)
        return 1
    if not args.summary.strip():
        print("FAIL --summary must not be empty", file=sys.stderr)
        return 1
    deck = Path(render["deck"])
    if not deck.is_file():
        print(f"FAIL the rendered deck no longer exists: {deck}", file=sys.stderr)
        return 1
    if sha1_file(deck) != render["deck_sha"]:
        print(f"FAIL {deck} changed since the last render - re-run: "
              f"{prescribe(f'review render {deck} --out {review_dir}')}", file=sys.stderr)
        return 1
    kind = args.kind
    page_entry = next((p for p in render["pages"] if p["page"] == args.slide), None)
    if kind == "page" and page_entry is None:
        known = ", ".join(str(p["page"]) for p in render["pages"])
        print(f"FAIL slide {args.slide} is not in the last render (pages: {known})", file=sys.stderr)
        return 1
    if kind == "export" and page_entry is None and args.slide != 0:
        print(f"FAIL export review slide must be 0 (whole deck) or a rendered page number",
              file=sys.stderr)
        return 1
    issues = load_issues(args.issues)
    rendered = {p["page"] for p in render["pages"]
                if isinstance(p.get("page"), int) and not isinstance(p.get("page"), bool)}
    anchor = issue_slide_problem(issues, rendered)
    if anchor:
        print(f"FAIL {anchor}", file=sys.stderr)
        return 1
    hard = [i for i in issues if i["severity"] in ("blocker", "major")]
    if args.verdict == "pass" and hard:
        print(f"FAIL verdict=pass cannot coexist with {len(hard)} blocker/major issue(s): "
              + "; ".join(f"slide {i['slide']} {i['severity']} {i['description']}" for i in hard[:3]),
              file=sys.stderr)
        return 1
    if args.verdict in ("fail", "unjudgeable") and not issues:
        print(f"FAIL verdict={args.verdict} needs at least one --issues entry "
              f"(what is wrong, where, and what to change)", file=sys.stderr)
        return 1
    row = {
        "ts": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "kind": kind,
        "slide": args.slide,
        "verdict": args.verdict,
        "summary": args.summary.strip(),
        "issues": issues,
        "shared_hash": render["shared_hash"],
        "deck_sha": render["deck_sha"],
        "render_sha1": page_entry["png_sha1"] if page_entry else None,
    }
    name = "reviews.jsonl" if kind == "page" else "export-reviews.jsonl"
    append_review(review_dir, name, row)
    print(f"recorded {kind} slide={args.slide} verdict={args.verdict} -> {review_dir / name}")
    return 0


# ── finalize ─────────────────────────────────────────────────────────────

def _latest(rows: list[dict], predicate) -> dict | None:
    match = [r for r in rows if predicate(r)]
    return match[-1] if match else None


def _print_issues(issues: list[dict], indent: str = "      ") -> None:
    for i in issues:
        where = f"slide {i.get('slide', 0)}" if i.get("slide") else "deck"
        print(f"{indent}[{i.get('severity', 'major')}] {where}: {i.get('description', '(no description)')}")
        print(f"{indent}  fix: {i.get('suggested_fix', '(no suggested fix)')}")


def cmd_finalize(args: argparse.Namespace) -> int:
    review_dir = out_dir(args.out)
    render = load_render(review_dir)
    blocked = False
    deck = Path(render["deck"])
    print(f"finalize: {len(render['pages'])} pages, deck={render['deck']}, "
          f"shared_hash={render['shared_hash'][:12]}")
    if not deck.is_file():
        print(f"BLOCKED: the rendered deck no longer exists: {deck}")
        return 1
    if sha1_file(deck) != render["deck_sha"]:
        print(f"BLOCKED: {deck} changed after the last render - the evidence is stale")
        print(f"  prescription: {prescribe(f'review render {deck} --out {review_dir}')}")
        return 1
    html = deck.read_text(encoding="utf-8", errors="replace")
    current_hash = shared_hash(html)
    if current_hash != render["shared_hash"]:
        print(f"BLOCKED: shared CSS/fonts/images changed since the render "
              f"({render['shared_hash'][:12]} -> {current_hash[:12]}) - all page reviews are void")
        print(f"  prescription: {prescribe(f'review render {deck} --out {review_dir}')}")
        return 1
    # Defense in depth for render.json written before the inventory gate existed: a live
    # page the renderer could not address must never ride an OK out of finalize.
    problem = page_inventory_problem(html)
    if problem:
        print(f"BLOCKED: {problem}")
        print(f"  prescription: give every page its own data-page and re-render: "
              f"{prescribe(f'review render {deck} --out {review_dir}')}")
        return 1
    asset = local_asset_problem(html)
    if asset:
        print(f"BLOCKED: {asset}")
        print("  prescription: inline every local file (`deck.py inline <file>` rewrites "
              "<img src>, srcset, SVG <image href>, data-logo and a CSS url() in "
              "<style>/style=; CSS @import, <link rel=stylesheet>, <script src>, "
              "<video src|poster>, <input type=image src>, legacy background=, "
              "<iframe src|srcdoc> and a var()/env()-indirected image-set() need "
              "hand-inlining) and re-render")
        return 1
    # render.json is plain JSON on disk: re-derive what the deck itself can prove before
    # trusting it (verifier findings: an edited `findings: []`, a dropped page list and a
    # swapped canvas each rode an OK out of this gate).
    deck_canvas = canvas_size(html)
    stated = render.get("canvas") or {}
    if (stated.get("w"), stated.get("h")) != deck_canvas:
        print(f"BLOCKED: render.json was measured for a {stated.get('w')}x{stated.get('h')} canvas "
              f"but this deck is {deck_canvas[0]}x{deck_canvas[1]} - the measurements describe "
              f"another deck")
        print(f"  prescription: {prescribe(f'review render {deck} --out {review_dir}')}")
        return 1
    expected_pages = deck_pages(html)
    if not expected_pages:
        # A deck whose pages are not addressable `<section data-page=N>` at all can never
        # be covered, so `[] == []` must not read as "every page rendered" (verifier
        # finding: two live `<div class=slide data-page=N>` pages and a hand-built
        # `{"pages": []}` rode a vacuous coverage check out of finalize).
        print("BLOCKED: this deck has no addressable <section data-page=N> pages - "
              "there is nothing render.json could have covered")
        print(f"  prescription: wrap every page in <section class=\"slide\" data-page=\"N\"> "
              f"and re-render: {prescribe(f'review render {deck} --out {review_dir}')}")
        return 1
    rendered_pages = sorted(p["page"] for p in render["pages"]
                            if isinstance(p.get("page"), int) and not isinstance(p.get("page"), bool))
    if rendered_pages != expected_pages:
        print(f"BLOCKED: render.json covers page(s) {rendered_pages or 'none'} but the deck has "
              f"page(s) {expected_pages or 'none'} - every page must be rendered and reviewed")
        print(f"  prescription: {prescribe(f'review render {deck} --out {review_dir}')}")
        return 1
    rows = read_reviews(review_dir)

    for page in render["pages"]:
        n = page["page"]
        # A page whose geometry was only partially measured cannot be proven clean: the
        # blocks after the cap were never looked at. Block it before anything else about
        # the page is read (verifier finding: 700 spans hid a clipped block and the gate
        # still printed the OK line).
        truncated = truncation_problem(page)
        if truncated:
            blocked = True
            print(f"  {truncated}")
            print(f"    prescription: split or simplify the page so it stays under the "
                  f"{MAX_BLOCKS}-element cap, then "
                  f"{prescribe(f'review render {deck} --out {review_dir}')}")
            continue
        png_path = review_dir / page["png"]
        # Findings are re-derived from the recorded block measurements instead of trusting
        # the stored list: an edited `findings: []` must not silence a measured defect.
        derived = page_findings(page, deck_canvas)
        if (json.dumps(page.get("findings"), sort_keys=True, default=str)
                != json.dumps(derived, sort_keys=True, default=str)):
            blocked = True
            print(f"  page {n}: BLOCKED - the stored findings do not match the recorded block "
                  f"measurements (render.json was edited after the render)")
            print(f"    prescription: {prescribe(f'review render {deck} --out {review_dir}')}")
        findings = [f for f in derived if f["severity"] in ("blocker", "major")]
        if not png_path.is_file() or sha1_file(png_path) != page["png_sha1"]:
            blocked = True
            print(f"  page {n}: evidence missing ({png_path} is gone or changed)")
            print(f"    prescription: {prescribe(f'review render {deck} --out {review_dir}')}")
            continue
        review = _latest(rows, lambda r, n=n: (r.get("kind") == "page" and r.get("slide") == n
                                               and r.get("shared_hash") == current_hash
                                               and r.get("render_sha1") == page["png_sha1"]))
        stale = _latest(rows, lambda r, n=n: r.get("kind") == "page" and r.get("slide") == n)
        status = "pass" if review and review.get("verdict") == "pass" else (
            review.get("verdict") if review else "unreviewed")
        head = f"  page {n}: {status}"
        if review:
            head += f" ({review['ts']}: {review['summary'][:60]})"
        print(head)
        if review and review["verdict"] == "pass" and any(
                i["severity"] in ("blocker", "major") for i in review.get("issues", [])):
            blocked = True
            print("    ERROR: verdict=pass carries a blocker/major issue - the record is invalid")
            _print_issues(review.get("issues", []))
        if review and review["verdict"] in ("fail", "unjudgeable"):
            blocked = True
            _print_issues(review.get("issues", []))
        if findings:
            blocked = True
            print(f"    BLOCKED by the render measurements ({len(findings)} finding(s)):")
            for f in findings:
                print(f"      [major] {f['kind']}: {f['detail']}")
                print(f"        fix: {f['prescription']}")
        if review is None:
            blocked = True
            reason = "no review at all" if stale is None else (
                "recorded against different shared CSS/fonts/images" if stale.get("shared_hash") != current_hash
                else "recorded against an older render of this page")
            print(f"    BLOCKED: {reason}")
            print(f"    prescription: {prescribe(f'review record --slide {n} ')}--verdict pass "
                  f"--summary 'what you checked' [--issues issues.json]")

    if args.after_export:
        export_rows = read_reviews(review_dir)
        export_path = review_dir / "export-reviews.jsonl"
        if export_path.is_file():
            for line in export_path.read_text(encoding="utf-8").splitlines():
                if line.strip():
                    try:
                        export_rows.append(json.loads(line))
                    except Exception:
                        pass
        export = _latest(export_rows, lambda r: (r.get("kind") == "export"
                                                 and r.get("shared_hash") == current_hash
                                                 and r.get("deck_sha") == render["deck_sha"]))
        if export is None:
            blocked = True
            print("  export: unreviewed")
            print("    prescription: export the deck, look at the exported artifact, then "
                  f"{prescribe('review record --kind export --slide 0 --verdict pass ')}"
                  "--summary 'what you checked'")
        elif export.get("verdict") != "pass":
            blocked = True
            print(f"  export: {export.get('verdict')} - {export.get('summary', '')[:60]}")
            _print_issues(export.get("issues", []))
        elif any(i["severity"] in ("blocker", "major") for i in export.get("issues", [])):
            blocked = True
            print("  export: verdict=pass carries a blocker/major issue - the record is invalid")
            _print_issues(export.get("issues", []))
        else:
            print(f"  export: pass ({export.get('ts', '')}: {export.get('summary', '')[:60]})")

    if blocked:
        print("BLOCKED: fix the pages above, re-render, and re-record before artifact.import")
        return 1
    print("OK: every page has a fresh pass and the render measurements are clean - safe to import")
    return 0


# ── cli ──────────────────────────────────────────────────────────────────

def main() -> None:
    reconfigure_stdio()
    ap = argparse.ArgumentParser(prog="review.py", description="render -> record -> finalize delivery gate")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_r = sub.add_parser("render", help="screenshot + measure every page with a real Chromium")
    p_r.add_argument("deck", type=Path)
    p_r.add_argument("--out", type=Path, default=DEFAULT_OUT)
    p_r.add_argument("--json", action="store_true",
                     help="print the render document (blocks, findings, richness, occupancy) as JSON")
    p_r.set_defaults(fn=cmd_render)

    p_rec = sub.add_parser("record", help="append one page/deck review")
    p_rec.add_argument("--slide", type=int, required=True)
    p_rec.add_argument("--verdict", required=True, choices=VERDICTS)
    p_rec.add_argument("--summary", required=True)
    p_rec.add_argument("--issues", default=None, metavar="issues.json")
    p_rec.add_argument("--kind", default="page", choices=("page", "export"))
    p_rec.add_argument("--out", type=Path, default=DEFAULT_OUT)
    p_rec.set_defaults(fn=cmd_record)

    p_f = sub.add_parser("finalize", help="fail-closed delivery gate (exit 0 = safe to import)")
    p_f.add_argument("--after-export", action="store_true",
                     help="also require a fresh pass on the exported artifact (R09)")
    p_f.add_argument("--out", type=Path, default=DEFAULT_OUT)
    p_f.set_defaults(fn=cmd_finalize)

    args = ap.parse_args()
    raise SystemExit(args.fn(args))


if __name__ == "__main__":
    main()
