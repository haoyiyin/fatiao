import { mkdirSync, readFileSync, existsSync, writeFileSync } from 'fs'
import { join, dirname } from 'path'
import { tmpdir } from 'os'
import { pathToFileURL } from 'url'

// ── Types ──
export type SearchEngineId = 'bing' | 'duckduckgo' | 'google'

// ── Engine metadata ──
export const SEARCH_ENGINES: Record<SearchEngineId, { label: string; searchUrl: (q: string) => string }> = {
  bing: {
    label: 'Bing',
    searchUrl: (q: string) => 'https://www.bing.com/search?q=' + encodeURIComponent(q),
  },
  duckduckgo: {
    label: 'DuckDuckGo',
    searchUrl: (q: string) => 'https://duckduckgo.com/?q=' + encodeURIComponent(q),
  },
  google: {
    label: 'Google',
    searchUrl: (q: string) => 'https://www.google.com/search?q=' + encodeURIComponent(q),
  },
}

// ── Normalize engine ID ──
export function normalizeSearchEngine(raw?: string | null): SearchEngineId {
  if (!raw) return 'bing'
  const lower = raw.toLowerCase()
  if (lower === 'bing') return 'bing'
  if (lower === 'duckduckgo') return 'duckduckgo'
  if (lower === 'google') return 'google'
  return 'bing'
}

// ── Build search URL ──
export function buildSearchUrl(query: string, engine?: SearchEngineId): string {
  const eng = normalizeSearchEngine(engine)
  return SEARCH_ENGINES[eng].searchUrl(query)
}

// ── CompleteNavigateUrl import (read-only, don't modify) ──
// We need to call completeNavigateUrl but cannot import it directly due to circular deps
// So we dynamically import it only when needed
export type CompleteNavigateUrlResult =
  | { ok: true; url: string }
  | { ok: false; message: string }

let completeNavigateUrlFn: ((raw: string) => CompleteNavigateUrlResult) | null = null

async function getCompleteNavigateUrl(): Promise<(raw: string) => CompleteNavigateUrlResult> {
  if (completeNavigateUrlFn) return completeNavigateUrlFn
  try {
    const mod = await import('./completeNavigateUrl.js')
    completeNavigateUrlFn = mod.completeNavigateUrl
    return completeNavigateUrlFn
  } catch {
    // Fallback: plain implementation for selfcheck environments
    completeNavigateUrlFn = (raw: string): CompleteNavigateUrlResult => {
      const url = raw.trim()
      if (!url) return { ok: false, message: 'Empty URL' }
      if (/^https?:\/\//i.test(url) || /^file:\/\//i.test(url)) {
        return { ok: true, url }
      }
      return { ok: false, message: 'Invalid URL' }
    }
    return completeNavigateUrlFn
  }
}

// ── Resolve address bar input ──
export async function resolveAddressBarInput(raw: string, engine?: SearchEngineId): Promise<{ ok: true; url: string } | { ok: false; message: string }> {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: false, message: 'Empty URL' }

  const complete = await getCompleteNavigateUrl()
  const c = complete(trimmed)
  if (c.ok === true) return { ok: true, url: c.url }

  // Plain search keywords → search URL
  return { ok: true, url: buildSearchUrl(trimmed, engine) }
}

// ── Sanitize User Agent ──
export function sanitizeBrowserUserAgent(rawUa: string): string {
  // Remove Fatiao/X.Y.Z tokens
  let ua = rawUa.replace(/Fatiao\/\S+/g, '')
  // Remove Electron/X.Y.Z tokens  
  ua = ua.replace(/Electron\/\S+/g, '')
  // Normalize extra spaces
  ua = ua.replace(/\s+/g, ' ').trim()
  // Clean up any trailing/leading dots or spaces
  ua = ua.replace(/[.\s]+$/, '').replace(/^[.\s]+/, '')
  return ua
}

// ── Render start page HTML ──
export function renderStartPageHtml(): string {
  const defaultEngine = typeof navigator !== 'undefined' 
    ? (navigator.language.toLowerCase().startsWith('zh') ? 'bing' : 'duckduckgo')
    : 'bing'

  const isZh = typeof navigator !== 'undefined' && navigator.language?.toLowerCase().startsWith('zh');
  return `<!DOCTYPE html>
<html lang="${isZh ? 'zh' : 'en'}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${isZh ? '新标签页' : 'New Tab'}</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background: #fff;
      color: #333;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
    }
    @media (prefers-color-scheme: dark) {
      body { background: #1a1a1a; color: #eee; }
    }
    .container { text-align: center; width: 100%; max-width: 600px; padding: 20px; }
    h1 { font-size: 2rem; margin-bottom: 24px; font-weight: 500; }
    .engine-pills { display: flex; gap: 8px; justify-content: center; margin-bottom: 16px; flex-wrap: wrap; }
    .engine-pill {
      padding: 8px 16px;
      border: 1px solid #ddd;
      border-radius: 20px;
      background: transparent;
      color: #333;
      cursor: pointer;
      font-size: 14px;
      transition: all 0.2s ease;
    }
    .engine-pill:hover { background: #f5f5f5; }
    @media (prefers-color-scheme: dark) {
      .engine-pill { color: #ddd; border-color: #444; }
      .engine-pill:hover { background: #2a2a2a; }
    }
    .engine-pill.active { background: #007aff; color: white; border-color: #007aff; }
    .search-form { display: flex; gap: 8px; }
    #q {
      flex: 1;
      padding: 12px 16px;
      font-size: 16px;
      border: 1px solid #ddd;
      border-radius: 24px;
      outline: none;
      min-width: 0;
    }
    #q:focus { border-color: #007aff; box-shadow: 0 0 0 3px rgba(0,122,255,0.1); }
    @media (prefers-color-scheme: dark) {
      #q { background: #2a2a2a; border-color: #444; color: #eee; }
      #q:focus { box-shadow: 0 0 0 3px rgba(0,122,255,0.3); }
    }
    button[type="submit"] {
      padding: 12px 24px;
      font-size: 16px;
      background: #007aff;
      color: white;
      border: none;
      border-radius: 24px;
      cursor: pointer;
      transition: background 0.2s ease;
    }
    button[type="submit"]:hover { background: #005ecb; }
    @media (prefers-color-scheme: dark) {
      button[type="submit"] { background: #0a84ff; }
      button[type="submit"]:hover { background: #0062e0; }
    }
  </style>
</head>
<body>
  <div class="container">
    <h1 id="title">Search</h1>
    <div class="engine-pills">
      <button type="button" class="engine-pill" data-engine="duckduckgo">DuckDuckGo</button>
      <button type="button" class="engine-pill" data-engine="bing">Bing</button>
      <button type="button" class="engine-pill" data-engine="google">Google</button>
    </div>
    <form class="search-form" id="searchForm">
      <input type="search" id="q" placeholder="${isZh ? '搜索' : 'Search'}" autofocus>
      <button type="submit">${isZh ? '搜索' : 'Search'}</button>
    </form>
  </div>
  <script>
    (function() {
      const STORAGE_KEY = 'fatiao:searchEngine';
      const ENGINE_LABELS = { duckduckgo: 'DuckDuckGo', bing: 'Bing', google: 'Google' };
      
      function getPreferredEngine() {
        try {
          const stored = localStorage.getItem(STORAGE_KEY);
          if (stored && ['duckduckgo', 'bing', 'google'].includes(stored)) {
            return stored;
          }
        } catch (e) {}
        const isZh = typeof navigator !== 'undefined' && navigator.language?.toLowerCase().startsWith('zh');
        return isZh ? 'bing' : 'duckduckgo';
      }
      
      function setPreferredEngine(engine) {
        try {
          localStorage.setItem(STORAGE_KEY, engine);
        } catch (e) {}
        try {
          location.hash = 'engine=' + engine;
          history.replaceState(null, '', '#engine=' + engine);
        } catch (e) {}
        updateActivePill();
      }
      
      function updateActivePill() {
        const currentEngine = getPreferredEngine();
        document.querySelectorAll('.engine-pill').forEach(pill => {
          const pillEngine = pill.getAttribute('data-engine');
          pill.classList.toggle('active', pillEngine === currentEngine);
        });
      }
      
      function initFromHash() {
        const hash = location.hash;
        if (hash.startsWith('#engine=')) {
          const engine = hash.slice(8).toLowerCase();
          if (['duckduckgo', 'bing', 'google'].includes(engine)) {
            setPreferredEngine(engine);
            return;
          }
        }
        setPreferredEngine(getPreferredEngine());
      }
      
      // Title handling
      const isZh = typeof navigator !== 'undefined' && navigator.language?.toLowerCase().startsWith('zh');
      document.title = isZh ? '新标签页' : 'New Tab';
      document.getElementById('title').textContent = isZh ? '新标签页' : 'New Tab';
      
      // Placeholder handling
      const qInput = document.getElementById('q');
      if (isZh) {
        qInput.placeholder = '搜索';
      }
      
      // Submit button text
      const submitBtn = document.querySelector('button[type="submit"]');
      if (submitBtn) {
        submitBtn.textContent = isZh ? '搜索' : 'Search';
      }
      
      // Initialize
      initFromHash();
      
      // Engine pill clicks
      document.querySelectorAll('.engine-pill').forEach(pill => {
        pill.addEventListener('click', () => {
          const engine = pill.getAttribute('data-engine');
          setPreferredEngine(engine);
        });
      });
      
      // Form submit
      document.getElementById('searchForm').addEventListener('submit', (e) => {
        e.preventDefault();
        const query = qInput.value.trim();
        if (query) {
          const engine = getPreferredEngine();
          const engines = { duckduckgo: 'https://duckduckgo.com/?q=', bing: 'https://www.bing.com/search?q=', google: 'https://www.google.com/search?q=' };
          const urlPattern = new RegExp("^https?://", "i");
          if (urlPattern.test(query)) {
            window.location.href = query;
          } else {
            window.location.href = engines[engine] + encodeURIComponent(query);
          }
        }
      });
      
      // Handle hash changes for did-navigate-in-page
      window.addEventListener('hashchange', () => {
        if (location.hash.startsWith('#engine=')) {
          const engine = location.hash.slice(8).toLowerCase();
          if (['duckduckgo', 'bing', 'google'].includes(engine)) {
            try {
              localStorage.setItem(STORAGE_KEY, engine);
            } catch (e) {}
            updateActivePill();
          }
        }
      });
    })();
  </script>
</body>
</html>`
}

// ── Ensure start page file exists ──
export function ensureStartPageFile(dataRoot?: string | null): string {
  const baseDir = dataRoot || process.env.FATIAO_DATA_ROOT || tmpdir()
  const browserDir = join(baseDir, 'browser')
  
  try {
    if (!existsSync(browserDir)) {
      mkdirSync(browserDir, { recursive: true })
    }
    
    const filePath = join(browserDir, 'start.html')
    const content = renderStartPageHtml()
    
    if (!existsSync(filePath)) {
      writeFileSync(filePath, content, 'utf8')
    } else {
      const existing = readFileSync(filePath, 'utf8')
      if (existing !== content) {
        writeFileSync(filePath, content, 'utf8')
      }
    }
    
    return pathToFileURL(filePath).href
  } catch (err) {
    throw new Error(`Failed to ensure start page file: ${err instanceof Error ? err.message : String(err)}`)
  }
}

// ── Check if URL is start page URL ──
export function isStartPageUrl(url?: string | null): boolean {
  if (!url) return false
  if (!url.startsWith('file://')) return false
  const pathname = url.substring(7) // Remove 'file://'
  // Handle hash fragment - remove it before checking
  const hashIndex = pathname.indexOf('#')
  const pathWithoutHash = hashIndex === -1 ? pathname : pathname.substring(0, hashIndex)
  // Case-insensitive check for Windows
  const lowerPathname = pathWithoutHash.toLowerCase()
  return lowerPathname.endsWith('/browser/start.html')
}

// ── Extract engine from start page URL hash ──
export function extractEngineFromStartPageUrl(url?: string | null): SearchEngineId | null {
  if (!url || !isStartPageUrl(url)) return null
  
  const hashIndex = url.indexOf('#')
  if (hashIndex === -1) return null
  
  const hash = url.substring(hashIndex + 1)
  const engineMatch = hash.match(/^engine=(bing|duckduckgo|google)(?:&|$)/i)
  if (!engineMatch) return null
  
  const engine = engineMatch[1].toLowerCase() as SearchEngineId
  if (['bing', 'duckduckgo', 'google'].includes(engine)) {
    return engine
  }
  return null
}
