import type { QuotaSnapshot, QuotaWindow } from '../types.js';

function toNum(v: unknown): number | undefined {
    if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
    if (typeof v === 'string' && v.trim() !== '') {
        const n = Number(v);
        return Number.isFinite(n) ? n : undefined;
    }
    return undefined;
}

function round2(n: number): number { return Math.round(n * 100) / 100; }
function clamp(n: number, lo: number, hi: number): number { return Math.min(hi, Math.max(lo, n)); }
function capitalize(s: string): string { return s.charAt(0).toUpperCase() + s.slice(1); }

function normalizeResetDate(v: unknown): string | undefined {
    if (v === undefined || v === null || v === '') return undefined;
    if (typeof v === 'string') {
        const trimmed = v.trim();
        if (!trimmed) return undefined;
        // Numeric timestamps as strings.
        if (/^\d+(\.\d+)?$/.test(trimmed)) {
            const n = Number(trimmed);
            if (Number.isFinite(n) && n > 0) return new Date(n < 1e11 ? n * 1000 : n).toISOString();
            return undefined;
        }
        const d = new Date(trimmed);
        return Number.isFinite(d.getTime()) ? trimmed : undefined;
    }
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
        return new Date(v < 1e11 ? v * 1000 : v).toISOString();
    }
    return undefined;
}

export function parseCopilotUsage(data: unknown): QuotaSnapshot {
    if (typeof data !== 'object' || data === null) return { providerId: 'github-copilot', status: 'unavailable', windows: [], source: 'unavailable' };
    const d = data as Record<string, unknown>;
    const rings: QuotaWindow[] = [];
    const snapshots = (d.quota_snapshots as Record<string, unknown>) ?? {};
    const plan = typeof d.copilot_plan === 'string' ? d.copilot_plan : 'individual';
    const accountLabel = typeof d.login === 'string' ? d.login : 'unknown';
    const resetCandidates = [d.quota_reset_at, d.quota_reset_date_utc, d.quota_reset_date, d.limited_user_reset_date];
    let resetDate: string | undefined;
    for (const c of resetCandidates) { resetDate = normalizeResetDate(c); if (resetDate) break; }
    const allowedKeys = ['premium_interactions', 'chat', 'completions'];
    for (const [key, val] of Object.entries(snapshots)) {
        if (typeof val !== 'object' || val === null) continue;
        if (!allowedKeys.includes(key)) continue;
        const v = val as Record<string, unknown>;
        const entitlement = toNum(v.entitlement);
        const unlimitedFlag = v.unlimited === true;
        if (entitlement === 0 && !unlimitedFlag) continue;
        const displayKey = key === 'premium_interactions' ? (v.token_based_billing ? 'Premium credits' : 'Premium requests') : capitalize(key);
        const isAside = key === 'completions' || (Boolean(v.overage_permitted) && key !== 'premium_interactions');
        if (unlimitedFlag && v.has_quota !== false) {
            const ring: QuotaWindow = { id: key, name: displayKey, used: 0, limit: 0, status: 'unlimited', resetsAt: resetDate };
            if (isAside) ring.aside = true;
            rings.push(ring);
            continue;
        }
        if (unlimitedFlag && v.has_quota === false) {
            const ring: QuotaWindow = { id: key, name: displayKey, used: 0, limit: 0, status: 'unavailable', resetsAt: resetDate };
            if (isAside) ring.aside = true;
            rings.push(ring);
            continue;
        }
        const totalQuota = toNum(v.total_quota) ?? entitlement;
        const remaining = toNum(v.quota_remaining) ?? toNum(v.remaining);
        const percentRemaining = toNum(v.percent_remaining);
        const creditsUsed = toNum(v.credits_used);
        let used = 0;
        let limit = 100;
        let note: string | undefined;
        if (percentRemaining !== undefined) {
            const usedPct = clamp(100 - percentRemaining, 0, 100);
            used = round2(usedPct);
            limit = 100;
            note = totalQuota && totalQuota > 0 && remaining !== undefined ? `${Math.max(0, Math.round(totalQuota - remaining))}/${totalQuota}` : undefined;
        } else if (creditsUsed !== undefined && totalQuota && totalQuota > 0) {
            used = round2(clamp((creditsUsed / totalQuota) * 100, 0, 100));
            limit = 100;
            note = `${creditsUsed}/${totalQuota}`;
        } else if (totalQuota && totalQuota > 0 && remaining !== undefined) {
            const usedCount = Math.max(0, totalQuota - remaining);
            used = round2(clamp((usedCount / totalQuota) * 100, 0, 100));
            limit = 100;
            note = `${usedCount}/${totalQuota}`;
        } else if (creditsUsed !== undefined) {
            used = round2(creditsUsed);
            limit = 100;
        }
        const status: QuotaWindow['status'] = used >= 100 ? 'rejected' : used >= 80 ? 'warn' : 'ok';
        const ring: QuotaWindow = { id: key, name: displayKey, used, limit, status, resetsAt: resetDate, note };
        if (isAside) ring.aside = true;
        rings.push(ring);
    }
    if (rings.length === 0) {
        const monthlyQuotas = (d.monthly_quotas as Record<string, unknown>) ?? {};
        const limitedUserQuotas = (d.limited_user_quotas as Record<string, unknown>) ?? {};
        const emitted = new Set<string>();
        const pushObjectForm = (key: string, v: Record<string, unknown>) => {
            if (emitted.has(key)) return;
            emitted.add(key);
            const usedN = toNum(v.used) ?? 0;
            const limitN = toNum(v.limit) ?? 100;
            rings.push({ id: key, name: capitalize(key), used: usedN, limit: limitN, status: usedN >= limitN ? 'rejected' : usedN / (limitN || 1) >= 0.8 ? 'warn' : 'ok', resetsAt: resetDate, aside: key === 'completions' ? true : undefined });
        };
        for (const [key, val] of Object.entries(monthlyQuotas)) {
            if (emitted.has(key)) continue;
            const total = toNum(val);
            if (total !== undefined) {
                const remaining = toNum(limitedUserQuotas[key]);
                if (remaining === undefined) continue;
                const usedCount = Math.max(0, total - remaining);
                const usedPct = total > 0 ? round2(clamp((usedCount / total) * 100, 0, 100)) : 0;
                emitted.add(key);
                const ring: QuotaWindow = { id: key, name: capitalize(key), used: usedPct, limit: 100, status: usedPct >= 100 ? 'rejected' : usedPct >= 80 ? 'warn' : 'ok', resetsAt: resetDate, note: `${usedCount}/${total}` };
                if (key === 'completions') ring.aside = true;
                rings.push(ring);
                continue;
            }
            if (typeof val === 'object' && val !== null) pushObjectForm(key, val as Record<string, unknown>);
        }
        for (const [key, val] of Object.entries(limitedUserQuotas)) {
            if (emitted.has(key)) continue;
            if (typeof val === 'object' && val !== null) { pushObjectForm(key, val as Record<string, unknown>); continue; }
            // Numeric remaining without a monthly total carries no denominator; skip.
        }
    }
    return {
        providerId: 'github-copilot',
        status: rings.some(r => r.status === 'rejected') ? 'error' : rings.length > 0 ? 'ok' : 'unavailable',
        windows: rings,
        source: 'active',
        plan,
        accountLabel,
        readAt: new Date().toISOString(),
        usageUrl: 'https://github.com/settings/copilot',
    };
}
