#!/usr/bin/env python3
"""crawl4ai worker — plugin-private MCP server (stdio transport).

backend.js spawns this file with the pack venv interpreter; it speaks MCP
(JSON-RPC 2.0, one message per line on stdin/stdout):

  initialize | notifications/initialized | ping | tools/list | tools/call
  notifications/cancelled   (cancels an in-flight request by id; replies -32800)

Tools (schemas read from tools.json next to this file, so the model-facing and
MCP views cannot drift):

  fetch   one URL → markdown (+ optional screenshot file)
  crawl   BFS crawl → one markdown file per page + index.md
  status  the server's own runtime facts (state | check); install /
          install-browsers / restart / stop are pack-adapter lifecycle work

Browsers: the pack may ship a Playwright Chromium zip. Worker prefers that
executable (FATIAO_CRAWL4AI_BROWSERS / PLAYWRIGHT_BROWSERS_PATH), then the
installed Chrome/Edge channel chain, then playwright's own Chromium. Channel
launch failures are retried down the chain.

The crawl4ai import is guarded: the MCP server must still answer initialize /
tools/list / status when the private runtime is half-installed, and a scraping
call then fails with an actionable error instead of the process dying.
"""

import asyncio
import base64
import hashlib
import json
import os
import re
import sys
import threading
import time
from pathlib import Path
from urllib.parse import urlparse

ENGINE_IMPORT_ERROR = None
try:
    from crawl4ai import AsyncWebCrawler, BrowserConfig, CacheMode, CrawlerRunConfig
    from crawl4ai.content_filter_strategy import PruningContentFilter
    from crawl4ai.deep_crawling import BFSDeepCrawlStrategy
    from crawl4ai.deep_crawling.filters import FilterChain, URLPatternFilter
    from crawl4ai.markdown_generation_strategy import DefaultMarkdownGenerator
except Exception as _engine_exc:  # noqa: BLE001 - reported, never fatal at import
    AsyncWebCrawler = BrowserConfig = CacheMode = CrawlerRunConfig = None
    PruningContentFilter = BFSDeepCrawlStrategy = FilterChain = URLPatternFilter = None
    DefaultMarkdownGenerator = None
    ENGINE_IMPORT_ERROR = f"{type(_engine_exc).__name__}: {_engine_exc}"

# Non-page URLs never make useful markdown and would eat the page budget.
NON_PAGE_PATTERNS = [
    "*.zip", "*.pdf", "*.png", "*.jpg", "*.jpeg", "*.gif", "*.svg", "*.webp", "*.ico",
    "*.css", "*.js", "*.json", "*.xml", "*.mp4", "*.mp3", "*.gz", "*.tar", "*.exe",
    "*.dmg", "*.apk", "*.whl",
]

CHANNELS = {
    "auto": ["chrome", "msedge", None],
    "chrome": ["chrome", None],
    "msedge": ["msedge", None],
    "chromium": [None],
}


class EngineUnavailable(RuntimeError):
    """crawl4ai is not importable (venv not ready / wheels missing)."""

def _engine_ready():
    """Fail scraping calls with a usable message instead of a NameError."""
    if ENGINE_IMPORT_ERROR:
        raise EngineUnavailable(
            f"crawl4ai is not importable in this runtime ({ENGINE_IMPORT_ERROR}). "
            "Run plugin.crawl4ai.status action=install to prepare the private Python runtime."
        )

def _pack_chromium_ready():
    """True when the extracted pack Chromium is on PLAYWRIGHT_BROWSERS_PATH."""
    roots = []
    for key in ("FATIAO_CRAWL4AI_BROWSERS", "PLAYWRIGHT_BROWSERS_PATH"):
        raw = (os.environ.get(key) or "").strip()
        if raw:
            roots.append(Path(raw))
    names = {"chrome.exe", "headless_shell.exe", "chrome", "Google Chrome for Testing", "Chromium"}
    for root in roots:
        if not root.is_dir():
            continue
        if (root / "chromium-1243" / "INSTALLATION_COMPLETE").is_file():
            return True
        for path in root.rglob("*"):
            if path.is_file() and path.name in names:
                return True
    return False

_SAFE = re.compile(r"[^a-zA-Z0-9._-]+")


def _canon(url):
    """Dedupe key: scheme://host/path with no trailing slash, fragment, or case drift."""
    parsed = urlparse(url)
    path = parsed.path or "/"
    if len(path) > 1 and path.endswith("/"):
        path = path.rstrip("/")
    key = f"{parsed.scheme.lower()}://{(parsed.netloc or '').lower()}{path}"
    return key + (f"?{parsed.query}" if parsed.query else "")


def _normalize_start(url):
    """Bare hosts keep a trailing slash so the site's own '/' link dedupes."""
    parsed = urlparse(url)
    if not parsed.path:
        return url.replace(f"{parsed.scheme}://{parsed.netloc}", f"{parsed.scheme}://{parsed.netloc}/", 1)
    return url


def _slug(text, fallback):
    cleaned = _SAFE.sub("-", (text or "").strip("/")).strip("-.")
    return (cleaned or fallback)[:80]


def _int(args, key, dflt, lo, hi):
    try:
        value = int(args.get(key, dflt))
    except (TypeError, ValueError):
        value = dflt
    return max(lo, min(hi, value))


def _browser_kwargs(args):
    kw = {"headless": bool(args.get("headless", True)), "verbose": False}
    if args.get("user-agent"):
        kw["user_agent"] = str(args["user-agent"])
    if args.get("stealth"):
        kw["enable_stealth"] = True
    return kw


def _run_kwargs(args, data_dir):
    _engine_ready()
    markdown_generator = None
    if str(args.get("filter") or "on") != "off":
        markdown_generator = DefaultMarkdownGenerator(
            content_filter=PruningContentFilter(threshold=0.45)
        )
    kw = {
        "cache_mode": CacheMode.BYPASS,
        "page_timeout": _int(args, "page-timeout", 30000, 5000, 120000),
        "word_count_threshold": 10,
        "check_robots_txt": False,
        "verbose": False,
    }
    if markdown_generator is not None:
        kw["markdown_generator"] = markdown_generator
    if args.get("css-selector"):
        kw["css_selector"] = str(args["css-selector"])
    if args.get("wait-for"):
        kw["wait_for"] = str(args["wait-for"])
    if args.get("screenshot"):
        kw["screenshot"] = True
    if args.get("max-depth") is not None:
        # Upstream BFS counts the page that hits the cap and then breaks *before*
        # yielding it, so max_pages=N yields N-1. Ask for one extra and let the
        # caller's own cap/break decide (verified 0.9.3).
        kw["deep_crawl_strategy"] = BFSDeepCrawlStrategy(
            max_depth=_int(args, "max-depth", 1, 0, 3),
            max_pages=_int(args, "max-pages", 5, 1, 30) + 1,
            include_external=bool(args.get("include-external")),
            filter_chain=FilterChain([
                URLPatternFilter(patterns=NON_PAGE_PATTERNS, use_glob=True, reverse=True),
            ]),
        )
    return kw


def _markdown_text(result, want):
    md = getattr(result, "markdown", None)
    if md is None:
        return ""
    raw = getattr(md, "raw_markdown", None)
    fit = getattr(md, "fit_markdown", None)
    if want == "fit":
        return fit or raw or str(md)
    if want == "raw":
        return raw or fit or str(md)
    return raw or fit or str(md)


def _page_payload(result, want):
    title = ""
    meta = getattr(result, "metadata", None)
    if isinstance(meta, dict):
        title = str(meta.get("title") or "")
    return {
        "url": getattr(result, "url", ""),
        "success": bool(getattr(result, "success", False)),
        "title": title[:200],
        "markdown": _markdown_text(result, want),
        "error": (getattr(result, "error_message", None) or "")[:300],
    }


def _host_folder(netloc):
    return _SAFE.sub("-", (netloc or "page")).strip("-.") or "page"

def _write_page(out_dir, url, title, markdown):
    parsed = urlparse(url)
    folder = Path(out_dir) / _host_folder(parsed.netloc)
    folder.mkdir(parents=True, exist_ok=True)
    stem = _slug(parsed.path, "index")
    path = folder / (stem + ".md")
    index = 2
    while path.exists():
        path = folder / f"{stem}_{index}.md"
        index += 1
    body = markdown or ""
    path.write_text(f"# {title or url}\n\nSource: {url}\n\n{body}\n", encoding="utf-8")
    return str(path)


def _url_token(url):
    """Stable 8-hex token over the *whole* URL — query and fragment included.

    Screenshots used to be named `<path>.png`, so every slice of one page
    (`page-1.html#/2`, `#/3`, `?n=4`) landed on the same file and the later fetch
    silently overwrote the earlier one — serially, not just in parallel, so the
    two PNGs came back byte-identical and the visual self-check was looking at
    one slide over and over (issue #7 F03, mechanism confirmed by N5).
    """
    return hashlib.sha1((url or "").encode("utf-8")).hexdigest()[:8]


class EmptyContent(RuntimeError):
    """Fetched fine, but there is no readable text (issue #7 F15/N5 hardening).

    Reported as a hard error instead of a happy empty payload: the model used to
    take the empty body as success and then fill the gap from memory, which is
    exactly the 'looks sourced but is invented' failure the issue calls out.
    """


def _write_screenshot(out_dir, url, shot_b64):
    if not shot_b64:
        return None
    parsed = urlparse(url)
    folder = Path(out_dir) / _host_folder(parsed.netloc)
    folder.mkdir(parents=True, exist_ok=True)
    stem = _slug(parsed.path, "index") + "-" + _url_token(url)
    path = folder / (stem + ".png")
    index = 2
    while path.exists():  # last-resort dedupe, same shape as _write_page
        path = folder / f"{stem}_{index}.png"
        index += 1
    try:
        path.write_bytes(base64.b64decode(shot_b64))
        return str(path)
    except Exception:  # noqa: BLE001 - a screenshot is best effort
        return None


class BrowserUnavailable(RuntimeError):
    pass


async def _open_crawler(channels, browser_kwargs, base_dir):
    last = None
    order = list(channels)
    # Pack Chromium is the Playwright binary (channel=None). Prefer it so a machine
    # with no Chrome/Edge still crawls. crawl4ai 0.9.3 has no executable_path field.
    if _pack_chromium_ready():
        order = [None] + [c for c in order if c is not None]
    for channel in order:
        cfg = dict(browser_kwargs)
        if channel:
            cfg["chrome_channel"] = channel
        try:
            crawler = AsyncWebCrawler(config=BrowserConfig(**cfg), base_directory=base_dir)
            await crawler.__aenter__()
            return crawler, channel or "chromium", None
        except Exception as cop:  # noqa: BLE001 - channel probing is expected to fail
            last = f"{type(cop).__name__}: {cop}"
    return None, None, last


async def _close(crawler):
    try:
        await crawler.__aexit__(None, None, None)
    except Exception:  # noqa: BLE001
        pass


async def op_fetch(args, data_dir):
    url = str(args.get("url") or "").strip()
    if not url:
        raise ValueError("url is required")
    _engine_ready()
    channels = CHANNELS.get(str(args.get("browser-channel") or "auto"), CHANNELS["auto"])
    want = str(args.get("markdown") or "raw")
    max_chars = _int(args, "max-chars", 20000, 500, 200000)
    out_dir = args.get("out-dir")
    crawler, channel, err = await _open_crawler(channels, _browser_kwargs(args), data_dir)
    if crawler is None:
        raise BrowserUnavailable(err or "no browser available")
    try:
        result = await crawler.arun(url=url, config=CrawlerRunConfig(**_run_kwargs(args, data_dir)))
        payload = _page_payload(result, want)
    finally:
        await _close(crawler)
    payload["channel"] = channel or "chromium"
    payload["chars"] = len(payload["markdown"])
    payload["truncated"] = payload["chars"] > max_chars
    # F15: echo the parameters that actually took effect. backend.js clamps and
    # defaults every knob before it reaches the worker, so without this echo the
    # model cannot tell "my max-chars was honoured" from "it was ignored" — which
    # is how it ended up writing numbers from memory instead of from the page.
    payload["effective"] = {
        "url": payload["url"] or url,
        "filter": str(args.get("filter") or "on"),
        "max-chars": max_chars,
        "markdown": want,
        "browser-channel": channel or "chromium",
        "screenshot": bool(args.get("screenshot")),
    }
    for key in ("css-selector", "wait-for", "page-timeout"):
        if args.get(key):
            payload["effective"][key] = args[key]
    full = payload["markdown"]
    payload["markdown"] = full[:max_chars]
    # Empty content is a failure, not a success with nothing in it (F15): the model
    # used to take the empty body as success and fill the hole from memory, so the
    # deck looked sourced while actually being invented.
    if not payload["markdown"].strip():
        raise EmptyContent(
            "fetch returned no readable text (anti-bot wall, login wall, or a JS-only page). "
            "Do NOT substitute remembered numbers: retry with filter=off, a css-selector or another URL, "
            "or tell the user the data could not be retrieved. "
            f"effective={json.dumps(payload['effective'], ensure_ascii=False, sort_keys=True)}"
        )
    if out_dir:
        payload["file"] = _write_page(out_dir, payload["url"] or url, payload["title"], full)
    shot = getattr(result, "screenshot", None)
    if shot and out_dir:
        payload["screenshot"] = _write_screenshot(out_dir, payload["url"] or url, shot)
    return payload


async def op_crawl(args, data_dir):
    url = str(args.get("url") or "").strip()
    if not url:
        raise ValueError("url is required")
    out_dir = str(args.get("out-dir") or "").strip()
    if not out_dir:
        raise ValueError("out-dir is required for crawl")
    _engine_ready()
    channels = CHANNELS.get(str(args.get("browser-channel") or "auto"), CHANNELS["auto"])
    want = str(args.get("markdown") or "fit")
    budget = _int(args, "time-budget", 90, 10, 300)
    crawler, channel, err = await _open_crawler(channels, _browser_kwargs(args), data_dir)
    if crawler is None:
        raise BrowserUnavailable(err or "no browser available")
    started = time.monotonic()
    pages = []
    seen = set()
    skipped = 0
    max_pages = _int(args, "max-pages", 5, 1, 30)
    truncated = False
    try:
        stream = await crawler.arun_many(
            urls=[_normalize_start(url)], config=CrawlerRunConfig(stream=True, **_run_kwargs(args, data_dir))
        )
        async for result in stream:
            payload = _page_payload(result, want)
            payload["channel"] = channel or "chromium"
            key = _canon(payload["url"] or url)
            if key in seen:  # e.g. https://host vs https://host/ — same page, one slot
                skipped += 1
                continue
            seen.add(key)
            if payload["success"]:
                payload["file"] = _write_page(out_dir, payload["url"] or url, payload["title"], payload["markdown"])
            payload["chars"] = len(payload["markdown"])
            payload.pop("markdown", None)  # multi-page crawls return file paths, not bodies
            pages.append(payload)
            if time.monotonic() - started > budget:
                truncated = True
                break
            if len(pages) >= max_pages:
                break
    finally:
        await _close(crawler)

    index_lines = [f"# Crawl of {url}", "", f"- pages: {len(pages)}", f"- seconds: {round(time.monotonic() - started, 1)}", ""]
    for page in pages:
        mark = "OK" if page["success"] else "FAIL"
        index_lines.append(f"- [{mark}] {page['title'] or page['url']} — {page['url']}")
        if page.get("file"):
            index_lines.append(f"  - file: {page['file']}")
    index_path = Path(out_dir) / "index.md"
    index_path.parent.mkdir(parents=True, exist_ok=True)
    index_path.write_text("\n".join(index_lines) + "\n", encoding="utf-8")

    return {
        "start_url": url,
        "channel": channel or "chromium",
        "pages": pages,
        "duplicates_skipped": skipped,
        "count": len(pages),
        "ok_count": sum(1 for p in pages if p["success"]),
        "truncated": truncated,
        "seconds": round(time.monotonic() - started, 1),
        # F15: same effective-parameter receipt as fetch — the crawl knobs are
        # clamped too (max-pages 1..30, time-budget 10..300), so the caller must be
        # able to see what was actually used rather than what it asked for.
        "effective": {
            "start_url": url,
            "max-pages": max_pages,
            "time-budget": budget,
            "max-depth": _int(args, "max-depth", 1, 0, 3),
            "include-external": bool(args.get("include-external")),
            "markdown": want,
            "browser-channel": channel or "chromium",
        },
        "index": str(index_path),
    }



async def op_status(args, data_dir):
    """Runtime facts only this process can answer.

    Install/repair stays with the pack adapter (venv + bundled Chromium are node
    side); those actions are reported as such instead of being faked here.
    """
    action = str(args.get("action") or "state")
    if action in MCP_LIFECYCLE_ACTIONS:
        raise LifecycleAction(
            f"action {action!r} is pack lifecycle (venv / bundled Chromium / process control), "
            "handled by the plugin adapter — call plugin.crawl4ai.status instead"
        )
    if action not in ("state", "check"):
        raise ValueError(f"unknown action: {action}")
    browsers = (os.environ.get("FATIAO_CRAWL4AI_BROWSERS") or os.environ.get("PLAYWRIGHT_BROWSERS_PATH") or "").strip()
    value = {
        "action": action,
        "status": "ok" if action == "check" else "state",
        "server": {
            "name": MCP_SERVER_NAME,
            "version": _server_version(),
            "protocol": _MCP_STATE["protocol"],
            "pid": os.getpid(),
        },
        "python": {"version": sys.version.split()[0], "executable": sys.executable},
        "engine": {"installed": not ENGINE_IMPORT_ERROR, "error": ENGINE_IMPORT_ERROR},
        "browsers": {"path": browsers, "pack_chromium": _pack_chromium_ready()},
        "data_dir": data_dir,
        "tools": [tool["name"] for tool in _tool_defs()],
    }
    if action == "check":
        value["pong"] = True
    return value

# ── internal MCP transport ───────────────────────────────────────────────────
#
# MCP (stdio) = newline-delimited JSON-RPC 2.0. The previous private dialect
# ({"id","op","args"} -> {"ok","value"}) is gone; tool arguments, results,
# output files, timeouts and error strings are unchanged so the pack's public
# tools keep behaving identically.

MCP_SERVER_NAME = "crawl4ai"
MCP_PROTOCOL_VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")
MCP_DEFAULT_PROTOCOL = MCP_PROTOCOL_VERSIONS[0]
MCP_LIFECYCLE_ACTIONS = ("install", "install-browsers", "restart", "stop")
MCP_ERROR = {
    "parse": -32700,
    "invalid_request": -32600,
    "method_not_found": -32601,
    "invalid_params": -32602,
    "internal": -32603,
    "not_initialized": -32002,
    "cancelled": -32800,
}

_MCP_STATE = {"protocol": MCP_DEFAULT_PROTOCOL}
_OUT = None  # protocol channel; never plain sys.stdout (redirected to stderr in main)

class LifecycleAction(RuntimeError):
    """A tools/call that belongs to the pack adapter, not to this server."""

class UnknownTool(Exception):
    pass

def _server_version():
    try:
        manifest = json.loads(Path(__file__).with_name("plugin.json").read_text("utf-8"))
        return str(manifest.get("version") or "0")
    except Exception:  # noqa: BLE001 - a version string must never break the server
        return "0"

def _tool_defs():
    """tools/list from the shipped tools.json — one schema source, no drift."""
    try:
        raw = json.loads(Path(__file__).with_name("tools.json").read_text("utf-8"))
        declared = raw.get("tools") or []
    except Exception:  # noqa: BLE001
        declared = []
    defs = []
    for tool in declared:
        name = str(tool.get("name") or "").strip()
        if not name:
            continue
        defs.append({
            "name": name,
            "description": str(tool.get("description") or name),
            "inputSchema": tool.get("parameters") or {"type": "object"},
        })
    return defs

def _send(obj):
    out = _OUT if _OUT is not None else sys.stdout
    out.write(json.dumps(obj, ensure_ascii=False) + "\n")
    out.flush()

def _result(rid, value):
    _send({
        "jsonrpc": "2.0",
        "id": rid,
        "result": {
            "content": [{"type": "text", "text": json.dumps(value, ensure_ascii=False)}],
            "isError": False,
        },
    })

def _tool_error(rid, message):
    """Tool-level failure: a protocol result with isError, so the model sees why."""
    _send({
        "jsonrpc": "2.0",
        "id": rid,
        "result": {"content": [{"type": "text", "text": message}], "isError": True},
    })

def _rpc_error(rid, code, message):
    _send({"jsonrpc": "2.0", "id": rid, "error": {"code": code, "message": message}})

def _error_text(exc):
    """Same strings the private transport used to hand to the model."""
    if isinstance(exc, BrowserUnavailable):
        return f"browser unavailable: {exc}"
    if isinstance(exc, (LifecycleAction, UnknownTool)):
        return str(exc)
    return f"{type(exc).__name__}: {exc}"

async def _dispatch_tool(name, args, data_dir):
    if name == "fetch":
        return await op_fetch(args, data_dir)
    if name == "crawl":
        return await op_crawl(args, data_dir)
    if name == "status":
        return await op_status(args, data_dir)
    raise UnknownTool(f"unknown tool: {name}")

async def _run_tool(rid, name, args, data_dir, inflight):
    try:
        value = await _dispatch_tool(name, args, data_dir)
    except asyncio.CancelledError:
        _rpc_error(rid, MCP_ERROR["cancelled"], "request cancelled")
        return
    except UnknownTool as exc:
        _rpc_error(rid, MCP_ERROR["invalid_params"], str(exc))
        return
    except Exception as exc:  # noqa: BLE001 - one bad call must not kill the server
        _tool_error(rid, _error_text(exc))
        return
    finally:
        inflight.pop(rid, None)
    _result(rid, value)

def _initialize(rid, params):
    asked = str(params.get("protocolVersion") or "")
    version = asked if asked in MCP_PROTOCOL_VERSIONS else MCP_DEFAULT_PROTOCOL
    _MCP_STATE["protocol"] = version
    _send({
        "jsonrpc": "2.0",
        "id": rid,
        "result": {
            "protocolVersion": version,
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": {"name": MCP_SERVER_NAME, "version": _server_version()},
            "instructions": (
                "crawl4ai: render pages in a real browser and return markdown. "
                "Pass out-dir = the session working directory when the files must be publishable."
            ),
        },
    })

async def serve(data_dir):
    """Read frames on a thread so a long tools/call can still be cancelled."""
    loop = asyncio.get_running_loop()
    queue = asyncio.Queue()

    def _reader():
        try:
            for line in sys.stdin:
                loop.call_soon_threadsafe(queue.put_nowait, line)
        finally:
            loop.call_soon_threadsafe(queue.put_nowait, None)

    threading.Thread(target=_reader, name="mcp-stdin", daemon=True).start()

    session = {"initialized": False}
    inflight = {}

    while True:
        line = await queue.get()
        if line is None:  # stdin closed by the client → clean shutdown
            break
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception:  # noqa: BLE001
            _rpc_error(None, MCP_ERROR["parse"], "parse error")
            continue
        if not isinstance(msg, dict):
            _rpc_error(None, MCP_ERROR["invalid_request"], "invalid request")
            continue
        method = msg.get("method")
        rid = msg.get("id")
        params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
        if not isinstance(method, str) or not method:
            _rpc_error(rid, MCP_ERROR["invalid_request"], "invalid request: missing method")
            continue

        if rid is None:  # notification — never answered
            if method == "notifications/initialized":
                session["initialized"] = True
            elif method == "notifications/cancelled":
                target = params.get("requestId")
                task = inflight.get(target) if isinstance(target, (int, str)) else None
                if task is not None:
                    task.cancel()
            continue

        if method == "initialize":
            _initialize(rid, params)
            continue
        if method == "ping":
            _send({"jsonrpc": "2.0", "id": rid, "result": {}})
            continue
        if not session["initialized"]:
            _rpc_error(rid, MCP_ERROR["not_initialized"], "server not initialized (send initialize, then notifications/initialized)")
            continue
        if method == "tools/list":
            _send({"jsonrpc": "2.0", "id": rid, "result": {"tools": _tool_defs()}})
            continue
        if method == "tools/call":
            name = params.get("name")
            args = params.get("arguments") if isinstance(params.get("arguments"), dict) else {}
            if not isinstance(name, str) or not name:
                _rpc_error(rid, MCP_ERROR["invalid_params"], "tools/call requires a tool name")
                continue
            task = loop.create_task(_run_tool(rid, name, args, data_dir, inflight))
            inflight[rid] = task
            continue
        _rpc_error(rid, MCP_ERROR["method_not_found"], f"unknown method: {method}")

    # stdin closed: let in-flight calls finish, then exit (the adapter kills the
    # process instead when it wants an immediate stop).
    while inflight:
        await asyncio.gather(*list(inflight.values()), return_exceptions=True)
    inflight.clear()

def main():
    data_dir = os.environ.get("FATIAO_CRAWL4AI_DIR") or str(Path.home() / ".crawl4ai-fatiao")
    global _OUT
    # Protocol channel = the real stdout. Everything else (crawl4ai / playwright
    # chatter) is pushed to stderr so a stray print can never corrupt a frame.
    try:
        _OUT = os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="utf-8", buffering=1)
    except (AttributeError, OSError, ValueError):
        _OUT = sys.stdout
    try:
        os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
        sys.stdout = sys.stderr
    except (AttributeError, OSError, ValueError):
        pass
    try:
        asyncio.run(serve(data_dir))
    except KeyboardInterrupt:  # pragma: no cover - parent kills the process
        pass

if __name__ == "__main__":
    main()
