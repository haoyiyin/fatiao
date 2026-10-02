#!/usr/bin/env python3
"""Assemble a Fatiao-ready starter slides from html-ppt tokens.

Fatiao's editor now runs the native html-ppt runtime (1920×1080):
- single self-contained HTML (CSS inlined, runtime inlined as <script>)
- CDN webfonts allowed (fonts.css @import kept)

    python scripts/assemble_deck.py --audience tech-share [--out deck.html]
    python scripts/assemble_deck.py --theme aurora [--out deck.html]
"""

from __future__ import annotations

import argparse
import html as html_mod
import json
import os
import re
import sys
from pathlib import Path

try:  # same directory; direct invocation also puts it on sys.path[0]
    from runner import reconfigure_stdio

except ImportError:  # pragma: no cover - defensive only
    def reconfigure_stdio() -> None:  # type: ignore[misc]
        pass

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
ASSETS = ROOT / "assets"
THEMES = ASSETS / "themes"

def launcher() -> str:
    """The command a human can run on the target machine (no python on PATH)."""
    return "deck.ps1" if os.name == "nt" else "deck.sh"

W, H = 1920, 1080

# Fatiao: no layout override needed. base.css already sizes the 1920×1080
# canvas and runtime.js scales it + drives .slide.is-active (position:absolute;
# inset:0). The filmstrip reads data-page; overriding .slide breaks it.
FATIAO_OVERRIDE = ""


def escape_inline_js(js: str) -> str:
    """Make JS safe to embed inside a <script> element.

    Anything that inlines third-party JS has to survive a literal `</script>` inside a
    string or comment: the HTML parser ends the script element there and parses the rest
    of the file as MARKUP (the runtime then never boots - no slide ends up .is-active and
    the tail of the script shows up as visible text). runtime.js carries no such literal
    today; escaping keeps it that way.
    """
    return js.replace("</script", "<\\/script").replace("<!--", "<\\!--")


def escape_inline_css(css: str) -> str:
    """`</style>` inside a CSS comment would end the style element early."""
    return css.replace("</style", "<\\/style")


def load_text(p: Path) -> str:
    return p.read_text(encoding="utf-8")


def load_theme(name: str) -> str:
    p = THEMES / f"{name}.css"
    if not p.is_file():
        available = sorted(x.stem for x in THEMES.glob("*.css"))
        raise SystemExit(f"unknown theme {name!r}. available: {', '.join(available)}")
    return load_text(p)


# The starter is both the teaching example and the laziest path an agent can take (generate,
# swap the copy, ship) — so it must already be varied: one family per page, no repeats. The
# previous 2-page starter opened cover + a 3-equal-card grid, and agents cloned that grid onto
# every remaining page; the slides came out monotonous even though the family list was right there.
# Built from templates/single-page so it can never drift from the family catalog.
# The 27 composition families, in the order references/layouts.md documents them (16 original
# family pages + 4 chart/diagram families + the 7 narrative families added with the layout expansion). Each page picks
# one per page and never repeats one (see SKILL.md §Composition). templates/single-page/ also
# holds older one-off layouts; they are usable, but they are not the composition vocabulary.
FAMILIES = (
    "cover-split",
    "hero-number",
    "dual-compare",
    "asym-2-1",
    "bleed-image",
    "quote-large",
    "steps-vertical",
    "timeline-h",
    "compare-weighted",
    "terminal",
    "table-sparse",
    "mosaic",
    "roadmap",
    "cta-closing",
    "flow-pipeline",
    "section-break",
    "chart-bars",
    "chart-trend",
    "matrix-2x2",
    "stack-layers",
    "agenda",
    "kpi-row",
    "funnel",
    "pyramid",
    "quote-portrait",
    "timeline-vertical",
    "code-diff",
)

# Audience -> candidate themes, in rotation order. The first entry of each list is deliberately NOT
# tokyo-night: the old `--theme` default meant ~90% of slides came out tokyo-night, because the agent
# copies the documented command and never revisits the theme. Same mapping as SKILL.md's theme map.
AUDIENCES = {
    "tech-share": ("poster-acid", "noir-brass", "dracula", "gruvbox-dark", "tokyo-night"),
    "exec": ("grotesk-bone", "corporate-clean", "swiss-grid", "arctic-cool"),
    "pitch": ("pitch-deck-vc", "japanese-minimal", "aurora"),
    "editorial": ("editorial-serif", "magazine-bold", "japanese-minimal"),
    "social": ("xiaohongshu-white", "soft-pastel"),
    "academic": ("academic-paper",),
    "cyber": ("terminal-green", "poster-acid", "blueprint"),
}
# No audience given: rotate over a spread of looks, also not starting at tokyo-night.
DEFAULT_ROTATION = ("poster-acid", "grotesk-bone", "noir-brass", "editorial-serif", "bauhaus",
                    "memphis-pop", "terminal-green", "aurora", "corporate-clean", "swiss-grid",
                    "magazine-bold", "arctic-cool", "dracula", "tokyo-night")


# The style is decided by the tool, never by the user: there is no preview/pick step any more.
# What must survive is the old rotation intent - two decks made back to back in the same folder
# should not come out with the same theme. The memory lives in the session cwd (`.deck-style.json`,
# the model's only writable place), and every read/write failure is ignored: an unwritable folder
# must never block a build.

STYLE_STATE_FILE = ".deck-style.json"

def theme_candidates(audience: str | None) -> tuple[str, ...]:
    """The rotation line for an audience (the default spread when none is named)."""
    return AUDIENCES.get(audience or "", DEFAULT_ROTATION)

def next_theme(audience: str | None, recent: list[str] | None) -> str:
    """First theme of the audience line `recent` has not used; the row head once all are used.

    Pure - no I/O - so the rotation rule is testable on its own.
    """
    candidates = theme_candidates(audience)
    used = {t for t in (recent or []) if isinstance(t, str)}
    for theme in candidates:
        if theme not in used:
            return theme
    return candidates[0]

def read_recent_themes(audience: str | None) -> list[str]:
    """Themes already used for `audience` in this cwd, newest first. Never raises."""
    try:
        data = json.loads(Path(STYLE_STATE_FILE).read_text(encoding="utf-8"))
    except Exception:
        return []
    recent = data.get("recent") if isinstance(data, dict) else None
    if not isinstance(recent, list):
        return []
    candidates = theme_candidates(audience)
    return [t for t in recent if isinstance(t, str) and t in candidates]

def remember_theme(audience: str | None, theme: str, recent: list[str]) -> None:
    """Record `theme` as the newest used one for the next run. Never raises.

    Trimmed to `len(line) - 1` so the line keeps walking: once every theme has been used the
    oldest entry falls off and the next run restarts the line instead of repeating the head.
    """
    candidates = theme_candidates(audience)
    updated = [theme, *[t for t in recent if t != theme]][:max(len(candidates) - 1, 1)]
    try:
        Path(STYLE_STATE_FILE).write_text(json.dumps({"recent": updated}), encoding="utf-8")
    except Exception:
        pass  # a read-only cwd must never break a build

def resolve_theme(explicit, audience):
    """(theme, why). An explicit --theme always wins; otherwise rotate within the audience line."""
    if explicit:
        return explicit, "explicit --theme"
    recent = read_recent_themes(audience)
    pick = next_theme(audience, recent)
    remember_theme(audience, pick, recent)
    candidates = theme_candidates(audience)
    where = "audience=" + audience if audience in AUDIENCES else "default"
    return pick, ("auto-picked, rotation %d/%d, %s - pass --theme to choose"
                  % (candidates.index(pick) + 1, len(candidates), where))


STARTER_FAMILIES = ("cover-split", "hero-number", "asym-2-1", "steps-vertical", "cta-closing")

# ── catalog: themes that carry their own display face ──────────────────

def strong_display_themes() -> list[str]:
    """Themes that give the display face its own family.

    Derived from the CSS (a theme overriding --font-display) instead of a hardcoded list: base.css sets
    --font-display: var(--font-sans), so a theme that keeps that line can only vary colour, not the
    skeleton. `deck.py stats` reports the count as `display_face`.
    """
    out = []
    for css_path in sorted(THEMES.glob("*.css")):
        css = css_path.read_text(encoding="utf-8")
        for m in re.finditer(r"--font-display\s*:\s*([^;]+);", css):
            if "var(--font-sans)" not in m.group(1):
                out.append(css_path.stem)
                break
    return out

def _refuse_skill_dir(target: Path) -> None:
    """Fail closed when an output path lands inside the skill folder.

    The skill folder is OUTSIDE the session working directory, which is the only place artifact.import can
    read (and where the agent's write tool is allowed). Measured: an agent ran this script with a relative
    `--out work/...`, so the previews were written next to the script; all three imports were jail misses,
    they tripped the same-error circuit breaker, and the finished deck could not reach the chat at all.
    """
    resolved = target.resolve()
    try:
        resolved.relative_to(ROOT.resolve())
    except ValueError:
        return
    raise SystemExit(
        "refusing to write inside the skill folder: %s\n"
        "  The skill folder is outside the session working directory - artifact.import can only read files\n"
        "  under your cwd, and writes there are denied too. Write the deliverable into the session instead,\n"
        "  calling this script by absolute path so the cwd stays put:\n"
        "      python \"%s\" --audience <kind> --out slides.html          # -> <session cwd>/slides.html\n"
        % (resolved, Path(__file__).resolve())
    )

VIOLATION_MARKER = "[H1-VIOLATION]"

def _matching_close_start(html: str, tag: str, from_index: int) -> int:
    """Start index of the close tag matching an already-open `tag`, or -1."""
    depth = 1
    pat = re.compile(r"<(/?)%s\b[^>]*>" % re.escape(tag), re.I)
    for m in pat.finditer(html, from_index):
        if m.group(1):
            depth -= 1
            if depth == 0:
                return m.start()
        else:
            depth += 1
    return -1

# ── catalog stats + violation filter (issue #7 R03) ─────────────────────

def theme_names() -> list[str]:
    return sorted(p.stem for p in THEMES.glob("*.css"))

def stats() -> dict[str, int]:
    """Counts the docs quote. Measured, never hand-maintained (three different
    theme totals were in circulation: 36 / 39 / 24-of-39)."""
    single = list((ROOT / "templates" / "single-page").glob("*.html"))
    full_dirs = [p for p in (ROOT / "templates" / "full-decks").glob("*/index.html")]
    return {
        "themes": len(theme_names()),
        "display_face": len(strong_display_themes()),
        "families": len(FAMILIES),
        "single_page": len(single),
        "full_decks": len(full_dirs),
    }

def template_violation(path: Path) -> bool:
    """True when a template is explicitly marked as violating H1/H4.

    Two shipped full-deck templates paint gradient text / raw hex inside slides - they
    are catalog examples, not layouts to copy. Marking them lets `--list-layouts`
    filter them and `--layout <marked>` refuse with a pointer.
    """
    try:
        head = path.read_text(encoding="utf-8", errors="replace")[:4000]
    except OSError:
        return False
    return VIOLATION_MARKER in head

def listed_layouts() -> list[str]:
    single = ROOT / "templates" / "single-page"
    slugs = sorted(p.stem for p in single.glob("*.html") if not template_violation(p))
    known = set(slugs)
    fam = [s for s in FAMILIES if s in known]
    return fam + [s for s in slugs if s not in set(fam)]


def build_starter_body() -> str:
    sections = "\n".join(_load_layout_section(s, page=i) for i, s in enumerate(STARTER_FAMILIES, 1))
    return f'<div class="deck">\n{sections}\n</div>'


def _load_layout_section(slug: str, page: int = 1) -> str:
    """Extract the <section class="slide ...>...</section> block from a single-page layout."""
    safe = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
    if not safe.match(slug):
        raise SystemExit(f"invalid layout slug {slug!r}")
    tpl = ROOT / "templates" / "single-page" / f"{slug}.html"
    if not tpl.is_file():
        avail = sorted(p.stem for p in (ROOT / "templates" / "single-page").glob("*.html"))
        raise SystemExit(f"unknown layout {slug!r}. available: {', '.join(avail)}")
    text = tpl.read_text(encoding="utf-8")
    m = re.search(r'<section\b[^>]*\bclass="[^"]*\bslide\b[^"]*"[^>]*>.*?</section>', text, re.S | re.I)
    if not m:
        raise SystemExit(f"layout {slug!r} has no <section class=\"slide\">")
    sec = re.sub(r'\s*data-page="[^"]*"', "", m.group(0), count=1)
    # Only page 1 is active on load — the shipped full slide templates do the same — and runtime.js
    # re-toggles .is-active on every slide at init, so the extras only matter before the script runs.
    if page > 1:
        sec = sec.replace(" is-active", "", 1)
    return sec.replace("<section", f'<section data-page="{page}"', 1)


def _style_block(theme: str) -> str:
    parts: list[str] = []
    fonts_path = ASSETS / "fonts.css"
    if fonts_path.is_file():
        parts.append(load_text(fonts_path).strip())
    parts.append(load_text(ASSETS / "base.css"))
    parts.append(load_theme(theme))  # themes only override :root
    parts.append(FATIAO_OVERRIDE)
    return escape_inline_css("\n".join(parts))


def _script_block() -> str:
    """Inlined runtime.js as the slides's script tail.

    Motion is deliberately absent: animations cannot be exported (the PDF is one screenshot per page
    and the PPTX is a static picture per figure), so the skill does not ship animation CSS or the
    canvas FX runtime at all. runtime.js stays - it drives which slide is visible, which is state,
    not motion.
    """
    out = ""
    for p in (ASSETS / "runtime.js",):
        if not p.is_file():
            continue
        js = escape_inline_js(load_text(p))
        if js.strip():
            out += f"<script>\n{js}\n</script>\n"
    return out


def _page(theme: str, title: str, body: str) -> str:
    return (
        "<!doctype html>\n"
        '<html lang="zh-CN">\n'
        "<head>\n"
        '<meta charset="utf-8">\n'
        f"<title>{title}</title>\n"
        "<style>\n"
        f"{_style_block(theme)}\n"
        "</style>\n"
        "</head>\n"
        "<body>\n"
        f"{body}\n"
        f"{_script_block()}"
        "</body>\n"
        "</html>\n"
    )


def assemble(theme: str) -> str:
    return _page(theme, f"Slides · {theme}", build_starter_body())


def main() -> None:
    reconfigure_stdio()
    ap = argparse.ArgumentParser()
    ap.add_argument("--theme", default=None, help="explicit theme name (wins over --audience)")
    ap.add_argument("--audience", default=None, help="audience kind (tech-share / exec / pitch / editorial / social / academic / cyber); the theme rotates within its list")
    ap.add_argument("--out", type=Path, default=None)
    ap.add_argument("--list-themes", action="store_true")
    ap.add_argument("--layout", type=str, default=None, help="single-page family slug (e.g. hero-number)")
    ap.add_argument("--list-layouts", action="store_true", help="list available layout slugs")
    ap.add_argument("--stats", action="store_true", help="print the catalog counts the docs quote")
    args = ap.parse_args()
    if args.stats:
        for key, value in stats().items():
            print(f"{key}={value}")
        return
    if args.audience is not None and args.audience not in AUDIENCES:
        raise SystemExit("unknown audience %r. choose one of: %s" % (args.audience, ", ".join(AUDIENCES)))
    if args.list_themes:
        print("\n".join(theme_names()))
        return
    if args.list_layouts:
        print("\n".join(listed_layouts()))
        return
    theme, why = resolve_theme(args.theme, args.audience)
    if args.out is not None:
        _refuse_skill_dir(args.out)
    # Log lines go to stderr: with no --out, stdout IS the document (a trailing note
    # would end up in the .html a caller redirected to a file).
    print(f"theme={theme} ({why})", file=sys.stderr)
    if args.layout is not None:
        marked = ROOT / "templates" / "single-page" / f"{args.layout}.html"
        if template_violation(marked):
            raise SystemExit(
                f"layout {args.layout!r} is marked {VIOLATION_MARKER} (it violates H1/H4 and cannot pass lint).\n"
                f"  Pick a different family - run: {launcher()} layouts"
            )
        section = _load_layout_section(args.layout)
        html = _page(
            theme,
            f"Slides · {theme} · {args.layout}",
            f'<div class="deck">\n{section}\n</div>',
        )
        if args.out:
            args.out.write_text(html, encoding="utf-8")
            print(f"wrote {args.out} ({args.out.stat().st_size} bytes) theme={theme} layout={args.layout}", file=sys.stderr)
        else:
            sys.stdout.buffer.write(html.encode("utf-8"))
        return
    html = assemble(theme)
    if args.out:
        args.out.write_text(html, encoding="utf-8")
        print(f"wrote {args.out} ({args.out.stat().st_size} bytes) theme={theme}", file=sys.stderr)
    else:
        sys.stdout.buffer.write(html.encode("utf-8"))


if __name__ == "__main__":
    main()
