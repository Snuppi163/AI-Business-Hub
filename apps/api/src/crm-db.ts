import type { Context } from 'hono';
import { z } from 'zod';
import type { Client, Deal } from '../../../packages/shared/src/index.js';
import { authError, sha256Hex, type AppEnv } from './auth.js';

export const clientColumns = `
  x.id, x.name, x.email, x.phone, x.company, x.version,
  x.created_at AS createdAt, x.updated_at AS updatedAt
`;
export const dealColumns = `
  x.id, x.client_id AS clientId, cl.name AS clientName, x.title,
  x.amount_minor AS amount, x.stage, x.version,
  x.created_at AS createdAt, x.updated_at AS updatedAt
`;
export const dealClientJoin = 'JOIN clients cl ON cl.organization_id = x.organization_id AND cl.id = x.client_id';

const resourceId = z.uuid();
const pageCursor = z.string().transform((value, ctx) => {
  const [seconds, id, extra] = value.split('.');
  const parsedId = resourceId.safeParse(id);
  if (extra !== undefined || !seconds || !/^\d{1,12}$/.test(seconds) || !parsedId.success) {
    ctx.addIssue({ code: 'custom', message: 'Invalid page cursor' });
    return z.NEVER;
  }
  return { seconds: Number(seconds), id: parsedId.data };
});

export const listQuery = z.strictObject({
  cursor: pageCursor.optional(),
  q: z.string().trim().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

export function page<T extends { id: string; createdAt: number }>(rows: T[], limit: number) {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor: rows.length > limit && last ? `${last.createdAt}.${last.id}` : null,
  };
}

export async function readMutation(c: Context<AppEnv>) {
  const contentType = c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase();
  if (contentType !== 'application/json') {
    return authError(c, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Send the request as application/json.');
  }
  try {
    return { body: await c.req.json<unknown>() };
  } catch {
    return authError(c, 400, 'VALIDATION_ERROR', 'The request body is not valid JSON.');
  }
}

export function normalizeSearch(value: string) {
  return value.normalize('NFKC').toLowerCase();
}

export function clientSearch(client: Pick<Client, 'name' | 'email' | 'phone' | 'company'>) {
  return normalizeSearch([client.name, client.email, client.phone, client.company].filter(Boolean).join('\n'));
}

type CreateOperation = 'client.create' | 'deal.create';
type CrmRow = Client | Deal;

export const newRecordOnly = `
  NOT EXISTS (
    SELECT 1 FROM crm_idempotency_keys
    WHERE organization_id = ? AND actor_id = ? AND operation = ? AND request_key = ?
  )
`;

export function readCreateKey(c: Context<AppEnv>) {
  const key = resourceId.safeParse(c.req.header('Idempotency-Key'));
  if (!key.success) {
    return authError(c, 400, 'INVALID_IDEMPOTENCY_KEY', 'An Idempotency-Key UUID header is required.');
  }
  return { key: key.data.toLowerCase(), id: crypto.randomUUID(), now: Math.floor(Date.now() / 1000) };
}

export async function persistCreate<T extends CrmRow>(
  c: Context<AppEnv>,
  operation: CreateOperation,
  args: { key: string; id: string; now: number },
  body: object,
  insert: D1PreparedStatement,
) {
  const { organization, user } = c.get('session');
  const db = c.env.DB;
  const { key, id, now } = args;
  const requestHash = await sha256Hex(JSON.stringify(body));
  const isClient = operation === 'client.create';
  const table = isClient ? 'clients' : 'deals';
  const projection = isClient ? clientColumns : dealColumns;
  const join = isClient ? '' : dealClientJoin;
  const bindings = [organization.id, user.id, operation, key];

  const results = await db.batch<{ entryHash: string } & T>([
    insert,
    db.prepare(`
      INSERT INTO crm_idempotency_keys (organization_id, actor_id, operation, request_key, request_hash, resource_id, created_at)
      SELECT ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM ${table} WHERE organization_id = ? AND id = ?)
    `).bind(...bindings, requestHash, id, now, organization.id, id),
    db.prepare(`
      INSERT INTO crm_audit_events (organization_id, actor_id, action, resource_id, resource_version, created_at)
      SELECT ?, ?, ?, ?, 1, ?
      WHERE EXISTS (
        SELECT 1 FROM crm_idempotency_keys
        WHERE organization_id = ? AND actor_id = ? AND operation = ? AND request_key = ? AND resource_id = ?
      )
    `).bind(organization.id, user.id, operation, id, now, ...bindings, id),
    db.prepare(`
      SELECT keys.request_hash AS entryHash, ${projection}
      FROM crm_idempotency_keys keys
      JOIN ${table} x ON x.organization_id = keys.organization_id AND x.id = keys.resource_id
      ${join}
      WHERE keys.organization_id = ? AND keys.actor_id = ? AND keys.operation = ? AND keys.request_key = ?
    `).bind(...bindings),
  ]);

  const entry = results[3]?.results[0];
  if (!entry) {
    return isClient
      ? authError(c, 409, 'DUPLICATE_EMAIL', 'A client already uses this email in your organization.')
      : authError(c, 404, 'CLIENT_NOT_FOUND', 'The selected client is unavailable.');
  }
  const { entryHash, ...item } = entry;
  if (entryHash !== requestHash) {
    return authError(c, 409, 'IDEMPOTENCY_CONFLICT', 'This idempotency key was already used for a different request.');
  }

  return c.json(item, item.id === id ? 201 : 200);
}

export async function persistUpdate<T extends CrmRow>(
  c: Context<AppEnv>,
  operation: 'client.update' | 'deal.update',
  current: T,
  now: number,
  update: D1PreparedStatement,
  conflictCondition: string,
  conflictInputs: (string | null)[],
  lookup: D1PreparedStatement,
) {
  const { organization, user } = c.get('session');
  const table = operation === 'client.update' ? 'clients' : 'deals';
  const results = await c.env.DB.batch<T>([
    c.env.DB.prepare(`
      INSERT INTO crm_audit_events (organization_id, actor_id, action, resource_id, resource_version, created_at)
      SELECT ?, ?, ?, target.id, target.version + 1, ? FROM ${table} target
      WHERE target.organization_id = ? AND target.id = ? AND target.version = ? AND ${conflictCondition}
    `).bind(organization.id, user.id, operation, now, organization.id, current.id, current.version, ...conflictInputs),
    update,
    lookup,
  ]);
  const latest = results[2]?.results[0];
  if (!latest) {
    return authError(c, 404, 'NOT_FOUND', 'The CRM record was not found.');
  }
  if (results[1]?.results.length) {
    return c.json(latest);
  }
  if (latest.version !== current.version) {
    return authError(c, 409, 'VERSION_CONFLICT', 'The record changed. Reload it before saving your edits.');
  }
  return operation === 'client.update'
    ? authError(c, 409, 'DUPLICATE_EMAIL', 'A client already uses this email in your organization.')
    : authError(c, 404, 'CLIENT_NOT_FOUND', 'The selected client is unavailable.');
}
