export function sanitizeOAuthError(message: string): string {
    const sensitivePatterns = [
        /access_token=[^&\s]*/gi,
        /refresh_token=[^&\s]*/gi,
        /Bearer\s+[a-zA-Z0-9._-]+/gi,
        /token=[a-zA-Z0-9._-]+/gi,
        /authorization:\s*[^\n\r]*/gi,
        /x-api-key:[^\n\r]*/gi,
        /cookie:\s*[^\n\r]*/gi
    ];
    let sanitized = message;
    for (const pattern of sensitivePatterns) {
        sanitized = sanitized.replace(pattern, '[REDACTED]');
    }
    return sanitized;
}
