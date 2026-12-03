import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { z } from 'zod'
import { z as schema } from 'zod'
import { agentRunDetailSchema, agentRunSchema, agentSettingsSchema, type AgentRun } from '../../../packages/shared/src/agents.js'
import { request } from './api'
import { workspaceKey } from './crm'
import { agentError, agentStatusLabels, agentToolLabels, traceLabel } from './agent-ui'
import type { MessageKey } from './i18n'
import { intakeDate, type IntakeProps } from './intake-ui'
import { Failure, Link, Notice, PageHeading, Pending, go, useCreateKey } from './ui'

type Detail = z.infer<typeof agentRunDetailSchema>
type Action = Detail['actions'][number]
type Operation = { kind: 'cancel' | 'advance' | 'retry' } | { kind: 'approve'; actionId: string; argsHash: string }

const okSchema = schema.strictObject({ ok: schema.literal(true) })
const terminal = new Set<AgentRun['status']>(['completed', 'failed', 'cancelled', 'quota_exceeded'])

const categories: Record<string, MessageKey> = {
  sales: 'agentCategorySales',
  support: 'agentCategorySupport',
  partnership: 'agentCategoryPartnership',
  other: 'agentCategoryOther',
  review: 'leadReview',
}
const priorities: Record<string, MessageKey> = {
  low: 'priorityLow', normal: 'priorityNormal', high: 'priorityHigh', urgent: 'priorityUrgent',
}

function TraceAction({ action, t, language, allowApproval, runWaiting, processing, approve }: Pick<IntakeProps, 't' | 'language'> & {
  action: Action
  allowApproval: boolean
  runWaiting: boolean
  processing: boolean
  approve: () => void
}) {
  const waiting = runWaiting && action.status === 'waiting_approval'
  const expired = action.approvalUntil !== null && action.approvalUntil * 1000 <= Date.now()

  return <li className="agent-step">
    <div className="intake-row-heading">
      <h3>{t(agentToolLabels[action.tool])}</h3>
      <span className="intake-badge">{traceLabel(action.status, t)}</span>
    </div>
    <div className="intake-meta">
      <span>{t('agentStep')} {action.step}</span><time dateTime={new Date(action.createdAt * 1000).toISOString()}>{intakeDate(action.createdAt, language)}</time>
    </div>
    {action.argsPreview && <details className="agent-safe-data" open={waiting}><summary>{t('agentArguments')}</summary><p>{action.argsPreview}</p></details>}
    {action.result && <details className="agent-safe-data"><summary>{t('agentResult')}</summary><pre>{JSON.stringify(action.result, null, 2)}</pre></details>}
    {waiting && action.approvalUntil !== null && <p className="agent-hint">{t('agentApprovalUntil')} · {intakeDate(action.approvalUntil, language)}</p>}
    {waiting && expired && <p className="agent-hint">{t('agentApprovalExpired')}</p>}
    {waiting && !expired && !allowApproval && <p className="agent-hint">{t('agentAwaitingOther')}</p>}
    {waiting && !expired && allowApproval && action.argsPreview !== null && <div className="intake-actions">
      <button type="button" className="button primary" disabled={processing} onClick={approve}>{t('agentConfirmAction')}</button>
    </div>}
  </li>
}

function Trace({ detail, ...props }: Pick<IntakeProps, 't' | 'language'> & {
  detail: Detail
  allowApproval: boolean
  processing: boolean
  approve: (action: Action) => void
}) {
  const { t, language, allowApproval, processing, approve } = props
  const entries = [
    ...detail.calls.map((call) => ({ kind: 'call' as const, call, createdAt: call.createdAt, step: call.step })),
    ...detail.actions.map((action) => ({ kind: 'action' as const, action, createdAt: action.createdAt, step: action.step })),
  ].sort((left, right) => left.step - right.step || left.createdAt - right.createdAt)

  return <section className="intake-card agent-trace">
    <h2>{t('agentTrace')}</h2>
    {!entries.length && <p className="agent-hint">{t('agentEmptyTrace')}</p>}
    {entries.length > 0 && <ol className="agent-trace-list">
      {entries.map((entry) => {
        if (entry.kind === 'action') {
          const { action } = entry
          return <TraceAction key={`action:${action.id}`} action={action} t={t} language={language} allowApproval={allowApproval}
            runWaiting={detail.run.status === 'waiting_approval'} processing={processing} approve={() => approve(action)} />
        }
        const { call } = entry
        return <li key={`call:${call.id}`} className="agent-step">
          <div className="intake-row-heading"><h3>{t('agentModelCall')}</h3><span className="intake-badge">{traceLabel(call.status, t)}</span></div>
          <div className="intake-meta">
            <span>{t('agentStep')} {call.step}</span><span>{t('agentAttempt')} {call.attempt}</span>
            <span>{t('agentUnits')} · {call.estimatedUnits}</span>
            {call.inputTokens !== null && <span>{t('agentInputTokens')} · {call.inputTokens}</span>}
            {call.outputTokens !== null && <span>{t('agentOutputTokens')} · {call.outputTokens}</span>}
            <time dateTime={new Date(call.createdAt * 1000).toISOString()}>{intakeDate(call.createdAt, language)}</time>
          </div>
          {call.errorCode && <p className="intake-late"><code>{call.errorCode}</code></p>}
        </li>
      })}
    </ol>}
  </section>
}

export default function AgentRunDetail({ runId, t, language, workspace }: IntakeProps & { runId: string }) {
  const keyFor = useCreateKey()
  const queryClient = useQueryClient()
  const base = [...workspaceKey(workspace), 'agent']
  const detailKey = [...base, 'run', runId]
  const path = `/api/agents/runs/${encodeURIComponent(runId)}`
  const settings = useQuery({
    queryKey: [...base, 'settings'],
    queryFn: ({ signal }) => request('/api/agents', agentSettingsSchema, { signal, workspace }),
  })
  const detail = useQuery({
    queryKey: detailKey,
    queryFn: ({ signal }) => request(path, agentRunDetailSchema, { signal, workspace }),
    refetchInterval: (query) => {
      if (query.state.status === 'error') return false
      const run = query.state.data?.run
      const timeSinceObservedUpdate = run ? Date.now() - run.updatedAt * 1000 : Infinity
      return run && ['pending', 'running'].includes(run.status) && timeSinceObservedUpdate < 90_000 ? 8_000 : false
    },
  })
  const active = useMutation({
    mutationFn: async (operation: Operation) => {
      if (operation.kind === 'retry') {
        return request(`${path}/retry`, agentRunSchema, { method: 'POST', idempotencyKey: keyFor(runId), workspace })
      }
      const body = operation.kind === 'approve' ? { actionId: operation.actionId, argsHash: operation.argsHash } : undefined
      return request(`${path}/${operation.kind}`, okSchema, { method: 'POST', workspace, body })
    },
    onSuccess: (data) => {
      void queryClient.invalidateQueries({ queryKey: base })
      if ('id' in data) go(`/app/agents/${data.id}`)
    },
    onError: () => { void detail.refetch() },
  })

  const run = detail.data?.run
  const canWrite = detail.data?.canControl === true
  const canApprove = workspace.role === 'owner' || workspace.role === 'admin'
  const available = settings.data?.available === true
  const configEnabled = settings.data?.config?.enabled === true
  const canAdvance = run && ['pending', 'running'].includes(run.status)
  const readyAt = run?.leaseUntil ?? run?.dueAt
  const due = readyAt !== undefined && readyAt * 1000 <= Date.now()
  const output = detail.data?.output

  return <>
    <div className="intake-back"><Link path="/app/agents" className="button secondary">{t('agents')}</Link></div>
    {detail.isPending && <Pending t={t} />}
    {detail.isError && <Failure t={t} retry={() => void detail.refetch()}>{t(agentError(detail.error))}</Failure>}
    {run && detail.data && <>
      <PageHeading title={t('agentRun')} description={intakeDate(run.createdAt, language)}>
        <span className={`intake-badge ${run.status === 'completed' ? 'is-active' : ['failed', 'quota_exceeded'].includes(run.status) ? 'is-attention' : ''}`}>{t(agentStatusLabels[run.status])}</span>
      </PageHeading>
      {active.error && <Notice t={t} onDismiss={active.reset}>{t(agentError(active.error))}</Notice>}
      {settings.isError && <Failure t={t} retry={() => void settings.refetch()}>{t(agentError(settings.error))}</Failure>}
      {settings.data && !available && <Notice t={t}>{t('agentUnavailable')}</Notice>}
      {settings.data && available && !configEnabled && <Notice t={t}>{t('agentDisabled')}</Notice>}
      <div className="agent-run-actions">
        <button className="button secondary" type="button" disabled={detail.isFetching} onClick={() => void detail.refetch()}>{t('agentRefresh')}</button>
        {canWrite && canAdvance && <button className="button primary" type="button"
          disabled={active.isPending || !due || !available || !configEnabled}
          title={!due ? t('agentNotDue') : !available ? t('agentUnavailable') : !configEnabled ? t('agentDisabled') : undefined}
          onClick={() => active.mutate({ kind: 'advance' })}>{t('agentAdvance')}</button>}
        {canWrite && !terminal.has(run.status) && <button className="button secondary" type="button" disabled={active.isPending}
          onClick={() => { if (window.confirm(t('agentConfirmCancel'))) active.mutate({ kind: 'cancel' }) }}>{t('agentCancel')}</button>}
        {canWrite && terminal.has(run.status) && <button className="button secondary" type="button" disabled={active.isPending || !available || !configEnabled}
          title={!available ? t('agentUnavailable') : !configEnabled ? t('agentDisabled') : undefined}
          onClick={() => active.mutate({ kind: 'retry' })}>{t('agentRetry')}</button>}
      </div>
      <div className="agent-run-view">
        <section className="intake-card">
          <h2>{t('agentBudget')}</h2>
          <dl className="intake-detail-grid">
            <dt>{t('linkedLead')}</dt><dd><Link path={`/app/leads/${run.leadId}`}>{t('leadDetails')}</Link></dd>
            <dt>{t('agentRunSource')}</dt><dd>{t(run.source === 'manual' ? 'agentManual' : 'agentAutomatic')}</dd>
            <dt>{t('agentVersion')}</dt><dd>{run.configVersion}</dd>
            <dt>{t('agentStep')}</dt><dd>{run.step}</dd>
            <dt>{t('agentToolCalls')}</dt><dd>{run.toolsUsed}</dd>
            <dt>{t('agentUnits')}</dt><dd>{run.estimatedUnits}</dd>
            {canAdvance && readyAt !== undefined && <><dt>{t('agentNextAttempt')}</dt><dd>{intakeDate(readyAt, language)}</dd></>}
            {run.finishedAt !== null && <><dt>{t('agentFinish')}</dt><dd>{intakeDate(run.finishedAt, language)}</dd></>}
            {run.errorCode && run.errorCode !== 'NEEDS_INFORMATION' && <><dt>{t('eventError')}</dt><dd><code>{run.errorCode}</code></dd></>}
          </dl>
        </section>
        {(output || run.result) && <section className="intake-card agent-outputs">
          <h2>{t('agentModelResult')}</h2>
          {run.errorCode === 'NEEDS_INFORMATION' && <p className="agent-hint">{t('agentNeedsInfo')}</p>}
          {(output?.category || output?.priority) && <dl className="intake-detail-grid">
            {output.category && <><dt>{t('agentCategory')}</dt><dd>{t(categories[output.category])}</dd></>}
            {output.priority && <><dt>{t('priority')}</dt><dd>{t(priorities[output.priority])}</dd></>}
          </dl>}
          {output?.recommendation && <><h3>{t('agentRecommendations')}</h3><p className="intake-plain">{output.recommendation}</p></>}
          {run.result && run.result !== output?.recommendation && <p className="intake-plain">{run.result}</p>}
          <h3>{t('agentDraft')}</h3>
          <p className="intake-plain">{output?.replyDraft ?? t('agentNoReply')}</p>
        </section>}
        <Trace detail={detail.data} t={t} language={language} allowApproval={canApprove && run.status === 'waiting_approval'}
          processing={active.isPending} approve={(action) => active.mutate({ kind: 'approve', actionId: action.id, argsHash: action.argsHash })} />
      </div>
    </>}
  </>
}
