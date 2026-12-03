import app from '../../apps/api/src/index';
import { claimLeadEvent, processLeadClaim, type LeadClaim } from '../../apps/api/src/lead-processor';

// This entry point is opened only by isolated local integration tests.
export default {
  ...app,
  async fetch(request: Request, env: Parameters<typeof app.scheduled>[1], ctx: ExecutionContext) {
    const path = new URL(request.url).pathname;
    if (path === '/__fence/claim' && request.method === 'POST') {
      return Response.json(await claimLeadEvent(env.DB, await request.json<string>()));
    }
    if (path === '/__fence/process' && request.method === 'POST') {
      return Response.json(await processLeadClaim(env.DB, await request.json<LeadClaim>()));
    }
    return app.fetch(request, env, ctx);
  },
};
