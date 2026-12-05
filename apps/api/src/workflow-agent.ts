import { agentOutputSchema } from '../../../packages/shared/src/agents';
import { workflowLimits, type WorkflowError, type WorkflowNode, type WorkflowResult } from '../../../packages/shared/src/workflows';
import { isAIAvailable, type AgentBindings } from './agent-provider';
import { getAgentConfig, providerVerified } from './agent-store';
import { sha256Hex } from './auth';
import { applyWorkflowTransition, type WorkflowClaim, type WorkflowContext } from './workflow-store';

export async function workflowOperationId(runId: string, nodeId: string, kind: 'task' | 'agent') {
  const hash = await sha256Hex(`workflow:${runId}:${nodeId}:${kind}`);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

const relatedStates = "('pending','running','waiting_approval')";
const requiredAgentTools = ['classify_lead', 'ensure_followup_task', 'save_reply_draft'] as const;

type AgentNodeState = { waiting: true } | { error: WorkflowError } | { result: WorkflowResult };

export async function workflowAgent(
  db: D1Database, bindings: AgentBindings, claim: WorkflowClaim, context: WorkflowContext, node: WorkflowNode,
): Promise<AgentNodeState> {
  if (!context.leadId) return { error: 'RESOURCE_MISSING' };
  const linked = await db.prepare(`
    SELECT a.id, a.status, a.error_code AS errorCode, a.estimated_units AS estimatedUnits,
      o.category, o.priority, o.recommendation, o.reply_draft AS replyDraft
    FROM workflow_agent_links link
    JOIN agent_runs a ON a.organization_id = link.organization_id AND a.id = link.agent_run_id
    LEFT JOIN agent_lead_outputs o ON o.organization_id = a.organization_id AND o.run_id = a.id
    WHERE link.organization_id = ? AND link.run_id = ? AND link.node_id = ? AND a.lead_id = ?
  `).bind(claim.organizationId, claim.id, node.id, context.leadId).first<{
    id: string; status: string; errorCode: string | null; estimatedUnits: number;
    category: unknown; priority: unknown; recommendation: unknown; replyDraft: unknown;
  }>();
  if (linked?.status === 'completed') {
    const output = agentOutputSchema.safeParse({
      category: linked.category, priority: linked.priority, recommendation: linked.recommendation, replyDraft: linked.replyDraft,
    });
    if (!output.success || !output.data.category || !output.data.priority || !output.data.recommendation || !output.data.replyDraft) {
      return { error: 'AI_INCOMPLETE' };
    }
    return { result: {
      kind: 'agent', agentRunId: linked.id, estimatedUnits: linked.estimatedUnits,
      outcome: linked.errorCode === 'NEEDS_INFORMATION' || output.data.category === 'review' ? 'needs_info' : 'completed',
    } };
  }
  if (linked?.status === 'cancelled') return { error: 'AI_CANCELLED' };
  if (linked?.status === 'quota_exceeded') return { error: 'AI_QUOTA' };
  if (linked?.status === 'failed') {
    if (linked.errorCode === 'AI_RESULT_UNKNOWN') return { error: 'OUTCOME_UNKNOWN' };
    if (linked.errorCode === 'AI_INVALID_OUTPUT') return { error: 'AI_PROTOCOL' };
    if (linked.errorCode === 'AI_UNAVAILABLE') return { error: 'AI_UNAVAILABLE' };
    if (linked.errorCode === 'APPROVAL_EXPIRED') return { error: 'APPROVAL_EXPIRED' };
    return { error: 'AI_FAILED' };
  }

  if (!await isAIAvailable(db, claim.organizationId, bindings)) return { error: 'AI_UNAVAILABLE' };
  const config = linked ? null : await getAgentConfig(db, claim.organizationId);
  if (!linked && (!config?.enabled || !requiredAgentTools.every((tool) => config.tools.includes(tool)))) {
    return { error: 'AI_UNAVAILABLE' };
  }
  const agentId = await workflowOperationId(claim.id, node.id, 'agent');
  await applyWorkflowTransition(db, claim, node, {
    status: 'waiting_agent', delay: workflowLimits.agentPollSeconds,
    effects: linked ? undefined : (gate) => [
      // The standing automatic run owns its result. Observe it only for this lead and selected configuration.
      db.prepare(`
        INSERT INTO workflow_agent_links (organization_id, run_id, node_id, agent_run_id, owned)
        SELECT g.organization_id, g.id, g.current_node, ar.id, 0 FROM (${gate.sql}) g
        JOIN agent_runs ar ON ar.organization_id = g.organization_id AND ar.lead_id = g.lead_id
        JOIN agent_configs a ON a.organization_id = ar.organization_id AND a.id = ar.agent_id AND a.version = ar.config_version
        WHERE a.enabled = 1 AND ar.config_version = ? AND ${providerVerified} AND (
          ar.status IN ${relatedStates} OR (? = 'lead_processed' AND ar.created_at >= ? AND (
            ar.source = 'automatic' OR EXISTS (SELECT 1 FROM workflow_agent_links previous
              JOIN workflow_events event ON event.organization_id = previous.organization_id AND event.id = previous.run_id
              WHERE previous.organization_id = ar.organization_id AND previous.agent_run_id = ar.id
                AND previous.owned = 1 AND event.source = 'lead_processed')
          ))
        )
        ORDER BY ar.finished_at IS NULL DESC, ar.created_at DESC, ar.id LIMIT 1
        ON CONFLICT (organization_id, run_id, node_id) DO NOTHING
      `).bind(...gate.args, config?.version ?? null, context.source, context.createdAt),
      db.prepare(`
        INSERT INTO agent_runs (id, organization_id, agent_id, config_version, lead_id, initiator_id, source,
          status, due_at, request_key, created_at, updated_at)
        SELECT ?, g.organization_id, a.id, a.version, g.lead_id, g.initiator_id, 'manual',
          'pending', unixepoch(), ?, unixepoch(), unixepoch()
        FROM (${gate.sql}) g JOIN agent_configs a ON a.organization_id = g.organization_id
        JOIN leads l ON l.organization_id = g.organization_id AND l.id = g.lead_id
        WHERE a.enabled = 1 AND a.version = ? AND l.status IN ('processed','review') AND ${providerVerified}
          AND NOT EXISTS (SELECT 1 FROM workflow_agent_links wl WHERE wl.organization_id = g.organization_id
            AND wl.run_id = g.id AND wl.node_id = g.current_node)
          AND NOT EXISTS (SELECT 1 FROM agent_runs ar WHERE ar.organization_id = g.organization_id AND ar.status IN ${relatedStates})
      `).bind(agentId, agentId, ...gate.args, config?.version ?? null),
      db.prepare(`
        INSERT INTO workflow_agent_links (organization_id, run_id, node_id, agent_run_id, owned)
        SELECT g.organization_id, g.id, g.current_node, a.id, 1 FROM (${gate.sql}) g
        JOIN agent_runs a ON a.organization_id = g.organization_id AND a.id = ?
        WHERE a.lead_id = g.lead_id
        ON CONFLICT (organization_id, run_id, node_id) DO NOTHING
      `).bind(...gate.args, agentId),
      db.prepare(`
        INSERT INTO workflow_audit (organization_id, run_id, node_id, actor_id, action, resource_id, created_at)
        SELECT g.organization_id, g.id, g.current_node, g.initiator_id,
          CASE WHEN wl.owned = 1 THEN 'agent.enqueued' ELSE 'agent.reused' END, wl.agent_run_id, unixepoch()
        FROM (${gate.sql}) g JOIN workflow_agent_links wl ON wl.organization_id = g.organization_id
          AND wl.run_id = g.id AND wl.node_id = g.current_node
        ON CONFLICT (organization_id, run_id, node_id, action) DO NOTHING
      `).bind(...gate.args),
    ],
  });
  return { waiting: true };
}
