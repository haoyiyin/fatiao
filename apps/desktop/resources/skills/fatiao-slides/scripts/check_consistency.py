#!/usr/bin/env python3
"""Consistency gate for the fatiao-slides skill (issue #7 R03/R04 acceptance).

One authoritative wording per concept - the docs and the scripts are compared here so
they cannot drift again. Everything is measured from the files, nothing is hand-kept.

    scripts/check_consistency.py            # human report, exit 1 on any failure
    scripts/check_consistency.py --json     # machine-readable
"""

from __future__ import annotations

import argparse
import ast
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

# A `deck.py <name>` / `deck.sh <name>` / `deck.ps1 <name>` command in the docs must
# name a real subcommand (the launcher forms are how the docs actually call the skill -
# `"$SKILL/deck.sh" lint deck.html`). They are the model's only interface; `deck.py verify`
# reads exactly like a command and used to pass every gate because only referenced
# *files* were checked, never the subcommand set (D-7). The scan is case-sensitive on
# the name: `deck.py Check` fails at the dispatcher, so the gate has to see it too
# (issue #7 D-7 follow-up). The optional quote covers `deck.sh" lint`.
DECK_SUBCOMMAND_RE = re.compile(r"\b(?P<launcher>deck\.(?:py|sh|ps1))[\"']?\s+([A-Za-z][A-Za-z0-9-]*)\b")

def check_deck_subcommands(problems: list[str], deck) -> int:
    """Every `deck.py|deck.sh|deck.ps1 <subcommand>` the docs name must exist in deck.py."""
    known = set(getattr(deck, "SUBCOMMANDS", ()))
    if not known:
        problems.append("deck.py no longer exposes SUBCOMMANDS")
        return 0
    seen = 0
    for doc in doc_files():
        text = doc.read_text(encoding="utf-8")
        rel = doc.relative_to(ROOT) if doc.is_relative_to(ROOT) else doc
        for m in DECK_SUBCOMMAND_RE.finditer(text):
            seen += 1
            if m.group(2) not in known:
                line = text.count("\n", 0, m.start()) + 1
                problems.append(
                    f"{rel}:{line}: `{m.group('launcher')} {m.group(2)}` is not a subcommand "
                    f"(known: {', '.join(sorted(known))})"
                )
    return seen


# A bare interpreter invocation: `python "C:\...\python.exe"` (quoted), the older
# `python scripts/review.py` shape (unquoted - how the docs actually drifted) and
# `python -m …`. Prose mentions (`has no `python` on PATH`, `python-pptx`) do not match.
BARE_PYTHON_RE = re.compile(r"""\bpython3?\s+(?:["']|-m\b|(?:-\S+\s+)*\S*\.py\b)""")

def find_bare_python(text: str) -> list[tuple[int, str]]:
    """(line number, stripped line) for every bare interpreter invocation in `text`."""
    hits: list[tuple[int, str]] = []
    for number, line in enumerate(text.split("\n"), 1):
        if BARE_PYTHON_RE.search(line):
            hits.append((number, line.strip()))
    return hits

def check_no_bare_python(problems: list[str]) -> int:
    """Docs must not call a bare interpreter: the target machine's PATH has none.

    Both shapes count: `python "…python.exe"` (the quoted form the old check saw)
    and `python scripts/review.py` (the unquoted form that was left in blocks.md /
    review.md while the gate stayed green).
    """
    offenders: list[str] = []
    for doc in doc_files():
        rel = doc.relative_to(ROOT) if doc.is_relative_to(ROOT) else doc
        for number, line in find_bare_python(doc.read_text(encoding="utf-8")):
            offenders.append(f"{rel}:{number}: {line[:90]}")
    if offenders:
        problems.append("docs still call a bare python interpreter:\n    " + "\n    ".join(offenders))
    return len(offenders)


def lint_range_problems(text: str, top: int, rel: str, required: bool = False) -> list[str]:
    """`H1-Hn` claims in `text` must all name the range lint-deck.py enforces.

    With `required=True` (SKILL.md) the range must also be present, not just correct.
    """
    ranges = {m.group(1) for m in re.finditer(r"H1\s*[–—-]\s*H(\d+)", text)}
    if not ranges:
        return [f"{rel} does not state the hard-rule range (H1-H{top})"] if required else []
    if ranges != {str(top)}:
        shown = sorted(f"H1-H{r}" for r in ranges)
        return [f"{rel} states hard-rule range {shown} but lint-deck.py enforces H1-H{top}"]
    return []

def check_lint_rules(problems: list[str]) -> int:
    """The rule ids the code enforces are the rule ids the docs list (issue #7 R10).

    `lint-deck.py` is the single source of truth (`RULE_ORDER`); `constraints.md` must
    document every entry, and *every* doc (not just SKILL.md) must state the matching
    `H1-Hn` range - three different rule/theme totals were once in circulation, and a
    model reads the wrong range as permission.
    """
    lint = _module("fatiao_lint_consistency", "lint-deck.py")
    rules = list(getattr(lint, "RULE_ORDER", []))
    if not rules:
        problems.append("lint-deck.py no longer exposes RULE_ORDER")
        return 0
    # H3a-d are documented as (a)-(d) bullets inside the H3 section, so compare per base rule.
    base = sorted({re.match(r"H\d+", r).group(0) for r in rules})
    top = max(int(r[1:]) for r in base)
    constraints = (ROOT / "references" / "constraints.md").read_text(encoding="utf-8")
    undocumented = [r for r in base if not re.search(rf"^#+\s*{r}\b", constraints, re.M)]
    if undocumented:
        problems.append("references/constraints.md does not document rule(s): " + ", ".join(undocumented))
    for doc in doc_files():
        rel = doc.relative_to(ROOT) if doc.is_relative_to(ROOT) else doc
        problems.extend(
            lint_range_problems(
                doc.read_text(encoding="utf-8"), top, str(rel),
                required=doc.name == "SKILL.md",
            )
        )
    return len(rules)


def check_slot_contracts(problems: list[str]) -> int:
    """Every `templates/slots/*.json` contract names a real template that carries its slots."""
    slots_dir = ROOT / "templates" / "slots"
    contracts = sorted(slots_dir.glob("*.json"))
    if not contracts:
        problems.append("templates/slots/ has no contracts")
        return 0
    for contract in contracts:
        rel = contract.relative_to(ROOT)
        try:
            spec = json.loads(contract.read_text(encoding="utf-8"))
        except Exception as exc:  # noqa: BLE001
            problems.append(f"{rel}: invalid JSON ({exc})")
            continue
        family = spec.get("family")
        if family != contract.stem:
            problems.append(f"{rel}: family {family!r} != file stem {contract.stem!r}")
        template = ROOT / str(spec.get("template") or "")
        if not template.is_file():
            problems.append(f"{rel}: template {spec.get('template')!r} does not exist")
            continue
        text = template.read_text(encoding="utf-8")
        if not re.search(r'data-family\s*=\s*["\']%s["\']' % re.escape(str(family)), text):
            problems.append(f"{template.relative_to(ROOT)}: missing data-family=\"{family}\"")
        ids = [s.get("id") for s in spec.get("slots", []) if isinstance(s, dict) and s.get("id")]
        if not ids:
            problems.append(f"{rel}: no slots")
        for slot_id in ids:
            if not re.search(r'data-slot\s*=\s*["\']%s["\']' % re.escape(str(slot_id)), text):
                problems.append(f"{template.relative_to(ROOT)}: slot {slot_id!r} has no data-slot element")
    return len(contracts)


def check_reference_docs(problems: list[str], skill_text: str) -> int:
    """The P1 references exist and SKILL.md points at them; no doc cites a missing file."""
    for rel in ("references/slots.md", "references/review.md"):
        if not (ROOT / rel).is_file():
            problems.append(f"missing {rel}")
        elif rel not in skill_text:
            problems.append(f"SKILL.md does not point at {rel}")
    refs: set[str] = set()
    for doc in doc_files():
        for m in re.finditer(r"\breferences/[\w.-]+\.md\b", doc.read_text(encoding="utf-8")):
            refs.add(m.group(0))
    missing = sorted(r for r in refs if not (ROOT / r).is_file())
    if missing:
        problems.append("docs reference missing files: " + ", ".join(missing))
    return len(refs)


# Every wording the docs use to quote a measured catalog count. Anything else that
# merely puts a number next to a catalog noun (a corpus multiplication like
# `5 themes x 5 starter pages`, a composition budget like `needs ≥4 families`) is not
# a stats claim and is deliberately not matched. `**39** ids` and the
# `the 20 are the 16 family pages` decomposition are matched because both are live
# in SKILL.md and drifted green under the earlier shapes (issue #7 R03 acceptance).
_STAT_KEYS_EQ_RE = re.compile(r"\b(themes|display_face|families|single_page|full_decks)\s*=\s*(\d+)\b")
_BOLD_CLAIM_RE = re.compile(r"\*\*\s*(\d+)\s+(themes?|families|single[- ]pages?|full[ -]decks?)\b", re.I)
_BOLD_ID_CLAIM_RE = re.compile(r"\*\*\s*(\d+)\s*\*\*\s+ids?\b", re.I)  # `lists all **39** ids`
# `the 20 are the 16 family pages plus a, b` (the FAMILIES decomposition). The
# optional `family pages` tail also catches the number-only mutation the r2 verifier
# used (`21 are the 17`) - the full phrase was the only shape the gate knew before.
_FAMILY_PAGES_RE = re.compile(
    r"\b(?:the\s+)?(\d+)\s+are\s+the\s+(\d+)(?:\s+family\s+pages)?\b"
    r"(?P<plus>\s+plus\s+(?P<slugs>(?:`[a-z0-9-]+`[\s,]*)+))?",
    re.I,
)
_THE_CLAIM_RE = re.compile(r"\bThe\s+(\d+)\s+(families|themes?)\b")
_OF_THEMES_RE = re.compile(r"\b(\d+)\s+of\s+the\s+(\d+)\s+themes\b")
_OF_THEM_RE = re.compile(r"\b(\d+)\s+of\s+them\s+carry\s+their\s+own\s+display\s+face\b")
_CARRY_DISPLAY_RE = re.compile(r"\b(\d+)\s+carry\s+their\s+own\s+display\s+face\b")
_PLAIN_CLAIM_RE = re.compile(
    r"(?<![<>=≥≤~])\b(\d+)\s+(themes?|families|single[- ]pages?|full[ -]decks?)\b(?!\s*[x×]\s*\d)",
    re.I,
)
_STAT_WORD = {
    "themes": "themes", "theme": "themes",
    "families": "families",
    "single-page": "single_page", "single-pages": "single_page",
    "single page": "single_page", "single pages": "single_page",
    "full-deck": "full_decks", "full-decks": "full_decks",
    "full deck": "full_decks", "full decks": "full_decks",
}

def find_stat_claims(text: str) -> list[tuple[str, int, str]]:
    """(stat key, quoted number, snippet) for every measured-count claim in `text`."""
    claims: list[tuple[str, int, str]] = []

    def add(key: str, value: str, snippet: str) -> None:
        claims.append((key, int(value), " ".join(snippet.split())))

    for m in _STAT_KEYS_EQ_RE.finditer(text):          # `themes=39 display_face=25 …`
        add(m.group(1), m.group(2), m.group(0))
    for m in _BOLD_CLAIM_RE.finditer(text):            # `**39 themes**`
        add(_STAT_WORD[m.group(2).lower()], m.group(1), m.group(0))
    for m in _BOLD_ID_CLAIM_RE.finditer(text):         # `deck.py themes … all **39** ids`
        add("themes", m.group(1), m.group(0))
    for m in _FAMILY_PAGES_RE.finditer(text):          # `the 20 are the 16 family pages plus a, b`
        add("families", m.group(1), m.group(0))
    for m in _THE_CLAIM_RE.finditer(text):             # `### The 20 families`
        add(_STAT_WORD[m.group(2).lower()], m.group(1), m.group(0))
    for m in _OF_THEMES_RE.finditer(text):             # `25 of the 39 themes`
        add("display_face", m.group(1), m.group(0))
        add("themes", m.group(2), m.group(0))
    for m in _OF_THEM_RE.finditer(text):               # `25 of them carry their own display face`
        add("display_face", m.group(1), m.group(0))
    for m in _CARRY_DISPLAY_RE.finditer(text):         # `25 carry their own display face`
        add("display_face", m.group(1), m.group(0))
    for m in _PLAIN_CLAIM_RE.finditer(text):           # `39 themes`, `16 families`, …
        add(_STAT_WORD[m.group(2).lower()], m.group(1), m.group(0))
    return list(dict.fromkeys(claims))

def stat_claim_problems(text: str, stats: dict[str, int], rel: str) -> list[str]:
    """One problem per claim in `text` whose number differs from the measured stat."""
    problems: list[str] = []
    for key, claimed, snippet in find_stat_claims(text):
        if claimed != stats[key]:
            problems.append(f"{rel}: quotes {snippet!r} but `deck.py stats` says {key}={stats[key]}")
    # `the 20 are the 16 family pages plus <k named slugs>`: the total must equal the
    # measured family count (checked above) and the pair must decompose - 16 + 4 = 20.
    # Without this the second number drifted green (16 -> 17 kept the gate quiet).
    for m in _FAMILY_PAGES_RE.finditer(text):
        named = len(re.findall(r"`[a-z0-9-]+`", m.group("slugs") or ""))
        total, pages = int(m.group(1)), int(m.group(2))
        if named and pages + named != total:
            problems.append(
                f"{rel}: says {pages} family pages + {named} named layouts, but the total is {total}"
            )
    return problems

def check_stats_numbers(assemble, problems: list[str], skill_text: str) -> int:
    """Every catalog count the docs quote must equal what `deck.py stats` measures.

    The old check only looked for the digits *somewhere* in the file, so replacing one
    of several occurrences of `20` (the bold `**20 families**`, the `### The 20
    families` heading, the stats line's `families=20`) went unnoticed while another
    `20` kept the substring test green. Here every claim shape is read and compared.
    """
    stats = assemble.stats()
    missing = [k for k in stats if f"{k}=" not in skill_text]
    if missing:
        problems.append(
            "SKILL.md does not quote the measured catalog numbers (`deck.py stats`): "
            + ", ".join(missing)
        )
    total = 0
    for doc in doc_files():
        text = doc.read_text(encoding="utf-8")
        rel = doc.relative_to(ROOT) if doc.is_relative_to(ROOT) else doc
        total += len(find_stat_claims(text))
        problems.extend(stat_claim_problems(text, stats, str(rel)))
    return total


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
        encoding="utf-8",
        errors="replace",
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
            encoding="utf-8",
            errors="replace",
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


# The launcher must assign the pin itself (a comment or another codec is not a pin) and
# must do it before the first interpreter call. `deck.sh` exports the pin once at the top;
# `deck.ps1` can only pin inside `Invoke-DeckPython` (it restores the caller's value on the
# way out), so every interpreter call has to be a call *of* that wrapper. Both shapes were
# evadable once (issue #7 S1 repair): the pin's text moved into a here-string still matched
# the old regex, and a direct `& $c $deck` line let the pinless call through. The check
# below is structural - it reads code, not any line that happens to say utf-8.
LAUNCHER_PINS = {
    "deck.sh": (
        re.compile(r"(?m)^[ \t]*(?:export[ \t]+)?PYTHONIOENCODING=utf-8[ \t]*$"),
        re.compile(r"\bexec[ \t]+[\"$]"),
    ),
    "deck.ps1": (
        re.compile(r"(?m)^[ \t]*\$env:PYTHONIOENCODING[ \t]*=[ \t]*['\"]utf-8['\"][ \t]*$", re.I),
        re.compile(r"(?m)^[ \t]*Invoke-DeckPython[ \t]*\{"),
    ),
}

PS1_HERESTRING_RE = re.compile(r"@(['\"])[ \t]*\r?\n.*?^[ \t]*\1@", re.S | re.M)
PS1_COMMENT_RE = re.compile(r"(?m)^[ \t]*#[^\n]*")
PS1_DECK_ASSIGN_RE = re.compile(r"^[ \t]*\$deck[ \t]*=")
PS1_WRAPPED_CALL_RE = re.compile(r"^[ \t]*Invoke-DeckPython[ \t]*\{[^\n]*\}[ \t]*$")

def _ps1_code(text: str) -> str:
    """deck.ps1 with comments and here-string payloads removed: those lines are data,
    not code, and a literal copy of the pin assignment inside one used to satisfy the
    launcher gate (issue #7 S1 repair). Newlines are kept so line numbers stay valid."""
    return PS1_COMMENT_RE.sub("", PS1_HERESTRING_RE.sub(
        lambda m: "\n" * m.group(0).count("\n"), text))

def _ps1_function_body(text: str, name: str) -> str | None:
    """The `{ … }` body of `function <name> …`, brace-counted, or None when undefined."""
    head = re.search(rf"(?m)^[ \t]*function[ \t]+{re.escape(name)}\b", text)
    if head is None:
        return None
    start = text.find("{", head.end())
    if start < 0:
        return None
    depth = 0
    for i in range(start, len(text)):
        if text[i] == "{":
            depth += 1
        elif text[i] == "}":
            depth -= 1
            if depth == 0:
                return text[start : i + 1]
    return None

def _ps1_wrapper_problems(text: str) -> list[str]:
    """Text-level deck.ps1 wrapper checks, so the tests can mutate a copy."""
    pin, invocation = LAUNCHER_PINS["deck.ps1"]
    code = _ps1_code(text)
    problems: list[str] = []
    body = _ps1_function_body(code, "Invoke-DeckPython")
    if body is None:
        problems.append("deck.ps1 does not define Invoke-DeckPython to wrap the interpreter call")
    elif pin.search(body) is None:
        problems.append("deck.ps1 does not assign PYTHONIOENCODING=utf-8 inside Invoke-DeckPython")
    # Every use of the deck path must be the assignment or a wrapper call; a direct
    # `& $c $deck` runs the child without the pin the wrapper would have set.
    for lineno, line in enumerate(code.splitlines(), 1):
        if not re.search(r"\$deck\b|deck\.py", line) or PS1_DECK_ASSIGN_RE.match(line):
            continue
        if not PS1_WRAPPED_CALL_RE.match(line):
            problems.append(
                f"deck.ps1:{lineno} calls the interpreter outside Invoke-DeckPython "
                f"(PYTHONIOENCODING would not be pinned): {line.strip()}"
            )
    match = pin.search(code)
    call = invocation.search(code)
    if match is None:
        problems.append("deck.ps1 does not assign PYTHONIOENCODING=utf-8 for the python child")
    elif call is not None and call.start() < match.start():
        problems.append("deck.ps1 calls the interpreter before assigning PYTHONIOENCODING=utf-8")
    return problems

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
        # The python child's console codec comes from PYTHONIOENCODING; without a real
        # assignment a GBK caller code page decides the decode (issue #7 S1).
        if name == "deck.ps1":
            problems.extend(_ps1_wrapper_problems(text))
            continue
        pin, invocation = LAUNCHER_PINS[name]
        match = pin.search(text)
        call = invocation.search(text)
        if match is None:
            problems.append(f"{name} does not assign PYTHONIOENCODING=utf-8 for the python child")
        elif call is not None and call.start() < match.start():
            problems.append(f"{name} calls the interpreter before assigning PYTHONIOENCODING=utf-8")
    return ok

def _launcher_probes(name: str, text: str) -> list[str]:
    """The interpreter candidates a launcher probes, as the tokens that appear in it.

    `deck.sh` spells them as double-quoted `"$APPDATA/…"` / `"$HOME/…"` strings; `deck.ps1`
    spells them as single-quoted path tails (each carrying a backslash) that it joins onto
    `$env:APPDATA` at runtime, so its generated diagnostic embeds them verbatim too.
    """
    if name.endswith(".ps1"):
        return re.findall(r"'([^'\n]*\\[^'\n]*python[^'\n]*)'", text, re.I)
    return re.findall(r'"(\$(?:APPDATA|HOME)/[^"\n]*python[^"\n]*)"', text, re.I)


def check_launcher_diagnostics(problems: list[str], root: Path = ROOT) -> int:
    """Each launcher's "no python" text must name every candidate it probes, and only those.

    deck.sh once printed a fabricated `knowledge|pyruntime/runtime/venv/bin/python3` (an extra
    `runtime/`) and omitted the real `~/.local/share/Fatiao/knowledge/runtime/venv` candidate;
    deck.ps1 printed the same impossible `knowledge|pyruntime` concatenation and dropped two of
    its four candidates. This is the one diagnostic a stuck user gets, so every probed path is
    compared literally against the message and the fabricated joined path is rejected outright
    (issue #7 D-NEW9).
    """
    total = 0
    for name in ("deck.sh", "deck.ps1"):
        path = root / name
        if not path.is_file():
            problems.append(f"missing {name}")
            continue
        text = path.read_text(encoding="utf-8")
        marker = "no python interpreter found"
        if marker not in text:
            problems.append(f"{name} lost its no-python diagnostic")
            continue
        diagnostic = text[text.index(marker):]
        probes = _launcher_probes(name, text)
        if not probes:
            problems.append(
                f"{name} declares no interpreter candidates to compare against its diagnostic"
            )
            continue
        total += len(probes)
        missing = [probe for probe in probes if probe not in diagnostic]
        if missing:
            problems.append(
                f"{name} no-python text does not name candidate(s) it probes: " + ", ".join(missing)
            )
        if re.search(r"knowledge\s*\|\s*pyruntime", diagnostic):
            problems.append(f"{name} no-python text contains a fabricated `knowledge|pyruntime` path")
    return total

# A doc that calls the skill through `$SKILL` must define it once (issue #7 D-NEW8): 33
# documented command lines used it, defined nowhere, so a literal copy failed with
# `No such file or directory`. One assignment per doc (POSIX and PowerShell) keeps every
# example runnable.
SKILL_ASSIGN_RE = re.compile(r"(?m)^\s*(?:export\s+)?SKILL=|\$env:SKILL\s*=")

def check_skill_variable_docs(problems: list[str]) -> int:
    checked = 0
    for doc in doc_files():
        text = doc.read_text(encoding="utf-8")
        if "$SKILL" not in text and "$env:SKILL" not in text:
            continue
        checked += 1
        if not SKILL_ASSIGN_RE.search(text):
            rel = doc.relative_to(ROOT) if doc.is_relative_to(ROOT) else doc
            problems.append(
                f"{rel} uses $SKILL but never defines it "
                '(add `SKILL="…"` / `$env:SKILL = …` next to the first command)'
            )
    return checked


def _subprocess_aliases(tree: ast.Module) -> tuple[set[str], set[str]]:
    """Module aliases (`import subprocess as sp`) and direct names (`from subprocess import run`)."""
    modules: set[str] = set()
    functions: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name == "subprocess":
                    modules.add(alias.asname or alias.name)
        elif isinstance(node, ast.ImportFrom) and node.module == "subprocess":
            for alias in node.names:
                functions.add(alias.asname or alias.name)
    return modules, functions

def _is_subprocess_call(node: ast.Call, modules: set[str], functions: set[str]) -> bool:
    if isinstance(node.func, ast.Name):
        return node.func.id in functions
    return (
        isinstance(node.func, ast.Attribute)
        and isinstance(node.func.value, ast.Name)
        and node.func.value.id in modules
    )

def check_subprocess_encoding(problems: list[str]) -> int:
    """Every subprocess call that captures or decodes output must pin UTF-8 (issue #7 S1).

    Without `encoding=`, text mode decodes the child's output with the parent locale
    codec: on a cp936/GBK Windows box that raised UnicodeDecodeError and left
    `CompletedProcess.stdout/stderr` as None, so the caller crashed on the next `in`.
    `capture_output=True` without `text=` is bytes mode - nothing decodes here, but the
    tree has no bytes-capturing call and bytes mode is one `.decode()` default away from
    the same locale decode, so the gate stays fail-closed. Aliases, `universal_newlines`,
    `encoding=None`, non-UTF-8 codecs and `**kwargs` splats are all resolved or reported.
    """
    checked = 0
    for path in sorted(ROOT.rglob("*.py")):
        rel = path.relative_to(ROOT)
        try:
            source = path.read_text(encoding="utf-8")
        except (UnicodeDecodeError, OSError) as exc:
            problems.append(f"{rel}: unreadable for the subprocess-encoding gate: {exc}")
            continue
        try:
            tree = ast.parse(source)
        except SyntaxError as exc:
            problems.append(f"{rel}: unparseable for the subprocess-encoding gate: {exc}")
            continue
        modules, functions = _subprocess_aliases(tree)
        for node in ast.walk(tree):
            if not (isinstance(node, ast.Call) and _is_subprocess_call(node, modules, functions)):
                continue
            checked += 1
            kwargs = {k.arg: k for k in node.keywords}
            reasons: list[str] = []
            if any(k.arg is None for k in node.keywords):
                reasons.append("**kwargs hides whether the capture is pinned")
            if any(name in kwargs for name in ("text", "capture_output", "universal_newlines")):
                if "encoding" not in kwargs:
                    reasons.append("text/capture without encoding='utf-8'")
            if "encoding" in kwargs:
                value = kwargs["encoding"].value
                if isinstance(value, ast.Constant) and value.value is None:
                    reasons.append("encoding=None lets the locale codec decide")
                elif isinstance(value, ast.Constant) and isinstance(value.value, str):
                    if value.value.lower() not in ("utf-8", "utf8"):
                        reasons.append(f"encoding={value.value!r} is not UTF-8")
                else:
                    reasons.append("encoding is not a literal; the codec cannot be verified")
            if reasons:
                call = node.func.attr if isinstance(node.func, ast.Attribute) else node.func.id
                problems.append(f"{rel}:{node.lineno} {call}(): " + "; ".join(reasons))
    return checked

def check_console_hygiene(problems: list[str]) -> int:
    """Every script must pin its own console to UTF-8 (issue #7 S1 follow-up).

    `runner.py` provides the helper; the other scripts call it. A child left on the
    locale codec (cp936 on the delivery box) makes every parent that now decodes with
    `encoding='utf-8'` render its non-ASCII diagnostics as U+FFFD - regress.py embeds
    deck text in its issue descriptions, so a missing call is user-visible noise.
    """
    checked = 0
    for path in sorted((ROOT / "scripts").glob("*.py")):
        if path.name == "runner.py":
            continue
        checked += 1
        if not re.search(r"(?m)^\s*reconfigure_stdio\(\)\s*$", path.read_text(encoding="utf-8")):
            problems.append(f"scripts/{path.name} does not call reconfigure_stdio()")
    return checked

def main() -> int:
    reconfigure_stdio()
    ap = argparse.ArgumentParser(description="fatiao-slides docs/scripts consistency gate")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    assemble = _module("fatiao_assemble_consistency_main", "assemble_deck.py")
    deck = _module("fatiao_deck_consistency_main", "deck.py")
    skill_text = (ROOT / "SKILL.md").read_text(encoding="utf-8")
    problems: list[str] = []
    details = {
        "audience_names": check_audiences(assemble, problems),
        "script_refs": check_script_refs(problems),
        "deck_subcommands": check_deck_subcommands(problems, deck),
        "reference_docs": check_reference_docs(problems, skill_text),
        "bare_python": check_no_bare_python(problems),
        "lint_rules": check_lint_rules(problems),
        "slot_contracts": check_slot_contracts(problems),
        "stats_numbers": check_stats_numbers(assemble, problems, skill_text),
        "wrappers": check_wrappers(problems),
        "launcher_diagnostics": check_launcher_diagnostics(problems),
        "skill_variable_docs": check_skill_variable_docs(problems),
        "subprocess_encoding": check_subprocess_encoding(problems),
        "console_hygiene": check_console_hygiene(problems),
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
