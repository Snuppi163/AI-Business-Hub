import { Hono } from 'hono';
import { z } from 'zod';
import {
  simulateWorkflow, validateWorkflowGraph, workflowApprovalInput, workflowDefinition, workflowDetail, workflowDraftInput,
  workflowDraftUpdate, workflowEntry, workflowId, workflowPolicyInput, workflowLimits, workflowRevision, workflowRun,
  workflowRunDetail, workflowRunStatus, workflowSimulationInput, workflowStartInput, workflowStateUpdate,
  type WorkflowGraph, type WorkflowRun,
} from '../../../packages/shared/src/workflows';
import { authError, mutationOrigin, requirePermission, requireSession, sha256Hex, type AppEnv } from './auth';
import type { AgentBindings } from './agent-provider';
import { listQuery, page, readCreateKey, readMutation } from './crm-db';
import { requireIntakeRole } from './intake-db';
import { mayWriteWorkflow, workflowActionAllowed } from './workflow-policy';
import { runWorkflowQueue } from './workflow-runtime';
import { joinWorkflowEvent, joinWorkflowVersion, workflowRunColumns, workflowSummaryColumns } from './workflow-store';
import { requireWorkspace } from './workspace-scope';

type WorkflowEnv = AppEnv & { Bindings: AgentBindings };
const read = requirePermission('crm:read');
const write = requirePermission('crm:write');
const owner = requireIntakeRole('owner');
const approver = requireIntakeRole('owner', 'admin');
const historyQuery = listQuery.omit({ q: true }).extend({ workflowId: workflowId.optional(), status: workflowRunStatus.optional() });
const definitionsQuery = listQuery.omit({ q: true });
// Used within the event INSERT, where D1 serializes this check with admission.
const manualAdmission = `
  (SELECT count(*) FROM workflow_events recent WHERE recent.organization_id = w.organization_id
    AND recent.source = 'manual' AND recent.created_at > unixepoch() - 60) < ${workflowLimits.manualPerMinute}
  AND (SELECT count(*) FROM workflow_runs WHERE organization_id = w.organization_id AND finished_at IS NULL) < ${workflowLimits.activeOrganization}
  AND (SELECT count(*) FROM workflow_runs WHERE finished_at IS NULL) < ${workflowLimits.activePlatform}
  AND coalesce((SELECT admissions FROM workflow_daily WHERE day_start = unixepoch() / 86400 * 86400
    AND scope_id = w.organization_id), 0) < ${workflowLimits.dailyRunsOrganization}
  AND coalesce((SELECT admissions FROM workflow_daily WHERE day_start = unixepoch() / 86400 * 86400
    AND scope_id = '*'), 0) < ${workflowLimits.dailyRunsPlatform}
`;

async function workflowRecord(db: D1Database, organizationId: string, id: string) {
  return db.prepare(`
    SELECT ${workflowSummaryColumns}, w.draft_json AS draftJson, w.blocked_json AS blockedJson, published.graph_json AS publishedJson, active.graph_json AS activeJson
    FROM workflows w LEFT JOIN workflow_versions published ON published.organization_id = w.organization_id
      AND published.workflow_id = w.id AND published.version = w.published_version
    LEFT JOIN workflow_versions active ON active.organization_id = w.organization_id AND active.workflow_id = w.id AND active.version = w.active_version
    WHERE w.organization_id = ? AND w.id = ?
  `).bind(organizationId, id).first<z.infer<typeof workflowDefinition> & {
    draftJson: string; blockedJson: string; publishedJson: string | null; activeJson: string | null;
  }>();
}

async function workflowRunRecord(db: D1Database, organizationId: string, id: string) {
  const record = await db.prepare(`SELECT ${workflowRunColumns} FROM workflow_runs r ${joinWorkflowEvent} ${joinWorkflowVersion}
    WHERE r.organization_id = ? AND r.id = ?`).bind(organizationId, id).first<WorkflowRun>();
  return record ? workflowRun.parse(record) : null;
}

const validVersion = (graph: WorkflowGraph) => validateWorkflowGraph(graph).length === 0 && Boolean(workflowEntry(graph));
const ownerCondition = `EXISTS (SELECT 1 FROM organization_members m
  WHERE m.organization_id = w.organization_id AND m.user_id = ? AND m.role = 'owner')`;
const controlCondition = `EXISTS (
  SELECT 1 FROM organization_members m JOIN workflow_events e ON e.organization_id = m.organization_id AND e.id = r.id
  WHERE m.organization_id = r.organization_id AND m.user_id = ?
    AND (m.role IN ('owner','admin') OR (m.role = 'manager' AND e.initiator_id = m.user_id))
)`;

export function createWorkflowRoutes() {
  const app = new Hono<WorkflowEnv>();
  app.use('*', requireSession, requireWorkspace);

  app.get('/', read, async (c) => {
    const query = definitionsQuery.safeParse(c.req.query());
    if (!query.success) return authError(c, 400, 'VALIDATION_ERROR', 'Check the list parameters.');
    const { organization } = c.get('session');
    const { cursor } = query.data;
    const limit = Math.min(24, query.data.limit);
    const { results } = await c.env.DB.prepare(`
      SELECT ${workflowSummaryColumns} FROM workflows w WHERE w.organization_id = ?
      ${cursor ? 'AND (w.created_at, w.id) < (?, ?)' : ''} ORDER BY w.created_at DESC, w.id DESC LIMIT ?
    `).bind(organization.id, ...(cursor ? [cursor.seconds, cursor.id] : []), limit + 1).all();
    return c.json(page(results.map((row) => workflowDefinition.parse(row)), limit));
  });

  app.post('/', mutationOrigin, owner, async (c) => {
    const payload = await readMutation(c);
    if (payload instanceof Response) return payload;
    const key = readCreateKey(c);
    if (key instanceof Response) return key;
    const input = workflowDraftInput.safeParse(payload.body);
    if (!input.success) return authError(c, 400, 'VALIDATION_ERROR', 'Check the automation name and draft.');
    const { organization, user } = c.get('session');
    const id = crypto.randomUUID();
    const hash = await sha256Hex(JSON.stringify(input.data));
    const db = c.env.DB;
    const [, records] = await db.batch<z.infer<typeof workflowDefinition> & { hash: string }>([
      db.prepare(`
        INSERT INTO workflows (id, organization_id, name, draft_json, created_by, create_key, create_hash, created_at, updated_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, unixepoch(), unixepoch()
        WHERE (SELECT count(*) FROM workflows WHERE organization_id = ?) < ? AND EXISTS (
          SELECT 1 FROM organization_members WHERE organization_id = ? AND user_id = ? AND role = 'owner'
        ) ON CONFLICT (organization_id, created_by, create_key) DO NOTHING
      `).bind(id, organization.id, input.data.name, JSON.stringify(input.data.graph), user.id, key.key, hash,
        organization.id, workflowLimits.definitions, organization.id, user.id),
      db.prepare(`SELECT ${workflowSummaryColumns}, create_hash AS hash FROM workflows w
        WHERE organization_id = ? AND created_by = ? AND create_key = ?`).bind(organization.id, user.id, key.key),
    ]);
    const record = records?.results[0];
    if (!record) return authError(c, 429, 'WORKFLOW_LIMIT', 'Automation limit reached.');
    const { hash: saved, ...fields } = record;
    if (saved !== hash) return authError(c, 409, 'IDEMPOTENCY_CONFLICT', 'This key is already in use.');
    return c.json(workflowDefinition.parse(fields), record.id === id ? 201 : 200);
  });

  app.post('/validate', mutationOrigin, owner, async (c) => {
    const payload = await readMutation(c);
    if (payload instanceof Response) return payload;
    const input = z.strictObject({ graph: z.unknown() }).safeParse(payload.body);
    if (!input.success) return authError(c, 400, 'VALIDATION_ERROR', 'Provide an automation graph.');
    return c.json({ issues: validateWorkflowGraph(input.data.graph) });
  });

  app.post('/simulate', mutationOrigin, owner, async (c) => {
    const payload = await readMutation(c);
    if (payload instanceof Response) return payload;
    const input = workflowSimulationInput.safeParse(payload.body);
    if (!input.success) return authError(c, 400, 'VALIDATION_ERROR', 'Check the graph and synthetic values.');
    return c.json(simulateWorkflow(input.data.graph, input.data.facts));
  });

  app.get('/runs', read, async (c) => {
    const query = historyQuery.safeParse(c.req.query());
    if (!query.success) return authError(c, 400, 'VALIDATION_ERROR', 'Check the history filters.');
    const { organization } = c.get('session');
    const { cursor, status, workflowId: id } = query.data;
    const limit = Math.min(24, query.data.limit);
    const { results } = await c.env.DB.prepare(`
      SELECT ${workflowRunColumns} FROM workflow_runs r ${joinWorkflowEvent} ${joinWorkflowVersion} WHERE r.organization_id = ?
      ${id ? 'AND r.workflow_id = ?' : ''} ${status ? 'AND r.status = ?' : ''}
      ${cursor ? 'AND (r.created_at, r.id) < (?, ?)' : ''} ORDER BY r.created_at DESC, r.id DESC LIMIT ?
    `).bind(organization.id, ...(id ? [id] : []), ...(status ? [status] : []),
      ...(cursor ? [cursor.seconds, cursor.id] : []), limit + 1).all();
    return c.json(page(results.map((row) => workflowRun.parse(row)), limit));
  });

  app.get('/runs/:id', read, async (c) => {
    const id = workflowId.safeParse(c.req.param('id'));
    if (!id.success) return authError(c, 404, 'NOT_FOUND', 'Run unavailable.');
    const { organization, role, user } = c.get('session');
    const scope = [organization.id, id.data];
    const db = c.env.DB;
    const [base, steps, attempts, approvals, agent, audit] = await db.batch<Record<string, unknown>>([
      db.prepare(`SELECT ${workflowRunColumns}, v.graph_json AS graphJson, ${controlCondition} AS canControl
        FROM workflow_runs r ${joinWorkflowEvent} ${joinWorkflowVersion}
        WHERE r.organization_id = ? AND r.id = ?`).bind(user.id, ...scope),
      db.prepare(`SELECT s.node_id AS nodeId, s.kind AS type, s.status, s.attempts, s.error_code AS errorCode,
          s.created_at AS createdAt, s.updated_at AS updatedAt, result.result_json AS result
        FROM workflow_steps s LEFT JOIN workflow_results result ON result.organization_id = s.organization_id
          AND result.run_id = s.run_id AND result.node_id = s.node_id
        WHERE s.organization_id = ? AND s.run_id = ? ORDER BY s.created_at, s.rowid LIMIT 12`).bind(...scope),
      db.prepare(`SELECT node_id AS nodeId, attempt, status, error_code AS errorCode, started_at AS startedAt, finished_at AS finishedAt
        FROM workflow_attempts WHERE organization_id = ? AND run_id = ? ORDER BY started_at, rowid LIMIT 36`).bind(...scope),
      db.prepare(`SELECT p.node_id AS nodeId, p.action_node AS actionNode, p.args_hash AS hash, p.expires_at AS expiresAt
        FROM workflow_approvals p JOIN workflow_runs r ON r.organization_id = p.organization_id AND r.id = p.run_id
        WHERE p.organization_id = ? AND p.run_id = ? AND p.status = 'pending' AND r.status = 'waiting_approval'
          AND r.current_node = p.node_id AND ? = 1 LIMIT 1`).bind(...scope, Number(role === 'owner' || role === 'admin')),
      db.prepare('SELECT agent_run_id AS id FROM workflow_agent_links WHERE organization_id = ? AND run_id = ? LIMIT 1').bind(...scope),
      db.prepare(`SELECT node_id AS nodeId, action, created_at AS createdAt FROM workflow_audit
        WHERE organization_id = ? AND run_id = ? ORDER BY created_at, rowid LIMIT 36`).bind(...scope),
    ]);
    const record = base?.results[0];
    if (!record) return authError(c, 404, 'NOT_FOUND', 'Run unavailable.');
    const { graphJson, canControl, ...run } = record;
    return c.json(workflowRunDetail.parse({
      run, graph: JSON.parse(String(graphJson)),
      steps: steps?.results.map(({ result, ...row }) => ({ ...row, result: result ? JSON.parse(String(result)) : null })) ?? [],
      attempts: attempts?.results ?? [], approval: approvals?.results[0] ?? null, agentRunId: agent?.results[0]?.id ?? null,
      canControl: canControl === 1, audit: audit?.results ?? [],
    }));
  });

  app.post('/runs/:id/advance', mutationOrigin, write, async (c) => {
    const id = workflowId.safeParse(c.req.param('id'));
    const { organization, user } = c.get('session');
    if (!id.success || !await workflowRunRecord(c.env.DB, organization.id, id.data)) {
      return authError(c, 404, 'NOT_FOUND', 'Run unavailable.');
    }
    const didWork = await runWorkflowQueue(c.env.DB, c.env, { organizationId: organization.id, id: id.data, userId: user.id });
    if (!didWork) return authError(c, 409, 'WORKFLOW_NOT_DUE', 'The run has no available step.');
    return c.json(await workflowRunRecord(c.env.DB, organization.id, id.data));
  });

  app.post('/runs/:id/cancel', mutationOrigin, write, async (c) => {
    const id = workflowId.safeParse(c.req.param('id'));
    const { organization, user } = c.get('session');
    if (!id.success || !await workflowRunRecord(c.env.DB, organization.id, id.data)) {
      return authError(c, 404, 'NOT_FOUND', 'Run unavailable.');
    }
    const db = c.env.DB;
    const token = crypto.randomUUID();
    const [cancelled] = await db.batch([
      db.prepare(`UPDATE workflow_runs AS r SET status = 'cancelled', error_code = 'CANCELLED', updated_at = unixepoch(),
        finished_at = unixepoch(), lease_token = NULL, lease_until = NULL, transition_token = ?
        WHERE r.organization_id = ? AND r.id = ? AND r.finished_at IS NULL AND ${controlCondition}
        RETURNING id`).bind(token, organization.id, id.data, user.id),
      db.prepare(`INSERT INTO workflow_audit (organization_id, run_id, node_id, actor_id, action, resource_id, created_at)
        SELECT organization_id, id, NULL, ?, 'run.cancelled', id, unixepoch() FROM workflow_runs
        WHERE organization_id = ? AND id = ? AND status = 'cancelled' AND transition_token = ?`)
        .bind(user.id, organization.id, id.data, token),
    ]);
    if (!cancelled?.results.length) return authError(c, 409, 'WORKFLOW_NOT_ACTIVE', 'The run cannot be cancelled.');
    return c.json(await workflowRunRecord(c.env.DB, organization.id, id.data));
  });

  app.post('/runs/:id/approve', mutationOrigin, approver, async (c) => {
    const id = workflowId.safeParse(c.req.param('id'));
    const payload = await readMutation(c);
    if (payload instanceof Response) return payload;
    const input = workflowApprovalInput.safeParse(payload.body);
    if (!id.success || !input.success) return authError(c, 400, 'VALIDATION_ERROR', 'Check the approval arguments.');
    const { organization, user } = c.get('session');
    const db = c.env.DB;
    if (!await workflowRunRecord(db, organization.id, id.data)) return authError(c, 404, 'NOT_FOUND', 'Run unavailable.');
    const token = crypto.randomUUID();
    const { hash, nodeId } = input.data;
    const [accepted] = await db.batch([
      db.prepare(`
        UPDATE workflow_approvals AS p SET status = 'approved', approved_by = ?, decision_token = ?
        WHERE p.organization_id = ? AND p.run_id = ? AND p.node_id = ? AND p.args_hash = ?
          AND p.status = 'pending' AND p.expires_at > unixepoch() AND EXISTS (
            SELECT 1 FROM workflow_runs r JOIN organization_members m ON m.organization_id = r.organization_id
            WHERE r.organization_id = p.organization_id AND r.id = p.run_id AND r.version = p.version
              AND r.status = 'waiting_approval' AND r.current_node = p.node_id AND r.expires_at > unixepoch()
              AND m.user_id = ? AND m.role IN ('owner','admin') AND ${mayWriteWorkflow} AND ${workflowActionAllowed('r', 'p.action_kind')}
          ) RETURNING node_id
      `).bind(user.id, token, organization.id, id.data, nodeId, hash, user.id),
      db.prepare(`
        INSERT INTO workflow_audit (organization_id, run_id, node_id, actor_id, action, resource_id, created_at)
        SELECT organization_id, run_id, node_id, approved_by, 'action.approved', action_node, unixepoch()
        FROM workflow_approvals WHERE organization_id = ? AND run_id = ? AND node_id = ? AND decision_token = ?
      `).bind(organization.id, id.data, nodeId, token),
      db.prepare(`
        UPDATE workflow_runs AS r SET status = 'queued', due_at = unixepoch(), updated_at = unixepoch()
        WHERE r.organization_id = ? AND r.id = ? AND r.status = 'waiting_approval' AND EXISTS (
          SELECT 1 FROM workflow_approvals p WHERE p.organization_id = r.organization_id AND p.run_id = r.id
            AND p.node_id = r.current_node AND p.decision_token = ?
        )
      `).bind(organization.id, id.data, token),
    ]);
    if (!accepted?.results.length) return authError(c, 409, 'APPROVAL_INVALID', 'Approval expired, changed or already used.');
    return c.json(await workflowRunRecord(db, organization.id, id.data));
  });

  app.get('/:id', read, async (c) => {
    const id = workflowId.safeParse(c.req.param('id'));
    const { organization } = c.get('session');
    const record = id.success ? await workflowRecord(c.env.DB, organization.id, id.data) : null;
    if (!record) return authError(c, 404, 'NOT_FOUND', 'Automation unavailable.');
    const { draftJson, blockedJson, publishedJson, activeJson, ...automation } = record;
    return c.json(workflowDetail.parse({
      automation, blocked: JSON.parse(blockedJson), draft: JSON.parse(draftJson),
      published: publishedJson ? JSON.parse(publishedJson) : null, active: activeJson ? JSON.parse(activeJson) : null,
    }));
  });

  app.patch('/:id/draft', mutationOrigin, owner, async (c) => {
    const id = workflowId.safeParse(c.req.param('id'));
    const payload = await readMutation(c);
    if (payload instanceof Response) return payload;
    const input = workflowDraftUpdate.safeParse(payload.body);
    if (!id.success || !input.success) return authError(c, 400, 'VALIDATION_ERROR', 'Check the graph and draft version.');
    const { organization, user } = c.get('session');
    const result = await c.env.DB.prepare(`
      UPDATE workflows AS w SET name = ?, draft_json = ?, revision = revision + 1, updated_at = unixepoch()
      WHERE w.organization_id = ? AND w.id = ? AND w.revision = ? AND w.archived_at IS NULL AND ${ownerCondition}
      RETURNING id, name, revision, published_version AS publishedVersion, active_version AS activeVersion,
        archived_at AS archivedAt, created_at AS createdAt, updated_at AS updatedAt
    `).bind(input.data.name, JSON.stringify(input.data.graph), organization.id, id.data, input.data.revision, user.id).first();
    if (!result) return authError(c, 409, 'VERSION_CONFLICT', 'The draft changed or is unavailable.');
    return c.json(workflowDefinition.parse(result));
  });

  app.post('/:id/publish', mutationOrigin, owner, async (c) => {
    const id = workflowId.safeParse(c.req.param('id'));
    const payload = await readMutation(c);
    if (payload instanceof Response) return payload;
    const input = workflowRevision.safeParse(payload.body);
    if (!id.success || !input.success) return authError(c, 400, 'VALIDATION_ERROR', 'Check the draft version.');
    const { organization, user } = c.get('session');
    const db = c.env.DB;
    const record = await workflowRecord(db, organization.id, id.data);
    if (!record) return authError(c, 404, 'NOT_FOUND', 'Automation unavailable.');
    if (record.revision !== input.data.revision || record.archivedAt) {
      return authError(c, 409, 'VERSION_CONFLICT', 'The draft changed or is archived.');
    }
    if ((record.publishedVersion ?? 0) >= workflowLimits.versions) return authError(c, 429, 'WORKFLOW_LIMIT', 'Version limit reached.');
    const graph = JSON.parse(record.draftJson) as WorkflowGraph;
    const issues = validateWorkflowGraph(graph);
    const entry = workflowEntry(graph);
    if (issues.length || !entry) return c.json({ error: { code: 'GRAPH_INVALID', message: 'Check the graph.' }, issues }, 422);
    const [, updated] = await db.batch([
      db.prepare(`
        INSERT INTO workflow_versions (organization_id, workflow_id, version, name, source_revision, graph_json, trigger_kind,
          manual_context, entry_node, published_by, created_at)
        SELECT w.organization_id, w.id, coalesce(w.published_version, 0) + 1, w.name, w.revision, w.draft_json, ?, ?, ?, ?, unixepoch()
        FROM workflows w WHERE w.organization_id = ? AND w.id = ? AND w.revision = ? AND w.archived_at IS NULL
          AND ${ownerCondition}
      `).bind(entry.config.source, entry.config.source === 'manual' ? entry.config.context : null, entry.id, user.id,
        organization.id, id.data, record.revision, user.id),
      db.prepare(`
        UPDATE workflows AS w SET revision = revision + 1, published_version = coalesce(published_version, 0) + 1, updated_at = unixepoch()
        WHERE w.organization_id = ? AND w.id = ? AND w.revision = ? AND EXISTS (
          SELECT 1 FROM workflow_versions v WHERE v.organization_id = w.organization_id AND v.workflow_id = w.id
            AND v.source_revision = w.revision AND v.version = coalesce(w.published_version, 0) + 1
        )
        RETURNING id, name, revision, published_version AS publishedVersion, active_version AS activeVersion,
          archived_at AS archivedAt, created_at AS createdAt, updated_at AS updatedAt
      `).bind(organization.id, id.data, record.revision),
    ]);
    if (!updated?.results.length) return authError(c, 409, 'VERSION_CONFLICT', 'The draft changed. Reload it.');
    return c.json(workflowDefinition.parse(updated.results[0]));
  });

  app.post('/:id/state', mutationOrigin, owner, async (c) => {
    const id = workflowId.safeParse(c.req.param('id'));
    const payload = await readMutation(c);
    if (payload instanceof Response) return payload;
    const input = workflowStateUpdate.safeParse(payload.body);
    if (!id.success || !input.success) return authError(c, 400, 'VALIDATION_ERROR', 'Check the requested state.');
    const { organization, user } = c.get('session');
    const { operation, revision } = input.data;
    const result = await c.env.DB.prepare(`
      UPDATE workflows AS w SET revision = revision + 1, updated_at = unixepoch(),
        active_version = CASE WHEN ? = 'activate' THEN published_version END,
        activated_by = CASE WHEN ? = 'activate' THEN ? END, archived_at = CASE WHEN ? = 'archive' THEN unixepoch() END
      WHERE w.organization_id = ? AND w.id = ? AND w.revision = ? AND w.archived_at IS NULL
        AND (? <> 'activate' OR (published_version IS NOT NULL AND (active_version IS NOT NULL OR
          (SELECT count(*) FROM workflows active WHERE active.organization_id = w.organization_id
            AND active.active_version IS NOT NULL) < ?))) AND ${ownerCondition}
      RETURNING id, name, revision, published_version AS publishedVersion, active_version AS activeVersion,
        archived_at AS archivedAt, created_at AS createdAt, updated_at AS updatedAt
    `).bind(operation, operation, user.id, operation, organization.id, id.data, revision, operation, workflowLimits.activeDefinitions, user.id).first();
    if (!result) {
      const current = await workflowRecord(c.env.DB, organization.id, id.data);
      if (!current) return authError(c, 404, 'NOT_FOUND', 'Automation unavailable.');
      if (current.revision === revision && !current.archivedAt && operation === 'activate') {
        if (!current.publishedVersion) return authError(c, 409, 'WORKFLOW_VERSION_UNAVAILABLE', 'Publish a valid graph first.');
        if (current.activeVersion === null) return authError(c, 429, 'WORKFLOW_LIMIT', 'Active automation limit reached.');
      }
      return authError(c, 409, 'VERSION_CONFLICT', 'The automation state changed.');
    }
    return c.json(workflowDefinition.parse(result));
  });

  app.patch('/:id/policy', mutationOrigin, owner, async (c) => {
    const id = workflowId.safeParse(c.req.param('id'));
    const payload = await readMutation(c);
    if (payload instanceof Response) return payload;
    const input = workflowPolicyInput.safeParse(payload.body);
    if (!id.success || !input.success) return authError(c, 400, 'VALIDATION_ERROR', 'Check the action restrictions.');
    const { organization, user } = c.get('session');
    const result = await c.env.DB.prepare(`
      UPDATE workflows AS w SET blocked_json = ?, revision = revision + 1, updated_at = unixepoch()
      WHERE w.organization_id = ? AND w.id = ? AND w.revision = ? AND w.archived_at IS NULL AND ${ownerCondition}
      RETURNING revision
    `).bind(JSON.stringify(input.data.blocked), organization.id, id.data, input.data.revision, user.id).first();
    if (!result) return authError(c, 409, 'VERSION_CONFLICT', 'The automation policy changed.');
    return c.json(workflowRevision.parse(result));
  });

  app.post('/:id/runs', mutationOrigin, write, async (c) => {
    const id = workflowId.safeParse(c.req.param('id'));
    const payload = await readMutation(c);
    if (payload instanceof Response) return payload;
    const key = readCreateKey(c);
    if (key instanceof Response) return key;
    const input = workflowStartInput.safeParse(payload.body);
    if (!id.success || !input.success) return authError(c, 400, 'VALIDATION_ERROR', 'Check the version and target.');
    const { organization, user } = c.get('session');
    const db = c.env.DB;
    const { target, version } = input.data;
    const sourceKey = `${user.id}:${key.key}`;
    const hash = await sha256Hex(JSON.stringify(input.data));
    const existing = () => db.prepare(`
      SELECT id, request_hash AS hash FROM workflow_events WHERE organization_id = ? AND workflow_id = ?
        AND source = 'manual' AND source_key = ?
    `).bind(organization.id, id.data, sourceKey);
    const prior = await existing().first<{ id: string; hash: string }>();
    if (prior) {
      if (prior.hash !== hash) return authError(c, 409, 'IDEMPOTENCY_CONFLICT', 'This key is already in use.');
      return c.json(await workflowRunRecord(db, organization.id, prior.id));
    }
    const record = await workflowRecord(db, organization.id, id.data);
    if (!record) return authError(c, 404, 'NOT_FOUND', 'Automation unavailable.');
    if (record.activeVersion !== version || !record.activeJson || !validVersion(JSON.parse(record.activeJson) as WorkflowGraph)) {
      return authError(c, 409, 'WORKFLOW_VERSION_UNAVAILABLE', 'Activate a valid published version.');
    }
    const runId = crypto.randomUUID();
    const [, found] = await db.batch<{ id: string; hash: string }>([
      db.prepare(`
        INSERT INTO workflow_events (id, organization_id, workflow_id, version, source, source_key, initiator_id,
          lead_id, lead_status, deal_id, deal_stage, deal_version, request_hash, created_at)
        SELECT ?, w.organization_id, w.id, v.version, 'manual', ?, actor.user_id, l.id, l.status, d.id, d.stage, d.version, ?, unixepoch()
        FROM workflows w JOIN workflow_versions v ON v.organization_id = w.organization_id AND v.workflow_id = w.id AND v.version = w.active_version
        JOIN organization_members actor ON actor.organization_id = w.organization_id AND actor.user_id = ?
        JOIN organization_members activator ON activator.organization_id = w.organization_id
          AND activator.user_id = w.activated_by AND activator.role = 'owner'
        LEFT JOIN leads l ON l.organization_id = w.organization_id AND l.id = ? AND l.status IN ('processed','review')
        LEFT JOIN deals d ON d.organization_id = w.organization_id AND d.id = coalesce(?, l.deal_id)
        WHERE w.organization_id = ? AND w.id = ? AND v.version = ? AND v.trigger_kind = 'manual' AND v.manual_context = ?
          AND actor.role IN ('owner','admin','manager') AND (? <> 'lead' OR l.id IS NOT NULL) AND (? <> 'deal' OR d.id IS NOT NULL)
          AND (${manualAdmission})
        ON CONFLICT (organization_id, workflow_id, source, source_key) DO NOTHING
      `).bind(runId, sourceKey, hash, user.id, target.type === 'lead' ? target.id : null, target.type === 'deal' ? target.id : null,
        organization.id, id.data, version, target.type, target.type, target.type),
      existing(),
    ]);
    const inserted = found?.results[0];
    if (!inserted) {
      const capacity = await db.prepare(`SELECT (${manualAdmission}) AS available
        FROM (SELECT ? AS organization_id) w`).bind(organization.id).first<{ available: number }>();
      if (capacity?.available === 0) {
        c.header('Retry-After', '60');
        return authError(c, 429, 'WORKFLOW_LIMIT', 'The workflow queue or run limit is full.');
      }
      return authError(c, 409, 'WORKFLOW_VERSION_UNAVAILABLE', 'The version or target is unavailable.');
    }
    if (inserted.hash !== hash) return authError(c, 409, 'IDEMPOTENCY_CONFLICT', 'This key is already in use.');
    return c.json(await workflowRunRecord(db, organization.id, inserted.id), inserted.id === runId ? 201 : 200);
  });

  return app;
}
