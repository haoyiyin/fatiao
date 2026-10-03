#!/usr/bin/env python3
"""Constrained-composition slot engine for the fatiao-slides families (issue #7 R06).

The old default path was "open the template, replace the copy by hand": nothing
checked that the replacement still fit the box it was typed into, so a page could
overflow while `lint-deck.py` printed PASS. This module turns a layout family into
a small contract:

    templates/slots/<family>.json        slots[] + capacity{}
    templates/single-page/<family>.html  the geometry
                                         (`data-slot="<id>"` on each text element
                                         the contract names, plus `data-family`)

Engine

    validate(content, family)  -> [Problem]   required / kind / max_chars / max_lines / fill
    fill(family, content)      -> FillResult  deep copy of the section, only the
                                              named text nodes change
    capacity_report(html)      -> {slot: {chars, lines, est_fill}}   one section
    capacity_reports(html)     -> [{index, family, slots}]           per page
    section_problems(html)     -> [Problem]   capacity findings for one filled section
    deck_problems(html)        -> [{section, family, problems}]      per page (lint seam)
    slots_listing()            -> the contracts, for tools and docs

Geometry is never degraded (issue #7 R06): content that fails validation still
emits the template's boxes byte-for-byte; `fill()` only sets `degraded=True` and
carries the problems. The fix order is always: shrink the type -> shorten the
copy -> pick a different family; resizing the template's boxes is not part of
this engine. `fill()` splices each value into its own slot verbatim - it never
re-scans the inserted copy for `{{...}}`, so supplied copy can be neither
deleted nor interpolated into another slot.

Estimates (chars/lines/est_fill) are contract-derived, not browser metrics: a
line is counted at `max_chars // max_lines` characters. They are honest enough
to gate copy length, never a substitute for a render.

    "$PY" scripts/slotfit.py list
    "$PY" scripts/slotfit.py report slides.html --family hero-number
    "$PY" scripts/slotfit.py validate hero-number copy.json
"""

from __future__ import annotations

import argparse
import html as html_mod
import json
import math
import re
import sys
from pathlib import Path
from typing import NamedTuple

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

# The tag-matching scanner lives in assemble_deck.py; the slot/section scanners are
# defined here, **quote-agnostic on purpose** (see the comment above SLOT_ATTR_RE).
import assemble_deck as assemble  # noqa: E402

SLOTS_DIR = ROOT / "templates" / "slots"

KNOWN_KINDS = ("text", "shape", "image", "table", "chart")
TEXT_KIND = "text"
# Elements with no close tag: a `data-slot` on one is a complete element (the reserved
# image slot is exactly `<img data-slot="art" …>`), not an unclosed tag.
VOID_TAGS = frozenset({"img", "br", "hr", "input", "meta", "link", "source", "area",
                       "base", "col", "embed", "track", "wbr"})
# Fix order for every capacity problem (issue #7 R06: type first, copy second, family
# last); reused in the suggested_fix lines below.
FIX_ORDER = ("shrink the type first; if it still overflows, shorten the copy; "
             "if it cannot be shortened, pick a different family - never resize the template")

# Same section/slot contract as lint-deck.py (issue #7 R10), with the same quote-agnostic
# reading: HTML allows `class="slide"`, `class='slide'`, `class = "slide"` and
# `class=slide`, and a page written in any other spelling used to be invisible to the whole
# engine - its slot capacity was never checked and its blocks fell to the block model's
# positional patch (review NEW-1). The scanner lives here, not in assemble_deck.py, and
# `deckjson.py` imports it, so the linter seam, the block model and this engine cannot disagree.
ATTRS_SPAN = r'''(?:[^>"']|"[^"]*"|'[^']*')'''
SECTION_OPEN_RE = re.compile(r"<section\b(" + ATTRS_SPAN + r"*?)>", re.S | re.I)
SECTION_CLOSE_RE = re.compile(r"</section\s*>", re.I)
CLASS_ATTR_RE = re.compile(r'''\bclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+))''', re.I)
_SAFE_SLUG_RE = re.compile(r"[a-z0-9-]+")
# `data-slot=<id>` in every HTML spelling. The quote-aware attribute span keeps a
# `data-slot=` inside another attribute's quoted value from matching. The value is a
# full attribute value (`"…"` / `'…'` / unquoted), not `[a-z0-9-]+`: the browser reads
# the **decoded** value, so `data-slot="met&#114;ic"` names `metric` and a
# letters-only pattern used to miss it entirely (or match a prefix) - the page then
# slipped past the capacity gate and the block model's slot route (review B-NEW1/B-NEW2).
SLOT_ATTR_RE = re.compile(
    r"<(?P<tag>[a-zA-Z][\w:-]*)\b(?P<attrs>" + ATTRS_SPAN + r"*?)"
    r"\bdata-slot\s*=\s*(?:\"(?P<dq>[^\"]*)\"|'(?P<sq>[^']*)'|(?P<uq>[^\s\"'>`]+))"
    r"(?:" + ATTRS_SPAN + r")*>",
    re.I,
)
FAMILY_ATTR_RE = re.compile(
    r'''(?<![\w-])data-family\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>`]+))''',
    re.I,
)
_COMMENT_RE = re.compile(r"<!--[\s\S]*?-->", re.S)
_MASK_RE = (
    (_COMMENT_RE, ""),
    (re.compile(r"<style[\s\S]*?</style>", re.I), ""),
    (re.compile(r"<script[\s\S]*?</script>", re.I), ""),
)

_SLOT_KEYS = {"id", "required", "kind", "max_chars", "max_lines", "role", "token"}
# `counts` (enumerable array min/max/default, spec §5 B) and `fixed` (slots that may not be
# dropped) are optional additions, so every contract written before them still loads.
_SPEC_KEYS = {"family", "template", "slots", "capacity"}
_OPTIONAL_SPEC_KEYS = {"counts", "fixed"}
_COUNT_KEYS = {"min", "max", "default", "presets"}

class Problem(NamedTuple):
    """One validate() finding. `severity` is blocker | major | minor."""

    rule: str          # slot.required / slot.kind / slot.max_chars / slot.max_lines / slot.fill_min / slot.fill_max / slot.unknown
    slot: str          # slot id, or "*" for a family-level finding
    severity: str
    description: str
    suggested_fix: str

class FillResult(NamedTuple):
    """`html` is the filled `<section>`; failing content is still emitted verbatim."""

    html: str
    degraded: bool
    problems: tuple[Problem, ...]

    def __str__(self) -> str:  # convenience: str(result) is the section
        return self.html

# ── contracts ─────────────────────────────────────────────────────────────

def family_names() -> list[str]:
    return sorted(p.stem for p in SLOTS_DIR.glob("*.json"))

def family_spec(family: str) -> dict:
    """Load and structurally validate `templates/slots/<family>.json` (fail-closed)."""
    path = SLOTS_DIR / f"{family}.json"
    if not path.is_file():
        raise ValueError(
            f"no slot contract for family {family!r} (looked for {path}); "
            f"known families: {', '.join(family_names()) or '(none)'}"
        )
    spec = json.loads(path.read_text(encoding="utf-8"))
    if set(spec) - _OPTIONAL_SPEC_KEYS != _SPEC_KEYS:
        raise ValueError(f"{path}: expected keys {sorted(_SPEC_KEYS)} + optional "
                         f"{sorted(_OPTIONAL_SPEC_KEYS)}, got {sorted(spec)}")
    if spec["family"] != family:
        raise ValueError(f"{path}: family is {spec['family']!r}, filename says {family!r}")
    if not isinstance(spec["slots"], list) or not spec["slots"]:
        raise ValueError(f"{path}: slots must be a non-empty list")
    seen: set[str] = set()
    for slot in spec["slots"]:
        if set(slot) != _SLOT_KEYS:
            raise ValueError(f"{path}: slot {slot.get('id')!r} keys must be {sorted(_SLOT_KEYS)}")
        if slot["id"] in seen:
            raise ValueError(f"{path}: duplicate slot id {slot['id']!r}")
        seen.add(slot["id"])
        if not isinstance(slot["required"], bool):
            raise ValueError(f"{path}: {slot['id']}.required must be a boolean")
        if slot["kind"] not in KNOWN_KINDS:
            raise ValueError(f"{path}: {slot['id']}.kind {slot['kind']!r} not in {KNOWN_KINDS}")
        for numeric in ("max_chars", "max_lines"):
            if not isinstance(slot[numeric], int) or slot[numeric] <= 0:
                raise ValueError(f"{path}: {slot['id']}.{numeric} must be a positive int")
    cap = spec["capacity"]
    if set(cap) != {"fill_ratio_min", "fill_ratio_max"}:
        raise ValueError(f"{path}: capacity keys must be fill_ratio_min / fill_ratio_max")
    if not 0.0 <= cap["fill_ratio_min"] < cap["fill_ratio_max"] <= 1.0:
        raise ValueError(f"{path}: capacity bounds must satisfy 0 <= min < max <= 1")
    _validate_counts(spec, path, seen)
    return spec


def _validate_counts(spec: dict, path: Path, slot_ids: set[str]) -> None:
    """Structural check of the optional `counts` / `fixed` blocks (spec §5 B).

    `counts` names the arrays a family can grow/shrink (cards, stages, nodes…), each with a
    min/max/default; `fixed` names slots that must stay in the page. Fail-closed so a broken
    contract is a load error, not a silently ignored range.
    """
    counts = spec.get("counts")
    if counts is not None:
        if not isinstance(counts, dict) or not counts:
            raise ValueError(f"{path}: counts must be a non-empty object")
        for name, rng in counts.items():
            if not isinstance(rng, dict) or not set(rng) <= _COUNT_KEYS or "min" not in rng or "max" not in rng:
                raise ValueError(f"{path}: counts.{name} keys must be a subset of {sorted(_COUNT_KEYS)} "
                                 f"and include min/max")
            lo, hi = rng["min"], rng["max"]
            if not (isinstance(lo, int) and isinstance(hi, int) and 0 <= lo <= hi):
                raise ValueError(f"{path}: counts.{name} needs ints 0 <= min <= max")
            if "default" in rng and not (isinstance(rng["default"], int)
                                         and lo <= rng["default"] <= hi):
                raise ValueError(f"{path}: counts.{name}.default must be an int in [min, max]")
            for key in (rng.get("presets") or {}):
                if not (isinstance(key, str) and key.isdigit() and lo <= int(key) <= hi):
                    raise ValueError(f"{path}: counts.{name}.presets keys must be ints in [min, max]")
    fixed = spec.get("fixed")
    if fixed is not None:
        if not isinstance(fixed, list) or not all(isinstance(f, str) for f in fixed):
            raise ValueError(f"{path}: fixed must be a list of slot ids")
        unknown = [f for f in fixed if f not in slot_ids]
        if unknown:
            raise ValueError(f"{path}: fixed names unknown slot(s) {unknown}")


def count_problems(given: dict, family: str) -> list[Problem]:
    """Does each supplied array length fall inside the family's declared min/max? (spec §5 B)

    `given` maps a count name to how many elements the page will actually carry. Unknown names
    are minor (forward compatible); an out-of-range length is major, so a caller cannot silently
    grow a family past the boxes it was measured for. Counts the contract does not declare are
    not guessed: a family with no `counts` block simply has nothing to check.
    """
    spec = family_spec(family)
    ranges = spec.get("counts") or {}
    problems: list[Problem] = []
    for name in sorted(set(given) - set(ranges)):
        problems.append(Problem("count.unknown", str(name), "minor",
                                f"family {family!r} declares no count {name!r}",
                                f"use one of: {', '.join(sorted(ranges)) or '(none)'}"))
    for name, rng in ranges.items():
        if name not in given:
            continue
        value = given[name]
        if not isinstance(value, int) or isinstance(value, bool):
            problems.append(Problem("count.kind", name, "major",
                                    f"count {name!r} must be an integer, got {type(value).__name__}",
                                    "pass the element count as an int"))
            continue
        if value < rng["min"]:
            problems.append(Problem("count.min", name, "major",
                                    f"{family}: {name} count {value} < min {rng['min']}",
                                    f"add elements until {name} >= {rng['min']}, or pick a different family"))
        elif value > rng["max"]:
            problems.append(Problem("count.max", name, "major",
                                    f"{family}: {name} count {value} > max {rng['max']}",
                                    f"drop elements until {name} <= {rng['max']}, or pick a family that holds more"))
    return problems

def slots_listing() -> list[dict]:
    """Every family contract, sorted by family - the machine-readable catalog."""
    out = []
    for name in family_names():
        spec = family_spec(name)
        row = {
            "family": spec["family"],
            "template": spec["template"],
            "slots": [dict(s) for s in spec["slots"]],
            "capacity": dict(spec["capacity"]),
        }
        if "counts" in spec:
            row["counts"] = spec["counts"]
        if "fixed" in spec:
            row["fixed"] = spec["fixed"]
        out.append(row)
    return out

# ── template scanning ─────────────────────────────────────────────────────

def template_section(family: str) -> str:
    """The family's `<section>` block, exactly as `fill()` would start from.

    Goes through assemble_deck's layout loader on purpose: the shipped template and the
    assembler's `data-page="1"` stamp stay one implementation, so the two cannot drift.
    """
    return assemble._load_layout_section(family)

def attr_value(m: re.Match) -> str:
    """First non-None group of a quote-style-agnostic attribute match (double quote first).

    HTML character references are decoded, exactly as the browser decodes them before it
    reads the value (review B-NEW1/B-NEW5/B-NEW7): an entity-encoded `data-slot`,
    `data-family`, `data-page` or `class` value used to be invisible to the engine, so a
    page could slip past the capacity gate, fail closed with an unfixable hint, or lose
    its page number.
    """
    for group in m.groups():
        if group is not None:
            return html_mod.unescape(group)
    return ""

def slot_id_of(m: re.Match) -> str:
    """The decoded, lowercased slot id of a `SLOT_ATTR_RE` match (entity-aware).

    Chrome decodes character references in an attribute value before it reads it, so
    `data-slot="met&#114;ic"` really does name the `metric` slot (review B-NEW1/B-NEW2).
    """
    for name in ("dq", "sq", "uq"):
        value = m.group(name)
        if value is not None:
            return html_mod.unescape(value).strip().lower()
    return ""

def mask_comments(html: str) -> str:
    """Every HTML comment replaced by spaces of the **same length**.

    Same-length on purpose: the text splice needs the original byte offsets to stay
    valid, and the element scan already treats comment content as non-markup. The slot
    scan did not, so a commented-out duplicate refused a valid page and a comment-only
    slot swallowed a page (review B-NEW4).
    """
    return _COMMENT_RE.sub(lambda m: " " * len(m.group(0)), html)

def family_attr(text: str) -> str | None:
    """The decoded `data-family` value in any HTML spelling, or None.

    A family slug is `[a-z0-9-]+`, so a value that decodes to anything else counts as
    absent - a padded or bogus attribute cannot become a family name. Entity-encoded
    spellings count like the browser counts them: `data-family="hero-num&#98;er"` is
    `hero-number` (review B-NEW1).
    """
    m = FAMILY_ATTR_RE.search(text)
    if not m:
        return None
    value = attr_value(m).strip()
    return value if _SAFE_SLUG_RE.fullmatch(value) else None

def scan_slots(html: str) -> list[dict]:
    """Every **complete** `data-slot` element in document order: id/tag/start/end/inner html.

    `start`/`end` are the inner-text byte offsets, which is what makes the
    "geometry untouched" byte-diff check possible. The attribute is matched in every
    HTML spelling (`data-slot="metric"` / `'metric'` / `metric`) **and entity-decoded**
    (`met&#114;ic` names `metric` - the browser reads the decoded value, review
    B-NEW1/B-NEW2), so a page cannot slip past the capacity gate or the block model's
    slot route by spelling. Comments are masked first (review B-NEW4), the same view the
    element scan takes: a `data-slot` that only exists inside `<!-- … -->` is not an
    element. An element with no matching close tag is not returned - `unclosed_slot_ids()`
    names those and `splice_section()` refuses to edit them, instead of accepting an
    edit the splice cannot address and dropping it silently (review B-NEW3).
    """
    masked = mask_comments(html)
    found: list[dict] = []
    for m in SLOT_ATTR_RE.finditer(masked):
        slot = slot_id_of(m)
        if not slot:
            continue
        close = assemble._matching_close_start(masked, m.group("tag"), m.end())
        if close < 0:
            continue
        found.append(
            {
                "id": slot,
                "tag": m.group("tag"),
                "start": m.end(),
                "end": close,
                "html": masked[m.end():close],
            }
        )
    return found

def _void_slot(m: re.Match) -> bool:
    """True when the matched element has no close tag of its own (void / self-closed)."""
    return (m.group("tag").lower() in VOID_TAGS
            or m.group(0).rstrip().rstrip(">").rstrip().endswith("/"))

def _self_closed_slot(m: re.Match) -> bool:
    """True for an XHTML-style `<div data-slot="x"/>` - complete, but un-spliceable."""
    return m.group(0).rstrip().rstrip(">").rstrip().endswith("/")

def unclosed_slot_ids(html: str) -> list[str]:
    """Ids of `data-slot` elements the text splice cannot address.

    Two shapes count. An element with no matching close tag: a browser auto-closes it at
    the enclosing tag, so its "inner text" is whatever follows it; editing it through the
    text splice used to be accepted by `scan_elements` (which sees the element) and
    dropped by `scan_slots` (which requires the close tag) - the value vanished with no
    error (review B-NEW3). A close tag that lies beyond an `</section>` is treated the
    same: the element cannot legally span a page boundary. And a self-closed non-void
    element (`<div data-slot="x"/>`) has no text node at all. Void elements
    (`<img data-slot=…>`) are not unclosed - the reserved image slot is exactly that
    shape, and a non-text block edit on it is refused by the kind check.
    """
    masked = mask_comments(html)
    out: list[str] = []
    for m in SLOT_ATTR_RE.finditer(masked):
        slot = slot_id_of(m)
        if not slot or m.group("tag").lower() in VOID_TAGS:
            continue
        if _self_closed_slot(m):
            out.append(slot)
            continue
        close = assemble._matching_close_start(masked, m.group("tag"), m.end())
        section_close = SECTION_CLOSE_RE.search(masked, m.end())
        if close < 0 or (section_close is not None and section_close.start() < close):
            out.append(slot)
    return out

def nested_slot_ids(html: str) -> list[str]:
    """Ids of `data-slot` elements nested inside another `data-slot` element.

    Both elements emit a block, but the outer element's splice replaces its whole inner
    span - so an inner edit is dropped silently and an outer edit deletes the inner
    element (review B-NEW6). Not a shape the contract supports; the render refuses it.
    """
    masked = mask_comments(html)
    spans: list[tuple[int, int, str]] = []
    for m in SLOT_ATTR_RE.finditer(masked):
        slot = slot_id_of(m)
        if not slot:
            continue
        if _void_slot(m):
            spans.append((m.start(), m.end(), slot))
            continue
        close = assemble._matching_close_start(masked, m.group("tag"), m.end())
        if close >= 0:
            spans.append((m.start(), close, slot))
    spans.sort()
    out: list[str] = []
    for index, (start, end, slot) in enumerate(spans):
        for other_start, _other_end, other_slot in spans[index + 1:]:
            if other_start < end:  # sorted by start: nested (or overlapping) spans
                for name in (slot, other_slot):
                    if name not in out:
                        out.append(name)
    return out

def slot_text(markup: str) -> str:
    """Visible text of a slot's inner markup (entities decoded, tags/whitespace collapsed)."""
    return re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", html_mod.unescape(markup))).strip()

def _metrics(text: str, slot: dict) -> tuple[int, int]:
    """(chars, estimated rendered lines) for one slot value.

    A line breaks at `max_chars // max_lines` characters; explicit `\\n` (written as
    `<br>` by fill) starts a new line. Contract-derived on purpose - no browser here.
    """
    segments = [p for p in (re.sub(r"\s+", " ", part).strip() for part in text.split("\n")) if p]
    if not segments:
        return 0, 0
    chars = sum(len(p) for p in segments)
    per_line = max(1, int(slot["max_chars"]) // int(slot["max_lines"]))
    lines = sum(max(1, math.ceil(len(p) / per_line)) for p in segments)
    return chars, lines

_BR_RE = re.compile(r"<br\b[^>]*>", re.I)

def capacity_report(html: str, family: str | None = None) -> dict[str, dict]:
    """{slot_id: {chars, lines, est_fill}} for **one** filled section.

    The family is taken from the `family` argument, then from the section's
    `data-family` attribute, then inferred by matching the slot id sequence.
    `est_fill` is chars / max_chars from the contract (>1 = over capacity).

    A document with several slot-contract pages is refused instead of silently
    merging them by slot id (the later page used to overwrite the earlier); use
    `capacity_reports()` for a per-page report.
    """
    bearing = [s for s in _slide_sections(html) if scan_slots(s)]
    if len(bearing) > 1:
        raise ValueError(
            f"{len(bearing)} slot-contract sections in this document; capacity_report() "
            "measures one section - use capacity_reports(html) for a per-page report"
        )
    if bearing:
        html = bearing[0]
    spec = _spec_for_html(html, family)
    by_id = {s["id"]: s for s in spec["slots"]}
    report: dict[str, dict] = {}
    for found in scan_slots(html):
        slot = by_id.get(found["id"])
        pieces = [slot_text(p) for p in _BR_RE.split(found["html"])]
        text = "\n".join(pieces)
        if slot is not None:
            chars, lines = _metrics(text, slot)
            est_fill: float | None = round(chars / slot["max_chars"], 4)
        else:  # element outside the contract: measure honestly, no capacity to divide by
            chars = sum(len(p) for p in pieces if p)
            lines = sum(max(1, math.ceil(len(p) / 32)) for p in pieces if p)
            est_fill = None
        report[found["id"]] = {"chars": chars, "lines": lines, "est_fill": est_fill}
    return report

def _slide_sections(html: str) -> list[str]:
    """Every `<section class="slide">` block in document order (comments/scripts masked,
    the same view lint-deck.py / deckjson.py take). The class attribute is read by
    CLASS_ATTR_RE, so all four HTML spellings count."""
    for pattern, repl in _MASK_RE:
        html = pattern.sub(repl, html)
    out: list[str] = []
    for m in SECTION_OPEN_RE.finditer(html):
        cm = CLASS_ATTR_RE.search(m.group(1))
        if not cm or "slide" not in attr_value(cm).split():
            continue
        close = SECTION_CLOSE_RE.search(html, m.end())
        if close is None:
            continue
        out.append(html[m.start():close.end()])
    return out

def capacity_reports(html: str, family: str | None = None) -> list[dict]:
    """Per-page capacity report: `[{index, family, slots}]`, in document order.

    `index` is the 1-based page number among all `<section class="slide">` pages (the
    number the linter uses); pages without a slot contract are skipped. This is the entry
    point for a whole deck - `capacity_report()` measures a single section only.
    """
    out: list[dict] = []
    for index, section in enumerate(_slide_sections(html), 1):
        if not scan_slots(section):
            continue
        try:
            spec = _spec_for_html(section, family)
        except ValueError:  # no contract: honest skip, nothing to measure against
            continue
        out.append(
            {
                "index": index,
                "family": spec["family"],
                "slots": capacity_report(section, spec["family"]),
            }
        )
    return out

def section_problems(section_html: str, family: str | None = None) -> list[Problem]:
    """Capacity findings for **one already-filled** section, measured against its contract.

    The section is read back into a content dict (the same text `capacity_report`
    measures, `\n` on `<br>`), so the rules, severities and fix hints are exactly
    `validate()`'s. This is the seam a linter maps into `major` hits.
    """
    spec = _spec_for_html(section_html, family)
    content: dict[str, str] = {}
    for found in scan_slots(section_html):
        content[found["id"]] = "\n".join(p for p in (slot_text(x) for x in _BR_RE.split(found["html"])) if p)
    return validate(content, spec["family"])

def deck_problems(html: str) -> list[dict]:
    """Capacity findings for every slot-contract page of a deck: `[{section, family, problems}]`.

    Only pages with findings appear; `section` is the 1-based page number among all
    `<section class="slide">` pages (issue #7 R06 acceptance: a filled 5-page deck is
    checked page by page, and two pages of the same family no longer overwrite each other).
    """
    out: list[dict] = []
    for index, section in enumerate(_slide_sections(html), 1):
        if not scan_slots(section):
            continue
        try:
            spec = _spec_for_html(section)
        except ValueError:  # no contract for this page
            continue
        problems = section_problems(section, spec["family"])
        if problems:
            out.append({"section": index, "family": spec["family"], "problems": problems})
    return out

def _spec_for_html(html: str, family: str | None = None) -> dict:
    if family:
        return family_spec(family)
    found = family_attr(html)
    if found and (SLOTS_DIR / f"{found}.json").is_file():
        return family_spec(found)
    found = [f["id"] for f in scan_slots(html)]
    for name in family_names():
        spec = family_spec(name)
        if [s["id"] for s in spec["slots"]] == found:
            return spec
    raise ValueError("cannot infer the family for this section; pass family=...")

# ── the engine ────────────────────────────────────────────────────────────

def _declared_text(value: object, slot: dict) -> str | None:
    """Text a content value stands for, or None when it is missing/not text.

    Accepted shapes: a plain string, or `{"kind": "text", "text": "..."}` (the
    object form R08's block model needs). `kind` mismatch is reported by validate.
    """
    if isinstance(value, str):
        return value
    if isinstance(value, dict):
        body = value.get("text")
        return body if isinstance(body, str) else None
    return None

def validate(content: dict | None, family: str) -> list[Problem]:
    """Does this copy fit the family? Empty list = fits.

    Checks, in order: contract/template drift, unknown slot keys, required slots, kind,
    per-slot max_chars / max_lines, then the family fill ratio. Fill bounds only apply
    once every required slot has copy, and they measure the *effective* page:
    an unsupplied slot keeps the template's placeholder text, exactly like
    `fill()` leaves it.
    """
    spec = family_spec(family)
    slots = spec["slots"]
    by_id = {s["id"]: s for s in slots}
    supplied = dict(content or {})
    template_slots = scan_slots(template_section(family))
    defaults = {f["id"]: slot_text(f["html"]) for f in template_slots}
    problems: list[Problem] = []

    # Contract <-> template drift: a slot the contract names but the template does not
    # carry can never be filled (the value would be dropped with no finding). Fail-closed
    # here so `fill()` degrades and the lint seam reports the page instead of silently
    # emitting the placeholder.
    template_ids = {f["id"] for f in template_slots}
    for slot in slots:
        if slot["id"] not in template_ids:
            problems.append(Problem("slot.template", slot["id"], "major",
                                    f"template for {family!r} has no data-slot={slot['id']!r} element "
                                    f"(contract and template have drifted)",
                                    "restore the data-slot attribute in the template (or drop the slot from the contract)"))

    for key in sorted({str(k) for k in supplied} - set(by_id)):
        problems.append(Problem("slot.unknown", key, "minor",
                                f"unknown slot {key!r} for family {family!r}",
                                f"use one of: {', '.join(by_id)}"))

    effective: dict[str, str] = {}
    required_ok = True

    def mark_missing(slot: dict) -> None:
        """No usable copy: the placeholder stays and a required slot fails.

        Blank text means the same thing in every accepted shape - `""`, `"  "` and
        `{"kind": "text", "text": ""}` - so `validate()` and `fill()` agree on the
        same content.
        """
        nonlocal required_ok
        sid = slot["id"]
        effective[sid] = defaults.get(sid, "")
        if slot["required"]:
            required_ok = False
            problems.append(Problem("slot.required", sid, "blocker",
                                    f"required slot {sid!r} has no copy",
                                    "supply the copy, or pick a family that does not need this slot"))

    for slot in slots:
        sid = slot["id"]
        value = supplied.get(sid)
        text = _declared_text(value, slot)
        if value is None or (isinstance(value, str) and not value.strip()):
            mark_missing(slot)
            continue
        declared = value.get("kind", TEXT_KIND) if isinstance(value, dict) else TEXT_KIND
        if declared != slot["kind"] or (slot["kind"] != TEXT_KIND and not isinstance(value, dict)):
            problems.append(Problem("slot.kind", sid, "major",
                                    f"{sid!r} expects kind={slot['kind']!r}, got {declared!r}",
                                    f"declare kind={slot['kind']!r} or drop the value"))
            effective[sid] = defaults.get(sid, "")
            continue
        if text is None:
            problems.append(Problem("slot.kind", sid, "major",
                                    f"{sid!r} expects text, got {type(value).__name__}",
                                    "pass a string (or {'kind': 'text', 'text': ...})"))
            effective[sid] = defaults.get(sid, "")
            continue
        if not text.strip():
            mark_missing(slot)
            continue
        effective[sid] = text

    for slot in slots:
        sid = slot["id"]
        text = effective.get(sid, "")
        if not text:
            continue
        chars, lines = _metrics(text, slot)
        if chars > slot["max_chars"]:
            problems.append(Problem("slot.max_chars", sid, "major",
                                    f"{sid}: {chars} chars > {slot['max_chars']} max ({slot['role']} slot)",
                                    FIX_ORDER))
        if lines > slot["max_lines"]:
            problems.append(Problem("slot.max_lines", sid, "major",
                                    f"{sid}: ~{lines} rendered lines > {slot['max_lines']} max",
                                    FIX_ORDER))

    cap = spec["capacity"]
    total_max = sum(s["max_chars"] for s in slots) or 1
    total_used = sum(_metrics(effective.get(s["id"], ""), s)[0] for s in slots)
    fill = total_used / total_max
    if required_ok and fill > cap["fill_ratio_max"]:
        problems.append(Problem("slot.fill_max", "*", "major",
                                f"{family}: fill {fill:.3f} > {cap['fill_ratio_max']} (copy is too dense for this family)",
                                FIX_ORDER))
    elif required_ok and fill < cap["fill_ratio_min"]:
        problems.append(Problem("slot.fill_min", "*", "minor",
                                f"{family}: fill {fill:.3f} < {cap['fill_ratio_min']} (page would read as empty)",
                                "add the missing support copy, or pick a fuller family"))
    return problems

def splice_section(section: str, values: dict[str, str]) -> str:
    """Replace the inner text of each supplied `data-slot` element, one splice per slot.

    The splicer is this module's: `scan_slots` reads every HTML spelling of `data-slot`,
    so this is the only slot-edit path (assemble_deck's old fill helper is gone). A value
    lands in its own element, HTML-escaped, verbatim - `\n` becomes `<br>` for a
    deliberate line break, nothing else is rewritten.

    Public because the block-JSON render (`deckjson.py`) must splice with exactly this
    contract; `fill()` is the only other caller.
    """
    nested = [sid for sid in nested_slot_ids(section) if sid in values]
    if nested:
        raise ValueError(
            f"data-slot {nested[0]!r} is nested inside another data-slot element: the outer "
            "element's splice would replace the inner element, so the inner edit would be "
            "dropped silently - do not nest data-slot elements"
        )
    unclosed = [sid for sid in unclosed_slot_ids(section) if sid in values]
    if unclosed:
        raise ValueError(
            f"data-slot {unclosed[0]!r} has no matching close tag: the text splice cannot "
            "address it and the edit would be dropped silently - close the element in the "
            "page markup (or drop its data-slot)"
        )
    out = section
    for found in reversed(scan_slots(section)):
        text = values.get(found["id"])
        if text is None:
            continue
        escaped = html_mod.escape(text, quote=False).replace("\n", "<br>")
        out = out[: found["start"]] + escaped + out[found["end"]:]
    return out

def fill(family: str, content: dict | None) -> FillResult:
    """Fill the family's `<section>` with `content`; geometry stays byte-identical.

    Only the text nodes of the declared `data-slot` elements change (one string splice
    per supplied slot). A missing or empty slot keeps the template's placeholder copy;
    a supplied value is emitted verbatim, braces included. Validation problems never
    alter the markup; they only set `degraded` and travel on the result.
    """
    spec = family_spec(family)
    problems = validate(content, family)
    values: dict[str, str] = {}
    for slot in spec["slots"]:
        value = (content or {}).get(slot["id"])
        text = _declared_text(value, slot)
        if text is None or not text.strip():
            continue
        # Same kind gate as validate(): a value whose declared kind does not match the
        # slot is reported as `slot.kind`, so fill() must keep the placeholder too -
        # otherwise validate() measures the placeholder while the output carries the
        # mismatched value.
        declared = value.get("kind", TEXT_KIND) if isinstance(value, dict) else TEXT_KIND
        if declared != slot["kind"] or (slot["kind"] != TEXT_KIND and not isinstance(value, dict)):
            continue
        values[slot["id"]] = text
    html = splice_section(template_section(family), values)
    degraded = any(p.severity in ("blocker", "major") for p in problems)
    return FillResult(html=html, degraded=degraded, problems=tuple(problems))

# ── CLI ───────────────────────────────────────────────────────────────────

def _print_problems(problems: list[Problem]) -> None:
    for p in problems:
        print(f"{p.severity.upper()} [{p.rule}] {p.slot}: {p.description}")
        print(f"    fix: {p.suggested_fix}")

def main() -> None:
    try:
        from runner import reconfigure_stdio

        reconfigure_stdio()
    except Exception:  # pragma: no cover - console hygiene only
        pass
    ap = argparse.ArgumentParser(prog="slotfit.py", description="fatiao-slides slot engine")
    sub = ap.add_subparsers(dest="cmd", required=True)
    p_list = sub.add_parser("list", help="every family contract")
    p_list.add_argument("--json", action="store_true", help="machine-readable")
    p_rep = sub.add_parser("report", help="capacity report for a filled section")
    p_rep.add_argument("file", type=Path)
    p_rep.add_argument("--family", default=None)
    p_val = sub.add_parser("validate", help="check a content JSON against a family")
    p_val.add_argument("family")
    p_val.add_argument("content", type=Path)
    p_cnt = sub.add_parser("counts", help="check enumerable array counts against a family")
    p_cnt.add_argument("family")
    p_cnt.add_argument("counts", type=Path, help="JSON object mapping count name to an int")
    args = ap.parse_args()
    if args.cmd == "list":
        listing = slots_listing()
        if args.json:
            print(json.dumps(listing, ensure_ascii=False, indent=2))
        else:
            for spec in listing:
                required = [s["id"] for s in spec["slots"] if s["required"]]
                print(f"{spec['family']}: {len(spec['slots'])} slots "
                      f"(required: {', '.join(required) or '-'}) -> {spec['template']}")
                for s in spec["slots"]:
                    print(f"  {s['id']:<16} {s['kind']:<6} max_chars={s['max_chars']:<4} "
                          f"max_lines={s['max_lines']} required={str(s['required']).lower():<5} "
                          f"role={s['role']} token={s['token']}")
        return
    if args.cmd == "report":
        html = args.file.read_text(encoding="utf-8")
        try:
            pages = capacity_reports(html, args.family)
            # One contract page: keep the flat {slot: …} shape. Several: per-page list.
            report = pages if len(pages) > 1 else capacity_report(html, args.family)
        except ValueError as exc:
            raise SystemExit(f"slotfit.py report: {exc}")
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return
    if args.cmd == "counts":
        given = json.loads(args.counts.read_text(encoding="utf-8"))
        problems = count_problems(given, args.family)
        _print_problems(problems)
        degraded = any(p.severity in ("blocker", "major") for p in problems)
        print(f"{args.family}: {'DEGRADED' if degraded else 'ok'} "
              f"({len(problems)} count problem(s))")
        raise SystemExit(1 if degraded else 0)
    content = json.loads(args.content.read_text(encoding="utf-8"))
    problems = validate(content, args.family)
    _print_problems(problems)
    degraded = any(p.severity in ("blocker", "major") for p in problems)
    print(f"{args.family}: {'DEGRADED' if degraded else 'ok'} "
          f"({len(problems)} problem(s), geometry untouched)")
    raise SystemExit(1 if degraded else 0)

if __name__ == "__main__":
    main()
