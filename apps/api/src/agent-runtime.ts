import {
  AIProviderError, InvalidAIOutputError, outputIssueSchema, parseAgentAction,
  type AgentAction, type AIProvider, type ProviderOutput, type ToolId,
} from '../../../packages/agent-runtime/src';
import { sha256Hex } from './auth';
import {
  claimAgentRun, completeAgentRun, enqueueAutomaticRun, expireAgentApprovals, fenceArgs, finishRun, loadRunContext,
  permissionFence, reserveAgentCall, runFence, type AgentClaim, type RunScope,
} from './agent-store';
import { executeAgentAction, type StoredAgentAction } from './agent-tools';
import { composeAgentMessages, estimateAgentUnits, planAgentStep } from './agent-plan';

async function saveCallFailure(db: D1Database, claim: AgentClaim,
  call: { id: string; step: number; attempt: number; tool: ToolId | null },
  error: AIProviderError, usage?: ProviderOutput['usage']) {
  const issue = error instanceof InvalidAIOutputError ? error.issue : undefined;
  const tokens = error instanceof InvalidAIOutputError ? error.usage ?? usage : usage;
  const requestedDelay = error.retryAfterSeconds ?? 20;
  const retry = error.retryable && call.attempt < 2 && requestedDelay <= 86_400;
  const delay = retry ? Math.max(10, requestedDelay) : 0;
  const status = retry ? 'pending' : error.code === 'AI_QUOTA_EXCEEDED' ? 'quota_exceeded' : 'failed';
  const transition = crypto.randomUUID();
  const [recorded] = await db.batch([
    db.prepare(`
      UPDATE agent_calls SET status = 'failed', error_code = ?, transition_token = ?, input_tokens = ?, output_tokens = ?,
        finished_at = unixepoch()
      WHERE id = ? AND organization_id = ? AND run_id = ? AND reservation_token = ? AND status = 'reserved'
        AND EXISTS (SELECT 1 FROM agent_runs r WHERE ${runFence} AND r.step + 1 = agent_calls.step)
    `).bind(issue ?? error.code, transition, tokens?.inputTokens ?? null, tokens?.outputTokens ?? null,
      call.id, claim.organizationId, claim.id, claim.token, ...fenceArgs(claim)),
    db.prepare(`
      UPDATE agent_runs SET status = ?, error_code = ?, due_at = unixepoch() + ?,
        finished_at = CASE WHEN ? = 0 THEN unixepoch() END, lease_token = NULL, lease_until = NULL, updated_at = unixepoch()
      WHERE id = ? AND organization_id = ? AND EXISTS (
        SELECT 1 FROM agent_calls WHERE id = ? AND transition_token = ? AND status = 'failed'
      )
    `).bind(status, error.code, delay, Number(retry), claim.id, claim.organizationId, call.id, transition),
  ]);
  if (issue && recorded?.meta.changes) {
    console.warn({
      event: 'lead_assistant_invalid_output', issue, step: call.step, attempt: call.attempt,
      expectedTool: call.tool, inputTokens: tokens?.inputTokens, outputTokens: tokens?.outputTokens, retryScheduled: retry,
    });
  }
}

async function saveAction(db: D1Database, claim: AgentClaim, callId: string, step: number, action: AgentAction,
  usage?: ProviderOutput['usage']) {
  const id = crypto.randomUUID();
  const transition = crypto.randomUUID();
  const args = action.kind === 'tool' ? JSON.stringify(action.args) : null;
  const hash = args === null ? null : await sha256Hex(args);
  const next = action.kind === 'tool' ? 'pending' : 'completed';
  // D1 executes the batch in one transaction. Later writes depend on the successful lease check,
  // including when the clock crosses the lease deadline before the batch commits.
  const statements = [
    db.prepare(`
      UPDATE agent_calls SET status = 'completed', transition_token = ?, input_tokens = ?, output_tokens = ?, finished_at = unixepoch()
      WHERE id = ? AND organization_id = ? AND run_id = ? AND reservation_token = ? AND status = 'reserved'
        AND EXISTS (SELECT 1 FROM agent_runs r WHERE ${runFence} AND ${permissionFence} AND r.step + 1 = agent_calls.step)
      RETURNING id
    `).bind(transition, usage?.inputTokens ?? null, usage?.outputTokens ?? null,
      callId, claim.organizationId, claim.id, claim.token, ...fenceArgs(claim)),
  ];
  if (action.kind === 'tool') {
    statements.push(db.prepare(`
      INSERT INTO agent_actions (id, organization_id, run_id, step, tool, args_json, args_hash, status, created_at, updated_at)
      SELECT ?, organization_id, run_id, step, ?, ?, ?, 'pending', unixepoch(), unixepoch()
      FROM agent_calls WHERE id = ? AND transition_token = ? AND status = 'completed'
    `).bind(id, action.tool, args, hash, callId, transition));
  }
  statements.push(db.prepare(`
    UPDATE agent_runs SET step = ?, status = ?, result = ?, error_code = ?,
      finished_at = CASE WHEN ? = 'completed' THEN unixepoch() END, due_at = unixepoch(),
      lease_token = NULL, lease_until = NULL, updated_at = unixepoch()
    WHERE id = ? AND organization_id = ? AND EXISTS (
      SELECT 1 FROM agent_calls WHERE id = ? AND transition_token = ? AND status = 'completed'
    )
  `).bind(step, next, action.kind === 'tool' ? null : action.summary,
    action.kind === 'needs_info' ? 'NEEDS_INFORMATION' : null, next, claim.id, claim.organizationId, callId, transition));
  const [recorded] = await db.batch(statements);
  return Boolean(recorded?.results.length);
}

async function attemptState(db: D1Database, claim: AgentClaim, step: number) {
  return db.prepare(`
    SELECT count(*) AS total,
      count(*) FILTER (WHERE status = 'reserved' AND reservation_token = ?) AS inFlight,
      count(*) FILTER (WHERE status IN ('reserved','interrupted') AND reservation_token <> ?) AS unknown,
      max(error_code) FILTER (WHERE attempt = 1 AND status = 'failed') AS firstError
    FROM agent_calls WHERE organization_id = ? AND run_id = ? AND step = ?
  `).bind(claim.token, claim.token, claim.organizationId, claim.id, step)
    .first<{ total: number; inFlight: number; unknown: number; firstError: string | null }>();
}

export async function processAgentClaim(db: D1Database, provider: AIProvider, claim: AgentClaim) {
  const context = await loadRunContext(db, claim);
  if (!context) return false;
  if (!context.allowed) {
    await finishRun(db, claim, 'failed', context.verified ? 'AGENT_PERMISSION_REVOKED' : 'AI_UNAVAILABLE');
    return true;
  }

  const action = await db.prepare(`
    SELECT id, tool, args_json AS argsJson, args_hash AS argsHash, status, approval_until AS approvalUntil
    FROM agent_actions WHERE organization_id = ? AND run_id = ? AND step = ? AND status IN ('pending','approved')
  `).bind(claim.organizationId, claim.id, context.step).first<StoredAgentAction>();
  if (action) {
    if (context.toolsUsed >= context.config.maxToolCalls) {
      await finishRun(db, claim, 'failed', 'TOOL_LIMIT');
      return true;
    }
    let accepted: boolean;
    try {
      accepted = await executeAgentAction(db, claim, context, action);
    } catch {
      await finishRun(db, claim, 'failed', 'TOOL_ERROR');
      return true;
    }
    if (!accepted) {
      const expired = action.status === 'approved' && action.approvalUntil !== null
        && action.approvalUntil <= Math.floor(Date.now() / 1000);
      await finishRun(db, claim, 'failed', expired ? 'APPROVAL_EXPIRED' : 'TOOL_DENIED');
    }
    return true;
  }
  const { results } = await db.prepare(`
    SELECT tool, result_json AS result FROM agent_actions
    WHERE organization_id = ? AND run_id = ? AND status = 'applied' ORDER BY step
  `).bind(claim.organizationId, claim.id).all<{ tool: ToolId; result: string | null }>();
  const applied = results.map((entry) => entry.tool);
  const plan = planAgentStep(context, applied);
  if (plan.kind === 'blocked') {
    await finishRun(db, claim, 'failed', plan.code);
    return true;
  }
  if (plan.kind === 'complete') {
    if (!await completeAgentRun(db, claim, context.current.version)) {
      await finishRun(db, claim, 'failed', 'AGENT_PERMISSION_REVOKED');
    }
    return true;
  }

  const nextStep = context.step + 1;
  const attempts = await attemptState(db, claim, nextStep);
  if (attempts?.inFlight) return false;
  if (attempts?.unknown) {
    await finishRun(db, claim, 'failed', 'AI_RESULT_UNKNOWN');
    return true;
  }
  const attempt = (attempts?.total ?? 0) + 1;
  if (attempt > 2) {
    await finishRun(db, claim, 'failed', 'AI_RETRIES_EXHAUSTED');
    return true;
  }

  const observations = results.map(({ tool, result }) => ({ tool, result: result ? JSON.parse(result) as unknown : null }));
  const messages = composeAgentMessages(context, plan.tool, observations, outputIssueSchema.safeParse(attempts?.firstError).data);
  if (!messages) {
    await finishRun(db, claim, 'failed', 'CONTEXT_LIMIT');
    return true;
  }
  const inputBytes = new TextEncoder().encode(JSON.stringify(messages)).length;
  const units = estimateAgentUnits(inputBytes, context.config.outputTokens);
  const callId = await reserveAgentCall(db, claim, { step: nextStep, attempt, units, maxUnits: context.config.maxEstimatedUnits });
  if (!callId) {
    if ((await attemptState(db, claim, nextStep))?.inFlight) return false;
    const stillAllowed = await loadRunContext(db, claim);
    if (stillAllowed && !stillAllowed.allowed) {
      await finishRun(db, claim, 'failed', stillAllowed.verified ? 'AGENT_PERMISSION_REVOKED' : 'AI_UNAVAILABLE');
    }
    else if (stillAllowed) await finishRun(db, claim, 'quota_exceeded', 'AI_BUDGET_EXHAUSTED');
    return true;
  }

  let parsed: AgentAction;
  let usage: ProviderOutput['usage'];
  try {
    const response = await provider.run({ model: context.config.model, messages, maxOutputTokens: context.config.outputTokens });
    usage = response.usage;
    const proposal = parseAgentAction(response.content);
    if (proposal.kind === 'tool' && applied.includes(proposal.tool)) {
      throw new InvalidAIOutputError('AI_OUTPUT_REPEATED_TOOL');
    }
    if (proposal.kind !== 'tool' && plan.hasPendingWrites) {
      throw new InvalidAIOutputError('AI_OUTPUT_EARLY_COMPLETION');
    }
    if ((proposal.kind === 'tool' ? proposal.tool : null) !== plan.tool) {
      throw new InvalidAIOutputError('AI_OUTPUT_UNEXPECTED_ACTION');
    }
    parsed = proposal;
  } catch (error) {
    const safeError = error instanceof AIProviderError ? error : new AIProviderError('AI_RESULT_UNKNOWN', false);
    await saveCallFailure(db, claim, { id: callId, step: nextStep, attempt, tool: plan.tool }, safeError, usage);
    return true;
  }
  // If cancellation, expiry or revocation happened during inference, the D1 fence discards the reply.
  if (!await saveAction(db, claim, callId, nextStep, parsed, usage)) {
    await finishRun(db, claim, 'failed', 'AGENT_PERMISSION_REVOKED');
  }
  return true;
}

export async function runAgentQueue(db: D1Database, provider: AIProvider, scope?: RunScope) {
  if (!scope) {
    await expireAgentApprovals(db);
    await enqueueAutomaticRun(db);
  }
  const claim = await claimAgentRun(db, scope);
  return claim ? processAgentClaim(db, provider, claim) : false;
}
