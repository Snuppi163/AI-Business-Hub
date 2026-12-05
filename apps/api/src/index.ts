import { Hono, type Handler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { secureHeaders } from 'hono/secure-headers';
import { createAuthRoutes } from './auth';
import type { AppEnv } from './auth';
import { createCrmRoutes } from './crm';
import { runLeadQueue } from './lead-processor';
import { createIntakeRoutes } from './lead-workspace';
import { createPublicLeadRoutes, logPublicIntakeFailure, type PublicIntakeEnv } from './public-leads';
import { createAgentRoutes, type AgentEnv } from './agent-api';
import { agentProvider } from './agent-provider';
import { runAgentQueue } from './agent-runtime';
import { createWorkflowRoutes } from './workflow-api';
import { runWorkflowQueue } from './workflow-runtime';

type WorkerEnv = AppEnv & PublicIntakeEnv & AgentEnv & { Bindings: { ASSETS: Fetcher } };

const app = new Hono<WorkerEnv>();

const headers = (publicForm: boolean) => secureHeaders({
  contentSecurityPolicy: {
    defaultSrc: ["'self'"],
    scriptSrc: publicForm ? ["'self'", 'https://challenges.cloudflare.com'] : ["'self'"],
    frameSrc: publicForm ? ['https://challenges.cloudflare.com'] : ["'none'"],
    styleSrc: ["'self'"],
    imgSrc: ["'self'", 'data:'],
    connectSrc: ["'self'"],
    objectSrc: ["'none'"],
    baseUri: ["'none'"],
    formAction: ["'self'"],
    frameAncestors: ["'none'"],
  },
  referrerPolicy: 'no-referrer',
  permissionsPolicy: { camera: [], geolocation: [], microphone: [] },
  strictTransportSecurity: 'max-age=31536000',
  xFrameOptions: 'DENY',
});
const standardHeaders = headers(false);
const publicFormHeaders = headers(true);
app.use('*', (c, next) => c.req.path.startsWith('/p/') ? publicFormHeaders(c, next) : standardHeaders(c, next));

app.use('/api/*', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  await next();
});
app.use('/api/*', bodyLimit({
  maxSize: 16 * 1024,
  onError: (c) => c.json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large.' } }, 413),
}));

app.get('/api/health', (c) => c.json({ status: 'ok' }));
app.route('/api/auth', createAuthRoutes());
app.route('/api/crm', createCrmRoutes());
app.route('/api/intake', createIntakeRoutes());
app.route('/api/public/leads', createPublicLeadRoutes());
app.route('/api/agents', createAgentRoutes());
app.route('/api/workflows', createWorkflowRoutes());

const renderApp: Handler<WorkerEnv> = async (c) => {
  const asset = await c.env.ASSETS.fetch(new Request(new URL('/index.html', c.req.url)));
  if (!asset.ok) {
    return c.text('Application unavailable.', 503);
  }
  c.header('Cache-Control', 'no-cache');
  return c.newResponse(asset.body, 200, {
    'Content-Type': 'text/html; charset=utf-8',
  });
};

for (const path of ['/', '/index.html', '/app', '/app/clients', '/app/deals', '/app/leads', '/app/leads/:leadId',
  '/app/sources', '/app/events', '/app/tasks', '/app/agents', '/app/agents/:runId',
  '/app/workflows', '/app/workflows/:workflowId', '/app/workflows/runs/:runId', '/p/:sourceId']) {
  app.get(path, renderApp);
}

function isApi(path: string) {
  return path === '/api' || path.startsWith('/api/');
}

app.notFound((c) => {
  if (isApi(c.req.path)) {
    c.header('Cache-Control', 'no-store');
    return c.json({ error: { code: 'NOT_FOUND', message: 'API route not found.' } }, 404);
  }
  return c.text('Page not found.', 404);
});

app.onError((cause, c) => {
  c.header('Cache-Control', 'no-store');
  if (isApi(c.req.path)) {
    const publicIntake = c.req.path.startsWith('/api/public/leads/');
    if (/D1's free tier daily row (read|write) limit/i.test(cause.message)) {
      c.header('Retry-After', String(86_400 - Math.floor(Date.now() / 1000) % 86_400));
      return c.json({ error: { code: 'DATABASE_DAILY_LIMIT', message: 'The database daily limit resets at midnight UTC.' } }, 429);
    }
    if (/D1's maximum account storage limit|Exceeded maximum DB size/i.test(cause.message)) {
      if (publicIntake) logPublicIntakeFailure(c.req.method, { reason: 'database_storage_limit' });
      return c.json({ error: { code: 'DATABASE_STORAGE_LIMIT', message: 'Database storage is full. Contact the workspace administrator.' } }, 503);
    }
    if (/D1 DB is overloaded/i.test(cause.message)) {
      if (publicIntake) logPublicIntakeFailure(c.req.method, { reason: 'database_busy' });
      return c.json({ error: { code: 'DATABASE_BUSY', message: 'The database is busy. Try again shortly.' } }, 503);
    }
  }
  const requestId = crypto.randomUUID();
  console.error('Unhandled application error', requestId);
  if (isApi(c.req.path)) {
    return c.json({ error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.', requestId } }, 500);
  }
  return c.text(`Application unavailable. Reference: ${requestId}`, 500);
});

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: WorkerEnv['Bindings']) {
    try {
      await runLeadQueue(env.DB);
      const provider = agentProvider(env);
      if (provider) await runAgentQueue(env.DB, provider);
    } finally {
      try {
        await runWorkflowQueue(env.DB, env);
      } catch {
        console.error({ event: 'workflow_queue_unavailable' });
      }
    }
  },
} satisfies ExportedHandler<WorkerEnv['Bindings']>;
