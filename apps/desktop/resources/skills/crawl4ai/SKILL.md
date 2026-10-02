---
name: crawl4ai
description: "Fetch or crawl web pages into clean Markdown with the crawl4ai Python library — single page with JS rendering, or a whole site (BFS deep crawl, one file per page). Use when the user wants 抓取 / 爬取 / 抓网页 / 整站抓取 / 下载这个网站的文章, needs the main text of a JS-heavy page as Markdown, or wants to scrape a list of URLs in bulk. Complements the built-in web.fetch (which does not run JavaScript): reach for this when a page is a SPA, loads content by script, or blocks plain fetches. NOT for searching the web (ddgs) and NOT for PDF/office documents (pdf / ocr-and-documents)."
version: "0.1.0"
platforms: [windows, macos, linux]
---

# crawl4ai — render real pages, get Markdown

`crawl4ai` drives a real Chromium through Playwright/patchright and turns the rendered DOM into
Markdown. It is the right tool whenever the built-in `web.fetch` fails: JS-rendered pages, SPAs,
lazy-loaded content, cookie/consent walls that need a real browser.

Two ways in, in order of preference:

| Path | When |
|---|---|
| `crwl` CLI | One page → Markdown, no code to write. Fastest. |
| Python `AsyncWebCrawler` | A site walk, structured fields, or anything you need to script. |

## Runtime: you need crawl4ai + a browser

The library alone is not enough — it needs a Chromium it controls. Two setups:

- **The app's `crawl4ai` plugin is installed** (Steam Workshop, item id `3805005675`, pack slug
  `crawl4ai`): it already ships a private Python runtime, the crawl4ai wheel set and a Chromium.
  Its venv lives at `<dataRoot>/crawl4ai/venv` — invoke that interpreter, or just install the
  plugin and use its `plugin.crawl4ai.fetch` / `plugin.crawl4ai.crawl` tools instead of writing
  code at all.
- **No plugin**: build it yourself —
  ```bash
  python -m venv .cr4ai && . .cr4ai/bin/activate    # Windows: .cr4ai\Scripts\activate
  pip install crawl4ai
  crawl4ai-setup        # installs the browser it needs (Playwright/patchright chromium)
  crawl4ai-doctor       # optional: verify the install
  ```
  `crawl4ai-setup` downloads a browser (hundreds of MB). If that is blocked, point it at a system
  Chrome instead (`BrowserConfig(channel="chrome")`), or fall back to the plugin.

## Path A — the `crwl` CLI (one page)

```bash
crwl https://example.com -o markdown > page.md          # rendered page → Markdown
crwl https://example.com -o markdown-fit > fit.md       # boilerplate pruned
crwl https://example.com -c "div.article" -o markdown   # only this CSS selector
crwl https://example.com --wait-for "css:.loaded"       # wait for a selector before reading
```

`-o markdown` = cleaned full page, `markdown-fit` = pruned main text. Run `crwl --help` for the
full flag list; the browser flags mirror `BrowserConfig` below.

## Path B — Python (sites, structure, scripting)

`AsyncWebCrawler` is constructed with a `BrowserConfig`; every run takes a `CrawlerRunConfig`.
**Run-config fields are keyword arguments on `CrawlerRunConfig`** — they are *not* passed straight
to `arun()` in 0.9.x (that old shape is deprecated).

```python
import asyncio
from crawl4ai import AsyncWebCrawler, BrowserConfig, CrawlerRunConfig, CacheMode

async def fetch(url: str) -> str:
    browser = BrowserConfig(headless=True)          # channel="chrome" to reuse system Chrome
    run = CrawlerRunConfig(
        cache_mode=CacheMode.BYPASS,
        wait_for="css:.content",                    # or "js:() => document.querySelector(...)"
        page_timeout=30_000,                        # ms
        word_count_threshold=10,
        css_selector="main",                        # optional: narrow to one region
    )
    async with AsyncWebCrawler(config=browser) as crawler:
        result = await crawler.arun(url, config=run)
    if not result.success:
        raise RuntimeError(result.error_message or "crawl failed")
    return result.markdown.fit_markdown or result.markdown.raw_markdown

print(asyncio.run(fetch("https://example.com")))
```

Key result fields on the returned `CrawlResult`:

| Field | What it is |
|---|---|
| `result.markdown` | `MarkdownGenerationResult` — `.raw_markdown` / `.fit_markdown` / `.fit_html` |
| `result.cleaned_html` | cleaned HTML (note: **not** `clean_html`) |
| `result.success`, `result.error_message` | outcome |
| `result.extracted_content` | JSON string when an extraction strategy ran |
| `result.screenshot`, `result.metadata`, `result.links` | present when requested |

Useful `CrawlerRunConfig` fields: `js_code` (run JS before reading), `scan_full_page` (scroll to
trigger lazy content), `screenshot=True`, `remove_overlay_elements=True`, `delay_before_return_html`,
`exclude_external_links`, `semaphore_count`.

### Many pages / a whole site

```python
from crawl4ai import AsyncWebCrawler, CrawlerRunConfig
from crawl4ai.deep_crawling import BFSDeepCrawlStrategy
from crawl4ai.deep_crawling.filters import FilterChain, DomainFilter

run = CrawlerRunConfig(
    deep_crawl_strategy=BFSDeepCrawlStrategy(
        max_depth=1, max_pages=20,
        filter_chain=FilterChain([DomainFilter(allow_domains=["example.com"])]),
    ),
)
async with AsyncWebCrawler() as crawler:
    results = await crawler.arun("https://example.com", config=run)   # list of CrawlResult
for r in results:
    print(r.url, len(r.markdown.fit_markdown or ""))
```

For a list of unrelated URLs, keep one crawler alive and loop `arun(url, config=run)` — reusing the
crawler is much faster than one process per page. Write each page to its own `.md` (see below).

### Structured fields

When you want fields rather than prose, use an extraction strategy — the first-party one is
`JsonCssExtractionStrategy` (or `LLMExtractionStrategy` for model-based parsing); pass it as
`extraction_strategy=` and read the JSON back from `result.extracted_content`.

## Output and 发卡

Write the Markdown to the **session working directory** (run `pwd` in bash to get it), one file per
page plus an `index.md` for a multi-page crawl, then `artifact.import` the file(s) you want the user
to see. Files written anywhere else are outside the import jail and will not appear in chat.

## Sandbox limits (this app)

A single bash/tool call is capped at **120 s**. crawl4ai has no per-run page budget, so keep work
small and resumable: cap `max_pages` (≈5–10 per call), and for many pages split the URL list across
calls. Write results as you go so a timeout still leaves usable files behind. The crawl4ai plugin's
own `crawl` tool bakes this in (90 s budget, returns `truncated: true` with partial results) —
prefer it when the plugin is installed.

## Pitfalls

- **`BrowserMode`, `JsonModeScreener`, `result.clean_html`, `js_only` do not exist** in crawl4ai
  0.9.x. The config objects are `BrowserConfig` / `CrawlerRunConfig`; the cleaned HTML is
  `cleaned_html`; the markdown object is `MarkdownGenerationResult`.
- Do not pass run options as bare `arun(**kwargs)` — construct a `CrawlerRunConfig`. (The old form
  only still works through a deprecated shim.)
- `crawl4ai-setup` is the browser step; a plain `pip install crawl4ai` leaves it without one.
- Pin a version when reproducibility matters (`pip install crawl4ai==0.9.3`).
- Be a good citizen: honour `robots.txt` and the site's terms, keep the page count low, and do not
  hammer a host — the crawl is driven by a real browser and will look like traffic.
