/**
 * chat/ModelVendorIcon.tsx — monochrome 16px vendor glyphs for the model picker.
 *
 * Every glyph is an inline SVG drawn with `currentColor` only, so it inherits the
 * surrounding text colour in both light and dark themes. Unknown vendors (and an
 * empty model placeholder) fall back to the shared BrainIcon.
 */
import { BrainIcon } from './BrainIcon'
import { resolveModelVendor, type ModelVendorId, type ModelVendorInput } from './modelVendorIconModel'

export type ModelVendorIconProps = ModelVendorInput

const VENDOR_GLYPHS: Record<ModelVendorId, JSX.Element> = {
  openai: (
    <>
      <path d="M8 2.2 12.9 5v6L8 13.8 3.1 11V5L8 2.2Z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M8 5.2v5.6M5.6 6.6l4.8 2.8M10.4 6.6 5.6 9.4" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </>
  ),
  anthropic: (
    <path d="M2.8 13 6.7 3h2.6L13.2 13M4.7 9.5h6.6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  ),
  google: (
    <path d="M12.8 5.4A5.2 5.2 0 1 0 13 9H8" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
  ),
  deepseek: (
    <>
      <path d="M2.2 8.4c1.6-2.4 3.2-2.4 4.8 0s3.2 2.4 4.8 0 1.9-1.1 2.6 0" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <circle cx="11.2" cy="4.4" r="1.1" fill="currentColor" />
    </>
  ),
  moonshot: (
    <path d="M10.8 2.4a5.6 5.6 0 1 0 2.8 9.8A4.8 4.8 0 0 1 10.8 2.4Z" fill="currentColor" />
  ),
  minimax: (
    <path d="M2.5 12V4.8L8 8.8l5.5-4V12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  ),
  xai: (
    <path d="M3.2 3.2 12.8 12.8M12.8 3.2 3.2 12.8" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
  ),
  upstage: (
    <path d="M3.5 9.5 8 5l4.5 4.5M3.5 13 8 8.5l4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  ),
  qwen: (
    <>
      <path d="M8 2.2 13 5v6l-5 2.8L3 11V5l5-2.8Z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <circle cx="8" cy="8" r="1.6" fill="currentColor" />
    </>
  ),
  zai: (
    <>
      <path d="M3.5 4h9l-9 8h9" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="8" cy="8" r="1" fill="currentColor" />
    </>
  ),
  meta: (
    <path d="M8 8c-1.6-2.4-5.4-2.4-5.4.4S6 11 8 8c2-3 5.4-2.8 5.4 0S9.6 10.4 8 8Z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
  ),
  mistral: (
    <path d="M2.5 4h11M2.5 8h8M2.5 12h5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
  ),
  xiaomi: (
    <>
      <rect x="2.5" y="2.5" width="4.6" height="11" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <rect x="8.9" y="2.5" width="4.6" height="11" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.3" />
    </>
  ),
  bytedance: (
    <>
      <path d="M6.2 11.5V4.2l6-1.2v7.1" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="4.4" cy="11.5" r="1.8" fill="currentColor" />
      <circle cx="10.4" cy="10.1" r="1.8" fill="currentColor" />
    </>
  ),
  amazon: (
    <path d="M2.8 9.4c2.7 2.1 7.7 2.1 10.4 0M10.4 8.6l2.8.8-.6 2.8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
  ),
  github: (
    <>
      <circle cx="8" cy="8.5" r="4.8" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <path d="M4.3 5.2 4.8 2.5l2.2 1.7M11.7 5.2l-.5-2.7-2.2 1.7" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <circle cx="6.2" cy="8.5" r=".9" fill="currentColor" />
      <circle cx="9.8" cy="8.5" r=".9" fill="currentColor" />
    </>
  ),
  nous: (
    <path d="M8 2.2v11.6M2.6 5.1l10.8 5.8M13.4 5.1 2.6 10.9" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
  ),
  nvidia: (
    <>
      <path d="M2.2 8c2-3.4 4.2-4.8 6.6-4.8 2.1 0 3.9 1.2 5 3.4-1.6 2.6-3.8 3.9-6.6 3.9-1.8 0-3.5-.8-5-2.5Z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M8.8 6.2c1.5 0 2.5.8 3 1.8-.8 1.2-2 1.8-3.4 1.8-1 0-1.9-.4-2.5-1.1 1.3-.2 2.4-.9 2.9-2.5Z" fill="currentColor" />
    </>
  ),
  microsoft: (
    <>
      <rect x="2.5" y="2.5" width="4.6" height="4.6" fill="currentColor" />
      <rect x="8.9" y="2.5" width="4.6" height="4.6" fill="currentColor" />
      <rect x="2.5" y="8.9" width="4.6" height="4.6" fill="currentColor" />
      <rect x="8.9" y="8.9" width="4.6" height="4.6" fill="currentColor" />
    </>
  ),
  ant: (
    <>
      <circle cx="8" cy="9.2" r="3.6" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <path d="M5.2 6.4 3.5 3.2M10.8 6.4l1.7-3.2M4.4 10.2 2.4 12M11.6 10.2l2 1.8" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </>
  ),
  fatiaoai: (
    <path d="M8 8a1.2 1.2 0 1 1 1.2 1.2A2.8 2.8 0 1 1 6.4 6.4 4.6 4.6 0 1 1 11 12.4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
  ),
  openrouter: (
    <path d="M2.5 4.5h3l2.5 3.5 2.5 3.5h3M2.5 11.5h3l1.4-2M10.5 4.5h3M12 2.8l1.7 1.7L12 6.2M12 9.8l1.7 1.7L12 13.2" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
  ),
  groq: (
    <path d="M9.2 1.8 4 8.7h3.4l-.8 5.5 5.4-7.1H8.6l.6-5.3Z" fill="currentColor" />
  ),
  fireworks: (
    <>
      <path d="M8 8V2.2M8 8l4.1-4.1M8 8h5.8M8 8l4.1 4.1M8 8v5.8M8 8 3.9 3.9M8 8H2.2M8 8l-4.1 4.1" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
      <circle cx="8" cy="8" r="1.4" fill="currentColor" />
    </>
  ),
  together: (
    <>
      <circle cx="5.5" cy="6.2" r="2.2" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <circle cx="10.5" cy="6.2" r="2.2" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <path d="M2.5 12.2c.6-1.8 1.7-2.7 3-2.7s2.4.9 3 2.7M7.5 12.2c.6-1.8 1.7-2.7 3-2.7s2.4.9 3 2.7" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </>
  ),
  cerebras: (
    <>
      <rect x="3" y="3" width="10" height="10" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <path d="M6 3v10M10 3v10M3 6h10M3 10h10" fill="none" stroke="currentColor" strokeWidth="1.1" />
    </>
  ),
  cloudflare: (
    <path d="M5.2 11.8h6.6a2.3 2.3 0 0 0 .3-4.6 3.6 3.6 0 0 0-6.8-1.1 2.9 2.9 0 0 0-.1 5.7Z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
  ),
  vercel: (
    <path d="M8 2.4 13.8 12.8H2.2L8 2.4Z" fill="currentColor" />
  ),
  huggingface: (
    <>
      <circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <circle cx="6.1" cy="5.4" r="1" fill="currentColor" />
      <circle cx="9.9" cy="5.4" r="1" fill="currentColor" />
      <path d="M5.2 7.8c.8 2.2 4.8 2.2 5.6 0M6.1 10.6c.4.9 1.1 1.4 1.9 1.4s1.5-.5 1.9-1.4" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </>
  ),
  omp: (
    <>
      <ellipse cx="8" cy="8" rx="5.8" ry="2.4" transform="rotate(-28 8 8)" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <circle cx="8" cy="8" r="1.8" fill="currentColor" />
    </>
  ),
}

export function ModelVendorIcon({ providerId, value, label }: ModelVendorIconProps): JSX.Element {
  const vendor = resolveModelVendor({ providerId, value, label })
  if (vendor === 'unknown') return <BrainIcon />
  return (
    <svg
      viewBox="0 0 16 16"
      width={16}
      height={16}
      aria-hidden="true"
      focusable="false"
      data-ft-vendor-icon={vendor}
      style={{ display: 'block' }}
    >
      {VENDOR_GLYPHS[vendor]}
    </svg>
  )
}
