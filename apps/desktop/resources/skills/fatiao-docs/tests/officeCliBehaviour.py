#!/usr/bin/env python3
"""Behaviour checks for the P1-C3 office-CLI dispatch (needs neither engine nor LibreOffice).

Every check below is a REAL run: a skill script (or an inline harness) is spawned with a
controlled environment and the assertions are made on what that process actually did. The
engine payload is never required -- an injected `FATIAO_OFFICE_CLI` stub records the argv
it was handed, which is the only way to assert the two backends' *shapes* on a machine
that has neither a staged engine nor LibreOffice.

Checks
  1 precedence    FATIAO_OFFICE_CLI > bundled launcher > PATH dsoffice > PATH soffice
  2 dialect guard an argv written for the other backend is rejected, not misinterpreted
  3 recalc.py     engine branch -> `recalculate --input … --output …`, never --convert-to
  4 pptx_render   engine branch -> `convert --input … --output …`, never --convert-to
  5 fail-closed   nothing available -> a clear error, never a silent success
  6 call gate     no skill file launches LibreOffice outside the documented allowlist

Run standalone:  python3 officeCliBehaviour.py [skills-root]
Exit 0 = every check passed.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
SKILLS_ROOT = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else HERE.parents[1]
PYTHON = sys.executable or "python3"

FAILURES = []
CHECKS = 0


def check(name: str, ok: bool, detail: str = "") -> bool:
    global CHECKS
    CHECKS += 1
    if ok:
        print(f"PASS {name}")
    else:
        FAILURES.append(name)
        print(f"FAIL {name}{f' -- {detail}' if detail else ''}")
    return ok


# ── fixture helpers ─────────────────────────────────────────────────────────────────

def make_stub_office(path: Path) -> Path:
    """A stand-in for the engine launcher: records argv, copies --input to --output."""
    path.write_text(
        "#!/bin/sh\n"
        'printf "%s\\n" "$@" > "$FAKE_OFFICE_LOG"\n'
        'in=""; out=""; outdir=""; last=""\n'
        'while [ $# -gt 0 ]; do\n'
        '  case "$1" in\n'
        '    --input) in="$2"; shift 2;;\n'
        '    --output) out="$2"; shift 2;;\n'
        '    --outdir) outdir="$2"; shift 2;;\n'
        '    *) last="$1"; shift;;\n'
        '  esac\n'
        "done\n"
        '# the soffice shape names its input positionally instead of with --input\n'
        '[ -n "$in" ] || in="$last"\n'
        'if [ -n "$out" ] && [ -n "$in" ]; then cp "$in" "$out" 2>/dev/null; fi\n'
        'if [ -n "$outdir" ] && [ -n "$in" ]; then\n'
        '  stem=$(basename "$in"); stem=${stem%.*}\n'
        '  mkdir -p "$outdir"; cp "$in" "$outdir/$stem.pdf" 2>/dev/null\n'
        "fi\n"
        "exit 0\n",
        encoding="utf-8",
    )
    path.chmod(0o755)
    return path


def make_xlsx(path: Path) -> Path:
    """A minimal single-sheet xlsx holding one uncached formula (the recalc input)."""
    sheet = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        '<sheetData><row r="1"><c r="A1"><v>2</v></c><c r="B1"><v>3</v></c>'
        '<c r="C1"><f>A1+B1</f></c></row></sheetData></worksheet>'
    )
    with zipfile.ZipFile(path, "w") as z:
        z.writestr(
            "[Content_Types].xml",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
            '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
            "</Types>",
        )
        z.writestr(
            "_rels/.rels",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
            "</Relationships>",
        )
        z.writestr(
            "xl/workbook.xml",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
            'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
            '<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>',
        )
        z.writestr(
            "xl/_rels/workbook.xml.rels",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
            "</Relationships>",
        )
        z.writestr("xl/worksheets/sheet1.xml", sheet)
    return path


def make_openpyxl_stub(directory: Path) -> None:
    """A tiny openpyxl stand-in: this dev box has none, and only the summary needs it.

    It answers the exact surface recalc.py touches, so check 3 can assert the full
    success contract instead of stopping at the engine call. It is a test double, not a
    parser -- the workbook content is not what check 3 is about.
    """
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "openpyxl.py").write_text(
        "class _Cell:\n"
        "    def __init__(self, coordinate, value):\n"
        "        self.coordinate = coordinate\n"
        "        self.value = value\n"
        "\n"
        "class _Sheet:\n"
        "    def iter_rows(self):\n"
        "        return iter([[_Cell('A1', 1), _Cell('B1', 2)]])\n"
        "    def __getitem__(self, key):\n"
        "        return _Cell(key, None)\n"
        "\n"
        "class _Book:\n"
        "    sheetnames = ['Sheet1']\n"
        "    defined_names = {}\n"
        "    def __getitem__(self, name):\n"
        "        return _Sheet()\n"
        "    def close(self):\n"
        "        pass\n"
        "\n"
        "def load_workbook(path, **kwargs):\n"
        "    return _Book()\n",
        encoding="utf-8",
    )


def installed_tree(root: Path, tmp: Path) -> Path:
    """A copy of the three skills' scripts that looks like an installed skills root.

    An installed tree lives under <dataRoot>/agent/skills/<slug>/scripts, i.e. the
    sibling fatiao-docs skill is there but `<resources>/office/bin` is not -- which is
    exactly the layout needed to exercise the PATH tiers and the "nothing available"
    branch (the repo tree always has the bundled launcher on disk).
    """
    dest = tmp / "skills"
    for slug in ("fatiao-docs", "fatiao-sheets", "fatiao-slides"):
        src = root / slug / "scripts"
        if not src.is_dir():
            # fatiao-slides retired 2026-10-07 (slides moved to the open-slide
            # workspace); an installed tree legitimately lacks it now.
            continue
        shutil.copytree(
            src,
            dest / slug / "scripts",
            ignore=shutil.ignore_patterns("__pycache__"),
        )
    return dest


def run(args, env, timeout=120):
    return subprocess.run(args, capture_output=True, text=True, encoding="utf-8",
                          errors="replace", env=env, timeout=timeout)


# The stub launcher is a shell script, so it needs the real PATH (cp, dirname, ...).
# Checks that need a sanitised PATH ask for one explicitly instead.
SYSTEM_PATH = os.environ.get("PATH", "")


def path_with(*dirs):
    """A PATH whose first entries are `dirs`, still carrying the system one."""
    return os.pathsep.join([*[str(d) for d in dirs], SYSTEM_PATH])


def base_env(**overrides):
    env = {
        "PATH": SYSTEM_PATH,
        "HOME": os.environ.get("HOME", ""),
        "TMPDIR": os.environ.get("TMPDIR", ""),
        "SYSTEMROOT": os.environ.get("SYSTEMROOT", ""),
    }
    env.update(overrides)
    return env


def probe(source: str, env, cwd) -> subprocess.CompletedProcess:
    """Run an inline python snippet that imports the shared helper from `cwd`."""
    snippet = (
        "import json,sys\n"
        "sys.path.insert(0, sys.argv[1])\n"
        "from office import soffice\n"
        + source
    )
    return run([PYTHON, "-c", snippet, str(cwd)], env)


def main() -> int:
    docs_scripts = SKILLS_ROOT / "fatiao-docs" / "scripts"
    sheets_scripts = SKILLS_ROOT / "fatiao-sheets" / "scripts"
    slides_scripts = SKILLS_ROOT / "fatiao-slides" / "scripts"
    if not (docs_scripts / "office" / "soffice.py").is_file():
        print(f"FAIL the shared helper is missing: {docs_scripts / 'office' / 'soffice.py'}")
        return 1

    tmp = Path(tempfile.mkdtemp(prefix="fatiao-officecli-"))
    try:
        bins = tmp / "bins"
        bins.mkdir()
        stub_dsoffice = make_stub_office(bins / "dsoffice")
        stub_soffice = make_stub_office(bins / "soffice")
        stub_only_soffice = tmp / "bins-soffice-only"
        stub_only_soffice.mkdir()
        make_stub_office(stub_only_soffice / "soffice")
        empty_bins = tmp / "bins-empty"
        empty_bins.mkdir()
        work = tmp / "work"
        work.mkdir()
        log = tmp / "argv.log"
        pylib = tmp / "pylib"
        make_openpyxl_stub(pylib)

        bundle_launcher = SKILLS_ROOT.parent / "office" / "bin" / (
            "dsoffice.cmd" if os.name == "nt" else "dsoffice"
        )
        check("0 the bundled launcher ships in resources/office/bin",
              bundle_launcher.is_file(), f"missing {bundle_launcher}")

        # ── 1. precedence ───────────────────────────────────────────────────────────
        env = base_env(PATH=path_with(stub_only_soffice, stub_dsoffice))
        out = probe(
            "b = soffice.resolve_office_cli()\n"
            "print(json.dumps({'kind': b.kind, 'argv0': b.argv[0], 'source': b.source}))\n",
            env, docs_scripts)
        got = json.loads(out.stdout or "{}")
        check("1a the bundled launcher beats a `soffice` on PATH",
              got.get("kind") == "engine" and "bundled launcher" in got.get("source", ""),
              out.stdout + out.stderr)

        out = probe(
            "b = soffice.resolve_office_cli()\n"
            "print(json.dumps({'kind': b.kind, 'source': b.source}))\n",
            base_env(PATH=str(empty_bins), FATIAO_OFFICE_CLI=str(stub_dsoffice)), docs_scripts)
        got = json.loads(out.stdout or "{}")
        check("1b FATIAO_OFFICE_CLI wins over the bundled launcher",
              got.get("kind") == "engine" and got.get("source") == "FATIAO_OFFICE_CLI",
              out.stdout + out.stderr)

        out = probe(
            "b = soffice.resolve_office_cli()\n"
            "print(json.dumps({'kind': b.kind}))\n",
            base_env(PATH=str(empty_bins), FATIAO_OFFICE_CLI=str(stub_soffice)), docs_scripts)
        check("1c an override whose basename is `soffice` is classified as the soffice backend",
              json.loads(out.stdout or "{}").get("kind") == "soffice", out.stdout + out.stderr)

        tree = installed_tree(SKILLS_ROOT, tmp)
        out = probe(
            "b = soffice.resolve_office_cli()\n"
            "print(json.dumps({'kind': b.kind, 'source': b.source}))\n",
            base_env(PATH=path_with(bins)), tree / "fatiao-docs" / "scripts")
        got = json.loads(out.stdout or "{}")
        check("1d with no bundled launcher, `dsoffice` on PATH is the engine backend",
              got.get("kind") == "engine" and "dsoffice on PATH" in got.get("source", ""),
              out.stdout + out.stderr)

        out = probe(
            "b = soffice.resolve_office_cli()\n"
            "print(json.dumps({'kind': b.kind, 'source': b.source}))\n",
            base_env(PATH=path_with(stub_only_soffice)), tree / "fatiao-docs" / "scripts")
        got = json.loads(out.stdout or "{}")
        check("1e with neither, a user LibreOffice is still the last-resort backend",
              got.get("kind") == "soffice" and "soffice on PATH" in got.get("source", ""),
              out.stdout + out.stderr)

        # ── 2. the dialect guard ────────────────────────────────────────────────────
        out = probe(
            "engine = soffice.OfficeCli('engine', ['/nope'], 'test')\n"
            "soff = soffice.OfficeCli('soffice', ['/nope'], 'test')\n"
            "res = {}\n"
            "for label, backend, args in (\n"
            "    ('engine_with_soffice_args', engine, ['--headless', '--convert-to', 'pdf', 'x']),\n"
            "    ('soffice_with_engine_args', soff, ['convert', '--input', 'x', '--output', 'y']),\n"
            "):\n"
            "    try:\n"
            "        soffice.run_office(args, backend=backend)\n"
            "        res[label] = 'accepted'\n"
            "    except ValueError as exc:\n"
            "        res[label] = str(exc)\n"
            "print(json.dumps(res))\n",
            base_env(PATH=str(empty_bins)), docs_scripts)
        got = json.loads(out.stdout or "{}")
        check("2a engine backend + soffice argv -> ValueError naming the shape",
              "soffice-shaped" in got.get("engine_with_soffice_args", ""),
              got.get("engine_with_soffice_args", ""))
        check("2b soffice backend + engine argv -> ValueError naming the shape",
              "engine-shaped" in got.get("soffice_with_engine_args", ""),
              got.get("soffice_with_engine_args", ""))

        # ── 3. recalc.py on the engine branch ───────────────────────────────────────
        book = make_xlsx(work / "book.xlsx")
        env = base_env(PATH=path_with(bins), PYTHONPATH=str(pylib),
                       FATIAO_OFFICE_CLI=str(stub_dsoffice), FAKE_OFFICE_LOG=str(log))
        out = run([PYTHON, str(sheets_scripts / "recalc.py"), str(book), "--force"], env)
        recorded = log.read_text(encoding="utf-8").split("\n") if log.exists() else []
        recorded = [line for line in recorded if line != ""]
        result = None
        try:
            result = json.loads(out.stdout)
        except ValueError:
            pass
        check("3a recalc.py runs the engine with `recalculate --input … --output …`",
              recorded[:1] == ["recalculate"] and "--input" in recorded and "--output" in recorded,
              f"argv={recorded} stdout={out.stdout[:200]} stderr={out.stderr[:200]}")
        check("3b recalc.py never hands the engine a `--convert-to` soffice flag",
              "--convert-to" not in recorded, f"argv={recorded}")
        check("3c recalc.py writes the recalculated workbook to a fresh temp path "
              "(the engine refuses an existing --output)",
              recorded.count("--output") == 1
              and recorded[recorded.index("--output") + 1] != str(book)
              and not Path(recorded[recorded.index("--output") + 1]).exists(),
              f"argv={recorded}")
        check("3d recalc.py still returns the historical success shape",
              isinstance(result, dict) and result.get("status") == "success"
              and "total_formulas" in result,
              f"stdout={out.stdout[:300]} stderr={out.stderr[:200]}")

        # ── 4. pptx_render.py on the engine branch ──────────────────────────────────
        # fatiao-slides owned pptx_render.py; that module retired 2026-10-07 (slides
        # moved to the open-slide workspace). The scripts *directory* still exists — it
        # carries doctor.mjs / portability-audit.mjs / scaffold-workspace.mjs — so the
        # gate has to be the module file itself, not the directory.
        if (slides_scripts / "pptx_render.py").is_file():
            deck = work / "deck.pptx"
            deck.write_bytes(b"not-a-real-deck")  # stub copies it; content is irrelevant
            harness = (
                "import json, sys\n"
                "sys.path.insert(0, sys.argv[1])\n"
                "import pptx_render\n"
                "pdf = pptx_render._to_pdf(sys.argv[2], sys.argv[3])\n"
                "print(json.dumps({'pdf': pdf}))\n"
            )
            env = base_env(PATH=path_with(bins), FATIAO_OFFICE_CLI=str(stub_dsoffice),
                           FAKE_OFFICE_LOG=str(log))
            err = run([PYTHON, "-c", harness, str(slides_scripts), str(deck), str(work)], env)
            recorded = [line for line in (log.read_text(encoding="utf-8").split("\n") if log.exists() else []) if line]
            check("4a pptx_render.py converts through the engine with `convert --input … --output …`",
                  recorded[:1] == ["convert"] and "--input" in recorded and "--output" in recorded,
                  f"argv={recorded} stderr={err.stderr[:300]}")
            check("4b pptx_render.py never hands the engine a `--convert-to` soffice flag",
                  "--convert-to" not in recorded, f"argv={recorded}")

            env = base_env(PATH=path_with(stub_only_soffice), FAKE_OFFICE_LOG=str(log))
            # The COPIED tree, not the repo one: the repo always has the bundled launcher
            # on disk, so only an installed-shaped tree can reach the `soffice` tier.
            err = run([PYTHON, "-c", harness, str(tree / "fatiao-slides" / "scripts"), str(deck), str(work)], env)
            recorded = [line for line in (log.read_text(encoding="utf-8").split("\n") if log.exists() else []) if line]
            check("4c pptx_render.py keeps the LibreOffice shape when that is the backend",
                  "--convert-to" in recorded and "pdf" in recorded and "convert" not in recorded[:1],
                  f"argv={recorded} stderr={err.stderr[:300]}")
        else:
            print("SKIP 4 pptx_render checks — pptx_render.py retired 2026-10-07 "
                  "(the open-slide workspace owns slides now; the fatiao-slides scripts "
                  "dir may still exist for its other tooling)")

        # ── 5. fail-closed with nothing available ───────────────────────────────────
        book2 = make_xlsx(work / "book2.xlsx")
        env = base_env(PATH=str(empty_bins), PYTHONPATH=str(pylib),
                       FATIAO_OFFICE_CLI="", FAKE_OFFICE_LOG=str(log))
        out = run([PYTHON, str(tree / "fatiao-sheets" / "scripts" / "recalc.py"), str(book2), "--force"], env)
        try:
            result = json.loads(out.stdout)
        except ValueError:
            result = None
        msg = (result or {}).get("error", "")
        check("5a no engine and no LibreOffice -> an error, never a silent success",
              isinstance(result, dict) and "error" in result and "status" not in result
              and out.returncode != 0,
              f"rc={out.returncode} stdout={out.stdout[:200]} stderr={out.stderr[:200]}")
        check("5b that error names both ways out (FATIAO_OFFICE_CLI and soffice)",
              "FATIAO_OFFICE_CLI" in msg and "soffice" in msg, msg)

        # ── 6. the static call gate ─────────────────────────────────────────────────
        gate = run([PYTHON, str(HERE / "officeCliCallGate.py"), str(SKILLS_ROOT)], base_env())
        check("6 no skill file launches LibreOffice outside the documented allowlist",
              gate.returncode == 0,
              (gate.stdout + gate.stderr).strip()[:400])
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    print(f"\nofficeCliBehaviour: {CHECKS - len(FAILURES)}/{CHECKS} checks passed")
    return 1 if FAILURES else 0


if __name__ == "__main__":
    sys.exit(main())
