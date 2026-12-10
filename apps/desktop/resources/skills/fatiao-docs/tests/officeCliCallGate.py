#!/usr/bin/env python3
"""Gate: no skill Python may launch LibreOffice without going through the resolver.

WHY AN AST AND NOT A GREP
A string search cannot tell "this code runs soffice" from "this comment mentions
soffice", and a comment is exactly what the P1-C3 port left behind in several files.
So this walks the real syntax tree and flags a LibreOffice literal only when it is
*reached by a process-launching call*: either directly in the call's arguments or
through a simple local assignment that the call passes along
(`cmd = ["soffice", ...]` ... `subprocess.run(cmd)` — the shape the old recalc.py
used and the shape a grep would miss if the literal sat three lines above the call).

Run standalone:  python3 officeCliCallGate.py [skills-root]
Exit 0 = clean, 1 = at least one bypass (each printed with file:line).
"""
from __future__ import annotations

import ast
import sys
from pathlib import Path

# Binaries that mean "LibreOffice", not the bundled engine CLI (launched as `dsoffice`).
LIBREOFFICE_LITERALS = frozenset(
    {"soffice", "soffice.exe", "soffice.com", "libreoffice", "libreoffice.exe"}
)

# Calls that launch a process (or probe for one on PATH). Bare names are included for the
# shared helper's own entry points, so `run_soffice(["soffice", ...])` is caught too.
LAUNCHERS = frozenset(
    {
        "subprocess.run", "subprocess.Popen", "subprocess.call", "subprocess.check_call",
        "subprocess.check_output", "subprocess.getoutput", "subprocess.getstatusoutput",
        "os.system", "os.popen", "os.execl", "os.execle", "os.execlp", "os.execlpe",
        "os.execv", "os.execve", "os.execvp", "os.execvpe", "os.spawnl", "os.spawnle",
        "os.spawnlp", "os.spawnlpe", "os.spawnv", "os.spawnve", "os.spawnvp", "os.spawnvpe",
        "shutil.which",
    }
)
LAUNCHERS_BARE = frozenset({"Popen", "run_soffice", "run_office", "which"})

# Files allowed to hold a LibreOffice literal, with the reason a reviewer can check.
ALLOWED = {
    "fatiao-docs/scripts/office/soffice.py":
        "the shared resolver: it owns the last-resort `soffice` fallback (run_soffice)",
    "fatiao-docs/scripts/accept_changes.py":
        "the bundled engine has no accept-tracked-changes operation (see its docstring)",
}


def _dotted(node: ast.AST) -> str:
    """`subprocess.run` for an Attribute chain, `Popen` for a bare Name, else ''."""
    parts = []
    cur = node
    while isinstance(cur, ast.Attribute):
        parts.append(cur.attr)
        cur = cur.value
    if isinstance(cur, ast.Name):
        parts.append(cur.id)
    return ".".join(reversed(parts))


def _literals(node: ast.AST) -> set:
    """Every string constant anywhere under `node` (list/tuple/dict/binop nests included)."""
    out = set()
    for child in ast.walk(node):
        if isinstance(child, ast.Constant) and isinstance(child.value, str):
            out.add(child.value)
    return out


def _assigned_literals(tree: ast.AST) -> dict:
    """name -> literal strings of a simple module/function-level assignment.

    Deliberately over-approximate (module-wide, no dataflow): the gate must not miss a
    literal that merely travelled through a variable, and a false positive here is a
    one-line allowlist entry, not a silent bypass.
    """
    out: dict = {}
    for node in ast.walk(tree):
        if isinstance(node, (ast.Assign, ast.AnnAssign)) and isinstance(node.value, ast.AST):
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            lits = _literals(node.value)
            for target in targets:
                for sub in ast.walk(target):
                    if isinstance(sub, ast.Name):
                        out.setdefault(sub.id, set()).update(lits)
    return out


def violations_in_source(source: str, filename: str = "<test>") -> list:
    """Every LibreOffice literal reached by a launcher call in this source."""
    tree = ast.parse(source, filename=filename)
    assigns = _assigned_literals(tree)
    found = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        name = _dotted(node.func)
        if name not in LAUNCHERS and name not in LAUNCHERS_BARE:
            continue
        reached = set()
        for arg in list(node.args) + [kw.value for kw in node.keywords]:
            reached |= _literals(arg)
            for sub in ast.walk(arg):
                if isinstance(sub, ast.Name):
                    reached |= assigns.get(sub.id, set())
        hits = reached & LIBREOFFICE_LITERALS
        if hits:
            found.append((filename, node.lineno, name, sorted(hits)))
    return found


def scan(skills_root: Path) -> list:
    """All violations under `skills_root` (the allowlist is applied by the caller)."""
    found = []
    for path in sorted(skills_root.rglob("*.py")):
        if "__pycache__" in path.parts:
            continue
        rel = path.relative_to(skills_root).as_posix()
        if rel in ALLOWED:
            continue
        try:
            source = path.read_text(encoding="utf-8")
        except OSError as exc:  # pragma: no cover - unreadable file
            found.append((rel, 0, "unreadable", [str(exc)]))
            continue
        try:
            found.extend(violations_in_source(source, rel))
        except SyntaxError as exc:  # pragma: no cover - a broken skill file
            found.append((rel, exc.lineno or 0, "syntax-error", [str(exc)]))
    return found


def main(argv) -> int:
    skills_root = Path(argv[1]).resolve() if len(argv) > 1 else Path(__file__).resolve().parents[2]

    # The allowlist is a promise about real files: if one is renamed away the gate must
    # say so, otherwise it silently stops covering the file it was written for.
    problems = []
    for rel, why in ALLOWED.items():
        if not (skills_root / rel).is_file():
            problems.append(f"allowlist entry no longer exists ({rel}: {why})")

    # Prove the detector actually fires before trusting a clean run.
    sample = 'import subprocess\ncmd = ["soffice", "--headless"]\nsubprocess.run(cmd)\n'
    if not violations_in_source(sample, "<self-test>"):
        problems.append("self-test failed: the detector missed a plain `soffice` launch")
    clean = 'import subprocess\nsubprocess.run(["dsoffice", "capabilities", "--json"])\n'
    if violations_in_source(clean, "<self-test>"):
        problems.append("self-test failed: the detector flagged the engine CLI (`dsoffice`)")

    found = scan(skills_root)
    for rel, line, call, hits in found:
        problems.append(f"{rel}:{line} launches {call} with {hits}")

    if problems:
        for p in problems:
            print(f"FAIL {p}")
        return 1
    checked = len([p for p in skills_root.rglob("*.py") if "__pycache__" not in p.parts])
    print(f"PASS office-call gate: {checked} python file(s) scanned, "
          f"{len(ALLOWED)} documented allowlist entry(ies)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
