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
    inline FILE                inline local image refs as data URLs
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
import base64
import contextlib
import html as html_mod
import importlib.util
import io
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
# `(?<![\w-])` = an attribute start: `\bsrc` also matched inside `data-src`, so a lazy
# placeholder shadowed the real source and the gate validated the wrong file.
IMG_RE = re.compile(r"<img\b(?:[^>\"']|\"[^\"]*\"|'[^']*')*>", re.I)
SRC_RE = re.compile(r"""(?<![\w-])src\s*=\s*(?:["'](?P<quoted>[^"']*)["']|(?P<bare>[^\s>"']+))""", re.I)
ALT_RE = re.compile(r"(?<![\w-])alt\s*=", re.I)
IMG_MAX_BYTES = 4 * 1024 * 1024
DOC_MAX_BYTES = 24 * 1024 * 1024

# Every `deck.py <name>` the docs are allowed to name. check_consistency.py imports this
# set, so a renamed or invented subcommand in the docs fails that gate instead of reading
# as a valid command (issue #7 D-7).
SUBCOMMANDS = frozenset({
    "doctor", "stats", "themes", "layouts", "scaffold", "slots", "fit", "lint",
    "inline", "check", "review", "regress", "emit", "render",
})

# `<img src>` was the only shape the R16 gate parsed, so the documented logo
# (`data-logo`), a CSS `url(...)`, an SVG `<image href>` and a `srcset` candidate all
# shipped relative while the gate printed `image gate: PASS` (issue #7 D-1). These
# name the other places a local image file can hide - `srcset` on any element, so
# `<picture><source srcset=...>` counts, and quoting is optional the way HTML allows
# it. `inline` rewrites the same set, so the gate's prescription is never a no-op.
DATA_LOGO_RE = re.compile(r"""(?<![\w-])data-logo\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))""", re.I)
SRCSET_ATTR_RE = re.compile(r"""(?<![\w-])srcset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))""", re.I)
SRCSET_DESCRIPTOR_RE = re.compile(r"\d+(?:\.\d+)?[wx]$")
IMAGE_ELEMENT_RE = re.compile(r"<image\b(?:[^>\"']|\"[^\"]*\"|'[^']*')*>", re.I)
IMAGE_HREF_RE = re.compile(r"""(?<![\w-])(?:xlink:)?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))""", re.I)
STYLE_BLOCK_RE = re.compile(r"<style\b[^>]*>([\s\S]*?)</style\s*>", re.I)
STYLE_ATTR_RE = re.compile(r"""(?<![\w-])style\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))""", re.I)
CSS_URL_RE = re.compile(r"""url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]+))\s*\)""", re.I)
# A font is not an image but it travels inside the single file exactly like one, so a
# relative `url(font.woff2)` is the same broken deck - and a gate that blocks it must
# have an `inline` that rewrites it (issue #7 D-3, `check -> inline -> check` used to
# loop). The image types come from inline_images.MIME_BY_EXT; these are the additions.
EXTRA_MIME_BY_EXT = {
    ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".otf": "font/otf",
}
NON_LOCAL_REF_PREFIXES = ("data:", "http://", "https://", "//", "var(", "about:", "blob:")
PLACEHOLDER_REFS = ("", "…", "...", "#")

def _src_target(tag: str) -> str | None:
    m = SRC_RE.search(tag)
    if not m:
        return None
    return m.group("quoted") if m.group("quoted") is not None else m.group("bare")

def _matched_group(match: re.Match) -> tuple[str, int, int]:
    """The first matched group of `match`, as (value, start, end).

    Offsets are relative to the string the pattern was searched on - the whole html
    for the top-level finditer loops, one tag for the per-tag searches.
    """
    for index, value in enumerate(match.groups(), 1):
        if value is not None:
            return value, match.start(index), match.end(index)
    raise ValueError(f"no captured group in {match.re.pattern!r}")

def _srcset_candidates(value: str, base: int) -> list[tuple[str, int]]:
    """(target, offset) for every URL candidate in a srcset, descriptors dropped."""
    out: list[tuple[str, int]] = []
    for m in re.finditer(r"\S+", value):
        token = m.group(0).strip(",")
        if token and not SRCSET_DESCRIPTOR_RE.match(token):
            out.append((token, base + m.start()))
    return out

def _is_placeholder_ref(target: str | None) -> bool:
    """A template placeholder, an in-page fragment or an empty mark - not a shipped
    image. `url(#grad)` is a paint server reference (review.py skips `#` too)."""
    if target is None:
        return True
    stripped = target.strip()
    return stripped in PLACEHOLDER_REFS or stripped.startswith(("#", "{{"))

def _is_local_file_ref(target: str) -> bool:
    """True for a path the single-file deck would have to carry itself."""
    return not target.strip().lower().startswith(NON_LOCAL_REF_PREFIXES)

def _style_url_refs(text: str) -> list[tuple[str, int]]:
    """(target, offset) for every `url(...)` in a CSS text region."""
    out: list[tuple[str, int]] = []
    for m in CSS_URL_RE.finditer(text):
        value, start, _ = _matched_group(m)
        out.append((value, start))
    return out

def _mask_non_markup(html: str) -> str:
    """A same-length copy with HTML comments, `<script>` bodies and CSS comments as spaces.

    lint-deck.py strips those regions before every markup scan and the render gate
    parses the document with an HTML parser that ignores them, but `check` read the raw
    source - so a commented-out reference (or one inside the inlined `runtime.js`
    string) failed delivery for markup the browser never renders. The R16 widening made
    that visible for `data-logo` / CSS `url()` / SVG `<image>` too, hence the mask here.

    Length is preserved (newlines included) so an offset into the masked copy is an
    offset into the original document and line numbers stay true. `<style>` *bodies*
    are kept - they carry the real `url(...)` references the gate exists for; only
    `/* ... */` inside them is blanked.
    """

    def blank(match: re.Match) -> str:
        return re.sub(r"[^\n]", " ", match.group(0))

    masked = re.sub(r"<!--[\s\S]*?-->", blank, html)
    masked = re.sub(r"<script\b[\s\S]*?</script\s*>", blank, masked, flags=re.I)
    return re.sub(r"/\*[\s\S]*?\*/", blank, masked)

def _scan_image_refs(html: str):
    """(what, offset, raw target) for every image file reference in the document.

    Covers the local image shapes the docs advertise, so the cheap static gate sees
    what the render gate sees for them: `<img src|srcset>`, a `srcset` on any element
    (so `<picture><source srcset=...>` counts), SVG `<image href|xlink:href>`, the
    documented `data-logo` attribute and a CSS `url(...)` in a `<style>` block or a
    `style=` attribute (issue #7 D-1). Quoted, single-quoted and unquoted attributes
    are all read. Every yielded reference is one `_inline_extra_images` rewrites (when
    its file type is inlinable), so no gate message prescribes a no-op.

    Callers pass `_mask_non_markup(html)` first: a reference inside a comment or a
    script string is prose, not an image the browser will request.
    """
    for tag in IMG_RE.finditer(html):
        full = tag.group(0)
        match = SRC_RE.search(full)
        if match:
            value, start, _ = _matched_group(match)
            yield "img src", tag.start() + start, value
    for match in SRCSET_ATTR_RE.finditer(html):  # <img> and <source> candidates alike
        value, start, _ = _matched_group(match)
        for token, offset in _srcset_candidates(value, start):
            yield "srcset", offset, token
    for tag in IMAGE_ELEMENT_RE.finditer(html):
        match = IMAGE_HREF_RE.search(tag.group(0))
        if match:
            value, start, _ = _matched_group(match)
            yield "SVG <image href>", tag.start() + start, value
    for match in DATA_LOGO_RE.finditer(html):
        value, start, _ = _matched_group(match)  # searched on `html`: start is absolute
        yield "data-logo", start, value
    for match in STYLE_BLOCK_RE.finditer(html):
        base = match.start(1)
        for value, start in _style_url_refs(match.group(1)):
            yield "CSS url()", base + start, value
    for match in STYLE_ATTR_RE.finditer(html):
        value, start, _ = _matched_group(match)  # searched on `html`: start is absolute
        for url_value, url_start in _style_url_refs(value):
            yield "CSS url()", start + url_start, url_value

def _ref_file_part(target: str) -> str:
    """The file path of a reference: a `?query` / `#fragment` is not part of the file.

    `url(logo.png?v=2)` exists on disk and `url(icons.svg#star)` names a paint server
    inside that file, but both read as missing files, so the prescribed `inline` run
    skipped them and `check -> inline -> check` never converged (issue #7 D-3).
    `inline` rewrites the whole reference (the suffix is dropped - the single file
    carries the bytes).
    """
    return target.split("#", 1)[0].split("?", 1)[0]

_EXTENDED_MIME: dict[str, str] | None = None

def _inline_mime_by_ext() -> dict[str, str]:
    """What `inline` can rewrite: inline_images' image types + the font types above."""
    global _EXTENDED_MIME
    if _EXTENDED_MIME is None:
        images = _module("fatiao_inline_images_mime", "inline_images.py").MIME_BY_EXT
        _EXTENDED_MIME = {**images, **EXTRA_MIME_BY_EXT}
    return _EXTENDED_MIME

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


def _friendly_message(name: str, message: str) -> str:
    """One actionable line for an exception (issue #7 D-6).

    Bad input used to print a full Python traceback from the child script; the last
    exception line is the only part that helps on the target machine, rewritten into
    the action to take.
    """
    simple = name.rsplit(".", 1)[-1]
    if simple == "FileNotFoundError":
        found = re.search(r"['\"]([^'\"]+)['\"]", message)
        return f"no such file: {found.group(1) if found else message}"
    if simple == "UnicodeDecodeError":
        return f"not UTF-8 text: {message} - re-save the file as UTF-8"
    if simple == "JSONDecodeError":
        return f"not valid JSON: {message}"
    if simple == "SystemExit":
        return f"aborted (exit {message})" if message.isdigit() else (message or "aborted")
    if simple == "ValueError":
        return message or simple  # slotfit/assemble messages are already the action
    return f"{simple}: {message}" if message else simple

def _friendly_exception(exc: BaseException) -> str:
    return _friendly_message(type(exc).__name__, str(exc))

def _friendly_stderr(stderr: str) -> str | None:
    """The one-line replacement for a child traceback, or None when there is none."""
    if "Traceback (most recent call last):" not in stderr:
        return None
    last = next((line for line in reversed(stderr.strip().splitlines()) if line.strip()), "")
    name, _, message = last.partition(":")
    return _friendly_message(name.strip(), message.strip())

def _forward(script: str, rest: list[str], label: str | None = None) -> int:
    """Run a sibling script under the same interpreter; its exit code is ours.

    Output is captured so a child that dies on a bad input (missing file, malformed
    JSON, non-UTF-8 deck) reports one actionable line instead of a traceback (issue #7
    D-6; the target machine has no console that could make a stack trace useful).
    """
    proc = subprocess.run(
        [sys.executable, str(HERE / script), *rest],
        capture_output=True, encoding="utf-8", errors="replace",
    )
    sys.stdout.write(proc.stdout)
    friendly = _friendly_stderr(proc.stderr) if proc.returncode else None
    if friendly is None:
        sys.stderr.write(proc.stderr)
    else:
        print(f"{label or script}: {friendly}", file=sys.stderr)
    return proc.returncode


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
    return _forward("assemble_deck.py", rest, "deck.py scaffold")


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
        return _forward(
            "assemble_deck.py", ["--check-copy", *[str(p) for p in args.check_copy]], "deck.py slots"
        )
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
    lint_code = _forward("lint-deck.py", rest, "deck.py check")
    try:
        problems = check_images(_lint_input_files(rest))
    except (OSError, ValueError) as exc:  # unreadable / non-UTF-8 input (issue #7 D-6)
        if not lint_code:  # the lint forward already named the same bad file
            print(f"deck.py check: {_friendly_exception(exc)}", file=sys.stderr)
        return 1
    for p in problems:
        print(f"FAIL {p}", file=sys.stderr)
    print("image gate: " + ("PASS" if not problems else f"{len(problems)} problem(s)"), file=sys.stderr)
    return 1 if (lint_code or problems) else 0


def _check_document(path: Path, html: str) -> list[str]:
    """The R16 problems of one deck: un-inlined refs, missing alt, over-budget images."""
    problems: list[str] = []
    # Comments and script strings are not markup: lint and the render gate skip them,
    # and the image gate must too (a commented-out reference is not shipped).
    scan = _mask_non_markup(html)
    # Alt applies to every <img> that carries a real reference - including a
    # `srcset`-only one, which used to be invisible because the check keyed off `src`
    # alone (issue #7 D-1).
    for tag in IMG_RE.finditer(scan):
        full = tag.group(0)
        targets: list[str] = []
        match = SRC_RE.search(full)
        if match:
            targets.append(_matched_group(match)[0])
        match = SRCSET_ATTR_RE.search(full)
        if match:
            targets.extend(token for token, _ in _srcset_candidates(_matched_group(match)[0], 0))
        if any(not _is_placeholder_ref(target) for target in targets) and not ALT_RE.search(full):
            line = scan.count("\n", 0, tag.start()) + 1
            problems.append(f"{path}:{line}: <img> has no alt attribute")

    total = 0
    local: list[tuple[str, int, str, int]] = []  # (what, line, target, size)
    for what, offset, target in _scan_image_refs(scan):
        if _is_placeholder_ref(target):
            continue  # `src="…"` / `{{key}}` is not a reference the author promised to ship
        line = scan.count("\n", 0, offset) + 1
        if target.strip().lower().startswith("data:"):
            size = _data_url_bytes(target)
            total += size
            if size > IMG_MAX_BYTES:
                problems.append(
                    f"{path}:{line}: {what} decodes to {size / (1024 * 1024):.1f}MB - over the "
                    f"{IMG_MAX_BYTES // (1024 * 1024)}MB per-image budget; shrink or re-encode it"
                )
            continue
        if not _is_local_file_ref(target):
            continue  # http(s) is H2's job; var()/blob: cannot become a file
        resolved = path.parent / _ref_file_part(target)
        if not resolved.is_file():
            problems.append(
                f"{path}:{line}: {what} \"{target}\" references a missing file - "
                f"fix the path or remove the reference"
            )
            continue
        suffix = resolved.suffix.lower()
        if suffix not in _inline_mime_by_ext():
            # No `run: deck.py inline` here: the prescription would be a no-op and
            # `check -> inline -> check` would loop (issue #7 D-3).
            problems.append(
                f"{path}:{line}: {what} \"{target}\" cannot be inlined (unknown type "
                f"{suffix or '(no extension)'}) - convert it or reference it as a data: URL"
            )
            continue
        size = resolved.stat().st_size
        if size > IMG_MAX_BYTES:
            problems.append(
                f"{path}:{line}: {what} \"{target}\" is {size / (1024 * 1024):.1f}MB - over the "
                f"{IMG_MAX_BYTES // (1024 * 1024)}MB per-image budget; shrink or re-encode it"
            )
            continue
        local.append((what, line, target, size))
    planned = total + sum({target: size for _what, _line, target, size in local}.values())
    if total > DOC_MAX_BYTES:
        problems.append(
            f"{path}: inlined images decode to {total / (1024 * 1024):.1f}MB - over the "
            f"{DOC_MAX_BYTES // (1024 * 1024)}MB document budget"
        )
    elif planned > DOC_MAX_BYTES:
        # Inlining the local refs would blow the document budget, so `inline` would skip
        # them; name the budget instead of prescribing a run that cannot fix it.
        problems.append(
            f"{path}: inlining every local reference would decode to {planned / (1024 * 1024):.1f}MB - "
            f"over the {DOC_MAX_BYTES // (1024 * 1024)}MB document budget; shrink or re-encode"
        )
    else:
        for what, line, target, _size in local:
            problems.append(
                f"{path}:{line}: {what} \"{target}\" is not inlined - run: deck.py inline {path}"
            )
    return problems

def check_images(paths: list[str]) -> list[str]:
    """Every local image must already travel inside the file (issue #7 R16).

    Lint only forbids http(s) sources, so an un-inlined `assets/shot.png` passed every
    gate and shipped a self-contained deck with a broken image - the hardest failure to
    diagnose on the target machine. R16 also requires every `<img>` (a `srcset`-only
    one included) to carry an `alt`, each image - an `<img>`, a `srcset` candidate, an
    SVG `<image>`, the `data-logo` or a CSS `url(...)` - to stay inside the 4MB budget
    and the document inside 24MB. Comments, `<script>` bodies and CSS comments are
    ignored, the way lint-deck.py and the render gate ignore them.
    """
    problems: list[str] = []
    for raw in paths:
        path = Path(raw)
        if not path.is_file():
            problems.append(f"{path}: not a file")
            continue
        problems.extend(_check_document(path, path.read_text(encoding="utf-8")))
    return problems


def _inline_target(rest: list[str]) -> Path | None:
    """The single input path of an `inline` argument list (value flags skipped)."""
    value_flags = ("--max-single-mb", "--max-total-mb")
    i = 0
    while i < len(rest):
        arg = rest[i]
        if arg in value_flags:
            i += 2
            continue
        if arg.startswith("-"):
            i += 1
            continue
        return Path(arg)
    return None

def _inline_extra_images(
    path: Path, html: str, mime_by_ext: dict[str, str]
) -> tuple[str, list[str], list[dict[str, str]]]:
    """Inline the references inline_images.py does not know (issue #7 D-1).

    `<img src>` is its job; this pass rewrites a `srcset` candidate (on `<img>` or
    `<source>`), `data-logo`, an SVG `<image href|xlink:href>` and a CSS `url(...)` in
    `<style>` blocks and `style=` attributes - quoted or not - so every reference the
    R16 gate blocks has a working `deck.py inline`. A `?query` / `#fragment` suffix is
    resolved away and dropped with the rewrite (`_ref_file_part`).
    """
    cache: dict[Path, str] = {}
    used = 0
    inlined: list[str] = []
    skipped: list[dict[str, str]] = []
    # The same masked scan `check` uses: a reference inside a comment / script string
    # is not rewritten (offsets stay valid - the mask is the same length).
    refs = [ref for ref in _scan_image_refs(_mask_non_markup(html)) if ref[0] != "img src"]
    for _what, offset, target in sorted(refs, key=lambda ref: ref[1], reverse=True):
        if _is_placeholder_ref(target) or not _is_local_file_ref(target):
            continue
        resolved = (path.parent / _ref_file_part(target)).resolve()
        if not resolved.is_file():
            skipped.append({"path": target, "reason": "file not found"})
            continue
        if resolved not in cache:
            size = resolved.stat().st_size
            if size > IMG_MAX_BYTES:
                skipped.append({"path": target, "reason": f"{size} bytes over single-image cap"})
                continue
            if used + size > DOC_MAX_BYTES:
                skipped.append({"path": target, "reason": "document total cap reached"})
                continue
            mime = mime_by_ext.get(resolved.suffix.lower())
            if mime is None:
                skipped.append({"path": target, "reason": f"unknown image type {resolved.suffix}"})
                continue
            cache[resolved] = (
                f"data:{mime};base64,{base64.b64encode(resolved.read_bytes()).decode('ascii')}"
            )
            used += size
        inlined.append(target)
        html = html[:offset] + cache[resolved] + html[offset + len(target):]
    return html, inlined, skipped

def _run_inline(rest: list[str]) -> int:
    """`inline` through inline_images.py, with its tag regex widened and one extra pass.

    inline_images.IMG_TAG_RE shares the pre-fix `[^>]*` shape, so a tag whose
    attribute value contains `>` (`alt="Growth > Churn"`) was silently skipped - the
    R16 gate (check_images) now blocks such a deck, so the prescribed remedy must
    actually inline it. In-process call, only the regex differs. The extra pass makes
    the same command rewrite every shape the gate reads beyond `<img>` (issue #7 D-1).
    """
    mod = _module("fatiao_inline_images", "inline_images.py")
    original_tag_re, original_mime = mod.IMG_TAG_RE, mod.MIME_BY_EXT
    # Fonts travel like images (issue #7 D-3): the gate blocks `url(font.woff2)`, so the
    # prescribed `inline` run must be able to rewrite it.
    extended_mime = {**original_mime, **EXTRA_MIME_BY_EXT}
    mod.IMG_TAG_RE = IMG_RE
    mod.MIME_BY_EXT = extended_mime
    saved = sys.argv
    buffer = io.StringIO()
    try:
        sys.argv = ["inline_images.py", *rest]
        with contextlib.redirect_stdout(buffer):
            code = int(mod.main() or 0)
    except (OSError, ValueError) as exc:  # missing / non-UTF-8 input (issue #7 D-6)
        print(f"deck.py inline: {_friendly_exception(exc)}", file=sys.stderr)
        return 1
    finally:
        mod.IMG_TAG_RE = original_tag_re
        mod.MIME_BY_EXT = original_mime
        sys.argv = saved
    if code != 0:
        sys.stdout.write(buffer.getvalue())
        return code
    summary = json.loads(buffer.getvalue())
    target = _inline_target(rest)
    if target is not None and target.is_file():
        html = target.read_text(encoding="utf-8")
        new_html, extra_inlined, extra_skipped = _inline_extra_images(target, html, extended_mime)
        if new_html != html:
            if "--dry-run" not in rest:
                target.write_text(new_html, encoding="utf-8")
            summary["bytes_after"] = len(new_html.encode("utf-8"))
        summary["inlined"].extend(extra_inlined)
        summary["skipped"].extend(extra_skipped)
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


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
        return _forward("slotfit.py", rest, "deck.py fit")
    if cmd == "review":
        return _forward("review.py", rest, "deck.py review")
    if cmd == "regress":
        return _forward("regress.py", rest, "deck.py regress")
    if cmd == "lint":
        return _forward("lint-deck.py", rest, "deck.py lint")
    if cmd == "inline":
        return _run_inline(rest)
    if cmd == "check":
        return _run_check(rest)
    if cmd == "emit":
        if rest and rest[0] == "json":  # references/blocks.md documents `emit json FILE`
            rest = rest[1:]
        return _forward("deckjson.py", ["emit", *rest], "deck.py emit")
    if cmd == "render":
        return _forward("deckjson.py", ["render", *rest], "deck.py render")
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
