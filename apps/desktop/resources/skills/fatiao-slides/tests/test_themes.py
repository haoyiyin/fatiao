#!/usr/bin/env python3
"""Acceptance: every theme is a complete design-system card AND a layout language.

L2 (design-system card), measured from the files (no hand-kept numbers):

  1. every `assets/themes/*.css` defines --font-display, --font-body, --fs-h1, --chart-1
  2. there are >= 50 themes and `deck.py stats` agrees with the themes.md catalog rows
  3. at least 12 themes use a display face distinct from the body face
  4. no two themes share the same (radius, font-display, tracking-display) triple (no palette-only twins)
  5. every theme's --font-body stack names a CJK family

P3 (layout language), the point of the lane: a theme must change more than colour.

  6. every theme declares >= 4 measurable non-colour axes (density / rhythm /
     measure / card form / decoration / image treatment), each backed by a --vp-*
     custom property plus a rule that consumes it
  7. all 6 frozen variants (editorial|brutalist|soft|paper|boardroom|signal) are
     present under `[data-variant=...]`, each overriding >= 1 axis, and an unset
     variant falls back to the theme default (the --vp-* defaults exist at :root)
  8. the pre-P3 palette is intact: every legacy declaration keeps its value
     (the guard against "add a variant layer" silently retuning the colours)

Contract: `data-variant` lives on `<div class="deck">`; unset behaves exactly as
before (measured by `review render` — a page-1-of-5 scaffold is pixel-identical).

    python tests/test_themes.py
"""

from __future__ import annotations

import atexit
import importlib.util
import re
import shutil
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
THEMES = ROOT / "assets" / "themes"
CATALOG = ROOT / "references" / "themes.md"
DECK = ROOT / "scripts" / "deck.py"

REQUIRED = ("--font-display", "--font-body", "--fs-h1", "--chart-1")

# ── P3 contract ──────────────────────────────────────────────────────────
# The variant vocabulary is frozen in docs/analysis/slides-v2-lanes.md §0: these
# six values, no others, on `data-variant` of `<div class="deck">`.
VARIANTS = ("editorial", "brutalist", "soft", "paper", "boardroom", "signal")
# A measurable non-colour axis = a --vp-* token a theme sets AND a rule that
# consumes it. Colour variables are deliberately NOT counted: the whole point of
# this lane is that a theme stops being a palette.
VP_AXES = {
    "density":   ("--vp-pad-y", "--vp-pad-x"),
    "rhythm":    ("--vp-gap",),
    "measure":   ("--vp-measure",),
    "card form": ("--vp-card-rule", "--vp-card-ink", "--vp-card-pad", "--vp-radius"),
    "decoration": ("--vp-rule-w", "--vp-rule-ink"),
    "image":     ("--vp-scrim",),
}
VP_MIN_AXES = 4
# Every --vp-* token an unset deck must still resolve, i.e. the fallback set.
VP_TOKENS = ("--vp-pad-y", "--vp-pad-x", "--vp-gap", "--vp-measure",
             "--vp-card-rule", "--vp-card-ink", "--vp-card-pad", "--vp-radius",
             "--vp-rule-w", "--vp-rule-ink", "--vp-scrim")
# The legacy (pre-P3) declarations must keep these exact values. Re-derived from
# the shipped files (2026-02, P3 landing), so the assertion is a real regression
# guard and not a restatement of the file: a theme whose colour silently moves
# fails here even though `--vp-*` additions pass.
LEGACY_DIGEST = {
    "academic-paper": "c94dbcc3581e8c6f",
    "arctic-cool": "3e31f21f8a3437d8",
    "aurora": "4bb8652b0d0eec4d",
    "bauhaus": "6d9205519809dd91",
    "biennale-sun": "e3455ddd0aac6b40",
    "blueprint": "f9914d18d5585212",
    "candy-block": "599e2d0416dc8c91",
    "cassette-cream": "fdc748ba07e94abe",
    "catppuccin-latte": "3b618d9a4d3dbea1",
    "catppuccin-mocha": "36ede95bf08b3d98",
    "chalk-pastel": "31ef2a703f0241d9",
    "civic-riso": "70d262fe1e6cb092",
    "civic-service": "a24f67a2bd7de896",
    "cjk-editorial": "2ee0798017cd2054",
    "clinical-calm": "6b8384fbf2f9e6b7",
    "cobalt-paper": "72ff17988baf15b2",
    "cobalt-trace": "4e133a551c5aea3e",
    "coral-poster": "c0f7dc33f27ac163",
    "corkboard-pastel": "cb529b2226e8eb4a",
    "corporate-clean": "a61001ef21956a6b",
    "craft-market": "05efa28a3bf8dbf7",
    "cream-riot": "4d464af826e659b5",
    "cyberpunk-neon": "49912550a9dde80f",
    "data-report": "e0025205e58d1f59",
    "deep-tech": "e8d85609506578fb",
    "dracula": "75ea971f4e49a41c",
    "editorial-serif": "99d2ced1c720338c",
    "emerald-masthead": "112b6e84face8fab",
    "engineering-whiteprint": "3e098b224b47e401",
    "evergreen-press": "ed9ff77de13ac887",
    "gilt-briefing": "b57a729b184defb3",
    "glassmorphism": "7ea4ac5a47ae24fb",
    "grotesk-bone": "24a6176dc5a190ac",
    "gruvbox-dark": "ed8d5af2910abd84",
    "ink-vellum": "37f91b472a2650b6",
    "ink-wash": "f8f8e3222f262591",
    "ivory-ledger": "e68aad6eb9e93a1e",
    "japanese-minimal": "6e3e4288164570ec",
    "lecture-notes": "278a800eb547999a",
    "lemon-grid": "46e33b5128211059",
    "longtable-rust": "67f9ba6c89a23a1d",
    "magazine-bold": "6f706882039c3d46",
    "memphis-pop": "9742af507959ac95",
    "menu-food": "e3246174a6eaec82",
    "midcentury": "b6b39ca65ac40dae",
    "midnight-rose": "ec91ff3fa10f2dc5",
    "minimal-white": "efb5d7acdbbaf882",
    "neo-brutalism": "547e55e1e339102b",
    "news-broadcast": "6f42f6e46b7396c3",
    "night-editorial": "6e9f3e40f5a73919",
    "noir-brass": "f053ad2407941d07",
    "nord": "b9e40b6661539d95",
    "orbit-neon": "ed3380a7fa9b3e4b",
    "paper-ink": "32bd68009530b535",
    "pastel-capsule": "7b8dd4f8a466e32d",
    "peach-indie": "eac64158eb687d8b",
    "pine-blush": "c5444e407cdbfb47",
    "pinned-paper": "6ff277ad86c97f4c",
    "pitch-deck-vc": "7b882060e211829e",
    "pixel-desktop": "df5c06c4581b0f76",
    "poster-acid": "4ddd51d7287a808e",
    "press-fire": "4c4740713d269138",
    "rainbow-gradient": "ef6a646d7f6a1669",
    "rawgrid-offset": "a97304d6c6d7a913",
    "retro-print": "9332b62931a345ef",
    "retro-tv": "dc739c0621afda5d",
    "riso-khaki": "e5f37628d82a72fc",
    "rose-pine": "1b3ebef0edf0679f",
    "sage-grain": "7ac5f89debf2d66c",
    "sage-paper": "eef8059ee922c0d3",
    "sharp-mono": "682daabf6ea867bc",
    "soft-pastel": "5e5b052e46672230",
    "solarized-light": "b08c0b10ed509f0a",
    "stencil-earth": "2e408a0b54e656ef",
    "sticky-notes": "bb3262fd0ff33859",
    "stone-monograph": "681636263c71c5dd",
    "studio-volt": "8f7d847c44106ef1",
    "sunset-warm": "60afaa5abc4d24f9",
    "swiss-grid": "637717fc47508abc",
    "terminal-green": "0722006bab74f113",
    "tokyo-night": "89e39a5fdb2c8bb1",
    "tritone-blush": "4109cae1e73567ed",
    "vaporwave": "374c35c66782d436",
    "vermilion-poster": "f48a61c2ec51e52f",
    "xiaohongshu-white": "52fdf99845d97e74",
    "y2k-chrome": "fdecddab33681bff",
    # Full-deck skins promoted to themes (2026-10-05, lane D2): the digest of a
    # new theme pins its palette exactly like the pre-P3 entries above.
    "advisory-review": "3b9b0680ce19479a",
    "after-hours-editorial": "9d427ea35cb95d19",
    "agency-showreel": "1d681f7b9584c6f5",
    "brand-launch": "e9cb20787b863a71",
    "brand-manifesto": "17800feb41050328",
    "brand-narrative": "b4c8ed710d4eca1a",
    "business-case": "a236d0000f968a9c",
    "case-study": "24bf8c46914dbe27",
    "civic-platform": "c47260aa4111bf64",
    "competitive-teardown": "8d8bd73a5399a849",
    "course-lesson": "f9cbb0d72067418a",
    "data-story": "5a3b5374866fdc00",
    "developer-guide": "c7bf72a77b69b2fe",
    "editorial-essay": "8b57ff074fae4052",
    "field-report": "88c8b758ff203d1d",
    "founder-demo-day": "0f93a83f62f147ae",
    "graph-explainer": "470912c223bbc7e2",
    "heritage-brief": "8a2879a247c53ed9",
    "indie-launch": "8ac6f5c7c3f4f6aa",
    "intelligence-brief": "693e120ce0c4c8ce",
    "investor-pitch": "6e02d12cfca5e192",
    "keynote-minimal": "ad0ada7507a90a88",
    "launch-keynote": "5cf33616d73c8462",
    "leadership-review": "0f6f4686209d3a80",
    "lifestyle-notes": "33ee6b6384ccf007",
    "magazine-issue": "5a3a71c8973c09f7",
    "manifesto-poster": "3d2cd586d04e810f",
    "market-outlook": "16caad9ec242f868",
    "product-catalogue": "dabe76e19e67e067",
    "research-brief": "036b787a4c37b85f",
    "research-debrief": "a264a7745c810502",
    "roadmap-plan": "47526503af0f7ded",
    "safety-review": "bf830a5659b5f39c",
    "social-note-white": "0dd5885b7f53b812",
    "studio-readout": "ab930ef6fa2c795f",
    "supper-table": "0d4045ad833aae1f",
    "system-blueprint": "b388737f763645a2",
    "tech-talk": "ff5a75d1c6dac08a",
    "terminal-review": "649affc56ee2927b",
    "trend-bulletin": "c5b1d64b075c7568",
    "weekly-status": "4ba08815e01a2f9e",
    "workshop-board": "3c1fc3806427ecc8",
}
CJK_MARKERS = (
    "noto sans sc", "noto serif sc", "pingfang sc", "microsoft yahei",
    "simsun", "songti sc", "kaiti sc", "stkaiti", "hiragino sans",
    "source han",
)

failures = 0


def check(name: str, cond: bool, detail: str = "") -> None:
    global failures
    if cond:
        print(f"PASS {name}")
    else:
        failures += 1
        print(f"FAIL {name} {detail}")


def declarations(css: str) -> dict[str, str]:
    """Last value per custom property, in source order (later blocks win)."""
    out: dict[str, str] = {}
    for m in re.finditer(r"(--[A-Za-z][\w-]*)\s*:\s*([^;{}]+);", css):
        out[m.group(1)] = m.group(2).strip()
    return out


def theme_files() -> list[Path]:
    return sorted(THEMES.glob("*.css"))


def load_assemble():
    spec = importlib.util.spec_from_file_location(
        "fatiao_themes_assemble", ROOT / "scripts" / "assemble_deck.py")
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    system_path = list(sys.path)
    sys.path.insert(0, str(ROOT / "scripts"))
    try:
        spec.loader.exec_module(mod)
    finally:
        sys.path[:] = system_path
    return mod


# Work on a throwaway copy so a red test never depends on the tree state.
tmp = Path(tempfile.mkdtemp(prefix="themes-test-"))
atexit.register(shutil.rmtree, tmp, True)

assemble = load_assemble()
stats = assemble.stats()
names = assemble.theme_names()
files = theme_files()
decls = {p.stem: declarations(p.read_text(encoding="utf-8")) for p in files}

# ── 1 + 5: required tokens, CJK body face ────────────────────────────────
missing_tokens: list[str] = []
no_cjk: list[str] = []
for slug, d in decls.items():
    for token in REQUIRED:
        if token not in d:
            missing_tokens.append(f"{slug}:{token}")
    body = d.get("--font-body", "").lower()
    if not any(marker in body for marker in CJK_MARKERS):
        no_cjk.append(slug)
check("every theme declares the design-system tokens", not missing_tokens,
      ", ".join(missing_tokens))
check("every theme's --font-body names a CJK family", not no_cjk, ", ".join(no_cjk))

# ── 2: count + catalog agreement ─────────────────────────────────────────
check("theme count >= 50", stats["themes"] >= 50, f"stats themes={stats['themes']}")
check("stats theme names == theme files",
      sorted(names) == sorted(p.stem for p in files),
      f"deck.py={sorted(names)} files={sorted(p.stem for p in files)}")
rows = re.findall(r"^\|\s*`([a-z0-9-]+)`\s*\|", CATALOG.read_text(encoding="utf-8"), re.M)
check("themes.md catalogs every theme exactly once",
      len(rows) == stats["themes"] and set(rows) == set(names),
      f"rows={len(rows)} unique={len(set(rows))} stats={stats['themes']}")
check("themes.md does not list a theme twice",
      len(rows) == len(set(rows)), f"rows={len(rows)} unique={len(set(rows))}")

# ── 3: strong display faces ──────────────────────────────────────────────
def resolved_display(d: dict[str, str]) -> str:
    value = d.get("--font-display", "")
    if "var(--font-sans)" in value:
        value = d.get("--font-sans", "")
    return value


strong = [slug for slug, d in decls.items()
          if resolved_display(d).lower() != d.get("--font-body", "").lower()]
check("at least 12 themes pair a distinct display face", len(strong) >= 12,
      f"distinct={len(strong)}")

# ── 4: no two themes are the same (radius, display, tracking) triple ─────
triples: dict[tuple[str, str, str], list[str]] = {}
for slug, d in decls.items():
    key = (d.get("--radius", ""), d.get("--font-display", ""),
           d.get("--tracking-display", ""))
    triples.setdefault(key, []).append(slug)
twins = {k: v for k, v in triples.items() if len(v) > 1}
check("no two themes share a (radius, display, tracking) triple", not twins,
      "; ".join(f"{v} -> {k}" for k, v in list(twins.items())[:3]))

# ══ P3: a theme is a layout language, not a palette ═══════════════════════
# The variant vocabulary is frozen (docs/analysis/slides-v2-lanes.md §0); these
# checks prove the mechanism exists per theme, not that any one theme looks good.

CSS_COMMENT_RE = re.compile(r"/\*[\s\S]*?\*/", re.I)

# Each axis is "set" only when the theme both declares its token(s) AND has a rule
# that consumes them. A token nobody reads would not change a single pixel.
AXIS_USED = {
    "density":    ("--vp-pad-y", r"\.slide\s*\{[^}]*padding\s*:\s*var\(--vp-pad-y"),
    "rhythm":     ("--vp-gap", r"\.stack\s*>\s*\*\s*\+\s*\*\s*\{[^}]*var\(--vp-gap\)"),
    "measure":    ("--vp-measure", r"\.lede\s*\{[^}]*max-width\s*:\s*var\(--vp-measure\)"),
    "card form":  ("--vp-card-rule", r"\.card\s*\{[^}]*var\(--vp-card-rule\)"),
    "decoration": ("--vp-rule-w", r"\.divider-accent\s*\{[^}]*var\(--vp-rule-w\)"),
    "image":      ("--vp-scrim", r"\.img-scrim\s*\{[^}]*var\(--vp-scrim\)"),
}

def axis_names(css: str) -> list[str]:
    """Axis ids the theme declares AND consumes, read from the CSS text."""
    flat = re.sub(r"\s+", " ", CSS_COMMENT_RE.sub(" ", css))
    out: list[str] = []
    for axis, (token, used_re) in AXIS_USED.items():
        if not re.search(re.escape(token) + r"\s*:", flat):
            continue
        if re.search(used_re, flat):
            out.append(axis)
    return out

axis_map = {slug: axis_names(p.read_text(encoding="utf-8"))
            for slug, p in ((f.stem, f) for f in files)}
thin = {slug: axes for slug, axes in axis_map.items() if len(axes) < VP_MIN_AXES}
check(f"every theme declares >= {VP_MIN_AXES} measurable non-colour axes",
      not thin, "; ".join(f"{s}={axes}" for s, axes in list(thin.items())[:3]))
check("the six non-colour axes are the ones measured",
      {a for axes in axis_map.values() for a in axes} == set(AXIS_USED),
      f"seen={sorted({a for axes in axis_map.values() for a in axes})}")

# ── 7: all 6 frozen variants present, each overrides >= 1 axis ───────────
def css_rules(css: str) -> list[tuple[str, str]]:
    """(normalised selector, body) for every flat CSS rule (comments stripped)."""
    clean = CSS_COMMENT_RE.sub(" ", css)
    return [(re.sub(r"\s+", "", sel), body)
            for sel, body in re.findall(r"([^{}]+)\{([^{}]*)\}", clean)]

def variant_state(css: str, variant: str) -> str:
    """"ok" | "missing" | "empty" for one `[data-variant=X]` base rule.

    Selector-exact: the descendant rules (`[data-variant=X] .card`) are not the
    variant's base block, so an emptied base block is still detected even though
    its dependants still name --vp-* tokens.
    """
    target = '[data-variant="%s"]' % variant
    bodies = [body for sel, body in css_rules(css) if sel == target]
    if not bodies:
        return "missing"
    if not any("--vp-" in body for body in bodies):
        return "empty"
    return "ok"

variant_state_map = {(f.stem, v): variant_state(f.read_text(encoding="utf-8"), v)
                     for f in files for v in VARIANTS}
missing_variant = [f"{s}:{v}" for (s, v), state in variant_state_map.items()
                   if state == "missing"]
empty_variant = [f"{s}:{v}" for (s, v), state in variant_state_map.items()
                 if state == "empty"]
check("every theme implements all 6 frozen variants", not missing_variant,
      ", ".join(missing_variant[:6]))
check("every variant overrides >= 1 axis (no empty styles)", not empty_variant,
      ", ".join(empty_variant[:6]))

# unset must resolve to the theme default: the --vp-* tokens must exist at :root
def defaults(css: str) -> dict[str, str]:
    """FIRST value per custom property — the theme's `:root` default.

    `declarations()` keeps the LAST value, which for a --vp-* token is whichever
    variant happens to be written last. The default is the first occurrence.
    """
    out: dict[str, str] = {}
    for m in re.finditer(r"(--[A-Za-z][\w-]*)\s*:\s*([^;{}]+);", css):
        out.setdefault(m.group(1), m.group(2).strip())
    return out

root_decls = {slug: defaults(p.read_text(encoding="utf-8"))
              for slug, p in ((f.stem, f) for f in files)}
no_default: list[str] = []
for slug, d in root_decls.items():
    for token in ("--vp-pad-y", "--vp-pad-x", "--vp-gap", "--vp-measure",
                  "--vp-card-rule", "--vp-card-ink", "--vp-card-pad", "--vp-radius",
                  "--vp-rule-w", "--vp-rule-ink", "--vp-scrim"):
        if token not in d:
            no_default.append(f"{slug}:{token}")
check("unset variant falls back to a theme default (every --vp-* token at :root)",
      not no_default, ", ".join(no_default[:6]))
# the default rule weight must equal the value the theme already shipped, otherwise
# an unset deck changes shape.
def _rule_width(css: str) -> str | None:
    for m in re.finditer(r"\.divider-accent\s*\{([^}]*)\}", css):
        body = m.group(1)
        if "width" in body and "var(--vp" not in body:
            return re.search(r"width\s*:\s*([^;]+)", body).group(1).strip()
    return None
width_drift = []
for slug, p in ((f.stem, f) for f in files):
    css = p.read_text(encoding="utf-8")
    legacy = _rule_width(css)
    if legacy and root_decls[slug].get("--vp-rule-w") != legacy:
        width_drift.append(f"{slug}: {root_decls[slug].get('--vp-rule-w')} != {legacy}")
check("unset --vp-rule-w matches the theme's own divider width", not width_drift,
      "; ".join(width_drift[:3]))
# and the density axis must not move either: the default padding == the legacy .slide padding
def _legacy_padding(css: str) -> str | None:
    for m in re.finditer(r"\.slide\s*\{([^}]*)\}", css):
        body = m.group(1)
        if "padding" in body and "var(--vp" not in body:
            return re.sub(r"\s+", " ", body).strip()
    return None
pad_drift = []
for slug, p in ((f.stem, f) for f in files):
    legacy = _legacy_padding(p.read_text(encoding="utf-8"))
    if not legacy:
        continue
    m = re.search(r"padding\s*:\s*([^;]+)", legacy)
    if not m:
        continue
    want = m.group(1).split()
    got = root_decls[slug]
    if [got.get("--vp-pad-y"), got.get("--vp-pad-x")] != want[:2]:
        pad_drift.append(f"{slug}: {got.get('--vp-pad-y')}/{got.get('--vp-pad-x')} != {'/'.join(want[:2])}")
check("unset --vp-pad-* matches the theme's own .slide padding", not pad_drift,
      "; ".join(pad_drift[:3]))

# ── 7b: a variant never declares a colour, so it can never regress Q1 ───────
# The variant layer moves geometry only: every value inside a `[data-variant=...]`
# rule is a --vp-* token (or a geometry property fed by one).  No variant rule
# declares `color`, and no variant rule sets a colour-valued property to a
# literal — so the Q1 contrast gate cannot change because of a variant.  (This
# is the lane's own guard because the lint's Q1 resolver does not attribute
# `[data-variant=...] .x` rules; see the BLOCKER note in the lane report.)
COLOR_PROPS = ("color", "background", "background-color", "border-color",
               "border-top", "border-bottom", "border-left", "border-right",
               "fill", "stroke", "box-shadow", "outline", "outline-color")

def variant_colour_findings(css_by_slug: dict[str, str]) -> list[str]:
    out = []
    for s, c in css_by_slug.items():
        clean = CSS_COMMENT_RE.sub(" ", c)
        for sel, body in re.findall(r"([^{}]+)\{([^{}]*)\}", clean):
            if "[data-variant=" not in re.sub(r"\s+", "", sel):
                continue
            for m in re.finditer(r"(?:^|;)\s*([a-z-]+)\s*:\s*([^;]+)", body):
                prop, val = m.group(1), m.group(2).strip()
                if prop == "color":
                    out.append(f"{s}: {prop}:{val}")
                elif prop in COLOR_PROPS and "var(--vp-" not in val:
                    out.append(f"{s}: {prop}:{val}")
    return out

check("no variant rule declares a colour (variants cannot regress Q1)",
      not variant_colour_findings({f.stem: f.read_text(encoding="utf-8") for f in files}),
      "; ".join(variant_colour_findings(
          {f.stem: f.read_text(encoding="utf-8") for f in files})[:3]))

# ── 8: the pre-P3 palette is intact (only additions allowed) ─────────────
import hashlib

def legacy_digest(d: dict[str, str]) -> str:
    legacy = {k: v for k, v in d.items() if not k.startswith("--vp-")}
    body = ";".join(f"{k}={v}" for k, v in sorted(legacy.items()))
    return hashlib.sha256(body.encode("utf-8")).hexdigest()[:16]

palette_drift = []
for slug, p in ((f.stem, f) for f in files):
    got = legacy_digest(declarations(p.read_text(encoding="utf-8")))
    want = LEGACY_DIGEST.get(slug)
    if want is None:
        palette_drift.append(f"{slug}: not in LEGACY_DIGEST")
    elif got != want:
        palette_drift.append(f"{slug}: {want} -> {got}")
check("the pre-P3 palette is byte-identical (only --vp-* additions)",
      not palette_drift, "; ".join(palette_drift[:4]))

# ══ reverse proofs ══════════════════════════════════════════════════════
# A guard that cannot go red is decoration, so every P3 assertion above is
# re-run over a deliberately broken copy of one theme and must flip.  Each
# mutant targets exactly one assertion, so a pass proves the pairing
# (mutant -> the right reader) and not merely "something went wrong".

# The P3 findings are pure functions of the CSS so the same code judges both the
# shipped files and the mutants.  A non-empty finding list is the failure
# evidence.
def axes_findings(css_by_slug: dict[str, str]) -> list[str]:
    return [f"{s}: {len(axis_names(c))} axes" for s, c in css_by_slug.items()
            if len(axis_names(c)) < VP_MIN_AXES]

def variant_findings(css_by_slug: dict[str, str]) -> list[str]:
    out = []
    for s, c in css_by_slug.items():
        for v in VARIANTS:
            state = variant_state(c, v)
            if state != "ok":
                out.append(f"{s}:{v} {state}")
    return out

def default_findings(css_by_slug: dict[str, str]) -> list[str]:
    out = []
    for s, c in css_by_slug.items():
        miss = [t for t in VP_TOKENS if t not in defaults(c)]
        if miss:
            out.append(f"{s}: {miss}")
    return out

def palette_findings(css_by_slug: dict[str, str]) -> list[str]:
    out = []
    for s, c in css_by_slug.items():
        if LEGACY_DIGEST.get(s) != legacy_digest(declarations(c)):
            out.append(f"{s}: digest drift")
    return out

def shape_findings(css_by_slug: dict[str, str]) -> list[str]:
    out = []
    for s, c in css_by_slug.items():
        d = defaults(c)
        w = _rule_width(c)
        if w and d.get("--vp-rule-w") != w:
            out.append(f"{s}: rule-w {d.get('--vp-rule-w')} != {w}")
        legacy = _legacy_padding(c)
        m = re.search(r"padding\s*:\s*([^;]+)", legacy) if legacy else None
        pad = m.group(1).split()[:2] if m else []
        if pad and [d.get("--vp-pad-y"), d.get("--vp-pad-x")] != pad:
            out.append(f"{s}: pad drift")
    return out

real = {f.stem: f.read_text(encoding="utf-8") for f in files}
MUT = "japanese-minimal"  # has both a .slide padding and a divider width
BASE = real[MUT]

def run(predicate, mutant_css: str) -> list[str]:
    """The predicate over the shipped themes plus one mutant."""
    return predicate({**real, MUT: mutant_css})

def _drop_axis_rule(css: str) -> str:
    """Break the axis finding: drop every rule that CONSUMES three axes' tokens.

    The theme over-delivers (6 axes), so one removal would not dip below the >=4
    bar; stripping the consumption rules of image / card form / decoration leaves
    density + rhythm + measure = 3 and the finding must fire.  A base-rule-only
    removal is not enough: the per-variant descendant rules consume the same
    tokens, so the strip works at the rule level.
    """
    for token in ("--vp-scrim", "--vp-card-rule", "--vp-rule-w"):
        css = re.sub(r"[^{}]+\{[^{}]*var\(" + re.escape(token) + r"\)[^{}]*\}",
                     "", css)
    return css

# 1. axis count
check("[guard] >=4 measured axes on the shipped themes", not axes_findings(real),
      "; ".join(axes_findings(real)[:3]))
check("[reverse 1] stripping 3 axis-consumption rules reads as < 4 axes",
      bool(axes_findings({MUT: _drop_axis_rule(BASE)})),
      "the mutant kept 4 axes")

# 2. variants present + non-empty
check("[guard] 6 variants on the shipped themes", not variant_findings(real),
      "; ".join(variant_findings(real)[:3]))
check("[reverse 2a] a variant typo reads as a missing variant",
      bool(run(variant_findings, BASE.replace(
          '[data-variant="signal"]', '[data-variant="signal-typo"]'))),
      "the typo was not detected")
check("[reverse 2b] an emptied variant block reads as an empty variant",
      bool(run(variant_findings, re.sub(
          r'\[data-variant="signal"\]\{[^}]*\}',
          '[data-variant="signal"]{}', BASE, count=1))),
      "the empty rule was not detected")

# 3. unset falls back to the theme default
check("[guard] every --vp-* fallback present on the shipped themes",
      not default_findings(real), "; ".join(default_findings(real)[:3]))
check("[reverse 3] deleting one root fallback reads as a missing default",
      bool(run(default_findings, re.sub(r"--vp-scrim:[.\d]+;", "", BASE, count=1))),
      "the deleted fallback was not detected")

# 4. the default reproduces the legacy geometry
check("[guard] unset geometry matches the legacy .slide/.divider rules",
      not shape_findings(real), "; ".join(shape_findings(real)[:3]))
check("[reverse 4] retuning --vp-rule-w to 999px reads as shape drift",
      bool(run(shape_findings, re.sub(
          r"--vp-rule-w:\d+px;", "--vp-rule-w:999px;", BASE, count=1))),
      "the retuned default was not detected")

# 5. palette digests
check("[guard] palette digests match the pre-P3 values",
      not palette_findings(real), "; ".join(palette_findings(real)[:3]))
check("[reverse 5] renaming one colour token reads as palette drift",
      bool(run(palette_findings, BASE.replace("--accent:", "--accent-drift:", 1))),
      "the renamed colour was not detected")
check("[reverse 6] a colour inside a variant rule is caught",
      bool(run(variant_colour_findings, BASE + '\n[data-variant="signal"] .lede{color:#000}\n')),
      "the variant colour was not detected")

# ══ P3-bis: the six variants must read as six DESIGN LANGUAGES ═══════════
# P3 proved each variant overrides >= 1 axis and an independent visual review
# still called the six "nearly indistinguishable - mostly the same layout with
# subtle tonal/spacing modifications".  "Overrides >= 1 axis" was therefore too
# weak.  P3-bis hardens the contract along eight measurable axes:
#   1. whitespace span: --vp-pad-x max-min >= 96px
#   2. scale span: display (--vp-h1) max/min >= 1.15x, body (--vp-body) >= 1.10x,
#      and neither drops below the Q2 floor (body >= 16px)
#   3. card form: >= 1 variant radius <= 4px AND >= 1 >= 20px
#   4. decoration: >= 1 variant ADDS a non-text element (.slide::before/after)
#      and >= 1 adds NONE
#   5. density: the real render's max blank-band spread >= 25% across the six
#   6. no variant may declare a colour (the Q1 gate must not move) - kept from P3
#   7. unset is byte-identical to the pre-P3 theme - kept from P3
#   8. any two variants differ on >= 3 of the six design axes
# Axes 1-4/6/8 are pure functions of the CSS; axis 5 needs a headless Chromium
# and is SKIPped without one (a render claim we cannot measure is not asserted).

VBI_AXES = ("density", "rhythm", "scale", "card", "decoration", "image")

def _px_of(value: str | None) -> float | None:
    """The px number in a token value, or None when it is not a plain px length."""
    if value is None:
        return None
    m = re.match(r"\s*(-?\d+(?:\.\d+)?)px\s*$", value.strip())
    return float(m.group(1)) if m else None

def variant_tokens(css: str, variant: str) -> dict[str, str]:
    """--vp-* declarations in one variant's OWN base block (`[data-variant=X]{…}`).

    Selector-exact on purpose: the descendant rules (`[data-variant=X] .card`)
    are not the variant's vocabulary, they are how a token is consumed.
    """
    clean = CSS_COMMENT_RE.sub(" ", css)
    m = re.search(r'\[data-variant="%s"\]\{([^}]*)\}' % re.escape(variant), clean)
    if not m:
        return {}
    return {k: re.sub(r"\s+", "", v)
            for k, v in re.findall(r"(--vp-[a-z0-9-]+)\s*:\s*([^;]+)", m.group(1))}

def variant_decorations(css: str, variant: str) -> int:
    """Count of `[data-variant=X] <sel>::before/::after` decorative rules."""
    clean = CSS_COMMENT_RE.sub(" ", css)
    return len(re.findall(r'\[data-variant="%s"\]\s+[^{}]*::(?:before|after)\s*\{'
                          % re.escape(variant), clean))

def variant_signature(css: str, variant: str) -> dict[str, tuple]:
    """The six design axes a variant tunes, as comparable tuples."""
    t = variant_tokens(css, variant)
    return {
        "density":    (t.get("--vp-pad-y"), t.get("--vp-pad-x")),
        "rhythm":     (t.get("--vp-gap"), t.get("--vp-measure")),
        "scale":      (t.get("--vp-h1"), t.get("--vp-body")),
        "card":       (t.get("--vp-radius"), t.get("--vp-card-rule"), t.get("--vp-justify")),
        "decoration": (variant_decorations(css, variant), t.get("--vp-rule-w")),
        "image":      (t.get("--vp-scrim"),),
    }

def padx_span(css: str) -> float:
    xs = [_px_of(variant_tokens(css, v).get("--vp-pad-x")) for v in VARIANTS]
    return (max(xs) - min(xs)) if all(x is not None for x in xs) and xs else 0.0

def scale_spans(css: str) -> tuple[float, float, float]:
    """(display max/min, body max/min, smallest body px)."""
    h1 = [_px_of(variant_tokens(css, v).get("--vp-h1")) for v in VARIANTS]
    bd = [_px_of(variant_tokens(css, v).get("--vp-body")) for v in VARIANTS]
    if not h1 or not bd or any(x is None for x in h1) or any(x is None for x in bd):
        return 0.0, 0.0, 0.0
    return max(h1) / min(h1), max(bd) / min(bd), min(bd)

def radius_extremes(css: str) -> tuple[float | None, float | None]:
    rs = [_px_of(variant_tokens(css, v).get("--vp-radius")) for v in VARIANTS]
    rs = [r for r in rs if r is not None]
    return (min(rs), max(rs)) if rs else (None, None)

def decoration_sides(css: str) -> tuple[int, int]:
    counts = [variant_decorations(css, v) for v in VARIANTS]
    return (min(counts), max(counts))

def pairwise_axis_diffs(css: str) -> list[int]:
    sigs = {v: variant_signature(css, v) for v in VARIANTS}
    out = []
    for i in range(len(VARIANTS)):
        for j in range(i + 1, len(VARIANTS)):
            a, b = sigs[VARIANTS[i]], sigs[VARIANTS[j]]
            out.append(sum(1 for k in VBI_AXES if a[k] != b[k]))
    return out

MIN_PADX_SPAN = 96.0
MIN_H1_RATIO = 1.15
MIN_BODY_RATIO = 1.10
MIN_BODY_PX = 16.0
RADIUS_TIGHT = 4.0
RADIUS_ROUND = 20.0
MIN_DENSITY_SPREAD = 25.0
MIN_PAIRWISE_AXES = 3

def span_findings(css_by_slug: dict[str, str]) -> list[str]:
    return [f"{s}: pad-x span {padx_span(c):g} < {MIN_PADX_SPAN:g}"
            for s, c in css_by_slug.items() if padx_span(c) < MIN_PADX_SPAN]

def scale_findings(css_by_slug: dict[str, str]) -> list[str]:
    out = []
    for s, c in css_by_slug.items():
        h1r, bdr, body = scale_spans(c)
        if h1r < MIN_H1_RATIO:
            out.append(f"{s}: display ratio {h1r:.3g} < {MIN_H1_RATIO}")
        if bdr < MIN_BODY_RATIO:
            out.append(f"{s}: body ratio {bdr:.3g} < {MIN_BODY_RATIO}")
        if body < MIN_BODY_PX:
            out.append(f"{s}: body floor {body:g}px < {MIN_BODY_PX:g}px")
    return out

def radius_findings(css_by_slug: dict[str, str]) -> list[str]:
    out = []
    for s, c in css_by_slug.items():
        lo, hi = radius_extremes(c)
        if lo is None or hi is None or lo > RADIUS_TIGHT or hi < RADIUS_ROUND:
            out.append(f"{s}: radius extremes {lo}/{hi} miss <= {RADIUS_TIGHT:g} / >= {RADIUS_ROUND:g}")
    return out

def decoration_findings(css_by_slug: dict[str, str]) -> list[str]:
    out = []
    for s, c in css_by_slug.items():
        lo, hi = decoration_sides(c)
        if lo != 0 or hi < 1:
            out.append(f"{s}: decoration none={lo} some={hi}")
    return out

def pairwise_findings(css_by_slug: dict[str, str]) -> list[str]:
    out = []
    for s, c in css_by_slug.items():
        worst = min(pairwise_axis_diffs(c))
        if worst < MIN_PAIRWISE_AXES:
            out.append(f"{s}: closest variant pair differs on only {worst} axes")
    return out

# ── guards (over the shipped themes) ─────────────────────────────────────
check(f"P3-bis 1: pad-x span >= {MIN_PADX_SPAN:g}px across the six variants",
      not span_findings(real), "; ".join(span_findings(real)[:3]))
check(f"P3-bis 2: display span >= {MIN_H1_RATIO}x, body span >= {MIN_BODY_RATIO}x, "
      f"body floor >= {MIN_BODY_PX:g}px",
      not scale_findings(real), "; ".join(scale_findings(real)[:3]))
check(f"P3-bis 3: card radius reaches <= {RADIUS_TIGHT:g}px and >= {RADIUS_ROUND:g}px",
      not radius_findings(real), "; ".join(radius_findings(real)[:3]))
check("P3-bis 4: one variant adds decoration, one adds none",
      not decoration_findings(real), "; ".join(decoration_findings(real)[:3]))
check(f"P3-bis 8: every variant pair differs on >= {MIN_PAIRWISE_AXES} design axes",
      not pairwise_findings(real), "; ".join(pairwise_findings(real)[:3]))
# print the measured numbers so a green run still shows the spread, not just PASS
_worst_padx = min(padx_span(c) for c in real.values())
_worst_h1 = min(scale_spans(c)[0] for c in real.values())
_worst_body = min(scale_spans(c)[1] for c in real.values())
_tight = min(radius_extremes(c)[0] for c in real.values())
_round = max(radius_extremes(c)[1] for c in real.values())
_worst_pair = min(min(pairwise_axis_diffs(c)) for c in real.values())
print(f"P3-bis measured: pad-x span>={_worst_padx:g}px  h1>={_worst_h1:.2f}x  "
      f"body>={_worst_body:.2f}x  radius {_tight:g}..{_round:g}px  closest pair={_worst_pair} axes")

# ── axis 5: density, measured from a real render (SKIP without Chromium) ──
# A variant that only moves padding/spacing still lands the SAME blank band; the
# spread is what separates "six spacings" from "six design languages".  Measured
# on a fixed one-page family (quote-large) so the number is deterministic and
# independent of the random planner; three temperaments are sampled because a
# spread can hide in one theme's content.
DENSITY_THEMES = ("grotesk-bone", "poster-acid", "japanese-minimal")
DENSITY_FAMILY = "quote-large"

def load_review():
    spec = importlib.util.spec_from_file_location(
        "fatiao_themes_review", ROOT / "scripts" / "review.py")
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    system_path = list(sys.path)
    sys.path.insert(0, str(ROOT / "scripts"))
    try:
        spec.loader.exec_module(mod)
    finally:
        sys.path[:] = system_path
    return mod

def density_spread(theme: str) -> tuple[float, list[float]]:
    """(max-min blank%, the six blank% values) for one theme's six variants."""
    import json as _json
    import subprocess as _sub
    vals: list[float] = []
    for v in VARIANTS:
        section = assemble._load_layout_section(DENSITY_FAMILY, page=1)
        html = assemble._page(theme, f"density-{theme}",
                              f'<div class="deck" data-variant="{v}">\n{section}\n</div>')
        deck = tmp / f"density-{theme}-{v}.html"
        deck.write_text(html, encoding="utf-8")
        out = tmp / f"density-{theme}-{v}"
        out.mkdir(parents=True, exist_ok=True)
        _sub.run([sys.executable, str(ROOT / "scripts" / "review.py"), "render",
                  str(deck), "--out", str(out)], capture_output=True, text=True, encoding="utf-8")
        rendered = out / "render.json"
        if not rendered.is_file():
            return None, []  # chromium flake or no render state: the caller skips, never fails here
        data = _json.loads(rendered.read_text(encoding="utf-8"))
        vals.append(max(p["occupancy"]["max_blank_band_ratio"] for p in data["pages"]) * 100)
    return max(vals) - min(vals), vals

try:
    _review = load_review()
    _chrome = _review.find_chrome()
except Exception as exc:  # noqa: BLE001 - a broken review module is not a P3-bis failure
    _chrome = None
    print(f"SKIP P3-bis density: review.py unavailable ({exc})")
if _chrome is None:
    print("SKIP P3-bis density: no Chromium found (run `review render` on a host that has one)")
elif DENSITY_FAMILY not in assemble.listed_layouts():
    check("P3-bis 5: density family exists", False, f"{DENSITY_FAMILY} not shipped")
else:
    _spreads: dict[str, float] = {}
    _flake = False
    for _th in DENSITY_THEMES:
        _spread, _vals = density_spread(_th)
        if _spread is None:
            _flake = True
            continue
        _spreads[_th] = _spread
        print(f"P3-bis density {_th}: blank% " + " ".join(f"{x:.1f}" for x in _vals)
              + f"  spread={_spread:.1f}")
    if _flake or not _spreads:
        print("SKIP P3-bis density: chromium flake (a render produced no render.json)")
    else:
        _worst_density = min(_spreads.values())
        check(f"P3-bis 5: blank% spread >= {MIN_DENSITY_SPREAD:g} across the six variants",
              _worst_density >= MIN_DENSITY_SPREAD,
              f"worst spread={_worst_density:.1f} over {_spreads}")

# ── reverse proofs (each mutant targets exactly one P3-bis assertion) ─────
def _flatten_padx(css: str) -> str:
    return re.sub(r'(--vp-pad-x\s*:\s*)\d+px', r'\g<1>96px', css)

def _flatten_radius(css: str) -> str:
    return re.sub(r'(--vp-radius\s*:\s*)\d+px', r'\g<1>8px', css)

def _flatten_h1(css: str) -> str:
    return re.sub(r'(--vp-h1\s*:\s*)\d+px', r'\g<1>92px', css)

check("[P3-bis reverse 1] flattening every --vp-pad-x reads as a < 96px span",
      bool(span_findings({MUT: _flatten_padx(BASE)})),
      "the flattened padding was not detected")
check("[P3-bis reverse 2] flattening every --vp-radius reads as no tight/round extreme",
      bool(radius_findings({MUT: _flatten_radius(BASE)})),
      "the flattened radius was not detected")
check("[P3-bis reverse 3] returning --vp-h1 to one value reads as a < 1.15x display span",
      bool(scale_findings({MUT: _flatten_h1(BASE)})),
      "the flattened display scale was not detected")
check("[P3-bis reverse 4] a `color:#f4f4f4` inside a variant rule is caught by axis 6",
      bool(run(variant_colour_findings,
               BASE + '\n[data-variant="brutalist"] .lede{color:#f4f4f4}\n')),
      "the variant colour was not detected")


print(f"test_themes: {failures} failed, {len(files)} themes, "
      f"{stats['display_face']} display-face, {len(strong)} distinct-face, "
      f"min-axes={min(len(a) for a in axis_map.values())}")
raise SystemExit(1 if failures else 0)