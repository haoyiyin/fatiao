#!/usr/bin/env python3
"""ddgs worker — the pack's PRIVATE stdio MCP server (real MCP, not custom RPC).

Transport: newline-delimited JSON-RPC 2.0 over stdin/stdout, i.e. the MCP stdio
transport. Supported methods:

  initialize                 → protocolVersion + capabilities + serverInfo
  notifications/initialized  → no-op (client handshake completion)
  notifications/cancelled    → records the cancelled request id (cooperative)
  ping                       → {} (status "check" liveness probe)
  tools/list                 → the pack's internal tools (search, extract)
  tools/call                 → executes search / extract HERE

All actual work (engine fan-out, extraction) happens in this process; backend.js
is a thin MCP client that provably cannot run the engines itself. Diagnostics go
to stderr only — stdout carries protocol frames and nothing else.

Test hook (never set in production):
  DDGS_MCP_FIXTURE=<dir>  load <dir>/fixture_ddgs.py and use its FixtureDDGS()
                          instead of the real `ddgs` package, so mcp.selfcheck.mjs
                          can exercise the REAL protocol path with a deterministic
                          upstream and no network / no provisioned venv.

Run standalone for a smoke check:
  printf '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n' | python3 worker.py
"""

import contextlib
import importlib.util
import json
import os
import sys

SERVER_NAME = "fatiao-ddgs"
SERVER_VERSION = "0.2.0"
# Newest first: echo the client's requested version when we speak it, else offer ours.
PROTOCOL_VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")

SEARCH_TOOL = {
    "name": "search",
    "description": (
        "Aggregated web search over a metasearch backend (ddgs) that combines DuckDuckGo, "
        "Google, Bing, Brave, Yandex, Yahoo, Mojeek, Startpage and Wikipedia. Returns ranked "
        "{title,url,snippet} rows."
    ),
    "inputSchema": {
        "type": "object",
        "properties": {
            "query": {"type": "string", "description": "Search query (supports site: and quoted phrases)."},
            "backend": {
                "type": "string",
                "enum": [
                    "auto", "duckduckgo", "google", "bing", "brave", "yandex",
                    "yahoo", "mojeek", "startpage", "wikipedia",
                ],
                "description": "Engine; default auto (tries several).",
            },
            "max-results": {"type": "integer", "minimum": 1, "maximum": 20},
            "region": {"type": "string", "description": "e.g. cn-zh / us-en / wt-wt."},
            "timelimit": {"type": "string", "enum": ["d", "w", "m", "y"]},
            "safesearch": {"type": "string", "enum": ["on", "moderate", "off"]},
            "page": {"type": "integer", "minimum": 1, "maximum": 10},
        },
        "required": ["query"],
    },
}

EXTRACT_TOOL = {
    "name": "extract",
    "description": "Fetch one absolute http(s) URL and return its readable content (markdown by default).",
    "inputSchema": {
        "type": "object",
        "properties": {
            "url": {"type": "string", "description": "Absolute http(s) URL."},
            "format": {
                "type": "string",
                "enum": ["text_markdown", "text_plain", "text_rich", "text"],
            },
        },
        "required": ["url"],
    },
}

TOOLS = [SEARCH_TOOL, EXTRACT_TOOL]

_SEARCH_KEYS = (
    ("backend", "backend"),
    ("max_results", "max-results"),
    ("region", "region"),
    ("safesearch", "safesearch"),
    ("timelimit", "timelimit"),
    ("page", "page"),
)


def log(message):
    """Diagnostics only — stdout is reserved for protocol frames."""
    if message:
        sys.stderr.write(f"[{SERVER_NAME}] {message}\n")
        sys.stderr.flush()


def send(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def send_result(msg_id, result):
    send({"jsonrpc": "2.0", "id": msg_id, "result": result})


def send_error(msg_id, code, message):
    send({"jsonrpc": "2.0", "id": msg_id, "error": {"code": code, "message": message}})


def arg(args, key):
    """Accept kebab-case plus the camel/snake spellings a client may send."""
    if key in args:
        return args[key]
    camel = key.split("-")[0] + "".join(p.capitalize() for p in key.split("-")[1:])
    if camel in args:
        return args[camel]
    return args.get(key.replace("-", "_"))


def tool_result(value):
    return {
        "content": [{"type": "text", "text": json.dumps(value, ensure_ascii=False)}],
        "structuredContent": value,
        "isError": False,
    }


def tool_error(message):
    return {"content": [{"type": "text", "text": message}], "isError": True}


# ── upstream client (real ddgs, or the deterministic fixture) ──


def load_client():
    fixture = os.environ.get("DDGS_MCP_FIXTURE")
    if fixture:
        path = os.path.join(fixture, "fixture_ddgs.py")
        spec = importlib.util.spec_from_file_location("ddgs_fixture", path)
        if spec is None or spec.loader is None:
            raise RuntimeError(f"fixture module not importable: {path}")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        log(f"using fixture upstream from {path}")
        return module.FixtureDDGS()
    from ddgs import DDGS

    return DDGS()


# ── tools (execution lives here, not in backend.js) ──


def op_search(ddgs, args):
    kwargs = {}
    for py_name, arg_name in _SEARCH_KEYS:
        value = arg(args, arg_name)
        if value is None or value == "":
            continue
        kwargs[py_name] = value
    try:
        rows = ddgs.text(str(arg(args, "query") or ""), **kwargs)
    except Exception as exc:  # noqa: BLE001 - engine errors are data, not crashes
        message = f"{type(exc).__name__}: {exc}"
        if "no results" in message.lower():
            return {"results": [], "note": message}
        raise
    results = []
    for r in rows or []:
        results.append(
            {
                "title": r.get("title") or "",
                "url": r.get("href") or r.get("url") or "",
                "snippet": (r.get("body") or r.get("snippet") or "")[:600],
            }
        )
    return {"results": results}


def op_extract(ddgs, args):
    fmt = str(arg(args, "format") or "text_markdown")
    out = ddgs.extract(str(arg(args, "url") or ""), fmt=fmt)
    content = out.get("content") if isinstance(out, dict) else out
    if isinstance(content, (bytes, bytearray)):
        content = content.decode("utf-8", "replace")
    return {"url": (out or {}).get("url", arg(args, "url")), "format": fmt, "content": str(content or "")}


def handle_tools_call(state, params):
    name = params.get("name")
    args = params.get("arguments") or {}
    if not isinstance(args, dict):
        raise ValueError("arguments must be an object")
    if name not in ("search", "extract"):
        # Protocol-level error: the tool does not exist (not a tool failure).
        return None, (-32602, f"Unknown tool: {name}")
    try:
        if state["client"] is None:
            state["client"] = load_client()
        # Upstream libraries sometimes print; stdout belongs to the protocol.
        with contextlib.redirect_stdout(sys.stderr):
            value = op_search(state["client"], args) if name == "search" else op_extract(state["client"], args)
    except Exception as exc:  # noqa: BLE001 - a bad request must not kill the server
        message = f"{type(exc).__name__}: {exc}"
        log(f"{name} failed: {message}")
        return tool_error(message), None
    return tool_result(value), None


def handle_request(state, method, msg_id, params):
    if method == "initialize":
        requested = str((params or {}).get("protocolVersion") or "")
        version = requested if requested in PROTOCOL_VERSIONS else PROTOCOL_VERSIONS[0]
        log(f"initialize from {(params or {}).get('clientInfo', {}).get('name', 'unknown')} → {version}")
        state["initialized"] = True
        send_result(
            msg_id,
            {
                "protocolVersion": version,
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
                "instructions": "ddgs pack: aggregated search + article extraction.",
            },
        )
        return
    if method == "ping":
        send_result(msg_id, {})
        return
    if not state["initialized"]:
        # MCP lifecycle: nothing but initialize/ping before the handshake.
        send_error(msg_id, -32002, "Server not initialized (send initialize first)")
        return
    if method == "tools/list":
        send_result(msg_id, {"tools": TOOLS})
        return
    if method == "tools/call":
        result, error = handle_tools_call(state, params or {})
        if error:
            send_error(msg_id, error[0], error[1])
        else:
            send_result(msg_id, result)
        return
    send_error(msg_id, -32601, f"Method not found: {method}")


def main():
    # Keep stdout frame-per-line on every platform (Windows text mode would emit \r\n).
    try:
        sys.stdout.reconfigure(newline="\n")
    except Exception:  # noqa: BLE001
        pass
    state = {"client": None, "initialized": False}
    cancelled = set()
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception:  # noqa: BLE001 - never die on a bad frame
            send_error(None, -32700, "Parse error")
            continue
        if isinstance(msg, list):
            send_error(None, -32600, "Batch requests are not supported")
            continue
        if not isinstance(msg, dict):
            send_error(None, -32600, "Invalid request")
            continue
        method = msg.get("method")
        if not isinstance(method, str):
            # A response to a server-initiated request (none are sent) or junk.
            continue
        if "id" not in msg:
            # Notification: must never be answered.
            if method == "notifications/cancelled":
                rid = (msg.get("params") or {}).get("requestId")
                cancelled.add(rid)
                log(f"cancel requested for {rid} (cooperative; calls run to completion)")
            continue
        try:
            handle_request(state, method, msg.get("id"), msg.get("params") or {})
        except Exception as exc:  # noqa: BLE001 - last-resort guard
            send_error(msg.get("id"), -32603, f"{type(exc).__name__}: {exc}")


if __name__ == "__main__":
    try:
        main()
    except (BrokenPipeError, KeyboardInterrupt):
        pass
