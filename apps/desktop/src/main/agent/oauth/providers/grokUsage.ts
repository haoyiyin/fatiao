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

export function parseGrokBillingUsage(payload: unknown): QuotaSnapshot {
    if (typeof payload !== 'object' || payload === null) return { providerId: 'grok-oauth', status: 'unavailable', windows: [], source: 'unavailable' };
    const p = payload as Record<string, unknown>;
    const rings: QuotaWindow[] = [];
    const config = (p.config as Record<string, unknown>) ?? {};
    if ((config.creditUsagePercent as number | undefined) !== undefined) {
        rings.push({
            id: 'primary',
            name: 'Credits',
            used: Math.round(config.creditUsagePercent as number),
            limit: 100,
            status: (config.creditUsagePercent as number) >= 100 ? 'rejected' : 'ok',
            resetsAt: typeof (p.currentPeriod as Record<string, unknown>)?.end === 'string' ? ((p.currentPeriod as Record<string, unknown>).end as string) : (typeof p.billingPeriodEnd === 'string' ? p.billingPeriodEnd : undefined)
        });
    }
    const onDemandCap = (config.onDemandCap as Record<string, unknown>) ?? {};
    const onDemandUsed = (p.onDemandUsed as Record<string, unknown>) ?? {};
    if ((onDemandCap.val as number | undefined) && (onDemandUsed.val as number | undefined)) {
        const cap = onDemandCap.val as number;
        const used = onDemandUsed.val as number;
        if (cap > 0) {
            const pct = Math.round((100 * used / cap) * 100) / 100;
            rings.push({
                id: 'ondemand',
                name: 'On-demand',
                used: pct,
                limit: 100,
                status: pct >= 100 ? 'rejected' : 'ok',
                aside: true,
                resetsAt: typeof (p.currentPeriod as Record<string, unknown>)?.end === 'string' ? ((p.currentPeriod as Record<string, unknown>).end as string) : undefined
            });
        }
    }
    return { providerId: 'grok-oauth', status: rings.some(r => r.status === 'rejected') ? 'error' : rings.length > 0 ? 'ok' : 'unavailable', windows: rings, source: 'active' };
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
