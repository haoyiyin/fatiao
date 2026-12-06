import React from 'react'
import { t } from '../i18n/i18n'
import { QuotaWindowView, computeRingMetrics, buildRingTooltip, formatResetCountdown } from './quotaRingModel'

interface QuotaRingProps {
  window: QuotaWindowView
  mode: 'used' | 'left'
  locale?: string
  ringSize?: number
  strokeWidth?: number
}

export function QuotaRing({
  window: w,
  mode = 'used',
  locale = 'en',
  ringSize = 40,
  strokeWidth = 3.5
}: QuotaRingProps) {
  const metrics = computeRingMetrics(w, mode)
  const radius = (ringSize - strokeWidth) / 2
  const circumference = 2 * Math.PI * radius
  const offset = metrics.kind === 'unlimited' ? 0 : circumference * (1 - metrics.fraction)
  const countdown = formatResetCountdown(w.resetsAt, undefined, locale)
  const tooltipText = buildRingTooltip(w, mode, locale)

  return (
    <div
      className={`ft-quota-ring ft-quota-ring--${metrics.tone}`}
      title={tooltipText}
      data-ft-quota-ring={w.id ?? w.name}
      data-ft-quota-tone={metrics.tone}
    >
      <div className="ft-quota-ring-svg-wrap" style={{ width: ringSize, height: ringSize }}>
        <svg
          className="ft-quota-ring-svg"
          role="progressbar"
          aria-valuenow={metrics.ariaValueNow}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={t(locale, 'oauth.quota.ariaLabel', { name: w.name, value: metrics.centerText })}
          width={ringSize}
          height={ringSize}
          viewBox={`0 0 ${ringSize} ${ringSize}`}
        >
          <circle
            className="ft-quota-ring-track"
            cx={ringSize / 2}
            cy={ringSize / 2}
            r={radius}
            fill="none"
            strokeWidth={strokeWidth}
            strokeDasharray={metrics.kind === 'unlimited' ? '3 3' : undefined}
          />
          {metrics.kind === 'normal' && (
            <circle
              className="ft-quota-ring-arc"
              cx={ringSize / 2}
              cy={ringSize / 2}
              r={radius}
              fill="none"
              strokeWidth={strokeWidth}
              strokeDasharray={circumference}
              strokeDashoffset={offset}
              strokeLinecap="round"
            />
          )}
        </svg>
        <span className="ft-quota-ring-val" aria-hidden="true">
          {metrics.centerText}
        </span>
      </div>
      <div className="ft-quota-ring-label">{w.name}</div>
      {countdown && <div className="ft-quota-ring-countdown">{countdown}</div>}
    </div>
  )
}
