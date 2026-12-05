import type { WorkflowError, WorkflowIssue, WorkflowNodeType, WorkflowPort, WorkflowSource } from '../../../packages/shared/src/workflows'
import { ApiError, errorMessage } from './api'
import type { MessageKey, Translate } from './i18n'

export const workflowApi = '/api/workflows'
export const workflowPath = '/app/workflows'
export const nodeLabels = {
  start: 'wfStart', condition: 'wfCondition', agent: 'wfAgent', task: 'wfTask', stage: 'wfStage',
  wait: 'wfWait', approval: 'wfApproval', end: 'wfEnd',
} as const satisfies Record<WorkflowNodeType, MessageKey>
export const portLabels = { next: 'wfNext', yes: 'wfYes', no: 'wfNo' } as const satisfies Record<WorkflowPort, MessageKey>
export const sourceLabels = {
  manual: 'wfManual', lead_processed: 'wfLeadProcessed', deal_stage_changed: 'wfDealChanged',
} as const satisfies Record<WorkflowSource, MessageKey>
const statuses: Record<string, MessageKey> = {
  queued: 'wfQueued', running: 'wfRunning', delayed: 'wfDelayed', retry: 'wfRetry', waiting_approval: 'wfWaitingApproval',
  waiting_agent: 'wfWaitingAgent', completed: 'wfComplete', failed: 'wfFailed', quota_exceeded: 'wfQuota',
  cancelled: 'wfCancelled', interrupted: 'wfInterrupted', waiting: 'wfDelayed',
}
const diagnostic: Record<WorkflowError, MessageKey> = {
  CONFIGURATION: 'wfConfigError', VALIDATION: 'wfConfigError', PERMISSION_REVOKED: 'wfWriteDenied',
  VERSION_CONFLICT: 'wfVersionClash', TEMPORARY_D1: 'wfInfrastructure', OPERATION_LIMIT: 'wfBlockedByLimit',
  ADMISSION_LIMIT: 'wfBlockedByLimit', RUN_EXPIRED: 'wfExpired', APPROVAL_EXPIRED: 'wfApprovalInvalid',
  RESOURCE_MISSING: 'wfMissingResource', DEAL_CLOSED: 'wfDealClosed', AI_UNAVAILABLE: 'agentUnavailable', AI_PROTOCOL: 'wfAiError',
  AI_QUOTA: 'wfBlockedByLimit', AI_INCOMPLETE: 'wfAiError', AI_CANCELLED: 'wfAiError', AI_FAILED: 'wfAiError',
  OUTCOME_UNKNOWN: 'wfUnknownOutcome', ATTEMPTS_EXHAUSTED: 'wfInfrastructure', INTERNAL: 'requestFailed',
  WORKFLOW_DISABLED: 'wfCancelled', ACTION_DISABLED: 'wfWriteDenied', CANCELLED: 'wfCancelled',
}
const issueLabels: Partial<Record<WorkflowIssue['code'], MessageKey>> = {
  START_COUNT: 'wfIssueStart', END_MISSING: 'wfIssueEnd', EDGE_ENDPOINT: 'wfIssuePort', PORT_INVALID: 'wfIssuePort',
  PORT_DUPLICATE: 'wfIssuePort', PORT_MISSING: 'wfIssuePort', START_INCOMING: 'wfIssuePort', UNREACHABLE: 'wfIssueUnreachable',
  CYCLE: 'wfIssueCycle', LEAD_REQUIRED: 'wfIssueContext', DEAL_REQUIRED: 'wfIssueContext', AGENT_REQUIRED: 'wfIssueContext',
  APPROVAL_TARGET: 'wfIssueApproval', APPROVAL_REQUIRED: 'wfIssueApproval',
}

export const workflowStatusText = (status: string, t: Translate) => t(statuses[status] ?? 'wfQueued')
export const workflowDiagnostic = (code: WorkflowError, t: Translate) => t(diagnostic[code])
export const issueText = (issue: WorkflowIssue, t: Translate) => t(issueLabels[issue.code] ?? 'wfGraphIssue')

export function workflowRequestError(error: unknown): MessageKey {
  if (error instanceof ApiError) {
    if (error.code === 'WORKFLOW_LIMIT') return 'wfBlockedByLimit'
    if (error.code === 'WORKFLOW_NOT_DUE' || error.code === 'WORKFLOW_NOT_ACTIVE') return 'wfNotDue'
    if (error.code === 'WORKFLOW_VERSION_UNAVAILABLE') return 'wfVersionUnavailable'
    if (error.code === 'APPROVAL_INVALID') return 'wfApprovalInvalid'
    if (error.code === 'GRAPH_INVALID') return 'wfBad'
  }
  return errorMessage(error)
}
