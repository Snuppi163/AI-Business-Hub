import { Hono } from 'hono';
import { z } from 'zod';
import {
  createSourceSchema,
  eventStatusSchema,
  leadStatusSchema,
  updateSourceSchema,
  leadSchema,
  type AutomationEvent,
  type Lead,
  type Source,
} from '../../../packages/shared/src/intake.js';
import { authError, mutationOrigin, requirePermission, requireSession, sha256Hex, type AppEnv } from './auth.js';
import { listQuery, normalizeSearch, page, readCreateKey, readMutation } from './crm-db.js';
import { entityId, memberIntakeAudit, requireIntakeRole } from './intake-db.js';
import { retryLeadEvent, runLeadQueue } from './lead-processor.js';
import { createTaskRoutes } from './tasks.js';
import { requireWorkspace } from './workspace-scope.js';

const ownerOnly = requireIntakeRole('owner');
const processAllowed = requireIntakeRole('owner', 'admin');
const leadsQuery = listQuery.extend({
  status: leadStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(30).default(20),
});
const eventsQuery = listQuery.omit({ q: true }).extend({
  status: eventStatusSchema.optional(),
});
const sourcesQuery = listQuery.omit({ q: true });

const sourceProjection = `id, name, company_enabled AS companyEnabled, utm_enabled AS utmEnabled,
  consent_text AS consentText, active, version, created_at AS createdAt, updated_at AS updatedAt`;
const leadProjection = `id, source_id AS sourceId, name, email, phone, company, subject, message,
  utm_json AS utmJson, consent_text AS consentText, form_version AS formVersion, status,
  client_id AS clientId, deal_id AS dealId, created_at AS createdAt, updated_at AS updatedAt`;
const eventProjection = `id, type, schema_version AS schemaVersion, resource_id AS resourceId,
  correlation_id AS correlationId, status, attempts, next_attempt_at AS nextAttemptAt,
  last_error AS lastError, created_at AS createdAt, updated_at AS updatedAt`;

type SourceFields = Pick<Source, 'name' | 'consentText' | 'companyEnabled' | 'utmEnabled' | 'active'>;
type StoredSource = Omit<Source, 'companyEnabled' | 'utmEnabled' | 'active'> & {
  companyEnabled: number;
  utmEnabled: number;
  active: number;
};
type StoredLead = Omit<Lead, 'utm'> & { utmJson: string };

function sourceDto(stored: StoredSource): Source {
  return {
    ...stored,
    companyEnabled: Boolean(stored.companyEnabled),
    utmEnabled: Boolean(stored.utmEnabled),
    active: Boolean(stored.active),
  };
}

function leadDto(stored: StoredLead): Lead {
  const { utmJson, ...lead } = stored;
  return leadSchema.parse({ ...lead, utm: JSON.parse(utmJson) });
}

function sourceValues(source: SourceFields) {
  return [source.name, Number(source.companyEnabled), Number(source.utmEnabled), source.consentText, Number(source.active)];
}

export function createIntakeRoutes() {
  const routes = new Hono<AppEnv>();
  routes.use('*', requireSession);
  routes.route('/', createTaskRoutes());

  routes.get('/sources', ownerOnly, requireWorkspace, async (c) => {
    const input = sourcesQuery.safeParse(c.req.query());
    if (!input.success) return authError(c, 400, 'VALIDATION_ERROR', 'Check the page parameters.');
    const { organization } = c.get('session');
    const { cursor, limit } = input.data;
    const cursorValues = cursor ? [cursor.seconds, cursor.id] : [];
    const { results } = await c.env.DB.prepare(`
      SELECT ${sourceProjection} FROM lead_sources WHERE organization_id = ?
      ${cursor ? 'AND (created_at, id) < (?, ?)' : ''}
      ORDER BY created_at DESC, id DESC LIMIT ?
    `).bind(organization.id, ...cursorValues, limit + 1).all<StoredSource>();
    return c.json(page(results.map(sourceDto), limit));
  });

  routes.post('/sources', mutationOrigin, ownerOnly, requireWorkspace, async (c) => {
    const payload = await readMutation(c);
    if (payload instanceof Response) return payload;
    const input = createSourceSchema.safeParse(payload.body);
    if (!input.success) return authError(c, 400, 'VALIDATION_ERROR', 'Check the source fields.');
    const args = readCreateKey(c);
    if (args instanceof Response) return args;
    const { id, key, now } = args;
    const { organization, user } = c.get('session');
    const db = c.env.DB;
    const source = input.data;
    const fingerprint = await sha256Hex(JSON.stringify(source));
    const [,, recorded] = await db.batch<StoredSource & { requestHash: string }>([
      db.prepare(`
        INSERT INTO lead_sources (
          id, organization_id, name, company_enabled, utm_enabled, consent_text, active, created_by,
          request_key, request_hash, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (organization_id, created_by, request_key) DO NOTHING
      `).bind(id, organization.id, ...sourceValues(source), user.id, key, fingerprint, now, now),
      memberIntakeAudit(c, 'source.created', id, now, {
        where: 'EXISTS (SELECT 1 FROM lead_sources WHERE organization_id = ? AND id = ?)',
        values: [organization.id, id],
      }),
      db.prepare(`
        SELECT ${sourceProjection}, request_hash AS requestHash FROM lead_sources
        WHERE organization_id = ? AND created_by = ? AND request_key = ?
      `).bind(organization.id, user.id, key),
    ]);
    const stored = recorded?.results[0];
    if (!stored) throw new Error('Failed to read a persisted intake source.');
    const { requestHash, ...response } = stored;
    if (requestHash !== fingerprint) {
      return authError(c, 409, 'IDEMPOTENCY_CONFLICT', 'This idempotency key was used for a different request.');
    }
    return c.json(sourceDto(response), response.id === id ? 201 : 200);
  });

  routes.patch('/sources/:id', mutationOrigin, ownerOnly, requireWorkspace, async (c) => {
    const id = entityId.safeParse(c.req.param('id'));
    if (!id.success) return authError(c, 404, 'NOT_FOUND', 'The source was not found.');
    const payload = await readMutation(c);
    if (payload instanceof Response) return payload;
    const input = updateSourceSchema.safeParse(payload.body);
    if (!input.success) return authError(c, 400, 'VALIDATION_ERROR', 'Check the source fields and version.');

    const { organization } = c.get('session');
    const db = c.env.DB;
    const lookup = db.prepare(`
      SELECT ${sourceProjection} FROM lead_sources WHERE organization_id = ? AND id = ?
    `).bind(organization.id, id.data);
    const current = await lookup.first<StoredSource>();
    if (!current) return authError(c, 404, 'NOT_FOUND', 'The source was not found.');
    if (current.version !== input.data.version) {
      return authError(c, 409, 'VERSION_CONFLICT', 'The source changed. Reload it before saving your edits.');
    }

    const updated = { ...sourceDto(current), ...input.data };
    const now = Math.floor(Date.now() / 1000);
    const target = 'organization_id = ? AND id = ? AND version = ?';
    const selection = [organization.id, id.data, current.version];
    const [, changed, recorded] = await db.batch<StoredSource>([
      memberIntakeAudit(c, 'source.updated', id.data, now, {
        where: `EXISTS (SELECT 1 FROM lead_sources WHERE ${target})`,
        values: selection,
      }),
      db.prepare(`
        UPDATE lead_sources
        SET name = ?, company_enabled = ?, utm_enabled = ?, consent_text = ?, active = ?,
            updated_at = ?, version = version + 1
        WHERE ${target}
        RETURNING id
      `).bind(...sourceValues(updated), now, ...selection),
      lookup,
    ]);
    const latest = recorded?.results[0];
    if (!latest) return authError(c, 404, 'NOT_FOUND', 'The source was not found.');
    if (!changed?.results.length) {
      return authError(c, 409, 'VERSION_CONFLICT', 'The source changed. Reload it before saving your edits.');
    }
    return c.json(sourceDto(latest));
  });

  routes.get('/leads', requirePermission('crm:read'), requireWorkspace, async (c) => {
    const input = leadsQuery.safeParse(c.req.query());
    if (!input.success) return authError(c, 400, 'VALIDATION_ERROR', 'Check the lead filters.');
    const { organization } = c.get('session');
    const { q, cursor, limit, status } = input.data;
    const cursorValues = cursor ? [cursor.seconds, cursor.id] : [];
    const { results } = await c.env.DB.prepare(`
      SELECT ${leadProjection} FROM leads WHERE organization_id = ?
      ${status ? 'AND status = ?' : ''}
      ${q ? 'AND instr(search_text, ?) > 0' : ''}
      ${cursor ? 'AND (created_at, id) < (?, ?)' : ''}
      ORDER BY created_at DESC, id DESC LIMIT ?
    `).bind(
      organization.id,
      ...(status ? [status] : []),
      ...(q ? [normalizeSearch(q)] : []),
      ...cursorValues,
      limit + 1,
    ).all<StoredLead>();
    return c.json(page(results.map(leadDto), limit));
  });

  routes.get('/leads/:id', requirePermission('crm:read'), requireWorkspace, async (c) => {
    const id = entityId.safeParse(c.req.param('id'));
    if (!id.success) return authError(c, 404, 'NOT_FOUND', 'The lead was not found.');
    const { organization } = c.get('session');
    const lead = await c.env.DB.prepare(`
      SELECT ${leadProjection} FROM leads WHERE organization_id = ? AND id = ?
    `).bind(organization.id, id.data).first<StoredLead>();
    return lead ? c.json(leadDto(lead)) : authError(c, 404, 'NOT_FOUND', 'The lead was not found.');
  });

  routes.get('/events', requirePermission('crm:read'), requireWorkspace, async (c) => {
    const input = eventsQuery.safeParse(c.req.query());
    if (!input.success) return authError(c, 400, 'VALIDATION_ERROR', 'Check the event filters.');
    const { organization } = c.get('session');
    const { cursor, limit, status } = input.data;
    const cursorValues = cursor ? [cursor.seconds, cursor.id] : [];
    const { results } = await c.env.DB.prepare(`
      SELECT ${eventProjection} FROM automation_events WHERE organization_id = ?
      ${status ? 'AND status = ?' : ''}
      ${cursor ? 'AND (created_at, id) < (?, ?)' : ''}
      ORDER BY created_at DESC, id DESC LIMIT ?
    `).bind(organization.id, ...(status ? [status] : []), ...cursorValues, limit + 1).all<AutomationEvent>();
    return c.json(page(results, limit));
  });

  routes.post('/events/process', mutationOrigin, processAllowed, requireWorkspace, async (c) => {
    const { organization } = c.get('session');
    return c.json(await runLeadQueue(c.env.DB, organization.id));
  });

  routes.post('/events/:id/retry', mutationOrigin, processAllowed, requireWorkspace, async (c) => {
    const id = entityId.safeParse(c.req.param('id'));
    if (!id.success) return authError(c, 404, 'NOT_FOUND', 'The event was not found.');
    const { organization, user } = c.get('session');
    const retry = await retryLeadEvent(c.env.DB, { organizationId: organization.id, userId: user.id, eventId: id.data });
    if (retry) return c.json({ ok: true });
    const match = await c.env.DB.prepare(
      'SELECT 1 FROM automation_events WHERE organization_id = ? AND id = ?',
    ).bind(organization.id, id.data).first();
    return match
      ? authError(c, 409, 'EVENT_NOT_RETRYABLE', 'Only failed events with retry allowance can be retried.')
      : authError(c, 404, 'NOT_FOUND', 'The event was not found.');
  });

  routes.get('/metrics', requirePermission('crm:read'), requireWorkspace, async (c) => {
    const { organization } = c.get('session');
    const metrics = await c.env.DB.prepare(`
      WITH lead_counts AS (
        SELECT count(*) AS accepted, count(*) FILTER (WHERE status = 'processed') AS processed,
          count(*) FILTER (WHERE status = 'review') AS review, count(deal_id) AS createdDeals
        FROM leads WHERE organization_id = ?
      ), event_counts AS (
        SELECT count(*) FILTER (WHERE status IN ('queued', 'processing')) AS pending,
          count(*) FILTER (WHERE status = 'failed') AS failed
        FROM automation_events WHERE organization_id = ? AND type = 'lead.received'
      ), task_counts AS (
        SELECT count(*) FILTER (WHERE status <> 'completed') AS openTasks,
          count(*) FILTER (WHERE status = 'completed') AS completedTasks
        FROM tasks WHERE organization_id = ?
      )
      SELECT * FROM lead_counts CROSS JOIN event_counts CROSS JOIN task_counts
    `).bind(organization.id, organization.id, organization.id).first();
    return c.json(metrics);
  });

  return routes;
}
