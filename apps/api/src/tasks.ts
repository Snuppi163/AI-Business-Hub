import { Hono } from 'hono';
import { z } from 'zod';
import {
  createTaskSchema,
  taskPrioritySchema,
  taskStatusSchema,
  updateTaskSchema,
  type Task,
} from '../../../packages/shared/src/intake.js';
import { authError, mutationOrigin, requirePermission, sha256Hex, type AppEnv } from './auth.js';
import { listQuery, normalizeSearch, page, readCreateKey, readMutation } from './crm-db.js';
import { assignableRolesSql, entityId, memberIntakeAudit } from './intake-db.js';
import { requireWorkspace } from './workspace-scope.js';

const taskQuery = listQuery.extend({
  status: taskStatusSchema.optional(),
  priority: taskPrioritySchema.optional(),
  assigneeId: z.string().min(1).max(128).optional(),
  overdue: z.literal('true').optional(),
});

const projection = `t.id, t.title, t.description, t.status, t.priority,
  t.assignee_id AS assigneeId, t.client_id AS clientId, t.lead_id AS leadId,
  t.deal_id AS dealId, t.due_at AS dueAt, t.origin, t.version,
  t.created_at AS createdAt, t.updated_at AS updatedAt`;

type TaskFields = Pick<Task, 'title' | 'description' | 'status' | 'priority' | 'assigneeId' | 'clientId' | 'leadId' | 'dealId' | 'dueAt'>;

function taskValues(task: TaskFields) {
  return [
    task.title, task.description, task.status, task.priority, task.assigneeId,
    task.clientId, task.leadId, task.dealId, task.dueAt,
    normalizeSearch(`${task.title}\n${task.description}`),
  ];
}

function allowedLinks(org: string, task: TaskFields, current?: TaskFields) {
  const checks = [];
  const links = [['clients', 'clientId'], ['leads', 'leadId'], ['deals', 'dealId']] as const;
  for (const [table, field] of links) {
    const id = task[field];
    if (id !== null && id !== current?.[field]) checks.push({
      sql: `EXISTS (SELECT 1 FROM ${table} WHERE organization_id = ? AND id = ?)`,
      values: [org, id],
    });
  }
  if (task.assigneeId !== null && task.assigneeId !== current?.assigneeId) checks.push({
    sql: `EXISTS (
      SELECT 1 FROM organization_members
      WHERE organization_id = ? AND user_id = ? AND role IN (${assignableRolesSql})
    )`,
    values: [org, task.assigneeId],
  });
  return {
    where: checks.map((check) => check.sql).join(' AND ') || '1',
    values: checks.flatMap((check) => check.values),
  };
}

function fixedAssociations(current: Task, update: TaskFields) {
  return current.origin === 'lead' && (
    current.clientId !== update.clientId || current.leadId !== update.leadId || current.dealId !== update.dealId
  );
}

export function createTaskRoutes() {
  const routes = new Hono<AppEnv>();

  routes.get('/tasks', requirePermission('crm:read'), requireWorkspace, async (c) => {
    const input = taskQuery.safeParse(c.req.query());
    if (!input.success) return authError(c, 400, 'VALIDATION_ERROR', 'Check the task filters.');
    const { organization } = c.get('session');
    const { q, cursor, limit, status, priority, assigneeId, overdue } = input.data;
    const cursorValues = cursor ? [cursor.seconds, cursor.id] : [];
    const { results } = await c.env.DB.prepare(`
      SELECT ${projection} FROM tasks t WHERE t.organization_id = ?
      ${status ? 'AND t.status = ?' : ''}
      ${priority ? 'AND t.priority = ?' : ''}
      ${assigneeId ? 'AND t.assignee_id = ?' : ''}
      ${overdue ? "AND t.status <> 'completed' AND t.due_at < unixepoch()" : ''}
      ${q ? 'AND instr(t.search_text, ?) > 0' : ''}
      ${cursor ? 'AND (t.created_at, t.id) < (?, ?)' : ''}
      ORDER BY t.created_at DESC, t.id DESC LIMIT ?
    `).bind(
      organization.id,
      ...(status ? [status] : []),
      ...(priority ? [priority] : []),
      ...(assigneeId ? [assigneeId] : []),
      ...(q ? [normalizeSearch(q)] : []),
      ...cursorValues,
      limit + 1,
    ).all<Task>();
    return c.json(page(results, limit));
  });

  routes.get('/tasks/:id', requirePermission('crm:read'), requireWorkspace, async (c) => {
    const id = entityId.safeParse(c.req.param('id'));
    if (!id.success) return authError(c, 404, 'NOT_FOUND', 'The task was not found.');
    const { organization } = c.get('session');
    const task = await c.env.DB.prepare(`
      SELECT ${projection} FROM tasks t WHERE t.organization_id = ? AND t.id = ?
    `).bind(organization.id, id.data).first<Task>();
    return task ? c.json(task) : authError(c, 404, 'NOT_FOUND', 'The task was not found.');
  });

  routes.post('/tasks', mutationOrigin, requirePermission('crm:write'), requireWorkspace, async (c) => {
    const payload = await readMutation(c);
    if (payload instanceof Response) return payload;
    const input = createTaskSchema.safeParse(payload.body);
    if (!input.success) return authError(c, 400, 'VALIDATION_ERROR', 'Check the task fields.');
    const args = readCreateKey(c);
    if (args instanceof Response) return args;

    const { organization, user } = c.get('session');
    const db = c.env.DB;
    const { id, key, now } = args;
    const task = input.data;
    const fingerprint = await sha256Hex(JSON.stringify(task));
    const links = allowedLinks(organization.id, task);
    const [,, recorded] = await db.batch<Task & { requestHash: string }>([
      db.prepare(`
        INSERT INTO tasks (
          id, organization_id, title, description, status, priority, assignee_id, client_id, lead_id,
          deal_id, due_at, search_text, origin, created_by, request_key, request_hash, created_at, updated_at
        )
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?, ?, ?, ?
        WHERE ${links.where}
        ON CONFLICT (organization_id, created_by, request_key) DO NOTHING
      `).bind(id, organization.id, ...taskValues(task), user.id, key, fingerprint, now, now, ...links.values),
      memberIntakeAudit(c, 'task.created', id, now, {
        where: 'EXISTS (SELECT 1 FROM tasks WHERE organization_id = ? AND id = ?)',
        values: [organization.id, id],
      }),
      db.prepare(`
        SELECT ${projection}, t.request_hash AS requestHash FROM tasks t
        WHERE t.organization_id = ? AND t.created_by = ? AND t.request_key = ?
      `).bind(organization.id, user.id, key),
    ]);
    const stored = recorded?.results[0];
    if (!stored) return authError(c, 400, 'INVALID_TASK_LINK', 'Select available records and a permitted assignee.');
    const { requestHash, ...response } = stored;
    if (requestHash !== fingerprint) {
      return authError(c, 409, 'IDEMPOTENCY_CONFLICT', 'This idempotency key was used for a different request.');
    }
    return c.json(response, response.id === id ? 201 : 200);
  });

  routes.patch('/tasks/:id', mutationOrigin, requirePermission('crm:write'), requireWorkspace, async (c) => {
    const id = entityId.safeParse(c.req.param('id'));
    if (!id.success) return authError(c, 404, 'NOT_FOUND', 'The task was not found.');
    const payload = await readMutation(c);
    if (payload instanceof Response) return payload;
    const input = updateTaskSchema.safeParse(payload.body);
    if (!input.success) return authError(c, 400, 'VALIDATION_ERROR', 'Check the task fields and version.');

    const { organization } = c.get('session');
    const db = c.env.DB;
    const lookup = db.prepare(`
      SELECT ${projection} FROM tasks t WHERE t.organization_id = ? AND t.id = ?
    `).bind(organization.id, id.data);
    const current = await lookup.first<Task>();
    if (!current) return authError(c, 404, 'NOT_FOUND', 'The task was not found.');
    if (current.version !== input.data.version) {
      return authError(c, 409, 'VERSION_CONFLICT', 'The task changed. Reload it before saving your edits.');
    }

    const updated = { ...current, ...input.data };
    if (fixedAssociations(current, updated)) {
      return authError(c, 409, 'AUTOMATIC_TASK_LINK', 'The links on an automatic task cannot be changed.');
    }

    const links = allowedLinks(organization.id, updated, current);
    const now = Math.floor(Date.now() / 1000);
    const target = 'organization_id = ? AND id = ? AND version = ?';
    const selection = [organization.id, id.data, current.version];
    const [, changed, recorded] = await db.batch<Task>([
      memberIntakeAudit(c, 'task.updated', id.data, now, {
        where: `EXISTS (SELECT 1 FROM tasks WHERE ${target}) AND ${links.where}`,
        values: [...selection, ...links.values],
      }),
      db.prepare(`
        UPDATE tasks
        SET title = ?, description = ?, status = ?, priority = ?, assignee_id = ?, client_id = ?,
            lead_id = ?, deal_id = ?, due_at = ?, search_text = ?, updated_at = ?, version = version + 1
        WHERE ${target} AND ${links.where}
        RETURNING id
      `).bind(...taskValues(updated), now, ...selection, ...links.values),
      lookup,
    ]);
    const latest = recorded?.results[0];
    if (!latest) return authError(c, 404, 'NOT_FOUND', 'The task was not found.');
    if (changed?.results.length) return c.json(latest);
    if (current.version !== latest.version) {
      return authError(c, 409, 'VERSION_CONFLICT', 'The task changed. Reload it before saving your edits.');
    }
    return authError(c, 400, 'INVALID_TASK_LINK', 'Select available records and a permitted assignee.');
  });

  routes.get('/assignees', requirePermission('crm:read'), requireWorkspace, async (c) => {
    const { organization } = c.get('session');
    const { results } = await c.env.DB.prepare(`
      SELECT u.id, u.display_name AS name FROM organization_members m
      JOIN users u ON u.id = m.user_id
      WHERE m.organization_id = ? AND m.role IN (${assignableRolesSql})
      ORDER BY u.display_name, u.id LIMIT 100
    `).bind(organization.id).all<{ id: string; name: string }>();
    return c.json({ items: results });
  });

  return routes;
}
