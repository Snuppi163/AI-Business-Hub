import { z } from 'zod';
import { dealStageSchema } from './index';
import { plainText, taskPrioritySchema } from './intake';

export const workflowLimits = {
  nodes: 12, edges: 18, graphBytes: 12_000, depth: 12, waitSeconds: 3600, lifetime: 14_400,
  approvalSeconds: 900, leaseSeconds: 45, attempts: 3, agentPollSeconds: 60,
  definitions: 24, activeDefinitions: 4, versions: 40, activeOrganization: 8, activePlatform: 64,
  dailyRunsOrganization: 24, dailyRunsPlatform: 120, manualPerMinute: 4,
  dailyOperationsOrganization: 240, dailyOperationsPlatform: 1800,
  rejectedReceiptsOrganization: 8, rejectedReceiptsPlatform: 40,
} as const;

export const workflowId = z.uuid();
const version = z.int().positive();
const time = z.int().nonnegative();
export const workflowName = plainText(100);
export const workflowSources = ['manual', 'lead_processed', 'deal_stage_changed'] as const;
export const workflowSource = z.enum(workflowSources);
export const workflowContextKinds = ['none', 'lead', 'deal'] as const;
export const workflowContextKind = z.enum(workflowContextKinds);
export const workflowLeadStatus = z.enum(['processed', 'review']);
export const workflowAgentOutcome = z.enum(['completed', 'needs_info']);
export const workflowDealStages = ['new', 'qualified', 'proposal'] as const;
export const workflowDealStage = z.enum(workflowDealStages);
export const workflowTrigger = z.discriminatedUnion('source', [
  z.strictObject({ source: z.literal('manual'), context: workflowContextKind }),
  z.strictObject({ source: z.literal('lead_processed') }),
  z.strictObject({ source: z.literal('deal_stage_changed') }),
]);

const operator = z.enum(['eq', 'neq']);
export const workflowCondition = z.discriminatedUnion('field', [
  z.strictObject({ field: z.literal('hasDeal'), operator, value: z.boolean() }),
  z.strictObject({ field: z.literal('dealStage'), operator, value: dealStageSchema }),
  z.strictObject({ field: z.literal('leadStatus'), operator, value: workflowLeadStatus }),
  z.strictObject({ field: z.literal('agentOutcome'), operator, value: workflowAgentOutcome }),
]);

const point = z.number().min(-20_000).max(20_000);
const node = <T extends string, S extends z.ZodType>(type: T, config: S) => z.strictObject({
  id: workflowId, type: z.literal(type), position: z.strictObject({ x: point, y: point }), config,
});
const empty = z.strictObject({});
export const workflowNode = z.discriminatedUnion('type', [
  node('start', workflowTrigger),
  node('condition', workflowCondition),
  node('agent', empty),
  node('task', z.strictObject({ title: plainText(120), description: plainText(350, 0), priority: taskPrioritySchema })),
  node('stage', z.strictObject({ stage: workflowDealStage })),
  node('wait', z.strictObject({ seconds: z.int().min(1).max(workflowLimits.waitSeconds) })),
  node('approval', empty),
  node('end', empty),
]);
export const workflowNodeType = z.enum(['start', 'condition', 'agent', 'task', 'stage', 'wait', 'approval', 'end']);
export const workflowPort = z.enum(['next', 'yes', 'no']);
export const workflowEdge = z.strictObject({ from: workflowId, port: workflowPort, to: workflowId });
export const workflowGraph = z.strictObject({
  nodes: z.array(workflowNode).max(workflowLimits.nodes), edges: z.array(workflowEdge).max(workflowLimits.edges),
}).refine((value) => new TextEncoder().encode(JSON.stringify(value)).length <= workflowLimits.graphBytes, 'GRAPH_SIZE');

export type WorkflowGraph = z.infer<typeof workflowGraph>;
export type WorkflowNode = z.infer<typeof workflowNode>;
export type WorkflowNodeType = WorkflowNode['type'];
export type WorkflowEdge = z.infer<typeof workflowEdge>;
export type WorkflowPort = WorkflowEdge['port'];
export type WorkflowSource = z.infer<typeof workflowSource>;
export type WorkflowCondition = z.infer<typeof workflowCondition>;
export type WorkflowAgentOutcome = z.infer<typeof workflowAgentOutcome>;
export type WorkflowLeadStatus = z.infer<typeof workflowLeadStatus>;
export const workflowActiveStatuses = ['queued', 'running', 'delayed', 'retry', 'waiting_approval', 'waiting_agent'] as const;
export const workflowRunStatus = z.enum([...workflowActiveStatuses, 'completed', 'failed', 'quota_exceeded', 'cancelled']);
export type WorkflowRunStatus = z.infer<typeof workflowRunStatus>;
export const workflowNodeStatus = z.enum(['queued', 'running', 'delayed', 'retry', 'waiting_approval',
  'waiting_agent', 'completed', 'failed', 'quota_exceeded', 'cancelled']);
export const workflowAttemptStatus = z.enum(['running', 'waiting', 'completed', 'failed', 'interrupted', 'cancelled']);

export const workflowErrors = [
  'CONFIGURATION', 'VALIDATION', 'PERMISSION_REVOKED', 'VERSION_CONFLICT', 'TEMPORARY_D1', 'OPERATION_LIMIT',
  'ADMISSION_LIMIT', 'RUN_EXPIRED', 'APPROVAL_EXPIRED', 'RESOURCE_MISSING', 'DEAL_CLOSED', 'AI_UNAVAILABLE', 'AI_PROTOCOL',
  'AI_QUOTA', 'AI_INCOMPLETE', 'AI_CANCELLED', 'AI_FAILED', 'OUTCOME_UNKNOWN', 'ATTEMPTS_EXHAUSTED', 'INTERNAL',
  'WORKFLOW_DISABLED', 'ACTION_DISABLED', 'CANCELLED',
] as const;
export const workflowError = z.enum(workflowErrors);
export type WorkflowError = z.infer<typeof workflowError>;

export const workflowIssueCode = z.enum([
  'INVALID_SHAPE', 'DUPLICATE_NODE', 'START_COUNT', 'END_MISSING', 'EDGE_ENDPOINT', 'PORT_INVALID', 'PORT_DUPLICATE',
  'PORT_MISSING', 'START_INCOMING', 'CYCLE', 'UNREACHABLE', 'DEPTH_LIMIT', 'LEAD_REQUIRED', 'DEAL_REQUIRED',
  'AGENT_REQUIRED', 'AGENT_LIMIT', 'APPROVAL_TARGET', 'APPROVAL_REQUIRED',
]);
export const workflowIssue = z.strictObject({ code: workflowIssueCode, nodeId: workflowId.nullable(), field: z.string().max(60).optional() });
export type WorkflowIssue = z.infer<typeof workflowIssue>;

export const workflowDefinition = z.strictObject({
  id: workflowId, name: workflowName, revision: version, publishedVersion: version.nullable(),
  activeVersion: version.nullable(), archivedAt: time.nullable(), createdAt: time, updatedAt: time,
});
export const workflowDefinitionList = z.strictObject({ items: z.array(workflowDefinition), nextCursor: z.string().nullable() });
export const workflowEffectKind = z.enum(['task', 'stage', 'agent']);
export const workflowBlocked = z.array(workflowEffectKind).max(3).refine((values) => new Set(values).size === values.length);
export const workflowDetail = z.strictObject({ automation: workflowDefinition, blocked: workflowBlocked, draft: workflowGraph,
  published: workflowGraph.nullable(), active: workflowGraph.nullable() });
export const workflowDraftInput = z.strictObject({ name: workflowName, graph: workflowGraph });
export const workflowDraftUpdate = workflowDraftInput.extend({ revision: version });
export const workflowRevision = z.strictObject({ revision: version });
export const workflowPolicyInput = workflowRevision.extend({ blocked: workflowBlocked });
export const workflowStateUpdate = workflowRevision.extend({ operation: z.enum(['activate', 'disable', 'archive']) });
export const workflowTarget = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('none') }),
  z.strictObject({ type: z.literal('lead'), id: workflowId }),
  z.strictObject({ type: z.literal('deal'), id: workflowId }),
]);
export const workflowStartInput = z.strictObject({ version, target: workflowTarget });
export const workflowApprovalInput = z.strictObject({ nodeId: workflowId, hash: z.string().regex(/^[0-9a-f]{64}$/) });
export const workflowFacts = z.strictObject({
  leadStatus: workflowLeadStatus.nullable(), dealStage: dealStageSchema.nullable(), agentOutcome: workflowAgentOutcome.nullable(),
});
export type WorkflowFacts = z.infer<typeof workflowFacts>;
export const workflowSimulationInput = z.strictObject({ graph: workflowGraph, facts: workflowFacts });
export const workflowSimulationResult = z.strictObject({ steps: z.array(z.strictObject({
  nodeId: workflowId, type: workflowNodeType, port: workflowPort.nullable(), effect: z.enum(['none', 'would_write', 'unverified']),
})), issues: z.array(workflowIssue) });

export const workflowResult = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('start') }),
  z.strictObject({ kind: z.literal('condition'), port: z.enum(['yes', 'no']), missing: z.boolean() }),
  z.strictObject({ kind: z.literal('task'), taskId: workflowId }),
  z.strictObject({ kind: z.literal('stage'), stage: dealStageSchema, version, changed: z.boolean() }),
  z.strictObject({ kind: z.literal('agent'), agentRunId: workflowId, outcome: workflowAgentOutcome, estimatedUnits: time }),
  z.strictObject({ kind: z.literal('approval') }),
  z.strictObject({ kind: z.literal('wait') }),
  z.strictObject({ kind: z.literal('end') }),
]);
export type WorkflowResult = z.infer<typeof workflowResult>;
export const workflowRun = z.strictObject({
  id: workflowId, workflowId: workflowId, workflowName, version, source: workflowSource, status: workflowRunStatus,
  currentNode: workflowId, leadId: workflowId.nullable(), dealId: workflowId.nullable(), dealStage: dealStageSchema.nullable(),
  dealVersion: version.nullable(), agentOutcome: workflowAgentOutcome.nullable(), errorCode: workflowError.nullable(),
  dueAt: time, expiresAt: time, createdAt: time, updatedAt: time, finishedAt: time.nullable(),
});
export type WorkflowRun = z.infer<typeof workflowRun>;
export const workflowRunList = z.strictObject({ items: z.array(workflowRun), nextCursor: z.string().nullable() });
const workflowStep = z.strictObject({
  nodeId: workflowId, type: workflowNodeType, status: workflowNodeStatus, attempts: time,
  result: workflowResult.nullable(), errorCode: workflowError.nullable(), createdAt: time, updatedAt: time,
});
const workflowAttempt = z.strictObject({
  nodeId: workflowId, attempt: version, status: workflowAttemptStatus, errorCode: workflowError.nullable(),
  startedAt: time, finishedAt: time.nullable(),
});
export const workflowAuditAction = z.enum(['task.created', 'deal.stage_changed', 'action.approved', 'agent.enqueued', 'agent.reused', 'run.cancelled']);
export const workflowRunDetail = z.strictObject({
  run: workflowRun, graph: workflowGraph, steps: z.array(workflowStep), attempts: z.array(workflowAttempt),
  agentRunId: workflowId.nullable(), canControl: z.boolean(),
  audit: z.array(z.strictObject({ nodeId: workflowId.nullable(), action: workflowAuditAction, createdAt: time })).max(36),
  approval: z.strictObject({
    nodeId: workflowId, actionNode: workflowId, hash: z.string().length(64), expiresAt: time,
  }).nullable(),
});
export type WorkflowRunDetail = z.infer<typeof workflowRunDetail>;

export function newWorkflowNode(type: WorkflowNodeType, position = { x: 0, y: 0 }): WorkflowNode {
  const id = crypto.randomUUID();
  switch (type) {
    case 'start': return { id, type, position, config: { source: 'manual', context: 'none' } };
    case 'condition': return { id, type, position, config: { field: 'hasDeal', operator: 'eq', value: true } };
    case 'task': return { id, type, position, config: { title: '', description: '', priority: 'normal' } };
    case 'stage': return { id, type, position, config: { stage: 'qualified' } };
    case 'wait': return { id, type, position, config: { seconds: 60 } };
    default: return { id, type, position, config: {} };
  }
}

export const portsOf = (type: WorkflowNodeType): WorkflowPort[] =>
  type === 'end' ? [] : type === 'condition' ? ['yes', 'no'] : ['next'];

export function workflowEntry(graph: WorkflowGraph) {
  return graph.nodes.find((item): item is Extract<WorkflowNode, { type: 'start' }> => item.type === 'start');
}

export function evaluateWorkflowCondition(condition: WorkflowCondition, facts: WorkflowFacts) {
  const actual = condition.field === 'hasDeal' ? facts.dealStage !== null : facts[condition.field];
  const missing = actual === null;
  const matched = !missing && (condition.operator === 'eq' ? actual === condition.value : actual !== condition.value);
  return { port: matched ? 'yes' as const : 'no' as const, missing };
}

function shapeIssue(value: unknown, path: PropertyKey[]): WorkflowIssue {
  const input = value as { nodes?: { id?: unknown }[]; edges?: { from?: unknown }[] } | null;
  const index = typeof path[1] === 'number' ? path[1] : -1;
  const id = path[0] === 'nodes' ? input?.nodes?.[index]?.id : path[0] === 'edges' ? input?.edges?.[index]?.from : null;
  return { code: 'INVALID_SHAPE', nodeId: workflowId.safeParse(id).data ?? null, field: path.slice(2).join('.').slice(0, 60) };
}

export function validateWorkflowGraph(value: unknown): WorkflowIssue[] {
  const parsed = workflowGraph.safeParse(value);
  if (!parsed.success) return parsed.error.issues.slice(0, 16).map((issue) => shapeIssue(value, issue.path));
  const graph = parsed.data;
  const issues: WorkflowIssue[] = [];
  const report = (code: WorkflowIssue['code'], nodeId: string | null = null) => issues.push({ code, nodeId });
  const nodes = new Map<string, WorkflowNode>();
  const outgoing = new Map<string, WorkflowEdge[]>();
  const incoming = new Map<string, WorkflowEdge[]>();
  for (const item of graph.nodes) {
    if (nodes.has(item.id)) report('DUPLICATE_NODE', item.id);
    nodes.set(item.id, item);
  }
  const entry = workflowEntry(graph);
  if (!entry || graph.nodes.filter((item) => item.type === 'start').length !== 1) report('START_COUNT', entry?.id);
  if (!graph.nodes.some((item) => item.type === 'end')) report('END_MISSING');
  if (graph.nodes.filter((item) => item.type === 'agent').length > 1) report('AGENT_LIMIT');
  for (const edge of graph.edges) {
    const from = nodes.get(edge.from);
    const to = nodes.get(edge.to);
    if (!from || !to) { report('EDGE_ENDPOINT', from?.id ?? to?.id ?? null); continue; }
    if (to.type === 'start') report('START_INCOMING', to.id);
    if (!portsOf(from.type).includes(edge.port)) report('PORT_INVALID', edge.from);
    const edges = outgoing.get(edge.from) ?? [];
    if (edges.some((item) => item.port === edge.port)) report('PORT_DUPLICATE', edge.from);
    outgoing.set(edge.from, [...edges, edge]);
    incoming.set(edge.to, [...incoming.get(edge.to) ?? [], edge]);
  }
  for (const item of graph.nodes) {
    if (portsOf(item.type).some((port) => !outgoing.get(item.id)?.some((edge) => edge.port === port))) report('PORT_MISSING', item.id);
    if (item.type === 'approval' && !['stage', 'task'].includes(nodes.get(outgoing.get(item.id)?.[0]?.to ?? '')?.type ?? '')) {
      report('APPROVAL_TARGET', item.id);
    }
    if (item.type === 'task' || item.type === 'stage') {
      const inputs = incoming.get(item.id) ?? [];
      const approved = inputs.filter((edge) => nodes.get(edge.from)?.type === 'approval').length;
      if ((item.type === 'stage' || approved) && (approved !== 1 || inputs.length !== 1)) report('APPROVAL_REQUIRED', item.id);
    }
  }
  if (!entry || issues.length) return issues;

  const ordered: WorkflowNode[] = [];
  const seen = new Set<string>();
  const path = new Set<string>();
  const visit = (item: WorkflowNode) => {
    if (path.has(item.id)) { report('CYCLE', item.id); return; }
    if (seen.has(item.id)) return;
    path.add(item.id);
    for (const edge of outgoing.get(item.id) ?? []) visit(nodes.get(edge.to)!);
    path.delete(item.id);
    seen.add(item.id);
    ordered.push(item);
  };
  visit(entry);
  for (const item of graph.nodes) {
    if (!seen.has(item.id)) { report('UNREACHABLE', item.id); visit(item); }
  }
  if (issues.length) return issues;

  const lead = entry.config.source === 'lead_processed' || (entry.config.source === 'manual' && entry.config.context === 'lead');
  const deal = entry.config.source === 'deal_stage_changed' || (entry.config.source === 'manual' && entry.config.context !== 'none') || lead;
  const agentDone = new Set<string>();
  const depths = new Map<string, number>();
  for (const item of ordered.reverse()) {
    const parents = incoming.get(item.id) ?? [];
    const depth = 1 + Math.max(0, ...parents.map((parent) => depths.get(parent.from) ?? 0));
    if (depth > workflowLimits.depth) report('DEPTH_LIMIT', item.id);
    depths.set(item.id, depth);
    const hasAgent = parents.length > 0 && parents.every((parent) => agentDone.has(parent.from));
    if (item.type === 'agent' || hasAgent) agentDone.add(item.id);
    if (!lead && (item.type === 'agent' || (item.type === 'condition' && item.config.field === 'leadStatus'))) report('LEAD_REQUIRED', item.id);
    if (!deal && (item.type === 'stage' || (item.type === 'condition' && item.config.field === 'dealStage'))) report('DEAL_REQUIRED', item.id);
    if (item.type === 'condition' && item.config.field === 'agentOutcome' && !hasAgent) report('AGENT_REQUIRED', item.id);
  }
  return issues;
}

export function simulateWorkflow(graph: WorkflowGraph, facts: WorkflowFacts): z.infer<typeof workflowSimulationResult> {
  const issues = validateWorkflowGraph(graph);
  const steps: z.infer<typeof workflowSimulationResult>['steps'] = [];
  if (issues.length) return { issues, steps };
  const entry = workflowEntry(graph)!;
  const source = entry.config.source === 'manual' ? entry.config.context
    : entry.config.source === 'lead_processed' ? 'lead' : 'deal';
  const context = {
    leadStatus: source === 'lead' ? facts.leadStatus : null,
    dealStage: source === 'none' ? null : facts.dealStage,
    agentOutcome: null as WorkflowAgentOutcome | null,
  };
  let current: WorkflowNode | undefined = entry;
  while (current && steps.length < workflowLimits.nodes) {
    const port: WorkflowPort | null = current.type === 'end' ? null : current.type === 'condition' ? evaluateWorkflowCondition(current.config, context).port : 'next';
    const effect = current.type === 'agent' || current.type === 'approval' || current.type === 'wait'
      || (current.type === 'stage' && !workflowDealStage.safeParse(context.dealStage).success) ? 'unverified'
      : current.type === 'stage' || current.type === 'task' ? 'would_write' : 'none';
    if (current.type === 'stage' && effect === 'would_write') context.dealStage = current.config.stage;
    if (current.type === 'agent') context.agentOutcome = facts.agentOutcome;
    steps.push({ nodeId: current.id, type: current.type, port, effect });
    const id: string | undefined = graph.edges.find((edge) => edge.from === current?.id && edge.port === port)?.to;
    current = graph.nodes.find((item) => item.id === id);
  }
  return { issues, steps };
}
