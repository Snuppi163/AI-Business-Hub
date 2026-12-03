import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { phoneKey, publicLeadData, publicLeadSchema } from '../../../packages/shared/src/intake';
import { authError, mutationOrigin, sha256Hex, type AppEnv } from './auth';
import { normalizeSearch } from './crm-db';
import { verifyTurnstile, type SiteverifyDiagnostic } from './turnstile';

export type PublicIntakeEnv = AppEnv & {
  Bindings: {
    PUBLIC_LEAD_RATE_LIMITER?: RateLimit;
    TURNSTILE_SITE_KEY?: string;
    TURNSTILE_SECRET?: string;
  };
};

const quotas = { sourceDay: 40, organizationDay: 100, platformDay: 500, organizationPending: 60, platformPending: 250 };
const id = z.uuid();

type IntakeContext = Context<PublicIntakeEnv>;
type IntakeDiagnostic = SiteverifyDiagnostic
  | { reason: 'turnstile_bindings_missing'; siteKeyConfigured: boolean; secretConfigured: boolean }
  | { reason: 'turnstile_token_missing' | 'rate_limiter_binding_missing' | 'rate_limiter_error'
    | 'edge_ip_header_missing' | 'edge_ip_header_invalid' | 'database_storage_limit' | 'database_busy' };

interface SourceRow {
  id: string;
  organizationId: string;
  name: string;
  companyEnabled: 0 | 1;
  utmEnabled: 0 | 1;
  consentText: string;
  active: 0 | 1;
  formVersion: number;
}

function loopback(c: IntakeContext) {
  return ['development', 'test'].includes(c.env.APP_ENV ?? '')
    && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(c.req.url).hostname);
}

export function logPublicIntakeFailure(method: string, diagnostic: IntakeDiagnostic) {
  console.warn({ event: 'public_intake_failure', method, ...diagnostic });
}

function unavailable(c: IntakeContext, diagnostic: IntakeDiagnostic) {
  logPublicIntakeFailure(c.req.method, diagnostic);
  return authError(c, 503, 'PUBLIC_INTAKE_UNAVAILABLE', 'Public intake is temporarily unavailable.');
}

function sourceUnavailable(c: IntakeContext) {
  return authError(c, 404, 'SOURCE_INACTIVE', 'This form is unavailable.');
}

function limitExceeded(c: IntakeContext, delay: number) {
  c.header('Retry-After', String(delay));
  const message = delay > 60 ? 'The daily intake limit resets at midnight UTC.' : 'This form is receiving too many requests. Try again later.';
  return authError(c, 429, 'INTAKE_LIMIT', message);
}

async function allowEdgeRequest(c: IntakeContext) {
  if (loopback(c)) return true;
  const ip = c.req.header('CF-Connecting-IP');
  const limiter = c.env.PUBLIC_LEAD_RATE_LIMITER;
  if (!limiter) return unavailable(c, { reason: 'rate_limiter_binding_missing' });
  if (!ip) return unavailable(c, { reason: 'edge_ip_header_missing' });
  if (ip.length > 64) return unavailable(c, { reason: 'edge_ip_header_invalid' });
  const key = `lead-intake:${c.req.method}:${ip}`;
  try {
    return (await limiter.limit({ key })).success ? true : limitExceeded(c, 60);
  } catch {
    return unavailable(c, { reason: 'rate_limiter_error' });
  }
}

function findSource(db: D1Database, sourceId: string) {
  return db.prepare(`
    SELECT id, organization_id AS organizationId, name, company_enabled AS companyEnabled,
           utm_enabled AS utmEnabled, consent_text AS consentText, active, version AS formVersion
    FROM lead_sources WHERE id = ?
  `).bind(sourceId).first<SourceRow>();
}

function replay(c: IntakeContext, stored: string, incoming: string) {
  if (stored !== incoming) {
    return authError(c, 409, 'IDEMPOTENCY_CONFLICT', 'This request key was already used for different form data.');
  }
  return c.json({ accepted: true }, 200);
}

function missingTurnstileBindings(c: IntakeContext) {
  return {
    reason: 'turnstile_bindings_missing',
    siteKeyConfigured: Boolean(c.env.TURNSTILE_SITE_KEY),
    secretConfigured: Boolean(c.env.TURNSTILE_SECRET),
  } as const;
}

async function verifyChallenge(c: IntakeContext, token: string | undefined, sourceId: string, requestKey: string, send?: typeof fetch) {
  if (loopback(c)) return { outcome: 'valid' } as const;
  const secret = c.env.TURNSTILE_SECRET;
  if (!secret || !c.env.TURNSTILE_SITE_KEY) {
    return { outcome: 'unavailable', diagnostic: missingTurnstileBindings(c) } as const;
  }
  if (!token) return { outcome: 'invalid', diagnostic: { reason: 'turnstile_token_missing' } } as const;
  return verifyTurnstile({ secret, token, hostname: new URL(c.req.url).hostname, sourceId, requestKey }, send);
}

export function createPublicLeadRoutes(sendSiteverify?: typeof fetch) {
  const app = new Hono<PublicIntakeEnv>();

  app.get('/:sourceId', async (c) => {
    const sourceId = id.safeParse(c.req.param('sourceId'));
    if (!sourceId.success) return sourceUnavailable(c);
    const edge = await allowEdgeRequest(c);
    if (edge !== true) return edge;
    const source = await findSource(c.env.DB, sourceId.data.toLowerCase());
    if (!source?.active) return sourceUnavailable(c);
    const siteKey = loopback(c) ? null : c.env.TURNSTILE_SITE_KEY;
    if (siteKey !== null && (!siteKey || !c.env.TURNSTILE_SECRET)) return unavailable(c, missingTurnstileBindings(c));
    return c.json({
      id: source.id,
      name: source.name,
      companyEnabled: Boolean(source.companyEnabled),
      utmEnabled: Boolean(source.utmEnabled),
      consentText: source.consentText,
      formVersion: source.formVersion,
      siteKey,
    });
  });

  app.post('/:sourceId', mutationOrigin, async (c) => {
    const sourceId = id.safeParse(c.req.param('sourceId'));
    if (!sourceId.success) return sourceUnavailable(c);
    const key = id.safeParse(c.req.header('Idempotency-Key'));
    if (!key.success) return authError(c, 400, 'INVALID_IDEMPOTENCY_KEY', 'An Idempotency-Key UUID is required.');
    if (c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      return authError(c, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Send application/json.');
    }
    const edge = await allowEdgeRequest(c);
    if (edge !== true) return edge;
    const parsed = publicLeadSchema.safeParse(await c.req.json<unknown>().catch(() => null));
    if (!parsed.success || parsed.data.website) {
      return authError(c, 400, 'VALIDATION_ERROR', 'Check the required form fields and contact information.');
    }

    const db = c.env.DB;
    const source = await findSource(db, sourceId.data.toLowerCase());
    if (!source) return sourceUnavailable(c);
    const data = publicLeadData(parsed.data);
    const requestKey = key.data.toLowerCase();
    const requestHash = await sha256Hex(JSON.stringify(data));
    const existing = () => db.prepare(`
      SELECT request_hash AS hash FROM public_lead_keys
      WHERE organization_id = ? AND source_id = ? AND request_key = ?
    `).bind(source.organizationId, source.id, requestKey).first<{ hash: string }>();
    const stored = await existing();
    if (stored) return replay(c, stored.hash, requestHash);
    if (!source.active) return sourceUnavailable(c);
    if (data.formVersion !== source.formVersion) {
      return authError(c, 409, 'FORM_CHANGED', 'This form has changed. Reload it before sending a new submission.');
    }
    if ((!source.companyEnabled && data.company) || (!source.utmEnabled && Object.values(data.utm).some(Boolean))) {
      return authError(c, 400, 'VALIDATION_ERROR', 'This form does not accept one or more of the supplied fields.');
    }

    const challenge = await verifyChallenge(c, parsed.data.turnstileToken, source.id, requestKey, sendSiteverify);
    if (challenge.outcome !== 'valid') {
      // Another request can commit the same submission while the challenge is being validated.
      const concurrent = await existing();
      if (concurrent) return replay(c, concurrent.hash, requestHash);
      if (challenge.outcome === 'unavailable') return unavailable(c, challenge.diagnostic);
      logPublicIntakeFailure(c.req.method, challenge.diagnostic);
      return authError(c, 400, 'CHALLENGE_REQUIRED', 'Complete the verification and try again.');
    }

    const leadId = crypto.randomUUID();
    const now = Math.floor(Date.now() / 1000);
    const day = now - now % 86_400;
    const search = normalizeSearch([data.subject, data.name, data.email, data.phone, data.company].filter(Boolean).join('\n'));
    const [, , , , outcome] = await db.batch<{
      active: number; formVersion: number; leadId: string | null; hash: string | null; dailyLimit: number;
    }>([
      db.prepare(`
        INSERT INTO leads (id, organization_id, source_id, name, email, phone, phone_key, company, subject,
                           message, search_text, utm_json, consent_text, form_version, created_at, updated_at)
        SELECT ?, s.organization_id, s.id, ?, ?, ?, ?, ?, ?, ?, ?, ?, s.consent_text, s.version, ?, ?
        FROM lead_sources s
        WHERE s.id = ? AND s.organization_id = ? AND s.active = 1 AND s.version = ?
          AND NOT EXISTS (SELECT 1 FROM public_lead_keys
            WHERE organization_id = s.organization_id AND source_id = s.id AND request_key = ?)
          AND coalesce((SELECT accepted FROM intake_limits WHERE day_start = ? AND scope = 'source' AND scope_id = s.id), 0) < ?
          AND coalesce((SELECT accepted FROM intake_limits WHERE day_start = ? AND scope = 'organization' AND scope_id = s.organization_id), 0) < ?
          AND coalesce((SELECT accepted FROM intake_limits WHERE day_start = ? AND scope = 'platform' AND scope_id = '*'), 0) < ?
          AND (SELECT count(*) FROM (SELECT 1 FROM automation_events WHERE organization_id = s.organization_id
            AND status IN ('queued', 'processing') LIMIT ?)) < ?
          AND (SELECT count(*) FROM (SELECT 1 FROM automation_events
            WHERE status IN ('queued', 'processing') LIMIT ?)) < ?
      `).bind(leadId, data.name, data.email, data.phone, data.phone ? phoneKey(data.phone) : null, data.company,
        data.subject, data.message, search, JSON.stringify(data.utm), now, now, source.id, source.organizationId,
        source.formVersion, requestKey, day, quotas.sourceDay, day, quotas.organizationDay, day, quotas.platformDay,
        quotas.organizationPending, quotas.organizationPending, quotas.platformPending, quotas.platformPending),
      db.prepare(`
        INSERT INTO public_lead_keys (organization_id, source_id, request_key, request_hash, lead_id, created_at)
        SELECT organization_id, source_id, ?, ?, id, ? FROM leads WHERE id = ? AND organization_id = ?
      `).bind(requestKey, requestHash, now, leadId, source.organizationId),
      db.prepare(`
        INSERT INTO automation_events (id, organization_id, type, resource_id, correlation_id, next_attempt_at, created_at, updated_at)
        SELECT ?, organization_id, 'lead.received', id, ?, ?, ?, ? FROM leads WHERE id = ? AND organization_id = ?
      `).bind(crypto.randomUUID(), crypto.randomUUID(), now, now, now, leadId, source.organizationId),
      db.prepare(`
        INSERT INTO intake_audit (id, organization_id, actor_kind, action, resource_id, created_at)
        SELECT ?, organization_id, 'public', 'lead.received', id, ? FROM leads WHERE id = ? AND organization_id = ?
      `).bind(crypto.randomUUID(), now, leadId, source.organizationId),
      db.prepare(`
        SELECT s.active, s.version AS formVersion, k.lead_id AS leadId, k.request_hash AS hash,
          EXISTS (SELECT 1 FROM intake_limits WHERE day_start = ? AND (
            (scope = 'source' AND scope_id = s.id AND accepted >= ?) OR
            (scope = 'organization' AND scope_id = s.organization_id AND accepted >= ?) OR
            (scope = 'platform' AND scope_id = '*' AND accepted >= ?)
          )) AS dailyLimit
        FROM lead_sources s LEFT JOIN public_lead_keys k
          ON k.organization_id = s.organization_id AND k.source_id = s.id AND k.request_key = ?
        WHERE s.id = ? AND s.organization_id = ?
      `).bind(day, quotas.sourceDay, quotas.organizationDay, quotas.platformDay, requestKey, source.id, source.organizationId),
    ]);

    const result = outcome?.results[0];
    if (result?.leadId === leadId) return c.json({ accepted: true }, 201);
    if (result?.hash) return replay(c, result.hash, requestHash);
    if (!result?.active) return sourceUnavailable(c);
    if (result.formVersion !== data.formVersion) {
      return authError(c, 409, 'FORM_CHANGED', 'This form has changed. Reload it before sending a new submission.');
    }
    return limitExceeded(c, result.dailyLimit ? day + 86_400 - now : 60);
  });

  return app;
}
