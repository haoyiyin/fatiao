#!/usr/bin/env python3
"""Inspect and fill AcroForm fields in a PDF.

Original work for the Fatiao desktop app.
Copyright (C) 2026 haoyiyin
SPDX-License-Identifier: AGPL-3.0-only

Subcommands
  list-fields  print the interactive fields as JSON (names are the contract)
  fill         apply a JSON object of {fieldName: value} and write a new PDF

The input is never modified; `fill` always writes a new file. Checkbox and
radio groups expect the on-state name reported by `list-fields` (a plain
"true"/"false" is mapped to the nearest on-state when one exists).
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path


def _pypdf():
    try:
        import pypdf  # noqa: PLC0415 - keep --help usable without the dependency
    except ImportError:
        sys.stderr.write("pypdf is required: pip install pypdf\n")
        raise SystemExit(2)
    return pypdf


def _reader(path):
    pypdf = _pypdf()
    reader = pypdf.PdfReader(str(path))
    if reader.is_encrypted:
        try:
            reader.decrypt("")
        except Exception:
            pass
    return reader


def _field_type(obj) -> str:
    """Human name for /FT plus the button flavour from /Ff."""
    ft = str(obj.get("/FT", "")).lstrip("/")
    if ft == "Btn":
        flags = int(obj.get("/Ff", 0) or 0)
        if flags & (1 << 16):
            return "pushbutton"
        if flags & (1 << 15):
            return "radio"
        return "checkbox"
    return {"Tx": "text", "Ch": "choice", "Sig": "signature"}.get(ft, ft or "unknown")


def _on_states(obj) -> list[str]:
    """The non-Off appearance keys of a button field."""
    states: list[str] = []
    for key in ("/AP",):
        appearance = obj.get(key)
        if not appearance:
            continue
        for dictionary in appearance.values():
            try:
                for name in dictionary.keys():
                    state = str(name).lstrip("/")
                    if state != "Off":
                        states.append(state)
            except Exception:
                continue
    return sorted(set(states))


def collect_fields(reader) -> list[dict]:
    try:
        raw = reader.get_fields() or {}
    except Exception:
        return []
    fields = []
    for name, obj in raw.items():
        entry = {
            "name": name,
            "type": _field_type(obj),
            "value": obj.get("/V"),
        }
        states = _on_states(obj)
        if states:
            entry["on_states"] = states
        options = obj.get("/Opt")
        if options:
            entry["options"] = [str(option) for option in options]
        fields.append(entry)
    return fields


def cmd_list_fields(args) -> int:
    reader = _reader(Path(args.input))
    fields = collect_fields(reader)
    print(json.dumps({"file": args.input, "fields": fields}, indent=2, ensure_ascii=False))
    if not fields:
        sys.stderr.write("(no AcroForm fields found)\n")
    return 0


def _coerce(field_obj, value):
    """Map booleans and on/off words onto a real appearance state."""
    states = _on_states(field_obj) if field_obj is not None else []
    if isinstance(value, bool):
        value = "true" if value else "false"
    text = str(value)
    if states:
        if text in states:
            return text
        if text.strip().lower() in ("true", "1", "yes", "on", "checked"):
            return states[0]
        if text.strip().lower() in ("false", "0", "no", "off", "unchecked"):
            return "/Off"
    return text


def cmd_fill(args) -> int:
    source = Path(args.input)
    if not source.is_file():
        sys.stderr.write(f"no such file: {source}\n")
        return 2
    try:
        data = json.loads(Path(args.data).read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        sys.stderr.write(f"could not read {args.data}: {exc}\n")
        return 2
    if not isinstance(data, dict):
        sys.stderr.write("the data file must hold a JSON object of field -> value\n")
        return 2

    pypdf = _pypdf()
    reader = _reader(source)
    try:
        all_fields = reader.get_fields() or {}
    except Exception:
        all_fields = {}
    missing = [name for name in data if name not in all_fields]
    values = {
        name: _coerce(all_fields.get(name), value) for name, value in data.items()
    }

    writer = pypdf.PdfWriter()
    writer.append(reader)
    try:
        writer.set_need_appearances_writer(True)
    except Exception:
        pass
    for page in writer.pages:
        try:
            writer.update_page_form_field_values(page, values, auto_regenerate=False)
        except TypeError:
            writer.update_page_form_field_values(page, values)

    out = Path(args.output)
    out.parent.mkdir(parents=True, exist_ok=True)
    with out.open("wb") as fh:
        writer.write(fh)

    filled = sorted(name for name in data if name not in missing)
    report = {"output": str(out), "filled": filled}
    if missing:
        report["unknown_fields"] = sorted(missing)
    print(json.dumps(report, indent=2, ensure_ascii=False))
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="pdf_forms.py",
        description="Inspect and fill AcroForm fields.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    listing = sub.add_parser("list-fields", help="print the fields as JSON")
    listing.add_argument("input")
    listing.set_defaults(func=cmd_list_fields)

    fill = sub.add_parser("fill", help="apply a JSON mapping to the fields")
    fill.add_argument("input")
    fill.add_argument("--data", required=True, help="JSON file: {fieldName: value}")
    fill.add_argument("-o", "--output", required=True)
    fill.set_defaults(func=cmd_fill)
    return parser


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    try:
        return args.func(args)
    except (OSError, ValueError) as exc:
        sys.stderr.write(f"error: {exc}\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
