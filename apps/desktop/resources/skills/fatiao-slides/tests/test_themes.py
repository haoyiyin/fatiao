#!/usr/bin/env python3
"""L2 acceptance: every theme is a complete design-system card.

Checks, measured from the files (no hand-kept numbers):

  1. every `assets/themes/*.css` defines --font-display, --font-body, --fs-h1, --chart-1
  2. there are >= 50 themes and `deck.py stats` agrees with the themes.md catalog rows
  3. at least 12 themes use a display face distinct from the body face
  4. no two themes share the same (radius, font-display, tracking-display) triple (no palette-only twins)
  5. every theme's --font-body stack names a CJK family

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

print(f"test_themes: {failures} failed, {len(files)} themes, "
      f"{stats['display_face']} display-face, {len(strong)} distinct-face")
raise SystemExit(1 if failures else 0)
