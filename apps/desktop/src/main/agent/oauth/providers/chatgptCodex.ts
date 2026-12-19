import type { OAuthStoredCredential, QuotaSnapshot, QuotaWindow, QuotaWindowStatus } from '../types';
import { sanitizeOAuthError } from '../types';

/**
 * Extract claims from a JWT token (access or id_token).
 * @param token JWT token string
 * @returns Decoded claims object
 */
export function extractCodexJwtClaims(token: string): Record<string, unknown> {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('Invalid JWT format');
  const payload = parts[1];
  const decoder = new TextDecoder();
  const json = decoder.decode(Buffer.from(payload, 'base64url'));
  return JSON.parse(json);
}

/**
 * Extract critical identity fields from Codex tokens.
 * @param oauthCred OAuth credential with access/id_token
 * @returns Essential identity fields
 */
export function extractCodexIdentity(oauthCred: OAuthStoredCredential): {
  accountId: string;
  email: string;
  plan: string;
  subject: string;
} {
  const claims = extractCodexJwtClaims(oauthCred.access || oauthCred.idToken || 'invalid');
  
  // Extract chatgpt_account_id from claims
  const authClaim = claims['https://api.openai.com/auth'] as Record<string, unknown> | undefined;
  const accountId = (authClaim?.chatgpt_account_id || 
                (claims as Record<string, unknown>)['chatgpt_account_id']) as string;

  if (!accountId) throw new Error('Missing chatgpt_account_id in token');

  // Extract email
  const email = (claims['https://api.openai.com/profile'] as Record<string, unknown>)?.email as string || 
               claims.email as string;

  if (!email) throw new Error('Missing email in token');

  // Extract plan
  const plan = (authClaim?.chatgpt_plan_type as string) || 
               (claims as Record<string, unknown>)['chatgpt_plan_type'] as string || 
               'free';

  return {
    accountId,
    email,
    plan,
    subject: claims.sub as string
  };
}

export function formatCodexWindowName(seconds: number | undefined, fallback: string): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return fallback;
  if (seconds >= 86400) {
    if (seconds % 86400 === 0) return `${seconds / 86400}d`;
    return `${Math.round(seconds / 86400)}d`;
  }
  if (seconds >= 3600) return `${Math.round(seconds / 3600)}h`;
  if (seconds >= 60) return `${Math.round(seconds / 60)}m`;
  return `${seconds}s`;
}

/**
 * Transform request body to Codex Responses format.
 * @param input Original request body
 * @returns Transformed body
 */
export function transformToCodexResponsesBody(input: any): any {
  const body = { ...input };

  // Force stream and store
  body.store = false;
  body.stream = true;

  // Normalize instructions
  const systemItems = [];
  const newInput = [];

  if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (item.role === 'system' || item.role === 'developer') {
        if (typeof item.content === 'string') {
          systemItems.push(item.content);
        } else if (Array.isArray(item.content)) {
          for (const part of item.content) {
            if (part.type === 'input_text' || part.type === 'text') {
              systemItems.push(part.text);
            }
          }
        }
      } else {
        newInput.push(item);
      }
    }
  }

  body.instructions = systemItems.join('\n\n') || 'You are a helpful assistant.';
  // GPT-6.x supports a leading developer item carrying the system prompt while
  // still requiring a valid `instructions` string for compatibility.
  if (typeof body.model === 'string' && /^gpt-6/i.test(body.model) && systemItems.length > 0) {
    newInput.unshift({ role: 'developer', content: systemItems.join('\n\n') });
  }
  body.input = newInput.length > 0 ? newInput : body.input;

  // Normalize string input
  if (typeof body.input === 'string') {
    body.input = [{
      role: 'user',
      content: [{ type: 'input_text', text: body.input }]
    }];
  }

  // Strip rejected fields
  const rejectedFields = [
    'max_output_tokens',
    'max_tokens',
    'prompt_cache_retention',
    'previous_response_id',
    'truncation',
    'user',
    'metadata',
    'safety_identifier',
    'stream_options'
  ];
  for (const field of rejectedFields) {
    delete body[field];
  }

  // Normalize tools
  if (body.tools) {
    body.tools = body.tools.map((tool: any) => {
      if (tool.strict === true || tool.strict === false) {
        delete tool.strict;
      }
      return tool;
    });
  }

  // Preserve reasoning (effort/summary) and always request encrypted reasoning
  // so multi-turn Codex conversations can carry it back.
  if (body.reasoning && typeof body.reasoning === 'object') {
    const reasoning: Record<string, unknown> = { ...(body.reasoning as Record<string, unknown>) };
    if (reasoning.effort !== undefined) reasoning.effort = reasoning.effort;
    if (reasoning.summary !== undefined) reasoning.summary = reasoning.summary;
    body.reasoning = reasoning;
  }
  const existingInclude = Array.isArray(body.include) ? body.include : [];
  if (!existingInclude.includes('reasoning.encrypted_content')) {
    body.include = [...existingInclude, 'reasoning.encrypted_content'];
  } else {
    body.include = existingInclude;
  }
  // prompt_cache_key is preserved from input (not in rejectedFields).
  if (typeof body.prompt_cache_key === 'string' && body.prompt_cache_key.trim() === '') {
    delete body.prompt_cache_key;
  }

  return body;
}

/**
 * Parse WHAM usage response into QuotaSnapshot.
 * @param json WHAM response JSON
 * @param cred OAuth credential
 * @returns QuotaSnapshot
 */
function whamResetAt(w: any, nowMs = Date.now()): string | undefined {
  if (!w) return undefined;
  if (w.reset_at) {
    const ms = typeof w.reset_at === 'string' ? Date.parse(w.reset_at) : w.reset_at * 1000;
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  if (w.reset_after_seconds) return new Date(nowMs + w.reset_after_seconds * 1000).toISOString();
  return undefined;
}
function toUsedNum(v: unknown): number {
  const n = typeof v === 'string' ? Number(v) : (v as number);
  return Number.isFinite(n as number) ? (n as number) : 0;
}
export function parseWhamUsageSnapshot(json: any, cred: OAuthStoredCredential): QuotaSnapshot {
  const windows: QuotaWindow[] = [];
  const nowMs = Date.now();
  if (json.rate_limit?.primary_window) {
    const primary = json.rate_limit.primary_window;
    const used = toUsedNum(primary.used_percent);
    windows.push({ id: 'primary', name: formatCodexWindowName(primary.limit_window_seconds, '5h'), used, limit: 100, resetsAt: whamResetAt(primary, nowMs), spanSeconds: primary.limit_window_seconds, status: getQuotaWindowStatus(used) });
  }
  if (json.rate_limit?.secondary_window) {
    const secondary = json.rate_limit.secondary_window;
    const used = toUsedNum(secondary.used_percent);
    windows.push({ id: 'secondary', name: formatCodexWindowName(secondary.limit_window_seconds, '7d'), used, limit: 100, resetsAt: whamResetAt(secondary, nowMs), spanSeconds: secondary.limit_window_seconds, status: getQuotaWindowStatus(used) });
  }
  if (Array.isArray(json.additional_rate_limits)) {
    let idx = 0;
    for (const limit of json.additional_rate_limits) {
      idx++;
      if (!limit || typeof limit !== 'object') continue;
      // Shape 1: { limit_name, metered_feature, rate_limit: { primary_window, secondary_window } }
      if (limit.rate_limit && (limit.rate_limit.primary_window || limit.rate_limit.secondary_window)) {
        const rl = limit.rate_limit;
        const baseName = limit.limit_name || limit.metered_feature || limit.title || limit.name;
        const baseId = typeof limit.id === 'string' && limit.id ? limit.id : (baseName ? String(baseName).toLowerCase().replace(/[^a-z0-9]+/g, '-') : `additional-${idx}`);
        if (rl.primary_window) {
          const pw = rl.primary_window;
          const used = toUsedNum(pw.used_percent);
          const span = pw.limit_window_seconds;
          windows.push({ id: `${baseId}-primary`, name: formatCodexWindowName(span, baseName ? String(baseName) : 'Primary'), used, limit: 100, resetsAt: whamResetAt(pw, nowMs), spanSeconds: span, status: getQuotaWindowStatus(used) });
        }
        if (rl.secondary_window) {
          const sw = rl.secondary_window;
          const used = toUsedNum(sw.used_percent);
          const span = sw.limit_window_seconds;
          windows.push({ id: `${baseId}-secondary`, name: formatCodexWindowName(span, baseName ? String(baseName) : 'Secondary'), used, limit: 100, resetsAt: whamResetAt(sw, nowMs), spanSeconds: span, status: getQuotaWindowStatus(used) });
        }
        continue;
      }
      // Shape 2: { id, title, primary_window, secondary_window }
      if (limit.primary_window || limit.secondary_window) {
        const baseId = limit.id ? String(limit.id) : `additional-${idx}`;
        const title = limit.title || limit.name || limit.limit_name;
        if (limit.primary_window) {
          const pw = limit.primary_window;
          const used = toUsedNum(pw.used_percent);
          windows.push({ id: `${baseId}-primary`, name: formatCodexWindowName(pw.limit_window_seconds, title ? String(title) : 'Primary'), used, limit: 100, resetsAt: whamResetAt(pw, nowMs), spanSeconds: pw.limit_window_seconds, status: getQuotaWindowStatus(used) });
        }
        if (limit.secondary_window) {
          const sw = limit.secondary_window;
          const used = toUsedNum(sw.used_percent);
          windows.push({ id: `${baseId}-secondary`, name: formatCodexWindowName(sw.limit_window_seconds, title ? String(title) : 'Secondary'), used, limit: 100, resetsAt: whamResetAt(sw, nowMs), spanSeconds: sw.limit_window_seconds, status: getQuotaWindowStatus(used) });
        }
        continue;
      }
      // Shape 3: legacy flat
      const used = toUsedNum(limit.used_percent);
      windows.push({ id: limit.id ?? `additional-${idx}`, name: formatCodexWindowName(limit.limit_window_seconds, limit.name || limit.title || (limit.id ? String(limit.id) : 'Additional')), used, limit: 100, resetsAt: whamResetAt(limit, nowMs), spanSeconds: limit.limit_window_seconds, status: getQuotaWindowStatus(used) });
    }
  }
  return { providerId: 'chatgpt-api', status: windows.length ? 'ok' : 'unavailable', plan: json.plan_type ?? cred.plan, accountLabel: cred.accountLabel ?? cred.email, windows, source: 'active', readAt: new Date(nowMs).toISOString(), usageUrl: 'https://chatgpt.com/settings/usage' };
}

/**
 * Determine quota window status based on usage percentage.
 * @param usedPercent Usage percentage
 * @returns QuotaWindowStatus
 */
function getQuotaWindowStatus(usedPercent: number): QuotaWindowStatus {
  if (usedPercent >= 100) return 'rejected';
  if (usedPercent >= 80) return 'warn';
  return 'ok';
}
