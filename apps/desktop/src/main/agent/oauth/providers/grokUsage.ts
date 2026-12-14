import type { QuotaSnapshot, QuotaWindow } from '../types.js';

export function resolveGrokBinary(opts?: { grokBinDir?: string; grokHome?: string }): { path: string; instructions: string } | null {
    const envDir = opts?.grokBinDir ?? process.env.GROK_BIN_DIR;
    if (envDir) {
        const candidate = `${envDir}/grok`;
        try { require.resolve(candidate); return { path: candidate, instructions: '' }; } catch {}
    }
    const homeDir = opts?.grokHome ?? process.env.GROK_HOME ?? `${process.env.HOME || process.env.USERPROFILE}/.grok`;
    const homeBin = `${homeDir}/bin/grok`;
    try { require.resolve(homeBin); return { path: homeBin, instructions: '' }; } catch {}
    const paths = process.env.PATH?.split(':') ?? [];
    for (const p of paths) {
        try { require.resolve(`${p}/grok`); return { path: `${p}/grok`, instructions: '' }; } catch {}
    }
    const downloadsDir = `${process.env.HOME || process.env.USERPROFILE}/Downloads`;
    const nativeBin = `${downloadsDir}/grok-1.*`;
    try { require.resolve(nativeBin); return { path: nativeBin, instructions: '' }; } catch {}
    return {
        path: '',
        instructions: 'Install Grok CLI: curl -fsSL https://x.ai/cli/install.sh | bash (Linux/macOS) or irm https://x.ai/cli/install.ps1 | iex (Windows)'
    };
}

export function classifyGrok401(bodyText: string): 'expired' | 'transient' {
    if (/invalid or expired credentials/i.test(bodyText)) return 'expired';
    return 'transient';
}

function asRecordGrok(v: unknown): Record<string, unknown> {
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};
}
function finiteNumGrok(v: unknown): number | undefined {
    return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}
function strGrok(v: unknown): string | undefined {
    return typeof v === 'string' && v.trim().length > 0 ? v : undefined;
}
function moneyValGrok(v: unknown): number | undefined {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    const rec = asRecordGrok(v);
    return finiteNumGrok(rec.val);
}
function windowStatusGrok(used: number): QuotaWindow['status'] {
    return used >= 100 ? 'rejected' : used >= 80 ? 'warn' : 'ok';
}
function spanLabelGrok(spanSeconds: number | undefined): string {
    if (spanSeconds === undefined) return 'Credits';
    const h = spanSeconds / 3600;
    const d = spanSeconds / 86400;
    if (d >= 6 && d <= 8) return '7d';
    if (d >= 27 && d <= 32) return '30d';
    if (h >= 20 && h <= 28) return '24h';
    if (h >= 4 && h <= 6) return '5h';
    if (d >= 20) return '30d';
    if (d >= 6) return '7d';
    return 'Credits';
}

export function parseGrokBillingUsage(payload: unknown): QuotaSnapshot {
    const readAt = new Date().toISOString();
    if (typeof payload !== 'object' || payload === null) return { providerId: 'grok-oauth', status: 'unavailable', windows: [], source: 'unavailable', readAt };
    const p = payload as Record<string, unknown>;
    const rings: QuotaWindow[] = [];
    const config = asRecordGrok(p.config);
    const currentPeriod = asRecordGrok(config.currentPeriod ?? p.currentPeriod);
    const hasCurrentPeriod = typeof (config.currentPeriod ?? p.currentPeriod) === 'object' && (config.currentPeriod ?? p.currentPeriod) !== null;
    const resetsAt = strGrok(currentPeriod.end) ?? strGrok(config.billingPeriodEnd) ?? strGrok(p.billingPeriodEnd);
    const periodStart = strGrok(currentPeriod.start) ?? strGrok(config.billingPeriodStart) ?? strGrok(p.billingPeriodStart);
    let spanSeconds: number | undefined;
    let name = 'Credits';
    const periodType = typeof currentPeriod.type === 'string' ? currentPeriod.type : undefined;
    if (periodType === 'USAGE_PERIOD_TYPE_WEEKLY') {
        name = '7d';
        spanSeconds = 604800;
    } else if (periodStart && resetsAt) {
        const startMs = Date.parse(periodStart);
        const endMs = Date.parse(resetsAt);
        if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
            spanSeconds = Math.round((endMs - startMs) / 1000);
            name = spanLabelGrok(spanSeconds);
        }
    }
    if (!hasCurrentPeriod && spanSeconds === undefined) name = 'Credits';
    let primaryUsed = finiteNumGrok(config.creditUsagePercent);
    if (primaryUsed === undefined && Array.isArray(config.productUsage)) {
        let max: number | undefined;
        for (const entry of config.productUsage) {
            const v = finiteNumGrok(asRecordGrok(entry).usagePercent);
            if (v !== undefined && (max === undefined || v > max)) max = v;
        }
        primaryUsed = max;
    }
    if (primaryUsed !== undefined) {
        const used = Math.round(primaryUsed);
        rings.push({
            id: 'primary',
            name,
            used,
            limit: 100,
            status: windowStatusGrok(used),
            ...(resetsAt ? { resetsAt } : {}),
            ...(spanSeconds !== undefined ? { spanSeconds } : {}),
        });
    }
    const onDemandCapRaw = config.onDemandCap ?? p.onDemandCap;
    const onDemandUsedRaw = config.onDemandUsed ?? p.onDemandUsed;
    const cap = moneyValGrok(onDemandCapRaw);
    const usedVal = moneyValGrok(onDemandUsedRaw);
    if (cap !== undefined && usedVal !== undefined && cap > 0) {
        const pct = Math.round((100 * usedVal / cap) * 100) / 100;
        rings.push({
            id: 'ondemand',
            name: 'On-demand',
            used: pct,
            limit: 100,
            status: windowStatusGrok(pct),
            aside: true,
            ...(resetsAt ? { resetsAt } : {}),
        });
    }
    return { providerId: 'grok-oauth', status: rings.some(r => r.status === 'rejected') ? 'error' : rings.length > 0 ? 'ok' : 'unavailable', windows: rings, source: 'active', readAt };
}

export function parseGrok429Reset(headers: Headers | Record<string, string>, nowMs?: number): string {
    const hdrs = headers instanceof Headers ? Object.fromEntries(headers.entries()) : headers;
    const lowerKeys = typeof hdrs === 'object' && hdrs !== null ? Object.fromEntries(Object.keys(hdrs).map(k => [k.toLowerCase(), hdrs[k]])) : {};
    const retryAfter = lowerKeys['retry-after'];
    if (retryAfter) {
        const parsedDate = Date.parse(retryAfter);
        if (!Number.isNaN(parsedDate)) {
            return new Date(parsedDate).toISOString();
        }
        const secs = Number(retryAfter);
        if (Number.isFinite(secs) && secs > 0) {
            return new Date(Date.now() + secs * 1000).toISOString();
        }
    }
    const ratelimitResetKey = Object.keys(lowerKeys).find(k => k === 'x-ratelimit-reset' || /ratelimit.*reset/.test(k));
    const ratelimitReset = ratelimitResetKey ? lowerKeys[ratelimitResetKey] : undefined;
    if (ratelimitReset) {
        const ts = Number(ratelimitReset);
        if (Number.isFinite(ts) && ts > 0) {
            return new Date(ts * 1000).toISOString();
        }
        const parsedDate = Date.parse(ratelimitReset);
        if (!Number.isNaN(parsedDate)) return new Date(parsedDate).toISOString();
    }
    const fallback = nowMs ?? Date.now();
    return new Date(fallback + 5 * 60_000).toISOString();
}
