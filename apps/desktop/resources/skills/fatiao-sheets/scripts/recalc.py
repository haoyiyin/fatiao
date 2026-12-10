"""Recalculate every formula in a spreadsheet, rewriting it in place.

Original work for the Fatiao desktop app.
Copyright (C) 2026 haoyiyin
SPDX-License-Identifier: AGPL-3.0-only

Two backends, chosen by the shared helper ``office.soffice``:

* the **bundled engine** — ``dsoffice recalculate`` keeps the formulas and
  writes real cached values. Preferred whenever it is present.
* a **user LibreOffice** — the historical Basic-macro + throwaway-profile route.
  Kept as a fallback because a machine may already have it, and because the
  engine payload can be absent (unstaged build, unsupported host).

The two CLIs take different arguments; the helper owns that difference
(``run_office`` / ``engine_recalculate_args``), so this file never builds a
command line for a specific backend itself.
"""

from __future__ import annotations

import contextlib
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import uuid
import zipfile
from pathlib import Path

_HERE = Path(__file__).resolve().parent
_SKILLS_ROOT = _HERE.parent.parent  # <skills>/<slug>/scripts -> <skills>

HELPER_MISSING = (
    "the shared office helper (fatiao-docs/scripts/office/soffice.py) is not installed "
    "next to this skill; enable the fatiao-docs skill"
)

MACRO_FILENAME = "Module1.xba"

# Used when the resolved soffice binary disappears between resolution and launch.
# The "nothing at all" case reports the helper's own message instead so both
# texts name the ways out rather than only `soffice`.
SOFFICE_MISSING = (
    "no office engine and no LibreOffice found: set FATIAO_OFFICE_CLI (the bundled "
    "dsoffice launcher) or install LibreOffice so that its 'soffice' is on PATH"
)

MAX_LOCATIONS = 100

# A reference that reaches into another workbook, e.g. '[1]Sheet'!A1.
EXTERNAL_REF_RE = re.compile(r"""(?<![\w"\[])'?\[\d+\][^!"\[\]]*'?!""")

RECALCULATE_MACRO = """<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE script:module PUBLIC "-//OpenOffice.org//DTD OfficeDocument 1.0//EN" "module.dtd">
<script:module xmlns:script="http://openoffice.org/2000/script" script:name="Module1" script:language="StarBasic">
    Sub RecalculateAndSave()
      ThisComponent.calculateAll()
      ThisComponent.store()
      ThisComponent.close(True)
    End Sub
</script:module>"""


def _office_helper():
    """The shared ``office.soffice`` module (owned by fatiao-docs), or ``None``.

    Skills install as flat siblings, and a directly-run script only has its own
    ``scripts`` dir on ``sys.path``; add the sibling's when needed. Imported on
    first use so a missing helper is one clear error, not a traceback before
    ``--help``.
    """
    try:
        from office import soffice  # noqa: PLC0415 - lazy by design

        return soffice
    except ImportError:
        pass

    sibling = _SKILLS_ROOT / "fatiao-docs" / "scripts"
    try:
        if (sibling / "office" / "soffice.py").is_file():
            sys.path.insert(0, str(sibling))
            from office import soffice  # noqa: PLC0415 - lazy by design

            return soffice
    except OSError:  # pragma: no cover - defensive
        pass
    return None


def _load_workbook(path, **kwargs):
    """openpyxl, imported on demand (only the post-run summary needs it)."""
    from openpyxl import load_workbook  # noqa: PLC0415 - lazy by design

    return load_workbook(path, **kwargs)


def _stamp(path):
    info = os.stat(path)
    return info.st_mtime_ns, info.st_size


def external_links_at_risk(filename):
    """Cells whose external-link formula lost its cached value (openpyxl drops it)."""
    try:
        with zipfile.ZipFile(filename) as archive:
            names = archive.namelist()
    except (zipfile.BadZipFile, OSError):
        return []
    if not any(name.startswith("xl/externalLinks/") for name in names):
        return []

    with contextlib.ExitStack() as stack:
        formulas = _load_workbook(filename, data_only=False)
        stack.callback(formulas.close)
        values = _load_workbook(filename, data_only=True)
        stack.callback(values.close)

        external_names = [
            name
            for name, defined in formulas.defined_names.items()
            if isinstance(getattr(defined, "value", None), str)
            and EXTERNAL_REF_RE.search(defined.value)
        ]
        name_pattern = (
            re.compile(r"\b(" + "|".join(re.escape(n) for n in external_names) + r")\b")
            if external_names
            else None
        )

        at_risk = []
        for sheet_name in formulas.sheetnames:
            sheet = formulas[sheet_name]
            if not hasattr(sheet, "iter_rows"):
                continue
            cached = values[sheet_name]
            for row in sheet.iter_rows():
                for cell in row:
                    value = cell.value
                    if not (isinstance(value, str) and value.startswith("=")):
                        continue
                    reaches_out = EXTERNAL_REF_RE.search(value) or (
                        name_pattern and name_pattern.search(value)
                    )
                    if reaches_out and cached[cell.coordinate].value is None:
                        at_risk.append(f"{sheet_name}!{cell.coordinate}")
        return at_risk


def setup_libreoffice_macro(profile_dir: Path, timeout=30):
    """Create a throwaway profile and install the recalculation macro in it."""
    office = _office_helper()
    if office is None:
        return None, HELPER_MISSING
    url = profile_dir.as_uri()
    try:
        office.run_soffice(
            ["--headless", "--terminate_after_init", f"-env:UserInstallation={url}"],
            capture_output=True,
            timeout=timeout,
        )
    except FileNotFoundError:
        return None, SOFFICE_MISSING
    except subprocess.TimeoutExpired:
        return (
            None,
            "LibreOffice timed out creating its profile; formulas were NOT recalculated",
        )

    macro_dir = profile_dir / "user" / "basic" / "Standard"
    if not macro_dir.exists():
        return (
            None,
            "LibreOffice did not create a usable profile; formulas were NOT recalculated",
        )

    try:
        (macro_dir / MACRO_FILENAME).write_text(RECALCULATE_MACRO, encoding="utf-8")
    except OSError as exc:
        return None, f"Could not install the recalculation macro: {exc}"

    return url, None


def recalc(filename, timeout=30, force=False):
    """Recalculate ``filename`` in place and return the historical JSON shape."""
    if not Path(filename).exists():
        return {"error": f"File {filename} does not exist"}

    absolute = str(Path(filename).absolute())
    if not os.access(absolute, os.W_OK):
        return {
            "error": f"{filename} is not writable; recalculation rewrites the file in place"
        }

    office = _office_helper()
    if office is None:
        return {"error": HELPER_MISSING}
    backend = office.resolve_office_cli()
    if backend is None:
        return {"error": office.office_cli_missing_message()}

    if backend.kind == "soffice":
        # Only the LibreOffice route needs the shim/profile environment prepared;
        # the engine launcher carries its own.
        try:
            office.get_soffice_env()
        except Exception as exc:  # noqa: BLE001 - surfaced to the user as text
            return {"error": f"Could not prepare the LibreOffice environment: {exc}"}

    if not force:
        try:
            at_risk = external_links_at_risk(filename)
        except Exception as exc:  # noqa: BLE001
            return {"error": f"Could not inspect {filename} for external links: {exc}"}
        if at_risk:
            shown = at_risk[:MAX_LOCATIONS]
            return {
                "error": (
                    "Refusing to recalculate: this workbook links to another workbook, and "
                    f"{len(at_risk)} linked cell(s) have lost their cached value (openpyxl strips "
                    "these on save). Recalculating would resolve them to #NAME? and delete the "
                    "external links for good. Copy those cells' values from the original file "
                    "before saving, or pass --force to accept the loss. Charts and conditional "
                    "formats can hold external references too, so this list may not be exhaustive."
                ),
                "external_link_cells": shown,
                "external_link_cells_truncated": max(0, len(at_risk) - len(shown)),
            }

    if backend.kind == "engine":
        return _recalc_with_engine(filename, absolute, timeout, office, backend)

    with tempfile.TemporaryDirectory(
        prefix="recalc-lo-profile-", ignore_cleanup_errors=True
    ) as profile_dir:
        return _recalc_with_profile(
            filename, absolute, timeout, Path(profile_dir), office
        )


def _timeout_message(seconds):
    return (
        f"LibreOffice timed out after {seconds}s; formulas were NOT recalculated. "
        "Re-run with a longer timeout."
    )


def _discard(path: Path):
    try:
        path.unlink()
    except OSError:
        pass


def _recalc_with_engine(filename, absolute, timeout, office, backend):
    """Recalculate through the bundled engine CLI, then swap the result in.

    The engine refuses an ``--output`` that already exists, so the workbook is
    written to a fresh sibling and ``os.replace``d over the original. Keeping it
    in the same directory makes the rename atomic, so a half-written file is
    never visible at ``filename``.
    """
    target = Path(absolute)
    # The engine infers the output format from the extension; a bare temp name
    # is rejected as unsupported-format. Mirror .ods, otherwise write .xlsx.
    suffix = ".ods" if target.suffix.lower() == ".ods" else ".xlsx"
    staging = target.with_name(
        f".{target.name}.recalc-{os.getpid()}-{uuid.uuid4().hex[:8]}{suffix}"
    )
    if staging.exists():  # pragma: no cover - uuid collision
        return {"error": f"refusing to reuse an existing temporary path: {staging}"}

    before = _stamp(absolute)
    original_mode = target.stat().st_mode & 0o7777
    timeout_ms = max(5000, int(timeout * 1000))

    try:
        result = office.run_office(
            office.engine_recalculate_args(absolute, str(staging), timeout_ms=timeout_ms),
            timeout=timeout + 15,
            backend=backend,
            capture_output=True,
            text=True,
        )
    except subprocess.TimeoutExpired:
        _discard(staging)
        return {"error": _timeout_message(timeout)}
    except (OSError, ValueError) as exc:
        _discard(staging)
        return {"error": f"Could not run the office engine: {exc}"}

    if result.returncode != 0:
        _discard(staging)
        detail = (result.stderr or "").strip() or f"office engine exited {result.returncode}"
        return {"error": f"LibreOffice failed to recalculate: {detail}"}

    try:
        if not staging.is_file() or staging.stat().st_size == 0:
            _discard(staging)
            return {
                "error": (
                    "The office engine exited cleanly but produced no workbook, so nothing was "
                    "recalculated. Check that the input is a readable spreadsheet, then retry."
                )
            }
        os.replace(staging, absolute)
    except OSError as exc:
        _discard(staging)
        return {"error": f"Could not replace {filename} with the recalculated workbook: {exc}"}

    try:
        os.chmod(absolute, original_mode)
    except OSError:  # pragma: no cover - best effort, the engine writes 0600
        pass

    return _summarize(filename, before)


def _recalc_with_profile(filename, absolute, timeout, profile_dir: Path, office):
    started = time.monotonic()
    profile_url, error = setup_libreoffice_macro(profile_dir, timeout=timeout)
    if error:
        return {"error": error}

    remaining = max(5, int(timeout - (time.monotonic() - started)))
    before = _stamp(absolute)

    # Flag-first LibreOffice argv. The helper rejects this shape if the backend
    # is the engine, which is how the two dialects stay apart.
    arguments = [
        "--headless",
        "--norestore",
        f"-env:UserInstallation={profile_url}",
        "vnd.sun.star.script:Standard.Module1.RecalculateAndSave"
        "?language=Basic&location=application",
        absolute,
    ]

    try:
        result = office.run_office(
            arguments, timeout=remaining + 15, capture_output=True, text=True
        )
    except subprocess.TimeoutExpired:
        return {"error": _timeout_message(remaining)}
    except FileNotFoundError:
        return {"error": SOFFICE_MISSING}

    if result.returncode != 0:
        detail = (result.stderr or "").strip() or f"soffice exited {result.returncode}"
        return {"error": f"LibreOffice failed to recalculate: {detail}"}

    return _summarize(filename, before)


def _summarize(filename, before):
    """Post-run checks shared by both backends (result shape unchanged)."""
    if _stamp(filename) == before:
        return {
            "error": (
                "LibreOffice exited cleanly but never rewrote the file, so nothing was "
                "recalculated. Check that no other LibreOffice instance is running, then retry."
            )
        }

    try:
        workbook = _load_workbook(filename, data_only=True)

        excel_errors = [
            "#VALUE!",
            "#DIV/0!",
            "#REF!",
            "#NAME?",
            "#NULL!",
            "#NUM!",
            "#N/A",
        ]
        locations = {error: [] for error in excel_errors}
        total_errors = 0

        for sheet_name in workbook.sheetnames:
            sheet = workbook[sheet_name]
            if not hasattr(sheet, "iter_rows"):
                continue
            for row in sheet.iter_rows():
                for cell in row:
                    if cell.value is None or not isinstance(cell.value, str):
                        continue
                    for error in excel_errors:
                        if error in cell.value:
                            locations[error].append(f"{sheet_name}!{cell.coordinate}")
                            total_errors += 1
                            break

        result = {
            "status": "success" if total_errors == 0 else "errors_found",
            "total_errors": total_errors,
            "error_summary": {},
        }
        for error, found in locations.items():
            if not found:
                continue
            entry = {"count": len(found), "locations": found[:MAX_LOCATIONS]}
            if len(found) > MAX_LOCATIONS:
                entry["locations_truncated"] = len(found) - MAX_LOCATIONS
            result["error_summary"][error] = entry

        workbook.close()

        formula_book = _load_workbook(filename, data_only=False)
        formula_count = 0
        for sheet_name in formula_book.sheetnames:
            sheet = formula_book[sheet_name]
            if not hasattr(sheet, "iter_rows"):
                continue
            for row in sheet.iter_rows():
                for cell in row:
                    if (
                        isinstance(cell.value, str)
                        and cell.value.startswith("=")
                    ):
                        formula_count += 1
        formula_book.close()

        result["total_formulas"] = formula_count
        return result

    except Exception as exc:  # noqa: BLE001 - historical contract returns text
        return {"error": str(exc)}


def main():
    force = "--force" in sys.argv[1:]
    args = [argument for argument in sys.argv[1:] if argument != "--force"]

    if not args:
        print("Usage: python recalc.py <excel_file> [timeout_seconds] [--force]")
        print("\nRecalculates all formulas in an Excel file using LibreOffice")
        print("\nReturns JSON with error details:")
        print("  - status: 'success' or 'errors_found'")
        print("  - total_errors: Total number of Excel errors found")
        print("  - total_formulas: Number of formulas in the file")
        print("  - error_summary: Breakdown by error type with locations")
        print("    - #VALUE!, #DIV/0!, #REF!, #NAME?, #NULL!, #NUM!, #N/A")
        print("\nOn any failure the JSON has an 'error' key and no 'status'.")
        print("--force recalculates even when it would destroy external links.")
        return 1

    filename = args[0]
    timeout = int(args[1]) if len(args) > 1 else 30

    result = recalc(filename, timeout, force=force)
    print(json.dumps(result, indent=2))
    return 1 if "error" in result else 0


if __name__ == "__main__":
    sys.exit(main())
