import { workflowGraph, workflowNode } from '../../packages/shared/src/workflows';
import { processWorkflowClaim } from '../../apps/api/src/workflow-runtime';
import { applyWorkflowTransition, beginWorkflowAttempt, claimWorkflow, loadWorkflowContext, type WorkflowClaim } from '../../apps/api/src/workflow-store';
import worker, { fixtureAgentBinding } from './agent-worker';

type Env = Parameters<typeof worker.scheduled>[1];
export default {
  ...worker,
  async fetch(request: Request, bindings: Env, ctx: ExecutionContext) {
    const path = new URL(request.url).pathname;
    if (request.method === 'POST' && path === '/__workflow/claim') {
      const scope = await request.json<{ organizationId: string; id: string; userId: string }>();
      return Response.json(await claimWorkflow(bindings.DB, scope));
    }
    if (request.method === 'POST' && path === '/__workflow/process') {
      const claim = await request.json<WorkflowClaim>();
      const ai = request.headers.get('X-Workflow-Fixture-AI') === 'missing' ? {} : { AI: fixtureAgentBinding, AGENT_AI_ENABLED: '1' };
      return Response.json(await processWorkflowClaim(bindings.DB, ai, claim));
    }
    if (request.method === 'POST' && path === '/__workflow/begin') {
      const claim = await request.json<WorkflowClaim>();
      const context = await loadWorkflowContext(bindings.DB, claim);
      const node = context && workflowGraph.parse(JSON.parse(context.graphJson)).nodes.find((item) => item.id === context.currentNode);
      return Response.json(node ? await beginWorkflowAttempt(bindings.DB, claim, node) : null);
    }
    if (request.method === 'POST' && path === '/__workflow/write') {
      const { claim, node, next } = await request.json<{ claim: WorkflowClaim; node: unknown; next: string }>();
      // Submit a previously prepared write directly to the production transition batch without reloading the context.
      return Response.json(await applyWorkflowTransition(bindings.DB, claim, workflowNode.parse(node), {
        status: 'queued', next, result: { kind: 'task', taskId: crypto.randomUUID() },
      }));
    }
    return worker.fetch(request, bindings, ctx);
  },
};
