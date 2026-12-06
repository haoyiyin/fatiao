import React from 'react';
import type { QuotaWindowView, RingMetrics } from './quotaRingModel';
import { computeRingMetrics, buildRingTooltip, formatResetCountdown } from './quotaRingModel';

interface QuotaRingProps {
  window: QuotaWindowView;
  mode: 'used' | 'left';
  locale?: string;
  ringSize?: number;
  strokeWidth?: number;
}

export function QuotaRing({ window: w, mode, locale, ringSize = 48, strokeWidth = 4 }: QuotaRingProps) {
  const metrics = computeRingMetrics(w, mode);
  const radius = ringSize / 2 - strokeWidth / 2;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference - metrics.fraction * circumference;

  const tooltip = buildRingTooltip(w, mode, locale);
  const countdown = formatResetCountdown(w.resetsAt, undefined, locale);

  return (
    <div className={`ft-quota-ring ft-quota-ring--${metrics.tone}`} title={tooltip}>
      <svg
        role="progressbar"
        aria-valuenow={metrics.ariaValueNow}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label="Quota usage percentage"
        width={ringSize}
        height={ringSize}
        viewBox={`0 0 ${ringSize} ${ringSize}`}
      >
        <circle
          cx={ringSize / 2}
          cy={ringSize / 2}
          r={radius}
          fill="transparent"
          stroke="currentColor"
          strokeWidth={strokeWidth}
          strokeOpacity={0.2}
        />
        <circle
          cx={ringSize / 2}
          cy={ringSize / 2}
          r={radius}
          fill="transparent"
          stroke="currentColor"
          strokeWidth={strokeWidth}
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          strokeLinecap="round"
          transform={`rotate(-90 ${ringSize / 2} ${ringSize / 2})`}
        />
      </svg>
      <div className="ft-quota-ring-center">
        <div className="ft-quota-ring-label" aria-label={`${w.name}: ${metrics.centerText}`}>{w.name}</div>
        {metrics.centerText}
      </div>
      {countdown && <div className="ft-quota-ring-countdown">{countdown}</div>}
    </div>
  );
}
