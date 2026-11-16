"""Deterministic upstream fixture for the ddgs pack MCP selfcheck.

Loaded by `worker.py` ONLY when DDGS_MCP_FIXTURE=<this directory> is set (see
`load_client`). It replaces the real `ddgs` package so the selfcheck can drive a
REAL MCP subprocess exchange without network access, a provisioned venv or a
real search engine. Production never sets that variable.

Query/url triggers (deliberately tiny and total):
  query "explode"      → RuntimeError (tool failure path, server must survive)
  query "none"         → RuntimeError("No results found.") (note path)
  query "slow"         → sleeps SLOW_SECONDS (timeout/cancel/restart path)
  query "noisy"        → prints to stdout first (must be redirected to stderr)
  query "envkeys"      → rows whose snippets list the child's env keys
  anything else        → three deterministic rows; the snippet is the JSON of the
                         kwargs the server actually forwarded (verifies option
                         mapping: backend/max_results/region/safesearch/timelimit/page)
  url containing "explode" → RuntimeError (extract failure path)
  anything else        → content = format header + 600 "x" (truncation path)
"""

import json
import os
import time

SLOW_SECONDS = 5


class FixtureDDGS:
    """Same call surface as `ddgs.DDGS` that worker.py uses."""

    def __init__(self):
        self.calls = []

    def text(self, query, **kwargs):  # noqa: D401 - mirrors ddgs.DDGS.text
        self.calls.append({"op": "text", "query": query, "kwargs": kwargs})
        if query == "explode":
            raise RuntimeError("fixture engine exploded")
        if query == "none":
            raise RuntimeError("No results found.")
        if query == "slow":
            time.sleep(SLOW_SECONDS)
        if query == "noisy":
            print("fixture noise on stdout")
        if query == "envkeys":
            keys = sorted(os.environ.keys())
            return [
                {
                    "title": "env",
                    "href": "https://fixture.test/env",
                    "body": json.dumps(keys),
                }
            ]
        return [
            {
                "title": f"{query} #{i}",
                "href": f"https://fixture.test/{i}",
                "body": json.dumps(kwargs, sort_keys=True),
            }
            for i in range(1, 4)
        ]

    def extract(self, url, fmt="text_markdown"):
        self.calls.append({"op": "extract", "url": url, "fmt": fmt})
        if "explode" in url:
            raise RuntimeError("fixture extract exploded")
        return {"url": url, "content": f"# fmt={fmt}\n" + ("x" * 600)}
