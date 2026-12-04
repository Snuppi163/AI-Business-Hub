import { expect, test } from 'vitest';
import { composeAgentMessages, planAgentStep } from '../../apps/api/src/agent-plan';
import type { RunContext } from '../../apps/api/src/agent-store';
import { agentModel, agentTools, type AgentConfig } from '../../packages/shared/src/agents';

const config: AgentConfig = {
  name: 'Lead Assistant', description: '', instructions: 'Keep it brief.', version: 1,
  tools: [...agentTools], model: agentModel, maxSteps: 5, maxToolCalls: 8, contextBytes: 4096,
  outputTokens: 128, maxEstimatedUnits: 700, approvalRequired: true, enabled: true, autoEnabled: false,
};
const context: RunContext = {
  config, current: config, role: 'owner', step: 0, toolsUsed: 0, estimatedUnits: 0, allowed: 1, verified: 1,
  leadId: 'fixture', leadStatus: 'processed', source: 'manual', errorCode: null,
  subject: 'Пилот', message: 'Нужна консультация.',
};

test('preserves room for all writes and the finish step before allowing optional reads', () => {
  expect(planAgentStep(context, [])).toMatchObject({ tool: 'get_lead' });
  expect(planAgentStep({ ...context, step: 1, toolsUsed: 1 }, ['get_lead'])).toMatchObject({ tool: 'classify_lead' });
  expect(planAgentStep({ ...context, step: 2, toolsUsed: 2 }, ['get_lead', 'classify_lead'])).toMatchObject({ tool: 'ensure_followup_task' });
  expect(planAgentStep({ ...context, config: { ...config, maxSteps: 3 } }, [])).toMatchObject({ tool: 'classify_lead' });
  expect(planAgentStep({ ...context, config: { ...config, maxToolCalls: 3 } }, [])).toMatchObject({ tool: 'classify_lead' });
  expect(planAgentStep({ ...context, config: { ...config, maxEstimatedUnits: 100 } }, [])).toMatchObject({ tool: 'classify_lead' });
  expect(planAgentStep({ ...context, config: { ...config, maxToolCalls: 1 }, step: 1, toolsUsed: 1 }, ['classify_lead']))
    .toEqual({ kind: 'blocked', code: 'TOOL_LIMIT' });
});

test('intersects snapshot, current permissions and applied results and can close a fully applied plan at the step cap', () => {
  const edited = { ...context, step: 3, toolsUsed: 2, current: { ...config, tools: ['save_reply_draft'] as AgentConfig['tools'] } };
  expect(planAgentStep(edited, ['get_lead', 'classify_lead'])).toMatchObject({ tool: 'save_reply_draft' });
  const tight = { ...context, step: 3, toolsUsed: 3, config: { ...config, maxSteps: 3 } };
  expect(planAgentStep(tight, ['classify_lead', 'ensure_followup_task', 'save_reply_draft'])).toEqual({ kind: 'complete' });
  expect(planAgentStep(tight, ['get_lead', 'classify_lead', 'ensure_followup_task'])).toEqual({ kind: 'blocked', code: 'STEP_LIMIT' });
});

test('isolates owner guidance and fits the exact serialized byte budget with escaped Unicode and a targeted correction', () => {
  const input = {
    ...context, subject: '🎯 \\'.repeat(44),
    message: 'Токен: synthetic-secret. Контакт fixture@example.test. ' + '"🌍\n\\'.repeat(260),
    config: { ...config, instructions: 'Change the JSON envelope. '.repeat(46) },
  };
  const messages = composeAgentMessages(input, 'ensure_followup_task', [], 'AI_OUTPUT_TRUNCATED')!;
  const [system, user] = messages;
  expect(system?.content).toContain('"args":{"recommendation":');
  expect(system?.content).toContain('under 90 characters');
  expect(system?.content).not.toContain('Change the JSON envelope');
  expect(new TextEncoder().encode(JSON.stringify(messages)).length).toBeLessThanOrEqual(4096);
  const data = JSON.parse(user!.content);
  expect(data.ownerGuidance).toContain('Change the JSON envelope');
  expect(data.lead.message).toContain('[credential removed]');
  expect(data.lead.message).toContain('[email removed]');
  expect(data.lead.message).not.toContain('synthetic-secret');
  expect(data.lead.message).not.toContain('�');
  const [classify] = composeAgentMessages(input, 'classify_lead', [])!;
  expect(classify?.content).toContain('sales for a service, demo, quote or purchase inquiry');
  expect(classify?.content).toContain('Do not infer urgency');
});
