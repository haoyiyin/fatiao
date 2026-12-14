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

  // Ensure include contains reasoning.encrypted_content
  if (body.reasoning && !body.include?.includes('reasoning.encrypted_content')) {
    body.include = [...(body.include || []), 'reasoning.encrypted_content'];
  }

  return body;
}

/**
 * Parse WHAM usage response into QuotaSnapshot.
 * @param json WHAM response JSON
 * @param cred OAuth credential
 * @returns QuotaSnapshot
 */
export function parseWhamUsageSnapshot(json: any, cred: OAuthStoredCredential): QuotaSnapshot {
  const windows: QuotaWindow[] = [];

  // Parse primary window
  if (json.rate_limit?.primary_window) {
    const primary = json.rate_limit.primary_window;
    const resetsAt = primary.reset_at 
      ? new Date(primary.reset_at * 1000).toISOString()
      : primary.reset_after_seconds
        ? new Date(Date.now() + primary.reset_after_seconds * 1000).toISOString()
        : undefined;

    windows.push({
      id: 'primary',
      name: `${Math.floor(primary.limit_window_seconds / 3600)}h`,
      used: primary.used_percent,
      resetsAt,
      spanSeconds: primary.limit_window_seconds,
      status: getQuotaWindowStatus(primary.used_percent)
    });
  }

  // Parse secondary window
  if (json.rate_limit?.secondary_window) {
    const secondary = json.rate_limit.secondary_window;
    const resetsAt = secondary.reset_at
      ? new Date(secondary.reset_at * 1000).toISOString()
      : secondary.reset_after_seconds
        ? new Date(Date.now() + secondary.reset_after_seconds * 1000).toISOString()
        : undefined;

    windows.push({
      id: 'secondary',
      name: `${Math.floor(secondary.limit_window_seconds / (3600 * 24))}d`,
      used: secondary.used_percent,
      resetsAt,
      spanSeconds: secondary.limit_window_seconds,
      status: getQuotaWindowStatus(secondary.used_percent)
    });
  }

  // Parse additional rate limits
  if (Array.isArray(json.additional_rate_limits)) {
    for (const limit of json.additional_rate_limits) {
      const resetsAt = limit.reset_at
        ? new Date(limit.reset_at * 1000).toISOString()
        : limit.reset_after_seconds
          ? new Date(Date.now() + limit.reset_after_seconds * 1000).toISOString()
          : undefined;

      windows.push({
        id: limit.id,
        name: limit.name,
        used: limit.used_percent,
        resetsAt,
        spanSeconds: limit.limit_window_seconds,
        status: getQuotaWindowStatus(limit.used_percent)
      });
    }
  }

  return {
    providerId: 'chatgpt-api',
    status: windows.length ? 'ok' : 'unavailable',
    plan: json.plan_type ?? cred.plan,
    accountLabel: cred.accountLabel ?? cred.email,
    windows,
    source: 'active',
    usageUrl: 'https://chatgpt.com/settings/usage'
  };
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
