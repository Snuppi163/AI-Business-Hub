import { Hono } from 'hono';
import {
  agentCallSchema, agentConfigInputSchema, agentConfigSchema, agentMetricsSchema, agentOutputSchema, agentRunSchema, agentStatusSchema,
  agentTraceActionSchema, approveAgentSchema, startAgentSchema,
} from '../../../packages/shared/src/agents';
import { AIProviderError } from '../../../packages/agent-runtime/src';
import { authError, mutationOrigin, requirePermission, requireSession, type AppEnv } from './auth';
import { listQuery, page, readCreateKey, readMutation } from './crm-db';
import { entityId, requireIntakeRole } from './intake-db';
import { agentProvider, isAIAvailable, verifyAgentProvider, type AgentBindings } from './agent-provider';
import { runAgentQueue } from './agent-runtime';
import { enqueueManualRun, getAgentConfig, organizationDailyUnits, runColumns, saveAgentConfig, utcDayStart } from './agent-store';
import { requireWorkspace } from './workspace-scope';

export type AgentEnv = AppEnv & { Bindings: AgentBindings };
const ownerOnly = requireIntakeRole('owner');
const approvalRole = requireIntakeRole('owner', 'admin');
const configQuery = listQuery.omit({ q: true }).extend({ status: agentStatusSchema.optional() });

export function createAgentRoutes() {
  const app = new Hono<AgentEnv>();
  app.use('*', requireSession, requireWorkspace);
  app.get('/', requirePermission('crm:read'), async (c) => {
    const { organization, role } = c.get('session');
    const [available, config] = await Promise.all([
      isAIAvailable(c.env.DB, organization.id, c.env), getAgentConfig(c.env.DB, organization.id),
    ]);
    return c.json({ available, config: config && role !== 'owner' ? { ...config, instructions: '' } : config });
  });
  app.patch('/config', mutationOrigin, ownerOnly, async (c) => {
    const payload = await readMutation(c);
    if (payload instanceof Response) return payload;
    const input = agentConfigInputSchema.safeParse(payload.body);
    if (!input.success) return authError(c, 400, 'VALIDATION_ERROR', 'Check the agent settings.');
    const { organization, user } = c.get('session');
    if (input.data.enabled && !await isAIAvailable(c.env.DB, organization.id, c.env)) {
      return authError(c, 503, 'AI_UNAVAILABLE', 'The real Workers AI connection must be verified first.');
    }
    const next = agentConfigSchema.parse({ ...input.data, version: input.data.version + 1 });
    if (!await saveAgentConfig(c.env.DB, organization.id, user.id, next)) {
      return authError(c, 409, 'VERSION_CONFLICT', 'The agent settings changed. Reload before saving.');
    }
    return c.json(next);
  });
  app.post('/smoke', mutationOrigin, ownerOnly, async (c) => {
    const { organization, user } = c.get('session');
    try {
      await verifyAgentProvider(c.env.DB, organization.id, user.id, c.env);
      return c.json({ ok: true });
    } catch (error) {
      if (!(error instanceof AIProviderError)) throw error;
      if (error.retryAfterSeconds) c.header('Retry-After', String(error.retryAfterSeconds));
      return authError(c, error.code === 'AI_RATE_LIMIT' ? 429 : 503, error.code, 'The Workers AI verification did not succeed.');
    }
  });
  app.get('/metrics', requirePermission('crm:read'), async (c) => {
    const { organization } = c.get('session');
    const metrics = await c.env.DB.prepare(`
      WITH totals AS (
        SELECT count(*) AS total, count(*) FILTER (WHERE status = 'completed') AS completed,
          count(*) FILTER (WHERE status IN ('failed','quota_exceeded')) AS failed,
          count(*) FILTER (WHERE status IN ('pending','running','waiting_approval')) AS active
        FROM agent_runs WHERE organization_id = ?
      ), today AS (
        SELECT estimated_units, calls FROM agent_budget
        WHERE day_start = ${utcDayStart} AND scope = 'organization' AND scope_id = ?
      )
      SELECT totals.*, coalesce(today.estimated_units, 0) AS todayUnits, coalesce(today.calls, 0) AS todayCalls,
        ? AS dailyLimit FROM totals LEFT JOIN today ON 1 = 1
    `).bind(organization.id, organization.id, organizationDailyUnits).first();
    return c.json(agentMetricsSchema.parse(metrics));
  });
  app.get('/runs', requirePermission('crm:read'), async (c) => {
    const query = configQuery.safeParse(c.req.query());
    if (!query.success) return authError(c, 400, 'VALIDATION_ERROR', 'Check the run filters.');
    const { organization } = c.get('session');
    const { cursor, limit, status } = query.data;
    const { results } = await c.env.DB.prepare(`
      SELECT ${runColumns} FROM agent_runs WHERE organization_id = ?
      ${status ? 'AND status = ?' : ''} ${cursor ? 'AND (created_at, id) < (?, ?)' : ''}
      ORDER BY created_at DESC, id DESC LIMIT ?
    `).bind(organization.id, ...(status ? [status] : []), ...(cursor ? [cursor.seconds, cursor.id] : []), limit + 1).all();
    return c.json(page(results.map((row) => agentRunSchema.parse(row)), limit));
  });
  app.get('/runs/:id', requirePermission('crm:read'), async (c) => {
    const id = entityId.safeParse(c.req.param('id'));
    if (!id.success) return authError(c, 404, 'NOT_FOUND', 'The run was not found.');
    const { organization, role, user } = c.get('session');
    const scope = [organization.id, id.data];
    const db = c.env.DB;
    const [run, calls, actions, outputs] = await db.batch([
      db.prepare(`SELECT ${runColumns}, initiator_id = ? AS startedByUser
        FROM agent_runs WHERE organization_id = ? AND id = ?`).bind(user.id, ...scope),
      db.prepare(`
        SELECT id, step, attempt, estimated_units AS estimatedUnits, status, error_code AS errorCode,
          created_at AS createdAt, finished_at AS finishedAt, input_tokens AS inputTokens, output_tokens AS outputTokens
        FROM agent_calls WHERE organization_id = ? AND run_id = ? ORDER BY step, attempt
      `).bind(...scope),
      db.prepare(`
        SELECT id, step, tool, status, args_hash AS argsHash, approval_until AS approvalUntil,
          CASE WHEN status = 'waiting_approval' AND ? = 1 THEN args_json END AS argsPreview,
          result_json AS result, created_at AS createdAt
        FROM agent_actions WHERE organization_id = ? AND run_id = ? ORDER BY step
      `).bind(Number(role === 'owner' || role === 'admin'), ...scope),
      db.prepare(`
        SELECT category, priority, recommendation, reply_draft AS replyDraft
        FROM agent_lead_outputs WHERE organization_id = ? AND run_id = ?
      `).bind(...scope),
    ]);
    const record = run?.results[0] as (Record<string, unknown> & { startedByUser: number }) | undefined;
    if (!record) return authError(c, 404, 'NOT_FOUND', 'The run was not found.');
    const { startedByUser, ...fields } = record;
    return c.json({
      run: agentRunSchema.parse(fields),
      canControl: role === 'owner' || role === 'admin' || (role === 'manager' && Boolean(startedByUser)),
      calls: calls?.results.map((row) => agentCallSchema.parse(row)) ?? [],
      actions: actions?.results.map((row) => {
        const value = row as Record<string, unknown> & { result: string | null };
        return agentTraceActionSchema.parse({ ...value, result: value.result ? JSON.parse(value.result) : null });
      }) ?? [],
      output: outputs?.results[0] ? agentOutputSchema.parse(outputs.results[0]) : null,
    });
  });

  app.post('/runs', mutationOrigin, requirePermission('crm:write'), async (c) => {
    const body = await readMutation(c);
    if (body instanceof Response) return body;
    const input = startAgentSchema.safeParse(body.body);
    if (!input.success) return authError(c, 400, 'VALIDATION_ERROR', 'Select an eligible lead.');
    const key = readCreateKey(c);
    if (key instanceof Response) return key;
    const { organization, user } = c.get('session');
    if (!await isAIAvailable(c.env.DB, organization.id, c.env)) return authError(c, 503, 'AI_UNAVAILABLE', 'Workers AI is unavailable.');
    const { row, runId } = await enqueueManualRun(c.env.DB, {
      organizationId: organization.id, userId: user.id, leadId: input.data.leadId, requestKey: key.key, retryOf: null,
    });
    if (!row) return authError(c, 409, 'AGENT_RUN_UNAVAILABLE', 'Check the agent settings, lead and active runs.');
    const run = agentRunSchema.parse(row);
    if (run.leadId !== input.data.leadId || run.retryOf) {
      return authError(c, 409, 'IDEMPOTENCY_CONFLICT', 'This request key is already in use.');
    }
    return c.json(run, run.id === runId ? 201 : 200);
  });

  app.post('/runs/:id/retry', mutationOrigin, requirePermission('crm:write'), async (c) => {
    const id = entityId.safeParse(c.req.param('id'));
    if (!id.success) return authError(c, 404, 'NOT_FOUND', 'The run was not found.');
    const key = readCreateKey(c);
    if (key instanceof Response) return key;
    const { organization, user } = c.get('session');
    if (!await isAIAvailable(c.env.DB, organization.id, c.env)) return authError(c, 503, 'AI_UNAVAILABLE', 'Workers AI is unavailable.');
    const previous = await c.env.DB.prepare('SELECT lead_id AS leadId FROM agent_runs WHERE id = ? AND organization_id = ?')
      .bind(id.data, organization.id).first<{ leadId: string }>();
    if (!previous) return authError(c, 404, 'NOT_FOUND', 'The run was not found.');
    const { row, runId } = await enqueueManualRun(c.env.DB, {
      organizationId: organization.id, userId: user.id, leadId: previous.leadId, requestKey: key.key, retryOf: id.data,
    });
    if (!row) return authError(c, 409, 'AGENT_RUN_UNAVAILABLE', 'The run cannot be retried right now.');
    const run = agentRunSchema.parse(row);
    if (run.retryOf !== id.data) return authError(c, 409, 'IDEMPOTENCY_CONFLICT', 'This request key is already in use.');
    return c.json(run, run.id === runId ? 201 : 200);
  });

  app.post('/runs/:id/cancel', mutationOrigin, requirePermission('crm:write'), async (c) => {
    const id = entityId.safeParse(c.req.param('id'));
    if (!id.success) return authError(c, 404, 'NOT_FOUND', 'The run was not found.');
    const { organization, user } = c.get('session');
    const cancelled = await c.env.DB.prepare(`
        UPDATE agent_runs SET status = 'cancelled', updated_at = unixepoch(), finished_at = unixepoch(),
          lease_token = NULL, lease_until = NULL
        WHERE id = ? AND organization_id = ? AND status IN ('pending','running','waiting_approval')
          AND EXISTS (SELECT 1 FROM organization_members m WHERE m.organization_id = agent_runs.organization_id AND m.user_id = ?
            AND (m.role IN ('owner','admin') OR (m.role = 'manager' AND agent_runs.initiator_id = m.user_id)))
        RETURNING id
      `).bind(id.data, organization.id, user.id).first();
    if (!cancelled) return authError(c, 409, 'AGENT_RUN_UNAVAILABLE', 'The run cannot be cancelled.');
    return c.json({ ok: true });
  });

  app.post('/runs/:id/approve', mutationOrigin, approvalRole, async (c) => {
    const id = entityId.safeParse(c.req.param('id'));
    if (!id.success) return authError(c, 404, 'NOT_FOUND', 'The run was not found.');
    const body = await readMutation(c);
    if (body instanceof Response) return body;
    const input = approveAgentSchema.safeParse(body.body);
    if (!input.success) return authError(c, 400, 'VALIDATION_ERROR', 'Check the approval information.');
    const { organization, user } = c.get('session');
    const { actionId, argsHash } = input.data;
    const token = crypto.randomUUID();
    const [approved] = await c.env.DB.batch([
      c.env.DB.prepare(`
        UPDATE agent_actions SET status = 'approved', approved_by = ?, approval_hash = ?, transition_token = ?, updated_at = unixepoch()
        WHERE id = ? AND run_id = ? AND organization_id = ? AND status = 'waiting_approval'
          AND args_hash = ? AND approval_hash IS NULL AND approval_until > unixepoch()
          AND EXISTS (SELECT 1 FROM organization_members WHERE organization_id = agent_actions.organization_id
            AND user_id = ? AND role IN ('owner','admin'))
          AND EXISTS (SELECT 1 FROM agent_runs WHERE id = agent_actions.run_id AND organization_id = agent_actions.organization_id
            AND step = agent_actions.step AND status = 'waiting_approval')
        RETURNING id
      `).bind(user.id, argsHash, token, actionId, id.data, organization.id, argsHash, user.id),
      c.env.DB.prepare(`
        UPDATE agent_runs SET status = 'pending', due_at = unixepoch(), updated_at = unixepoch()
        WHERE id = ? AND organization_id = ? AND status = 'waiting_approval'
          AND EXISTS (SELECT 1 FROM agent_actions WHERE id = ? AND run_id = agent_runs.id
            AND organization_id = agent_runs.organization_id AND transition_token = ? AND status = 'approved')
      `).bind(id.data, organization.id, actionId, token),
    ]);
    if (!approved?.results.length) return authError(c, 409, 'APPROVAL_INVALID', 'This action cannot be approved.');
    return c.json({ ok: true });
  });

  app.post('/runs/:id/advance', mutationOrigin, requirePermission('crm:write'), async (c) => {
    const id = entityId.safeParse(c.req.param('id'));
    if (!id.success) return authError(c, 404, 'NOT_FOUND', 'The run was not found.');
    const { organization, user } = c.get('session');
    const provider = agentProvider(c.env);
    if (!provider || !await isAIAvailable(c.env.DB, organization.id, c.env)) {
      return authError(c, 503, 'AI_UNAVAILABLE', 'Workers AI is unavailable.');
    }
    if (!await runAgentQueue(c.env.DB, provider, { organizationId: organization.id, runId: id.data, actorId: user.id })) {
      return authError(c, 409, 'AGENT_RUN_UNAVAILABLE', 'There is no ready step for this run.');
    }
    return c.json({ ok: true });
  });
  return app;
}
