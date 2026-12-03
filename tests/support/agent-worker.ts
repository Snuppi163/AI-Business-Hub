import app from '../../apps/api/src/index';
import { agentProvider } from '../../apps/api/src/agent-provider';
import { processAgentClaim } from '../../apps/api/src/agent-runtime';
import { claimAgentRun, type AgentClaim } from '../../apps/api/src/agent-store';

type Env = Parameters<typeof app.scheduled>[1];

function completion(action: object | string) {
  return Response.json({
    choices: [{ index: 0, message: { content: typeof action === 'string' ? action : JSON.stringify(action), role: 'assistant' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 40 },
  });
}

const fakeBinding = {
  async run(_model: string, input: { messages: { role: string; content: string }[] }) {
    const data = input.messages.find((message) => message.role === 'user');
    if (!data) return completion({ kind: 'final', summary: 'Готово' });
    const { lead, observations } = JSON.parse(data.content) as {
      lead: { subject: string; message: string };
      observations: { tool: string }[];
    };
    if (lead.subject === 'cancel') await new Promise((resolve) => setTimeout(resolve, 1400));
    if (lead.subject === 'malformed') return completion('{ malformed');
    if (lead.subject === 'unknown') return completion({ kind: 'tool', tool: 'dump_customers', args: {} });
    if (lead.subject === 'scope') return completion({ kind: 'tool', tool: 'get_lead', args: { leadId: 'other' } });
    if (lead.subject === '429') return new Response(null, { status: 429, headers: { 'Retry-After': '20' } });
    if (lead.subject === 'long retry') return new Response(null, { status: 429, headers: { 'Retry-After': '3600' } });
    if (lead.subject === 'timeout') return new Response(null, { status: 504 });
    if (lead.subject === 'classify') return completion({ kind: 'tool', tool: 'classify_lead', args: { category: 'sales', priority: 'high' } });
    if (lead.subject === 'repeat') return completion({ kind: 'tool', tool: 'get_lead', args: {} });
    if (lead.subject === 'needs info') return completion({ kind: 'needs_info', summary: 'Нужны уточнения.' });
    if (lead.subject === 'redaction' && (!lead.message.includes('[credential removed]')
      || !lead.message.includes('[email removed]') || !lead.message.includes('[link removed]') || lead.message.includes('synthetic-secret'))) {
      return completion('{ rejected unredacted content');
    }
    const sequence = [
      { kind: 'tool', tool: 'get_lead', args: {} },
      { kind: 'tool', tool: 'classify_lead', args: { category: 'sales', priority: 'normal' } },
      { kind: 'tool', tool: 'ensure_followup_task', args: { recommendation: 'Уточнить требования.' } },
      { kind: 'tool', tool: 'save_reply_draft', args: { draft: 'Здравствуйте. Уточните необходимые услуги.' } },
      { kind: 'final', summary: 'Рекомендация и черновик сохранены.' },
    ];
    return completion(sequence[observations.length] ?? sequence[4]!);
  },
} as unknown as Ai;

// The production Worker never imports this fixture or accepts the switch below.
export default {
  ...app,
  scheduled(controller: ScheduledController, env: Env) {
    return app.scheduled(controller, { ...env, AI: fakeBinding, AGENT_AI_ENABLED: '1' });
  },
  async fetch(request: Request, bindings: Env, ctx: ExecutionContext) {
    const env: Env = request.headers.has('X-Test-Without-AI')
      ? bindings
      : { ...bindings, AI: fakeBinding, AGENT_AI_ENABLED: '1' };
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/__agent/claim') {
      return Response.json(await claimAgentRun(env.DB, await request.json<{ organizationId: string; runId: string }>()));
    }
    if (request.method === 'POST' && url.pathname === '/__agent/process') {
      return Response.json(await processAgentClaim(env.DB, agentProvider(env)!, await request.json<AgentClaim>()));
    }
    return app.fetch(request, env, ctx);
  },
};
