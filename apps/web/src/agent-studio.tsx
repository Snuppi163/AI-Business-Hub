import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { z } from 'zod'
import { agentConfigInputSchema, agentConfigSchema, agentMetricsSchema, agentModel, agentRunsSchema, agentRunSchema, agentSettingsSchema, agentTools } from '../../../packages/shared/src/agents.js'
import { leadListSchema } from '../../../packages/shared/src/intake.js'
import { request } from './api'
import { usePage, workspaceKey } from './crm'
import { agentError, agentStatusLabels, agentToolLabels } from './agent-ui'
import { intakeDate, useIntakeList, type IntakeProps } from './intake-ui'
import { Failure, Dialog, Link, Notice, PageHeading, Pagination, Pending, SearchField, go, useCreateKey, useDebounce } from './ui'
import AgentRunDetail from './agent-run'
import './agents.css'

type Config = z.infer<typeof agentConfigSchema>
const verificationSchema = z.strictObject({ ok: z.literal(true) })

function SettingsEditor({ config, workspace, t, close, done, available }: Pick<IntakeProps, 'workspace' | 't'> & {
  config: Config | null
  available: boolean
  close: () => void
  done: () => void
}) {
  const [invalid, setInvalid] = useState(false)
  const [enabled, setEnabled] = useState(config?.enabled ?? false)
  const [automatic, setAutomatic] = useState(config?.autoEnabled ?? false)
  const save = useMutation({
    mutationFn: (data: z.infer<typeof agentConfigInputSchema>) => request('/api/agents/config', agentConfigSchema, { method: 'PATCH', body: data, workspace }),
    onSuccess: done,
  })

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (save.isPending) return
    const values = new FormData(event.currentTarget)
    const text = (name: string) => String(values.get(name) ?? '').trim()
    const data = agentConfigInputSchema.safeParse({
      name: text('name'),
      description: text('description'),
      instructions: text('instructions'),
      model: text('model'),
      maxSteps: Number(text('maxSteps')),
      maxToolCalls: Number(text('maxToolCalls')),
      contextBytes: Number(text('contextBytes')),
      outputTokens: Number(text('outputTokens')),
      maxEstimatedUnits: Number(text('maxEstimatedUnits')),
      tools: values.getAll('tools'),
      approvalRequired: values.has('approvalRequired'),
      enabled,
      autoEnabled: enabled && automatic,
      version: config?.version ?? 0,
    })
    setInvalid(!data.success)
    if (data.success) save.mutate(data.data)
  }

  return <Dialog t={t} title={t('agentConfiguration')} onClose={() => { if (!save.isPending) close() }}>
    <form className="editor" onSubmit={submit}>
      {invalid && <Notice t={t}>{t('agentFormError')}</Notice>}
      {save.error && <Notice t={t}>{t(agentError(save.error))}</Notice>}
      <label>{t('agentName')}<input name="name" required maxLength={100} defaultValue={config?.name ?? 'Lead Assistant'} /></label>
      <label>{t('agentDescription')}<textarea name="description" maxLength={400} rows={2} defaultValue={config?.description} /></label>
      <label>{t('agentInstructions')}<textarea name="instructions" maxLength={1200} rows={5} defaultValue={config?.instructions} /></label>
      <label>{t('agentModel')}<select name="model" defaultValue={config?.model ?? agentModel}><option value={agentModel}>{agentModel}</option></select></label>
      <fieldset className="agent-settings-fieldset">
        <legend>{t('agentLimits')}</legend>
        <div className="form-row">
          <label>{t('agentSteps')}<input name="maxSteps" type="number" min="1" max="5" required defaultValue={config?.maxSteps ?? 5} /></label>
          <label>{t('agentToolCalls')}<input name="maxToolCalls" type="number" min="1" max="8" required defaultValue={config?.maxToolCalls ?? 6} /></label>
          <label>{t('agentContext')}<input name="contextBytes" type="number" min="4096" max="12000" required defaultValue={config?.contextBytes ?? 8000} /></label>
          <label>{t('agentOutputTokens')}<input name="outputTokens" type="number" min="128" max="512" required defaultValue={config?.outputTokens ?? 256} /></label>
          <label>{t('agentUnits')}<input name="maxEstimatedUnits" type="number" min="80" max="700" required defaultValue={config?.maxEstimatedUnits ?? 300} /></label>
        </div>
      </fieldset>
      <fieldset className="agent-settings-fieldset intake-checklist">
        <legend>{t('agentTools')}</legend>
        {agentTools.map((tool) => <label key={tool}>
          <input type="checkbox" name="tools" value={tool} defaultChecked={config?.tools.includes(tool) ?? true} />{t(agentToolLabels[tool])}
        </label>)}
      </fieldset>
      <div className="agent-dialog-toggles intake-checklist">
        <label><input type="checkbox" name="approvalRequired" defaultChecked={config?.approvalRequired ?? true} />{t('agentApproval')}</label>
        <label><input type="checkbox" name="enabled" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} disabled={!available && !enabled} />{t('agentEnable')}</label>
        <label><input type="checkbox" name="autoEnabled" checked={enabled && automatic} onChange={(event) => setAutomatic(event.target.checked)} disabled={!enabled} />{t('agentAuto')}</label>
        {!available && <p className="agent-hint">{t('agentUnavailable')}</p>}
      </div>
      <footer className="dialog-actions">
        <button type="button" className="button secondary" onClick={close} disabled={save.isPending}>{t('cancel')}</button>
        <button type="submit" className="button primary" disabled={save.isPending}>{t(save.isPending ? 'saving' : 'save')}</button>
      </footer>
    </form>
  </Dialog>
}

function RunForm({ t, workspace }: IntakeProps) {
  const [search, setSearch] = useState('')
  const [leadId, setLeadId] = useState('')
  const [status, setStatus] = useState<'processed' | 'review'>('processed')
  const keyFor = useCreateKey()
  const q = useDebounce(search.trim())
  const leads = useIntakeList(workspace, 'leads', leadListSchema, { status, q })
  const start = useMutation({
    mutationFn: (leadId: string) => request('/api/agents/runs', agentRunSchema, {
      method: 'POST',
      body: { leadId },
      workspace,
      idempotencyKey: keyFor({ leadId }),
    }),
    onSuccess: ({ id }) => go(`/app/agents/${id}`),
  })
  const eligible = leads.query.data?.items ?? []
  const cursor = leads.query.data?.nextCursor ?? null

  return <form className="editor agent-run-form" onSubmit={(event) => {
    event.preventDefault()
    if (leadId && !start.isPending) start.mutate(leadId)
  }}>
    <label>{t('status')}
      <select value={status} onChange={(event) => { leads.page.reset(); setLeadId(''); setStatus(event.target.value === 'review' ? 'review' : 'processed') }}>
        <option value="processed">{t('leadProcessed')}</option>
        <option value="review">{t('leadReview')}</option>
      </select>
    </label>
    <SearchField label={t('agentLeadSearch')} placeholder={t('leadSubject')} value={search} setValue={(value) => { leads.page.reset(); setLeadId(''); setSearch(value) }} t={t} />
    {leads.query.isPending && <Pending t={t} />}
    {leads.query.isError && <Failure t={t} retry={() => void leads.query.refetch()}>{t(agentError(leads.query.error))}</Failure>}
    {leads.query.data && <>
      {!eligible.length && <p className="agent-hint">{t(q ? 'changeSearch' : 'agentNoEligibleLeads')}</p>}
      <label>{t('agentLeadPicker')}
        <select value={leadId} onChange={(event) => setLeadId(event.target.value)} required>
          <option value="">{t('agentLeadPlaceholder')}</option>
          {eligible.map((lead) => <option key={lead.id} value={lead.id}>{lead.subject}</option>)}
        </select>
      </label>
      <Pagination t={t} position={leads.page.position}
        previous={leads.page.position ? () => { leads.page.back(); setLeadId('') } : undefined}
        next={cursor ? () => { leads.page.advance(cursor); setLeadId('') } : undefined} />
    </>}
    {start.error && <Notice t={t} onDismiss={start.reset}>{t(agentError(start.error))}</Notice>}
    <button className="button primary" type="submit" disabled={!leadId || start.isPending} title={leadId ? undefined : t('agentLeadPlaceholder')}>
      {t(start.isPending ? 'saving' : 'agentStart')}
    </button>
  </form>
}

function RunHistory({ t, language, workspace }: IntakeProps) {
  const page = usePage()
  const params = new URLSearchParams({ limit: '20' })
  if (page.cursor) params.set('cursor', page.cursor)
  const history = useQuery({
    queryKey: [...workspaceKey(workspace), 'agent', 'runs', params.toString()],
    queryFn: ({ signal }) => request(`/api/agents/runs?${params.toString()}`, agentRunsSchema, { signal, workspace }),
  })
  const metrics = useQuery({
    queryKey: [...workspaceKey(workspace), 'agent', 'metrics'],
    queryFn: ({ signal }) => request('/api/agents/metrics', agentMetricsSchema, { signal, workspace }),
  })

  const cursor = history.data?.nextCursor ?? null
  return <section className="intake-card agent-history">
    <div className="agent-card-heading">
      <h2>{t('agentRunHistory')}</h2>
      <button className="button secondary" type="button" disabled={history.isFetching || metrics.isFetching}
        onClick={() => { void history.refetch(); void metrics.refetch() }}>{t('agentRefresh')}</button>
    </div>
    {metrics.isError && <Failure t={t} retry={() => void metrics.refetch()}>{t(agentError(metrics.error))}</Failure>}
    {metrics.data && <dl className="intake-detail-grid">
      <dt>{t('agentTotal')}</dt><dd>{metrics.data.total}</dd>
      <dt>{t('agentCompleted')}</dt><dd>{metrics.data.completed}</dd>
      <dt>{t('agentFailures')}</dt><dd>{metrics.data.failed}</dd>
      <dt>{t('agentActiveCount')}</dt><dd>{metrics.data.active}</dd>
      <dt>{t('agentBudgetToday')}</dt><dd>{metrics.data.todayUnits} / {metrics.data.dailyLimit} · {t('agentUnits')}</dd>
    </dl>}
    {history.isPending && <Pending t={t} />}
    {history.isError && <Failure t={t} retry={() => void history.refetch()}>{t(agentError(history.error))}</Failure>}
    {history.data && !history.data.items.length && <p className="agent-hint">{t('agentNoRuns')}</p>}
    {history.data && history.data.items.length > 0 && <ul className="intake-list">
      {history.data.items.map((run) => <li className="agent-step" key={run.id}>
        <div className="intake-row-heading">
          <h3><Link path={`/app/agents/${run.id}`}>{intakeDate(run.createdAt, language)}</Link></h3>
          <span className={`intake-badge ${run.status === 'completed' ? 'is-active' : ['failed', 'quota_exceeded'].includes(run.status) ? 'is-attention' : ''}`}>{t(agentStatusLabels[run.status])}</span>
        </div>
        <div className="intake-meta"><span>{t(run.source === 'manual' ? 'agentManual' : 'agentAutomatic')}</span><span>{t('agentVersion')} {run.configVersion}</span></div>
      </li>)}
    </ul>}
    <Pagination t={t} position={page.position} previous={page.position ? page.back : undefined} next={cursor ? () => page.advance(cursor) : undefined} />
  </section>
}

function Studio(props: IntakeProps) {
  const { t, workspace } = props
  const client = useQueryClient()
  const [editing, setEditing] = useState(false)
  const [notice, setNotice] = useState(false)
  const [verified, setVerified] = useState(false)
  const key = [...workspaceKey(workspace), 'agent', 'settings']
  const settings = useQuery({ queryKey: key, queryFn: ({ signal }) => request('/api/agents', agentSettingsSchema, { signal, workspace }) })
  const smoke = useMutation({
    mutationFn: () => request('/api/agents/smoke', verificationSchema, { method: 'POST', workspace }),
    onSuccess: () => {
      setVerified(true)
      void client.invalidateQueries({ queryKey: [...workspaceKey(workspace), 'agent'] })
    },
  })
  const config = settings.data?.config ?? null
  const canStart = ['owner', 'admin', 'manager'].includes(workspace.role)
  const unavailableReason = !settings.data?.available ? 'agentUnavailable' : !config ? 'agentNoConfig' : !config.enabled ? 'agentDisabled' : null

  return <>
    <PageHeading title={t('agents')} description={t('agentStudioDescription')}>
      {workspace.role === 'owner' && settings.data && <button className="button primary" type="button" onClick={() => { setNotice(false); setEditing(true) }}>{t('agentConfig')}</button>}
    </PageHeading>
    {notice && <Notice t={t} success onDismiss={() => setNotice(false)}>{t('agentConfigSaved')}</Notice>}
    {verified && <Notice t={t} success onDismiss={() => setVerified(false)}>{t('agentSmokeSuccess')}</Notice>}
    {smoke.error && <Notice t={t} onDismiss={smoke.reset}>{t(agentError(smoke.error))}</Notice>}
    {settings.isPending && <Pending t={t} />}
    {settings.isError && <Failure t={t} retry={() => void settings.refetch()}>{t(agentError(settings.error))}</Failure>}
    {settings.data && <div className="agent-studio-grid">
      <section className="intake-card agent-summary">
        <div className="agent-card-heading">
          <h2>{config?.name ?? 'Lead Assistant'}</h2>
          {config && <span className={`intake-badge ${config.enabled ? 'is-active' : ''}`}>{t('agentVersion')} {config.version}</span>}
        </div>
        {config?.description && <p className="intake-plain">{config.description}</p>}
        {config && <>
          <p className="agent-hint">{config.model}</p>
          <p className="agent-hint">{t(config.autoEnabled ? 'agentAutoOn' : 'agentAutoOff')}</p>
        </>}
        {unavailableReason && <Notice t={t}>{t(unavailableReason)}</Notice>}
        {!config && unavailableReason !== 'agentNoConfig' && <p className="agent-hint">{t('agentNoConfig')}</p>}
        {unavailableReason && canStart && <button type="button" className="button primary" disabled title={t(unavailableReason)}>{t('agentStart')}</button>}
        {!unavailableReason && canStart && <RunForm {...props} />}
        {!unavailableReason && !canStart && <p className="agent-hint">{t('forbidden')}</p>}
        {workspace.role === 'owner' && <div className="agent-smoke">
          <p className="agent-hint">{t('agentSmokeInfo')}</p>
          <button className="button secondary" type="button" disabled={smoke.isPending} onClick={() => { setVerified(false); smoke.mutate() }}>{t(smoke.isPending ? 'agentVerifying' : 'agentSmoke')}</button>
        </div>}
      </section>
      <RunHistory {...props} />
    </div>}
    {editing && <SettingsEditor config={config} available={settings.data?.available === true} t={t} workspace={workspace} close={() => setEditing(false)} done={() => {
      setEditing(false)
      setNotice(true)
      void client.invalidateQueries({ queryKey: key })
    }} />}
  </>
}

export default function AgentStudio({ runId, ...props }: IntakeProps & { runId?: string }) {
  return runId ? <AgentRunDetail {...props} runId={runId} /> : <Studio {...props} />
}
