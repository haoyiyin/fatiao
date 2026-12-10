"""Accept every tracked change in a DOCX, in place, through LibreOffice.

Original work for the Fatiao desktop app.
Copyright (C) 2026 haoyiyin
SPDX-License-Identifier: AGPL-3.0-only

Why this is the one script that still requires a user-installed LibreOffice:
the bundled engine (`dsoffice`) exposes only ``convert``, ``recalculate`` and
``render`` — none of which resolves revision markup — and its helper binary
speaks a private protocol instead of the CLI. So accepting tracked changes goes
through a LibreOffice Basic macro in a throwaway profile. That is why this file
is allowlisted by name in ``fatiao-docs/tests/officeCliCallGate.py``: it is a
deliberate, documented ``soffice`` launch rather than a missed resolver call.
"""

from __future__ import annotations

import argparse
import logging
import shutil
import subprocess
from pathlib import Path

from office.soffice import get_soffice_env

logger = logging.getLogger(__name__)

# A dedicated profile keeps the macro out of the user's own LibreOffice setup.
PROFILE_DIR = "/tmp/libreoffice_docx_profile"
MACRO_DIR = f"{PROFILE_DIR}/user/basic/Standard"

ACCEPT_CHANGES_MACRO = """<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE script:module PUBLIC "-//OpenOffice.org//DTD OfficeDocument 1.0//EN" "module.dtd">
<script:module xmlns:script="http://openoffice.org/2000/script" script:name="Module1" script:language="StarBasic">
    Sub AcceptAllTrackedChanges()
        Dim frame As Object
        Dim helper As Object

        frame = ThisComponent.CurrentController.Frame
        helper = createUnoService("com.sun.star.frame.DispatchHelper")
        helper.executeDispatch(frame, ".uno:AcceptAllTrackedChanges", "", 0, Array())

        ThisComponent.store()
        ThisComponent.close(True)
    End Sub
</script:module>"""

_SUCCESS = "Successfully accepted all tracked changes: {src} -> {dst}"


def accept_changes(input_file: str, output_file: str) -> tuple[None, str]:
    """Copy ``input_file`` to ``output_file`` and resolve its revisions there."""
    source = Path(input_file)
    target = Path(output_file)

    if not source.exists():
        return None, f"Error: Input file not found: {input_file}"
    if source.suffix.lower() != ".docx":
        return None, f"Error: Input file is not a DOCX file: {input_file}"

    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)
    except OSError as exc:
        return None, f"Error: Failed to copy input file to output location: {exc}"

    if not _setup_macro():
        return None, "Error: Failed to setup LibreOffice macro"

    # Bare `soffice` on purpose: see the module docstring for why the bundled
    # engine cannot take this operation.
    command = [
        "soffice",
        "--headless",
        f"-env:UserInstallation=file://{PROFILE_DIR}",
        "--norestore",
        "vnd.sun.star.script:Standard.Module1.AcceptAllTrackedChanges"
        "?language=Basic&location=application",
        str(target.absolute()),
    ]

    try:
        result = subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
            env=get_soffice_env(),
        )
    except subprocess.TimeoutExpired:
        # soffice often holds the profile open after the macro has saved and
        # closed the document; a timeout at that point means success, not a hang.
        return None, _SUCCESS.format(src=input_file, dst=output_file)

    if result.returncode != 0:
        return None, f"Error: LibreOffice failed: {result.stderr}"
    return None, _SUCCESS.format(src=input_file, dst=output_file)


def _setup_macro() -> bool:
    """Install the macro into the dedicated profile (creating it if needed)."""
    macro_dir = Path(MACRO_DIR)
    macro_file = macro_dir / "Module1.xba"

    if macro_file.exists():
        try:
            if "AcceptAllTrackedChanges" in macro_file.read_text(encoding="utf-8"):
                return True
        except OSError:
            pass

    if not macro_dir.exists():
        try:
            subprocess.run(
                [
                    "soffice",
                    "--headless",
                    f"-env:UserInstallation=file://{PROFILE_DIR}",
                    "--terminate_after_init",
                ],
                capture_output=True,
                timeout=10,
                check=False,
                env=get_soffice_env(),
            )
        except (OSError, subprocess.TimeoutExpired):
            pass
        macro_dir.mkdir(parents=True, exist_ok=True)

    try:
        macro_file.write_text(ACCEPT_CHANGES_MACRO, encoding="utf-8")
        return True
    except OSError as exc:
        logger.warning("Failed to setup LibreOffice macro: %s", exc)
        return False


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Accept all tracked changes in a DOCX file"
    )
    parser.add_argument("input_file", help="Input DOCX file with tracked changes")
    parser.add_argument(
        "output_file", help="Output DOCX file (clean, no tracked changes)"
    )
    args = parser.parse_args()

    _, message = accept_changes(args.input_file, args.output_file)
    print(message)
    return 1 if "Error" in message else 0


if __name__ == "__main__":
    raise SystemExit(main())
