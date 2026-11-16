#!/usr/bin/env python3
"""test_worker_mcp — the pack's real MCP server, driven over real pipes.

`worker.py` is spawned as a subprocess and spoken to with newline-delimited
JSON-RPC 2.0 exactly like the desktop adapter does: initialize,
notifications/initialized, tools/list, tools/call. The exchange is real; only the
crawl4ai *library* is stubbed (the pack cannot ship crawl4ai in-repo, and this
test must run on a machine with no venv). That keeps the assertions about what
matters here — payload shape, output files, error states and framing — instead of
about a browser.

Covered: fetch payload + out-dir file, max-chars truncation, screenshot naming
for URL fragments (issue #7 F03/N5), the empty-content hard error (F15), crawl
file-per-page + index.md + duplicate canonicalisation, and protocol hygiene
(every stdout line is a JSON-RPC frame; a tool error never kills the server).

Run: python3 apps/desktop/resources/plugins/crawl4ai/tests/test_worker_mcp.py
"""

import asyncio
import base64
import hashlib
import json
import os
import queue
import subprocess
import sys
import tempfile
import threading
from pathlib import Path

HERE = Path(__file__).resolve().parent
PACK = HERE.parent
WORKER = PACK / "worker.py"

PASS = 0
FAIL = 0


def check(cond, label):
    global PASS, FAIL
    if cond:
        print(f"PASS {label}")
        PASS += 1
    else:
        print(f"FAIL {label}")
        FAIL += 1


# ── stub crawl4ai (library only; the MCP server under test is the real file) ──

STUB_INIT = '''
import types
PAGE_TEXT = "stub page body 5117 " * 60
CALLS = []

class CacheMode:
    BYPASS = "bypass"
    ENABLED = "enabled"

class _Markdown:
    """Mirrors crawl4ai's MarkdownGenerationResult, incl. `str()` → markdown.

    The `str(md)` fallback in worker.py's `_markdown_text` is only safe because the
    real result stringifies to its markdown, not to a repr; that assumption is
    asserted here rather than left implicit.
    """
    def __init__(self, text):
        self.raw_markdown = text
        self.fit_markdown = text

    def __str__(self):
        return self.raw_markdown or self.fit_markdown

class _Result:
    def __init__(self, url, text, success=True, title=None, screenshot=None, error=""):
        self.url = url
        self.markdown = _Markdown(text)
        self.metadata = {"title": title or ("title of " + url)}
        self.success = success
        self.error_message = error
        self.screenshot = screenshot

def _page_for(url):
    """Every URL renders the same text but a distinct title/url pairing."""
    return PAGE_TEXT

class BrowserConfig:
    def __init__(self, **kw):
        self.kw = kw

class CrawlerRunConfig:
    def __init__(self, **kw):
        self.kw = kw

class AsyncWebCrawler:
    def __init__(self, config=None, base_directory=None):
        self.config = config
        self.base_directory = base_directory
        self.entered = False

    async def __aenter__(self):
        self.entered = True
        return self

    async def __aexit__(self, *exc):
        self.entered = False
        return False

    async def arun(self, url=None, config=None):
        pw = config.kw.get("screenshot")
        shot = __import__("base64").b64encode(b"\\x89PNG\\r\\n\\x1a\\nstub-" + url.encode()).decode() if pw else None
        if __import__("os").environ.get("STUB_EMPTY") == "1":
            text = ""
        else:
            text = _page_for(url)
        return _Result(url, text, screenshot=shot)

    async def arun_many(self, urls=None, config=None):
        start = (urls or [""])[0]
        async def _gen():
            yield _Result(start, _page_for(start))
            # a second page whose canonical form differs
            yield _Result(start.rstrip("/") + "/page-2", _page_for(start), title="second page")
            # the start URL again in canonical-duplicate form
            yield _Result(start.rstrip("/") + "/", _page_for(start), title="dup")
            yield _Result(start.rstrip("/") + "/broken", "", success=False, error="boom")
        return _gen()
'''

STUB_FILTER = '''
class PruningContentFilter:
    def __init__(self, threshold=0.45):
        self.threshold = threshold
'''

STUB_MD = '''
class DefaultMarkdownGenerator:
    def __init__(self, content_filter=None):
        self.content_filter = content_filter
'''

STUB_DEEP = '''
class BFSDeepCrawlStrategy:
    def __init__(self, max_depth=1, max_pages=5, include_external=False, filter_chain=None):
        self.max_depth = max_depth
        self.max_pages = max_pages
        self.include_external = include_external
        self.filter_chain = filter_chain
'''

STUB_FILTERS = '''
class URLPatternFilter:
    def __init__(self, patterns=None, use_glob=False, reverse=False):
        self.patterns = patterns

class FilterChain:
    def __init__(self, filters=None):
        self.filters = filters or []
'''


def write_stub(root: Path):
    pkg = root / "crawl4ai"
    (pkg / "deep_crawling").mkdir(parents=True, exist_ok=True)
    (pkg / "__init__.py").write_text(STUB_INIT, "utf-8")
    (pkg / "content_filter_strategy.py").write_text(STUB_FILTER, "utf-8")
    (pkg / "markdown_generation_strategy.py").write_text(STUB_MD, "utf-8")
    (pkg / "deep_crawling" / "__init__.py").write_text(STUB_DEEP, "utf-8")
    (pkg / "deep_crawling" / "filters.py").write_text(STUB_FILTERS, "utf-8")


# ── the MCP pipe ──

class Server:
    def __init__(self, stub_root, data_dir, extra_env=None):
        env = {
            "PYTHONPATH": str(stub_root),
            "FATIAO_CRAWL4AI_DIR": str(data_dir),
            "PYTHONUNBUFFERED": "1",
            "HOME": os.environ.get("HOME", str(data_dir)),
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        }
        env.update(extra_env or {})
        self.proc = subprocess.Popen(
            [sys.executable, str(WORKER)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            cwd=str(PACK),
            env=env,
            text=True,
            encoding="utf-8",
            bufsize=1,
        )
        self.q = queue.Queue()
        self.stderr = []
        self.lines = 0
        self.bad_lines = []
        threading.Thread(target=self._read, daemon=True).start()
        threading.Thread(target=self._read_err, daemon=True).start()

    def _read(self):
        for line in self.proc.stdout:
            line = line.strip()
            if not line:
                continue
            self.lines += 1
            try:
                self.q.put(json.loads(line))
            except Exception:
                self.bad_lines.append(line[:200])
        self.q.put(None)

    def _read_err(self):
        for line in self.proc.stderr:
            self.stderr.append(line)

    def send(self, obj):
        self.proc.stdin.write(json.dumps(obj) + "\n")
        self.proc.stdin.flush()

    def next(self, timeout=120):
        item = self.q.get(timeout=timeout)
        if item is None:
            raise RuntimeError("server closed stdout: " + "".join(self.stderr[-20:]))
        return item

    def request(self, rid, method, params=None):
        self.send({"jsonrpc": "2.0", "id": rid, "method": method, "params": params or {}})
        frame = self.next()
        if frame.get("id") != rid:
            raise RuntimeError(f"expected reply to {rid}, got {json.dumps(frame)[:200]}")
        return frame

    def tool(self, rid, name, args):
        return self.request(rid, "tools/call", {"name": name, "arguments": args})

    def handshake(self):
        init = self.request(1, "initialize", {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "pytest", "version": "1"}})
        self.send({"jsonrpc": "2.0", "method": "notifications/initialized"})
        return init["result"]

    def close(self):
        try:
            self.proc.stdin.close()
        except Exception:
            pass
        try:
            return self.proc.wait(timeout=30)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            return -9


def result_value(frame):
    return json.loads(frame["result"]["content"][0]["text"])


def main():
    tmp = Path(tempfile.mkdtemp(prefix="crawl4ai-mcp-test-"))
    stub_root = tmp / "stub"
    write_stub(stub_root)
    data_dir = tmp / "data"
    out_dir = tmp / "out"
    data_dir.mkdir(parents=True, exist_ok=True)

    srv = Server(stub_root, data_dir)
    init = srv.handshake()
    check(init["serverInfo"]["name"] == "crawl4ai", "initialize: serverInfo is the crawl4ai MCP server")
    check(init["protocolVersion"] == "2025-11-25", "initialize: protocol version honoured")

    listed = srv.request(2, "tools/list")["result"]["tools"]
    check([t["name"] for t in listed] == ["fetch", "crawl", "status"], "tools/list: fetch,crawl,status")

    # ── fetch: payload + file ──
    fetch = srv.tool(3, "fetch", {"url": "https://example.com/a/b", "out-dir": str(out_dir), "max-chars": 20000})
    check(fetch["result"]["isError"] is False, "fetch: not an error")
    value = result_value(fetch)
    check("stub page body 5117" in value["markdown"], "fetch: markdown body reaches the model over MCP")
    check(value["chars"] == len(value["markdown"]), "fetch: chars matches the returned body")
    check(value["truncated"] is False, "fetch: untruncated body is not flagged")
    check(value["effective"]["max-chars"] == 20000 and value["effective"]["markdown"] == "raw", "fetch: effective receipt echoes the knobs (F15)")
    check(value["channel"] in ("chromium", "chrome", "msedge"), "fetch: the auto chain reports the channel it used (" + str(value["channel"]) + ")")
    forced = result_value(srv.tool(30, "fetch", {"url": "https://example.com/a/b", "browser-channel": "chromium"}))
    check(forced["channel"] == "chromium", "fetch: browser-channel=chromium pins the pack Chromium (channel=None)")
    page = Path(value["file"])
    check(page.exists() and page.name == "a-b.md" and page.parent.name == "example.com", "fetch: page written to <out-dir>/<host>/<path>.md")
    check("Source: https://example.com/a/b" in page.read_text("utf-8"), "fetch: saved page records its source URL")

    # ── fetch: truncation ──
    short = result_value(srv.tool(4, "fetch", {"url": "https://example.com/a/b", "max-chars": 500, "out-dir": str(out_dir)}))
    check(len(short["markdown"]) == 500, "fetch: max-chars truncates the returned body")
    check(short["truncated"] is True and short["chars"] > 500, "fetch: truncation is flagged with the real length")
    check("stub page body 5117" in Path(short["file"]).read_text("utf-8"), "fetch: the saved page keeps the untruncated body")

    # ── fetch: screenshot names must not collide across fragments (F03/N5) ──
    one = result_value(srv.tool(5, "fetch", {"url": "https://slides.test/deck.html#/2", "out-dir": str(out_dir), "screenshot": True}))
    two = result_value(srv.tool(6, "fetch", {"url": "https://slides.test/deck.html#/3", "out-dir": str(out_dir), "screenshot": True}))
    check(bool(one.get("screenshot")) and bool(two.get("screenshot")), "fetch: screenshot files are reported")
    check(one["screenshot"] != two["screenshot"], "fetch: two fragments of one page get two screenshots (F03/N5)")
    check(Path(one["screenshot"]).read_bytes() != Path(two["screenshot"]).read_bytes(), "fetch: the two screenshots are distinct files")
    token = hashlib.sha1("https://slides.test/deck.html#/2".encode("utf-8")).hexdigest()[:8]
    check(token in Path(one["screenshot"]).name, "fetch: the screenshot name carries a whole-URL token (F03/N5)")

    # ── fetch: empty content is a hard error, not a happy empty payload (F15) ──
    empty_srv = Server(stub_root, data_dir, {"STUB_EMPTY": "1"})
    empty_srv.handshake()
    empty = empty_srv.tool(3, "fetch", {"url": "https://example.com/wall"})
    check(empty["result"]["isError"] is True, "fetch: an empty body is an error, not a success")
    text = empty["result"]["content"][0]["text"]
    check("no readable text" in text and "effective=" in text, "fetch: the empty-body error carries the effective receipt")
    check(empty_srv.send and empty_srv.tool(4, "fetch", {"url": "https://example.com/wall"})["result"]["isError"] is True, "fetch: the server survives an empty-body error")
    check(empty_srv.close() == 0, "fetch: the server still shuts down cleanly after tool errors")

    # ── crawl ──
    crawl = srv.tool(7, "crawl", {"url": "https://example.com", "out-dir": str(tmp / "crawl"), "max-pages": 5, "time-budget": 60})
    check(crawl["result"]["isError"] is False, "crawl: not an error")
    cval = result_value(crawl)
    check(cval["count"] >= 1 and cval["ok_count"] >= 1, "crawl: pages are reported")
    check(all("markdown" not in p for p in cval["pages"]), "crawl: per-page bodies stay on disk, not in the reply")
    check(all(Path(p["file"]).exists() for p in cval["pages"] if p["success"]), "crawl: every successful page has a markdown file")
    check(Path(cval["index"]).exists() and Path(cval["index"]).name == "index.md", "crawl: index.md is written")
    check("- pages: " in Path(cval["index"]).read_text("utf-8"), "crawl: index.md summarises the run")
    check(cval["duplicates_skipped"] >= 1, "crawl: canonical duplicates are skipped, not re-written")
    check(cval["effective"]["max-pages"] == 5 and cval["effective"]["time-budget"] == 60, "crawl: effective receipt echoes the knobs (F15)")
    failed = [p for p in cval["pages"] if not p["success"]]
    check(all(p.get("error") for p in failed), "crawl: failing pages carry their error text")

    # ── protocol hygiene ──
    unknown = srv.tool(8, "no-such-tool", {})
    check(unknown["error"]["code"] == -32602, "unknown tool → JSON-RPC -32602")
    ping = srv.request(9, "ping")
    check(ping["result"] == {}, "ping still answers after all of the above")
    frames_are_json = srv.bad_lines == []
    code = srv.close()
    check(frames_are_json, f"every stdout line was JSON-RPC ({srv.lines} frames, 0 stray)")
    check(code == 0, f"closing stdin exits cleanly (code {code})")

    print(f"\ntest_worker_mcp: {PASS} pass / {FAIL} fail")
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
