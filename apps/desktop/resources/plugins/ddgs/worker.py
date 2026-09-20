#!/usr/bin/env python3
"""ddgs worker — JSONL request/response loop used by backend.js.

Request : {"id": 1, "op": "search", "args": {...}}
Response: {"id": 1, "ok": true, "value": {...}} | {"id": 1, "ok": false, "error": "..."}

Ops: ping | search | extract
The worker is spawned once per pack and kept warm; a timeout on the JS side
kills it and the next call starts a fresh one.
"""

import json
import sys

from ddgs import DDGS

_SEARCH_KEYS = (
    ("backend", "backend"),
    ("max_results", "max-results"),
    ("region", "region"),
    ("safesearch", "safesearch"),
    ("timelimit", "timelimit"),
    ("page", "page"),
)


def op_search(ddgs, args):
    kwargs = {}
    for py_name, arg_name in _SEARCH_KEYS:
        value = args.get(arg_name)
        if value is None or value == "":
            continue
        kwargs[py_name] = value
    try:
        rows = ddgs.text(str(args.get("query") or ""), **kwargs)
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
    fmt = str(args.get("format") or "text_markdown")
    out = ddgs.extract(str(args.get("url") or ""), fmt=fmt)
    content = out.get("content") if isinstance(out, dict) else out
    if isinstance(content, (bytes, bytearray)):
        content = content.decode("utf-8", "replace")
    return {"url": (out or {}).get("url", args.get("url")), "format": fmt, "content": str(content or "")}


def main():
    ddgs = DDGS()
    out = sys.stdout
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:  # noqa: BLE001
            continue
        rid = req.get("id")
        op = req.get("op")
        args = req.get("args") or {}
        try:
            if op == "ping":
                value = {"pong": True}
            elif op == "search":
                value = op_search(ddgs, args)
            elif op == "extract":
                value = op_extract(ddgs, args)
            else:
                raise ValueError(f"unknown op: {op}")
            resp = {"id": rid, "ok": True, "value": value}
        except Exception as exc:  # noqa: BLE001 - one bad request must not kill the worker
            resp = {"id": rid, "ok": False, "error": f"{type(exc).__name__}: {exc}"}
        out.write(json.dumps(resp, ensure_ascii=False) + "\n")
        out.flush()


if __name__ == "__main__":
    main()
