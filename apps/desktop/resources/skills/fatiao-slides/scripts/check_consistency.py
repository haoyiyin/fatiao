#!/usr/bin/env python3
"""Consistency gate for the fatiao-slides skill (issue #7 R03/R04 acceptance).

One authoritative wording per concept - the docs and the scripts are compared here so
they cannot drift again. Everything is measured from the files, nothing is hand-kept.

    scripts/check_consistency.py            # human report, exit 1 on any failure
    scripts/check_consistency.py --json     # machine-readable
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))

from runner import reconfigure_stdio  # noqa: E402

VIOLATION_MARKER = "[H1-VIOLATION]"  # asserted equal to assemble_deck.VIOLATION_MARKER below


def _module(name: str, filename: str):
    import importlib.util

    spec = importlib.util.spec_from_file_location(name, HERE / filename)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def doc_files() -> list[Path]:
    return [ROOT / "SKILL.md", *sorted((ROOT / "references").glob("*.md"))]


def check_audiences(assemble, problems: list[str]) -> int:
    valid = set(assemble.AUDIENCES)
    seen: set[str] = set()
    for doc in doc_files():
        text = doc.read_text(encoding="utf-8")
        for m in re.finditer(r"--audience\s+([A-Za-z0-9_.-]+)", text):
            seen.add(m.group(1))
    bad = sorted(t for t in seen if t not in valid and not t.startswith("<") and not t.isupper())
    if bad:
        problems.append(
            f"unknown --audience name(s) in docs: {', '.join(bad)} (valid: {', '.join(sorted(valid))})"
        )
    return len(seen)


def check_script_refs(problems: list[str]) -> int:
    refs: set[str] = set()
    for doc in doc_files():
        text = doc.read_text(encoding="utf-8")
        for m in re.finditer(r"\b(scripts/[\w.-]+\.py|deck\.(?:ps1|sh))\b", text):
            refs.add(m.group(1))
    missing = sorted(r for r in refs if not (ROOT / r).is_file())
    if missing:
        problems.append(f"docs reference missing files: {', '.join(missing)}")
    return len(refs)


def check_no_bare_python(problems: list[str]) -> int:
    """`python "..."` in the docs is the exact shape that failed on the target machine."""
    offenders: list[str] = []
    for doc in doc_files():
        for i, line in enumerate(doc.read_text(encoding="utf-8").split("\n"), 1):
            if re.search(r'\bpython3?\s+"', line):
                offenders.append(f"{doc.relative_to(ROOT)}:{i}: {line.strip()[:90]}")
    if offenders:
        problems.append("docs still call a bare python interpreter:\n    " + "\n    ".join(offenders))
    return len(offenders)


def check_hard_rules_wording(problems: list[str], skill_text: str) -> bool:
    if re.search(r"H1\s*[–-]\s*H4\b", skill_text):
        problems.append("SKILL.md still says H1-H4; the hard rules are H1-H5")
        return False
    if "H1" not in skill_text or "H5" not in skill_text:
        problems.append("SKILL.md no longer names H1/H5")
        return False
    return True


def check_stats_numbers(assemble, problems: list[str], skill_text: str) -> int:
    stats = assemble.stats()
    missing = [f"{k}={v}" for k, v in stats.items() if str(v) not in skill_text]
    if missing:
        problems.append(
            "SKILL.md does not quote the measured catalog numbers: " + ", ".join(missing)
        )
    return len(stats)


def check_templates_lint(problems: list[str]) -> tuple[int, int]:
    """Every listed single-page template must pass lint (issue #7: stat-highlight was broken)."""
    assemble = _module("fatiao_assemble_consistency", "assemble_deck.py")
    listed = assemble.listed_layouts()
    templates = [ROOT / "templates" / "single-page" / f"{s}.html" for s in listed]
    missing = [t for t in templates if not t.is_file()]
    if missing:
        problems.append("listed layouts without a file: " + ", ".join(t.name for t in missing))
    proc = subprocess.run(
        [sys.executable, str(HERE / "lint-deck.py"), *[str(t) for t in templates]],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        failing = [line for line in proc.stdout.split("\n") if line.startswith("FAIL")]
        problems.append("listed single-page templates must pass lint:\n    " + "\n    ".join(failing))
    return len(listed), len(templates)


def check_full_decks_lint(problems: list[str]) -> tuple[int, int]:
    """Marked-violation accounting for the full-deck catalog examples (issue #7 R03⑤).

    A file may only fail lint when it carries the `[H1-VIOLATION]` marker, and a marker
    must not rot: every marked file has to actually fail.
    """
    marked_ok = 0
    unmarked_fail = 0
    for index in sorted((ROOT / "templates" / "full-decks").glob("*/index.html")):
        text = index.read_text(encoding="utf-8")
        marked = VIOLATION_MARKER in text
        proc = subprocess.run(
            [sys.executable, str(HERE / "lint-deck.py"), str(index)],
            capture_output=True,
            text=True,
        )
        failed = proc.returncode != 0
        if marked and failed:
            marked_ok += 1
        elif marked and not failed:
            problems.append(f"stale {VIOLATION_MARKER} marker: {index.relative_to(ROOT)} now passes lint")
        elif failed:
            unmarked_fail += 1
            problems.append(
                f"unmarked template fails lint: {index.relative_to(ROOT)} "
                f"(mark it {VIOLATION_MARKER} or fix the violation)"
            )
    return marked_ok, unmarked_fail


def check_wrappers(problems: list[str]) -> int:
    ok = 0
    for name in ("deck.ps1", "deck.sh"):
        path = ROOT / name
        if not path.is_file():
            problems.append(f"missing launcher {name}")
            continue
        text = path.read_text(encoding="utf-8")
        for needle in ("knowledge", "deck.py"):
            if needle not in text:
                problems.append(f"{name} does not resolve the Fatiao runtime ({needle} missing)")
                break
        else:
            ok += 1
    return ok


def main() -> int:
    reconfigure_stdio()
    ap = argparse.ArgumentParser(description="fatiao-slides docs/scripts consistency gate")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    assemble = _module("fatiao_assemble_consistency_main", "assemble_deck.py")
    skill_text = (ROOT / "SKILL.md").read_text(encoding="utf-8")
    problems: list[str] = []
    details = {
        "audience_names": check_audiences(assemble, problems),
        "script_refs": check_script_refs(problems),
        "bare_python": check_no_bare_python(problems),
        "hard_rules_wording": check_hard_rules_wording(problems, skill_text),
        "stats_numbers": check_stats_numbers(assemble, problems, skill_text),
        "wrappers": check_wrappers(problems),
    }
    listed, templates = check_templates_lint(problems)
    details["templates_listed"] = listed
    details["templates_linted"] = templates
    marked, unmarked = check_full_decks_lint(problems)
    details["full_decks_marked_violating"] = marked
    details["full_decks_unmarked_failing"] = unmarked
    if getattr(assemble, "VIOLATION_MARKER", None) != VIOLATION_MARKER:
        problems.append("assemble_deck.VIOLATION_MARKER and check_consistency.VIOLATION_MARKER diverged")

    if args.json:
        print(json.dumps({"ok": not problems, "details": details, "problems": problems}, ensure_ascii=False, indent=2))
    else:
        for key, value in details.items():
            print(f"{key}={value}")
        if problems:
            print("--- problems ---")
            for p in problems:
                print(f"FAIL {p}")
        print("consistency: " + ("PASS" if not problems else f"{len(problems)} problem(s)"))
    return 1 if problems else 0


if __name__ == "__main__":
    raise SystemExit(main())
