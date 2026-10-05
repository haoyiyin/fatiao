#!/usr/bin/env python3
"""Issue #7 R06 acceptance tests for the constrained-composition slot engine.

    python tests/test_slotfit.py

Covers: contract <-> template reverse-check (ids / order / required flags, no drift),
`validate()` for required / kind / max_chars / max_lines / fill band, `fill()`
geometry byte-identity and round-trip, `capacity_report()`, `slots_listing()`.
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(ROOT / "scripts"))

import slotfit  # noqa: E402

failures = 0

def check(name: str, cond: bool, detail: str = "") -> None:
    global failures
    if cond:
        print(f"PASS {name}")
    else:
        failures += 1
        print(f"FAIL {name} {detail}")

# Every contract in templates/slots/ is reverse-checked; the two completed families must be there.
FAMILIES = slotfit.family_names()
check("both completed families have a contract",
      {"asym-2-1", "hero-number"} <= set(FAMILIES), str(FAMILIES))

def template_content(family: str) -> dict:
    """The template's own placeholder copy, keyed by slot id."""
    section = slotfit.template_section(family)
    return {f["id"]: slotfit.slot_text(f["html"]) for f in slotfit.scan_slots(section)}

def mask_slot_text(html: str) -> str:
    """Blank every slot's inner text; what is left must be byte-identical to the template."""
    out = html
    for found in reversed(slotfit.scan_slots(html)):
        out = out[: found["start"]] + "\0" + out[found["end"]:]
    return out

# ── catalog ───────────────────────────────────────────────────────────────
listing = slotfit.slots_listing()
check("slots_listing covers exactly the shipped families",
      [x["family"] for x in listing] == FAMILIES, str([x["family"] for x in listing]))
check("slots_listing carries template/slots/capacity",
      all({"template", "slots", "capacity"} <= set(x) for x in listing))
check("slots_listing is JSON-serialisable", isinstance(json.dumps(listing), str))

# ── per-family contract <-> template reverse-check ────────────────────────
for family in FAMILIES:
    spec = slotfit.family_spec(family)
    template_path = ROOT / spec["template"]
    section = slotfit.template_section(family)
    found = slotfit.scan_slots(section)
    ids = [s["id"] for s in spec["slots"]]
    found_ids = [f["id"] for f in found]

    check(f"{family}: template file exists", template_path.is_file(), str(template_path))
    check(f"{family}: section carries data-family", f'data-family="{family}"' in section)
    check(f"{family}: JSON slot ids == template data-slot order", ids == found_ids,
          f"json={ids} template={found_ids}")
    check(f"{family}: no duplicate slot ids", len(set(found_ids)) == len(found_ids), str(found_ids))
    check(f"{family}: every slot is a boolean required flag",
          all(isinstance(s["required"], bool) for s in spec["slots"]))
    check(f"{family}: at least one required slot", any(s["required"] for s in spec["slots"]))
    check(f"{family}: required slots exist in the template",
          set(ids) >= {s["id"] for s in spec["slots"] if s["required"]})
    check(f"{family}: kinds are known",
          all(s["kind"] in slotfit.KNOWN_KINDS for s in spec["slots"]), str(ids))
    cap = spec["capacity"]
    check(f"{family}: capacity bounds are sane",
          0.0 <= cap["fill_ratio_min"] < cap["fill_ratio_max"] <= 1.0, str(cap))
    check(f"{family}: max_chars > max_lines (a line estimate is possible)",
          all(s["max_chars"] >= s["max_lines"] for s in spec["slots"]))

    # The shipped placeholder copy must validate clean: a template may never advertise
    # a page its own contract rejects.
    content = template_content(family)
    problems = slotfit.validate(content, family)
    check(f"{family}: shipped placeholder copy validates clean", problems == [], str(problems))

    # fill() round-trip: with the template's own copy the section must come back
    # byte-identical - proof that fill only touches text nodes.
    result = slotfit.fill(family, content)
    check(f"{family}: fill round-trip is byte-identical", result.html == section,
          f"len {len(result.html)} != {len(section)}")
    check(f"{family}: round-trip is not degraded", not result.degraded, str(result.problems))
    check(f"{family}: fill -> re-scan keeps ids and order",
          [f["id"] for f in slotfit.scan_slots(result.html)] == found_ids)

    # capacity_report sees every declared slot and measures the shipped copy.
    report = slotfit.capacity_report(result.html)
    check(f"{family}: capacity_report covers every declared slot", set(report) == set(ids),
          str(sorted(report)))
    check(f"{family}: est_fill is a number in [0, 1] for shipped copy",
          all(isinstance(v["est_fill"], float) and 0.0 <= v["est_fill"] <= 1.0 for v in report.values()),
          str(report))
    check(f"{family}: report lines <= contract max_lines",
          all(report[s["id"]]["lines"] <= s["max_lines"] for s in spec["slots"]), str(report))
    check(f"{family}: report chars match the visible copy",
          all(report[s["id"]]["chars"] == len(content[s["id"]]) for s in spec["slots"]), str(report))

# ── fill semantics: absent / partial copy ─────────────────────────────────
hero_content = template_content("hero-number")
partial = slotfit.fill("hero-number", {"metric": "87%", "headline": "续费率"})
check("fill replaces supplied slots", "87%" in partial.html and "续费率" in partial.html)
check("fill keeps the template copy for absent slots", "CORE METRIC" in partial.html)
check("partial fill is not degraded (required slots supplied)", not partial.degraded, str(partial.problems))
empty_optional = slotfit.fill("hero-number", dict(hero_content, support=""))
check("fill treats an empty value as absent (placeholder kept)", "口径" in empty_optional.html)
check("fill -> str() is the section", str(partial) == partial.html)

# ── the acceptance case: a 200-char headline ──────────────────────────────
over = dict(hero_content, headline="超" * 200)
problems = slotfit.validate(over, "hero-number")
rules = {p.rule for p in problems}
check("200-char headline: reported out of capacity", "slot.max_chars" in rules, str(sorted(rules)))
check("200-char headline: over the line ceiling too", "slot.max_lines" in rules, str(sorted(rules)))
check("200-char headline: family fill band exceeded", "slot.fill_max" in rules, str(sorted(rules)))
check("200-char headline: severity is major (lint reports it)",
      all(p.severity == "major" for p in problems if p.slot != "*") and
      all(p.severity == "major" for p in problems if p.slot == "*")
      and all(p.severity in ("blocker", "major", "minor") for p in problems))
check("every problem carries rule/slot/severity/description/suggested_fix",
      all(len(p) == 5 and p.rule and p.slot and p.description and p.suggested_fix for p in problems))
check("out-of-capacity is degraded", slotfit.fill("hero-number", over).degraded)

section = slotfit.template_section("hero-number")
filled = slotfit.fill("hero-number", over)
check("fill still emits the over-long copy (no silent truncation)", "超" * 200 in filled.html)
check("required/fill checks: geometry byte-identical outside slot text",
      mask_slot_text(filled.html) == mask_slot_text(section),
      "bytes changed outside the data-slot text nodes")
check("byte delta == the length difference of the one changed text node",
      len(filled.html) - len(section) == 200 - len(hero_content["headline"]),
      f"{len(filled.html) - len(section)}")
report = slotfit.capacity_report(filled.html, "hero-number")
check("capacity_report flags the overrun (est_fill > 1)", report["headline"]["est_fill"] > 1,
      str(report["headline"]))
check("capacity_report counts exactly the rendered copy", report["headline"]["chars"] == 200,
      str(report["headline"]))
check("capacity_report infers the family from data-family without an argument",
      slotfit.capacity_report(filled.html) == report)

# ── validate: required / kind / unknown ───────────────────────────────────
missing = slotfit.validate({"headline": "x"}, "hero-number")
check("missing required slot is a blocker",
      any(p.rule == "slot.required" and p.severity == "blocker" and p.slot == "metric" for p in missing),
      str(missing))
kind = slotfit.validate({"metric": 42, "headline": "x"}, "hero-number")
check("non-string value is a kind problem",
      any(p.rule == "slot.kind" and p.severity == "major" and p.slot == "metric" for p in kind), str(kind))
kind_dict = slotfit.validate({"metric": {"kind": "image"}, "headline": "x"}, "hero-number")
check("dict with a mismatching kind is a kind problem",
      any(p.rule == "slot.kind" and p.slot == "metric" for p in kind_dict), str(kind_dict))
dict_ok = slotfit.validate({"metric": {"kind": "text", "text": "87%"}, "headline": "x"}, "hero-number")
check("dict with kind=text is accepted", dict_ok == [], str(dict_ok))
filled_dict = slotfit.fill("hero-number", {"metric": {"kind": "text", "text": "87%"}, "headline": "x"})
check("fill understands the {kind,text} object form", "87%" in filled_dict.html)
mismatch = {"metric": {"kind": "image", "text": "999"}, "headline": "H"}
mismatch_problems = slotfit.validate(mismatch, "hero-number")
mismatch_fill = slotfit.fill("hero-number", mismatch)
check("fill() applies the same kind gate as validate() (placeholder, not the value)",
      any(p.rule == "slot.kind" for p in mismatch_problems)
      and "999" not in mismatch_fill.html and "42%" in mismatch_fill.html
      and mismatch_fill.degraded,
      f"degraded={mismatch_fill.degraded} html_has_value={'999' in mismatch_fill.html} problems={mismatch_problems}")
unknown = slotfit.validate({"headline": "x", "bogus": "y"}, "hero-number")
check("unknown slot key is reported (minor)",
      any(p.rule == "slot.unknown" and p.severity == "minor" and p.slot == "bogus" for p in unknown),
      str(unknown))

# fill ratio applies only once the required slots have copy.
thin = slotfit.validate({"metric": "1", "headline": ""}, "hero-number")
check("an empty required slot is missing, not a capacity warning",
      any(p.rule == "slot.required" and p.slot == "headline" for p in thin) and
      not any(p.rule == "slot.fill_min" for p in thin), str(thin))

# ── R06 repair: supplied copy is emitted verbatim, one slot at a time ─────
braced = slotfit.fill("hero-number", {"metric": "{{x}}", "headline": "ok"})
braced_inner = {f["id"]: f["html"] for f in slotfit.scan_slots(braced.html)}
check("copy containing {{...}} is not stripped from the output", braced_inner["metric"] == "{{x}}",
      repr(braced_inner["metric"]))
check("...and the braces are ordinary copy, not a validation problem",
      slotfit.validate({"metric": "{{x}}", "headline": "ok"}, "hero-number") == [] and not braced.degraded)
cross = slotfit.fill("hero-number", {"metric": "{{headline}}", "headline": "REAL"})
cross_inner = {f["id"]: f["html"] for f in slotfit.scan_slots(cross.html)}
check("one slot's text never interpolates into another", cross_inner["metric"] == "{{headline}}",
      repr(cross_inner["metric"]))
check("...while the named slot still gets its own copy", cross_inner["headline"] == "REAL")

# ── R06 repair: a blank value means the same in every accepted shape ──────
plain_blank = slotfit.validate({"metric": "", "headline": "x"}, "hero-number")
dict_blank = slotfit.validate({"metric": {"kind": "text", "text": "   "}, "headline": "x"}, "hero-number")
check("blank required slot is a blocker in both accepted shapes",
      [p.rule for p in plain_blank] == [p.rule for p in dict_blank] == ["slot.required"]
      and plain_blank[0].severity == dict_blank[0].severity == "blocker",
      f"{plain_blank} vs {dict_blank}")
filled_blank = slotfit.fill("hero-number", {"metric": {"kind": "text", "text": ""}, "headline": "x"})
check("fill keeps the placeholder for a dict-wrapped blank copy and degrades",
      "42%" in filled_blank.html and filled_blank.degraded)
check("capacity_report measures the emitted placeholder, the blocker names the missing copy",
      slotfit.capacity_report(filled_blank.html)["metric"]["chars"] == 3
      and any(p.rule == "slot.required" for p in filled_blank.problems))

# ── R06 repair: advice order is type -> copy -> family ────────────────────
advice = next(p.suggested_fix for p in slotfit.validate(over, "hero-number") if p.rule == "slot.max_chars")
check("capacity advice: shrink the type first, shorten the copy second, family last",
      advice.index("shrink") < advice.index("copy") < advice.index("family"), advice)

# ── R06 acceptance: a filled 5-page deck is checked page by page ──────────
five_pages = [
    slotfit.fill("hero-number", dict(hero_content, metric=metric)).html
    for metric in ("87%", "12ms", "3.2x", "99.9%", "48h")
]
deck5 = '<div class="deck">\n' + "\n".join(five_pages) + "\n</div>"
check("5-page filled deck: every page is seen",
      [(r["index"], r["family"]) for r in slotfit.capacity_reports(deck5)]
      == [(i, "hero-number") for i in range(1, 6)], str(slotfit.capacity_reports(deck5)))
check("5-page filled deck: no capacity finding on any page",
      slotfit.deck_problems(deck5) == [], str(slotfit.deck_problems(deck5)))
over_page = slotfit.fill("hero-number", {"metric": "123", "headline": "超" * 200}).html
deck_mixed = '<div class="deck">\n' + five_pages[0] + "\n" + over_page + "\n</div>"
found = slotfit.deck_problems(deck_mixed)
check("over-capacity copy is found on the page it is on (not merged by slot id)",
      len(found) == 1 and found[0]["section"] == 2
      and {"slot.max_chars", "slot.max_lines"} <= {p.rule for p in found[0]["problems"]},
      str(found))
check("deck findings carry the validate()-shaped fields a lint mapping needs",
      all(len(p) == 5 and p.rule and p.severity in ("blocker", "major", "minor")
          and p.description and p.suggested_fix for p in found[0]["problems"]))
check("section_problems is the same view for one filled section",
      slotfit.section_problems(five_pages[0]) == []
      and any(p.rule == "slot.max_chars" for p in slotfit.section_problems(over_page)))
try:
    slotfit.capacity_report(deck_mixed)
    check("capacity_report refuses a multi-section document instead of merging slots", False,
          "no error raised")
except ValueError as exc:
    check("capacity_report refuses a multi-section document instead of merging slots",
          "capacity_reports" in str(exc), str(exc))

# ── R06: every HTML spelling of the slot attributes is read (review NEW-1) ──
# `scan_slots`/`_spec_for_html` used to require the double-quoted spelling, so a page
# written `data-slot='metric'` was invisible to the whole engine: `deck_problems() -> []`,
# `capacity_reports()` skipped it, and a 200-char metric shipped behind a PASS. HTML
# allows all four spellings; lint-deck.py's slide matcher reads them (issue #7 R10) and
# the engine must agree, or the H8 gate is escapable by quote style.
def respell(markup: str, attr: str, spelling: str) -> str:
    pattern = re.compile(rf'\b{attr}="([^"]*)"')
    if spelling == "single":
        return pattern.sub(lambda m: f"{attr}='{m.group(1)}'", markup)
    if spelling == "unquoted":
        return pattern.sub(lambda m: f"{attr}={m.group(1)}", markup)
    return pattern.sub(lambda m: f'{attr} = "{m.group(1)}"', markup)

for spelling in ("single", "unquoted", "spaced"):
    respelled = respell(over_page, "data-slot", spelling)
    check(f"{spelling}-spelled data-slot: the engine still sees all four slots",
          [f["id"] for f in slotfit.scan_slots(respelled)]
          == [f["id"] for f in slotfit.scan_slots(over_page)],
          str(slotfit.scan_slots(respelled)))
    findings = slotfit.deck_problems(f'<div class="deck">\n{respelled}\n</div>')
    check(f"{spelling}-spelled data-slot: the over-capacity page is still flagged",
          len(findings) == 1
          and "slot.max_chars" in {p.rule for p in findings[0]["problems"]},
          str(findings))
    check(f"{spelling}-spelled data-slot: capacity_report still measures the copy",
          slotfit.capacity_report(respelled)["headline"]["chars"] == 200,
          str(slotfit.capacity_report(respelled)))

for spelling in ("single", "unquoted", "spaced"):
    check(f"{spelling}-spelled data-family is read (family inferred without an argument)",
          slotfit.capacity_report(respell(over_page, "data-family", spelling))["headline"]["chars"] == 200)

plain_class = over_page.replace('class="slide is-active"', 'class="slide"', 1)
for spelling in ("single", "unquoted", "spaced"):
    page = respell(plain_class, "class", spelling)
    check(f"{spelling}-spelled class=…slide… counts as a slide",
          len(slotfit._slide_sections(f'<div class="deck">\n{page}\n</div>')) == 1,
          str(slotfit._slide_sections(f'<div class="deck">\n{page}\n</div>'))[:120])

# ── every attribute of a real template, every spelling (review NEW-1 guard) ──
# The guards above requote the attributes a test remembered (class/data-family/
# data-slot). This one rewrites **every** double-quoted attribute on the shipped
# template - style, data-title, href, id, everything - so a matcher that only knows
# `attr="..."` cannot slip back in unnoticed. The whole engine must read the same page:
# the slot scan, the capacity findings, the `fill()` splice and `slotfit.splice_section`
# (the block-model splice path; assemble_deck's old double-quote-only fill helper used to
# return the section unfilled).
def requote_all(markup: str, spelling: str) -> str:
    """Rewrite every double-quoted attribute of `markup` in another HTML spelling."""
    pattern = re.compile(r'(?P<name>[a-zA-Z_:][-\w:.]*)\s*=\s*"(?P<value>[^"]*)"')
    def sub(m: re.Match) -> str:
        value = m.group("value")
        if spelling == "single":
            return m.group(0) if "'" in value else f"{m.group('name')}='{value}'"
        if spelling == "spaced":
            return f'{m.group("name")} = "{value}"'
        if re.search(r'''(?:\s|"|'|`|=|<|>)''', value):
            return m.group(0)  # not a legal HTML5 unquoted value
        return f"{m.group('name')}={value}"
    return pattern.sub(sub, markup)

hero_template = (ROOT / "templates/single-page/hero-number.html").read_text(encoding="utf-8")
hero_over = hero_template.replace(">42%<", ">" + "9" * 200 + "<", 1)
hero_ids = [f["id"] for f in slotfit.scan_slots(hero_over)]
hero_rules = [p.rule for d in slotfit.deck_problems(hero_over) for p in d["problems"]]
for spelling in ("single", "spaced", "unquoted"):
    page = requote_all(hero_over, spelling)
    check(f"every-attribute {spelling} requote: the slot scan sees the same slots",
          [f["id"] for f in slotfit.scan_slots(page)] == hero_ids,
          str([f["id"] for f in slotfit.scan_slots(page)]))
    check(f"every-attribute {spelling} requote: the same capacity findings fire",
          [p.rule for d in slotfit.deck_problems(page) for p in d["problems"]] == hero_rules)
    check(f"every-attribute {spelling} requote: capacity_report measures the copy",
          slotfit.capacity_report(page)["metric"]["chars"] == 200)
    refill = slotfit.fill("hero-number", {"metric": "87%", "headline": "续费率"})
    check(f"every-attribute {spelling} requote: fill() still splices its own template",
          refill.html.count('data-slot') == 4 and "87%" in refill.html)
    spliced = slotfit.splice_section(page, {"metric": "7x"})
    check(f"every-attribute {spelling} requote: slotfit.splice_section splices the slot",
          "7x" in spliced and ">42%<" not in spliced,
          spliced[spliced.find("data-slot"):][:70])

# ── entity-encoded attribute values read like the browser reads them (B-NEW1/2/5/7) ──
# Chrome decodes character references in an attribute value before the value is read -
# `class="sli&#100;e"` is a slide and `data-slot="met&#114;ic"` names the metric slot -
# so a scanner that reads the raw bytes sees a different page. The entity-encoded metric
# slipped past the capacity gate (200 chars, rc=0), and an entity-encoded `data-slot`
# alone failed closed with a hint no spelling could satisfy.
def entity_encode_values(markup: str) -> str:
    """Every double-quoted attribute value written as numeric character references.

    Encoding *every* character is the strongest spelling the engine must still read:
    the decoded value is identical to the original, so the same slots, the same family
    and the same capacity findings must come out.
    """
    pattern = re.compile(r'(?P<name>[a-zA-Z_:][-\w:.]*)\s*=\s*"(?P<value>[^"]*)"')
    return pattern.sub(
        lambda m: f'{m.group("name")}="' + "".join(f"&#{ord(ch)};" for ch in m.group("value")) + '"',
        markup)

hero_entity = entity_encode_values(hero_over)
check("the entity fixture really encodes the attributes",
      "&#109;&#101;&#116;&#114;&#105;&#99;" in hero_entity and 'data-slot="metric"' not in hero_entity)
check("entity-encoded attributes: the slot scan sees every slot",
      [f["id"] for f in slotfit.scan_slots(hero_entity)] == hero_ids,
      str([f["id"] for f in slotfit.scan_slots(hero_entity)]))
check("entity-encoded attributes: the same capacity findings fire",
      [p.rule for d in slotfit.deck_problems(hero_entity) for p in d["problems"]] == hero_rules,
      str([[p.rule for p in d["problems"]] for d in slotfit.deck_problems(hero_entity)]))
try:
    entity_report = slotfit.capacity_report(hero_entity)
except ValueError as exc:
    entity_report = {"error": str(exc)}
check("entity-encoded attributes: capacity_report measures the copy",
      isinstance(entity_report.get("metric"), dict) and entity_report["metric"]["chars"] == 200,
      str(entity_report)[:200])
entity_spliced = slotfit.splice_section(hero_entity, {"metric": "7x"})
check("entity-encoded attributes: slotfit.splice_section splices the slot",
      "7x" in entity_spliced and ">42%<" not in entity_spliced,
      entity_spliced[entity_spliced.find("data-slot"):][:70])
# The false-blocker half (B-NEW2): a *valid* page whose slot id is only entity-encoded
# used to report `slot.required` for copy that is visibly present.
hero_plain = hero_over.replace(">" + "9" * 200 + "<", ">42%<", 1)
entity_only = hero_plain.replace('data-slot="metric"', 'data-slot="met&#114;ic"')
check("entity-encoded data-slot on a valid page is not a false blocker",
      slotfit.deck_problems(entity_only) == [], str(slotfit.deck_problems(entity_only)))

# ── comments are not markup for the slot scan either (B-NEW4) ─────────────
commented = ('<div class="deck"><section class="slide" data-family="hero-number">'
             '<!-- <div data-slot="metric">' + "9" * 200 + '</div> -->'
             '<div data-slot="eyebrow">E</div><h2 data-slot="headline">H</h2>'
             '<div data-slot="support">S</div></section></div>')
check("a commented-out slot is not counted by the slot scan",
      "metric" not in [f["id"] for f in slotfit.scan_slots(commented)])
try:
    commented_report = slotfit.capacity_report(commented)
except ValueError as exc:
    commented_report = {"error": str(exc)}
check("a commented-out 200-char copy cannot buy capacity",
      "metric" not in commented_report, str(commented_report)[:160])
check("a commented-out required slot is reported missing (fail-closed)",
      any(p.rule == "slot.required" and p.slot == "metric"
          for d in slotfit.deck_problems(commented) for p in d["problems"]),
      str(slotfit.deck_problems(commented)))

# ── malformed slot elements are refused by the splice, not silently dropped ──
# An unclosed element is seen by `scan_elements` and skipped by `scan_slots`, so the
# edit used to be accepted and dropped (B-NEW3); nested elements make the outer splice
# replace the inner element (B-NEW6).
UNCLOSED_SECTION = ('<section class="slide" data-family="hero-number">'
                    '<div data-slot="metric">42%</div><h2 data-slot="headline">OLD</section>')
try:
    slotfit.splice_section(UNCLOSED_SECTION, {"headline": "NEW"})
    check("splice_section refuses an unclosed slot (would drop the edit)", False, "no error raised")
except ValueError as exc:
    check("splice_section refuses an unclosed slot (would drop the edit)",
          "headline" in str(exc) and "close" in str(exc), str(exc))
NESTED_SECTION = ('<section class="slide" data-family="hero-number">'
                  '<div data-slot="headline"><span data-slot="metric">inner</span></div></section>')
try:
    slotfit.splice_section(NESTED_SECTION, {"metric": "NEW"})
    check("splice_section refuses nested slots (would drop the inner edit)", False, "no error raised")
except ValueError as exc:
    check("splice_section refuses nested slots (would drop the inner edit)",
          "metric" in str(exc) and "nested" in str(exc), str(exc))
SELF_CLOSED_SECTION = ('<section class="slide" data-family="hero-number">'
                       '<div data-slot="metric">42%</div><h2 data-slot="headline"/>'
                       '</section>')
try:
    slotfit.splice_section(SELF_CLOSED_SECTION, {"headline": "NEW"})
    check("splice_section refuses a self-closed text slot (no text node to splice)",
          False, "no error raised")
except ValueError as exc:
    check("splice_section refuses a self-closed text slot (no text node to splice)",
          "headline" in str(exc), str(exc))
check("the splice still runs on a well-formed section",
      "NEW" in slotfit.splice_section(UNCLOSED_SECTION.replace("OLD", "OLD</h2>"),
                                      {"headline": "NEW"}))

# ── R06 acceptance: lint-deck.py reports the overrun as H8/major ──────────
# The engine seam alone is not enough: an over-capacity page used to ship behind
# `lint-deck.py`'s green gate because nothing called `deck_problems()`. Run the real
# linter, the way the delivery flow does.
import subprocess  # noqa: E402
import tempfile  # noqa: E402

def run_lint(markup: str, *flags: str) -> subprocess.CompletedProcess:
    tmpdir = Path(tempfile.mkdtemp(prefix="fatiao-slotfit-lint-"))
    page = tmpdir / "deck.html"
    page.write_text(markup, encoding="utf-8")
    return subprocess.run(
        [sys.executable, str(ROOT / "scripts" / "lint-deck.py"), str(page), *flags],
        capture_output=True, text=True, encoding="utf-8", errors="replace")

clean_lint = run_lint('<div class="deck">\n' + five_pages[0] + "\n</div>")
check("a within-capacity slot page still passes lint",
      clean_lint.returncode == 0 and "H8" not in clean_lint.stdout,
      clean_lint.stdout[-300:])
over_lint = run_lint('<div class="deck">\n' + over_page + "\n</div>", "--json")
over_report = json.loads(over_lint.stdout)
over_issues = over_report["files"][0]["issues"]
over_h8 = [i for i in over_issues if i["rule"] == "H8"]
check("an over-capacity slot page FAILs lint as H8/major (issue #7 R06)",
      over_lint.returncode == 1 and over_report["files"][0]["pass"] is False and over_h8,
      str(over_issues)[:300])
h8_text = " ".join(i["description"] for i in over_h8)
check("the H8 hit is major, carries the engine rule and a fix",
      all(i["severity"] == "major" and i["slide"] == 1 and i["suggested_fix"] for i in over_h8)
      and "slot.max_chars" in h8_text and "slot.max_lines" in h8_text,
      str([(i["severity"], i["description"][:60]) for i in over_h8]))
single_quoted = over_page.replace('class="slide is-active"', "class='slide is-active'", 1) \
    .replace('data-family="hero-number"', "data-family='hero-number'", 1)
single_lint = run_lint('<div class="deck">\n' + single_quoted + "\n</div>", "--json")
check("a single-quoted class page is still measured (no quote-style blind spot)",
      any(i["rule"] == "H8" for i in json.loads(single_lint.stdout)["files"][0]["issues"]),
      single_lint.stdout[:200])
# The engine scan and the family read must accept the slot attribute itself too: the
# round-1 guard test above requoted only `class`/`data-family`, so `data-slot='metric'`
# sailed past `deck_problems()` and the page shipped green (review NEW-1).
slot_single = respell(over_page, "data-slot", "single")
slot_single_lint = run_lint('<div class="deck">\n' + slot_single + "\n</div>", "--json")
slot_single_issues = json.loads(slot_single_lint.stdout)["files"][0]["issues"]
check("a single-quoted data-slot page FAILs lint as H8 too",
      slot_single_lint.returncode == 1
      and any(i["rule"] == "H8" for i in slot_single_issues),
      str(slot_single_issues)[:200])
minor_only = run_lint(
    '<div class="deck">\n' + slotfit.fill("hero-number", dict(
        template_content("hero-number"), metric="x", headline="H", support="tiny")).html
    + "\n</div>", "--json")
minor_issues = json.loads(minor_only.stdout)["files"][0]["issues"]
check("engine-minor findings (under-fill) do not fail the lint",
      not [i for i in minor_issues if i["rule"] == "H8"], str(minor_issues)[:200])

# The delivery flow runs `deck.py check` (lint + the image gate), not the linter alone:
# the over-capacity page must fail that gate too, or R06 is still optional.
gate_tmp = Path(tempfile.mkdtemp(prefix="fatiao-slotfit-gate-"))
gate_page = gate_tmp / "deck.html"
gate_page.write_text('<div class="deck">\n' + over_page + "\n</div>", encoding="utf-8")
gate = subprocess.run([sys.executable, str(ROOT / "scripts" / "deck.py"), "check", str(gate_page)],
                      capture_output=True, text=True, encoding="utf-8", errors="replace")
check("the delivery gate (`deck.py check`) fails on the over-capacity page",
      gate.returncode == 1, (gate.stdout + gate.stderr)[-300:])
slot_single_page = gate_tmp / "single.html"
slot_single_page.write_text('<div class="deck">\n' + slot_single + "\n</div>", encoding="utf-8")
gate_single = subprocess.run([sys.executable, str(ROOT / "scripts" / "deck.py"), "check",
                              str(slot_single_page)], capture_output=True, text=True,
                             encoding="utf-8", errors="replace")
check("...including the single-quoted data-slot spelling (no quote-style escape)",
      gate_single.returncode == 1, (gate_single.stdout + gate_single.stderr)[-300:])

# ── L5: narrative families added on top of the composition vocabulary ─────
# The generic reverse-check above already covers ids/order/placeholder/fill round-trip for
# every contract. These are the per-family capacity / validate / fill cases the L5 spec
# asks for: a required slot dropped is a blocker, an over-capacity value is a max_chars
# finding, and fill() substitutes in its own slot only.
NEW_FAMILIES = ("agenda", "kpi-row", "funnel", "pyramid", "quote-portrait",
                "timeline-vertical", "code-diff")
check("every L5 narrative family has a slot contract",
      set(NEW_FAMILIES) <= set(FAMILIES), str(sorted(set(NEW_FAMILIES) - set(FAMILIES))))

for family in NEW_FAMILIES:
    spec = slotfit.family_spec(family)
    base = template_content(family)
    check(f"{family}: shipped copy validates clean", slotfit.validate(base, family) == [],
          str(slotfit.validate(base, family)))
    required = next(s["id"] for s in spec["slots"] if s["required"])
    missing = {k: v for k, v in base.items() if k != required}
    missing_problems = slotfit.validate(missing, family)
    check(f"{family}: dropping required {required!r} is a blocker",
          any(p.rule == "slot.required" and p.slot == required and p.severity == "blocker"
              for p in missing_problems), str(missing_problems))
    widest = max(spec["slots"], key=lambda s: s["max_chars"])
    over = dict(base, **{widest["id"]: "长" * (widest["max_chars"] + 40)})
    over_rules = {p.rule for p in slotfit.validate(over, family)}
    check(f"{family}: over-capacity {widest['id']!r} reports slot.max_chars",
          "slot.max_chars" in over_rules, str(sorted(over_rules)))
    filled = slotfit.fill(family, base)
    check(f"{family}: fill round-trips the shipped copy byte-for-byte",
          filled.html == slotfit.template_section(family) and not filled.degraded,
          str(filled.problems))
    first = spec["slots"][0]["id"]
    swapped = slotfit.fill(family, dict(base, **{first: "替换文案"}))
    check(f"{family}: fill substitutes {first!r} verbatim, geometry untouched",
          "替换文案" in swapped.html and not swapped.degraded
          and mask_slot_text(swapped.html) == mask_slot_text(slotfit.template_section(family)),
          str(swapped.problems))

# ── asym-2-1 geometry under a real re-fill ────────────────────────────────
asym = template_content("asym-2-1")
rewritten = dict(asym)
rewritten["heading"] = "为什么左边更重"
rewritten["point-1"] = "主张在左，证据在右。"
refill = slotfit.fill("asym-2-1", rewritten)
check("asym re-fill: geometry byte-identical outside slot text",
      mask_slot_text(refill.html) == mask_slot_text(slotfit.template_section("asym-2-1")))
check("asym re-fill: new copy present, untouched slots still placeholders",
      "为什么左边更重" in refill.html and "右卡用 card-soft 弱化" in refill.html)
check("asym re-fill: not degraded", not refill.degraded, str(refill.problems))

# ── fail-closed on an unknown family / section ────────────────────────────
try:
    slotfit.family_spec("cover-split")
    check("unknown family raises (cover-split has no contract yet)", False, "no error raised")
except ValueError as exc:
    check("unknown family raises", "no slot contract" in str(exc), str(exc))
try:
    slotfit.capacity_report('<div class="deck"><section class="slide">no slots</section></div>')
    check("slot-less section raises instead of guessing", False, "no error raised")
except ValueError as exc:
    check("slot-less section raises instead of guessing", "cannot infer" in str(exc), str(exc))

# ── R06 repair: contract/template drift is a finding, not a silent drop ──
# `tests/` fails fast on drift (the reverse-check above), but a template edited after
# the contract shipped would still drop a supplied value with no finding at runtime.
shipped_template_section = slotfit.template_section
drifted_section = shipped_template_section("hero-number").replace(' data-slot="metric"', "", 1)
check("the drift fixture really lost the metric slot", 'data-slot="metric"' not in drifted_section)
try:
    slotfit.template_section = lambda family, _d=drifted_section: _d
    drift = slotfit.fill("hero-number", {"metric": "999", "headline": "H"})
    drift_rules = [p.rule for p in drift.problems]
    drift_problems = slotfit.validate({"metric": "999", "headline": "H"}, "hero-number")
    section_rules = [p.rule for p in slotfit.section_problems(drift.html)]
finally:
    slotfit.template_section = shipped_template_section
check("template drift: the unfillable slot is reported as slot.template/major",
      any(p.rule == "slot.template" and p.slot == "metric" and p.severity == "major"
          and p.suggested_fix for p in drift_problems), str(drift_problems))
check("template drift: fill() degrades instead of dropping the value silently",
      drift.degraded and "999" not in drift.html and "slot.template" in drift_rules,
      f"degraded={drift.degraded} rules={drift_rules}")
check("template drift: the lint seam (section_problems) sees the page",
      "slot.template" in section_rules, str(section_rules))
check("template drift: the surviving slot still gets its copy", "H" in drift.html)
check("the drift guard is inert on the shipped templates",
      slotfit.fill("hero-number", {"metric": "999", "headline": "H"}).problems == ())

# ── §5 B: enumerable-array counts (min/max) are part of the contract ─────
# Every contract may declare `counts` (how many cards/stages/nodes a page carries)
# and `fixed` (slots that may not be dropped). The engine answers "does this length
# fit?" and an out-of-range length is a major finding, never a silent pass.
import contextlib as _contextlib  # noqa: E402
import io as _io  # noqa: E402
import os as _os  # noqa: E402
import assemble_deck as assemble  # noqa: E402

_counted = [f for f in FAMILIES if (slotfit.family_spec(f).get("counts") or {})]
check("every contract declares at least one enumerable count (spec B)",
      len(_counted) == len(FAMILIES), str(sorted(set(FAMILIES) - set(_counted))))
for family in FAMILIES:
    spec = slotfit.family_spec(family)
    fixed = spec.get("fixed")
    check(f"{family}: fixed names only declared slots",
          fixed is None or set(fixed) <= {s["id"] for s in spec["slots"]}, str(fixed))
    ranges = spec.get("counts") or {}
    for name, rng in ranges.items():
        check(f"{family}: count {name!r} is a sane range",
              0 <= rng["min"] <= rng["max"] and rng["min"] <= rng.get("default", rng["min"]) <= rng["max"],
              str(rng))
    if ranges:
        name, rng = next(iter(ranges.items()))
        # in-range -> clean; below min / above max -> major (the reverse proof: the two
        # length mutations must flip the verdict).
        mid = rng["default"] if "default" in rng else rng["min"]
        check(f"{family}: count {name!r} at {mid} is accepted",
              slotfit.count_problems({name: mid}, family) == [],
              str(slotfit.count_problems({name: mid}, family)))
        if rng["min"] > 0:
            low = slotfit.count_problems({name: rng["min"] - 1}, family)
            check(f"{family}: count {name!r} below min is major",
                  any(p.rule == "count.min" and p.severity == "major" for p in low), str(low))
        over = slotfit.count_problems({name: rng["max"] + 1}, family)
        check(f"{family}: count {name!r} above max is major",
              any(p.rule == "count.max" and p.severity == "major" for p in over), str(over))
    check(f"{family}: unknown count name is minor, not a crash",
          any(p.rule == "count.unknown" and p.severity == "minor"
              for p in slotfit.count_problems({"nope": 1}, family)),
          str(slotfit.count_problems({"nope": 1}, family)))

# ── §5 C: the role table is only meaningful with >= 2 families per role ──
check("every narrative role maps to >= 2 different families",
      all(len(assemble.ROLE_CANDIDATES.get(role, ())) >= 2 for role in assemble.ROLES),
      str({r: len(assemble.ROLE_CANDIDATES.get(r, ())) for r in assemble.ROLES}))

# ── §5 A.1/item 3: a chapter divider must never open or close a deck ──────
check("section-break is not a cover candidate",
      "section-break" not in assemble.ROLE_CANDIDATES["cover"])
check("section-break is not a closing candidate",
      "section-break" not in assemble.ROLE_CANDIDATES["closing"])
check("the cover/closing pools name the title/call-to-action templates",
      "cover" in assemble.ROLE_CANDIDATES["cover"] and "cta" in assemble.ROLE_CANDIDATES["closing"])

_plan_cwd = Path(tempfile.mkdtemp(prefix="fatiao-slotfit-plan-"))
_saved_cwd = _os.getcwd()
try:
    _os.chdir(_plan_cwd)
    for _seed in (3, 5, 7):
        with _contextlib.redirect_stderr(_io.StringIO()):
            _plan = assemble.make_plan(8, seed=_seed)
        _first = _plan["pages"][0]["family"]
        _last = _plan["pages"][-1]["family"]
        check(f"seed {_seed}: page 1 is never section-break", _first != "section-break", _first)
        check(f"seed {_seed}: last page is never section-break", _last != "section-break", _last)
        check(f"seed {_seed}: page 1 is a cover-role family",
              _first in assemble.ROLE_CANDIDATES["cover"], _first)
        check(f"seed {_seed}: last page is a closing-role family",
              _last in assemble.ROLE_CANDIDATES["closing"], _last)
finally:
    _os.chdir(_saved_cwd)

print("\ntest_slotfit: " + ("OK" if failures == 0 else f"{failures} FAILED"))
sys.exit(1 if failures else 0)
