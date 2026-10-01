/** Bump with apps/desktop/package.json version on release. */
export const APP_VERSION = '3.0.2'
export const APP_COPYRIGHT_YEAR = 2026
export const APP_PRODUCT_NAME = 'Fatiao'

export type OssLicense = 'MIT' | 'Apache-2.0' | 'ISC' | 'BSD-3-Clause' | 'MPL-2.0'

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
]
