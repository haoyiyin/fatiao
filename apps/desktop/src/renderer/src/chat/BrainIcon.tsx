/**
 * chat/BrainIcon.tsx — the model-picker glyph.
 *
 * The model picker used to be marked with `StarOutlined` (round-1). Round-2 user
 * decision #5 replaced it with a brain, on BOTH the `prefix=` slot of the antd
 * `Select` and every model row of its `optionRender`. It is one inline SVG rather
 * than an ant-design icon because the icon set has no brain and the glyph must
 * inherit `currentColor` (theme) and sit in the same 16px box the dropdown rows
 * reserve (`.ft-composer-option-icon` is `flex: 0 0 16px`).
 *
 * Decorative by construction: `aria-hidden` + `focusable="false"` — the row's
 * label is the accessible name, the glyph is not.
 */
export function BrainIcon(): JSX.Element {
  return (
    <svg
      viewBox="0 0 16 16"
      width={16}
      height={16}
      aria-hidden="true"
      focusable="false"
      style={{ verticalAlign: '-0.125em' }}
    >
      {/* centre fissure — the brain's two halves meet here */}
      <path d="M8 5.2v8.2" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <path
        d="M8 5.2a2.2 2.2 0 0 0-4.1-1.1A2.1 2.1 0 0 0 2.6 7a2.1 2.1 0 0 0 .6 3.4A2.2 2.2 0 0 0 8 13.4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      <path
        d="M8 5.2a2.2 2.2 0 0 1 4.1-1.1A2.1 2.1 0 0 1 13.4 7a2.1 2.1 0 0 1-.6 3.4A2.2 2.2 0 0 1 8 13.4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
    </svg>
  )
}
