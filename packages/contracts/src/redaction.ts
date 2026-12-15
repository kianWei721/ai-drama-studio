const REDACT_RULES: readonly [RegExp, string][] = [
  [/([a-z][a-z0-9+.-]*:\/\/)([^@\s/]+)@/giu, '$1[REDACTED]@'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/giu, '$1 [REDACTED]'],
  [/\b(?:sk|ark|ak|pk|ghp|gho|glpat)-[A-Za-z0-9._-]{6,}\b/giu, '[REDACTED_KEY]'],
  [/([?&](?:token|access_?token|refresh_?token|key|api_?key|secret|signature|sig|auth|password|passwd|session_?id)=)[^&\s]+/giu, '$1[REDACTED]'],
  [/(["']?cookie["']?\s*[:=]\s*["'])[^"'\r\n]+(["'])/giu, '$1[REDACTED]$2'],
  [/\b(cookie\s*[:=]\s*)(?:[^\s;,=]+=[^\s;,]+(?:\s*;\s*[^\s;,=]+=[^\s;,]+)*|[^\s,;]+)/giu, '$1[REDACTED]'],
  [/((?:["'])(?:api_?key|x-api-key|secret|password|passwd|authorization|token|access_?token|refresh_?token|session_?id)(?:["'])\s*[:=]\s*(?:["']))(?!(?:Bearer|Basic)\s+\[REDACTED\])[^"'\r\n]+(["'])/giu, '$1[REDACTED]$2'],
  [/\b((?:api_?key|x-api-key|secret|password|passwd|authorization|token|access_?token|refresh_?token|session_?id)\s*[:=]\s*)(?!(?:Bearer|Basic)\s+\[REDACTED\])[^\s,;}'"`]+/giu, '$1[REDACTED]'],
  [/\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|localhost|[a-z0-9-]+\.internal)(?::\d{1,5})?\b/giu, '[REDACTED_HOST]'],
  [/[A-Za-z]:\\[^\s'"`,;)]+/gu, '[REDACTED_PATH]'],
  [/(^|[\s'"`(])\/(?:var|etc|home|Users|tmp|opt|srv|root|app|mnt|data|proc|sys|usr|Library|Volumes)\/[^\s'"`,;)]+/gu, '$1[REDACTED_PATH]'],
];

const FORBIDDEN_AUDIT_KEY_PATTERN = /^(?:cost_?micros|total_?cost_?micros|vendor_?cost|password|passwd|password_?hash|secret|api_?key|x_?api_?key|authorization|cookie|raw_?token|access_?token|refresh_?token|session_?token|private_?key|credentials?)$/iu;

export function sanitizeDiagnosticText(raw: string | null | undefined, maxLength = 200): string | null {
  if (!raw) return null;
  let cleaned = raw.replace(/\r?\n/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (!cleaned) return null;
  for (const [pattern, replacement] of REDACT_RULES) {
    cleaned = cleaned.replace(pattern, replacement);
  }
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1)}…` : cleaned;
}

function redactValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    return sanitizeDiagnosticText(value, 300) ?? '';
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return Number(value);
  if (depth >= 5) return '[TRUNCATED]';
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => redactValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_AUDIT_KEY_PATTERN.test(key)) continue;
      if (count >= 40) break;
      out[key] = redactValue(entry, depth + 1);
      count += 1;
    }
    return out;
  }
  return null;
}

export function redactAgentPayload(input: Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const redacted = redactValue(input, 0);
  return redacted && typeof redacted === 'object' && !Array.isArray(redacted)
    ? (redacted as Record<string, unknown>)
    : {};
}
