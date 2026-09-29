#!/usr/bin/env python3
"""Lint an html-deck HTML file against ONLY the HARD rules (H1–H7).

Fails closed: exit 0 iff the file passes every check; non-zero otherwise.

What is checked (exactly; nothing else):
  H1  gradient-text / background-clip:text, in SLIDE MARKUP only (inline and via a class)
  H2  box-shadow | backdrop-filter | mix-blend-mode | <canvas> | http(s) img src, in SLIDE MARKUP only
  H3  export-safe type (a) font-size >=48px needs line-height >=1.15,
      (b) letter-spacing no tighter than -0.04em,
      (c) no min-width inside a slide,
      (d) no inline position on <section class="slide"> itself
  H4  raw hex #[0-9a-f]{3,8} literal inside any <section class="slide">…</section>, or declared by a
      single-class CSS rule that a slide element actually wears
  H5  the pages live in a <div class="deck"> canvas
  H6  font-family whitelist: only the families the skill ships/imports (assets/fonts.css) plus
      generic/system fallbacks; scanned in <style> blocks (including `@import`), `style="…"`
      attributes, SVG `font-family="…"` presentation attributes and stylesheet `<link href>` — a
      violation names the closest metric-compatible shipped family, and visible slide text or a
      stray attribute that merely CONTAINS the text `family=X` is never read as a declaration
  H7  no hand-drawn charts: >=3 sibling <div>/<span> that differ only in height/width (height or
      min-height, inline style or the classes they wear; colour/margin differences do not hide the
      group) and carry no data-chart marker — charts are inline SVG from references/graphics.md,
      with real values

H3/H4 also cover the CSS rules a slide element actually matches — single-class (`.big{…}`),
compound (`.a.b{…}`), id (`#big{…}`), attribute (`[data-big]{…}`) and plain-pseudo (`.big:hover{…}`)
selectors — so a violation cannot hide from the inline-only scan (issue #7 F08, re-audited in R10);
the class attribute is matched case-insensitively and with either quote style, as HTML requires,
and `var(--…)` is resolved against the document's own custom properties. The listed ceilings are
element-only rules (`h1{…}`), descendant/child chains (`.hero .caption`) and functional
pseudo-classes (`:not(…)`): a static pass cannot know which element wins, and guessing produced
false positives on the shipped templates. Declarations are merged with `!important` precedence
(importance first, then source order, then inline), the way CSS actually resolves them — merging by
source order alone let `.big{font-size:96px!important}` lose to `.small{font-size:24px}` on the same
element. The deck shell is not checked: fonts.css/base.css are the design system's
own rules, and flagging them made every template-generated deck fail. The inlined design system that
assemble_deck.py writes carries the `html-ppt ::` banner and is skipped wholesale.
See references/constraints.md for the WHY behind each rule.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

try:  # same directory; direct invocation also puts it on sys.path[0]
    from runner import reconfigure_stdio

except ImportError:  # pragma: no cover - defensive only
    def reconfigure_stdio() -> None:  # type: ignore[misc]
        pass

# Reusable regexes
SLIDE_RE = re.compile(r'<section\b[^>]*\bclass="[^"]*\bslide\b[^"]*"[^>]*>.*?</section>', re.S | re.I)
STYLE_ATTR_RE = re.compile(r'''style\s*=\s*(?:"([^"]*)"|'([^']*)')''', re.I)
CLASS_ATTR_RE = re.compile(r'''class\s*=\s*(?:"([^"]*)"|'([^']*)')''', re.I)

def _attr_value(m: re.Match[str]) -> str:
    """Value of a two-alternative quote-agnostic attribute match (double quote first)."""
    return m.group(1) if m.group(1) is not None else (m.group(2) or "")

def _class_attr(attrs: str) -> list[str]:
    """Class names of an element start tag; HTML attribute names are case-insensitive."""
    m = CLASS_ATTR_RE.search(attrs)
    return _attr_value(m).split() if m else []
HEX_RE = re.compile(r'#[0-9a-fA-F]{3,8}\b')
# For H3 letter-spacing interpretation
EM_RE = re.compile(r'^\s*(-?[0-9.]+)em\s*$', re.I)
PX_RE = re.compile(r'^\s*(-?[0-9.]+)px\s*$', re.I)

GRADIENT_TEXT_RE = re.compile(r'\bgradient-text\b', re.I)
BG_CLIP_TEXT_RE = re.compile(r'background-clip\s*:\s*text', re.I)


def parse_html(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def extract_slides(html: str) -> list[tuple[str, int]]:
    """Return list of (slide_outer_html, start_index)."""
    out = []
    for m in SLIDE_RE.finditer(html):
        out.append((m.group(0), m.start()))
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
        for rule in re.finditer(r"([^{}]+)\{([^}]*)\}", block):
            if not re.search(r"(?:-webkit-)?background-clip\s*:\s*text", rule.group(2), re.I):
                continue
            for cls in re.findall(r"\.([A-Za-z][\w-]*)", rule.group(1)):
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
SIMPLE_CLASS_SELECTOR_RE = re.compile(r"([A-Za-z][\w-]*)?((?:\.[A-Za-z][\w-]*)+)")
ELEMENT_START_TAG_RE = re.compile(r"<([a-zA-Z][\w:-]*)\b([^>]*)>")
HTML_TAG_RE = re.compile(r"<(/?)([a-zA-Z][\w:-]*)\b([^>]*?)(/?)>", re.S)
VOID_HTML_TAGS = frozenset({
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link",
    "meta", "param", "source", "track", "wbr",
})
LEADING_NUMBER_RE = re.compile(r"^\s*(-?[0-9.]+)")


def author_style_blocks(html: str) -> list[str]:
    """<style> blocks a human/agent wrote, i.e. everything that is not the inlined design system."""
    return [b for b in STYLE_BLOCK_RE.findall(html) if DESIGN_SYSTEM_BANNER not in b]


def css_declarations(body: str) -> dict[str, str]:
    """property -> raw value for one declaration block (later declarations win, as in CSS)."""
    return {m.group(1).strip().lower(): m.group(2).strip() for m in CSS_DECL_RE.finditer(body)}


def _simple_class_selector(sel: str) -> tuple[str | None, frozenset[str]] | None:
    """Parse a selector that is only a tag and/or classes (`h1`, `.big`, `.a.b`, `h1.big`).

    Anything else — combinators (`.hero .caption`), pseudo/attribute selectors, ids — returns None:
    a static pass cannot attribute it to one element, and pretending it can produced false positives
    on the shipped templates. That ceiling is stated in references/constraints.md.
    """
    sel = sel.strip()
    if not sel or re.search(r"[\s>+~:\[\]*,]", sel):
        return None
    m = SIMPLE_CLASS_SELECTOR_RE.fullmatch(sel)
    if not m:
        return None
    tag = m.group(1).lower() if m.group(1) else None
    classes = frozenset(c[1:] for c in re.findall(r"\.[A-Za-z][\w-]*", m.group(2)))
    return tag, classes


def _author_custom_properties(html: str) -> dict[str, str]:
    """Custom properties (`--fs:96px`) the author declares, for `var(--…)` resolution.

    A declaration hidden behind a variable is still the declaration the element resolves to:
    `.big{font-size:var(--fs);line-height:var(--lh)}` rendered at 96px/1.0 used to pass H3a.
    """
    custom: dict[str, str] = {}
    masked = re.sub(r"<script[\s\S]*?</script>|<!--[\s\S]*?-->",
                    lambda m: " " * len(m.group(0)), html, flags=re.I)
    bodies = list(author_style_blocks(masked))
    bodies += [_attr_value(m) for m in STYLE_ATTR_RE.finditer(masked)]
    for body in bodies:
        for m in re.finditer(r"(--[A-Za-z][\w-]*)\s*:\s*([^;{}]+)", CSS_COMMENT_RE.sub(" ", body)):
            custom[m.group(1).lower()] = m.group(2).strip()
    return custom

# One tag/#id/.class/[attr] chain, used by the richer `_simple_selector` below. The attribute part
# accepts `[attr]`, `[attr=value]` and the CSS word/list/substring operators.
SIMPLE_SELECTOR_PART_RE = re.compile(
    r"(?P<tag>[A-Za-z][\w-]*)"
    r"|#(?P<id>[A-Za-z][\w-]*)"
    r"|\.(?P<cls>[A-Za-z][\w-]*)"
    r"|\[(?P<attr>[A-Za-z][\w:-]*)(?:\s*(?P<op>[~|^$*]?=)\s*(?P<val>\"[^\"]*\"|'[^']*'|[^\]\s]+))?\]"
)
# Attribute name/value pairs of one start tag (`disabled`, `class="a b"`, `data-x='y'`).
ELEMENT_ATTR_RE = re.compile(
    r'''([A-Za-z][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?'''
)
PSEUDO_RE = re.compile(r"::?[A-Za-z][\w-]*")

def _simple_selector(sel: str) -> dict[str, object] | None:
    """Parse a tag/#id/.class/[attr] selector chain; None when it cannot be matched statically.

    Combinators (`>`, `+`, `~`, descendant) and functional pseudo-classes (`:not(…)`) return None —
    a static pass cannot know which element wins (declared ceiling). Plain pseudo-classes and
    pseudo-elements are stripped (`:hover`, `:first-child`, `::before`): the element still carries
    the declarations while the state holds, and rewriting `.big{…}` as `.big:hover{…}` used to be a
    working lint evasion (issue #7 R10 re-audit). `*` and `:root` match no element here (custom
    properties are read separately by `_author_custom_properties`).
    """
    sel = sel.strip()
    if not sel or re.search(r"[\s>+~,*]", sel):
        return None
    base = PSEUDO_RE.sub("", sel)
    if "(" in base or ")" in base or not base:
        return None
    tag: str | None = None
    ids: list[str] = []
    classes: list[str] = []
    attrs: list[tuple[str, str | None, str | None]] = []
    pos = 0
    while pos < len(base):
        m = SIMPLE_SELECTOR_PART_RE.match(base, pos)
        if not m or m.end() == pos:
            return None
        if m.group("tag"):
            if tag is not None:  # two tag names in one compound (`h1 p`) is not a simple selector
                return None
            tag = m.group("tag").lower()
        elif m.group("id"):
            ids.append(m.group("id"))
        elif m.group("cls"):
            classes.append(m.group("cls"))
        else:
            value = m.group("val")
            if value and len(value) >= 2 and value[0] in "\"'" and value[-1] == value[0]:
                value = value[1:-1]
            attrs.append(((m.group("attr") or "").lower(), m.group("op"), value))
        pos = m.end()
    return {"tag": tag, "classes": frozenset(classes), "ids": frozenset(ids),
            "attrs": tuple(attrs)}

def _parse_element_attrs(raw: str) -> dict[str, str]:
    """Attribute name (lower) -> value (`""` for a bare attribute) from a start tag's attribute text."""
    out: dict[str, str] = {}
    for m in ELEMENT_ATTR_RE.finditer(raw):
        value = m.group(2) if m.group(2) is not None else (
            m.group(3) if m.group(3) is not None else (m.group(4) or ""))
        out[m.group(1).lower()] = value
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
    """Author-CSS rules as {tag, classes, ids, attrs, decls, order, selector}, in source order.

    `clip_text_classes()` already proved that reading the class names out of the document's own CSS is
the only honest way to catch the class route for H1; the same trick generalises here. A rule is kept
when at least one of its selector parts can be matched to a slide element statically — class, id or
attribute. Element-only rules (`h1{…}`) and descendant selectors (`.hero .caption`) are skipped —
their declarations belong to a compound the element may not match, and attributing them to the first
class broke the shipped templates (`.bleed .cap h1{font-size:84px}` is not an H3a violation of the
element that wears `.bleed`). Everything else — inline style, external CSS — is checked where it lives.
    """
    rules: list[dict[str, object]] = []
    order = 0
    for block in author_style_blocks(html):
        for rule in CSS_RULE_RE.finditer(CSS_COMMENT_RE.sub(" ", block)):
            order += 1
            decls = css_declarations(rule.group(2))
            if not decls:
                continue
            for sel in rule.group(1).split(","):
                parsed = _simple_selector(sel)
                if not parsed or not (parsed["classes"] or parsed["ids"] or parsed["attrs"]):
                    continue
                rules.append({"tag": parsed["tag"], "classes": parsed["classes"],
                              "ids": parsed["ids"], "attrs": parsed["attrs"],
                              "decls": decls, "order": order, "selector": sel.strip()})
    return rules

def _matching_rules(rules: list[dict[str, object]], classes: list[str],
                    tag: str, element: dict[str, str] | None = None) -> list[dict[str, object]]:
    worn = set(classes)
    attrs = element or {}
    out: list[dict[str, object]] = []
    for rule in rules:
        if rule["tag"] is not None and rule["tag"] != tag:
            continue
        if not set(rule["classes"]).issubset(worn):  # type: ignore[arg-type]
            continue
        ids = rule.get("ids") or frozenset()
        if ids and not ids.issubset({attrs.get("id", "")}):  # type: ignore[union-attr]
            continue
        if not _attrs_match(rule.get("attrs") or (), attrs):  # type: ignore[arg-type]
            continue
        out.append(rule)
    return out

def _split_important(value: str) -> tuple[str, bool]:
    """`96px !important` -> (`96px`, True); CSS importance, stripped for value comparisons."""
    m = re.search(r"!\s*important\s*$", value, re.I)
    if not m:
        return value.strip(), False
    return value[: m.start()].strip(), True

def _merged_declarations(classes: list[str], tag: str, rules: list[dict[str, object]],
                         inline: dict[str, str], element: dict[str, str] | None = None,
                         custom: dict[str, str] | None = None) -> dict[str, tuple[str, str]]:
    """property -> (value, "class"|"inline") after merging every rule the element matches.

    CSS precedence, not source order alone: `!important` beats normal declarations (in a stylesheet
    or inline), later source order wins inside one importance level, and an inline style beats a
    normal class rule. Resolvable `var(--…)` values are substituted from the document's own custom
    properties — `.big{font-size:var(--fs);line-height:var(--lh)}` used to hide `96px/1.0`.
    """
    best: dict[str, tuple[str, int, bool]] = {}
    for rule in _matching_rules(rules, classes, tag, element):
        for prop, value in dict(rule["decls"]).items():  # type: ignore[arg-type]
            clean, important = _split_important(str(value))
            current = best.get(prop)
            if current is None or (important, int(rule["order"])) >= (current[2], current[1]):  # type: ignore[arg-type]
                best[prop] = (clean, int(rule["order"]), important)  # type: ignore[arg-type]
    merged = {prop: (value, "class") for prop, (value, _order, _imp) in best.items()}
    for prop, value in inline.items():
        clean, important = _split_important(value)
        current = best.get(prop)
        if current is None or (important, 1 << 30) >= (current[2], current[1]):
            merged[prop] = (clean, "inline")  # inline style beats any normal class rule
    if custom:
        for prop, (value, src) in list(merged.items()):
            if "var(" in value:
                resolved = _resolve_custom_prop(value, custom)
                if resolved is not None:
                    merged[prop] = (resolved, src)
    return merged

def _rule_label(rule: dict[str, object]) -> str:
    """`.big` prints as `big` (the pre-R10 message); a compound prints as written (`.big.a`)."""
    selector = str(rule["selector"])
    m = re.fullmatch(r"\.([A-Za-z][\w-]*)", selector)
    return m.group(1) if m else selector


def _owning_label(classes: list[str], tag: str, rules: list[dict[str, object]],
                  prop: str, element: dict[str, str] | None = None) -> str | None:
    """Honest name of the rule that supplies `prop` (element's own class order first)."""
    for cls in classes:
        for rule in rules:
            if (rule["tag"] is None and set(rule["classes"]) == {cls}  # type: ignore[arg-type]
                    and prop in dict(rule["decls"])):  # type: ignore[arg-type]
                return cls
    for rule in _matching_rules(rules, classes, tag, element):
        if prop in dict(rule["decls"]):  # type: ignore[arg-type]
            return _rule_label(rule)
    return None

def _class_rule_hexes(rules: list[dict[str, object]], classes: list[str],
                      tag: str, element: dict[str, str] | None = None) -> list[tuple[str, str]]:
    """(label, hex) for every matching rule's declarations, in rule order, deduped."""
    out: list[tuple[str, str]] = []
    for rule in _matching_rules(rules, classes, tag, element):
        label = _rule_label(rule)
        for value in dict(rule["decls"]).values():  # type: ignore[arg-type]
            for m in HEX_RE.finditer(str(value)):
                pair = (label, m.group(0))
                if pair not in out:
                    out.append(pair)
    return out

def _element_declarations(attrs: str, tag: str, rules: list[dict[str, object]],
                          custom: dict[str, str] | None = None
                          ) -> tuple[dict[str, tuple[str, str]], str]:
    """Effective declarations of one element (inline + every matching rule) plus the raw style attr."""
    style_m = STYLE_ATTR_RE.search(attrs)
    raw = _attr_value(style_m) if style_m else ""
    inline = css_declarations(raw) if raw else {}
    return _merged_declarations(_class_attr(attrs), tag, rules, inline,
                                _parse_element_attrs(attrs), custom), raw

def _shape_of(decls: dict[str, tuple[str, str]]) -> str:
    """Declarations that are not the bar geometry, so bars group together.

    Height/width are the size axis. Colour and margin are layout-neutral here: a chart whose bars
    each get their own colour or spacing is still the same hand-drawn chart, and treating those as
    a shape difference was a working evasion (issue #7 R10 re-audit, finding H7).
    """
    ignored = ("height", "min-height", "width", "min-width",
               "background", "background-color", "background-image", "color",
               "margin", "margin-top", "margin-right", "margin-bottom", "margin-left")
    return "|".join(f"{prop}:{value}" for prop, (value, _src) in sorted(decls.items())
                    if prop not in ignored)

def _declared_sizes(decls: dict[str, tuple[str, str]],
                    props: tuple[str, ...]) -> set[str]:
    """Every non-empty declared value across `props` (`height` and `min-height` are one axis)."""
    return {decls[prop][0] for prop in props if props and decls.get(prop, (None,))[0]}

def _min_width_is_bad(raw: str) -> bool:
    return not re.match(r"^\s*0(\s|px|em|rem|%|$)", raw)


# Report/summary order. H1-H5 always print (the pre-R10 output stays byte-identical on the existing
# corpus); H6/H7 are appended so a run without those hits is unchanged.
RULE_ORDER = ["H1", "H2", "H3a", "H3b", "H3c", "H3d", "H4", "H5", "H6", "H7"]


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
DECL_STYLE_ATTR_RE = re.compile(r'''(?<![\w-])style\s*=\s*(?:"([^"]*)"|'([^']*)')''', re.I)
FONT_FAMILY_ATTR_RE = re.compile(r'''(?<![\w-])font-family\s*=\s*(?:"([^"]*)"|'([^']*)')''', re.I)
HREF_ATTR_RE = re.compile(r'''(?<![\w-])href\s*=\s*(?:"([^"]*)"|'([^']*)')''', re.I)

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
            group = 1 if m.group(1) is not None else 2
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
            mark_attr_value(tag, tag_start, HREF_ATTR_RE)
    return "".join(ch if keep[j] else ("\n" if ch == "\n" else " ")
                   for j, ch in enumerate(html))

def _parse_font_shorthand(value: str) -> tuple[float | None, float | None, str | None]:
    """(size_px, line_height, family) out of a `font:` shorthand; None where absent.

    The longhands were the only parsed route, so `font:700 48px/1.0 Lobster` carried both a giant
    line-height violation and a non-shipped family straight through the lint (issue #7 R10 review).
    """
    m = re.search(r"(?<![\w.])(\d+(?:\.\d+)?)(px|pt|em|rem|%)"
                  r"(?:\s*/\s*(\d+(?:\.\d+)?)(px|em|rem|%)?)?\s+(.+)$", value)
    if not m:
        return None, None, None
    size = float(m.group(1)) if m.group(2) == "px" else None  # only px compares with H3
    line_height = float(m.group(3)) if m.group(3) else None
    family = re.sub(r"!\s*important\s*$", "", m.group(5), flags=re.I).strip()
    return size, line_height, family or None


def _type_values(merged: dict[str, tuple[str, str]]) -> dict[str, tuple[str, str]]:
    """font-size / line-height / letter-spacing as (raw value, source), folding `font:` in."""
    out = {prop: merged[prop] for prop in ("font-size", "line-height", "letter-spacing")
           if prop in merged}
    shorthand = merged.get("font")
    if shorthand:
        size, line_height, _family = _parse_font_shorthand(shorthand[0])
        if size is not None and "font-size" not in out:
            out["font-size"] = (f"{size:g}px", shorthand[1])
        if line_height is not None and "line-height" not in out:
            out["line-height"] = (f"{line_height:g}", shorthand[1])
    return out

def document_font_issues(html: str) -> list[tuple[str, int, str]]:
    """H6 hits as (family, offset, message) from every font-family declaration in the document."""
    scan = html
    for pattern in (r"<script[\s\S]*?</script>", r"<!--[\s\S]*?-->", r"/\*[\s\S]*?\*/"):
        # Mask instead of deleting: offsets must keep pointing at the original file.
        scan = re.sub(pattern, lambda m: " " * len(m.group(0)), scan, flags=re.I)
    scan = _declaration_regions(scan)  # only <style>, style= and font attrs are declarations
    # A declaration value may contain quoted family names; stop at the declaration/attribute end.
    value_body = r"((?:[^;{}\"']|'[^']*'|\"[^\"]*\")+)"
    custom = {m.group(1).lower(): m.group(2).strip()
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

    for m in re.finditer(r"family=([^&'\")\s]+)", scan):
        for part in m.group(1).split("|"):
            check(part.replace("+", " ").split(":")[0], m.start(1))
    for m in re.finditer(r"font-family\s*:\s*" + value_body, scan, re.I):
        check_families(m.group(1), m.start(1))
    for m in re.finditer(r'''(?<![\w-])font-family\s*=\s*(?:"([^"]*)"|'([^']*)')''', scan, re.I):
        # SVG presentation attribute: `font-family="Lobster"` has no colon, so the longhand regex
        # above never sees it (the H6 contract promised it is read).
        value = m.group(1) if m.group(1) is not None else (m.group(2) or "")
        offset = m.start(1) if m.group(1) is not None else m.start(2)
        check_families(value, offset)
    for m in re.finditer(r"\bfont\s*:\s*" + value_body, scan, re.I):
        _size, _line_height, family = _parse_font_shorthand(m.group(1))
        if family:
            check_families(family, m.start(1))
    return issues


# --- H7: hand-drawn charts ----------------------------------------------------

def _style_attr(attrs: str) -> str:
    m = STYLE_ATTR_RE.search(attrs)
    return _attr_value(m) if m else ""


def _element_nodes(slide_html: str) -> dict[str, object]:
    """Tiny stack-based element tree of one slide (regex, no parser dependency)."""
    root: dict[str, object] = {"tag": "", "attrs": "", "start": 0, "parent": None, "children": []}
    stack: list[dict[str, object]] = [root]
    for m in HTML_TAG_RE.finditer(slide_html):
        closing, tag, attrs, selfclose = m.group(1), m.group(2).lower(), m.group(3), m.group(4)
        if closing:
            for i in range(len(stack) - 1, 0, -1):
                if stack[i]["tag"] == tag:
                    del stack[i:]
                    break
            continue
        node: dict[str, object] = {"tag": tag, "attrs": attrs, "start": m.start(),
                                   "parent": stack[-1], "children": []}
        stack[-1]["children"].append(node)  # type: ignore[union-attr]
        if not selfclose and tag not in VOID_HTML_TAGS:
            stack.append(node)
    return root


def hand_drawn_chart_issues(slides: list[tuple[str, int]],
                            rules: list[dict[str, object]],
                            custom: dict[str, str] | None = None
                            ) -> list[tuple[int, int, str, str]]:
    """H7 hits as (slide number, file offset, message, excerpt).

    Sizes are read from the element's *effective* declarations (inline plus the classes it wears,
    with `var(--…)` resolved), so moving the bar heights into `.b1{height:40px}` or `.b2{min-height:…}`
    does not hide the figure from the rule. Bars are `<div>`/`<span>` siblings; a chart drawn with
    spans instead of divs is the same failure.
    """
    bar_tags = frozenset({"div", "span"})
    hits: list[tuple[int, int, str, str]] = []
    for slide_no, (slide_html, slide_start) in enumerate(slides, 1):
        # A slide that already carries the values in a real <table> is not the failure R10 targets:
        # the numbers reach the export as an editable table, and the div bars are illustration (the
        # shipped chart-line.html is exactly this shape: table + div bars, unmarked). The rule is
        # about figures whose numbers exist nowhere in an exportable form.
        if "<table" in slide_html.lower():
            continue
        slide_html = re.sub(r"<!--[\s\S]*?-->", " ", slide_html)
        todo = [_element_nodes(slide_html)]
        while todo:
            node = todo.pop()
            children = node["children"]  # type: ignore[assignment]
            todo.extend(children)  # type: ignore[arg-type]
            if len(children) < 3 or any(k["tag"] not in bar_tags for k in children):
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
            for kid in children:
                decls, _raw = _element_declarations(str(kid["attrs"]), str(kid["tag"]),
                                                    rules, custom)
                groups.setdefault(_shape_of(decls), []).append((decls, kid))
            for group in groups.values():
                if len(group) < 3:
                    continue
                heights = set().union(*(_declared_sizes(decls, ("height", "min-height"))
                                        for decls, _k in group))
                widths = set().union(*(_declared_sizes(decls, ("width", "min-width"))
                                       for decls, _k in group))
                if len(heights) >= 2 or len(widths) >= 2:
                    first_attrs = str(group[0][1]["attrs"])
                    bar_tag = str(group[0][1]["tag"])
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
    "H3a": "major", "H3b": "major", "H3c": "major", "H4": "major", "H7": "major",
}
FIX_CLASS_OF = {
    "H1": "markup", "H2": "markup", "H3a": "type", "H3b": "type",
    "H3c": "layout", "H3d": "layout", "H4": "color", "H5": "layout",
    "H6": "type", "H7": "markup",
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
    if slides and not re.search(r'class="[^"]*\bdeck\b', html):
        add("H5",
            "no .deck canvas: <section class=slide> pages sit directly in <body>; wrap them in "
            '<div class="deck"> (fixed 1920x1080) or the measured geometry is relative to the whole document',
            1, 0)
    authored = re.sub(r"<!--[\s\S]*?-->", "", authored)

    def joined_ctx(start: int, end: int) -> str:
        return authored[max(0, start - 60): end + 60].replace("\n", " ")

    # H1: gradient-text / background-clip:text (literal), then the class-based route.
    for pat, label in [(GRADIENT_TEXT_RE, "gradient-text"), (BG_CLIP_TEXT_RE, "background-clip:text")]:
        for m in pat.finditer(authored):
            ctx = joined_ctx(m.start(), m.end())
            add("H1", f"{label} at offset {m.start()}: …{ctx}…",
                _authored_slide_of(slides, m.start()), m.start(), f"{label}: …{ctx}…")
    for cls in sorted(clip_text_classes(html)):
        for m in CLASS_ATTR_RE.finditer(authored):
            if cls in _attr_value(m).split():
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
        (re.compile(r'<img\b[^>]*\bsrc\s*=\s*"(https?://[^"]+)"', re.I), "http(s) img src"),
    ]
    for pat, label in h2_patterns:
        for m in pat.finditer(authored):
            ctx = joined_ctx(m.start(), m.end())
            add("H2", f"{label} at offset {m.start()}: …{ctx}…",
                _authored_slide_of(slides, m.start()), m.start(), f"{label}: …{ctx}…")

    # H3/H4 are slide-scoped
    for slide_html, slide_start in slides:
        open_tag_m = re.match(r'<section\b[^>]*>', slide_html, re.I)
        slide_no = _file_slide_of(slides, slide_start)
        if open_tag_m:
            open_tag = open_tag_m.group(0)
            for sm in STYLE_ATTR_RE.finditer(open_tag):
                style_val = _attr_value(sm)
                if re.search(r'\bposition\s*:', style_val, re.I):
                    add("H3d",
                        f'slide at offset {slide_start}: <section> has inline position ({style_val[:80]})',
                        slide_no, slide_start + sm.start(), f'<section style="{style_val[:80]}">')
        for sm in STYLE_ATTR_RE.finditer(slide_html):
            style_val = _attr_value(sm)
            offset = slide_start + sm.start()
            inline_decls = css_declarations(style_val)
            if custom:
                inline_decls = {p: (_resolve_custom_prop(v, custom) or v)
                                for p, v in inline_decls.items()}
            metrics = _type_values({p: (v, "inline") for p, v in inline_decls.items()})
            fs_val, _fs_src = metrics.get("font-size", (None, None))
            fs_m = re.match(r"\s*([0-9.]+)px", fs_val, re.I) if fs_val else None
            if fs_m:
                fs = float(fs_m.group(1))
                if fs >= 48:
                    lh_val, _lh_src = metrics.get("line-height", (None, None))
                    lh_m = LEADING_NUMBER_RE.match(lh_val) if lh_val else None
                    if lh_m:
                        try:
                            lh = float(lh_m.group(1))
                            if lh < 1.15 - 1e-9:
                                add("H3a",
                                    f"slide at {slide_start}: font-size:{fs}px with line-height:{lh} < 1.15 (style=\"{style_val[:80]}\")",
                                    slide_no, offset, f"font-size:{fs}px line-height:{lh}")
                        except ValueError:
                            pass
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
            mw = re.search(r'\bmin-width\s*:\s*([^;"]+)', style_val, re.I)
            if mw:
                raw = mw.group(1).strip()
                if custom and "var(" in raw:
                    raw = _resolve_custom_prop(raw, custom) or raw
                if not re.match(r'^\s*0(\s|px|em|rem|%|$)', raw):
                    add("H3c", f'slide at {slide_start}: min-width in style="{style_val[:80]}"',
                        slide_no, offset, f"min-width:{raw}")
        for hm in HEX_RE.finditer(slide_html):
            ctx = slide_html[max(0, hm.start() - 40): hm.end() + 40].replace("\n", " ")
            add("H4", f"raw hex {hm.group(0)} at slide offset {slide_start + hm.start()}: …{ctx}…",
                slide_no, slide_start + hm.start(), f"{hm.group(0)}: …{ctx}…")

    # R10: a violation cannot hide in the deck's own CSS (issue #7 F08, re-audited in R10). Every
    # rule the element matches (class / compound / id / attribute / plain pseudo, case/quote-
    # insensitive attributes) is merged into its effective declarations with real CSS precedence
    # (`!important`, then source order, then inline) and resolvable `var(--…)` values; the
    # inline-only pass above already reported the pure inline cases (byte-identical messages), so
    # these only add the ones the inline scan cannot see.
    class_rules = css_class_rules(html)
    if class_rules:
        reported_hex: set[tuple[int, str, str]] = set()
        for slide_html, slide_start in slides:
            slide_no = _file_slide_of(slides, slide_start)
            for em in ELEMENT_START_TAG_RE.finditer(slide_html):
                attrs = em.group(2)
                classes = _class_attr(attrs)
                tag = em.group(1).lower()
                element = _parse_element_attrs(attrs)
                if not _matching_rules(class_rules, classes, tag, element):
                    continue
                style_m = STYLE_ATTR_RE.search(attrs)
                inline = css_declarations(_attr_value(style_m)) if style_m else {}
                merged = _merged_declarations(classes, tag, class_rules, inline, element, custom)
                metrics = _type_values(merged)
                offset = slide_start + em.start()

                fs_val, fs_src = metrics.get("font-size", (None, None))
                fs = float(LEADING_NUMBER_RE.match(fs_val).group(1)) if fs_val and LEADING_NUMBER_RE.match(fs_val) else None
                if fs is not None and fs >= 48:
                    lh_val, lh_src = metrics.get("line-height", (None, None))
                    lh = None
                    if lh_val:
                        lh_m = LEADING_NUMBER_RE.match(lh_val)
                        lh = float(lh_m.group(1)) if lh_m else None
                    if lh is not None and lh < 1.15 - 1e-9 and (fs_src == "class" or lh_src == "class"):
                        owner = _owning_label(classes, tag, class_rules, "font-size", element) \
                            or _owning_label(classes, tag, class_rules, "line-height", element) \
                            or (classes[0] if classes else tag)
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
                            owner = _owning_label(classes, tag, class_rules, "letter-spacing", element) \
                                or (classes[0] if classes else tag)
                            add("H3b",
                                f'slide at {slide_start}: class "{owner}" sets font-size:{fs_val} letter-spacing:{ls_raw} tighter than -0.04em at offset {offset}',
                                slide_no, offset, f'class "{owner}": letter-spacing:{detail} at {fs_val}')
                mw_val, mw_src = merged.get("min-width", (None, None))
                if mw_val and mw_src == "class" and _min_width_is_bad(mw_val):
                    owner = _owning_label(classes, tag, class_rules, "min-width", element) \
                        or (classes[0] if classes else tag)
                    add("H3c",
                        f'slide at {slide_start}: class "{owner}" sets min-width:{mw_val} at offset {offset}',
                        slide_no, offset, f'class "{owner}": min-width:{mw_val}')
                for cls, hex_literal in _class_rule_hexes(class_rules, classes, tag, element):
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
    for chart_slide, chart_offset, chart_message, chart_excerpt in hand_drawn_chart_issues(slides, class_rules, custom):
        add("H7", chart_message, chart_slide, chart_offset, chart_excerpt)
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
    ap = argparse.ArgumentParser(description="Lint an html-deck file against H1-H7 (fail-closed)")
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
    for r in ["H6", "H7"]:
        if summary[r]:
            print(f"  {r}: {summary[r]}")
    print(f"total files: {len(args.files)}  total hits: {total_hits}")
    if summary["H6"] or summary["H7"]:
        print("(H1-H7 are the only failures; [note] lines are composition guidance)")
    else:
        print("(H1-H5 are the only failures; [note] lines are composition guidance)")

    sys.exit(1 if total_hits else 0)


if __name__ == "__main__":
    main()
