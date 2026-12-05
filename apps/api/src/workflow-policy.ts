// Only internal SQL aliases are supplied. The event owns its tenant and initiator.
export function workflowAuthority(run: 'r' | 'parent') {
  return `EXISTS (
    SELECT 1 FROM workflow_events scope
    JOIN workflows w ON w.organization_id = scope.organization_id AND w.id = scope.workflow_id
    JOIN organization_members actor ON actor.organization_id = scope.organization_id AND actor.user_id = scope.initiator_id
    JOIN organization_members activator ON activator.organization_id = w.organization_id AND activator.user_id = w.activated_by
    WHERE scope.organization_id = ${run}.organization_id AND scope.id = ${run}.id
      AND w.archived_at IS NULL AND w.active_version IS NOT NULL AND activator.role = 'owner'
      AND (actor.role = 'owner' OR (scope.source = 'manual' AND actor.role IN ('admin','manager')))
  )`;
}

export const mayWriteWorkflow = workflowAuthority('r');

export function workflowActionAllowed(run: 'r' | 'parent', kind: string) {
  return `NOT EXISTS (SELECT 1 FROM workflows w CROSS JOIN json_each(w.blocked_json) blocked
    WHERE w.organization_id = ${run}.organization_id AND w.id = ${run}.workflow_id AND blocked.value = ${kind})`;
}

export const agentParentAuthority = `NOT EXISTS (
  SELECT 1 FROM workflow_agent_links link
  JOIN workflow_runs parent ON parent.organization_id = link.organization_id AND parent.id = link.run_id
  WHERE link.organization_id = r.organization_id AND link.agent_run_id = r.id AND link.owned = 1
    AND (parent.finished_at IS NOT NULL OR parent.expires_at <= unixepoch() OR NOT ${workflowAuthority('parent')}
      OR NOT ${workflowActionAllowed('parent', "'agent'")})
)`;
