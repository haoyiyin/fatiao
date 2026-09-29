#!/usr/bin/env python3
"""Single entry point for the fatiao-slides skill (issue #7 R04).

One tool call per action, one action per tool call. The old shape spread one
generation over ~15 shell invocations (`assemble_deck.py` + `lint-deck.py` +
`inline_images.py` + reads/edits), and on the target machine a burst of parallel
calls hit the auto-approval 8s timeout as a batch — every call rejected, which is
how a real session ended up hand-writing HTML instead of using the scripts.

Subcommands

    doctor                     interpreter + capability probe (exit 0 when core is ok)
    stats                      catalog counts the docs quote
    themes                     theme names, sorted
    layouts                    composition families first, then the other layouts
    scaffold --audience K      starter deck  (--theme / --layout / --out)
    slots --title ...          three cover previews, copy already filled
    lint FILE... [--json]      H1-H5 gate (--fix-plan for a repair list)
    inline FILE                inline local <img> as data URLs
    check FILE...              lint + "every local image is inlined" gate

Every subcommand that writes a file prints `wrote <path> (<bytes>)` afterwards,
so the on-disk state is always the recovery point.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import re
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))

from runner import candidate_report, probe_capabilities, reconfigure_stdio  # noqa: E402

IMG_RE = re.compile(r"<img\b[^>]*>", re.I)
SRC_RE = re.compile(r"""\bsrc\s*=\s*(?P<q>["'])(?P<target>[^"']+)(?P=q)""", re.I)


def _module(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, HERE / filename)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def _assemble():
    return _module("fatiao_assemble", "assemble_deck.py")


def _forward(script: str, rest: list[str]) -> int:
    """Run a sibling script under the same interpreter; its exit code is ours."""
    return subprocess.call([sys.executable, str(HERE / script), *rest])


def cmd_doctor(_args: argparse.Namespace) -> int:
    info = probe_capabilities()
    print(f"python={info['python']}")
    print(f"version={info['version']}")
    print(f"python-pptx={info['python_pptx'] or 'MISSING'}")
    print(f"libreoffice={info['libreoffice'] or 'MISSING'}")
    print("capabilities:")
    print("  scaffold / slots / lint / check / inline: ok (stdlib only, always available)")
    if info["python_pptx"]:
        print(f"  pptx_read / pptx_edit: ok (python-pptx {info['python_pptx']})")
    else:
        print("  pptx_read / pptx_edit: MISSING python-pptx (only needed to read/edit an existing .pptx)")
    if info["libreoffice"]:
        print(f"  pptx_render: ok ({info['libreoffice']})")
    else:
        print("  pptx_render: MISSING LibreOffice (fallback: export from the app's slides editor)")
    print("interpreter candidates:" if not info["python"] else "candidate paths:")
    print(candidate_report())
    return 0


def cmd_stats(_args: argparse.Namespace) -> int:
    for key, value in _assemble().stats().items():
        print(f"{key}={value}")
    return 0


def cmd_themes(_args: argparse.Namespace) -> int:
    print("\n".join(_assemble().theme_names()))
    return 0


def cmd_layouts(_args: argparse.Namespace) -> int:
    print("\n".join(_assemble().listed_layouts()))
    return 0


def cmd_scaffold(args: argparse.Namespace) -> int:
    rest: list[str] = []
    if args.theme:
        rest += ["--theme", args.theme]
    if args.audience:
        rest += ["--audience", args.audience]
    if args.layout:
        rest += ["--layout", args.layout]
    if args.out:
        rest += ["--out", str(args.out)]
    return _forward("assemble_deck.py", rest)


def cmd_slots(args: argparse.Namespace) -> int:
    if args.check_copy:
        return _forward("assemble_deck.py", ["--check-copy", *[str(p) for p in args.check_copy]])
    rest = ["--style-slots", str(args.out)]
    if args.audience:
        rest += ["--audience", args.audience]
    if args.theme:
        rest += ["--theme", args.theme]
    for flag, value in (("--title", args.title), ("--subtitle", args.subtitle),
                        ("--author", args.author), ("--date", args.date), ("--kicker", args.kicker)):
        if value:
            rest += [flag, value]
    return _forward("assemble_deck.py", rest)


def cmd_lint(args: argparse.Namespace) -> int:
    return _forward("lint-deck.py", list(args.rest))


def cmd_inline(args: argparse.Namespace) -> int:
    return _forward("inline_images.py", list(args.rest))


def check_images(paths: list[str]) -> list[str]:
    """Every local image must already travel inside the file (issue #7 R16).

    Lint only forbids http(s) sources, so an un-inlined `assets/shot.png` passed every
    gate and shipped a self-contained deck with a broken image - the hardest failure to
    diagnose on the target machine.
    """
    problems: list[str] = []
    for raw in paths:
        path = Path(raw)
        if not path.is_file():
            problems.append(f"{path}: not a file")
            continue
        html = path.read_text(encoding="utf-8")
        total = 0
        for tag in IMG_RE.finditer(html):
            m = SRC_RE.search(tag.group(0))
            if not m:
                continue
            target = m.group("target")
            if target.startswith("data:"):
                total += len(target)
                continue
            if target.startswith(("http://", "https://")):
                continue  # H2 already fails this
            if target in ("", "…", "#") or target.startswith("{{{"):
                continue  # template placeholder, not an image the author promised to ship
            line = html.count("\n", 0, tag.start()) + 1
            problems.append(
                f"{path}:{line}: <img src=\"{target}\"> is not inlined - run: deck.py inline {path}"
            )
        if total > 24 * 1024 * 1024:
            problems.append(f"{path}: inlined images exceed the 24MB document budget")
    return problems


def cmd_check(args: argparse.Namespace) -> int:
    rest = list(args.rest)
    lint_code = _forward("lint-deck.py", rest)
    files = [a for a in rest if not a.startswith("-")]
    problems = check_images(files)
    for p in problems:
        print(f"FAIL {p}", file=sys.stderr)
    print("image gate: " + ("PASS" if not problems else f"{len(problems)} problem(s)"), file=sys.stderr)
    return 1 if (lint_code or problems) else 0


def main() -> None:
    reconfigure_stdio()
    ap = argparse.ArgumentParser(prog="deck.py", description="fatiao-slides entry point")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("doctor")
    sub.add_parser("stats")
    sub.add_parser("themes")
    sub.add_parser("layouts")
    p_sc = sub.add_parser("scaffold")
    p_sc.add_argument("--theme")
    p_sc.add_argument("--audience")
    p_sc.add_argument("--layout")
    p_sc.add_argument("--out", type=Path)
    p_sl = sub.add_parser("slots")
    p_sl.add_argument("--audience")
    p_sl.add_argument("--theme")
    p_sl.add_argument("--title")
    p_sl.add_argument("--subtitle")
    p_sl.add_argument("--author")
    p_sl.add_argument("--date")
    p_sl.add_argument("--kicker")
    p_sl.add_argument("--out", type=Path, default=Path("preview"))
    p_sl.add_argument("--check-copy", nargs="+", type=Path, metavar="FILE")
    p_li = sub.add_parser("lint")
    p_li.add_argument("rest", nargs=argparse.REMAINDER)
    p_in = sub.add_parser("inline")
    p_in.add_argument("rest", nargs=argparse.REMAINDER)
    p_ck = sub.add_parser("check")
    p_ck.add_argument("rest", nargs=argparse.REMAINDER)
    args = ap.parse_args()
    handler = {
        "doctor": cmd_doctor, "stats": cmd_stats, "themes": cmd_themes, "layouts": cmd_layouts,
        "scaffold": cmd_scaffold, "slots": cmd_slots, "lint": cmd_lint, "inline": cmd_inline,
        "check": cmd_check,
    }[args.cmd]
    raise SystemExit(handler(args))


if __name__ == "__main__":
    main()
