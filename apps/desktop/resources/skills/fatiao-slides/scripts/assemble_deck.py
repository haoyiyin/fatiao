#!/usr/bin/env python3
"""Assemble a Fatiao-ready starter slides from html-ppt tokens.

Fatiao's editor now runs the native html-ppt runtime (1920×1080):
- single self-contained HTML (CSS inlined, runtime inlined as <script>)
- CDN webfonts allowed (fonts.css @import kept)

    python scripts/assemble_deck.py [--out deck.html]
    python scripts/assemble_deck.py --theme aurora [--out deck.html]
"""

from __future__ import annotations

import argparse
import html as html_mod
import json
import os
import random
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
    # Wired-up assets (issue #7 P2 §5 A.1): already-shipped single-page templates that
    # were unreachable by the planner. Slugs with a hand-written slot contract live in
    # templates/slots/<slug>.json; the per-family metadata below must name every one.
    "cover",
    "cta",
    "table",
    "comparison",
    "big-quote",
    "mindmap",
    "process-steps",
    "pros-cons",
    "todo-checklist",
    "gantt",
)

# ORACLE NOTE: this Python engine is a dev-only oracle (the product path now runs in the host TS
# engine at apps/desktop/src/main/tools/deck/). Its theme choice mirrors the host: ONE uniform
# random draw over the whole catalog, stateless and never persisted. `.deck-style.json` in the
# session cwd caches the page plan ONLY; no theme is remembered and no "recent" key is ever
# written. Every read/write failure is ignored: an unwritable folder must never block a build.

STYLE_STATE_FILE = ".deck-style.json"

def read_style_state() -> dict:
    """The `.deck-style.json` state, or {} when missing/corrupt/unreadable. Never raises.

    Any shape is tolerated: a legacy file may still carry a `recent` list, which nothing reads
    and nothing rewrites away. Every consumer pulls through this one accessor.
    """
    try:
        data = json.loads(Path(STYLE_STATE_FILE).read_text(encoding="utf-8"))
    except Exception:
        return {}
    return data if isinstance(data, dict) else {}

def write_style_state(state: dict) -> None:
    """Persist the state; every failure is swallowed (a read-only cwd must not break a build)."""
    try:
        Path(STYLE_STATE_FILE).write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
    except Exception:
        pass

def pick_theme() -> str:
    """One uniform random draw over the whole theme catalog. Nothing is persisted.

    Mirrors the host engine's `pickTheme`: no scoring, no category bias, no cross-run
    memory. An empty catalog returns an empty string (callers render it as-is).
    """
    names = theme_names()
    return random.choice(names) if names else ""

# --- P1 plan engine: the starter sequence is planned, not a constant ----------
#
# The starter sequence is planned from a closed family vocabulary: roles drive candidate
# families, a penalty scores fit + diversity (dashi's constants, reimplemented), and the
# least-penalised valid sequence wins. A candidate pool that cannot reach
# MIN_DISTINCT_STRUCTURES structures is an error, never a fallback.

ROLES = ("cover", "agenda", "claim", "evidence", "diagram", "metric",
         "comparison", "timeline", "quote", "closing")
PERCEPTIONS = ("BOXED", "UNBOXED", "VISUAL")   # frozen cross-lane interface
VISUAL_EVENTS = ("none", "figure", "texture", "image-spread", "stat")
DENSITIES = ("loose", "medium", "tight")
VARIANTS = ("editorial", "brutalist", "soft", "paper", "boardroom", "signal")  # frozen

# slug -> (perception, density, visual_event, structure). perception/structure drive the
# anti-monotony score; visual_event drives the starter floor (>= 1 page must carry one).
FAMILY_PROFILE = {
    "cover-split":       ("UNBOXED", "loose",  "none",         "cover"),
    "bleed-image":       ("VISUAL",  "loose",  "image-spread", "bleed"),
    "agenda":            ("BOXED",   "tight",  "none",         "list"),
    "roadmap":           ("BOXED",   "tight",  "figure",       "roadmap"),
    "asym-2-1":          ("UNBOXED", "medium", "none",         "asym"),
    "section-break":     ("UNBOXED", "loose",  "none",         "statement"),
    "table-sparse":      ("BOXED",   "medium", "none",         "table"),
    "terminal":          ("BOXED",   "medium", "none",         "console"),
    "code-diff":         ("BOXED",   "medium", "none",         "diff"),
    "steps-vertical":    ("BOXED",   "medium", "none",         "column"),
    "mosaic":            ("VISUAL",  "medium", "texture",      "grid"),
    "flow-pipeline":     ("VISUAL",  "medium", "figure",       "flow"),
    "stack-layers":      ("VISUAL",  "medium", "figure",       "layers"),
    "matrix-2x2":        ("VISUAL",  "medium", "figure",       "matrix"),
    "funnel":            ("VISUAL",  "medium", "figure",       "funnel"),
    "pyramid":           ("VISUAL",  "medium", "figure",       "pyramid"),
    "chart-trend":       ("VISUAL",  "medium", "figure",       "chart-line"),
    "chart-bars":        ("VISUAL",  "medium", "figure",       "chart-bars"),
    "hero-number":       ("UNBOXED", "loose",  "stat",         "bignum"),
    "kpi-row":           ("BOXED",   "medium", "stat",         "stat-row"),
    "dual-compare":      ("BOXED",   "medium", "none",         "split"),
    "compare-weighted":  ("BOXED",   "medium", "none",         "weighted"),
    "timeline-h":        ("BOXED",   "medium", "figure",       "timeline-h"),
    "timeline-vertical": ("BOXED",   "medium", "figure",       "timeline-v"),
    "quote-large":       ("UNBOXED", "loose",  "none",         "quote"),
    "quote-portrait":    ("UNBOXED", "medium", "texture",      "quote-portrait"),
    "cta-closing":       ("UNBOXED", "loose",  "none",         "cta"),
    # Wired-up assets (§5 A.1). The structure label reuses an existing one where the page
    # is the same shape, so REPEAT_COMBO still treats e.g. cover/cover-split as one combo.
    "cover":             ("UNBOXED", "loose",  "none",         "cover"),
    "cta":               ("UNBOXED", "loose",  "none",         "cta"),
    "big-quote":         ("UNBOXED", "loose",  "none",         "quote"),
    "table":             ("BOXED",   "tight",  "none",         "table"),
    "comparison":        ("BOXED",   "medium", "none",         "split"),
    "pros-cons":         ("BOXED",   "medium", "none",         "split"),
    "process-steps":     ("BOXED",   "medium", "none",         "column"),
    "todo-checklist":    ("BOXED",   "tight",  "none",         "list"),
    "gantt":             ("VISUAL",  "medium", "figure",       "timeline-h"),
    "mindmap":           ("VISUAL",  "medium", "figure",       "flow"),
}

# Role -> candidate families, best fit first, so a `claim` never lands on a table. Families
# whose shipped markup trips a hard/quality gate today (bleed-image Q1, compare-weighted
# Q1+Q2, flow-pipeline Q2) are excluded so a plan does not import a template defect P6 has
# not fixed yet.
ROLE_CANDIDATES = {
    # §5 A.1/item 3: a chapter divider (`section-break`) must never open or close a deck.
    # `cover` / `cta` are the templates whose job is a title page / a call to action.
    "cover":      ("cover-split", "cover"),
    "agenda":     ("agenda", "roadmap", "steps-vertical"),
    "claim":      ("asym-2-1", "section-break", "quote-large", "dual-compare"),
    "evidence":   ("table-sparse", "table", "terminal", "code-diff", "steps-vertical", "mosaic",
                   "process-steps", "todo-checklist"),
    "diagram":    ("stack-layers", "mindmap", "matrix-2x2", "funnel", "pyramid", "chart-trend", "chart-bars",
                   "process-steps"),
    "metric":     ("hero-number", "kpi-row", "chart-bars", "chart-trend"),
    "comparison": ("dual-compare", "comparison", "matrix-2x2", "table-sparse", "table", "pros-cons"),
    "timeline":   ("timeline-h", "gantt", "timeline-vertical", "roadmap", "funnel", "pyramid"),
    "quote":      ("quote-large", "big-quote", "quote-portrait", "section-break"),
    "closing":    ("cta-closing", "cta", "quote-large"),
}

# The one role line every plan draws from. cover first, closing last; the middle is padded
# with _ROLE_FILLER when a plan asks for more pages than the line names.
DEFAULT_ROLES = ("cover", "claim", "diagram", "evidence", "metric", "timeline", "quote", "closing")
_ROLE_FILLER = ("claim", "evidence", "diagram", "metric", "comparison", "timeline", "quote")

DEFAULT_PAGES = 8

# Q3 budgets the assembled deck must not exceed: kickers <= 2 per deck, equal-card grid
# <= 1 and never on page 2. Families carrying those traits are kept out of the budget.
KICKER_FAMILIES = frozenset({
    "dual-compare", "quote-large", "compare-weighted", "terminal", "cta-closing",
    "chart-bars", "chart-trend", "matrix-2x2", "stack-layers", "timeline-vertical",
    # Wired-up assets whose template ships a `.kicker`/`.eyebrow` (Q3 counts the page):
    # the planner's <=2-per-deck budget must know about them or a plan can trip Q3.
    "comparison", "pros-cons", "table", "process-steps", "todo-checklist",
    "gantt", "mindmap",
})
GRID_FAMILIES = frozenset({"mosaic", "roadmap"})

# Static richness per family, measured from `deck.py check --json` on each single-page
# template (P4's metrics block). Used only to keep adjacent planned pages from sitting in
# the same density band: Q10 flags >= 3 consecutive pages whose richness step is < 10%, so
# the planner prefers a step. Families absent here are treated as the median.
FAMILY_RICHNESS = {
    "section-break": 5, "bleed-image": 7, "cover-split": 9, "hero-number": 10,
    "quote-large": 10, "mosaic": 12, "cta-closing": 16, "pyramid": 17,
    "dual-compare": 18, "quote-portrait": 21, "timeline-vertical": 21, "asym-2-1": 23,
    "code-diff": 23, "terminal": 26, "compare-weighted": 28, "steps-vertical": 30,
    "timeline-h": 33, "table-sparse": 33, "chart-bars": 33, "kpi-row": 33, "funnel": 33,
    "roadmap": 37, "flow-pipeline": 37, "chart-trend": 37, "agenda": 38,
    "stack-layers": 41, "matrix-2x2": 49,
    # Wired-up assets (§5 A.1), measured with the same `_static_richness` reading as the rest.
    "cover": 14, "cta": 24, "big-quote": 12, "table": 44, "comparison": 30,
    "pros-cons": 30, "process-steps": 36, "todo-checklist": 34, "gantt": 42, "mindmap": 25,
}
DENSITY_STEP = 0.10  # Q10's threshold: a neighbouring page should differ by more than this
DENSITY_STEP_PENALTY = 220

# penalty weights (dashi's constants, our implementation)
#
# §2b P1-bis calibration (recorded, not re-derived): `fit*150` (4 candidate steps = 600)
# outweighed ADJACENT_FAMILY=90 / ADJACENT_PERCEPTION=60, so the beam locked onto "the global
# best family per role" and the diversity penalties could not flip the ranking. The fix is a
# bounded fit cost (rank <= 4 -> <= 60, i.e. below one ADJACENT step) plus an avoid penalty
# large enough to dominate a single role's fit: 400 > 60 + 90. Calibration showed avoid=0 is
# always a reskin (Jaccard/LCS 0.78) and avoid>=400 with plan history lands at 0.60/0.60.
FIT_PENALTY = 15
FIT_MAX_RANK = 4   # a family outside its role's top-4 pool costs FIT_PENALTY * FIT_MAX_RANK
ADJACENT_PERCEPTION = 90
ADJACENT_FAMILY = 90
REPEAT_FAMILY = 14
REPEAT_BIGRAM = 600
REPEAT_COMBO = 1400
INTRA_FAMILY = 300
INTRA_COMPOSITION = 450
AVOID_PENALTY = 400  # plan-history drift: > FIT_PENALTY*FIT_MAX_RANK + ADJACENT_FAMILY
AVOID_POSITION_PENALTY = 400  # same family AT THE SAME ROLE POSITION as a remembered plan
MIN_DISTINCT_STRUCTURES = 3
RESKIN_THRESHOLD = 0.7
BEAM_WIDTH = 96
BEAM_ROUNDS = 24
MIN_STARTER_FAMILIES = 6
# Plan-history depth (docs/analysis/slides-v2-lanes.md §8④). At 2 the search re-converges on
# the same two optima and consecutive plans cycle with period 2 (deck4 == deck1, deck5 ==
# deck2). Calibration: 6 consecutive scaffolds, fresh cwd, 40 trials each (all-pairs Jaccard
# must stay < 0.7):
#   keep   pass(all-pairs<0.7)  mean distinct families  reskin warnings  worst Jaccard
#   2      0%                   22.0                   0/40             1.00 (exact cycle)
#   3      0%                   24.0                   0/40             1.00 (exact cycle)
#   4      100%                 26.0                   0/40             0.45
#   6      100%                 28.0                   0/40             0.33
#   8      100%                 28.0                   0/40             0.33
# 6 keeps every earlier plan in `avoid` at the 6th draw, so a repeat is not reachable.
PLAN_HISTORY_DEPTH = 6


class PlanError(SystemExit):
    """A plan that cannot satisfy the structural floor is an error, not a fallback."""


def family_profile(family: str) -> tuple[str, str, str, str]:
    return FAMILY_PROFILE.get(family, ("BOXED", "medium", "none", family))


def roles_for(pages: int | None) -> list[str]:
    """The role line padded/trimmed to `pages`; cover first, closing last."""
    base = list(DEFAULT_ROLES)
    if pages is None:
        pages = len(base)
    if pages < 2:
        raise PlanError("a plan needs at least a cover and a closing page (--pages >= 2)")
    roles = list(base[:pages])
    i = 0
    while len(roles) < pages:
        roles.append(_ROLE_FILLER[i % len(_ROLE_FILLER)])
        i += 1
    roles = roles[:pages]
    roles[0] = "cover"
    roles[-1] = "closing"
    return roles


def fit_penalty(role: str, family: str) -> int:
    """0 when the family is the best fit for the role, one step per fallback down its pool.

    Bounded at FIT_MAX_RANK (§2b P1-bis): the pool rank is a tie-break, not a verdict - a
    rank past FIT_MAX_RANK must not be able to out-vote the diversity penalties. A role whose
    pool is shorter than the cap simply keeps its own length.
    """
    pool = ROLE_CANDIDATES.get(role, ())
    if family in pool:
        return min(pool.index(family), FIT_MAX_RANK)
    return max(len(pool), FIT_MAX_RANK)


def diversity_penalty(families: list[str]) -> int:
    """Penalty over a whole sequence: adjacent twins, repeats, bigrams and page combos."""
    penalty = 0
    seen_family: dict[str, int] = {}
    combos: dict[str, int] = {}
    bigrams: dict[tuple[str, str], int] = {}
    for i, fam in enumerate(families):
        perception = family_profile(fam)[0]
        if i:
            prev = families[i - 1]
            if fam == prev:
                penalty += ADJACENT_FAMILY
            elif perception == family_profile(prev)[0]:
                penalty += ADJACENT_PERCEPTION
            bigram = (prev, fam)
            if bigrams.get(bigram):
                penalty += REPEAT_BIGRAM
            bigrams[bigram] = bigrams.get(bigram, 0) + 1
        if seen_family.get(fam):
            penalty += REPEAT_FAMILY
        seen_family[fam] = seen_family.get(fam, 0) + 1
    for fam in families:
        combo = family_profile(fam)[3]
        if combos.get(combo):
            penalty += REPEAT_COMBO
        combos[combo] = combos.get(combo, 0) + 1
    return penalty


def intra_page_penalty(candidates: list[str]) -> int:
    """Penalty between candidates competing for one page: same family / composition."""
    penalty = 0
    families: dict[str, int] = {}
    structures: dict[str, int] = {}
    for fam in candidates:
        if families.get(fam):
            penalty += INTRA_FAMILY
        families[fam] = families.get(fam, 0) + 1
        structure = family_profile(fam)[3]
        if structures.get(structure):
            penalty += INTRA_COMPOSITION
        structures[structure] = structures.get(structure, 0) + 1
    return penalty


def _meets_floor(families: list[str], roles: list[str]) -> bool:
    """The hard constraint: >= 3 structurally different families, cover first, closing last."""
    if len({family_profile(f)[3] for f in families}) < MIN_DISTINCT_STRUCTURES:
        return False
    if roles and (roles[0] != "cover" or roles[-1] != "closing"):
        return False
    return True


def _meets_starter(families: list[str], roles: list[str]) -> bool:
    """The §6 starter floor plus the Q3 budgets the assembled deck must not exceed."""
    if not _meets_floor(families, roles):
        return False
    if len(set(families)) < MIN_STARTER_FAMILIES:
        return False
    if not any(family_profile(f)[2] != "none" for f in families):
        return False
    if not any(family_profile(f)[0] == "UNBOXED" for f in families):
        return False
    if sum(1 for f in families if f in KICKER_FAMILIES) > 2:
        return False
    grids = [i for i, f in enumerate(families, 1) if f in GRID_FAMILIES]
    if len(grids) > 1 or 2 in grids:
        return False
    return True


def _floor_penalty(families: list[str]) -> int:
    """A soft version of the starter floor so the beam walks toward a valid sequence."""
    penalty = 0
    distinct = len(set(families))
    if distinct < MIN_STARTER_FAMILIES:
        penalty += 5000 * (MIN_STARTER_FAMILIES - distinct)
    if not any(family_profile(f)[2] != "none" for f in families):
        penalty += 3000
    if not any(family_profile(f)[0] == "UNBOXED" for f in families):
        penalty += 3000
    kickers = sum(1 for f in families if f in KICKER_FAMILIES)
    if kickers > 2:
        penalty += 2000 * (kickers - 2)
    grids = [i for i, f in enumerate(families, 1) if f in GRID_FAMILIES]
    if len(grids) > 1:
        penalty += 2000 * (len(grids) - 1)
    if 2 in grids:
        penalty += 4000
    return penalty


def richness_penalty(families: list[str]) -> int:
    """Penalise adjacent pages whose static richness stays inside Q10's 10% band."""
    penalty = 0
    rich = [FAMILY_RICHNESS.get(f, 30) for f in families]
    for a, b in zip(rich, rich[1:]):
        hi = max(a, b)
        if hi and abs(b - a) / hi < DENSITY_STEP:
            penalty += DENSITY_STEP_PENALTY
    return penalty

def _asm_avoid_disabled() -> bool:
    """True when the calibration switch turned the plan memory off.

    AVOID_PENALTY is the only knob the §2b P1-bis calibration table turns; at 0 the planner
    must behave exactly as it did before the plan-memory work, so the same switch also clears
    the reskin reference (otherwise the hard rejection would silently keep the feature alive
    and the calibration row would not reproduce).
    """
    return AVOID_PENALTY <= 0

def _score(families: list[str], roles: list[str], avoid: frozenset[str],
           previous: list[list[str]] = ()) -> int:
    """Fit + diversity + avoid. `avoid` is position-blind; `previous` is position-aware.

    §2b P1-bis adds the second axis: a family sitting at the SAME role position as a
    remembered plan is penalised again, so two consecutive plans cannot keep the same cover
    while re-rolling the middle (the position-blind penalty is a constant when every candidate
    family is already in `avoid`, which is exactly what happens once all plans share one
    history).
    """
    # Anchor roles are exempt from the fit tie-break: their RESPONSIBILITY is what is
    # fixed (first page states the thesis, last lands the action), not the family that
    # delivers it. Waiving the 15-point fit there lets consecutive runs (and the seed
    # shuffle) move the cover/closing family, which the position-aware avoid above then
    # drives away from the remembered one.
    fit = sum(fit_penalty(r, f) * FIT_PENALTY
              for r, f in zip(roles, families) if r not in ("cover", "closing"))
    score = fit + diversity_penalty(families) + _floor_penalty(families) + richness_penalty(families)
    if avoid:
        score += AVOID_PENALTY * sum(1 for f in families if f in avoid)
    if previous:
        # Penalty is weighted by HOW MANY remembered plans already put that family at that
        # position, not a flat "used once" flag: every plan shares one history, so on the
        # cover position both candidate families are "seen" and a flat flag would leave the
        # fit tie-break to re-pick the majority family. Weighting rotates page 1 onto the
        # rarer family (the responsibility stays: page 1 is still a cover).
        for i, fam in enumerate(families):
            score += AVOID_POSITION_PENALTY * sum(
                1 for p in previous if len(p) > i and p[i] == fam)
    return score


def _beam_once(roles: list[str], rng, avoid: frozenset[str] = frozenset(),
               previous: list[list[str]] = ()) -> list[list[str]]:
    """Beam search over the role pools; ties broken by the seed-shuffled pool order."""
    beams: list[list[str]] = [[]]
    for position, role in enumerate(roles):
        pool = list(ROLE_CANDIDATES[role])
        rng.shuffle(pool)
        expanded = [seq + [fam] for seq in beams for fam in pool]
        expanded.sort(key=lambda seq: _score(seq, roles[:len(seq)], avoid, previous))
        beams = expanded[:BEAM_WIDTH]
    return beams


def plan_families(roles: list[str], seed: int, avoid: frozenset[str] = frozenset(),
                  previous: list[list[str]] | None = None) -> list[str]:
    """Enumerate candidate sequences, score them, return the least-penalised valid one.

    A sequence that reskins a `previous` plan is rejected while searching; if no fresh valid
    sequence exists in any round, the least-penalised valid one is returned anyway (the caller
    warns). Reaching neither is a PlanError, never a silent fallback.
    """
    rng = random.Random(seed)
    prev = [list(p) for p in (previous or []) if p]
    best: list[str] | None = None
    best_score: int | None = None
    for _round in range(BEAM_ROUNDS):
        for seq in _beam_once(roles, rng, avoid, prev):
            if not _meets_starter(seq, roles):
                continue
            if prev and any(is_reskin(seq, p) for p in prev):
                continue
            score = _score(seq, roles, avoid, prev)
            if best_score is None or score < best_score:
                best, best_score = list(seq), score
        if best is not None:
            return best
    # No fresh sequence anywhere: fall back to the least-penalised valid one (caller warns).
    for _round in range(BEAM_ROUNDS):
        for seq in _beam_once(roles, rng, avoid, prev):
            if not _meets_starter(seq, roles):
                continue
            score = _score(seq, roles, avoid, prev)
            if best_score is None or score < best_score:
                best, best_score = list(seq), score
        if best is not None:
            break
    if best is None:
        raise PlanError(
            "no candidate sequence spans >= %d structures and %d distinct families with a "
            "visual event and an UNBOXED page (role line %s is too narrow - widen the role "
            "line or raise --pages)"
            % (MIN_DISTINCT_STRUCTURES, MIN_STARTER_FAMILIES, "/".join(roles)))
    return best
    return best


def jaccard(a: list[str], b: list[str]) -> float:
    """Set overlap of two family sequences (both empty -> 1.0)."""
    sa, sb = set(a), set(b)
    union = sa | sb
    if not union:
        return 1.0
    return len(sa & sb) / len(union)


def lcs_length(a: list[str], b: list[str]) -> int:
    """Longest common subsequence length (ordered overlap), classic DP."""
    if not a or not b:
        return 0
    prev = [0] * (len(b) + 1)
    for x in a:
        cur = [0]
        for j, y in enumerate(b, 1):
            cur.append(prev[j - 1] + 1 if x == y else max(prev[j], cur[j - 1]))
        prev = cur
    return prev[-1]


def seq_overlap(a: list[str], b: list[str]) -> float:
    """Ordered overlap: LCS / length of the longer sequence (both empty -> 1.0)."""
    if not a and not b:
        return 1.0
    return lcs_length(a, b) / max(len(a), len(b))


def reskin_at(set_overlap: float, sequence_overlap: float,
              threshold: float = RESKIN_THRESHOLD) -> bool:
    """SlideSpeak's rule: a reskin iff BOTH the set and the ordered overlap clear the bar."""
    return set_overlap >= threshold and sequence_overlap >= threshold


def is_reskin(a: list[str], b: list[str], threshold: float = RESKIN_THRESHOLD) -> bool:
    return reskin_at(jaccard(a, b), seq_overlap(a, b), threshold)


def _derive_seed(seed: int, attempt: int) -> int:
    return (int(seed) * 1000003 + attempt * 7919) & 0xFFFFFFFF


def plan_sequence(pages: int | None, seed: int,
                  previous: list[list[str]] | None = None,
                  max_redraw: int = 3) -> tuple[list[str], list[str], bool]:
    """(families, roles, still_reskin). Redraws up to `max_redraw` times on a reskin."""
    roles = roles_for(pages)
    prev = [list(p) for p in (previous or []) if p]
    # AVOID_PENALTY=0 is the documented "plan memory off" switch (§2b P1-bis calibration
    # table: avoid=0 reproduces the pre-memory result). Gate the reskin reference on the
    # same weight so the two halves of the memory cannot disagree.
    if _asm_avoid_disabled():
        prev = []
    # Every family named in the recent plans is avoided, and the same set is the reskin
    # reference. Deriving it here keeps `avoid` and `previous` in lockstep, so a caller
    # cannot pass one without the other.
    avoid = frozenset(fam for seq in prev for fam in seq)
    families: list[str] = []
    for attempt in range(max_redraw + 1):
        families = plan_families(roles, _derive_seed(seed, attempt), avoid=avoid, previous=prev)
        if not any(is_reskin(families, p) for p in prev):
            return families, roles, False
    return families, roles, True


def make_plan(pages: int | None = None, seed: int | None = None) -> dict:
    """Build a plan, redraw it off a near-identical previous plan, and remember it.

    An explicit `--seed` is a pure function of that seed: the remembered plans are ignored so
    the same seed reproduces byte for byte in any cwd. Without `--seed` the seed is random and
    the previous plans are honoured, so two consecutive runs in one folder differ (the reskin
    rule). This is the only way both acceptance properties can hold at once.

    The theme is one uniform random draw (`pick_theme`); nothing about it is persisted. The
    returned dict carries `theme`, `density_rhythm` and `pages` only.
    """
    explicit_seed = seed is not None
    if seed is None:
        seed = int.from_bytes(os.urandom(4), "big")
    previous = [] if explicit_seed else read_recent_plans()
    families, roles, still_reskin = plan_sequence(pages, seed, previous)
    theme = pick_theme()
    out_pages: list[dict] = []
    for i, (role, fam) in enumerate(zip(roles, families), 1):
        perception, density, event, _structure = family_profile(fam)
        out_pages.append({"n": i, "family": fam, "role": role,
                          "perception": perception, "density": density, "visual_event": event})
    if still_reskin:
        print("warning: the plan is still a reskin after %d redraws; accepting it" % 3,
              file=sys.stderr)
    plan = {"theme": theme,
            "density_rhythm": [p["density"] for p in out_pages], "pages": out_pages}
    remember_plan(families)
    return plan


def _plan_families(entry) -> list[str] | None:
    """The valid family list inside one stored plan entry, or None."""
    families = entry.get("families") if isinstance(entry, dict) else None
    if isinstance(families, list) and families and all(isinstance(f, str) for f in families):
        return list(families)
    return None

def read_recent_plans() -> list[list[str]]:
    """Every stored plan's family sequence, newest first per key. Never raises.

    Flattens ALL keys in the `plans` dict, so a legacy multi-key file stays readable; new
    writes use a single empty-string key (`remember_plan`).
    """
    plans = read_style_state().get("plans")
    if not isinstance(plans, dict):
        return []
    out: list[list[str]] = []
    for entries in plans.values():
        if not isinstance(entries, list):
            continue
        for entry in entries:
            families = _plan_families(entry)
            if families is not None:
                out.append(families)
    return out


def remember_plan(families: list[str], keep: int = PLAN_HISTORY_DEPTH) -> None:
    """Prepend this plan to `plans[""]`, keeping the newest `keep`. Never raises.

    The depth default is `PLAN_HISTORY_DEPTH`; see its comment for why 2 was not enough
    (period-2 cycle). The dedupe keeps a repeated sequence from consuming a slot. The key is
    always the empty string - the plan cache is no longer partitioned per caller.
    """
    state = read_style_state()
    plans = state.get("plans")
    if not isinstance(plans, dict):
        plans = {}
    entries = plans.get("")
    if not isinstance(entries, list):
        entries = []
    deduped: list[dict] = []
    seen: set[tuple[str, ...]] = set()
    for entry in [{"families": list(families)}, *[e for e in entries if isinstance(e, dict)]]:
        key = tuple(entry.get("families") or ())
        if key and key not in seen:
            seen.add(key)
            deduped.append({"families": list(key)})
    plans[""] = deduped[:keep]
    state["plans"] = plans
    write_style_state(state)



def plan_main(argv: list[str] | None = None) -> int:
    """`deck.py plan` / `assemble_deck.py plan`: emit the plan JSON."""
    ap = argparse.ArgumentParser(prog="deck.py plan")
    ap.add_argument("--pages", type=int, default=None, help="page count (default %d)" % DEFAULT_PAGES)
    ap.add_argument("--out", type=Path, default=None, help="write the plan JSON here (default: stdout)")
    ap.add_argument("--seed", type=int, default=None, help="deterministic plan seed")
    args = ap.parse_args(argv)
    pages = args.pages if args.pages is not None else DEFAULT_PAGES
    if pages < 2:
        raise SystemExit("--pages must be at least 2 (a cover and a closing)")
    plan = make_plan(pages, args.seed)
    text = json.dumps(plan, ensure_ascii=False, indent=2)
    print("theme=%s pages=%d" % (plan["theme"], len(plan["pages"])), file=sys.stderr)
    if args.out is not None:
        _refuse_skill_dir(args.out)
        args.out.write_text(text + "\n", encoding="utf-8")
        print("wrote %s (%d bytes)" % (args.out, args.out.stat().st_size), file=sys.stderr)
    else:
        sys.stdout.write(text + "\n")
    return 0


def read_plan_file(path: Path) -> dict:
    """Read + validate a plan JSON written by `deck.py plan`. Fails closed on a bad file."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise SystemExit("plan file not found: %s" % path) from None
    except Exception as exc:  # noqa: BLE001 - the message is the point
        raise SystemExit("plan file %s is not valid JSON: %s" % (path, exc)) from None
    if not isinstance(data, dict) or not isinstance(data.get("pages"), list) or not data["pages"]:
        raise SystemExit("plan file %s has no non-empty 'pages' list" % path)
    for page in data["pages"]:
        if not isinstance(page, dict):
            raise SystemExit("plan file %s has a non-object page entry" % path)
        family = page.get("family")
        if not isinstance(family, str) or not family:
            raise SystemExit("plan file %s has a page with no 'family'" % path)
    return data


def _variant_attr(variant: str | None) -> str:
    """The frozen `data-variant` attribute; unset/unknown keeps the theme default."""
    if not variant:
        return ""
    if variant not in VARIANTS:
        raise SystemExit("unknown variant %r. choose one of: %s" % (variant, ", ".join(VARIANTS)))
    return ' data-variant="%s"' % variant


def build_planned_body(plan: dict, variant: str | None = None) -> str:
    """The `.deck` canvas with one planned family per page; `data-variant` is forwarded."""
    pages = plan["pages"]
    sections = "\n".join(_load_layout_section(str(p["family"]), page=i)
                         for i, p in enumerate(pages, 1))
    return f'<div class="deck"{_variant_attr(variant)}>\n{sections}\n</div>'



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
        "      python \"%s\" --out slides.html          # -> <session cwd>/slides.html\n"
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
    # The plan addresses a page by its family, so every assembled page must name exactly one:
    # drop the template's own data-family (if any) and stamp the slug we loaded.
    sec = re.sub(r'\s*data-family="[^"]*"', "", sec)
    # Only page 1 is active on load — the shipped full slide templates do the same — and runtime.js
    # re-toggles .is-active on every slide at init, so the extras only matter before the script runs.
    if page > 1:
        sec = sec.replace(" is-active", "", 1)
    return sec.replace("<section", f'<section data-page="{page}" data-family="{slug}"', 1)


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



def main() -> None:
    reconfigure_stdio()
    ap = argparse.ArgumentParser()
    ap.add_argument("--theme", default=None, help="explicit theme name (wins over the planned one)")
    ap.add_argument("--plan", type=Path, default=None, help="consume a plan.json written by `deck.py plan`")
    ap.add_argument("--variant", default=None, help="deck variant: " + " / ".join(VARIANTS))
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
    if args.list_themes:
        print("\n".join(theme_names()))
        return
    if args.list_layouts:
        print("\n".join(listed_layouts()))
        return
    # --layout is the single-page path: it never plans, so it never writes `.deck-style.json`.
    if args.layout is not None:
        theme = args.theme or pick_theme()
        why = "explicit --theme" if args.theme else "auto-picked"
        if args.out is not None:
            _refuse_skill_dir(args.out)
        # Log lines go to stderr: with no --out, stdout IS the document (a trailing note
        # would end up in the .html a caller redirected to a file).
        print(f"theme={theme} ({why})", file=sys.stderr)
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
    # Every non-layout scaffold is planned (like the host engine): an explicit --plan wins,
    # otherwise a fresh plan is drawn.
    plan = read_plan_file(args.plan) if args.plan is not None else make_plan(DEFAULT_PAGES, None)
    theme = args.theme or plan.get("theme") or pick_theme()
    why = "explicit --theme" if args.theme else "plan theme"
    if args.out is not None:
        _refuse_skill_dir(args.out)
    print(f"theme={theme} ({why})", file=sys.stderr)
    html = _page(theme, f"Slides · {theme}", build_planned_body(plan, args.variant))
    if args.out:
        args.out.write_text(html, encoding="utf-8")
        print(f"wrote {args.out} ({args.out.stat().st_size} bytes) theme={theme}", file=sys.stderr)
    else:
        sys.stdout.buffer.write(html.encode("utf-8"))


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "plan":
        raise SystemExit(plan_main(sys.argv[2:]))
    main()
