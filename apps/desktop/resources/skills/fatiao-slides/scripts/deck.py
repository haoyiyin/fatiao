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
import glob
import html as html_mod
import importlib.util
import io
import json
import os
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
# Start tags (quote-aware, so a `>` inside a value does not end the tag) and their
# attribute values: the reference scan reads only SCANNED_ATTRS, everything else is a
# payload that must not be searched for `src=` (`_mask_payload_attributes`).
START_TAG_RE = re.compile(r'<[A-Za-z][A-Za-z0-9:-]*(?:[^>"\']|"[^"]*"|\'[^\']*\')*>')
ATTR_VALUE_RE = re.compile(
    r"""([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"'=]+))""")
# The attributes the reference scan READS: everything else is a payload that must be
# blanked before the text-level ref regexes run (`rel`/`type` are read only to filter a
# `<link>`/`<input>`, and blanking them disabled those filters).
SCANNED_ATTRS = frozenset({"src", "srcset", "poster", "background", "href", "xlink:href",
                          "data-logo", "style", "rel", "type"})
SRCDOC_RE = re.compile(r"""(?<![\w-])srcdoc\s*=\s*(?:"([^"]*)"|'([^']*)')""", re.I)
SRCDOC_MAX_DEPTH = 2
SRCSET_ATTR_RE = re.compile(r"""(?<![\w-])srcset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))""", re.I)
SRCSET_DESCRIPTOR_RE = re.compile(r"\d+(?:\.\d+)?[wx]$")
IMAGE_ELEMENT_RE = re.compile(r"<image\b(?:[^>\"']|\"[^\"]*\"|'[^']*')*>", re.I)
IMAGE_HREF_RE = re.compile(r"""(?<![\w-])(?:xlink:)?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))""", re.I)
# The render gate (review.py REF_ATTRS) refuses a local file in these attributes too:
# `<video poster>`, an `<input type=image src>`, a legacy `background=`, a local
# `<link rel=stylesheet href>`, a `<script src>`, `<source src>`, `<use href>`, ...
# `check` passed every one of them while `review render` refused the same deck, so the
# cheap gate advertised a clean file the delivery gate then rejected (issue #7 D-NEW5).
# The image-typed attributes are rewritten by `inline` like any other reference; the
# rest get the explicit "cannot be inlined" message instead of a no-op remedy.
REF_ATTR_TABLE: dict[str, tuple[str, ...]] = {
    "video": ("src", "poster"),
    "audio": ("src",),
    "source": ("src",),
    "track": ("src",),
    "input": ("src",),  # only <input type="image"> - filtered in _scan_image_refs
    "embed": ("src",),
    "iframe": ("src",),
    "object": ("data",),
    "script": ("src",),
    "body": ("background",),
    "table": ("background",),
    "tr": ("background",),
    "td": ("background",),
    "th": ("background",),
    "use": ("href", "xlink:href"),
    "feimage": ("href", "xlink:href"),
}
REF_TAG_RE = re.compile(
    r"<(?P<tag>" + "|".join(REF_ATTR_TABLE) + r")\b(?P<attrs>(?:[^>\"']|\"[^\"]*\"|'[^']*')*)>",
    re.I,
)
LINK_TAG_RE = re.compile(r"<link\b(?P<attrs>(?:[^>\"']|\"[^\"]*\"|'[^']*')*)>", re.I)
_ATTR_RES: dict[str, re.Pattern] = {}

def _attr_re(name: str) -> re.Pattern:
    """Quote-aware `name="value"` matcher (all three HTML attribute spellings)."""
    if name not in _ATTR_RES:
        _ATTR_RES[name] = re.compile(
            r"(?<![\w-])" + re.escape(name) + r"""\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))""",
            re.I,
        )
    return _ATTR_RES[name]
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
    """(target, offset) for every URL candidate in a srcset, descriptors dropped.

    HTML separates candidates with commas and their descriptors with whitespace, so
    `a.png 1x,b.png 2x` is two candidates. A whitespace-only split read the second
    candidate as the single token `1x,b.png`, reported it as a missing file and never
    named the real one - the gate stayed red no matter what `inline` did (issue #7
    D-NEW1). A comma is a separator only at a token edge, so a `data:` URL keeps its
    own comma (per the HTML spec's splitting loop).
    """
    out: list[tuple[str, int]] = []
    index, end = 0, len(value)
    while index < end:
        while index < end and (value[index].isspace() or value[index] == ","):
            index += 1
        start = index
        while index < end and not value[index].isspace():
            index += 1
        url = value[start:index]
        if url.endswith(","):  # `a.png, b.png`: the comma ends the candidate, no descriptor
            url = url.rstrip(",")
            if url and not SRCSET_DESCRIPTOR_RE.match(url):
                out.append((url, base + start))
            continue
        if url and not SRCSET_DESCRIPTOR_RE.match(url):
            out.append((url, base + start))
        while index < end and value[index].isspace():  # descriptor (`1x`, `100w`) - dropped
            index += 1
        while index < end and not value[index].isspace() and value[index] != ",":
            index += 1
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

    def blank_text(text: str) -> str:
        return re.sub(r"[^\n]", " ", text)

    def blank(match: re.Match) -> str:
        return blank_text(match.group(0))

    masked = re.sub(r"<!--[\s\S]*?-->", blank, html)
    # Mask the `<script>` body but keep the opening tag: a `<script src="…">` is real
    # markup the render gate refuses (issue #7 D-NEW5), while a `<img>` in a script
    # string is prose (issue #7 D-NEW3).
    masked = re.sub(
        r"(<script\b(?:[^>\"']|\"[^\"]*\"|'[^']*')*>)([\s\S]*?)(</script\s*>)",
        lambda match: match.group(1) + blank_text(match.group(2)) + blank_text(match.group(3)),
        masked,
        flags=re.I,
    )
    return re.sub(r"/\*[\s\S]*?\*/", blank, masked)

def _mask_payload_attributes(html: str) -> str:
    """Blank every attribute value the reference scan does not read (same length).

    The ref regexes are text-level (`(?<![\\w-])src\\s*=`), so a `src=` inside ANOTHER
    attribute's value was read as a real attribute of the tag: an `iframe srcdoc` payload
    was reported as `iframe src "&#39;a.png&#39;&gt;"` - a garbage path and a false
    "references a missing file" (round-7 follow-up on D-NEW5). Blanking the payloads
    keeps every offset valid and leaves the scanned attributes untouched; `srcdoc` is
    read separately by `_srcdoc_targets`.
    """
    buf = list(html)
    for tag in START_TAG_RE.finditer(html):
        base = tag.start()
        for attr in ATTR_VALUE_RE.finditer(tag.group(0)):
            if attr.group(1).lower() in SCANNED_ATTRS:
                continue
            group = 2 if attr.group(2) is not None else (3 if attr.group(3) is not None else 4)
            for i in range(base + attr.start(group), base + attr.end(group)):
                if buf[i] != "\n":
                    buf[i] = " "
    return "".join(buf)


def _srcdoc_targets(html: str, depth: int = 0) -> list[tuple[int, str]]:
    """(offset, target) for every local reference inside an `iframe srcdoc` payload.

    Chrome parses `srcdoc` as markup and resolves its relative references against the
    deck, so a `<img src="shot.png">` in there ships broken in a single file while every
    gate stayed quiet (issue #7 C-NEW3, round-5). `deck.py inline` cannot rewrite inside
    the escaped payload, so these are reported for hand-inlining; the recursion is
    bounded because a srcdoc can contain another iframe.
    """
    if depth > SRCDOC_MAX_DEPTH:
        return []
    found: list[tuple[int, str]] = []
    for match in SRCDOC_RE.finditer(html):
        raw = match.group(1) if match.group(1) is not None else match.group(2)
        inner = html_mod.unescape(raw or "")
        if not inner.strip():
            continue
        for _what, _offset, target in _scan_image_refs(_mask_non_markup(inner)):
            found.append((match.start(), target))
        found.extend(_srcdoc_targets(inner, depth + 1))
    return found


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
    payload = _mask_payload_attributes(html)        # a `src=` in another value is not one
    for tag in IMG_RE.finditer(payload):
        full = tag.group(0)
        match = SRC_RE.search(full)
        if match:
            value, start, _ = _matched_group(match)
            yield "img src", tag.start() + start, value
    for match in SRCSET_ATTR_RE.finditer(payload):    # <img> and <source> candidates alike
        value, start, _ = _matched_group(match)
        for token, offset in _srcset_candidates(value, start):
            yield "srcset", offset, token
    for tag in IMAGE_ELEMENT_RE.finditer(payload):
        match = IMAGE_HREF_RE.search(tag.group(0))
        if match:
            value, start, _ = _matched_group(match)
            yield "SVG <image href>", tag.start() + start, value
    for match in DATA_LOGO_RE.finditer(payload):
        value, start, _ = _matched_group(match)  # searched on `attrs`: start is absolute
        yield "data-logo", start, value
    for offset, target in _srcdoc_targets(html):
        yield "iframe srcdoc", offset, target
    for match in STYLE_BLOCK_RE.finditer(html):
        base = match.start(1)
        for value, start in _style_url_refs(match.group(1)):
            yield "CSS url()", base + start, value
    for match in STYLE_ATTR_RE.finditer(payload):
        value, start, _ = _matched_group(match)  # searched on `attrs`: start is absolute
        for url_value, url_start in _style_url_refs(value):
            yield "CSS url()", start + url_start, url_value
    for tag_match in REF_TAG_RE.finditer(payload):  # video poster / script src / background= …
        tag = tag_match.group("tag").lower()
        attrs = tag_match.group("attrs")
        if tag == "input":  # a src only references a file when the input is an image
            type_match = _attr_re("type").search(attrs)
            if not (type_match and _matched_group(type_match)[0].strip().lower() == "image"):
                continue
        for attr in REF_ATTR_TABLE[tag]:
            for attr_match in _attr_re(attr).finditer(attrs):
                value, start, _ = _matched_group(attr_match)
                yield f"{tag} {attr}", tag_match.start("attrs") + start, value
    for link_match in LINK_TAG_RE.finditer(payload):
        link_attrs = link_match.group("attrs")
        rel_match = _attr_re("rel").search(link_attrs)
        href_match = _attr_re("href").search(link_attrs)
        if not rel_match or not href_match:
            continue
        if "stylesheet" not in _matched_group(rel_match)[0].lower().split():
            continue
        value, start, _ = _matched_group(href_match)
        yield "<link rel=stylesheet>", link_match.start("attrs") + start, value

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

def _launcher() -> str:
    """The command a human can run on the target machine (no python on PATH)."""
    return "deck.ps1" if os.name == "nt" else "deck.sh"

# A sibling script prints its own remedy as a bare `review.py render …` / `assemble_deck.py
# --list-layouts`, which is not runnable on the target machine (issue #7 D-NEW6). The
# forwarded stderr is part of the command surface, so prescriptions are rewritten to the
# launcher here (the sibling's source text stays its own).
SCRIPT_PRESCRIPTION_RES: tuple[tuple[str, str], ...] = (
    ("review.py render", "review render"),
    ("assemble_deck.py --list-layouts", "layouts"),
)

def _prescription_text(text: str) -> str:
    for old, new in SCRIPT_PRESCRIPTION_RES:
        text = text.replace(old, f"{_launcher()} {new}")
    return text

def _run_child(script: str, rest: list[str]) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, str(HERE / script), *rest],
        capture_output=True, encoding="utf-8", errors="replace",
    )

def _write_child_output(proc: subprocess.CompletedProcess, label: str) -> None:
    sys.stdout.write(proc.stdout)
    friendly = _friendly_stderr(proc.stderr) if proc.returncode else None
    if friendly is None:
        sys.stderr.write(_prescription_text(proc.stderr))
    else:
        print(f"{label}: {_prescription_text(friendly)}", file=sys.stderr)

def _forward(script: str, rest: list[str], label: str | None = None) -> int:
    """Run a sibling script under the same interpreter; its exit code is ours.

    Output is captured so a child that dies on a bad input (missing file, malformed
    JSON, non-UTF-8 deck) reports one actionable line instead of a traceback (issue #7
    D-6; the target machine has no console that could make a stack trace useful).
    """
    proc = _run_child(script, rest)
    _write_child_output(proc, label or script)
    return proc.returncode

def _run_lint(rest: list[str]) -> int:
    """`lint` with one exit code for a bad path (issue #7 D-NEW9).

    lint-deck.py's text mode prints `SKIP <file> (not a file)` and exits 0 while
    `lint --json` and `check` exit 1 for the same input, so an agent reading only the
    exit code sees a pass for a path that does not exist.
    """
    code = _forward("lint-deck.py", rest, "deck.py lint")
    missing = [raw for raw in _lint_input_files(rest) if not Path(raw).is_file()]
    if missing and code == 0:
        for raw in missing:
            print(f"deck.py lint: {raw}: not a file", file=sys.stderr)
        return 1
    return code


def cmd_doctor(_args: argparse.Namespace) -> int:
    info = probe_capabilities()
    print(f"python={info['python']}")
    print(f"version={info['version']}")
    print(f"python-pptx={info['python_pptx'] or 'MISSING'}")
    print(f"libreoffice={info['libreoffice'] or 'MISSING'}")
    print(f"office-backend={info.get('office_backend') or 'MISSING'}")
    print("capabilities:")
    print("  scaffold / slots / lint / check / inline: ok (stdlib only, always available)")
    if info["python_pptx"]:
        print(f"  pptx_read / pptx_edit: ok (python-pptx {info['python_pptx']})")
    else:
        print("  pptx_read / pptx_edit: MISSING python-pptx (only needed to read/edit an existing .pptx)")
    if info["libreoffice"]:
        which = info.get("office_backend") or "soffice"
        print(f"  pptx_render: ok ({which}: {info['libreoffice']})")
    else:
        print("  pptx_render: MISSING an office backend (bundled engine or LibreOffice); "
              "fallback: export from the app's slides editor")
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

def _expand_copy_paths(paths: list[Path]) -> list[Path]:
    """Accept a glob or a directory for `--check-copy` (issue #7 D-NEW2).

    The documented call passes `preview/cover-*.html`; bash expands it but cmd and
    PowerShell pass the pattern literally, so the tool has to expand it. A directory
    means its `*.html` files, and a pattern that matches nothing is kept as-is so the
    real `not a file` error still names it.
    """
    out: list[Path] = []
    for raw in paths:
        if raw.is_file():
            out.append(raw)
            continue
        if raw.is_dir():
            matches = sorted(raw.glob("*.html"))
            out.extend(matches or [raw])
            continue
        matches = sorted(Path(match) for match in glob.glob(str(raw)))
        files = [match for match in matches if match.is_file()]
        out.extend(files or [raw])
    return out

def cmd_slots(args: argparse.Namespace) -> int:
    if args.check_copy:
        return _forward(
            "assemble_deck.py",
            ["--check-copy", *[str(p) for p in _expand_copy_paths(args.check_copy)]],
            "deck.py slots",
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

def _merge_image_gate(payload: dict, problems: list[str]) -> None:
    """Fold the image gate into lint-deck's --json document (issue #7 D-NEW4).

    `check --json` used to print `pass: true` / `issues: []` on stdout while the only
    failure sat on stderr, so a caller reading the JSON channel saw a clean deck.
    """
    payload["image_gate"] = {"pass": not problems, "problems": problems}
    files = payload.get("files")
    if not isinstance(files, list):
        return
    added = 0
    for entry in files:
        if not isinstance(entry, dict):
            continue
        name = str(entry.get("file", ""))
        mine = [p for p in problems if p.startswith(name + ":")]
        if not mine:
            continue
        entry["pass"] = False
        issues = entry.get("issues")
        if not isinstance(issues, list):
            issues = entry["issues"] = []
        # A missing file is already an IO issue in lint's own document; `image_gate`
        # still carries it, but it must not be counted twice.
        if all(p == f"{name}: not a file" for p in mine) and any(
            isinstance(issue, dict) and "not a file" in str(issue.get("description", ""))
            for issue in issues
        ):
            continue
        for problem in mine:
            issues.append({
                "rule": "IO", "severity": "blocker", "slide": 0,
                "anchor": {"offset": 0, "excerpt": problem},
                "description": problem, "suggested_fix": "", "fix_class": "layout",
            })
        added += len(mine)
    totals = payload.get("totals")
    if isinstance(totals, dict) and added:
        totals["issues"] = int(totals.get("issues", 0)) + added
        totals["blocker"] = int(totals.get("blocker", 0)) + added

def _run_check(rest: list[str]) -> int:
    as_json = "--json" in rest
    lint_out = lint_err = ""
    if as_json:
        proc = _run_child("lint-deck.py", rest)
        lint_code, lint_out, lint_err = proc.returncode, proc.stdout, proc.stderr
    else:
        lint_code = _forward("lint-deck.py", rest, "deck.py check")
    try:
        problems = check_images(_lint_input_files(rest))
    except (OSError, ValueError) as exc:  # unreadable / non-UTF-8 input (issue #7 D-6)
        if not lint_code:  # the lint forward already named the same bad file
            print(f"deck.py check: {_friendly_exception(exc)}", file=sys.stderr)
        return 1
    if as_json:
        try:
            payload = json.loads(lint_out)
        except ValueError:
            sys.stdout.write(lint_out)
        else:
            _merge_image_gate(payload, problems)
            print(json.dumps(payload, ensure_ascii=False, indent=2))
        if lint_err:
            sys.stderr.write(_prescription_text(lint_err))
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
        if what == "iframe srcdoc":
            # `deck.py inline` cannot rewrite inside the escaped payload, so prescribing
            # it would be a no-op and `check -> inline -> check` would never converge.
            problems.append(
                f"{path}:{line}: {what} \"{target}\" is a local file - inline it inside the "
                f"srcdoc markup by hand (or move the element out of srcdoc)"
            )
            continue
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
    """Every local reference must already travel inside the file (issue #7 R16).

    Lint only forbids http(s) sources, so an un-inlined `assets/shot.png` passed every
    gate and shipped a self-contained deck with a broken image - the hardest failure to
    diagnose on the target machine. R16 also requires every `<img>` (a `srcset`-only
    one included) to carry an `alt`, each reference - an `<img>`, a `srcset` candidate,
    an SVG `<image>`, the `data-logo`, a CSS `url(...)` and the attributes the render
    gate reads (`<video poster>`, `<script src>`, local `<link rel=stylesheet>`, …) -
    to stay inside the 4MB budget and the document inside 24MB. Comments, `<script>`
    bodies and CSS comments are ignored, the way lint-deck.py and the render gate
    ignore them.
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

def _inline_cap_bytes(rest: list[str], flag: str, default: int) -> int:
    """`--max-single-mb 1.5` -> bytes; deck.py owns the budget check (issue #7 D-NEW3)."""
    if flag in rest:
        index = rest.index(flag)
        if index + 1 < len(rest):
            try:
                return int(float(rest[index + 1]) * 1024 * 1024)
            except ValueError:
                pass
    return default

def _inline_extra_images(
    path: Path, html: str, mime_by_ext: dict[str, str],
    single_cap: int = IMG_MAX_BYTES, doc_cap: int = DOC_MAX_BYTES,
) -> tuple[str, list[str], list[dict[str, str]]]:
    """Inline every local reference, including the `<img src>` pass (issue #7 D-1/D-NEW3).

    Rewrites an `<img src>`, a `srcset` candidate (on `<img>` or `<source>`), a
    `data-logo`, an SVG `<image href|xlink:href>`, a CSS `url(...)` in `<style>` blocks
    and `style=` attributes, a `<video poster>`, an `<input type=image src>`, a legacy
    `background=` - quoted or not - so every reference the gate blocks has a working
    `deck.py inline`. A `?query` / `#fragment` suffix is resolved away and dropped with
    the rewrite (`_ref_file_part`).
    """
    cache: dict[Path, str] = {}
    used = 0
    inlined: list[str] = []
    skipped: list[dict[str, str]] = []
    # The same masked scan `check` uses: a reference inside a comment / script string
    # is not rewritten (offsets stay valid - the mask is the same length). `<img src>`
    # is included here on purpose: inline_images.py rewrote the raw file, so a
    # commented-out `<img src>` was inlined and counted against the budget while the
    # gate ignored it (issue #7 D-NEW3).
    refs = _scan_image_refs(_mask_non_markup(html))
    for _what, offset, target in sorted(refs, key=lambda ref: ref[1], reverse=True):
        if _what == "iframe srcdoc":
            # The payload is an escaped document: rewriting it means decoding, rewriting
            # and re-escaping, which this pass does not do. Reported so `check`'s problem
            # has an honest remedy (hand-inline it) instead of a no-op prescription.
            skipped.append({"path": target, "reason": "inside an iframe srcdoc - inline it in the srcdoc markup by hand"})
            continue
        if _is_placeholder_ref(target) or not _is_local_file_ref(target):
            continue
        resolved = (path.parent / _ref_file_part(target)).resolve()
        if not resolved.is_file():
            skipped.append({"path": target, "reason": "file not found"})
            continue
        if resolved not in cache:
            size = resolved.stat().st_size
            if size > single_cap:
                skipped.append({"path": target, "reason": f"{size} bytes over single-image cap"})
                continue
            if used + size > doc_cap:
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
    inlined.reverse()  # refs are rewritten back-to-front; report them in document order
    return html, inlined, skipped

def _run_inline(rest: list[str]) -> int:
    """`inline` through inline_images.py, with deck.py owning every rewrite.

    inline_images.py rewrites the raw file (its `[^>]*` tag regex also misses a tag
    whose attribute value contains `>`), so a `<img src>` inside a comment or a
    `<script>` string was inlined and counted against the budget while `check` and the
    browser ignored it (issue #7 D-NEW3). Its tag pass is therefore disabled - the
    sibling still validates the input and prints the summary skeleton - and every
    reference, `<img src>` included, goes through `_inline_extra_images`, which scans
    the masked copy the gate reads. The result is also what the gate prescribes (issue
    #7 D-1), and because the budgets live here, `--max-single-mb` / `--max-total-mb`
    apply to every shape, not to `<img>` alone.
    """
    mod = _module("fatiao_inline_images", "inline_images.py")
    original_tag_re, original_mime = mod.IMG_TAG_RE, mod.MIME_BY_EXT
    # Fonts travel like images (issue #7 D-3): the gate blocks `url(font.woff2)`, so the
    # prescribed `inline` run must be able to rewrite it.
    extended_mime = {**original_mime, **EXTRA_MIME_BY_EXT}
    saved = sys.argv
    buffer = io.StringIO()
    try:
        sys.argv = ["inline_images.py", *rest]
        mod.IMG_TAG_RE = re.compile(r"(?!)")  # deck.py rewrites below; the sibling validates
        with contextlib.redirect_stdout(buffer):
            code = int(mod.main() or 0)
    except (OSError, ValueError) as exc:  # missing / non-UTF-8 input (issue #7 D-6)
        print(f"deck.py inline: {_friendly_exception(exc)}", file=sys.stderr)
        return 1
    finally:
        mod.IMG_TAG_RE = original_tag_re
        sys.argv = saved
    if code != 0:
        sys.stdout.write(buffer.getvalue())
        return code
    summary = json.loads(buffer.getvalue())
    target = _inline_target(rest)
    if target is not None and target.is_file():
        html = target.read_text(encoding="utf-8")
        new_html, extra_inlined, extra_skipped = _inline_extra_images(
            target, html, extended_mime,
            _inline_cap_bytes(rest, "--max-single-mb", IMG_MAX_BYTES),
            _inline_cap_bytes(rest, "--max-total-mb", DOC_MAX_BYTES),
        )
        if new_html != html:
            if "--dry-run" not in rest:
                target.write_text(new_html, encoding="utf-8")
            summary["bytes_after"] = len(new_html.encode("utf-8"))
            if "--dry-run" not in rest:
                print(f"wrote {target} ({summary['bytes_after']} bytes)", file=sys.stderr)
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
        return _run_lint(rest)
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
