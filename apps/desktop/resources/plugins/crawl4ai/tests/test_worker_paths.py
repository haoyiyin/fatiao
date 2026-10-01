#!/usr/bin/env python3
"""crawl4ai worker regression: screenshot paths must not collide (issue #7 F03/N5),
plus the F15 parameter receipt / empty-content hard error.

`worker.py` imports crawl4ai at module level, so the test stubs those modules and
exec's the real file — the shipped bytes are what runs, not a copy.

    python tests/test_worker_paths.py
"""

from __future__ import annotations

import base64
import sys
import tempfile
import types
from pathlib import Path

HERE = Path(__file__).resolve().parent
WORKER = HERE.parent / "worker.py"

failures = 0


def check(name: str, cond: bool, detail: str = "") -> None:
    global failures
    if cond:
        print(f"PASS {name}")
    else:
        failures += 1
        print(f"FAIL {name} {detail}")


# ── load the real worker.py with crawl4ai stubbed out ────────────────────────
SOURCE = WORKER.read_text(encoding="utf-8")

# Every crawl4ai (sub)module the file imports, dotted names included, must exist as
# a package-shaped stub; module-level attributes are stubbed generically below.
import re  # noqa: E402

modules = {"crawl4ai"}
for line in SOURCE.splitlines():
    m = re.match(r"\s*from\s+(crawl4ai[\w.]*)\s+import\s+(.+)", line)
    if m:
        parent = m.group(1)
        modules.add(parent)
        for name in (n.strip().split(" as ")[0] for n in m.group(2).split(",")):
            if name and name != "*":
                parts = parent.split(".")
                modules.add(".".join(parts + [name]) if name[0].islower() else parent)
    m = re.match(r"\s*import\s+(crawl4ai[\w.]*)", line)
    if m:
        modules.add(m.group(1))

for mod in sorted(modules):
    stub = types.ModuleType(mod)
    stub.__path__ = []  # type: ignore[attr-defined] - makes it a package
    stub.__getattr__ = lambda _name: type(_name, (), {})  # type: ignore[attr-defined]
    sys.modules.setdefault(mod, stub)

ns: dict = {"__name__": "worker_under_test"}
exec(compile(SOURCE, str(WORKER), "exec"), ns)  # noqa: S102 - the point is to run the shipped file

write_screenshot = ns["_write_screenshot"]
url_token = ns["_url_token"]
empty_content = ns["EmptyContent"]

shot = base64.b64decode(base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"page"))

with tempfile.TemporaryDirectory(prefix="crawl4ai-worker-") as tmp:
    out = Path(tmp)
    base = "http://127.0.0.1:8734/render/page-1.html"
    slices = [f"{base}#/{n}" for n in (1, 2, 3)] + [f"{base}?n=4", base]

    paths = []
    for n, url in enumerate(slices):
        # distinct payload per slice: an overwrite would be visible as identical bytes
        payload = base64.b64encode(shot + bytes([n])).decode("ascii")
        paths.append(write_screenshot(str(out), url, payload))

    check("every slice returns a path", all(p for p in paths), str(paths))
    check("all five slices are distinct files", len(set(paths)) == 5, str(paths))
    check("all five files exist on disk", all(Path(p).exists() for p in paths), str(paths))
    bodies = [Path(p).read_bytes() for p in paths]
    check("no slice overwrote another (bytes differ)", len(set(bodies)) == 5)
    check(
        "file name carries a URL token",
        all("-" + url_token(u) in Path(p).name for p, u in zip(paths, slices)),
        str([Path(p).name for p in paths]),
    )
    check("the same URL is stable across calls", url_token(slices[1]) == url_token(slices[1]))
    check("fragment alone changes the token", url_token(slices[0]) != url_token(slices[1]))
    check("query alone changes the token", url_token(slices[0]) != url_token(slices[3]))
    stem = Path(paths[0]).name.split("-" + url_token(slices[0]))[0]
    check(
        "path is still the readable part of the name",
        stem.startswith("render-page-1") and Path(paths[0]).name.endswith(".png"),
        Path(paths[0]).name,
    )
    check(
        "the foldered host is kept",
        Path(paths[0]).parent == out / "127.0.0.1-8734",
        str(Path(paths[0]).parent),
    )

    # A pre-existing file at the same name must not be clobbered (last-resort dedupe).
    again = write_screenshot(str(out), slices[1], base64.b64encode(shot + b"x").decode("ascii"))
    check("a repeat write does not clobber the existing file", again != paths[1] and Path(again).exists())

# ── F15: the effective-parameter receipt and the empty-content hard error ─────
check("worker defines EmptyContent", empty_content is not None)
check(
    "fetch echoes the effective parameters",
    'payload["effective"] = {' in SOURCE and '"max-chars": max_chars' in SOURCE,
)
check(
    "crawl echoes the effective parameters",
    '"effective": {\n            "start_url": url,' in SOURCE,
)
check(
    "an empty body raises instead of returning success",
    "raise EmptyContent(" in SOURCE
    and "if not payload[\"markdown\"].strip():" in SOURCE,
)
check(
    "the error tells the model not to invent data",
    "Do NOT substitute remembered numbers" in SOURCE,
)
check(
    "the error carries the effective params for diagnosis",
    "effective={json.dumps(payload['effective']" in SOURCE,
)
fetch_body = SOURCE.split("async def op_fetch(")[1].split("async def op_crawl(")[0]
check(
    "the empty check runs before anything is written to disk",
    fetch_body.index("raise EmptyContent(") < fetch_body.index("_write_page("),
)
check(
    "the saved page keeps the untruncated body",
    '_write_page(out_dir, payload["url"] or url, payload["title"], full)' in fetch_body,
)

print(f"test_worker_paths: {'OK' if failures == 0 else str(failures) + ' FAILED'}")
sys.exit(1 if failures else 0)
