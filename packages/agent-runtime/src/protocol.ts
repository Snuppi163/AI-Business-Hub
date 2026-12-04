import { z } from 'zod';
import { dealStageSchema, type Role } from '../../shared/src/index.js';
import { leadStatusSchema } from '../../shared/src/intake.js';
import { agentCategorySchema, agentPrioritySchema, agentTools, agentToolSchema } from '../../shared/src/agents.js';
import { InvalidAIOutputError, type OutputIssue } from './provider.js';

export const toolIds = agentTools;
export const toolIdSchema = agentToolSchema;
export type ToolId = z.infer<typeof toolIdSchema>;

export const leadCategorySchema = agentCategorySchema;
export const leadPrioritySchema = agentPrioritySchema;
export const classificationSchema = z.strictObject({
  category: leadCategorySchema,
  priority: leadPrioritySchema,
});

const noArguments = z.strictObject({});
const generatedText = (size: number) => z.string().trim().min(1).max(size).refine((value) => {
  if (value.includes('<') || value.includes('>')) return false;
  return !Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return (code < 32 && !['\n', '\r', '\t'].includes(character)) || code === 127;
  });
});
const unsupportedCommitments = [
  /https?:\/\//i,
  /[₽$€£]\s*\d|\d[\d ,.]{0,24}\s*(?:[₽$€£]|руб|usd|eur|доллар|процент|%)/iu,
  /гарантируем|обещаем|завтра|\b(?:guarantee|promise|tomorrow)\b/iu,
  /\d+\s*(?:рабочи[хй]\s+)?(?:дн(?:ей|я|ём)|час(?:а|ов)|недел[ьиь]|days?\b|hours?\b|weeks?\b)/iu,
];
const draftText = generatedText(1200).refine((value) => !unsupportedCommitments.some((pattern) => pattern.test(value)), {
  message: 'A reply draft cannot include unverified project commitments',
});

export const toolRegistry = {
  get_lead: {
    access: 'read',
    risk: 'low',
    description: 'Check the status of the current lead and whether a message was supplied.',
    args: noArguments,
    result: z.strictObject({
      status: leadStatusSchema,
      hasMessage: z.boolean(),
    }),
  },
  get_linked_client: {
    access: 'read',
    risk: 'low',
    description: 'Check whether the current lead is linked to a CRM contact.',
    args: noArguments,
    result: z.strictObject({ linked: z.boolean() }),
  },
  get_linked_deal: {
    access: 'read',
    risk: 'low',
    description: 'Read the stage of the deal linked to the current lead.',
    args: noArguments,
    result: z.discriminatedUnion('linked', [
      z.strictObject({ linked: z.literal(false) }),
      z.strictObject({ linked: z.literal(true), stage: dealStageSchema }),
    ]),
  },
  classify_lead: {
    access: 'write',
    risk: 'moderate',
    description: 'Save the suggested category and priority for the current lead.',
    args: classificationSchema,
    result: classificationSchema,
  },
  ensure_followup_task: {
    access: 'write',
    risk: 'moderate',
    description: 'Record a recommendation for the existing follow-up task.',
    args: z.strictObject({ recommendation: generatedText(700) }),
    result: z.strictObject({ taskExists: z.literal(true), recommendationSaved: z.boolean() }),
  },
  save_reply_draft: {
    access: 'write',
    risk: 'moderate',
    description: 'Save a plain-text reply draft for a human to review.',
    args: z.strictObject({ draft: draftText }),
    result: z.strictObject({ draftSaved: z.literal(true) }),
  },
} as const;

function toolAction<K extends ToolId>(tool: K) {
  return z.strictObject({
    kind: z.literal('tool'),
    tool: z.literal(tool),
    args: toolRegistry[tool].args,
  });
}

export const toolActionSchema = z.discriminatedUnion('tool', [
  toolAction('get_lead'),
  toolAction('get_linked_client'),
  toolAction('get_linked_deal'),
  toolAction('classify_lead'),
  toolAction('ensure_followup_task'),
  toolAction('save_reply_draft'),
]);

const completionActionSchema = z.strictObject({ kind: z.enum(['final', 'needs_info']), summary: generatedText(700) });
export const agentActionSchema = z.union([
  toolActionSchema,
  completionActionSchema,
]);

export type AgentAction = z.infer<typeof agentActionSchema>;
export type ToolAction = z.infer<typeof toolActionSchema>;

export class AgentProtocolError extends InvalidAIOutputError {
  constructor(issue: OutputIssue) {
    super(issue);
    this.name = 'AgentProtocolError';
  }
}

export function stepOutputSchema(tool: ToolId | null): Record<string, unknown> {
  const schema = z.toJSONSchema(tool ? toolAction(tool) : completionActionSchema, {
    target: 'draft-7', io: 'input',
  });
  delete schema.$schema;
  return schema;
}

export function parseAgentAction(content: string): AgentAction {
  if (content.length > 4096 || new TextEncoder().encode(content).length > 8192) {
    throw new AgentProtocolError('AI_OUTPUT_TOO_LARGE');
  }

  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    throw new AgentProtocolError('AI_OUTPUT_INVALID_JSON');
  }

  const action = agentActionSchema.safeParse(value);
  if (action.success) return action.data;
  const proposal = z.object({ kind: z.literal('tool'), tool: z.string(), args: z.unknown().optional() }).safeParse(value);
  if (proposal.success) {
    const tool = toolIdSchema.safeParse(proposal.data.tool);
    if (!tool.success) throw new AgentProtocolError('AI_OUTPUT_UNKNOWN_TOOL');
    if (!toolRegistry[tool.data].args.safeParse(proposal.data.args).success) throw new AgentProtocolError('AI_OUTPUT_ARGUMENTS');
  }
  throw new AgentProtocolError('AI_OUTPUT_ACTION_SCHEMA');
}

interface ToolPolicy {
  tool: ToolId;
  role: Role | null;
  allowedTools: readonly ToolId[];
  activeTools: readonly ToolId[];
  agentEnabled: boolean;
}

const readRoles: readonly Role[] = ['owner', 'admin', 'manager', 'support', 'analyst', 'viewer'];
const writeRoles: readonly Role[] = ['owner', 'admin', 'manager'];

// Intersect the run's immutable tool list with settings and principal privileges read now.
export function authorizeTool(input: ToolPolicy): boolean {
  if (!input.agentEnabled || !input.role || !input.allowedTools.includes(input.tool) || !input.activeTools.includes(input.tool)) {
    return false;
  }
  const roles = toolRegistry[input.tool].access === 'read' ? readRoles : writeRoles;
  return roles.includes(input.role);
}
