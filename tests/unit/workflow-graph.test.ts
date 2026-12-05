import { expect, test } from 'vitest';
import {
  evaluateWorkflowCondition, newWorkflowNode as node, simulateWorkflow, validateWorkflowGraph, workflowLimits,
  type WorkflowFacts, type WorkflowGraph, type WorkflowNode,
} from '../../packages/shared/src/workflows';

function chain(...nodes: WorkflowNode[]): WorkflowGraph {
  return { nodes, edges: nodes.slice(1).map((item, index) => ({ from: nodes[index]!.id, to: item.id, port: 'next' })) };
}
const trigger = (context: 'lead' | 'deal'): WorkflowNode => ({ ...node('start'), type: 'start', config: { source: 'manual', context } });
const facts: WorkflowFacts = { leadStatus: 'review', dealStage: null, agentOutcome: null };

test('validates a linear path and simulates waits without performing writes', () => {
  const graph = chain(node('start'), node('wait'), node('end'));
  expect(validateWorkflowGraph(graph)).toEqual([]);
  expect(simulateWorkflow(graph, facts).steps.map((step) => [step.type, step.effect])).toEqual([
    ['start', 'none'], ['wait', 'unverified'], ['end', 'none'],
  ]);
});

test('selects both exclusive branches from typed facts and records a missing operand', () => {
  const [start, yes, no] = [trigger('lead'), node('end'), node('end')];
  const check: WorkflowNode = { ...node('condition'), type: 'condition', config: { field: 'dealStage', operator: 'neq', value: 'proposal' } };
  const graph = chain(start, check);
  graph.nodes.push(yes, no);
  graph.edges.push({ from: check.id, port: 'yes', to: yes.id }, { from: check.id, port: 'no', to: no.id });
  expect(validateWorkflowGraph(graph)).toEqual([]);
  expect(simulateWorkflow(graph, { ...facts, dealStage: 'qualified' }).steps.at(-1)?.nodeId).toBe(yes.id);
  expect(simulateWorkflow(graph, { ...facts, dealStage: 'proposal' }).steps.at(-1)?.nodeId).toBe(no.id);
  expect(simulateWorkflow(graph, facts).steps.at(-1)?.nodeId).toBe(no.id);
  expect(evaluateWorkflowCondition(check.config, facts)).toEqual({ port: 'no', missing: true });
});

test('derives context from the trigger and does not accept a simulated deal without it', () => {
  const stop = node('end');
  const graph = chain(node('start'), node('condition'));
  graph.nodes.push(stop);
  const check = graph.nodes[1]!;
  graph.edges.push({ from: check.id, to: stop.id, port: 'yes' }, { from: check.id, to: stop.id, port: 'no' });
  expect(simulateWorkflow(graph, { ...facts, dealStage: 'proposal' }).steps[1]?.port).toBe('no');
});

test('rejects broken ports, unbound destinations, extra links and repeated IDs', () => {
  const [start, end] = [node('start'), node('end')];
  const issues = validateWorkflowGraph({ nodes: [start, end, end], edges: [
    { from: start.id, to: end.id, port: 'yes' }, { from: start.id, to: end.id, port: 'yes' },
    { from: end.id, to: node('wait').id, port: 'next' },
  ] });
  expect(issues).toEqual(expect.arrayContaining([
    { code: 'DUPLICATE_NODE', nodeId: end.id }, { code: 'PORT_INVALID', nodeId: start.id },
    { code: 'PORT_DUPLICATE', nodeId: start.id }, { code: 'EDGE_ENDPOINT', nodeId: end.id },
    { code: 'PORT_MISSING', nodeId: start.id },
  ]));
});

test('rejects cycles and unreachable nodes even with a declared finish', () => {
  const graph = chain(node('start'), node('wait'), node('wait'));
  graph.nodes.push(node('end'));
  graph.edges.push({ from: graph.nodes[2]!.id, to: graph.nodes[1]!.id, port: 'next' });
  expect(validateWorkflowGraph(graph)).toEqual(expect.arrayContaining([
    { code: 'CYCLE', nodeId: graph.nodes[1]!.id }, { code: 'UNREACHABLE', nodeId: graph.nodes[3]!.id },
  ]));
});

test('rejects wrong types, parameters that contain markup, expanded authority and oversized graphs', () => {
  const wait = { ...node('wait'), config: { seconds: '60' } };
  const task = { ...node('task'), config: { title: '<script>x</script>', description: '', priority: 'normal', organizationId: crypto.randomUUID() } };
  expect(validateWorkflowGraph({ nodes: [wait, task], edges: [] })).toEqual(expect.arrayContaining([
    { code: 'INVALID_SHAPE', nodeId: wait.id, field: 'config.seconds' }, { code: 'INVALID_SHAPE', nodeId: task.id, field: 'config.title' },
  ]));
  expect(validateWorkflowGraph({ nodes: Array.from({ length: workflowLimits.nodes + 1 }, () => node('end')), edges: [] })[0]?.code)
    .toBe('INVALID_SHAPE');
  const closed = { ...node('stage'), config: { stage: 'won' } };
  expect(validateWorkflowGraph({ nodes: [closed], edges: [] })).toContainEqual({ code: 'INVALID_SHAPE', nodeId: closed.id, field: 'config.stage' });
});

test('rejects agent nodes without a lead and outcome conditions with an unexecuted input branch', () => {
  expect(validateWorkflowGraph(chain(node('start'), node('agent'), node('end')))[0]?.code).toBe('LEAD_REQUIRED');
  const first = node('condition');
  const agent = node('agent');
  const join: WorkflowNode = { ...node('condition'), type: 'condition', config: { field: 'agentOutcome', operator: 'eq', value: 'completed' } };
  const end = node('end');
  const graph = chain(trigger('lead'), first);
  graph.nodes.push(agent, join, end);
  graph.edges.push({ from: first.id, port: 'yes', to: agent.id }, { from: first.id, port: 'no', to: join.id },
    { from: agent.id, port: 'next', to: join.id }, { from: join.id, port: 'yes', to: end.id }, { from: join.id, port: 'no', to: end.id });
  expect(validateWorkflowGraph(graph)).toEqual([{ code: 'AGENT_REQUIRED', nodeId: join.id }]);
});

test('a deal write requires approval on every path and approves one immediate target', () => {
  const first = node('condition');
  const approval = node('approval');
  const stage = node('stage');
  const end = node('end');
  const graph = chain(trigger('deal'), first);
  graph.nodes.push(approval, stage, end);
  graph.edges.push({ from: first.id, port: 'yes', to: approval.id }, { from: first.id, port: 'no', to: stage.id },
    { from: approval.id, port: 'next', to: stage.id }, { from: stage.id, port: 'next', to: end.id });
  expect(validateWorkflowGraph(graph)).toContainEqual({ code: 'APPROVAL_REQUIRED', nodeId: stage.id });
  expect(validateWorkflowGraph(chain(trigger('deal'), approval, stage, end))).toEqual([]);
  expect(validateWorkflowGraph(chain(trigger('deal'), approval, end))).toContainEqual({ code: 'APPROVAL_TARGET', nodeId: approval.id });
});
