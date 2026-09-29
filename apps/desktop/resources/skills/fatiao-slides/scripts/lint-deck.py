#!/usr/bin/env python3
"""Lint an html-deck HTML file against ONLY the four HARD rules (H1–H4).

Fails closed: exit 0 iff the file passes every check; non-zero otherwise.

What is checked (exactly; nothing else):
  H1  gradient-text / background-clip:text, in SLIDE MARKUP only
  H2  box-shadow | backdrop-filter | mix-blend-mode | <canvas> | http(s) img src, in SLIDE MARKUP only
  H3  export-safe type (a) font-size >=48px needs line-height >=1.15,
      (b) letter-spacing no tighter than -0.04em,
      (c) no min-width inside a slide,
      (d) no inline position on <section class="slide"> itself
  H4  raw hex #[0-9a-f]{3,8} literal inside any <section class="slide">…</section>

Rules are enforced on the slide markup only where noted; the deck shell
(<head>, fonts.css, assets/base.css) is not checked: those are the design system's
own rules, and flagging them made every template-generated deck fail.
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
STYLE_ATTR_RE = re.compile(r'style="([^"]*)"', re.I)
# For H3(a): extract font-size px + line-height number on same style=""
FONT_SIZE_RE = re.compile(r'font-size\s*:\s*([0-9.]+)px', re.I)
LINE_HEIGHT_RE = re.compile(r'line-height\s*:\s*([0-9.]+)', re.I)
LETTER_SPACING_RE = re.compile(r'letter-spacing\s*:\s*([^\s;"]+)', re.I)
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


# Severity + prescription tables (issue #7 R02). The ONLY place fix advice lives:
# an automated fixer must be able to act on fields, not on prose it re-interprets
# (LandPPT's lesson: scanning free text for "major" rewrote pages that were fine).
SEVERITY_OF = {
    "H1": "blocker", "H2": "blocker", "H3d": "blocker", "H5": "blocker",
    "H3a": "major", "H3b": "major", "H3c": "major", "H4": "major",
}
FIX_CLASS_OF = {
    "H1": "markup", "H2": "markup", "H3a": "type", "H3b": "type",
    "H3c": "layout", "H3d": "layout", "H4": "color", "H5": "layout",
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
        for m in re.finditer(r'class="([^"]*)"', authored):
            if cls in m.group(1).split():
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
                style_val = sm.group(1)
                if re.search(r'\bposition\s*:', style_val, re.I):
                    add("H3d",
                        f'slide at offset {slide_start}: <section> has inline position ({style_val[:80]})',
                        slide_no, slide_start + sm.start(), f'<section style="{style_val[:80]}">')
        for sm in STYLE_ATTR_RE.finditer(slide_html):
            style_val = sm.group(1)
            offset = slide_start + sm.start()
            fs_m = FONT_SIZE_RE.search(style_val)
            if fs_m:
                fs = float(fs_m.group(1))
                if fs >= 48:
                    lh_m = LINE_HEIGHT_RE.search(style_val)
                    if lh_m:
                        try:
                            lh = float(lh_m.group(1))
                            if lh < 1.15 - 1e-9:
                                add("H3a",
                                    f"slide at {slide_start}: font-size:{fs}px with line-height:{lh} < 1.15 (style=\"{style_val[:80]}\")",
                                    slide_no, offset, f"font-size:{fs}px line-height:{lh}")
                        except ValueError:
                            pass
                    ls_m = LETTER_SPACING_RE.search(style_val)
                    if ls_m:
                        ls_raw = ls_m.group(1).strip().rstrip(";")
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
                if not re.match(r'^\s*0(\s|px|em|rem|%|$)', raw):
                    add("H3c", f'slide at {slide_start}: min-width in style="{style_val[:80]}"',
                        slide_no, offset, f"min-width:{raw}")
        for hm in HEX_RE.finditer(slide_html):
            ctx = slide_html[max(0, hm.start() - 40): hm.end() + 40].replace("\n", " ")
            add("H4", f"raw hex {hm.group(0)} at slide offset {slide_start + hm.start()}: …{ctx}…",
                slide_no, slide_start + hm.start(), f"{hm.group(0)}: …{ctx}…")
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
    ap = argparse.ArgumentParser(description="Lint an html-deck file against H1-H5 (fail-closed)")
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
            for rule in ["H1", "H2", "H3a", "H3b", "H3c", "H3d", "H4", "H5"]:
                msgs = hits.get(rule)
                if not msgs:
                    continue
                limit = args.limit if args.limit else 10
                for msg in msgs[:limit]:
                    print(f"  [{rule}] {msg}")
                if len(msgs) > limit:
                    print(f"  [{rule}] … +{len(msgs)-limit} more")
        # Notes print for PASS files too: monotony and a portrait canvas are exactly the problems a
        # deck has when every H1-H4 rule passes, so gating them on failure hid them when they mattered.
        for _note in notes:
            print(f"  [note] {_note}")

    # Per-rule summary across all files
    # Re-compute summary counts
    summary: dict[str, int] = {r: 0 for r in ["H1", "H2", "H3a", "H3b", "H3c", "H3d", "H4", "H5"]}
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
    print(f"total files: {len(args.files)}  total hits: {total_hits}")
    print("(H1-H5 are the only failures; [note] lines are composition guidance)")

    sys.exit(1 if total_hits else 0)


if __name__ == "__main__":
    main()
