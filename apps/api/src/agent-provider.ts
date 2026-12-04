import {
  AIProviderError, InvalidAIOutputError, parseAgentAction, supportedModel, WorkersAIProvider,
} from '../../../packages/agent-runtime/src';
import { organizationDailyUnits, platformDailyUnits, utcDayStart } from './agent-store';

export interface AgentBindings {
  AI?: Ai;
  AGENT_AI_ENABLED?: string;
}

export function agentProvider(bindings: AgentBindings) {
  return bindings.AGENT_AI_ENABLED === '1' && bindings.AI ? new WorkersAIProvider(bindings.AI) : null;
}

export async function isAIAvailable(db: D1Database, organizationId: string, bindings: AgentBindings) {
  if (!agentProvider(bindings)) return false;
  const verification = await db.prepare(`
    SELECT 1 FROM agent_provider_smokes WHERE organization_id = ? AND model = ?
      AND status = 'verified' AND created_at >= unixepoch() - 7 * 86400 LIMIT 1
  `).bind(organizationId, supportedModel).first();
  return Boolean(verification);
}

export async function verifyAgentProvider(db: D1Database, organizationId: string, userId: string, bindings: AgentBindings) {
  const provider = agentProvider(bindings);
  if (!provider) throw new AIProviderError('AI_UNAVAILABLE', false);
  const units = 15;
  const smokeId = crypto.randomUUID();
  const [first] = await db.batch<{ id: string }>([
    db.prepare(`
      INSERT INTO agent_provider_smokes (id, organization_id, actor_id, model, status, day_start, estimated_units, created_at)
      SELECT ?, ?, ?, ?, 'reserved', ${utcDayStart}, ?, unixepoch()
      WHERE EXISTS (SELECT 1 FROM organization_members WHERE organization_id = ? AND user_id = ? AND role = 'owner')
        AND NOT EXISTS (SELECT 1 FROM agent_provider_smokes WHERE organization_id = ? AND created_at > unixepoch() - 60)
        AND coalesce((SELECT estimated_units FROM agent_budget WHERE day_start = ${utcDayStart} AND scope = 'platform' AND scope_id = '*'), 0) + ? <= ?
        AND coalesce((SELECT estimated_units FROM agent_budget WHERE day_start = ${utcDayStart} AND scope = 'organization' AND scope_id = ?), 0) + ? <= ?
      RETURNING id
    `).bind(smokeId, organizationId, userId, supportedModel, units, organizationId, userId, organizationId,
      units, platformDailyUnits, organizationId, units, organizationDailyUnits),
    db.prepare(`
      INSERT INTO agent_budget (day_start, scope, scope_id, estimated_units, calls)
      SELECT day_start, 'platform', '*', estimated_units, 1 FROM agent_provider_smokes WHERE id = ?
      UNION ALL SELECT day_start, 'organization', organization_id, estimated_units, 1 FROM agent_provider_smokes WHERE id = ?
      ON CONFLICT (day_start, scope, scope_id) DO UPDATE SET
        estimated_units = agent_budget.estimated_units + excluded.estimated_units, calls = agent_budget.calls + 1
    `).bind(smokeId, smokeId),
  ]);
  if (!first?.results.length) throw new AIProviderError('AI_RATE_LIMIT', true, 60);

  try {
    const reply = await provider.run({
      model: supportedModel,
      maxOutputTokens: 128,
      messages: [{ role: 'system', content: 'Ответьте одним JSON-объектом: {"kind":"final","summary":"Готово"}. Только JSON.' }],
    });
    const checked = parseAgentAction(reply.content);
    if (checked.kind !== 'final' || checked.summary !== 'Готово') {
      throw new InvalidAIOutputError('AI_OUTPUT_UNEXPECTED_ACTION', reply.usage, false);
    }
  } catch (error) {
    await db.prepare("UPDATE agent_provider_smokes SET status = 'failed' WHERE id = ? AND status = 'reserved'").bind(smokeId).run();
    if (error instanceof InvalidAIOutputError) {
      console.warn({
        event: 'lead_assistant_smoke_invalid_output', issue: error.issue,
        inputTokens: error.usage?.inputTokens, outputTokens: error.usage?.outputTokens,
      });
    }
    if (error instanceof AIProviderError) throw error;
    throw new AIProviderError('AI_INVALID_OUTPUT', false);
  }
  const verified = await db.prepare(`
    UPDATE agent_provider_smokes SET status = 'verified' WHERE id = ? AND organization_id = ? AND status = 'reserved'
      AND EXISTS (SELECT 1 FROM organization_members WHERE organization_id = ? AND user_id = ? AND role = 'owner')
  `).bind(smokeId, organizationId, organizationId, userId).run();
  if (verified.meta.changes !== 1) throw new AIProviderError('AI_UNAVAILABLE', false);
}
