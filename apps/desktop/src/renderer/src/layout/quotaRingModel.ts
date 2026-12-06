export type QuotaDisplayMode = 'used' | 'left';

export interface QuotaWindowView {
  id?: string;
  amount?: number;
  unit?: string;
  pool?: string;
  model?: string;
  aside?: boolean;
  display?: string;
  name: string;
  used: number;
  limit: number;
  status: 'ok' | 'warn' | 'rejected' | 'unlimited' | 'unavailable';
  resetsAt?: string;
  poolOrModel?: string;
}

export interface QuotaSnapshotView {
  stale?: boolean;
  providerId?: string;
  displayName?: string;
  accountLabel?: string;
  planBadge?: string;
  quota?: QuotaWindowView;
  windows?: QuotaWindowView[];
  source?: 'active' | 'passive' | 'unavailable';
  usageUrl?: string;
  plan?: string;
  error?: string;
  readAt?: string;
  pendingDeviceCodeUrl?: string;
  pendingPromptText?: string;
  poolOrModel?: string;
  quotaSupport?: 'available' | 'passive' | 'unavailable';
}

export interface OAuthProviderRow {
  id: string;
  displayName: string;
  icon: string;
  description: string;
  mode: 'active' | 'passive';
  statusInfo?: any;
}

export interface RingMetrics {
  kind: 'normal' | 'unlimited' | 'unavailable';
  centerText: string;
  fraction: number;
  tone: 'normal' | 'warn' | 'exhausted' | 'unlimited' | 'muted';
  ariaValueNow: number;
}

export const QUOTA_MODE_STORAGE_KEY = 'fatiao.oauth.quotaMode';

export function loadQuotaDisplayMode(): QuotaDisplayMode {
  try {
    const val = localStorage.getItem(QUOTA_MODE_STORAGE_KEY);
    if (val === 'used' || val === 'left') return val;
  } catch {}
  return 'used';
}

export function saveQuotaDisplayMode(mode: QuotaDisplayMode): void {
  try {
    localStorage.setItem(QUOTA_MODE_STORAGE_KEY, mode);
  } catch {}
}

export function computeRingMetrics(w: QuotaWindowView, mode: QuotaDisplayMode): RingMetrics {
  if (w.status === 'unlimited') {
    return { kind: 'unlimited', centerText: '∞', fraction: 1, tone: 'unlimited', ariaValueNow: 100 };
  }
  if (w.status === 'unavailable' || w.used == null || !Number.isFinite(w.used)) {
    return { kind: 'unavailable', centerText: '—', fraction: 0, tone: 'muted', ariaValueNow: 0 };
  }
  const used = Math.max(0, Math.min(100, w.used));
  const displayPercent = mode === 'left' ? Math.max(0, 100 - used) : used;
  let tone: 'normal' | 'warn' | 'exhausted' = 'normal';
  if (used >= 100 || w.status === 'rejected') {
    tone = 'exhausted';
  } else if (used >= 80 || w.status === 'warn') {
    tone = 'warn';
  }
  const centerText = displayPercent < 10 && !Number.isInteger(displayPercent)
    ? `${displayPercent.toFixed(1)}%`
    : `${Math.round(displayPercent)}%`;
  return { kind: 'normal', centerText, fraction: displayPercent / 100, tone, ariaValueNow: displayPercent };
}

export function formatResetCountdown(resetsAtIso?: string, nowMs?: number, locale?: string): string {
  if (!resetsAtIso) return '';
  const now = nowMs ?? Date.now();
  const resetTime = new Date(resetsAtIso).getTime();
  const diffMs = resetTime - now;
  if (diffMs <= 0) return '已重置';
  const days = Math.floor(diffMs / (1000 * 60 * 60 * 24));
  if (days > 7) {
    const dateStr = new Date(resetTime).toLocaleDateString(locale, { month: 'short', day: 'numeric' });
    return `${dateStr} 重置`;
  }
  const hours = Math.floor((diffMs % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
  const mins = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));
  if (locale === 'zh-CN') {
    return `${hours}小时${mins}分后`;
  }
  return `in ${hours}h ${mins}m`;
}

export function buildRingTooltip(w: QuotaWindowView, mode: QuotaDisplayMode, locale?: string): string {
  const metrics = computeRingMetrics(w, mode);
  const parts: string[] = [];
  parts.push(`Used: ${metrics.centerText}`);
  if (w.limit != null && Number.isFinite(w.limit)) {
    parts.push(`of ${w.limit.toLocaleString(locale)}`);
  }
  if (w.resetsAt) {
    const countdown = formatResetCountdown(w.resetsAt, undefined, locale);
    if (countdown) parts.push(countdown);
  }
  if (w.poolOrModel) parts.push(`Pool: ${w.poolOrModel}`);
  return parts.join(' • ');
}

export const DEFAULT_OAUTH_PROVIDER_CATALOG: OAuthProviderRow[] = [
  { id: 'chatgpt-api', displayName: 'ChatGPT API', icon: '🤖', description: 'OpenAI ChatGPT', mode: 'active' },
  { id: 'claude-oauth', displayName: 'Claude OAuth', icon: '🧠', description: 'Anthropic Claude', mode: 'active' },
  { id: 'google-antigravity-acp', displayName: 'Google ACP', icon: '🔍', description: 'Google Antigravity', mode: 'passive' },
  { id: 'kimi-oauth', displayName: 'Kimi OAuth', icon: '🌙', description: 'Moonshot Kimi', mode: 'active' },
  { id: 'nous-portal', displayName: 'Nous Portal', icon: '🌀', description: 'Nous Research', mode: 'active' },
  { id: 'grok-oauth', displayName: 'Grok OAuth', icon: '🚀', description: 'xAI Grok', mode: 'active' },
  { id: 'github-copilot', displayName: 'GitHub Copilot', icon: '🐙', description: 'GitHub Copilot', mode: 'active' },
];
