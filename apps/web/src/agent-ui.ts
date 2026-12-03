import { ApiError, errorMessage } from './api'
import type { MessageKey, Translate } from './i18n'

export const agentStatusLabels = {
  pending: 'agentPending',
  running: 'agentRunning',
  waiting_approval: 'agentWaitingApproval',
  completed: 'agentCompleted',
  failed: 'agentFailed',
  cancelled: 'agentCancelled',
  quota_exceeded: 'agentQuotaExceeded',
} as const satisfies Record<string, MessageKey>

export const agentToolLabels = {
  get_lead: 'agentToolLead',
  get_linked_client: 'agentToolClient',
  get_linked_deal: 'agentToolDeal',
  classify_lead: 'agentToolClassify',
  ensure_followup_task: 'agentToolTask',
  save_reply_draft: 'agentToolDraft',
} as const satisfies Record<string, MessageKey>

const traceLabels: Record<string, MessageKey> = {
  ...agentStatusLabels,
  started: 'agentTraceStarted',
  reserved: 'agentTraceStarted',
  proposed: 'agentPending',
  interrupted: 'agentTraceInterrupted',
  applied: 'agentTraceDone',
  executing: 'agentRunning',
  succeeded: 'agentTraceDone',
  completed: 'agentTraceDone',
  success: 'agentTraceDone',
  executed: 'agentTraceDone',
  skipped: 'agentTraceSkipped',
  rejected: 'agentTraceDenied',
  denied: 'agentTraceDenied',
  approved: 'agentTraceApproved',
}

export function traceLabel(status: string, t: Translate) {
  const key = traceLabels[status]
  return key ? t(key) : status
}

const apiErrors: Record<string, MessageKey> = {
  AI_UNAVAILABLE: 'agentUnavailable',
  AGENT_DISABLED: 'agentDisabled',
  RUN_ACTIVE: 'agentRunActive',
  ACTIVE_RUN: 'agentRunActive',
  LEAD_NOT_READY: 'agentLeadUnavailable',
  LEAD_NOT_FOUND: 'agentLeadUnavailable',
  QUOTA_EXCEEDED: 'agentBudgetUnavailable',
  BUDGET_EXCEEDED: 'agentBudgetUnavailable',
  RUN_CHANGED: 'agentRunChanged',
  AGENT_RUN_UNAVAILABLE: 'agentRunChanged',
  APPROVAL_INVALID: 'agentRunChanged',
  AI_BUDGET_EXHAUSTED: 'agentBudgetUnavailable',
  AI_QUOTA_EXCEEDED: 'agentBudgetUnavailable',
  RUN_NOT_DUE: 'agentNotDue',
  APPROVAL_EXPIRED: 'agentApprovalExpired',
}

export function agentError(error: unknown): MessageKey {
  if (error instanceof ApiError) {
    const key = apiErrors[error.code]
    if (key) return key
  }
  return errorMessage(error)
}
