import type { Context, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { authError, type AppEnv } from './auth.js';

export const entityId = z.uuid();
export const assignableRolesSql = "'owner', 'admin', 'manager'";

export function requireIntakeRole(...roles: Array<'owner' | 'admin'>): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const { role } = c.get('session');
    if (!roles.some((candidate) => candidate === role)) {
      return authError(c, 403, 'FORBIDDEN', 'This action is unavailable to your role.');
    }
    return next();
  };
}

type AuditCondition = {
  where: string;
  values: (string | number | null)[];
};

export function memberIntakeAudit(
  c: Context<AppEnv>,
  action: 'source.created' | 'source.updated' | 'task.created' | 'task.updated',
  resourceId: string,
  now: number,
  condition: AuditCondition,
) {
  const { organization, user } = c.get('session');
  return c.env.DB.prepare(`
    INSERT INTO intake_audit (id, organization_id, actor_kind, actor_id, action, resource_id, created_at)
    SELECT ?, ?, 'member', ?, ?, ?, ? WHERE ${condition.where}
  `).bind(crypto.randomUUID(), organization.id, user.id, action, resourceId, now, ...condition.values);
}
