import { Hono } from 'hono';
import worker from '../../apps/api/src/index';
import { createPublicLeadRoutes, type PublicIntakeEnv } from '../../apps/api/src/public-leads';

type Env = Parameters<typeof worker.scheduled>[1];
const fixtureSecret = 'fixture-widget-secret';

const siteverify: typeof fetch = async (input, init) => {
  // Construct the outbound request in Workerd, including its redirect mode.
  const request = new Request(input, init);
  const form = new URLSearchParams(await request.text());
  if (request.url !== 'https://challenges.cloudflare.com/turnstile/v0/siteverify' || request.method !== 'POST'
    || request.headers.get('Content-Type') !== 'application/x-www-form-urlencoded' || request.redirect !== 'manual'
    || form.get('secret') !== fixtureSecret || !form.get('idempotency_key')) {
    return Response.json({ success: false, 'error-codes': ['bad-request'] }, { status: 400 });
  }
  const token = form.get('response');
  if (token === 'fixture-invalid-widget') {
    return Response.json({
      success: false, 'error-codes': ['invalid-input-secret', 'sensitive-upstream@example.test'],
    }, { status: 400 });
  }
  if (token === 'fixture-wrong-schema') {
    return Response.json({ success: 'true', cdata: { detail: 'private-cdata-value' } });
  }
  if (token?.startsWith('fixture-valid:')) {
    return Response.json({ success: true, hostname: '127.0.0.1', action: 'lead_submit', cdata: token.slice('fixture-valid:'.length) });
  }
  return Response.json({ success: false, 'error-codes': ['timeout-or-duplicate'] });
};

const publicIntake = new Hono<PublicIntakeEnv>()
  .route('/api/public/leads', createPublicLeadRoutes(siteverify));

// This entry point is only used by the local Workerd tests.
export default {
  ...worker,
  fetch(request: Request, bindings: Env, ctx: ExecutionContext) {
    if (!new URL(request.url).pathname.startsWith('/api/public/leads/')) {
      return worker.fetch(request, bindings, ctx);
    }
    const env: Env = { ...bindings, APP_ENV: 'production', TURNSTILE_SITE_KEY: 'fixture-widget-sitekey', TURNSTILE_SECRET: fixtureSecret };
    const mode = request.headers.get('X-Test-Bindings');
    if (mode === 'no-secret') delete env.TURNSTILE_SECRET;
    if (mode === 'no-site-key') delete env.TURNSTILE_SITE_KEY;
    if (mode === 'no-limiter') delete env.PUBLIC_LEAD_RATE_LIMITER;
    if (mode === 'broken-limiter') {
      env.PUBLIC_LEAD_RATE_LIMITER = { async limit() { throw new Error('sensitive-limiter-details'); } };
    }
    const headers = new Headers(request.headers);
    if (mode === 'no-edge-ip') headers.delete('CF-Connecting-IP');
    else headers.set('CF-Connecting-IP', '192.0.2.1');
    return publicIntake.fetch(new Request(request, { headers }), env, ctx);
  },
};
