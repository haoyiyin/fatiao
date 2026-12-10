/** Bump with apps/desktop/package.json version on release. */
export const APP_VERSION = '3.6.2'
export const APP_COPYRIGHT_YEAR = 2026
export const APP_PRODUCT_NAME = 'Fatiao'

export type OssLicense =
  | 'MIT'
  | 'Apache-2.0'
  | 'ISC'
  | 'BSD-3-Clause'
  | 'MPL-2.0'
  | '0BSD'
  | 'OFL-1.1'

export interface OssNotice {
  name: string
  license: OssLicense
  /** Optional note (e.g. Electron runtime stack). */
  note?: string
}

/** Curated direct runtime + shipped UI stack. Apache first (notice retention). */
export const OPEN_SOURCE_NOTICES: readonly OssNotice[] = [
  { name: '@mozilla/readability', license: 'Apache-2.0' },
  { name: 'pdfjs-dist (PDF.js)', license: 'Apache-2.0' },
  { name: 'linkedom', license: 'ISC' },
  {
    name: 'Electron',
    license: 'MIT',
    note: 'Chromium (BSD-3-Clause), Node.js (MIT)',
  },
  { name: 'React', license: 'MIT', note: 'react + react-dom' },
  { name: 'Ant Design', license: 'MIT' },
  { name: '@ant-design/icons', license: 'MIT' },
  { name: 'Zod', license: 'MIT' },
  { name: 'better-sqlite3', license: 'MIT' },
  { name: 'koffi', license: 'MIT', note: 'with the @koromix/koffi-* platform packages' },
  { name: 'steamworks.js', license: 'MIT' },
  {
    name: '@earendil-works/pi-coding-agent',
    license: 'MIT',
    note: 'agent runtime; includes pi-ai / pi-agent-core (MIT)',
  },
  { name: 'typebox', license: 'MIT' },
  { name: 'jszip', license: 'MIT' },
  { name: '@ff-labs/fff-node', license: 'MIT', note: 'native binding via ffi-rs (MIT)' },
  { name: 'exceljs', license: 'MIT' },
  { name: 'turndown', license: 'MIT' },
  { name: 'react-markdown', license: 'MIT' },
  { name: 'remark-gfm', license: 'MIT' },
  { name: '@electron-toolkit/utils', license: 'MIT' },
  {
    name: 'DeepSeek Harness ui-slots (vendored)',
    license: 'MIT',
    note: 'Copyright (c) 2026 DeepSeek',
  },
  {
    name: '@deepseek-ai/libreoffice-kit',
    license: 'MPL-2.0',
    note: 'Office conversion / spreadsheet recalculation engine; full license and source ship with the engine payload',
  },
  {
    name: 'LibreOffice (bundled engine payload)',
    license: 'MPL-2.0',
    note: 'LibreOffice core components plus their third-party notices; texts under the packaged engine licenses/ directory',
  },
  { name: 'fontkit', license: 'MIT', note: 'font metadata reader used by the engine' },
  { name: 'saxes', license: 'ISC', note: 'XML parser used by the engine' },
  { name: '@swc/helpers', license: 'Apache-2.0', note: 'ESM helper runtime imported by the engine font reader' },
  { name: 'tslib', license: '0BSD', note: 'runtime helpers re-exported by @swc/helpers/_ts_decorate' },
  // P1-C4: the kit body and its ESM dependency closure ship as one staged tree
  // (resources/office/<platform>/node_modules/). These are all real, all shipped; grouping the
  // MIT ones keeps the About page a readable list instead of 12 near-identical lines.
  {
    name: 'LibreOffice engine kit runtime closure',
    license: 'MIT',
    note:
      'fflate, brotli, clone, dfa, fast-deep-equal, restructure, tiny-inflate, unicode-properties, unicode-trie, xmlchars, base64-js, pako — licence texts ride in the payload licenses/ directory',
  },
  // open-slide (MIT): the engine behind the Slides workspace. The app installs
  // it into the user's project on first use; no @open-slide/* package code,
  // dist bundle or node_modules ships inside the installer.
  {
    name: 'open-slide',
    license: 'MIT',
    note:
      '@open-slide/cli + @open-slide/core power the Slides workspace (installed per project by npm, never bundled); Copyright (c) 2026 Yiwei Ho; full licence text in THIRD_PARTY_NOTICES',
  },
  // --- bundled third-party source that is *not* an npm dependency -------------------------
  // Ported verbatim into the host; the copyright line rides in THIRD_PARTY_NOTICES.
  {
    name: 'Project Nayuki QR Code Generator',
    license: 'MIT',
    note: 'Copyright (c) Project Nayuki — qr.js is a plain-ESM port of the reference encoder (bot login QR codes)',
  },
  {
    name: '@juicesharp/rpiv-todo',
    license: 'MIT',
    note: 'Copyright (c) juicesharp — todo plugin response envelope + state reducer are ports of 2.4.0',
  },
  { name: 'Vercel Geist Font', license: 'OFL-1.1', note: 'SIL Open Font License 1.1 — Copyright 2023 Vercel Inc.; open-slide export fixtures' },
  {
    name: 'trycua/cua (cua-driver)',
    license: 'MIT',
    note: 'Copyright (c) 2025 Cua AI, Inc. — computer-use driver, pinned archive fetched/verified per platform (never vendored in git)',
  },
  // The skill library ships skills authored elsewhere (MIT and Apache-2.0). One row keeps the
  // About page readable; the per-skill credits live in THIRD_PARTY_NOTICES.
  {
    name: 'Bundled third-party skills',
    license: 'MIT',
    note:
      'agent-browser + frontend-design under Apache-2.0, the hermes-agent skills and caveman/ponytail under MIT; per-skill credits and licence texts in THIRD_PARTY_NOTICES',
  },
]
