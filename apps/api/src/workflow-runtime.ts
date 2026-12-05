import {
  evaluateWorkflowCondition, validateWorkflowGraph, workflowBlocked, workflowDealStage, workflowGraph, workflowLimits, workflowResult,
  type WorkflowEdge, type WorkflowError, type WorkflowNode, type WorkflowPort, type WorkflowResult,
} from '../../../packages/shared/src/workflows';
import { sha256Hex } from './auth';
import type { AgentBindings } from './agent-provider';
import { workflowActionAllowed } from './workflow-policy';
import { normalizeSearch } from './crm-db';
import { workflowAgent, workflowOperationId } from './workflow-agent';
import {
  applyWorkflowTransition, beginWorkflowAttempt, claimWorkflow, failWorkflow, loadWorkflowContext,
  type EffectGate, type WorkflowClaim, type WorkflowContext,
} from './workflow-store';

export function workflowActionHash(context: WorkflowContext, action: WorkflowNode) {
  return sha256Hex(JSON.stringify({
    run: context.id, version: context.version, node: action.id, type: action.type, config: action.config,
    lead: context.leadId, deal: context.dealId, dealVersion: context.dealVersion,
  }));
}

function approvedAction(actionNode: string, hash: string): EffectGate {
  return {
    sql: `EXISTS (SELECT 1 FROM workflow_approvals p JOIN organization_members m
      ON m.organization_id = p.organization_id AND m.user_id = p.approved_by
      WHERE p.organization_id = r.organization_id AND p.run_id = r.id AND p.version = r.version
        AND p.action_node = ? AND p.args_hash = ? AND p.status = 'approved'
        AND p.expires_at > unixepoch() AND m.role IN ('owner','admin') AND ${workflowActionAllowed('r', 'p.action_kind')})`,
    args: [actionNode, hash],
  };
}

function consumeApproval(db: D1Database, actionNode: string, gate: EffectGate) {
  return db.prepare(`
    UPDATE workflow_approvals AS p SET status = 'consumed'
    WHERE p.action_node = ? AND p.status = 'approved' AND EXISTS (
      SELECT 1 FROM (${gate.sql}) g WHERE g.organization_id = p.organization_id AND g.id = p.run_id
    )
  `).bind(actionNode, ...gate.args);
}

function effectAudit(db: D1Database, gate: EffectGate, action: 'task.created' | 'deal.stage_changed', resource: string) {
  return db.prepare(`
    INSERT INTO workflow_audit (organization_id, run_id, node_id, actor_id, action, resource_id, created_at)
    SELECT organization_id, id, current_node, initiator_id, ?, ?, unixepoch() FROM (${gate.sql})
  `).bind(action, resource, ...gate.args);
}

type WriteNode = Extract<WorkflowNode, { type: 'stage' | 'task' }>;
async function performWrite(
  db: D1Database, claim: WorkflowClaim, context: WorkflowContext, node: WriteNode, next: string, requireApproval: boolean,
): Promise<boolean> {
  const approval = requireApproval ? approvedAction(node.id, await workflowActionHash(context, node)) : undefined;
  if (node.type === 'stage') {
    if (!context.dealId || context.dealVersion === null || context.dealStage === null) {
      await failWorkflow(db, claim, 'RESOURCE_MISSING');
      return true;
    }
    const { dealId, dealVersion, dealStage } = context;
    if (!workflowDealStage.safeParse(dealStage).success) {
      await failWorkflow(db, claim, 'DEAL_CLOSED');
      return true;
    }
    const changed = node.config.stage !== dealStage;
    const precondition = {
      sql: `${approval?.sql ?? '0'} AND EXISTS (
        SELECT 1 FROM deals d WHERE d.organization_id = r.organization_id AND d.id = ? AND d.version = ? AND d.stage = ?
      )`,
      args: [...approval?.args ?? [], dealId, dealVersion, dealStage],
    };
    const committed = await applyWorkflowTransition(db, claim, node, {
      status: 'queued', next, precondition,
      result: workflowResult.parse({ kind: 'stage', stage: node.config.stage, version: dealVersion + Number(changed), changed }),
      effects: (gate) => [
        consumeApproval(db, node.id, gate),
        ...changed ? [
          db.prepare(`
            UPDATE deals SET stage = ?, version = version + 1, updated_at = unixepoch()
            WHERE id = ? AND version = ? AND EXISTS (
              SELECT 1 FROM (${gate.sql}) g WHERE g.organization_id = deals.organization_id AND g.deal_id = deals.id
            )
          `).bind(node.config.stage, dealId, dealVersion, ...gate.args),
          effectAudit(db, gate, 'deal.stage_changed', dealId),
        ] : [],
      ],
    });
    if (committed) return true;
    const live = await loadWorkflowContext(db, claim);
    if (!live) return false;
    if (!live.allowed || live.expired) {
      await failWorkflow(db, claim, live.expired ? 'RUN_EXPIRED' : 'PERMISSION_REVOKED');
      return true;
    }
    const deal = await db.prepare('SELECT version FROM deals WHERE organization_id = ? AND id = ?')
      .bind(claim.organizationId, dealId).first<{ version: number }>();
    await failWorkflow(db, claim, deal?.version !== dealVersion ? 'VERSION_CONFLICT' : 'APPROVAL_EXPIRED');
    return true;
  }

  const taskId = await workflowOperationId(claim.id, node.id, 'task');
  const requestHash = await workflowActionHash(context, node);
  const taskGuard = approval && context.dealId ? {
    sql: `${approval.sql} AND EXISTS (SELECT 1 FROM deals d
      WHERE d.organization_id = r.organization_id AND d.id = ? AND d.version = r.deal_version)`,
    args: [...approval.args, context.dealId],
  } : approval;
  const committed = await applyWorkflowTransition(db, claim, node, {
    status: 'queued', next, precondition: taskGuard, result: workflowResult.parse({ kind: 'task', taskId }),
    effects: (gate) => [
      ...approval ? [consumeApproval(db, node.id, gate)] : [],
      db.prepare(`
        INSERT INTO tasks (id, organization_id, title, description, search_text, priority, client_id, lead_id, deal_id,
          origin, created_by, request_key, request_hash, created_at, updated_at)
        SELECT ?, g.organization_id, ?, ?, ?, ?, coalesce(d.client_id, l.client_id), g.lead_id, g.deal_id,
          'manual', g.initiator_id, ?, ?, unixepoch(), unixepoch()
        FROM (${gate.sql}) g LEFT JOIN leads l ON l.organization_id = g.organization_id AND l.id = g.lead_id
        LEFT JOIN deals d ON d.organization_id = g.organization_id AND d.id = g.deal_id
      `).bind(taskId, node.config.title, node.config.description,
        normalizeSearch(`${node.config.title}\n${node.config.description}`), node.config.priority, taskId, requestHash, ...gate.args),
      effectAudit(db, gate, 'task.created', taskId),
    ],
  });
  if (committed) return true;
  const deal = requireApproval && context.dealId ? await db.prepare(
    'SELECT version FROM deals WHERE organization_id = ? AND id = ?',
  ).bind(claim.organizationId, context.dealId).first<{ version: number }>() : null;
  const error = deal && deal.version !== context.dealVersion ? 'VERSION_CONFLICT'
    : requireApproval ? 'APPROVAL_EXPIRED' : 'INTERNAL';
  return settleDenied(db, claim, error);
}

async function settleDenied(db: D1Database, claim: WorkflowClaim, fallback: WorkflowError) {
  const live = await loadWorkflowContext(db, claim);
  if (!live) return false;
  if (live.expired || !live.allowed) {
    await failWorkflow(db, claim, live.expired ? 'RUN_EXPIRED' : 'PERMISSION_REVOKED');
  } else {
    await failWorkflow(db, claim, fallback);
  }
  return true;
}

async function waitForApproval(
  db: D1Database, claim: WorkflowClaim, context: WorkflowContext, node: WorkflowNode, action: WorkflowNode,
) {
  if (action.type === 'stage' && !workflowDealStage.safeParse(context.dealStage).success) {
    await failWorkflow(db, claim, context.dealId ? 'DEAL_CLOSED' : 'RESOURCE_MISSING');
    return true;
  }
  const hash = await workflowActionHash(context, action);
  const previous = await db.prepare(`SELECT status FROM workflow_approvals
    WHERE organization_id = ? AND run_id = ? AND node_id = ?`)
    .bind(claim.organizationId, claim.id, node.id).first<{ status: string }>();
  if (previous) {
    const advanced = await applyWorkflowTransition(db, claim, node, {
      status: 'queued', next: action.id, result: { kind: 'approval' }, precondition: approvedAction(action.id, hash),
    });
    return advanced || settleDenied(db, claim, 'APPROVAL_EXPIRED');
  }
  return applyWorkflowTransition(db, claim, node, {
    status: 'waiting_approval', delay: workflowLimits.approvalSeconds,
    precondition: { sql: workflowActionAllowed('r', '?'), args: [action.type] },
    effects: (gate) => [
      db.prepare(`
        INSERT INTO workflow_approvals (organization_id, run_id, version, node_id, action_node, action_kind, args_hash, status, expires_at, created_at)
        SELECT organization_id, id, version, current_node, ?, ?, ?, 'pending', min(expires_at, unixepoch() + ?), unixepoch()
        FROM (${gate.sql})
      `).bind(action.id, action.type, hash, workflowLimits.approvalSeconds, ...gate.args),
    ],
  });
}

const temporary = (error: unknown) => error instanceof Error && /D1 DB is overloaded|SQLITE_BUSY|database is locked|D1.*timed out|D1_ERROR.*network/i.test(error.message);
const quota = (error: unknown) => error instanceof Error && /D1.s free tier daily row|maximum account storage limit|Exceeded maximum DB size/.test(error.message);

export async function processWorkflowClaim(db: D1Database, bindings: AgentBindings, claim: WorkflowClaim) {
  const context = await loadWorkflowContext(db, claim);
  if (!context) return false;
  if (!context.allowed || context.expired) {
    await failWorkflow(db, claim, context.expired ? 'RUN_EXPIRED' : 'PERMISSION_REVOKED');
    return true;
  }
  let parsed: ReturnType<typeof workflowGraph.safeParse>;
  try {
    parsed = workflowGraph.safeParse(JSON.parse(context.graphJson));
  } catch {
    await failWorkflow(db, claim, 'CONFIGURATION');
    return true;
  }
  const node = parsed.data?.nodes.find((item) => item.id === context.currentNode);
  if (!parsed.success || !node || validateWorkflowGraph(parsed.data).length) {
    await failWorkflow(db, claim, 'CONFIGURATION');
    return true;
  }
  const blocked = workflowBlocked.parse(JSON.parse(context.blockedJson));
  const protectedAction = node.type === 'approval'
    ? parsed.data.nodes.find((item) => item.id === parsed.data.edges.find((edge) => edge.from === node.id)?.to)?.type
    : node.type;
  if (blocked.some((kind) => kind === protectedAction)) {
    await failWorkflow(db, claim, 'ACTION_DISABLED');
    return true;
  }
  let attempts = context.attempts ?? 0;
  try {
    if (!context.stepStatus || ['running', 'retry'].includes(context.stepStatus)) {
      if (context.attemptLease === claim.token) return false;
      if (attempts >= workflowLimits.attempts) {
        await failWorkflow(db, claim, 'ATTEMPTS_EXHAUSTED');
        return true;
      }
      const opened = await beginWorkflowAttempt(db, claim, node);
      if (!opened) return false;
      attempts = opened;
    }
    const graph = parsed.data;
    const next = graph.edges.find((edge) => edge.from === node.id && edge.port === 'next')?.to;
    if (node.type === 'task' || node.type === 'stage') {
      const previous = graph.edges.find((edge) => edge.to === node.id);
      const approved = graph.nodes.some((item) => item.id === previous?.from && item.type === 'approval');
      return await performWrite(db, claim, context, node, next!, approved);
    }
    if (node.type === 'wait' && context.resumeAt === null) {
      return await applyWorkflowTransition(db, claim, node, { status: 'delayed', delay: node.config.seconds });
    }
    if (node.type === 'approval') {
      return await waitForApproval(db, claim, context, node, graph.nodes.find((item) => item.id === next)!);
    }
    if (node.type === 'agent') {
      const state = await workflowAgent(db, bindings, claim, context, node);
      if ('waiting' in state) return true;
      if ('error' in state) {
        await failWorkflow(db, claim, state.error, state.error === 'AI_QUOTA');
        return true;
      }
      return await applyWorkflowTransition(db, claim, node, { status: 'queued', next, result: state.result });
    }
    if (node.type === 'end') return await applyWorkflowTransition(db, claim, node, { status: 'completed', result: { kind: 'end' } });
    const result = node.type === 'condition'
      ? { kind: 'condition' as const, ...evaluateWorkflowCondition(node.config, context) }
      : { kind: node.type } satisfies WorkflowResult;
    const port: WorkflowPort = result.kind === 'condition' ? result.port : 'next';
    const follow = graph.edges.find((edge: WorkflowEdge) => edge.from === node.id && edge.port === port);
    return await applyWorkflowTransition(db, claim, node, {
      status: 'queued', next: follow!.to, result: workflowResult.parse(result),
    });
  } catch (error) {
    const live = await loadWorkflowContext(db, claim);
    if (!live) return false;
    const retry = temporary(error) && Boolean(live.attempts) && attempts < workflowLimits.attempts;
    const code: WorkflowError = quota(error) ? 'OPERATION_LIMIT' : temporary(error) ? 'TEMPORARY_D1' : 'INTERNAL';
    console.warn({ event: 'workflow_node_failed', kind: node.type, code, retry, attempt: attempts });
    if (retry) {
      const delay = 30 * 2 ** Math.max(0, attempts - 1) + Math.floor(Math.random() * 20);
      await applyWorkflowTransition(db, claim, node, { status: 'retry', error: code, delay });
    } else {
      await failWorkflow(db, claim, code, code === 'OPERATION_LIMIT');
    }
    return true;
  }
}

export async function runWorkflowQueue(db: D1Database, bindings: AgentBindings, scope?: { organizationId: string; id: string; userId: string }) {
  const claim = await claimWorkflow(db, scope);
  if (!claim) return false;
  if (!claim.token) return true;
  await processWorkflowClaim(db, bindings, { ...claim, token: claim.token });
  return true;
}
