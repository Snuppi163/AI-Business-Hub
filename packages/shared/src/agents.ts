import { z } from 'zod';

export const agentModel = '@cf/zai-org/glm-4.7-flash';
export const agentTools = ['get_lead', 'get_linked_client', 'get_linked_deal', 'classify_lead',
  'ensure_followup_task', 'save_reply_draft'] as const;
export const agentStatuses = ['pending', 'running', 'waiting_approval', 'completed', 'failed', 'cancelled', 'quota_exceeded'] as const;
export const agentToolSchema = z.enum(agentTools);
export const agentStatusSchema = z.enum(agentStatuses);
export const agentCategorySchema = z.enum(['sales', 'support', 'partnership', 'other', 'review']);
export const agentPrioritySchema = z.enum(['low', 'normal', 'high', 'urgent']);

const configFields = {
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(400),
  instructions: z.string().trim().max(1200),
  tools: z.array(agentToolSchema).min(1).max(6).refine((tools) => new Set(tools).size === tools.length),
  model: z.literal(agentModel),
  maxSteps: z.int().min(1).max(5),
  maxToolCalls: z.int().min(1).max(8),
  contextBytes: z.int().min(4096).max(12000),
  outputTokens: z.int().min(128).max(512),
  maxEstimatedUnits: z.int().min(80).max(700),
  approvalRequired: z.boolean(),
  enabled: z.boolean(),
  autoEnabled: z.boolean(),
};
export const agentConfigInputSchema = z.strictObject({ ...configFields, version: z.int().nonnegative() })
  .refine((value) => !value.autoEnabled || value.enabled);
export const agentConfigSchema = z.strictObject({ ...configFields, version: z.int().positive() });
export const agentSettingsSchema = z.strictObject({ available: z.boolean(), config: agentConfigSchema.nullable() });
export type AgentConfig = z.infer<typeof agentConfigSchema>;

const id = z.uuid();
const timestamp = z.int().nonnegative();
const number = z.int().nonnegative();
export const agentRunSchema = z.strictObject({
  id, leadId: id, configVersion: z.int().positive(),
  source: z.enum(['manual', 'automatic']),
  status: agentStatusSchema, step: number, toolsUsed: number, estimatedUnits: number,
  dueAt: timestamp, leaseUntil: timestamp.nullable(), errorCode: z.string().nullable(), result: z.string().nullable(),
  createdAt: timestamp, updatedAt: timestamp, finishedAt: timestamp.nullable(), retryOf: id.nullable(),
});
export const agentRunsSchema = z.strictObject({ items: z.array(agentRunSchema), nextCursor: z.string().nullable() });
export const agentMetricsSchema = z.strictObject({
  total: number, completed: number, failed: number, active: number,
  todayUnits: number, todayCalls: number, dailyLimit: number,
});
export const agentCallSchema = z.strictObject({
  id, step: number, attempt: number, estimatedUnits: number,
  status: z.enum(['reserved', 'completed', 'failed', 'interrupted']),
  errorCode: z.string().nullable(), createdAt: timestamp, finishedAt: timestamp.nullable(),
  inputTokens: number.nullable(), outputTokens: number.nullable(),
});
export const agentTraceActionSchema = z.strictObject({
  id, step: number, tool: agentToolSchema,
  status: z.enum(['pending', 'waiting_approval', 'approved', 'applied', 'rejected']),
  argsHash: z.string().length(64), approvalUntil: timestamp.nullable(), argsPreview: z.string().nullable(),
  result: z.record(z.string(), z.union([z.string(), z.boolean(), z.number(), z.null()])).nullable(),
  createdAt: timestamp,
});
export const agentOutputSchema = z.strictObject({
  category: agentCategorySchema.nullable(), priority: agentPrioritySchema.nullable(),
  recommendation: z.string().nullable(), replyDraft: z.string().nullable(),
});
export const agentRunDetailSchema = z.strictObject({
  run: agentRunSchema,
  canControl: z.boolean(),
  calls: z.array(agentCallSchema),
  actions: z.array(agentTraceActionSchema),
  output: agentOutputSchema.nullable(),
});
export const startAgentSchema = z.strictObject({ leadId: id });
export const approveAgentSchema = z.strictObject({ actionId: id, argsHash: z.string().regex(/^[0-9a-f]{64}$/) });
export type AgentRun = z.infer<typeof agentRunSchema>;
