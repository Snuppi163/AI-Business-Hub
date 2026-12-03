import { z } from 'zod';
import { sha256Hex } from './auth';

const siteverifyUrl = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const siteverifyFields = ['success', 'hostname', 'action', 'cdata', 'error-codes'] as const;
const identityFields = ['hostname', 'action', 'cdata'] as const;
const siteverifyReply = z.object({
  success: z.boolean(),
  hostname: z.string().optional(),
  action: z.string().optional(),
  cdata: z.string().optional(),
  'error-codes': z.array(z.string()).max(16).optional(),
});
const documentedErrorCodes = new Set([
  'missing-input-secret', 'invalid-input-secret', 'missing-input-response', 'invalid-input-response',
  'bad-request', 'timeout-or-duplicate', 'internal-error',
]);
const visitorErrorCodes = new Set(['invalid-input-response', 'timeout-or-duplicate']);

export type SiteverifyDiagnostic =
  | { reason: 'siteverify_request_invalid' }
  | { reason: 'siteverify_timeout' | 'siteverify_network_error'; siteverifyStatus?: number }
  | { reason: 'siteverify_redirect' | 'siteverify_invalid_json' | 'siteverify_body_error'; siteverifyStatus: number }
  | { reason: 'siteverify_invalid_schema'; siteverifyStatus: number; fields: ((typeof siteverifyFields)[number] | 'body')[] }
  | { reason: 'siteverify_http_error' | 'siteverify_rejected'; siteverifyStatus: number; errorCodes: string[] }
  | { reason: 'siteverify_identity_mismatch'; siteverifyStatus: number; fields: (typeof identityFields)[number][] };

type VerificationResult = { outcome: 'valid' }
  | { outcome: 'invalid' | 'unavailable'; diagnostic: SiteverifyDiagnostic };

interface Challenge {
  secret: string;
  token: string;
  hostname: string;
  sourceId: string;
  requestKey: string;
}

function rejected(diagnostic: SiteverifyDiagnostic, outcome: 'invalid' | 'unavailable' = 'unavailable'): VerificationResult {
  return { outcome, diagnostic };
}

export async function verifyTurnstile(challenge: Challenge, send: typeof fetch = fetch): Promise<VerificationResult> {
  const { secret, token, hostname, sourceId, requestKey } = challenge;
  const hex = await sha256Hex(`${sourceId}:${requestKey}:${token}`);
  const verificationId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  let request: Request;
  try {
    request = new Request(siteverifyUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ secret, response: token, idempotency_key: verificationId }).toString(),
      // In Workers, redirect: 'error' needs a newer compatibility date or flag.
      redirect: 'manual',
      signal: AbortSignal.timeout(6500),
    });
  } catch {
    return rejected({ reason: 'siteverify_request_invalid' });
  }

  let response: Response;
  try {
    response = await send(request);
  } catch {
    return rejected({ reason: request.signal.aborted ? 'siteverify_timeout' : 'siteverify_network_error' });
  }

  const siteverifyStatus = response.status;
  if (siteverifyStatus >= 300 && siteverifyStatus < 400) {
    return rejected({ reason: 'siteverify_redirect', siteverifyStatus });
  }
  let reply: unknown;
  try {
    reply = await response.json();
  } catch (error) {
    if (request.signal.aborted) return rejected({ reason: 'siteverify_timeout', siteverifyStatus });
    return rejected({ reason: error instanceof SyntaxError ? 'siteverify_invalid_json' : 'siteverify_body_error', siteverifyStatus });
  }

  const parsed = siteverifyReply.safeParse(reply);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map(({ path }) => siteverifyFields.find((field) => field === path[0]) ?? 'body'))];
    return rejected({ reason: 'siteverify_invalid_schema', siteverifyStatus, fields });
  }

  // Only literal documented codes may leave this module. The upstream response can contain private data.
  const errorCodes = [...new Set(parsed.data['error-codes']?.map((code) => documentedErrorCodes.has(code) ? code : 'unknown'))];
  if (!response.ok) return rejected({ reason: 'siteverify_http_error', siteverifyStatus, errorCodes });
  if (!parsed.data.success) {
    const invalidToken = errorCodes.length > 0 && errorCodes.every((code) => visitorErrorCodes.has(code));
    return rejected({ reason: 'siteverify_rejected', siteverifyStatus, errorCodes }, invalidToken ? 'invalid' : 'unavailable');
  }
  if (errorCodes.length) return rejected({ reason: 'siteverify_invalid_schema', siteverifyStatus, fields: ['success', 'error-codes'] });

  const expected = { hostname, action: 'lead_submit', cdata: sourceId };
  const mismatches = identityFields.filter((field) => parsed.data[field] !== expected[field]);
  if (mismatches.length) {
    return rejected({ reason: 'siteverify_identity_mismatch', siteverifyStatus, fields: mismatches }, 'invalid');
  }
  return { outcome: 'valid' };
}
