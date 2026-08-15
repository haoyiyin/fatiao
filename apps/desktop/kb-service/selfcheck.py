"""Plain-Python selfcheck for chunker. No third-party imports, no main.py import."""

import argparse
import os
import re
import sys
import tempfile
from pathlib import Path

from chunker import split_text

CHUNK = 1000
OVERLAP = 150


def _norm(s):
    return re.sub(r"\s+", " ", s).strip()


def _make_long_text():
    paras = [
        "The quick brown fox jumps over the lazy dog.",
        "今天天气很好。我们出去散步！",
        "A second paragraph with several sentences. Here is another. And a third!",
    ]
    return ("\n\n".join(paras) + "\n\n") * 30


def main():
    parser = argparse.ArgumentParser(description="chunker selfcheck")
    parser.add_argument(
        "--parsers", action="store_true", help="also run parser checks (needs deps)"
    )
    args = parser.parse_args()

    failures = []

    def run(name, fn):
        try:
            fn()
            print(f"PASS: {name}")
        except Exception as exc:  # noqa: BLE001
            print(f"FAIL: {name}: {exc}")
            failures.append(name)

    def check_chunk_size():
        text = _make_long_text()
        chunks = split_text(text, CHUNK, OVERLAP)
        assert len(chunks) > 1, "expected multiple chunks for long text"
        for i, chunk in enumerate(chunks):
            assert len(chunk) <= CHUNK, f"chunk {i} length {len(chunk)} > {CHUNK}"

    def check_overlap():
        chunks = split_text(_make_long_text(), CHUNK, OVERLAP)
        for i in range(len(chunks) - 1):
            tail = chunks[i][-OVERLAP:]
            assert chunks[i + 1].startswith(tail), f"chunks {i}/{i + 1} do not overlap"

    def check_concat():
        text = _make_long_text()
        chunks = split_text(text, CHUNK, OVERLAP)
        reconstructed = chunks[0] + "".join(c[OVERLAP:] for c in chunks[1:])
        assert _norm(reconstructed) == _norm(text), "de-overlapped concat != original"

    def check_empty():
        assert split_text("") == []
        assert split_text("   \n\t ") == []

    def check_short():
        assert split_text("hello world") == ["hello world"]

    def check_hardwrap_no_crumbs():
        # No separators: hard-wrap must not emit tiny leftover crumbs.
        text = "字" * 50_000
        chunks = split_text(text, 2000, 200)
        crumbs = [len(c) for c in chunks[:-1] if len(c) < 1000]
        assert not crumbs, f"tiny leftover chunks: {crumbs}"
        assert len(chunks) < 40, f"too many chunks for 50k chars: {len(chunks)}"

    run("chunks <= chunk_size", check_chunk_size)
    run("consecutive chunks overlap", check_overlap)
    run("de-overlapped concat equals original", check_concat)
    run("empty -> []", check_empty)
    run("short -> single chunk", check_short)
    run("hard-wrap has no tiny crumbs", check_hardwrap_no_crumbs)

    if args.parsers:
        _run_parser_checks(run)

    if failures:
        sys.exit(1)


def _write_tmp(name, content):
    d = tempfile.mkdtemp()
    p = os.path.join(d, name)
    with open(p, "w", encoding="utf-8") as fh:
        fh.write(content)
    return p


def _run_parser_checks(run):
    import parsers

    def check_sample():
        sample = Path(__file__).parent / "testdata" / "sample.txt"
        text = parsers._read_file(str(sample))
        assert text.strip(), "sample.txt parsed empty"
        assert "知识库" in text, "sample.txt missing Chinese content"

    def check_md():
        p = _write_tmp("x.md", "## Title\n\nSome **bold** text.\n")
        assert "Title" in parsers._read_file(p)

    def check_json():
        p = _write_tmp("x.json", '{"name": "测试", "n": 1}')
        out = parsers._read_file(p)
        assert "测试" in out and "name" in out

    def check_csv():
        p = _write_tmp("x.csv", "a,b\n1,2\n")
        assert "a\tb" in parsers._read_file(p)

    def check_yaml():
        p = _write_tmp("x.yaml", "name: test\nitems:\n  - a\n  - b\n")
        assert "name" in parsers._read_file(p)

    def check_html():
        p = _write_tmp("x.html", "<html><body><p>hello</p><p>world</p></body></html>")
        out = parsers._read_file(p)
        assert "hello" in out and "world" in out

    def check_ipynb():
        nb = (
            '{"cells": ['
            '{"cell_type": "markdown", "source": ["# Hi\\n", "there"]}, '
            '{"cell_type": "code", "source": "print(1)\\n", "outputs": []}'
            '], "nbformat": 4, "nbformat_minor": 5}'
        )
        p = _write_tmp("x.ipynb", nb)
        out = parsers._read_file(p)
        assert "Hi" in out and "print(1)" in out

    def check_unsupported():
        p = _write_tmp("x.xyz", "x")
        try:
            parsers._read_file(p)
        except parsers.UnsupportedFormat as exc:
            assert exc.ext == ".xyz"
        else:
            raise AssertionError("expected UnsupportedFormat")

    run("sample.txt parses non-empty", check_sample)
    run("md inline parse", check_md)
    run("json inline parse", check_json)
    run("csv inline parse", check_csv)
    run("yaml inline parse", check_yaml)
    run("html inline parse", check_html)
    run("ipynb inline parse", check_ipynb)
    run("unsupported ext raises UnsupportedFormat", check_unsupported)


if __name__ == "__main__":
    main()
