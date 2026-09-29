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
import hashlib
import html as html_mod
import json
import os
import re
import sys
import tempfile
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
# The 16 composition families, in the order references/layouts.md documents them. Each page picks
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


def _rotation_state_path(audience: str | None = None) -> Path:
    """Where the last auto-picked theme is remembered.

    Keyed by the working directory and kept in the OS temp dir: several slides built in one session
    rotate instead of repeating, and nothing lands next to the user's deliverables.
    """
    key = hashlib.sha1((str(Path.cwd()) + "|" + (audience or "")).encode("utf-8")).hexdigest()[:8]
    return Path(tempfile.gettempdir()) / f"fatiao-deck-theme-{key}.json"


def resolve_theme(explicit, audience, out):
    """(theme, why). An explicit --theme always wins; otherwise rotate within the audience list."""
    if explicit:
        return explicit, "explicit --theme"
    candidates = AUDIENCES.get(audience or "", DEFAULT_ROTATION)
    state = _rotation_state_path(audience)
    # Advance an INDEX, do not just avoid the previous name: skipping only the last pick oscillates
    # between the first two themes instead of walking the list (measured: run3 == run1).
    prev = -1
    try:
        prev = int(json.loads(state.read_text(encoding="utf-8")).get("i", -1))
    except Exception:
        prev = -1
    idx = (prev + 1) % len(candidates)
    pick = candidates[idx]
    try:
        state.write_text(json.dumps({"i": idx, "last": pick}), encoding="utf-8")
    except Exception:
        # A read-only temp dir must never break a build; derive the choice from the output path so
        # two slides still differ.
        digest = hashlib.sha1(str(out or pick).encode("utf-8")).hexdigest()
        idx = int(digest[:8], 16) % len(candidates)
        pick = candidates[idx]
    where = "audience=" + audience if audience in AUDIENCES else "default"
    return pick, ("auto-picked, rotation %d/%d, %s - pass --theme to choose"
                  % (idx + 1, len(candidates), where))


STARTER_FAMILIES = ("cover-split", "hero-number", "asym-2-1", "steps-vertical", "cta-closing")

# ── style-slot previews ────────────────────────────────────────────────
# The style-discovery step shows three real covers and lets the user pick. The three THEMES must not be
# copyable constants: a documented example ("--theme poster-acid --theme grotesk-bone --theme noir-brass")
# was copied verbatim every session, so every user saw the same trio. The slots are therefore picked by
# this tool, rotating per (cwd, audience); the docs show the command, not theme names.

def strong_display_themes() -> list[str]:
    """Themes that give the display face its own family.

    Derived from the CSS (a theme overriding --font-display) instead of a hardcoded list: base.css sets
    --font-display: var(--font-sans), so a theme that keeps that line can only vary colour, not the
    skeleton - those are the quiet ones and they make poor "bold" slots.
    """
    out = []
    for css_path in sorted(THEMES.glob("*.css")):
        css = css_path.read_text(encoding="utf-8")
        for m in re.finditer(r"--font-display\s*:\s*([^;]+);", css):
            if "var(--font-sans)" not in m.group(1):
                out.append(css_path.stem)
                break
    return out

def _style_state_path(audience: str | None) -> Path:
    """Separate from the theme-rotation state: resolve_theme rewrites its file wholesale."""
    key = hashlib.sha1((str(Path.cwd()) + "|" + (audience or "")).encode("utf-8")).hexdigest()[:8]
    return Path(tempfile.gettempdir()) / f"fatiao-deck-styles-{key}.json"

def pick_style_slots(audience: str | None) -> tuple[list[str], str]:
    """(themes, why) for safe / bold / wildcard - three distinct themes, advancing each run.

    All three advance: a fixed "safe" pick meant the same theme came back every session for the same
    audience, which is half of what made the trio look like a fixed menu.
    """
    audience_line = AUDIENCES.get(audience or "", DEFAULT_ROTATION)
    state = _style_state_path(audience)
    n = 0
    try:
        n = int(json.loads(state.read_text(encoding="utf-8")).get("n", 0))
    except Exception:
        n = 0
    safe = audience_line[n % len(audience_line)]
    strong = [t for t in strong_display_themes() if t != safe] or [t for t in DEFAULT_ROTATION if t != safe]
    bold = strong[n % len(strong)]
    wildcard = strong[(n + max(1, len(strong) // 2)) % len(strong)]
    if wildcard == bold:
        wildcard = strong[(n + 1) % len(strong)]
    try:
        state.write_text(json.dumps({"n": n + 1, "last": [safe, bold, wildcard]}), encoding="utf-8")
    except Exception:
        pass  # a read-only temp dir must never break a build
    where = "audience=" + audience if audience in AUDIENCES else "default"
    why = ("%s: safe rotates in its line (%d), bold/wildcard over %d display-face themes"
           % (where, len(audience_line), len(strong)))
    return [safe, bold, wildcard], why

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
        "      python \"%s\" --audience <kind> --style-slots preview/     # -> <session cwd>/preview/cover-N.html\n"
        % (resolved, Path(__file__).resolve(), Path(__file__).resolve())
    )

def write_style_slots(audience: str | None, outdir: Path, values: dict[str, str] | None = None) -> list[tuple[Path, str]]:
    """Three cover-split starters, one per slot, filled with the deck's real copy.

    Filenames stay neutral (cover-1/2/3 = the order the options are offered in); the theme mapping goes to
    stderr for the agent and into `slots.json` for tools - never onto the slide. `values` are the slot
    values (`title`/`subtitle`/`meta`); when given, the covers are deliverable as-is (issue #7 R05: the
    old flow needed one read + one edit per cover, and an un-edited one shipped `<title>Slides · theme`).
    """
    slots, why = pick_style_slots(audience)
    outdir.mkdir(parents=True, exist_ok=True)
    written: list[tuple[Path, str]] = []
    section = _load_layout_section("cover-split")
    for i, theme in enumerate(slots, 1):
        path = outdir / f"cover-{i}.html"
        body = section if not values else fill_slots(section, values)
        title = (values or {}).get("title") or f"Slides · {theme}"
        path.write_text(
            _page(theme, title, f'<div class="deck">\n{body}\n</div>'),
            encoding="utf-8",
        )
        written.append((path, theme))
    if values:
        print("wrote 3 covers (already filled with the real copy - no edit pass needed):")
    else:
        print("style slots (replace each cover's copy with the real title/subtitle/date):")
    for (path, theme), slot in zip(written, ("safe", "bold", "wildcard")):
        print(f"  wrote {path} ({path.stat().st_size} bytes) [{slot}] theme={theme}")
    print(f"  chosen: {why}", file=sys.stderr)
    meta = {
        "slots": {written[i][0].name: name for i, name in enumerate(("safe", "bold", "wildcard"))},
        "themes": {p.name: t for p, t in written},
        "why": why,
    }
    (outdir / "slots.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"  wrote {outdir / 'slots.json'} ({(outdir / 'slots.json').stat().st_size} bytes)")
    return written

# ── slot filling (issue #7 R05) ────────────────────────────────────────
# The style-discovery step used to end with "now edit each cover's copy": three reads +
# three edits per generation, and a cover that was not edited shipped `<title>Slides ·
# grotesk-bone</title>` - process text on a user-facing preview. Values are the engine's
# job; the model only supplies them.

PLACEHOLDER_RE = re.compile(r"\{\{\s*([a-z0-9_-]+)\s*\}\}", re.I)

# What may never appear on a preview (SKILL.md §Style discovery): internals and the
# theme slug the picker is supposed to be blind to. Checked by `--check-copy`.
COPY_TOKEN_RE = re.compile(r"\b(?:preview|template|option)\b", re.I)
COPY_STYLE_RE = re.compile(r"\bStyle\s*[ABC]\b")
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

def fill_slots(html: str, values: dict[str, str]) -> str:
    """Replace `data-slot="x"` element text and `{{x}}` placeholders with `values[x]`.

    Only text nodes change: sizes, colours and every attribute of the template stay
    byte-identical (issue #7 R06's `validate()` relies on that property). Values may
    contain `\n`, rendered as `<br>` so a two-line title keeps its break.

    The slot scanner is `slotfit.scan_slots` (imported lazily: slotfit imports this
    module at load time). It knows **every HTML spelling** of the attribute
    (`data-slot="x"` / `'x'` / `x`, whitespace around `=`) - this helper's own regex used
    to require the double-quoted form, so a requoted section was returned unfilled
    (review NEW-1).
    """
    from slotfit import scan_slots  # noqa: PLC0415 - single matcher, lazily to avoid the import cycle

    out = html
    for found in reversed(scan_slots(html)):
        if found["id"] not in values:
            continue
        text = html_mod.escape(values[found["id"]], quote=False).replace("\n", "<br>")
        out = out[: found["start"]] + text + out[found["end"]:]
    for key, value in values.items():
        if value is None:
            continue
        out = out.replace("{{" + key + "}}", html_mod.escape(str(value), quote=False))
    out = PLACEHOLDER_RE.sub("", out)  # unfilled placeholders must not ship either
    return out

def visible_text(html: str) -> str:
    """Text a user would read: comments/scripts/styles/tags stripped, title included."""
    t = re.sub(r"<!--[\s\S]*?-->", " ", html)
    t = re.sub(r"<script[\s\S]*?</script>", " ", t, flags=re.I)
    t = re.sub(r"<style[\s\S]*?</style>", " ", t, flags=re.I)
    title = re.search(r"<title[^>]*>([\s\S]*?)</title>", t, re.I)
    body = re.sub(r"<[^>]+>", " ", t)
    joined = (title.group(1) if title else "") + " " + body
    return re.sub(r"\s+", " ", joined).strip()

def check_copy(paths: list[Path]) -> list[str]:
    """Forbidden strings on a user-facing preview. Empty list = clean."""
    problems: list[str] = []
    themes = sorted(p.stem for p in THEMES.glob("*.css"))
    for path in paths:
        if not path.is_file():
            problems.append(f"{path}: not a file")
            continue
        text = visible_text(path.read_text(encoding="utf-8"))
        for m in COPY_TOKEN_RE.finditer(text):
            ctx = text[max(0, m.start() - 40): m.end() + 40]
            problems.append(f'{path}: internal word {m.group(0)!r} - ...{ctx}...')
        for m in COPY_STYLE_RE.finditer(text):
            ctx = text[max(0, m.start() - 40): m.end() + 40]
            problems.append(f'{path}: option label {m.group(0)!r} - ...{ctx}...')
        for slug in themes:
            for m in re.finditer(r"\b%s\b" % re.escape(slug), text, re.I):
                ctx = text[max(0, m.start() - 40): m.end() + 40]
                problems.append(f'{path}: theme slug {slug!r} - ...{ctx}...')
    return problems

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
    ap.add_argument("--style-slots", type=Path, default=None, metavar="DIR",
                    help="write three cover-split previews (safe/bold/wildcard themes, rotated) into DIR")
    ap.add_argument("--title", default=None, help="cover copy (style-slots): slide title")
    ap.add_argument("--subtitle", default=None, help="cover copy (style-slots): subtitle")
    ap.add_argument("--author", default=None, help="cover copy (style-slots): author line")
    ap.add_argument("--date", default=None, help="cover copy (style-slots): date line")
    ap.add_argument("--kicker", default=None, help="cover copy (style-slots): kicker/eyebrow, when the cover has one")
    ap.add_argument("--check-copy", nargs="+", type=Path, metavar="FILE",
                    help="fail (exit 1) when a preview carries internal copy or a theme slug")
    ap.add_argument("--stats", action="store_true", help="print the catalog counts the docs quote")
    args = ap.parse_args()
    if args.check_copy:
        problems = check_copy(args.check_copy)
        for p in problems:
            print(f"FAIL {p}", file=sys.stderr)
        print("copy check: " + ("PASS" if not problems else f"{len(problems)} problem(s)"), file=sys.stderr)
        raise SystemExit(1 if problems else 0)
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
    if args.style_slots is not None:
        _refuse_skill_dir(args.style_slots)
        values: dict[str, str] = {}
        if args.title:
            values["title"] = args.title
        if args.subtitle:
            values["subtitle"] = args.subtitle
        if args.kicker:
            values["kicker"] = args.kicker
        meta = " · ".join(x for x in (args.author, args.date) if x)
        if meta:
            values["meta"] = meta
        if values and "title" not in values:
            raise SystemExit("--style-slots: --title is required when filling copy")
        write_style_slots(args.audience, args.style_slots, values or None)
        return
    theme, why = resolve_theme(args.theme, args.audience, args.out)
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
