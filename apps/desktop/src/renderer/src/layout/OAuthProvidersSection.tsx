import React, { useEffect, useState, useCallback } from 'react';
import { useSettings } from '../state/SettingsContext';
import { t } from '../i18n/i18n';
import { QuotaRing } from './QuotaRing';
import {
  DEFAULT_OAUTH_PROVIDER_CATALOG,
  type OAuthProviderRow,
  type QuotaSnapshotView,
  type QuotaWindowView,
} from './quotaRingModel';
import { loadQuotaDisplayMode, saveQuotaDisplayMode, type QuotaDisplayMode } from './quotaRingModel';

interface OAuthProviderStatusItem {
  id?: string;
  providerId: string;
  displayName?: string;
  authKinds?: string[];
  quotaSupport?: 'available' | 'passive' | 'unavailable';
  usageUrl?: string;
  signedIn?: boolean;
  status?: 'connected' | 'signed_out' | 'expired' | 'action_required' | 'not_connected';
  accountLabel?: string;
  plan?: string;
  planBadge?: string;
  error?: string | { code: string; message: string };
  actionUrl?: string;
  actionLabel?: string;
  snapshot?: QuotaSnapshotView;
}

function unwrapValue<T>(res: unknown): T | undefined {
  if (res && typeof res === 'object' && 'ok' in res && (res as { ok?: unknown }).ok === true) {
    return (res as { value?: T }).value;
  }
  return undefined;
}

const PROVIDER_COOLDOWN_MS = 30000;

interface PendingProgress {
  message: string;
  deviceCode?: string;
  verifyUrl?: string;
}

export function OAuthProvidersSection() {
  const { settings } = useSettings();
  const locale = settings.locale;
  const [mode, setMode] = useState<QuotaDisplayMode>(loadQuotaDisplayMode());
  const [providers, setProviders] = useState<OAuthProviderStatusItem[]>([]);
  const [quotas, setQuotas] = useState<Record<string, QuotaSnapshotView>>({});
  const [cooldowns, setCooldowns] = useState<Record<string, number>>({});
  const [busyProvider, setBusyProvider] = useState<Record<string, boolean>>({});
  const [pendingProgress, setPendingProgress] = useState<Record<string, PendingProgress>>({});
  const [pendingPrompt, setPendingPrompt] = useState<{ requestId: string; providerId?: string; message?: string; prompt?: string } | null>(null);

  const fetchProviders = useCallback(async () => {
    const res = await window.api.modelAuthListOAuthProviders();
    const data = unwrapValue<{ providers: OAuthProviderStatusItem[] }>(res);
    if (data?.providers) {
      // Normalize connection status: signedIn === true || status === "connected" -> "connected", else "not_connected"
      const normalized: OAuthProviderStatusItem[] = data.providers.map(p => ({
        ...p,
        status: (p.signedIn === true || p.status === 'connected') ? 'connected' : 'not_connected',
      }));
      setProviders(normalized);
    }
  }, []);

  const subscribeQuotas = useCallback(async (subscribe: boolean) => {
    const res = await window.api.modelAuthOAuthQuotas(subscribe);
    const data = unwrapValue<{ quotas: Record<string, QuotaSnapshotView> }>(res);
    if (data?.quotas) {
      setQuotas(data.quotas);
    }
  }, []);

  useEffect(() => {
    fetchProviders();
    subscribeQuotas(true);
    const unsubAll = window.api.onModelAuthEvent((payload) => {
      const data = payload as { type?: string; providerId?: string; snapshot?: QuotaSnapshotView; message?: string; deviceCode?: string; verifyUrl?: string };
      if (data.type === 'oauth_providers_changed') {
        fetchProviders();
        subscribeQuotas(true);
      } else if (data.type === 'oauth_quota_updated' && data.providerId && data.snapshot) {
        const snap = data.snapshot;
        if (snap && snap.providerId) {
          setQuotas((prev) => ({ ...prev, [snap.providerId as string]: snap }));
        }
      } else if (data.type === 'oauth_progress' && data.providerId) {
        setPendingProgress(prev => ({
          ...prev,
          [data.providerId!]: { message: data.message!, deviceCode: data.deviceCode, verifyUrl: data.verifyUrl },
        }));
      }
    });
    const unsubPrompt = window.api.onModelAuthPrompt((payload) => {
      const req = payload as { requestId: string; providerId?: string; message?: string; prompt?: string };
      setPendingPrompt(req);
    });
    return () => {
      unsubAll();
      unsubPrompt();
      subscribeQuotas(false);
    };
  }, [fetchProviders, subscribeQuotas]);

  const handleSignIn = async (id: string) => {
    setBusyProvider(prev => ({ ...prev, [id]: true }));
    try {
      await window.api.modelAuthOAuthLogin(id);
    } finally {
      setBusyProvider(prev => { const next = { ...prev }; delete next[id]; return next; });
    }
    fetchProviders();
  };

  const handleSignOut = async (id: string) => {
    setBusyProvider(prev => ({ ...prev, [id]: true }));
    try {
      await window.api.modelAuthOAuthLogout(id);
    } finally {
      setBusyProvider(prev => { const next = { ...prev }; delete next[id]; return next; });
    }
    fetchProviders();
  };

  const handleRefreshAll = useCallback(async () => {
    const res = await window.api.modelAuthOAuthRefreshQuota(undefined, false);
    const data = unwrapValue<{ quotas: Record<string, QuotaSnapshotView> }>(res);
    if (data?.quotas) {
      setQuotas(data.quotas);
    }
    fetchProviders();
  }, [fetchProviders]);

  const handleCancel = async () => {
    if (!pendingPrompt?.providerId) return;
    await window.api.modelAuthOAuthCancel(pendingPrompt.providerId);
    setPendingPrompt(null);
    fetchProviders();
  };

  const handleAnswer = async (value: string) => {
    if (!pendingPrompt?.requestId) return;
    await window.api.modelAuthAnswer(pendingPrompt.requestId, value);
    setPendingPrompt(null);
    fetchProviders();
  };

  const mergedProviders = (): OAuthProviderRow[] => {
    const map = new Map(providers.map(p => [p.providerId ?? p.id, p]));
    return DEFAULT_OAUTH_PROVIDER_CATALOG.map(cat => {
      const status = map.get(cat.id);
      // Merge snapshot from quotas[cat.id] or fallback to status.snapshot
      const quotaSnap = quotas[cat.id];
      const mergedStatus = status ? {
        ...status,
        snapshot: quotaSnap ?? status.snapshot,
        planBadge: status.planBadge ?? status.plan ?? quotaSnap?.plan,
        accountLabel: status.accountLabel ?? quotaSnap?.accountLabel,
      } : undefined;
      return { ...cat, statusInfo: mergedStatus };
    });
  };



  const copyToClipboard = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {}
  };

  const openExternal = async (url: string) => {
    try {
      await window.api.workshopOpenExternal({ url });
    } catch {}
  };

  const handleRefresh = useCallback(async (id: string) => {
    if (cooldowns[id]) return;
    const now = Date.now();
    setCooldowns(prev => ({ ...prev, [id]: now + PROVIDER_COOLDOWN_MS }));
    try {
      const res = await window.api.modelAuthOAuthRefreshQuota(id, false);
      const data = unwrapValue<{ quotas: Record<string, QuotaSnapshotView> }>(res);
      if (data?.quotas) {
        setQuotas(data.quotas);
      }
    } finally {
      setTimeout(() => {
        setCooldowns(prev => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
      }, PROVIDER_COOLDOWN_MS);
    }
    fetchProviders();
  }, [cooldowns, fetchProviders]);

  return (
    <div className="ft-oauth-section">
      <div className="ft-oauth-header">
        <h2>{t(locale, 'oauth.section.title')}</h2>
        <div className="ft-oauth-actions">
          <div className="ft-quota-mode-pill">
            <button type="button" onClick={() => { setMode("used"); saveQuotaDisplayMode("used"); }} className={mode === 'used' ? 'active' : ''}>
              {t(locale, 'oauth.mode.used')}
            </button>
            <button type="button" onClick={() => { setMode("left"); saveQuotaDisplayMode("left"); }} className={mode === 'left' ? 'active' : ''}>
              {t(locale, 'oauth.mode.left')}
            </button>
          </div>
          <button type="button" className="ft-oauth-btn" onClick={handleRefreshAll}>{t(locale, 'oauth.refresh')}</button>
        </div>
      </div>
      <div className="ft-oauth-grid">
        {mergedProviders().map((row: OAuthProviderRow) => {
          const statusInfo = row.statusInfo;
          const snapshot = statusInfo?.snapshot;
          const quota = snapshot?.quota;
          const isUnavailable = quota?.status === 'unavailable';
          const hasBeenUsed = snapshot != null && quota != null;
          const quotaSupport = snapshot?.quotaSupport ?? statusInfo?.quotaSupport;
          const usageUrl = statusInfo?.usageUrl ?? snapshot?.usageUrl;

          return (
            <div key={row.id} className="ft-oauth-card">
              <div className="ft-oauth-card-head">
                <span className="ft-oauth-icon">{row.icon}</span>
                <div className="ft-oauth-card-title">
                  <div className="ft-oauth-name">{row.displayName}</div>
                  <div className="ft-oauth-desc">{row.description}</div>
                </div>
                {statusInfo?.status === 'connected' && <span className="badge-connected">{t(locale, 'oauth.status.connected')}</span>}
                {statusInfo?.status === 'not_connected' && <span className="badge-not-connected">{t(locale, 'oauth.status.not_connected')}</span>}
                {snapshot?.stale && <span className="badge-stale">{t(locale, 'oauth.stale')}</span>}
              </div>
              <div className="ft-oauth-body">
                {statusInfo?.accountLabel && <div className="ft-account">{statusInfo.accountLabel}</div>}
                {statusInfo?.planBadge && <div className="ft-plan">{statusInfo.planBadge}</div>}
                {statusInfo?.error && (
                  <div className="ft-quota-error">
                    {typeof statusInfo.error === 'string' ? statusInfo.error : t(locale, 'oauth.error.generic')}
                    {(statusInfo.usageUrl || snapshot?.usageUrl) && (
                      <button type="button" className="ft-oauth-btn" onClick={() => openExternal(statusInfo.usageUrl ?? snapshot!.usageUrl!)}>
                        {t(locale, 'oauth.quota.external')}
                      </button>
                    )}
                  </div>
                )}
                {statusInfo?.status === 'connected' && quotaSupport === 'unavailable' && !snapshot?.windows?.length && (
                  <div className="ft-quota-unavailable">
                    {t(locale, 'oauth.quota.unavailable')}
                    {usageUrl && (
                      <button type="button" className="ft-oauth-btn" onClick={() => openExternal(usageUrl)}>
                        {t(locale, 'oauth.quota.external')}
                      </button>
                    )}
                  </div>
                )}
                {statusInfo?.status === 'connected' && quotaSupport === 'passive' && !snapshot?.windows?.length && (
                  <div className="ft-quota-passive">
                    {t(locale, 'oauth.quota.afterFirstRequest')}
                  </div>
                )}
                {quotaSupport !== 'unavailable' && snapshot?.windows && snapshot.windows.length > 0 ? (
                  <div className="ft-quota-rings">
                    {snapshot.windows.map((w: QuotaWindowView) => (
                      <QuotaRing key={w.id ?? w.name ?? -1} window={w} mode={mode} locale={locale} />
                    ))}
                    {snapshot.stale && <span className="badge-stale">{t(locale, 'oauth.stale')}</span>}
                  </div>
                ) : (!isUnavailable && quota ? (
                  <QuotaRing window={quota} mode={mode} locale={locale} />
                ) : null)}
                {pendingProgress[row.id] && (
                  <div className="ft-oauth-pending">
                    <div className="ft-input-text">{pendingProgress[row.id].message}</div>
                    {pendingProgress[row.id].deviceCode && (
                      <div className="ft-device-code">{pendingProgress[row.id].deviceCode}</div>
                    )}
                    {pendingProgress[row.id].verifyUrl && (
                      <a href={pendingProgress[row.id].verifyUrl} target="_blank" rel="noopener noreferrer">{pendingProgress[row.id].verifyUrl}</a>
                    )}
                  </div>
                )}
                {pendingPrompt && pendingPrompt.providerId === row.id && (
                  <div className="ft-oauth-pending">
                    <div className="ft-input-text">{pendingPrompt.message ?? pendingPrompt.prompt}</div>
                    <PromptInput providerId={row.id} onAnswer={handleAnswer} onCancel={handleCancel} locale={locale} />
                  </div>
                )}
              </div>
              <div className="ft-oauth-actions">
                {statusInfo?.status !== 'connected' && (
                  <button type="button" className="ft-oauth-btn ft-oauth-btn-primary" onClick={() => handleSignIn(row.id)} disabled={!!busyProvider[row.id]}>{t(locale, 'oauth.actions.signin')}</button>
                )}
                {statusInfo?.status === 'connected' && (
                  <button type="button" className="ft-oauth-btn" onClick={() => handleSignOut(row.id)}>{t(locale, 'oauth.actions.signout')}</button>
                )}
                <button type="button" className="ft-oauth-btn" onClick={() => handleRefresh(row.id)} disabled={!!cooldowns[row.id] || busyProvider[row.id]}>{t(locale, 'oauth.actions.refresh')}</button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

interface PromptInputProps {
  providerId: string;
  onAnswer: (value: string) => void;
  onCancel: () => void;
  locale: string;
}

function PromptInput({ providerId, onAnswer, onCancel, locale }: PromptInputProps) {
  const [promptInput, setPromptInput] = useState('');
  const handleSubmit = () => {
    if (promptInput.trim()) {
      onAnswer(promptInput);
      setPromptInput('');
    }
  };
  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleSubmit();
    }
  };
  return (
    <div style={{ display: 'flex', gap: '8px', alignItems: 'center', marginTop: '8px' }}>
      <input
        type="text"
        className="ft-input-code"
        placeholder="Enter response"
        value={promptInput}
        onChange={(e) => setPromptInput(e.target.value)}
        onKeyDown={handleKeyDown}
      />
      <button type="button" className="ft-oauth-btn" onClick={handleSubmit}>{t(locale, 'bot.create.submit')}</button>
      <button type="button" className="ft-oauth-btn" onClick={onCancel}>{t(locale, 'oauth.actions.cancel')}</button>
    </div>
  );
}

export default OAuthProvidersSection;
