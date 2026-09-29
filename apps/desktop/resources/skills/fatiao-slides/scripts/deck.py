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
    fit ...                    slot contracts: list / report / validate (slotfit.py)
    lint FILE... [--json]      H1-H7 gate (--fix-plan for a repair list)
    inline FILE                inline local <img> as data URLs
    check FILE...              lint + "every local image is inlined" gate
    review ...                 render / record / finalize delivery gate (review.py)
    emit [json] FILE           HTML -> block JSON (deckjson.py; --measured / --out)
    render --from-json F       block JSON -> HTML (deckjson.py)

`fit`, `review`, `emit`, `render`, `lint`, `inline` and `check` forward to their sibling
module under the same interpreter, so the delivery flow (`scaffold -> author -> lint ->
render -> record -> finalize -> artifact.import`) still costs one tool call per step - see
references/slots.md and references/review.md. They are dispatched before argparse, so a
flags-first call (`deck.py lint --json FILE`, `deck.py check --limit 5 FILE`) reaches the
sibling unchanged.

Every subcommand that writes a file prints `wrote <path> (<bytes>)` afterwards,
so the on-disk state is always the recovery point.
"""

from __future__ import annotations

import argparse
import html as html_mod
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

# Attribute values may contain `>` (`<img alt="Growth > Churn" src="shot.png">`); a
# plain `[^>]*` stops at the first `>`, skips the whole tag and let an un-inlined
# image pass the R16 gate. Quote-aware, and `src` may be unquoted (fail-closed).
IMG_RE = re.compile(r"<img\b(?:[^>\"']|\"[^\"]*\"|'[^']*')*>", re.I)
SRC_RE = re.compile(r"""\bsrc\s*=\s*(?:["'](?P<quoted>[^"']*)["']|(?P<bare>[^\s>"']+))""", re.I)
ALT_RE = re.compile(r"\balt\s*=", re.I)
IMG_MAX_BYTES = 4 * 1024 * 1024
DOC_MAX_BYTES = 24 * 1024 * 1024

def _src_target(tag: str) -> str | None:
    m = SRC_RE.search(tag)
    if not m:
        return None
    return m.group("quoted") if m.group("quoted") is not None else m.group("bare")

def _data_url_bytes(target: str) -> int:
    """Decoded byte size of a data: URL (base64 payload is 3/4 of its length)."""
    head, _, payload = target.partition(",")
    if ";base64" in head.lower():
        return len(payload.rstrip("=")) * 3 // 4
    return len(payload)  # percent-encoded: the source length is the budget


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


def _run_assemble_escaped(rest: list[str]) -> int:
    """Run assemble_deck's CLI in-process with the title escaped for `<title>`.

    `slots` is the only deck.py path that feeds user copy into assemble_deck._page,
    which writes the title raw - `--title '</title><script>…'` escaped the element.
    Escape at this boundary instead of editing the sibling file;
    html.escape(html.unescape(x)) is idempotent, so this stays correct if
    assemble_deck starts escaping too.
    """
    asm = _assemble()
    original = asm._page

    def safe_page(theme: str, title: str, body: str) -> str:
        return original(theme, html_mod.escape(html_mod.unescape(title), quote=False), body)

    asm._page = safe_page
    saved = sys.argv
    try:
        sys.argv = ["assemble_deck.py", *rest]
        asm.main()
    except SystemExit as exc:
        code = exc.code
        if isinstance(code, str):
            print(code, file=sys.stderr)
            return 1
        return code if isinstance(code, int) else (0 if code is None else 1)
    finally:
        asm._page = original
        sys.argv = saved
    return 0

def cmd_slots(args: argparse.Namespace) -> int:
    if args.check_copy:
        return _forward("assemble_deck.py", ["--check-copy", *[str(p) for p in args.check_copy]])
    if args.theme:
        print(
            "deck.py slots: --theme is not supported - the three slots come from the rotation "
            "(that is the point of the preview).\n"
            "  To honour a theme the user named, run: deck.py scaffold --theme <name> "
            "--layout cover-split --out cover-1.html (then deck.py slots --out preview/ for the rest).",
            file=sys.stderr,
        )
        return 2
    rest = ["--style-slots", str(args.out)]
    if args.audience:
        rest += ["--audience", args.audience]
    for flag, value in (("--title", args.title), ("--subtitle", args.subtitle),
                        ("--author", args.author), ("--date", args.date), ("--kicker", args.kicker)):
        if value:
            rest += [flag, value]
    return _run_assemble_escaped(rest)


# lint-deck.py's value-taking flags; `check` forwards everything to the linter but must
# not mistake a flag value (`--limit 5`) for an input path of its own image gate.
LINT_VALUE_FLAGS = ("--limit",)

def _lint_input_files(rest: list[str]) -> list[str]:
    """The input paths in a lint/check argument list (skips flags and their values)."""
    files: list[str] = []
    i = 0
    while i < len(rest):
        arg = rest[i]
        if arg == "--":
            files.extend(rest[i + 1:])
            break
        if arg in LINT_VALUE_FLAGS:  # `--limit 5`
            i += 2
            continue
        if arg.startswith("-"):  # `--json`, `--fix-plan`, `--limit=5`
            i += 1
            continue
        files.append(arg)
        i += 1
    return files

def _run_check(rest: list[str]) -> int:
    lint_code = _forward("lint-deck.py", rest)
    problems = check_images(_lint_input_files(rest))
    for p in problems:
        print(f"FAIL {p}", file=sys.stderr)
    print("image gate: " + ("PASS" if not problems else f"{len(problems)} problem(s)"), file=sys.stderr)
    return 1 if (lint_code or problems) else 0


def check_images(paths: list[str]) -> list[str]:
    """Every local image must already travel inside the file (issue #7 R16).

    Lint only forbids http(s) sources, so an un-inlined `assets/shot.png` passed every
    gate and shipped a self-contained deck with a broken image - the hardest failure to
    diagnose on the target machine. R16 also requires every `<img>` to carry an `alt`,
    each image to stay inside the 4MB budget and the document inside 24MB.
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
            full = tag.group(0)
            line = html.count("\n", 0, tag.start()) + 1
            target = _src_target(full)
            # A bare `<img>` in a CSS/JS comment is prose, not an image; a placeholder
            # (`src="…"`, `{{…}}`) is not shipped either. Only real references are gated.
            placeholder = target is None or target in ("", "…", "#") or target.startswith("{{{")
            if not placeholder and not ALT_RE.search(full):
                problems.append(f"{path}:{line}: <img> has no alt attribute")
            if target is None:
                continue
            if target.startswith("data:"):
                size = _data_url_bytes(target)
                total += size
                if size > IMG_MAX_BYTES:
                    problems.append(
                        f"{path}:{line}: <img> decodes to {size / (1024 * 1024):.1f}MB - over the "
                        f"{IMG_MAX_BYTES // (1024 * 1024)}MB per-image budget; shrink or re-encode it"
                    )
                continue
            if target.startswith(("http://", "https://")):
                continue  # H2 already fails this
            if placeholder:
                continue  # template placeholder, not an image the author promised to ship
            if (path.parent / target).is_file():
                problems.append(
                    f"{path}:{line}: <img src=\"{target}\"> is not inlined - run: deck.py inline {path}"
                )
            else:
                problems.append(
                    f"{path}:{line}: <img src=\"{target}\"> references a missing file - "
                    f"fix the path, then run: deck.py inline {path}"
                )
        if total > DOC_MAX_BYTES:
            problems.append(
                f"{path}: inlined images decode to {total / (1024 * 1024):.1f}MB - over the "
                f"{DOC_MAX_BYTES // (1024 * 1024)}MB document budget"
            )
    return problems


def _run_inline(rest: list[str]) -> int:
    """`inline` through inline_images.py, with its tag regex widened.

    inline_images.IMG_TAG_RE shares the pre-fix `[^>]*` shape, so a tag whose
    attribute value contains `>` (`alt="Growth > Churn"`) was silently skipped - the
    R16 gate (check_images) now blocks such a deck, so the prescribed remedy must
    actually inline it. In-process call, only the regex differs.
    """
    mod = _module("fatiao_inline_images", "inline_images.py")
    original = mod.IMG_TAG_RE
    mod.IMG_TAG_RE = IMG_RE
    saved = sys.argv
    try:
        sys.argv = ["inline_images.py", *rest]
        return int(mod.main() or 0)
    finally:
        mod.IMG_TAG_RE = original
        sys.argv = saved


def _forward_cmd(argv: list[str]) -> int | None:
    """Dispatch the pass-through subcommands before argparse.

    Their CLI is the sibling module's, so a flags-first call like
    `deck.py render --from-json deck.json --out deck.html` must reach it unchanged;
    `argparse.REMAINDER` only starts capturing after a positional token.
    """
    if not argv:
        return None
    cmd, rest = argv[0], list(argv[1:])
    if cmd == "fit":
        return _forward("slotfit.py", rest)
    if cmd == "review":
        return _forward("review.py", rest)
    if cmd == "lint":
        return _forward("lint-deck.py", rest)
    if cmd == "inline":
        return _run_inline(rest)
    if cmd == "check":
        return _run_check(rest)
    if cmd == "emit":
        if rest and rest[0] == "json":  # references/blocks.md documents `emit json FILE`
            rest = rest[1:]
        return _forward("deckjson.py", ["emit", *rest])
    if cmd == "render":
        return _forward("deckjson.py", ["render", *rest])
    return None


def main() -> None:
    reconfigure_stdio()
    early = _forward_cmd(sys.argv[1:])
    if early is not None:
        raise SystemExit(early)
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
    p_sl.add_argument("--theme", help="not supported: the three slots come from the rotation; to pin a theme the user named, use `deck.py scaffold --theme <name> --layout cover-split --out cover-1.html`")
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
    for name, help_text in (
        ("fit", "slot contracts: list / report / validate (slotfit.py)"),
        ("review", "render / record / finalize delivery gate (review.py)"),
        ("emit", "HTML -> block JSON: emit [json] FILE [--measured R] [--out J] (deckjson.py)"),
        ("render", "block JSON -> HTML: render --from-json J --out F (deckjson.py)"),
    ):
        sub.add_parser(name, help=help_text)  # listed in --help; dispatched by _forward_cmd
    args = ap.parse_args()
    handler = {
        "doctor": cmd_doctor, "stats": cmd_stats, "themes": cmd_themes, "layouts": cmd_layouts,
        "scaffold": cmd_scaffold, "slots": cmd_slots,
    }[args.cmd]
    raise SystemExit(handler(args))


if __name__ == "__main__":
    main()
