/** Bump with apps/desktop/package.json version on release. */
export const APP_VERSION = '3.0.0'
export const APP_COPYRIGHT_YEAR = 2026
export const APP_PRODUCT_NAME = '发条'
export const APP_PRODUCT_ID = 'fatiao'

export type OssLicense = 'MIT' | 'Apache-2.0' | 'ISC' | 'BSD-3-Clause'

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
    note: 'Chromium (BSD-3-Clause), Node.js (MIT)'
  },
  { name: 'React', license: 'MIT' },
  { name: 'Ant Design', license: 'MIT' },
  { name: '@ant-design/icons', license: 'MIT' },
  { name: 'Zod', license: 'MIT' },
  { name: 'better-sqlite3', license: 'MIT' },
  { name: 'koffi', license: 'MIT' },
  { name: 'steamworks.js', license: 'MIT' },
  { name: '@silvia-odwyer/photon-node', license: 'Apache-2.0' },
  { name: 'ffi-rs', license: 'MIT' },
  { name: '@earendil-works/pi-coding-agent', license: 'MIT' },
  { name: '@ff-labs/fff-node', license: 'MIT' },
  { name: 'docx', license: 'MIT' },
  { name: 'exceljs', license: 'MIT' },
  { name: 'pptxgenjs', license: 'MIT' },
  { name: 'imapflow', license: 'MIT' },
  { name: 'react-markdown', license: 'MIT' },
  { name: 'remark-gfm', license: 'MIT' },
  { name: 'turndown', license: 'MIT' },
  { name: '@electron-toolkit/preload', license: 'MIT' },
  { name: '@electron-toolkit/utils', license: 'MIT' },
  {
    name: 'DeepSeek Harness ui-slots (vendored)',
    license: 'MIT',
    note: 'Copyright (c) 2026 DeepSeek',
  },
]
