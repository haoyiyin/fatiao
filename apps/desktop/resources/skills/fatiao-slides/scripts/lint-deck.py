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
import re
import sys
from pathlib import Path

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


def lint_file(html: str, filename: str) -> dict[str, list[str]]:
    """Return map rule_id -> list of messages. Empty map = pass."""
    slides = extract_slides(html)
    # If file has no <section class="slide">, lint whole file for H1/H2 global checks
    # but skip H3/H4 slide-scoped checks (nothing to check).
    hits: dict[str, list[str]] = {
        "H1": [],
        "H2": [],
        "H3a": [],
        "H3b": [],
        "H3c": [],
        "H3d": [],
        "H4": [],
        "H5": [],
    }

    # H1 / H2 are AUTHORED-markup checks: they apply to what the author writes inside a slide.
    # Scanning the whole file also flagged the design system's own baked-in rules
    # (assets/base.css ships .card{box-shadow}, .gradient-text, .pill{backdrop-filter}) which made EVERY
    # template-generated deck fail, including the starter itself. Only the slide markup is judged.
    authored = "\n".join(s for s, _ in slides) if slides else html
    # H5: the pages must live in a .deck canvas. Without it the engine's coordinate basis falls back
    # to document.body - for a scroll-flow deck (min-height:100vh pages) that is N pages tall, so a
    # 7-page deck emitted its blocks at 1/7 height: an 81pt headline arrived in a 10pt box and the
    # PPTX printed the text on top of itself (127 overlapping pairs, 5 spans off-page). Such a deck
    # also loses the pixel-exact raster PDF path.
    if slides and not re.search(r'class="[^"]*\bdeck\b', html):
        hits["H5"].append(
            "no .deck canvas: <section class=slide> pages sit directly in <body>; wrap them in "
            '<div class="deck"> (fixed 1920x1080) or the measured geometry is relative to the whole document'
        )
    # A comment renders nothing, so it cannot violate an export rule: a template that explains
    # "a canvas element cannot travel into the PPTX" must not fail on its own note.
    authored = re.sub(r"<!--[\s\S]*?-->", "", authored)
    # H1: gradient-text / background-clip:text
    for pat, label in [(GRADIENT_TEXT_RE, "gradient-text"), (BG_CLIP_TEXT_RE, "background-clip:text")]:
        for m in pat.finditer(authored):
            ctx = authored[max(0, m.start() - 60): m.end() + 60].replace("\n", " ")
            hits["H1"].append(f"{label} at offset {m.start()}: …{ctx}…")

    # H1 also has to catch the class-based route: a slide element wearing a class whose rule sets
    # background-clip:text is the same failure with a different spelling.
    for cls in sorted(clip_text_classes(html)):
        for m in re.finditer(r'class="([^"]*)"', authored):
            if cls in m.group(1).split():
                ctx = authored[max(0, m.start() - 60): m.end() + 60].replace("\n", " ")
                hits["H1"].append(
                    f'class "{cls}" sets background-clip:text (Chromium print paints a stray strip) at offset {m.start()}: …{ctx}…'
                )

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
            ctx = authored[max(0, m.start() - 60): m.end() + 60].replace("\n", " ")
            hits["H2"].append(f"{label} at offset {m.start()}: …{ctx}…")

    # H3/H4 are slide-scoped
    for slide_html, slide_start in slides:
        # H3a/b/c/d and H4 per slide
        # Extract style attributes inside this slide
        # H3d: inline position on the <section> opening tag itself
        open_tag_m = re.match(r'<section\b[^>]*>', slide_html, re.I)
        if open_tag_m:
            open_tag = open_tag_m.group(0)
            # Look for style="...position..."
            for sm in STYLE_ATTR_RE.finditer(open_tag):
                style_val = sm.group(1)
                if re.search(r'\bposition\s*:', style_val, re.I):
                    hits["H3d"].append(
                        f'slide at offset {slide_start}: <section> has inline position ({style_val[:80]})'
                    )
            # Also reject classless position via style that contains position on section
            # Already covered.

        # Collect all style="..." inside slide for H3a/b/c
        # For H3c: any min-width in any style inside slide
        for sm in STYLE_ATTR_RE.finditer(slide_html):
            style_val = sm.group(1)
            # H3a / H3b operate on same style attribute
            fs_m = FONT_SIZE_RE.search(style_val)
            if fs_m:
                fs = float(fs_m.group(1))
                if fs >= 48:
                    lh_m = LINE_HEIGHT_RE.search(style_val)
                    if lh_m:
                        try:
                            lh = float(lh_m.group(1))
                            if lh < 1.15 - 1e-9:
                                hits["H3a"].append(
                                    f"slide at {slide_start}: font-size:{fs}px with line-height:{lh} < 1.15 (style=\"{style_val[:80]}\")"
                                )
                        except ValueError:
                            # Non-numeric line-height like 'normal' — treat as <1.15 violation if fs>=48
                            # Only flag if explicitly non-numeric? For lint simplicity, skip 'normal'?
                            # We flag numeric only; 'normal' passes? Keep spec: needs line-height >=1.15, so 'normal' would fail
                            # But original prototypes never use 'normal' on large type — skip.
                            pass
                    else:
                        # No line-height at all but fs>=48 → must have one; but base.css may provide it.
                        # Only flag if inline style has no line-height and fs>=48 but checking inline only would be noisy.
                        # Spec says if font-size >=48px needs line-height >=1.15 — applies to inline style's own line-height.
                        # If inline omits line-height, it's not a H3a violation (inherits from CSS).
                        pass
                    # H3b: letter-spacing tightness
                    ls_m = LETTER_SPACING_RE.search(style_val)
                    if ls_m:
                        ls_raw = ls_m.group(1).strip().rstrip(";")
                        # Parse em or px
                        em_m = EM_RE.match(ls_raw)
                        px_m = PX_RE.match(ls_raw)
                        if em_m:
                            em_val = float(em_m.group(1))
                            if em_val < -0.04 - 1e-9:
                                hits["H3b"].append(
                                    f"slide at {slide_start}: font-size:{fs}px letter-spacing:{ls_raw} tighter than -0.04em (style=\"{style_val[:80]}\")"
                                )
                        elif px_m:
                            # For px, convert to em-relative threshold: spec says -0.04em is limit; px at 200px would be -8px ≈ -0.04em.
                            # Simplest: flag any px <= -8px as tighter than limit, or compute em = px / fs
                            px_val = float(px_m.group(1))
                            em_equiv = px_val / fs if fs else 0
                            if em_equiv < -0.04 - 1e-9:
                                hits["H3b"].append(
                                    f"slide at {slide_start}: font-size:{fs}px letter-spacing:{ls_raw} (~{em_equiv:.3f}em) tighter than -0.04em"
                                )
                            elif px_val < -7.9:  # fallback absolute for large type
                                hits["H3b"].append(
                                    f"slide at {slide_start}: font-size:{fs}px letter-spacing:{ls_raw} tighter than -0.04em (px heuristic)"
                                )
                        # else: other units (e.g. .12em positive) — ignore
            # H3c: any min-width with a positive value inside a slide.
            # Ignore min-width:0 (flexbox fix for overflow, not a layout push).
            mw = re.search(r'\bmin-width\s*:\s*([^;"]+)', style_val, re.I)
            if mw:
                raw = mw.group(1).strip()
                if not re.match(r'^\s*0(\s|px|em|rem|%|$)', raw):
                    hits["H3c"].append(
                        f"slide at {slide_start}: min-width in style=\"{style_val[:80]}\""
                    )

        # H4: raw hex inside slide outer html
        for hm in HEX_RE.finditer(slide_html):
            # Allow hex that appears inside a comment? Still flag — keep fail-closed.
            # Except we must not flag hex inside a url() that is var-based? Still raw hex is raw hex.
            ctx = slide_html[max(0, hm.start() - 40): hm.end() + 40].replace("\n", " ")
            hits["H4"].append(f"raw hex {hm.group(0)} at slide offset {slide_start + hm.start()}: …{ctx}…")

    # Prune empty entries
    return {k: v for k, v in hits.items() if v}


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


def main() -> None:
    ap = argparse.ArgumentParser(description="Lint an html-deck file against H1-H5 (fail-closed)")
    ap.add_argument("files", nargs="+", type=Path, help="HTML file(s) to lint")
    ap.add_argument("--limit", type=int, default=0, help="max files to report per rule (0=10)")
    args = ap.parse_args()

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
