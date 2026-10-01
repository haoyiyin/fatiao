#!/usr/bin/env python3
"""Runtime resolution + console hygiene for every fatiao-slides script.

The delivery environment is a Windows desktop app: PATH has **no** `python`,
`python3` or `bash` (measured on the target machine), and the interpreter that
actually carries the dependencies is the one Fatiao downloads into its dataRoot.
A skill that calls bare `python` therefore fails before it starts.

Everything here is stdlib-only so it works from any interpreter that can run the
skill at all. `deck.ps1` / `deck.sh` mirror the same candidate order in shell;
`probe_capabilities()` is what `deck.py doctor` prints.
"""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

APP_NAME = "Fatiao"

_HERE = Path(__file__).resolve().parent
_SKILLS_ROOT = _HERE.parent.parent  # <skills>/<slug>/scripts -> <skills>


def _office_helper():
    """The shared `office.soffice` module (owned by the fatiao-docs skill), or None.

    Same reason as in recalc.py / pptx_render.py: a skill script only has its OWN
    scripts dir on sys.path, so the sibling fatiao-docs scripts dir has to be added
    before `import office`. Never raises -- `doctor` must keep working without it.
    """
    try:
        from office import soffice

        return soffice
    except ImportError:
        pass
    sibling = _SKILLS_ROOT / "fatiao-docs" / "scripts"
    try:
        if (sibling / "office" / "soffice.py").is_file():
            sys.path.insert(0, str(sibling))
            from office import soffice

            return soffice
    except OSError:  # pragma: no cover - defensive
        pass
    return None


def reconfigure_stdio() -> None:
    """Force UTF-8 on both console streams.

    A GBK console turned every Chinese note into `??` (the skill's notes and
    templates are full of Chinese) and, worse, could raise UnicodeEncodeError
    mid-print. `errors="replace"` keeps diagnostics readable instead of dying.
    """
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
        except Exception:
            pass


def _fatiao_roots() -> list[Path]:
    roots: list[Path] = []
    appdata = os.environ.get("APPDATA")  # Windows
    if appdata:
        roots.append(Path(appdata) / APP_NAME)
    xdg = os.environ.get("XDG_DATA_HOME")
    home = Path.home()
    roots.append(home / "Library" / "Application Support" / APP_NAME)  # macOS
    if xdg:
        roots.append(Path(xdg) / APP_NAME)
    roots.append(home / ".local" / "share" / APP_NAME)  # Linux
    out: list[Path] = []
    for r in roots:
        if r not in out:
            out.append(r)
    return out


# Relative interpreter locations inside a Fatiao dataRoot, in the order the
# knowledge pack and the ddgs/crawl4ai packs create them. The pbs/extracted
# copies are the raw python-build-standalone trees the packs download.
_ROOT_RELATIVE = (
    ("knowledge", "runtime", "venv", "Scripts", "python.exe"),
    ("pyruntime", "venv", "Scripts", "python.exe"),
    ("knowledge", "runtime", "pbs", "extracted", "python", "python.exe"),
    ("pyruntime", "pbs", "extracted", "python", "python.exe"),
    ("knowledge", "runtime", "venv", "bin", "python3"),
    ("pyruntime", "venv", "bin", "python3"),
)


def interpreter_candidates() -> list[Path]:
    """Candidate interpreters, best first, de-duplicated.

    Order (issue #7 R01): the running interpreter, then the app's own runtimes,
    then whatever PATH offers. PATH is last on purpose — it is the one that is
    usually empty on the target machine.
    """
    out: list[Path] = []
    if sys.executable:
        out.append(Path(sys.executable))
    for root in _fatiao_roots():
        for rel in _ROOT_RELATIVE:
            out.append(root.joinpath(*rel))
    path_env = os.environ.get("PATH", "")
    for name in ("python3", "python"):
        for entry in path_env.split(os.pathsep):
            if not entry:
                continue
            cand = Path(entry) / name
            out.append(cand)
    seen: set[str] = set()
    uniq: list[Path] = []
    for p in out:
        key = str(p)
        if key in seen:
            continue
        seen.add(key)
        uniq.append(p)
    return uniq


def find_interpreter() -> Path | None:
    for cand in interpreter_candidates():
        try:
            if cand.is_file():
                return cand
        except OSError:
            continue
    return None


def candidate_report() -> str:
    """One line per candidate with an exists/seen marker — used in failures."""
    lines = []
    exe = str(Path(sys.executable)) if sys.executable else "(none)"
    lines.append(f"  running interpreter: {exe}")
    for cand in interpreter_candidates():
        try:
            mark = "ok" if cand.is_file() else "-"
        except OSError:
            mark = "-"
        lines.append(f"  [{mark}] {cand}")
    return "\n".join(lines)


def probe_capabilities(python: Path | None = None) -> dict[str, object]:
    """What the resolved interpreter can actually do. Never raises.

    `deck.py doctor` prints this and SKILL.md's capability table mirrors it.
    """
    exe = python or (Path(sys.executable) if sys.executable else None)
    info: dict[str, object] = {
        "python": str(exe) if exe else None,
        "version": sys.version.split()[0],
        "python_pptx": None,
        "libreoffice": None,
    }
    if exe is not None:
        try:
            proc = subprocess.run(
                [
                    str(exe),
                    "-c",
                    "import pptx, importlib.metadata as m; print(m.version('python-pptx'))",
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=30,
            )
            if proc.returncode == 0:
                info["python_pptx"] = proc.stdout.strip() or "unknown"
        except Exception:
            info["python_pptx"] = None
    info["office_backend"] = None
    office = _office_helper()
    # A sibling fatiao-docs that is PRESENT but stale (an older office.soffice without
    # this attribute) raises AttributeError, not ImportError — and that used to escape
    # here and kill `doctor` (measured on the real machine: exit 1 with
    # "module 'office.soffice' has no attribute 'resolve_office_cli'"). The helper's own
    # contract is "never raises -- doctor must keep working without it", so any failure
    # to resolve degrades to MISSING instead of taking the whole command down.
    try:
        backend = office.resolve_office_cli() if office is not None else None
    except Exception:  # noqa: BLE001 - a broken sibling skill must not break doctor
        backend = None
    if backend is not None:
        # `libreoffice` keeps its historical key (deck.py doctor prints the line and
        # SKILL.md's capability table mirrors it). It now names whichever backend won
        # -- the bundled engine CLI is NOT LibreOffice, so the new key says which.
        info["libreoffice"] = backend.argv[0]
        info["office_backend"] = backend.kind
    return info
