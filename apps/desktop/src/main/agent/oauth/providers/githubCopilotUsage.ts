import type { QuotaSnapshot, QuotaWindow } from '../types.js';

export function parseCopilotUsage(data: unknown): QuotaSnapshot {
    if (typeof data !== 'object' || data === null) return { providerId: 'github-copilot', status: 'unavailable', windows: [], source: 'unavailable' };
    const d = data as Record<string, unknown>;
    const rings: QuotaWindow[] = [];
    const snapshots = (d.quota_snapshots as Record<string, unknown>) ?? {};
    const plan = (d.copilot_plan as string | undefined) ?? 'individual' as string;
    const accountLabel = (d.login as string | undefined) ?? 'unknown' as string;
    const resetDates = [(d.quota_reset_at as string | undefined), (d.quota_reset_date_utc as string | undefined), (d.quota_reset_date as string | undefined), (d.limited_user_reset_date as string | undefined)].filter(Boolean);
    const resetDate = resetDates[0];
    const allowedKeys = ['premium_interactions', 'chat', 'completions'];
    for (const [key, val] of Object.entries(snapshots)) {
        if (typeof val !== 'object' || val === null) continue;
        if (!allowedKeys.includes(key)) continue;
        const v = val as Record<string, unknown>;
        if ((v.entitlement as number | undefined) === 0) continue;
        const unlimited = v.unlimited === true && v.has_quota !== false;
        const managed = v.unlimited === true && v.has_quota === false;
        const percent = typeof v.percent_remaining === 'number' ? v.percent_remaining : undefined;
        const quotaRemaining = typeof v.quota_remaining === 'number' ? v.quota_remaining : undefined;
        const creditsUsed = typeof v.credits_used === 'number' ? v.credits_used : undefined;
        let remaining: number;
        if (unlimited) remaining = 100;
        else if (managed) remaining = 0;
        else if (quotaRemaining !== undefined) remaining = quotaRemaining;
        else if (percent !== undefined) remaining = percent;
        else remaining = 100;
        const used = unlimited
            ? 0
            : creditsUsed !== undefined
                ? creditsUsed
                : quotaRemaining === undefined && percent !== undefined
                    ? Math.max(0, 100 - percent)
                    : 0;
        const limit = unlimited ? 0 : (typeof v.total_quota === 'number' ? v.total_quota : 100);
        const status = unlimited ? 'ok' : (managed || remaining <= 0 ? 'rejected' : 'ok');
        const displayKey = key === 'premium_interactions' ? ((v.token_based_billing as boolean) ? 'Premium credits' : 'Premium requests') : key.charAt(0).toUpperCase() + key.slice(1);
        const ring: QuotaWindow = {
            id: key,
            name: displayKey,
            used: Math.round(used * 100) / 100,
            limit,
            status,
            resetsAt: resetDate
        };
        if (key === 'completions' || ((v.overage_permitted as boolean | undefined) && key !== 'premium_interactions')) ring.aside = true;
        rings.push(ring);
    }
    const monthlyQuotas = (d.monthly_quotas as Record<string, unknown>) ?? {};
    for (const [key, val] of Object.entries(monthlyQuotas)) {
        if (typeof val !== 'object' || val === null) continue;
        const v = val as Record<string, unknown>;
        rings.push({ id: key, name: key, used: (v.used as number) ?? 0, limit: (v.limit as number) ?? 100, status: ((v.used as number) ?? 0) >= ((v.limit as number) ?? 100) ? 'rejected' : 'ok' });
    }
    const limitedUserQuotas = (d.limited_user_quotas as Record<string, unknown>) ?? {};
    for (const [key, val] of Object.entries(limitedUserQuotas)) {
        if (typeof val !== 'object' || val === null) continue;
        const v = val as Record<string, unknown>;
        rings.push({ id: key, name: key, used: (v.used as number) ?? 0, limit: (v.limit as number) ?? 100, status: ((v.used as number) ?? 0) >= ((v.limit as number) ?? 100) ? 'rejected' : 'ok' });
    }
    return { providerId: 'github-copilot', status: rings.some(r => r.status === 'rejected') ? 'error' : rings.length > 0 ? 'ok' : 'unavailable', windows: rings, source: 'active' };
}
