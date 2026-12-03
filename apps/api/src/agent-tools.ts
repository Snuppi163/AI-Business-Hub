import {
  authorizeTool, toolActionSchema, toolRegistry, type ToolAction, type ToolId,
} from '../../../packages/agent-runtime/src/index.js';
import { fenceArgs, permissionFence, runFence, type AgentClaim, type RunContext } from './agent-store.js';
import { sha256Hex } from './auth.js';
import { normalizeSearch } from './crm-db.js';

export interface StoredAgentAction {
  id: string;
  tool: ToolId;
  argsJson: string;
  argsHash: string;
  status: 'pending' | 'approved';
  approvalUntil: number | null;
}

const approvalLeaseSeconds = 900;

// All effects and the trace inherit their tenant and lead from this transaction's authorization.
const applyingAction = `
  SELECT a.organization_id, a.run_id, r.lead_id
  FROM agent_actions a JOIN agent_runs r ON r.organization_id = a.organization_id AND r.id = a.run_id
  WHERE a.id = ? AND a.organization_id = ? AND a.run_id = ?
    AND a.status = 'applied' AND a.transition_token = ?
`;

type TransitionArgs = [actionId: string, organizationId: string, runId: string, transitionToken: string];

function saveStaticResult(db: D1Database, args: TransitionArgs, result: object) {
  return db.prepare(`
    UPDATE agent_actions SET result_json = ?, updated_at = unixepoch()
    WHERE id = ? AND organization_id = ? AND run_id = ? AND transition_token = ? AND status = 'applied'
    RETURNING result_json AS result
  `).bind(JSON.stringify(result), ...args);
}

function saveReadResult(db: D1Database, args: TransitionArgs, projection: string, joins = '') {
  return db.prepare(`
    UPDATE agent_actions
    SET result_json = (
      SELECT ${projection}
      FROM (${applyingAction}) effect
      JOIN leads l ON l.id = effect.lead_id AND l.organization_id = effect.organization_id
      ${joins}
    ), updated_at = unixepoch()
    WHERE id = ? AND organization_id = ? AND run_id = ? AND transition_token = ? AND status = 'applied'
    RETURNING result_json AS result
  `).bind(...args, ...args);
}

function planTool(db: D1Database, action: ToolAction, args: TransitionArgs) {
  switch (action.tool) {
    case 'get_lead':
      return {
        effects: [],
        trace: saveReadResult(db, args, `json_object(
          'status', l.status, 'hasMessage', json(CASE WHEN trim(l.message) <> '' THEN 'true' ELSE 'false' END)
        )`),
      };
    case 'get_linked_client':
      return {
        effects: [],
        trace: saveReadResult(db, args,
          "json_object('linked', json(CASE WHEN c.id IS NULL THEN 'false' ELSE 'true' END))",
          'LEFT JOIN clients c ON c.id = l.client_id AND c.organization_id = l.organization_id'),
      };
    case 'get_linked_deal':
      return {
        effects: [],
        trace: saveReadResult(db, args,
          "CASE WHEN d.id IS NULL THEN json_object('linked', json('false')) ELSE json_object('linked', json('true'), 'stage', d.stage) END",
          'LEFT JOIN deals d ON d.id = l.deal_id AND d.organization_id = l.organization_id'),
      };
    case 'classify_lead': {
      const result = toolRegistry.classify_lead.result.parse(action.args);
      return {
        effects: [db.prepare(`
          INSERT INTO agent_lead_outputs (organization_id, lead_id, run_id, category, priority, updated_at)
          SELECT organization_id, lead_id, run_id, ?, ?, unixepoch() FROM (${applyingAction}) WHERE 1
          ON CONFLICT (organization_id, run_id) DO UPDATE SET
            category = excluded.category, priority = excluded.priority, updated_at = excluded.updated_at
        `).bind(result.category, result.priority, ...args)],
        trace: saveStaticResult(db, args, result),
      };
    }
    case 'ensure_followup_task': {
      const { recommendation } = toolRegistry.ensure_followup_task.args.parse(action.args);
      return {
        effects: [
          db.prepare(`
            INSERT INTO agent_lead_outputs (organization_id, lead_id, run_id, recommendation, updated_at)
            SELECT organization_id, lead_id, run_id, ?, unixepoch() FROM (${applyingAction}) WHERE 1
            ON CONFLICT (organization_id, run_id) DO UPDATE SET
              recommendation = excluded.recommendation, updated_at = excluded.updated_at
          `).bind(recommendation, ...args),
          db.prepare(`
            UPDATE tasks AS t
            SET description = ?, search_text = search_text || char(10) || ?, version = version + 1, updated_at = unixepoch()
            WHERE t.origin = 'lead' AND trim(t.description) = '' AND t.status <> 'completed' AND EXISTS (
              SELECT 1 FROM (${applyingAction}) effect
              WHERE effect.organization_id = t.organization_id AND effect.lead_id = t.lead_id
            )
          `).bind(recommendation, normalizeSearch(recommendation), ...args),
        ],
        trace: saveStaticResult(db, args, toolRegistry.ensure_followup_task.result.parse({ taskExists: true, recommendationSaved: true })),
      };
    }
    case 'save_reply_draft': {
      const { draft } = toolRegistry.save_reply_draft.args.parse(action.args);
      return {
        effects: [db.prepare(`
          INSERT INTO agent_lead_outputs (organization_id, lead_id, run_id, reply_draft, updated_at)
          SELECT organization_id, lead_id, run_id, ?, unixepoch() FROM (${applyingAction}) WHERE 1
          ON CONFLICT (organization_id, run_id) DO UPDATE SET
            reply_draft = excluded.reply_draft, updated_at = excluded.updated_at
        `).bind(draft, ...args)],
        trace: saveStaticResult(db, args, toolRegistry.save_reply_draft.result.parse({ draftSaved: true })),
      };
    }
  }
}

export async function executeAgentAction(
  db: D1Database,
  claim: AgentClaim,
  context: RunContext,
  action: StoredAgentAction,
): Promise<boolean> {
  if (!context.allowed || !authorizeTool({
    tool: action.tool, role: context.role, allowedTools: context.config.tools,
    activeTools: context.current.tools, agentEnabled: context.current.enabled,
  })) return false;

  let rawArguments: unknown;
  try {
    rawArguments = JSON.parse(action.argsJson);
  } catch {
    return false;
  }
  const parsed = toolActionSchema.safeParse({ kind: 'tool', tool: action.tool, args: rawArguments });
  if (!parsed.success || JSON.stringify(parsed.data.args) !== action.argsJson || await sha256Hex(action.argsJson) !== action.argsHash) {
    return false;
  }

  const transition = crypto.randomUUID();
  const effectArgs: TransitionArgs = [action.id, claim.organizationId, claim.id, transition];
  const plan = planTool(db, parsed.data, effectArgs);
  const moderate = Number(toolRegistry[parsed.data.tool].risk === 'moderate');

  type ExecutionResult = { status?: 'applied' | 'waiting_approval'; result?: string | null; id?: string };
  const results = await db.batch<ExecutionResult>([
    db.prepare(`
      WITH eligible AS MATERIALIZED (
        SELECT a.id, a.status, ? = 1
          AND (json_extract(snapshot.config_json, '$.approvalRequired') = 1
            OR json_extract(current_version.config_json, '$.approvalRequired') = 1) AS needs_approval,
          (
            a.status = 'approved' AND a.approval_hash IS a.args_hash
            AND a.approval_until IS NOT NULL AND a.approval_until > unixepoch()
            AND EXISTS (SELECT 1 FROM organization_members approver
              WHERE approver.organization_id = r.organization_id AND approver.user_id = a.approved_by
                AND approver.role IN ('owner','admin'))
          ) AS valid_approval
        FROM agent_actions a
        JOIN agent_runs r ON r.organization_id = a.organization_id AND r.id = a.run_id
        JOIN agent_configs config ON config.organization_id = r.organization_id AND config.id = r.agent_id
        JOIN agent_versions snapshot ON snapshot.organization_id = r.organization_id AND snapshot.agent_id = r.agent_id
          AND snapshot.version = r.config_version
        JOIN agent_versions current_version ON current_version.organization_id = r.organization_id
          AND current_version.agent_id = r.agent_id AND current_version.version = config.version
        WHERE ${runFence} AND ${permissionFence} AND r.lead_id = ?
          AND a.id = ? AND a.status = ? AND a.step = r.step AND a.tool = ? AND a.args_hash = ? AND a.args_json = ?
          AND r.tools_used < json_extract(snapshot.config_json, '$.maxToolCalls')
          AND r.estimated_units <= json_extract(snapshot.config_json, '$.maxEstimatedUnits')
          AND r.step <= json_extract(snapshot.config_json, '$.maxSteps')
          AND EXISTS (SELECT 1 FROM json_each(snapshot.config_json, '$.tools') WHERE value = a.tool)
          AND EXISTS (SELECT 1 FROM json_each(current_version.config_json, '$.tools') WHERE value = a.tool)
          AND NOT EXISTS (SELECT 1 FROM agent_actions previous WHERE previous.organization_id = r.organization_id
            AND previous.run_id = r.id AND previous.tool = a.tool AND previous.status = 'applied')
          AND (a.tool <> 'ensure_followup_task' OR EXISTS (
            SELECT 1 FROM tasks t WHERE t.organization_id = r.organization_id AND t.lead_id = r.lead_id AND t.origin = 'lead'
          ))
      )
      UPDATE agent_actions
      SET status = CASE WHEN eligible.needs_approval AND eligible.status = 'pending' THEN 'waiting_approval' ELSE 'applied' END,
          approval_until = CASE WHEN eligible.needs_approval AND eligible.status = 'pending' THEN unixepoch() + ? ELSE approval_until END,
          transition_token = ?, updated_at = unixepoch()
      FROM eligible WHERE agent_actions.id = eligible.id
        AND (eligible.status = 'pending' OR eligible.valid_approval)
      RETURNING id, status
    `).bind(moderate, ...fenceArgs(claim), context.leadId, action.id, action.status, action.tool, action.argsHash,
      action.argsJson, approvalLeaseSeconds, transition),
    ...plan.effects,
    plan.trace,
    db.prepare(`
      UPDATE agent_runs
      SET status = CASE WHEN a.status = 'applied' THEN 'pending' ELSE 'waiting_approval' END,
          tools_used = tools_used + CASE WHEN a.status = 'applied' THEN 1 ELSE 0 END,
          due_at = unixepoch(), lease_token = NULL, lease_until = NULL, error_code = NULL, updated_at = unixepoch()
      FROM agent_actions a
      WHERE agent_runs.id = a.run_id AND agent_runs.organization_id = a.organization_id
        AND agent_runs.status = 'running' AND agent_runs.lease_token = ?
        AND a.id = ? AND a.organization_id = ? AND a.run_id = ? AND a.transition_token = ?
        AND (a.status = 'waiting_approval' OR (a.status = 'applied' AND a.result_json IS NOT NULL))
      RETURNING agent_runs.id
    `).bind(claim.token, ...effectArgs),
  ]);
  const status = results[0]?.results[0]?.status;
  const resumed = Boolean(results.at(-1)?.results.length);
  if (!status || !resumed) return false;
  if (status === 'waiting_approval') return true;

  const trace = results.at(-2)?.results[0]?.result;
  if (!trace || !toolRegistry[parsed.data.tool].result.safeParse(JSON.parse(trace)).success) {
    throw new Error('AGENT_TOOL_TRACE_INVALID');
  }
  return true;
}
