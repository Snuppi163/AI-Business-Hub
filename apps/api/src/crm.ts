import { Hono, type MiddlewareHandler } from 'hono';
import {
  createClientSchema,
  createDealSchema,
  dealStageSchema,
  updateClientSchema,
  updateDealSchema,
  type Client,
  type Deal,
  type DealStage,
  type Summary,
} from '../../../packages/shared/src/index.js';
import { authError, mutationOrigin, requirePermission, requireSession, type AppEnv } from './auth.js';
import {
  clientColumns,
  clientSearch,
  dealClientJoin,
  dealColumns,
  listQuery,
  newRecordOnly,
  normalizeSearch,
  page,
  persistCreate,
  persistUpdate,
  readCreateKey,
  readMutation,
} from './crm-db.js';

const dealQuery = listQuery.extend({ stage: dealStageSchema.optional() });

const emailAvailable = `NOT EXISTS (
  SELECT 1 FROM clients other
  WHERE other.organization_id = target.organization_id AND other.email = ? AND other.id <> target.id
)`;
const clientAvailable = `EXISTS (
  SELECT 1 FROM clients cl WHERE cl.organization_id = target.organization_id AND cl.id = ?
)`;

const selectClient = `SELECT ${clientColumns} FROM clients x WHERE x.organization_id = ? AND x.id = ?`;
const selectDeal = `
  SELECT ${dealColumns} FROM deals x ${dealClientJoin}
  WHERE x.organization_id = ? AND x.id = ?
`;

const checkWorkspace: MiddlewareHandler<AppEnv> = async (c, next) => {
  const { organization, user } = c.get('session');
  const expectedOrganization = c.req.header('X-Workspace-Id');
  const expectedUser = c.req.header('X-Workspace-User');
  const mutation = c.req.method === 'POST' || c.req.method === 'PATCH';
  if (((mutation || expectedOrganization !== undefined) && expectedOrganization !== organization.id)
    || (expectedUser !== undefined && expectedUser !== user.id)) {
    return authError(c, 409, 'WORKSPACE_CHANGED', 'The workspace changed. Reload it before continuing.');
  }
  return next();
};

export function createCrmRoutes() {
  const app = new Hono<AppEnv>();
  app.use('*', requireSession);

  app.get('/summary', requirePermission('crm:read'), checkWorkspace, async (c) => {
    const { organization } = c.get('session');
    const { results } = await c.env.DB.prepare(
      'SELECT metric, total FROM crm_metrics WHERE organization_id = ?',
    ).bind(organization.id).all<{ metric: DealStage | 'clients'; total: number }>();
    const summary: Summary = {
      clients: 0,
      deals: 0,
      byStage: { new: 0, qualified: 0, proposal: 0, won: 0, lost: 0 },
    };
    for (const { metric, total } of results) {
      if (metric === 'clients') {
        summary.clients = total;
      } else {
        summary.byStage[metric] = total;
        summary.deals += total;
      }
    }
    return c.json(summary);
  });

  app.get('/clients', requirePermission('crm:read'), checkWorkspace, async (c) => {
    const input = listQuery.safeParse(c.req.query());
    if (!input.success) {
      return authError(c, 400, 'VALIDATION_ERROR', 'Check the search or page parameters.');
    }
    const { organization } = c.get('session');
    const { cursor, q, limit } = input.data;
    const cursorBindings = cursor ? [cursor.seconds, cursor.id] : [];
    const searchBindings = q ? [normalizeSearch(q)] : [];
    const { results } = await c.env.DB.prepare(`
      SELECT ${clientColumns} FROM clients x
      WHERE x.organization_id = ?
        ${cursor ? 'AND (x.created_at, x.id) < (?, ?)' : ''}
        ${q ? 'AND instr(x.search_text, ?) > 0' : ''}
      ORDER BY x.created_at DESC, x.id DESC LIMIT ?
    `).bind(organization.id, ...cursorBindings, ...searchBindings, limit + 1).all<Client>();
    return c.json(page(results, limit));
  });

  app.post('/clients', mutationOrigin, requirePermission('crm:write'), checkWorkspace, async (c) => {
    const payload = await readMutation(c);
    if (payload instanceof Response) return payload;
    const input = createClientSchema.safeParse(payload.body);
    if (!input.success) return authError(c, 400, 'VALIDATION_ERROR', 'Check the client fields.');
    const args = readCreateKey(c);
    if (args instanceof Response) return args;

    const { organization, user } = c.get('session');
    const { id, key, now } = args;
    const { name, email = null, phone = null, company = null } = input.data;
    const client = { name, email, phone, company };
    const insert = c.env.DB.prepare(`
      INSERT INTO clients (id, organization_id, name, email, phone, company, search_text, created_at, updated_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${newRecordOnly}
      ON CONFLICT (organization_id, email) DO NOTHING
    `).bind(id, organization.id, name, email, phone, company, clientSearch(client), now, now,
      organization.id, user.id, 'client.create', key);
    return persistCreate<Client>(c, 'client.create', args, client, insert);
  });

  app.patch('/clients/:id', mutationOrigin, requirePermission('crm:write'), checkWorkspace, async (c) => {
    const payload = await readMutation(c);
    if (payload instanceof Response) return payload;
    const input = updateClientSchema.safeParse(payload.body);
    if (!input.success) return authError(c, 400, 'VALIDATION_ERROR', 'Check the client fields and version.');

    const { organization } = c.get('session');
    const db = c.env.DB;
    const id = c.req.param('id');
    const lookup = db.prepare(selectClient).bind(organization.id, id);
    const current = await lookup.first<Client>();
    if (!current) return authError(c, 404, 'NOT_FOUND', 'The client was not found.');
    if (current.version !== input.data.version) {
      return authError(c, 409, 'VERSION_CONFLICT', 'The client changed. Reload it before saving your edits.');
    }
    const updated = { ...current, ...input.data };
    const now = Math.floor(Date.now() / 1000);
    const update = db.prepare(`
      UPDATE clients AS target
      SET name = ?, email = ?, phone = ?, company = ?, search_text = ?, version = version + 1, updated_at = ?
      WHERE organization_id = ? AND id = ? AND version = ? AND ${emailAvailable}
      RETURNING id
    `).bind(updated.name, updated.email, updated.phone, updated.company, clientSearch(updated), now,
      organization.id, id, current.version, updated.email);

    return persistUpdate(c, 'client.update', current, now, update, emailAvailable, [updated.email], lookup);
  });

  app.get('/deals', requirePermission('crm:read'), checkWorkspace, async (c) => {
    const input = dealQuery.safeParse(c.req.query());
    if (!input.success) {
      return authError(c, 400, 'VALIDATION_ERROR', 'Check the search, stage or page parameters.');
    }
    const { organization } = c.get('session');
    const { cursor, q, limit, stage } = input.data;
    const stageBindings = stage ? [stage] : [];
    const cursorBindings = cursor ? [cursor.seconds, cursor.id] : [];
    const searchBindings = q ? [normalizeSearch(q), normalizeSearch(q)] : [];
    const { results } = await c.env.DB.prepare(`
      SELECT ${dealColumns} FROM deals x ${dealClientJoin}
      WHERE x.organization_id = ?
        ${stage ? 'AND x.stage = ?' : ''}
        ${cursor ? 'AND (x.created_at, x.id) < (?, ?)' : ''}
        ${q ? 'AND (instr(x.search_text, ?) > 0 OR instr(cl.search_text, ?) > 0)' : ''}
      ORDER BY x.created_at DESC, x.id DESC LIMIT ?
    `).bind(organization.id, ...stageBindings, ...cursorBindings, ...searchBindings, limit + 1).all<Deal>();
    return c.json(page(results, limit));
  });

  app.post('/deals', mutationOrigin, requirePermission('crm:write'), checkWorkspace, async (c) => {
    const payload = await readMutation(c);
    if (payload instanceof Response) return payload;
    const input = createDealSchema.safeParse(payload.body);
    if (!input.success) return authError(c, 400, 'VALIDATION_ERROR', 'Check the deal fields.');
    const args = readCreateKey(c);
    if (args instanceof Response) return args;

    const { id, key, now } = args;
    const { organization, user } = c.get('session');
    const { clientId, title, amount, stage } = input.data;
    const deal = { clientId, title, amount, stage };
    const insert = c.env.DB.prepare(`
      INSERT INTO deals (id, organization_id, client_id, title, search_text, amount_minor, stage, created_at, updated_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE ${newRecordOnly} AND EXISTS (SELECT 1 FROM clients WHERE organization_id = ? AND id = ?)
    `).bind(id, organization.id, clientId, title, normalizeSearch(title), amount, stage, now, now,
      organization.id, user.id, 'deal.create', key, organization.id, clientId);
    return persistCreate<Deal>(c, 'deal.create', args, deal, insert);
  });

  app.patch('/deals/:id', mutationOrigin, requirePermission('crm:write'), checkWorkspace, async (c) => {
    const payload = await readMutation(c);
    if (payload instanceof Response) return payload;
    const input = updateDealSchema.safeParse(payload.body);
    if (!input.success) return authError(c, 400, 'VALIDATION_ERROR', 'Check the deal fields and version.');

    const { organization } = c.get('session');
    const db = c.env.DB;
    const id = c.req.param('id');
    const lookup = db.prepare(selectDeal).bind(organization.id, id);
    const current = await lookup.first<Deal>();
    if (!current) return authError(c, 404, 'NOT_FOUND', 'The deal was not found.');
    if (current.version !== input.data.version) {
      return authError(c, 409, 'VERSION_CONFLICT', 'The deal changed. Reload it before saving your edits.');
    }
    const updated = { ...current, ...input.data };
    const now = Math.floor(Date.now() / 1000);
    const update = db.prepare(`
      UPDATE deals AS target
      SET client_id = ?, title = ?, search_text = ?, amount_minor = ?, stage = ?, version = version + 1, updated_at = ?
      WHERE organization_id = ? AND id = ? AND version = ? AND ${clientAvailable}
      RETURNING id
    `).bind(updated.clientId, updated.title, normalizeSearch(updated.title), updated.amount, updated.stage, now,
      organization.id, id, current.version, updated.clientId);

    return persistUpdate(c, 'deal.update', current, now, update, clientAvailable, [updated.clientId], lookup);
  });

  return app;
}
