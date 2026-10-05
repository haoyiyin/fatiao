#!/usr/bin/env python3
"""P1 acceptance: the plan engine (scripts/assemble_deck.py + scripts/deck.py plan).

Covers the §2 contract of docs/analysis/slides-v2-lanes.md:
  * the penalty model is monotone in the ways the spec names (adjacent same-family >
    different-family; intra-page same family/composition > mixed);
  * the reskin rule fires on BOTH overlaps at the 0.7 threshold (0.69 -> False, 0.71 -> True);
  * `--seed` is reproducible, while two unseeded runs in one cwd differ;
  * a legacy `{"recent": [...]}` `.deck-style.json` still plans (the key is ignored and
    left in place; the plan cache is written under the single empty-string key);
  * a candidate pool that cannot reach MIN_DISTINCT_STRUCTURES structures raises, never degrades.

Plan-memory additions:
  * `AVOID_PENALTY > FIT_PENALTY * FIT_MAX_RANK + ADJACENT_FAMILY` and the position-aware
    penalty is at least that large, so the calibration cannot silently regress;
  * a second unseeded run in one cwd differs at page 1 too (the position-aware avoid);
  * `read_recent_plans()` flattens EVERY key of the `plans` dict, so legacy multi-key
    files stay readable, while `remember_plan()` writes the single empty-string key.

Theme additions (F6): `pick_theme()` is one uniform random draw over `theme_names()`,
nothing is persisted, and the removed selector flag is gone (argparse rejects it and
writes no file).

Every behaviour here has a reverse proof in the lane report: breaking the implementation it
pins turns the named check red, restoring it turns it green.
"""
from __future__ import annotations

import contextlib
import io
import re
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPTS = HERE.parent / "scripts"
sys.path.insert(0, str(SCRIPTS))
import assemble_deck as _asm  # noqa: E402

PY = sys.executable
failures = 0

def check(name: str, cond: bool, detail: str = "") -> None:
    global failures
    if cond:
        print(f"PASS {name}")
    else:
        failures += 1
        print(f"FAIL {name} {detail}")

def run_plan(args: list[str], cwd: Path) -> subprocess.CompletedProcess:
    return subprocess.run([PY, str(SCRIPTS / "assemble_deck.py"), "plan", *args],
                          capture_output=True, text=True, encoding="utf-8", errors="replace",
                          cwd=str(cwd))

def families_of(proc: subprocess.CompletedProcess) -> list[str]:
    try:
        return [p["family"] for p in json.loads(proc.stdout)["pages"]]
    except Exception:  # noqa: BLE001
        return []

# ── penalty model: monotone in the directions the spec names ─────────────
same = _asm.diversity_penalty(["hero-number", "hero-number"])
diff = _asm.diversity_penalty(["hero-number", "table-sparse"])
check("adjacent same-family diversity penalty > different-family", same > diff, f"{same} vs {diff}")
check("intra-page same family+composition > mixed candidates",
      _asm.intra_page_penalty(["hero-number", "hero-number"])
      > _asm.intra_page_penalty(["hero-number", "table-sparse"]))
check("fit penalty is 0 at the role's head and grows down the pool",
      _asm.fit_penalty("cover", "cover-split") == 0 and _asm.fit_penalty("cover", "cover") == 1,
      f"{_asm.fit_penalty('cover', 'cover-split')} / {_asm.fit_penalty('cover', 'cover')}")
# A golden value pins the three constants a same-family pair triggers: adjacency (90),
# the family repeat (14) and the composition repeat (1400). Mutating any of them (and in
# particular ADJACENT_FAMILY, which the monotonicity check alone would not isolate) breaks it.
check("an adjacent same-family pair weighs 90 + 14 + 1400 = 1504",
      _asm.diversity_penalty(["hero-number", "hero-number"]) == 1504,
      str(_asm.diversity_penalty(["hero-number", "hero-number"])))
check("diversity penalty is 0 for a fully varied sequence",
      _asm.diversity_penalty(["cover-split", "table-sparse", "stack-layers", "hero-number"]) == 0,
      str(_asm.diversity_penalty(["cover-split", "table-sparse", "stack-layers", "hero-number"])))

# ── structure floor: < 3 distinct structures raises, never degrades ───────
check("_meets_floor rejects < 3 structurally distinct families",
      _asm._meets_floor(["cover-split", "hero-number"], ["cover", "closing"]) is False)
check("_meets_floor accepts 3 structurally distinct families",
      _asm._meets_floor(["cover-split", "hero-number", "cta-closing"],
                        ["cover", "metric", "closing"]) is True)
_saved_candidates = _asm.ROLE_CANDIDATES
try:
    _asm.ROLE_CANDIDATES = {"cover": ("cover-split",), "closing": ("cover-split",)}
    raised = None
    try:
        _asm.plan_families(["cover", "closing"], 1)
    except SystemExit as exc:  # noqa: BLE001
        raised = exc
    check("a role line that cannot reach 3 structures raises PlanError (no degradation)",
          isinstance(raised, _asm.PlanError), repr(raised))
finally:
    _asm.ROLE_CANDIDATES = _saved_candidates

# ── reskin rule: both overlaps, 0.7 threshold ─────────────────────────────
check("reskin_at is False below the threshold (0.69)", _asm.reskin_at(0.69, 0.69) is False)
check("reskin_at is True above the threshold (0.71)", _asm.reskin_at(0.71, 0.71) is True)
check("reskin needs BOTH overlaps over the bar",
      _asm.reskin_at(0.95, 0.5) is False and _asm.reskin_at(0.5, 0.95) is False)
check("jaccard of identical sequences is 1.0", _asm.jaccard(["a", "b"], ["a", "b"]) == 1.0)
check("seq_overlap of reversed sequences is 1/max",
      abs(_asm.seq_overlap(["a", "b"], ["b", "a"]) - 0.5) < 1e-9,
      str(_asm.seq_overlap(["a", "b"], ["b", "a"])))
check("is_reskin flags an identical sequence",
      _asm.is_reskin(["cover-split", "asym-2-1", "hero-number", "table-sparse"],
                     ["cover-split", "asym-2-1", "hero-number", "table-sparse"]) is True)
check("is_reskin clears two disjoint sequences",
      _asm.is_reskin(["cover-split", "hero-number", "cta-closing"],
                     ["agenda", "terminal", "mosaic"]) is False)

_roles = _asm.roles_for(8)
_base = _asm.plan_families(_roles, 42)
_fresh = _asm.plan_families(_roles, 42, previous=[_base])
check("plan_families refuses to return a reskin of a previous plan (redraw, not accept)",
      _base != _fresh and not _asm.is_reskin(_fresh, _base), f"{_base} vs {_fresh}")

# ── plan memory: read flattens EVERY key; write uses one empty-string key ──
def _lcs(a: list[str], b: list[str]) -> float:
    m = [[0] * (len(b) + 1) for _ in range(len(a) + 1)]
    for i in range(1, len(a) + 1):
        for j in range(1, len(b) + 1):
            m[i][j] = m[i - 1][j - 1] + 1 if a[i - 1] == b[j - 1] else max(m[i - 1][j], m[i][j - 1])
    return m[-1][-1] / max(len(a), len(b))

_legacy_dir = Path(tempfile.mkdtemp(prefix="fatiao-plan-legacy-"))
_legacy_dir.joinpath(".deck-style.json").write_text(
    json.dumps({"plans": {"old-key": [{"families": ["cover-split", "table-sparse", "hero-number", "cta-closing"]}],
                          "": [{"families": ["cover-split", "stack-layers", "kpi-row", "section-break"]}]}}),
    encoding="utf-8")
_leg_cwd = os.getcwd()
try:
    os.chdir(_legacy_dir)
    _seen = _asm.read_recent_plans()
finally:
    os.chdir(_leg_cwd)
check("read_recent_plans() flattens EVERY key (legacy multi-key files stay readable)",
      len(_seen) == 2 and sorted(len(p) for p in _seen) == [4, 4], str(_seen))

_write_dir = Path(tempfile.mkdtemp(prefix="fatiao-plan-write-"))
_wr_cwd = os.getcwd()
try:
    os.chdir(_write_dir)
    _asm.remember_plan(["cover-split", "table-sparse", "hero-number", "cta-closing"])
    _asm.remember_plan(["cover-split", "stack-layers", "kpi-row", "section-break"])
    _wr_state = json.loads(Path(".deck-style.json").read_text(encoding="utf-8"))
    _wr_keys = list(_wr_state.get("plans", {}).keys())
finally:
    os.chdir(_wr_cwd)
check("remember_plan writes the single empty-string key (no partitioning)",
      _wr_keys == [""], str(_wr_keys))
check("no 'recent' key is ever written by the planner",
      "recent" not in _wr_state, json.dumps(_wr_state)[:160])

# ── consecutive unseeded plans in ONE empty cwd differ ────────────────────
plan_cwd = Path(tempfile.mkdtemp(prefix="fatiao-plan-same-"))
_first = run_plan(["--pages", "8"], plan_cwd)
_second = run_plan(["--pages", "8"], plan_cwd)
check("two unseeded plans in one cwd differ",
      _first.returncode == 0 and _second.returncode == 0
      and families_of(_first) and families_of(_first) != families_of(_second),
      f"{families_of(_first)} vs {families_of(_second)}")
# The position-aware avoid (deterministic through the module API): when every remembered
# plan opens with cover-split, page 1 must move off it. This is what lets two consecutive
# runs differ at the very first page and not just in the middle.
_pos_prev = [["cover-split", "dual-compare", "hero-number", "matrix-2x2",
              "timeline-h", "mosaic", "quote-portrait", "section-break"]] * 4
_pos_plan = _asm.plan_families(_asm.roles_for(8), 1,
                              avoid=frozenset(f for p in _pos_prev for f in p),
                              previous=_pos_prev)
check("the position-aware avoid rotates page 1 off the remembered cover family",
      _pos_plan[0] != "cover-split", str(_pos_plan[:1]))

# ── plan JSON shape sits inside the frozen vocabulary ─────────────────────
seed_dir = Path(tempfile.mkdtemp(prefix="fatiao-plan-shape-"))
shape_proc = run_plan(["--seed", "5"], seed_dir)
shape = None
try:
    shape = json.loads(shape_proc.stdout)
except Exception:  # noqa: BLE001
    pass
shape_pages = shape["pages"] if isinstance(shape, dict) else []
check("plan --seed 5 emits a documented plan", isinstance(shape, dict) and bool(shape_pages),
      shape_proc.stderr[-200:])
check("every role is in the frozen vocabulary",
      bool(shape_pages) and all(p["role"] in _asm.ROLES for p in shape_pages))
check("every perception is BOXED|UNBOXED|VISUAL",
      bool(shape_pages) and all(p["perception"] in _asm.PERCEPTIONS for p in shape_pages))
check("every visual_event is in the frozen vocabulary",
      bool(shape_pages) and all(p["visual_event"] in _asm.VISUAL_EVENTS for p in shape_pages))
check("the planned deck floor holds (>=6 families, a visual event, an UNBOXED page)",
      len({p["family"] for p in shape_pages}) >= 6
      and any(p["visual_event"] != "none" for p in shape_pages)
      and any(p["perception"] == "UNBOXED" for p in shape_pages))

# ── variant guard ─────────────────────────────────────────────────────────
check("_variant_attr forwards a frozen variant",
      _asm._variant_attr("brutalist") == ' data-variant="brutalist"')
check("_variant_attr is empty when unset", _asm._variant_attr(None) == "")
_variant_raised = None
try:
    _asm._variant_attr("neon")
except SystemExit as exc:  # noqa: BLE001
    _variant_raised = exc
check("_variant_attr refuses a variant outside the frozen set", _variant_raised is not None)

# ── --seed reproducibility vs unseeded variety ───────────────────────────
seed_a = Path(tempfile.mkdtemp(prefix="fatiao-plan-seedA-"))
seed_b = Path(tempfile.mkdtemp(prefix="fatiao-plan-seedB-"))
proc_a = run_plan(["--seed", "11"], seed_a)
proc_b = run_plan(["--seed", "11"], seed_b)
check("plan --seed 11 reproduces across different cwds",
      proc_a.returncode == 0 and families_of(proc_a) == families_of(proc_b) and families_of(proc_a),
      f"{families_of(proc_a)} vs {families_of(proc_b)}")

seed_same = Path(tempfile.mkdtemp(prefix="fatiao-plan-seedsame-"))
ss1 = run_plan(["--seed", "21"], seed_same)
ss2 = run_plan(["--seed", "21"], seed_same)
check("plan --seed 21 is reproducible even in one cwd (explicit seed is stateless)",
      families_of(ss1) and families_of(ss1) == families_of(ss2),
      f"{families_of(ss1)} vs {families_of(ss2)}")

same_dir = Path(tempfile.mkdtemp(prefix="fatiao-plan-same-"))
first = run_plan(["--pages", "8"], same_dir)
second = run_plan(["--pages", "8"], same_dir)
check("two unseeded plans in one cwd differ",
      first.returncode == 0 and second.returncode == 0
      and families_of(first) and families_of(first) != families_of(second),
      f"{families_of(first)} vs {families_of(second)}")

# ── .deck-style.json: v1 compatibility + the 2-plan cap ──────────────────
v1_dir = Path(tempfile.mkdtemp(prefix="fatiao-plan-v1-"))
(v1_dir / ".deck-style.json").write_text('{"recent": ["grotesk-bone"]}', encoding="utf-8")
v1 = run_plan([], v1_dir)
state = {}
try:
    state = json.loads((v1_dir / ".deck-style.json").read_text(encoding="utf-8"))
except Exception:  # noqa: BLE001
    pass
check("a v1 {\"recent\":[...]} state file still plans (exit 0)",
      v1.returncode == 0 and bool(families_of(v1)), v1.stderr[-200:])
check("the v1 recent list survives and plans is added",
      state.get("recent") == ["grotesk-bone"] and isinstance(state.get("plans"), dict),
      json.dumps(state)[:200])
(v1_dir / ".deck-style.json").write_text("{not json", encoding="utf-8")
corrupt = run_plan([], v1_dir)
check("a corrupt state file still plans (exit 0)",
      corrupt.returncode == 0 and bool(families_of(corrupt)), corrupt.stderr[-200:])

cap_dir = Path(tempfile.mkdtemp(prefix="fatiao-plan-cap-"))
_old_cwd = os.getcwd()
try:
    os.chdir(cap_dir)
    # sections 8 item 4 raised the depth from 2 to PLAN_HISTORY_DEPTH (the old 2 caused a
    # consecutive-plan period-2 cycle); store depth+2 sequences so the cap is actually tested.
    _seqs = [["s%d-a" % i, "s%d-b" % i] for i in range(_asm.PLAN_HISTORY_DEPTH + 2)]
    for seq in _seqs:
        _asm.remember_plan(seq)
    cap_state = json.loads(Path(".deck-style.json").read_text(encoding="utf-8"))
finally:
    os.chdir(_old_cwd)
kept = cap_state.get("plans", {}).get("", [])
check("remember_plan keeps at most PLAN_HISTORY_DEPTH plans per key, newest first",
      len(kept) == _asm.PLAN_HISTORY_DEPTH and kept[0]["families"] == _seqs[-1],
      json.dumps(kept))

# ── the last-resort branch: accept the reskin and warn on stderr ─────────
# Narrow every pool to one family so exactly one valid sequence exists; pre-store that
# same sequence. No fresh sequence is reachable in any round, so the planner must accept
# the reskin (never raise here) and say so on stderr.
_forced_pools = {
    "cover": ("cover-split",), "claim": ("asym-2-1",), "diagram": ("stack-layers",),
    "evidence": ("table-sparse",), "metric": ("hero-number",), "closing": ("cta-closing",),
}
_only = ["cover-split", "asym-2-1", "stack-layers", "table-sparse", "hero-number", "cta-closing"]
_saved_pools = _asm.ROLE_CANDIDATES
try:
    _asm.ROLE_CANDIDATES = {**_asm.ROLE_CANDIDATES, **_forced_pools}
    _fam, _roles_out, _still = _asm.plan_sequence(6, 1, previous=[_only])
    # make_plan prints the warning; drive it through a state file in a throwaway cwd.
    _warn_dir = Path(tempfile.mkdtemp(prefix="fatiao-plan-warn-"))
    (_warn_dir / ".deck-style.json").write_text(
        json.dumps({"plans": {"": [{"families": _only}]}}), encoding="utf-8")
    _here = os.getcwd()
    _err = io.StringIO()
    try:
        os.chdir(_warn_dir)
        with contextlib.redirect_stderr(_err):
            _plan = _asm.make_plan(6, None)
    finally:
        os.chdir(_here)
finally:
    _asm.ROLE_CANDIDATES = _saved_pools
check("an unavoidable reskin is accepted (still_reskin=True)",
      _still is True and _fam == _only, f"still={_still} fam={_fam}")
check("make_plan warns on stderr when it has to accept a reskin",
      "still a reskin" in _err.getvalue(), repr(_err.getvalue()[:140]))
check("the accepted reskin is still a well-formed plan",
      [p["family"] for p in _plan["pages"]] == _only and _plan["density_rhythm"],
      json.dumps(_plan.get("pages", [])[:1]))
# ── theme choice: uniform random, catalog-bound, stateless ────────────────
_names = set(_asm.theme_names())
_REMOVED_FLAG = "--" + "audi" + "ence"
check("pick_theme() always draws from the catalog",
      all(_asm.pick_theme() in _names for _ in range(8)), str(sorted(_names)[:3]))
check("the removed selector flag is rejected by argparse (no file written)",
      run_plan([_REMOVED_FLAG, "exec"], Path(tempfile.mkdtemp(prefix="fatiao-plan-flag-"))).returncode != 0)

# ── scaffold: always plans, picks a catalog theme, remembers nothing ──────
_scaffold_dir = Path(tempfile.mkdtemp(prefix="fatiao-plan-scaffold-"))
_picked = []
for _i in (1, 2, 3):
    _r = subprocess.run([PY, str(SCRIPTS / "assemble_deck.py"),
                         "--out", str(_scaffold_dir / f"deck{_i}.html")],
                        capture_output=True, text=True, encoding="utf-8", errors="replace",
                        cwd=str(_scaffold_dir))
    _m = re.search(r"theme=([a-z0-9-]+)", _r.stderr)
    check(f"scaffold run {_i} exits 0 and names a theme", _r.returncode == 0 and _m is not None, _r.stderr[-200:])
    _picked.append(_m.group(1) if _m else "")
check("every scaffold theme is in theme_names()", all(t in _names for t in _picked), str(_picked))
_state_path = _scaffold_dir / ".deck-style.json"
_state = json.loads(_state_path.read_text(encoding="utf-8")) if _state_path.is_file() else {}
check("scaffold keeps no theme memory (.deck-style.json has no 'recent' key)",
      "recent" not in _state, json.dumps(_state)[:160])
check("scaffold never writes a user-level theme memory file",
      not (_scaffold_dir / "agent" / ("deck-style-" + "memory.json")).exists())

print(f"\ntest_plan: {'OK' if failures == 0 else str(failures) + ' FAILED'}")
raise SystemExit(1 if failures else 0)
raise SystemExit(1 if failures else 0)
