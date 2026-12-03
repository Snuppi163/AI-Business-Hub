import type { MiddlewareHandler } from 'hono';
import { authError, type AppEnv } from './auth';

export const requireWorkspace: MiddlewareHandler<AppEnv> = async (c, next) => {
  const { organization, user } = c.get('session');
  const expectedOrganization = c.req.header('X-Workspace-Id');
  const expectedUser = c.req.header('X-Workspace-User');
  const write = !['GET', 'HEAD', 'OPTIONS'].includes(c.req.method);
  if (((write || expectedOrganization !== undefined) && expectedOrganization !== organization.id)
    || ((write || expectedUser !== undefined) && expectedUser !== user.id)) {
    return authError(c, 409, 'WORKSPACE_CHANGED', 'The workspace changed. Reload it before continuing.');
  }
  return next();
};
