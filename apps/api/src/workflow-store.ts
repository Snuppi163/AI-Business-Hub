import {
  workflowLimits, type WorkflowError, type WorkflowNode, type WorkflowResult, type WorkflowRun,
  type WorkflowLeadStatus,
} from '../../../packages/shared/src/workflows';
import { utcDayStart } from './agent-store';
import { mayWriteWorkflow, workflowActionAllowed } from './workflow-policy';

export const workflowSummaryColumns = `w.id, w.name, w.revision, w.published_version AS publishedVersion,
  w.active_version AS activeVersion, w.archived_at AS archivedAt, w.created_at AS createdAt, w.updated_at AS updatedAt`;
export const workflowRunColumns = `r.id, r.workflow_id AS workflowId, v.name AS workflowName, r.version, e.source, r.status, r.current_node AS currentNode,
  e.lead_id AS leadId, e.deal_id AS dealId, r.deal_stage AS dealStage, r.deal_version AS dealVersion,
  r.agent_outcome AS agentOutcome, r.error_code AS errorCode, r.due_at AS dueAt, r.expires_at AS expiresAt,
  r.created_at AS createdAt, r.updated_at AS updatedAt, r.finished_at AS finishedAt`;
export const joinWorkflowEvent = `JOIN workflow_events e ON e.organization_id = r.organization_id AND e.id = r.id`;
export const joinWorkflowVersion = `JOIN workflow_versions v ON v.organization_id = r.organization_id
  AND v.workflow_id = r.workflow_id AND v.version = r.version`;


export type WorkflowClaim = { id: string; organizationId: string; token: string };
type WorkflowScope = { organizationId: string; id: string; userId: string };
type ClaimRow = Omit<WorkflowClaim, 'token'> & { token: string | null };

export async function claimWorkflow(db: D1Database, scope?: WorkflowScope) {
  const token = crypto.randomUUID();
  const scoped = scope ? `AND candidate.organization_id = ? AND candidate.id = ? AND EXISTS (
    SELECT 1 FROM organization_members m JOIN workflow_events e ON e.organization_id = m.organization_id
    WHERE e.organization_id = candidate.organization_id AND e.id = candidate.id AND m.user_id = ?
      AND (m.role IN ('owner','admin') OR (m.role = 'manager' AND e.initiator_id = m.user_id))
  )` : '';
  const args = scope ? [scope.organizationId, scope.id, scope.userId] : [];
  const [claimed] = await db.batch<ClaimRow>([
    db.prepare(`
      WITH chosen AS MATERIALIZED (
        SELECT candidate.id, candidate.organization_id FROM workflow_runs candidate
        LEFT JOIN workflow_turns t ON t.organization_id = candidate.organization_id
        WHERE candidate.finished_at IS NULL AND candidate.due_at <= unixepoch() ${scoped}
        ORDER BY coalesce(t.last_turn, 0), candidate.due_at, candidate.id LIMIT 1
      ), bounded AS MATERIALIZED (
        SELECT id, coalesce((SELECT operations FROM workflow_daily WHERE day_start = ${utcDayStart}
          AND scope_id = organization_id), 0) < ?
          AND coalesce((SELECT operations FROM workflow_daily WHERE day_start = ${utcDayStart}
            AND scope_id = '*'), 0) < ? AS allowed FROM chosen
      )
      UPDATE workflow_runs AS r SET status = CASE WHEN b.allowed THEN 'running' ELSE 'quota_exceeded' END,
        lease_token = CASE WHEN b.allowed THEN ? END, lease_until = CASE WHEN b.allowed THEN unixepoch() + ? END,
        due_at = unixepoch() + ?, transition_token = NULL,
        error_code = CASE WHEN b.allowed THEN r.error_code ELSE 'OPERATION_LIMIT' END,
        finished_at = CASE WHEN NOT b.allowed THEN unixepoch() END, updated_at = unixepoch()
      FROM bounded b WHERE r.id = b.id AND r.finished_at IS NULL AND r.due_at <= unixepoch()
      RETURNING id, organization_id AS organizationId, lease_token AS token
    `).bind(...args, workflowLimits.dailyOperationsOrganization, workflowLimits.dailyOperationsPlatform,
      token, workflowLimits.leaseSeconds, workflowLimits.leaseSeconds),
    db.prepare(`
      INSERT INTO workflow_turns (organization_id, last_turn)
      SELECT organization_id, 1 + coalesce((SELECT max(last_turn) FROM workflow_turns), 0)
      FROM workflow_runs WHERE lease_token = ?
      ON CONFLICT (organization_id) DO UPDATE SET last_turn = excluded.last_turn
    `).bind(token),
    db.prepare(`
      INSERT INTO workflow_daily (day_start, scope_id, operations)
      SELECT ${utcDayStart}, organization_id, 1 FROM workflow_runs WHERE lease_token = ?
      UNION ALL SELECT ${utcDayStart}, '*', 1 FROM workflow_runs WHERE lease_token = ?
      ON CONFLICT (day_start, scope_id) DO UPDATE SET operations = operations + 1
    `).bind(token, token),
  ]);
  return claimed?.results[0] ?? null;
}

export const workflowFence = `r.id = ? AND r.organization_id = ? AND r.status = 'running'
  AND r.lease_token = ? AND r.lease_until > unixepoch() AND r.transition_token IS NULL`;
export const claimArgs = (claim: WorkflowClaim) => [claim.id, claim.organizationId, claim.token] as const;
const effectFence = `${workflowFence} AND r.expires_at > unixepoch() AND ${mayWriteWorkflow}`;

export interface WorkflowContext extends WorkflowRun {
  graphJson: string;
  blockedJson: string;
  initiatorId: string;
  leadStatus: WorkflowLeadStatus | null;
  stepStatus: string | null;
  attempts: number | null;
  attemptLease: string | null;
  resumeAt: number | null;
  allowed: number;
  expired: number;
}

export function loadWorkflowContext(db: D1Database, claim: WorkflowClaim) {
  return db.prepare(`
    SELECT ${workflowRunColumns}, v.graph_json AS graphJson,
      (SELECT blocked_json FROM workflows w WHERE w.organization_id = r.organization_id AND w.id = r.workflow_id) AS blockedJson,
      e.initiator_id AS initiatorId, e.lead_status AS leadStatus,
      s.status AS stepStatus, s.attempts, s.attempt_lease AS attemptLease, s.resume_at AS resumeAt,
      ${mayWriteWorkflow} AS allowed, r.expires_at <= unixepoch() AS expired
    FROM workflow_runs r ${joinWorkflowEvent} ${joinWorkflowVersion}
    LEFT JOIN workflow_steps s ON s.organization_id = r.organization_id AND s.run_id = r.id AND s.node_id = r.current_node
    WHERE ${workflowFence}
  `).bind(...claimArgs(claim)).first<WorkflowContext>();
}

export async function beginWorkflowAttempt(db: D1Database, claim: WorkflowClaim, node: WorkflowNode) {
  const [opened] = await db.batch<{ attempts: number }>([
    db.prepare(`
      INSERT INTO workflow_steps (organization_id, run_id, node_id, kind, status, attempt_lease, created_at, updated_at)
      SELECT organization_id, id, current_node, ?, 'running', lease_token, unixepoch(), unixepoch()
      FROM workflow_runs r WHERE ${effectFence} AND r.current_node = ? AND ${workflowActionAllowed('r', '?')}
      ON CONFLICT (organization_id, run_id, node_id) DO UPDATE SET status = 'running',
        attempts = workflow_steps.attempts + 1, attempt_lease = excluded.attempt_lease,
        error_code = NULL, updated_at = unixepoch()
      WHERE workflow_steps.status IN ('running','retry') AND workflow_steps.attempt_lease <> excluded.attempt_lease
        AND workflow_steps.attempts < ?
      RETURNING attempts
    `).bind(node.type, ...claimArgs(claim), node.id, node.type, workflowLimits.attempts),
    db.prepare(`
      UPDATE workflow_attempts SET status = 'interrupted', finished_at = unixepoch()
      WHERE organization_id = ? AND run_id = ? AND node_id = ? AND status = 'running' AND EXISTS (
        SELECT 1 FROM workflow_steps s JOIN workflow_runs r ON r.organization_id = s.organization_id AND r.id = s.run_id
        WHERE s.organization_id = workflow_attempts.organization_id AND s.run_id = workflow_attempts.run_id
          AND s.node_id = workflow_attempts.node_id AND s.attempts > workflow_attempts.attempt AND s.attempt_lease = r.lease_token
          AND r.id = ? AND r.organization_id = ? AND r.lease_token = ? AND r.status = 'running'
      )
    `).bind(claim.organizationId, claim.id, node.id, ...claimArgs(claim)),
    db.prepare(`
      INSERT INTO workflow_attempts (organization_id, run_id, node_id, attempt, status, started_at)
      SELECT s.organization_id, s.run_id, s.node_id, s.attempts, 'running', unixepoch()
      FROM workflow_steps s JOIN workflow_runs r ON r.organization_id = s.organization_id AND r.id = s.run_id
      WHERE r.id = ? AND r.organization_id = ? AND r.lease_token = ? AND r.status = 'running'
        AND r.current_node = s.node_id AND s.attempt_lease = r.lease_token
      ON CONFLICT (organization_id, run_id, node_id, attempt) DO NOTHING
    `).bind(...claimArgs(claim)),
  ]);
  return opened?.results[0]?.attempts ?? null;
}

export function failWorkflow(db: D1Database, claim: WorkflowClaim, error: WorkflowError, quota = false) {
  return db.prepare(`
    UPDATE workflow_runs AS r SET status = ?, error_code = ?, lease_token = NULL, lease_until = NULL,
      finished_at = unixepoch(), updated_at = unixepoch()
    WHERE ${workflowFence}
  `).bind(quota ? 'quota_exceeded' : 'failed', error, ...claimArgs(claim)).run();
}

export type SqlArgs = (string | number | null)[];
export type EffectGate = { sql: string; args: SqlArgs };
type NodeTransition = {
  status: 'queued' | 'completed' | 'delayed' | 'retry' | 'waiting_approval' | 'waiting_agent';
  delay?: number;
  next?: string;
  result?: WorkflowResult;
  error?: WorkflowError;
  precondition?: EffectGate;
  effects?: (gate: EffectGate) => D1PreparedStatement[];
};

export async function applyWorkflowTransition(db: D1Database, claim: WorkflowClaim, node: WorkflowNode, operation: NodeTransition) {
  const token = crypto.randomUUID();
  const args = [claim.id, claim.organizationId, token];
  const source = `SELECT r.id, r.organization_id, r.version, r.expires_at, r.current_node, e.initiator_id,
    e.lead_id, e.deal_id FROM workflow_runs r ${joinWorkflowEvent}
    WHERE r.id = ? AND r.organization_id = ? AND r.transition_token = ? AND r.status = 'running'`;
  const gate = { sql: source, args };
  const guard = `EXISTS (${source})`;
  const nodeState = operation.result ? 'completed' : operation.status;
  const attemptState = operation.result ? 'completed' : operation.status === 'retry' ? 'failed' : 'waiting';
  const stage = operation.result?.kind === 'stage' ? operation.result : null;
  const agent = operation.result?.kind === 'agent' ? operation.result : null;
  const statements = [
    db.prepare(`
      UPDATE workflow_runs AS r SET transition_token = ?
      WHERE ${effectFence} AND current_node = ? AND ${workflowActionAllowed('r', '?')} ${operation.precondition ? `AND (${operation.precondition.sql})` : ''}
      RETURNING id
    `).bind(token, ...claimArgs(claim), node.id, node.type, ...(operation.precondition?.args ?? [])),
    ...(operation.effects?.(gate) ?? []),
    db.prepare(`
      UPDATE workflow_steps SET status = ?, error_code = ?, updated_at = unixepoch(),
        resume_at = CASE WHEN ? = 'delayed' THEN unixepoch() + ? ELSE resume_at END
      WHERE organization_id = ? AND run_id = ? AND node_id = ? AND ${guard}
    `).bind(nodeState, operation.error ?? null, operation.status, operation.delay ?? 0, claim.organizationId, claim.id, node.id, ...args),
    db.prepare(`
      UPDATE workflow_attempts SET status = ?, error_code = ?, finished_at = CASE WHEN ? <> 'waiting' THEN unixepoch() END
      WHERE organization_id = ? AND run_id = ? AND node_id = ? AND status IN ('running','waiting') AND ${guard}
    `).bind(attemptState, operation.error ?? null, attemptState, claim.organizationId, claim.id, node.id, ...args),
  ];
  if (operation.result) {
    statements.push(db.prepare(`
      INSERT INTO workflow_results (organization_id, run_id, node_id, result_json, created_at)
      SELECT organization_id, id, current_node, ?, unixepoch() FROM (${source})
    `).bind(JSON.stringify(operation.result), ...args));
  }
  statements.push(db.prepare(`
    UPDATE workflow_runs SET status = ?, current_node = coalesce(?, current_node),
      due_at = min(expires_at, unixepoch() + ?), error_code = ?,
      deal_stage = coalesce(?, deal_stage), deal_version = coalesce(?, deal_version), agent_outcome = coalesce(?, agent_outcome),
      finished_at = CASE WHEN ? = 'completed' THEN unixepoch() END, lease_token = NULL, lease_until = NULL, updated_at = unixepoch()
    WHERE id = ? AND organization_id = ? AND transition_token = ? AND status = 'running'
  `).bind(operation.status, operation.next ?? null, operation.delay ?? 0, operation.error ?? null,
    stage?.stage ?? null, stage?.version ?? null, agent?.outcome ?? null, operation.status, ...args));
  const [committed] = await db.batch(statements);
  return Boolean(committed?.results.length);
}
