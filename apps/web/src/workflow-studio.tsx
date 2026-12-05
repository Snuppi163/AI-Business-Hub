import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { GitBranch, History, Plus, Workflow } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import { dealListSchema, dealStages, type DealStage } from '../../../packages/shared/src/index'
import { leadListSchema } from '../../../packages/shared/src/intake'
import {
  newWorkflowNode, validateWorkflowGraph, workflowDefinition, workflowDefinitionList, workflowDetail, workflowEntry,
  workflowGraph, workflowIssue, workflowName, workflowRevision, workflowRun, workflowRunDetail, workflowRunList, workflowSimulationResult,
  type WorkflowFacts, type WorkflowGraph, type WorkflowIssue, type WorkflowRun,
} from '../../../packages/shared/src/workflows'
import { request } from './api'
import { queryString, stageLabels, usePage, workspaceKey } from './crm'
import { intakeDate, type IntakeProps } from './intake-ui'
import { payloadHash, readAttempt, writeAttempt } from './request-attempt'
import { Dialog, Empty, Failure, Link, Notice, PageHeading, Pagination, Pending, go, useCreateKey, useDebounce } from './ui'
import { GraphEditor, actionKinds, labelNode, taskLabels } from './workflow-editor'
import {
  issueText, nodeLabels, portLabels, sourceLabels, workflowApi, workflowDiagnostic, workflowPath,
  workflowRequestError, workflowStatusText,
} from './workflow-ui'
import './workflows.css'

const active = (run: WorkflowRun) => run.finishedAt === null
const workflowKey = (workspace: IntakeProps['workspace']) => [...workspaceKey(workspace), 'workflows']
const validationReply = z.strictObject({ issues: z.array(workflowIssue) })
type Definition = z.infer<typeof workflowDefinition>
type Detail = z.infer<typeof workflowDetail>
type Edit = { name: string; graph: WorkflowGraph }
type ActionKind = Detail['blocked'][number]
const roleCanWrite = (role: string) => ['owner', 'admin', 'manager'].includes(role)

function starter(template: string, taskTitle: string): WorkflowGraph {
  const start = newWorkflowNode('start', { x: 0, y: 0 })
  const end = newWorkflowNode('end', { x: 480, y: 0 })
  if (template === 'blank') return { nodes: [start, end], edges: [] }
  const task = { ...newWorkflowNode('task', { x: 240, y: 0 }), type: 'task', config: { title: taskTitle, description: '', priority: 'normal' } } as const
  return { nodes: [start, task, end], edges: [{ from: start.id, port: 'next', to: task.id }, { from: task.id, port: 'next', to: end.id }] }
}

function CreateAutomation({ t, workspace, close }: IntakeProps & { close: () => void }) {
  const [name, setName] = useState('')
  const [template, setTemplate] = useState('blank')
  const [graph, setGraph] = useState(() => starter('blank', t('wfTask')))
  const key = useCreateKey()
  const client = useQueryClient()
  const create = useMutation({
    mutationFn: () => {
      const body = { name, graph }
      return request(workflowApi, workflowDefinition, { method: 'POST', body, idempotencyKey: key(body), workspace })
    },
    onSuccess: async (automation) => {
      await client.invalidateQueries({ queryKey: workflowKey(workspace) })
      go(`${workflowPath}/${automation.id}`)
    },
  })
  return <Dialog title={t('wfNew')} t={t} onClose={close}>
    <form className="editor wf-form" onSubmit={(event) => { event.preventDefault(); create.mutate() }}>
      <label>{t('wfName')}<input value={name} maxLength={100} required onChange={(event) => setName(event.target.value)} /></label>
      <label>{t('wfTemplate')}<select value={template} onChange={(event) => {
        setTemplate(event.target.value)
        setGraph(starter(event.target.value, t('wfTaskTemplate')))
      }}><option value="blank">{t('wfBlank')}</option><option value="task">{t('wfTaskTemplate')}</option></select></label>
      {create.error && <Notice t={t}>{t(workflowRequestError(create.error))}</Notice>}
      <div className="dialog-actions"><button className="button primary" disabled={create.isPending}>{t('wfNew')}</button></div>
    </form>
  </Dialog>
}

function AutomationList(props: IntakeProps) {
  const { t, workspace, language } = props
  const [create, setCreate] = useState(false)
  const page = usePage()
  const list = useQuery({
    queryKey: [...workflowKey(workspace), 'definitions', page.cursor],
    queryFn: ({ signal }) => request(workflowApi + queryString({ cursor: page.cursor }), workflowDefinitionList, { workspace, signal }),
  })
  return <>
    <PageHeading title={t('workflows')} description={t('wfIntro')}>
      {workspace.role === 'owner' && <button className="button primary" onClick={() => setCreate(true)}><Plus size={18} />{t('wfNew')}</button>}
    </PageHeading>
    {list.isPending && <Pending t={t} />}
    {list.isError && <Failure t={t} retry={() => void list.refetch()}>{t(workflowRequestError(list.error))}</Failure>}
    {list.data?.items.length === 0 && <Empty icon={<Workflow />} title={t('wfNone')}>{t('wfNoneText')}</Empty>}
    {list.data && <div className="wf-definitions">{list.data.items.map((item) => <article className="wf-card" key={item.id}>
      <span className="wf-card-icon"><GitBranch size={20} /></span>
      <div><h2><Link path={`${workflowPath}/${item.id}`}>{item.name}</Link></h2><p>{intakeDate(item.updatedAt, language)}</p></div>
      <span className="wf-chip">{item.archivedAt ? t('wfArchived') : item.activeVersion ? `${t('wfActive')} v${item.activeVersion}` : t('wfOff')}</span>
    </article>)}</div>}
    <Pagination position={page.position} previous={page.position ? page.back : undefined}
      next={list.data?.nextCursor ? () => page.advance(list.data!.nextCursor!) : undefined} t={t} />
    <HistoryPanel {...props} />
    {create && <CreateAutomation {...props} close={() => setCreate(false)} />}
  </>
}

function HistoryPanel({ t, workspace, language, id }: IntakeProps & { id?: string }) {
  const [approval, setApproval] = useState(false)
  const page = usePage()
  const params = new URLSearchParams({ limit: '12' })
  if (id) params.set('workflowId', id)
  if (approval) params.set('status', 'waiting_approval')
  if (page.cursor) params.set('cursor', page.cursor)
  const history = useQuery({
    queryKey: [...workflowKey(workspace), 'history', params.toString()],
    queryFn: ({ signal }) => request(`${workflowApi}/runs?${params}`, workflowRunList, { workspace, signal }),
    refetchInterval: (state) => state.state.data?.items.some(active) ? 15_000 : false,
  })
  return <section className="wf-history">
    <div className="wf-heading"><h2><History size={18} />{t('wfHistory')}</h2>
      <div className="wf-actions"><label className="wf-inline"><input type="checkbox" checked={approval} onChange={(event) => {
        setApproval(event.target.checked); page.reset()
      }} />{t('wfApprovals')}</label>
        <button type="button" className="button secondary" disabled={history.isFetching} onClick={() => void history.refetch()}>{t('wfRefreshHistory')}</button>
      </div></div>
    {history.isPending && <Pending t={t} />}
    {history.isError && <Failure t={t} retry={() => void history.refetch()}>{t(workflowRequestError(history.error))}</Failure>}
    {history.data?.items.length === 0 && <p className="wf-muted">{t('wfNoRuns')}</p>}
    {history.data && <ul className="wf-runs">{history.data.items.map((run) => <li key={run.id}>
      <div><Link path={`${workflowPath}/runs/${run.id}`}>{run.workflowName}</Link>
        <span>{intakeDate(run.createdAt, language)} · {t(sourceLabels[run.source])} · v{run.version}</span></div>
      <span className="wf-chip" data-state={run.status}>{workflowStatusText(run.status, t)}</span>
    </li>)}</ul>}
    <Pagination position={page.position} previous={page.position ? page.back : undefined}
      next={history.data?.nextCursor ? () => page.advance(history.data!.nextCursor!) : undefined} t={t} />
  </section>
}

function Launch({ t, workspace, detail, close }: IntakeProps & { detail: Detail; close: () => void }) {
  const { automation, active: graph } = detail
  const trigger = graph && workflowEntry(graph)?.config
  const context = trigger?.source === 'manual' ? trigger.context : 'none'
  const [search, setSearch] = useState('')
  const term = useDebounce(search)
  const [selected, select] = useState('')
  const attemptScope = `hub-workflow-attempt:${workspace.user.id}:${workspace.organization.id}:${automation.id}`
  const previous = useRef<ReturnType<typeof readAttempt>>(null)
  const submitting = useRef(false)
  const client = useQueryClient()
  const leads = useQuery({
    queryKey: [...workflowKey(workspace), 'target', 'lead', term], enabled: context === 'lead',
    queryFn: ({ signal }) => request('/api/intake/leads' + queryString({ search: term }), leadListSchema, { workspace, signal }),
  })
  const deals = useQuery({
    queryKey: [...workflowKey(workspace), 'target', 'deal', term], enabled: context === 'deal',
    queryFn: ({ signal }) => request('/api/crm/deals' + queryString({ search: term }), dealListSchema, { workspace, signal }),
  })
  const launch = useMutation({
    mutationFn: async () => {
      const body = { version: automation.activeVersion, target: context === 'none' ? { type: context } : { type: context, id: selected } }
      const hash = await payloadHash(body)
      const storageKey = `${attemptScope}:${hash}`
      const existing = readAttempt(storageKey) ?? previous.current
      const attempt = existing?.hash === hash ? existing : { hash, key: crypto.randomUUID() }
      previous.current = attempt
      writeAttempt(storageKey, attempt)
      const saved = await request(`${workflowApi}/${automation.id}/runs`, workflowRun, { method: 'POST', body, workspace, idempotencyKey: attempt.key })
      if (readAttempt(storageKey)?.key === attempt.key) writeAttempt(storageKey, null)
      previous.current = null
      return saved
    },
    onSuccess: ({ id }) => {
      void client.invalidateQueries({ queryKey: workflowKey(workspace) })
      go(`${workflowPath}/runs/${id}`)
    },
    onSettled: () => { submitting.current = false },
  })
  const options = context === 'lead' ? leads.data?.items.filter((item) => item.status === 'processed' || item.status === 'review')
    .map((item) => ({ id: item.id, label: item.subject })) : deals.data?.items.map((item) => ({ id: item.id, label: item.title }))
  const optionQuery = context === 'lead' ? leads : deals
  return <Dialog title={t('wfRun')} t={t} onClose={() => { if (!submitting.current) close() }}><form className="editor wf-form"
    onSubmit={(event) => {
      event.preventDefault()
      if (submitting.current) return
      submitting.current = true
      launch.mutate()
    }}>
    <p>{t('wfRunIntro')}</p>
    {graph && <ul>{graph.nodes.filter((item) => item.type === 'agent' || item.type === 'task' || item.type === 'stage')
      .map((item) => <li key={item.id}>{labelNode(item, t)}</li>)}</ul>}
    {context !== 'none' && <>
      <label>{t('wfSearchTarget')}<input type="search" value={search} onChange={(event) => { setSearch(event.target.value); select('') }} /></label>
      {optionQuery.isPending && <Pending t={t} />}
      {optionQuery.isError && <Failure t={t} retry={() => void optionQuery.refetch()}>{t(workflowRequestError(optionQuery.error))}</Failure>}
      <label>{t('wfChooseTarget')}<select required value={selected} onChange={(event) => select(event.target.value)}>
        <option value="">{t('wfChooseTarget')}</option>
        {options?.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
      </select></label>
    </>}
    {launch.error && <Notice t={t}>{t(workflowRequestError(launch.error))}</Notice>}
    <div className="dialog-actions"><button className="button primary" disabled={launch.isPending || (context !== 'none' && !selected)}>
      {t('wfStartManual')}</button></div>
  </form></Dialog>
}

function Simulation({ t, workspace, graph, close }: IntakeProps & { graph: WorkflowGraph; close: () => void }) {
  const [facts, set] = useState<WorkflowFacts>({ leadStatus: null, dealStage: null, agentOutcome: null })
  const run = useMutation({
    mutationFn: () => request(`${workflowApi}/simulate`, workflowSimulationResult, { method: 'POST', body: { graph, facts }, workspace }),
  })
  return <Dialog title={t('wfSimulate')} t={t} onClose={close}><form className="editor wf-form"
    onSubmit={(event) => { event.preventDefault(); run.mutate() }}>
    <p>{t('wfSimulationIntro')}</p>
    <label>{t('wfLeadStatus')}<select value={facts.leadStatus ?? ''} onChange={(event) =>
      set({ ...facts, leadStatus: (event.target.value || null) as WorkflowFacts['leadStatus'] })}>
      <option value="">{t('wfNoValue')}</option><option value="processed">{t('wfProcessed')}</option><option value="review">{t('wfReview')}</option>
    </select></label>
    <label>{t('wfDealStage')}<select value={facts.dealStage ?? ''} onChange={(event) => set({ ...facts, dealStage: (event.target.value || null) as DealStage | null })}>
      <option value="">{t('wfNoValue')}</option>{dealStages.map((stage) => <option key={stage} value={stage}>{t(stageLabels[stage])}</option>)}
    </select></label>
    <label>{t('wfAgentOutcome')}<select value={facts.agentOutcome ?? ''} onChange={(event) =>
      set({ ...facts, agentOutcome: (event.target.value || null) as WorkflowFacts['agentOutcome'] })}>
      <option value="">{t('wfNoValue')}</option><option value="completed">{t('wfComplete')}</option><option value="needs_info">{t('wfNeedsInfo')}</option>
    </select></label>
    {run.error && <Notice t={t}>{t(workflowRequestError(run.error))}</Notice>}
    {run.data && <ul>{run.data.issues.map((issue, index) => <li key={index}>{issueText(issue, t)}</li>)}
      {run.data.steps.map((step) => <li key={step.nodeId}>{t(nodeLabels[step.type])}
        {step.port && ` · ${t(portLabels[step.port])}`}{step.effect !== 'none' && ` · ${t(step.effect === 'unverified' ? 'wfUnverified' : 'wfWouldWrite')}`}</li>)}
    </ul>}
    <div className="dialog-actions"><button className="button primary" disabled={run.isPending}>{t('wfSimulate')}</button></div>
  </form></Dialog>
}

function StudioEditor({ server, ...props }: IntakeProps & { server: Detail }) {
  const { t, workspace } = props
  const [saved, setSaved] = useState(() => JSON.stringify({ name: server.automation.name, graph: server.draft }))
  const [item, setItem] = useState<Definition>(server.automation)
  const [history, setHistory] = useState<{ edits: Edit[]; at: number }>({ edits: [{ name: item.name, graph: server.draft }], at: 0 })
  const [issues, setIssues] = useState<WorkflowIssue[]>([])
  const [nameError, setNameError] = useState(false)
  const [blocked, setBlocked] = useState(server.blocked)
  const [modal, setModal] = useState<Detail | 'simulate' | null>(null)
  const edit = history.edits[history.at]!
  const dirty = JSON.stringify(edit) !== saved
  const client = useQueryClient()
  const endpoint = `${workflowApi}/${item.id}`
  const editable = workspace.role === 'owner' && item.archivedAt === null

  useEffect(() => {
    if (!dirty) return
    const prompt = (event: BeforeUnloadEvent) => event.preventDefault()
    const confirmLeave = (event: Event) => { if (!window.confirm(t('wfLeave'))) event.preventDefault() }
    const here = window.location.href
    const handleBack = (event: PopStateEvent) => {
      if (event.isTrusted && new URL(here).pathname !== window.location.pathname && !window.confirm(t('wfLeave'))) {
        window.history.pushState(null, '', here)
        event.stopImmediatePropagation()
      }
    }
    window.addEventListener('beforeunload', prompt)
    window.addEventListener('app:navigate', confirmLeave)
    window.addEventListener('popstate', handleBack, true)
    return () => {
      window.removeEventListener('beforeunload', prompt)
      window.removeEventListener('app:navigate', confirmLeave)
      window.removeEventListener('popstate', handleBack, true)
    }
  }, [dirty, t])

  function apply(value: Edit) {
    setHistory(({ edits, at }) => {
      const next = [...edits.slice(Math.max(0, at - 29), at + 1), value]
      return { at: next.length - 1, edits: next }
    })
    setIssues([])
    setNameError(false)
  }

  const invalidate = () => client.invalidateQueries({ queryKey: workflowKey(workspace) })
  const save = useMutation({
    mutationFn: (value: Edit) => request(`${endpoint}/draft`, workflowDefinition, {
      method: 'PATCH', workspace, body: { ...value, revision: item.revision },
    }),
    onSuccess: async (value, sent) => { setItem(value); setSaved(JSON.stringify(sent)); await invalidate() },
  })
  const publish = useMutation({
    mutationFn: () => request(`${endpoint}/publish`, workflowDefinition, { method: 'POST', workspace, body: { revision: item.revision } }),
    onSuccess: async (value) => { setItem(value); await invalidate() },
  })
  const state = useMutation({
    mutationFn: (operation: 'activate' | 'disable' | 'archive') => request(`${endpoint}/state`, workflowDefinition, {
      method: 'POST', workspace, body: { operation, revision: item.revision },
    }),
    onSuccess: async (value) => { setItem(value); await invalidate() },
  })
  const policy = useMutation({
    mutationFn: (values: ActionKind[]) => request(`${endpoint}/policy`, workflowRevision, {
      method: 'PATCH', workspace, body: { blocked: values, revision: item.revision },
    }),
    onSuccess: async ({ revision }, values) => { setBlocked(values); setItem((previous) => ({ ...previous, revision })); await invalidate() },
  })
  const validate = useMutation({
    mutationFn: (graph: WorkflowGraph) => request(`${workflowApi}/validate`, validationReply, { method: 'POST', workspace, body: { graph } }),
    onSuccess: (result) => setIssues(result.issues),
  })
  const reload = useMutation({
    mutationFn: () => request(endpoint, workflowDetail, { workspace }),
    onSuccess: (value) => {
      const draft = { name: value.automation.name, graph: value.draft }
      setHistory({ edits: [draft], at: 0 }); setSaved(JSON.stringify(draft)); setItem(value.automation)
      setBlocked(value.blocked); setIssues([]); setNameError(false); save.reset(); publish.reset(); policy.reset(); state.reset(); validate.reset()
      client.setQueryData([...workflowKey(workspace), 'definition', item.id], value)
    },
  })
  const busy = save.isPending || publish.isPending || state.isPending || policy.isPending || validate.isPending || reload.isPending
  const failure = reload.error ?? save.error ?? publish.error ?? state.error ?? policy.error ?? validate.error

  function saveDraft() {
    const name = workflowName.safeParse(edit.name)
    setNameError(!name.success)
    if (!workflowGraph.safeParse(edit.graph).success || !name.success) {
      setIssues(validateWorkflowGraph(edit.graph))
      return
    }
    save.mutate(edit)
  }
  function reset() {
    if (!dirty || window.confirm(t('wfDiscard'))) reload.mutate()
  }
  const activeTrigger = server.active && workflowEntry(server.active)?.config
  const manual = item.activeVersion && activeTrigger?.source === 'manual'
  return <>
    <div className="wf-back"><Link path={workflowPath} className="button secondary">{t('workflows')}</Link></div>
    <PageHeading title={t('wfStudio')} description={t('wfEditorIntro')} />
    <section className="wf-toolbar">
      <label>{t('wfName')}<input maxLength={100} value={edit.name} disabled={!editable || busy}
        onChange={(event) => apply({ ...edit, name: event.target.value })} /></label>
      <div className="wf-actions">
        <span className="wf-chip">{t('wfDraft')} {item.revision}</span>
        <span className="wf-chip">{t('wfPublished')} {item.publishedVersion ?? '—'}</span>
        <span className="wf-chip">{item.archivedAt ? t('wfArchived') : item.activeVersion ? `${t('wfActive')} v${item.activeVersion}` : t('wfOff')}</span>
        {dirty && <span className="wf-chip" data-state="waiting_approval">{t('wfUnsaved')}</span>}
      </div>
      {!editable && <p className="wf-muted">{t('wfNoPermission')}</p>}
      <div className="wf-actions">
        {editable && <>
          <button className="button primary" disabled={busy || !dirty} onClick={saveDraft}>{t('wfSave')}</button>
          <button className="button secondary" disabled={busy} onClick={() => validate.mutate(edit.graph)}>{t('wfCheck')}</button>
          <button className="button secondary" disabled={busy || dirty} onClick={() => {
            const invalid = validateWorkflowGraph(edit.graph)
            setIssues(invalid)
            if (!invalid.length) publish.mutate()
          }}>{t('wfPublish')}</button>
          <button className="button secondary" disabled={busy} onClick={() => setModal('simulate')}>{t('wfSimulate')}</button>
          {item.publishedVersion && item.activeVersion !== item.publishedVersion && <button className="button secondary" disabled={busy || dirty}
            onClick={() => state.mutate('activate')}>{t('wfActivate')}</button>}
          {item.activeVersion && <button className="button secondary" disabled={busy}
            onClick={() => { if (window.confirm(t('wfDisableConfirm'))) state.mutate('disable') }}>{t('wfDisable')}</button>}
          <button className="button secondary" disabled={busy}
            onClick={() => { if (window.confirm(t('wfArchiveConfirm'))) state.mutate('archive') }}>{t('wfArchive')}</button>
        </>}
        {manual && roleCanWrite(workspace.role) && <button className="button secondary" disabled={busy || dirty} onClick={() => setModal(server)}>
          {t('wfRun')}</button>}
      </div>
      {failure && <Notice t={t}>{t(workflowRequestError(failure))}</Notice>}
      {nameError && <Notice t={t}>{t('wfNameRequired')}</Notice>}
      {editable && (failure || server.automation.revision > item.revision) && <button className="button secondary" disabled={busy} onClick={reset}>
        {t('wfRefreshDraft')}</button>}
      {save.isSuccess && !dirty && !failure && <Notice t={t} success>{t('wfSaved')}</Notice>}
      {validate.isSuccess && validate.variables === edit.graph && !validate.data.issues.length && !failure && <Notice t={t} success>{t('wfValid')}</Notice>}
    </section>
    <GraphEditor graph={edit.graph} t={t} issues={issues} editable={editable && !busy} change={(graph) => apply({ ...edit, graph })}
      undo={() => { setHistory((value) => ({ ...value, at: value.at - 1 })); setIssues([]) }}
      redo={() => { setHistory((value) => ({ ...value, at: value.at + 1 })); setIssues([]) }}
      canUndo={history.at > 0} canRedo={history.at + 1 < history.edits.length} />
    {editable && <details className="wf-policy"><summary>{t('wfPolicy')}</summary><p>{t('wfPolicyHint')}</p>
      <div className="wf-actions">{actionKinds.map((kind) => <label className="wf-inline" key={kind}>
        <input type="checkbox" checked={blocked.includes(kind)} disabled={busy}
          onChange={() => policy.mutate(blocked.includes(kind) ? blocked.filter((value) => value !== kind) : [...blocked, kind])} />
        {t('wfBlocked')} · {t(nodeLabels[kind])}
      </label>)}</div>
    </details>}
    <HistoryPanel {...props} id={item.id} />
    {modal === 'simulate' && <Simulation {...props} graph={edit.graph} close={() => setModal(null)} />}
    {modal && modal !== 'simulate' && <Launch {...props} detail={modal} close={() => setModal(null)} />}
  </>
}

function Automation({ id, ...props }: IntakeProps & { id: string }) {
  const { t, workspace } = props
  const detail = useQuery({
    queryKey: [...workflowKey(workspace), 'definition', id],
    queryFn: ({ signal }) => request(`${workflowApi}/${id}`, workflowDetail, { workspace, signal }),
  })
  if (detail.isPending) return <Pending t={t} />
  if (!detail.data) return <Failure t={t} retry={() => void detail.refetch()}>{t(workflowRequestError(detail.error))}</Failure>
  return <StudioEditor {...props} key={id} server={detail.data} />
}

function RunDetails({ id, t, workspace, language }: IntakeProps & { id: string }) {
  const client = useQueryClient()
  const key = [...workflowKey(workspace), 'run', id]
  const endpoint = `${workflowApi}/runs/${id}`
  const detail = useQuery({
    queryKey: key, queryFn: ({ signal }) => request(endpoint, workflowRunDetail, { workspace, signal }),
    refetchInterval: (query) => query.state.data && active(query.state.data.run) ? 10_000 : false,
  })
  const action = useMutation({
    mutationFn: (variables: { operation: 'advance' | 'cancel' | 'approve'; body?: object }) =>
      request(`${endpoint}/${variables.operation}`, workflowRun, { method: 'POST', workspace, body: variables.body }),
    onSettled: () => client.invalidateQueries({ queryKey: workspaceKey(workspace) }),
  })
  if (detail.isPending) return <Pending t={t} />
  if (detail.isError) return <Failure t={t} retry={() => void detail.refetch()}>{t(workflowRequestError(detail.error))}</Failure>
  const { run, graph, steps, attempts, approval, agentRunId, canControl, audit } = detail.data
  const auditLabels = {
    'task.created': 'wfAuditTask', 'deal.stage_changed': 'wfAuditStage', 'action.approved': 'wfAuditApproved',
    'agent.enqueued': 'wfAuditAgentNew', 'agent.reused': 'wfAuditAgentLinked', 'run.cancelled': 'wfAuditCancelled',
  } as const
  const actionNode = approval && graph.nodes.find((item) => item.id === approval.actionNode)
  const eligible = active(run) && canControl
  const duration = new Intl.NumberFormat(language, { style: 'unit', unit: 'second' })
    .format(Math.max(0, (run.finishedAt ?? run.updatedAt) - run.createdAt))
  const now = Math.floor(Date.now() / 1000)
  return <>
    <div className="wf-back"><Link path={`${workflowPath}/${run.workflowId}`} className="button secondary">{t('wfStudio')}</Link></div>
    <PageHeading title={t('wfRunDetail')} description={t('wfRunDesc')} />
    <section className="wf-toolbar">
      <h2>{run.workflowName}</h2>
      <div className="wf-actions"><span className="wf-chip" data-state={run.status}>{workflowStatusText(run.status, t)}</span>
        <span>{t(sourceLabels[run.source])} · v{run.version}</span>
        <span>{t('wfDuration')} · {duration}</span>
      </div>
      {active(run) && <p>{t('wfDue')} · {intakeDate(run.dueAt, language)}</p>}
      {run.errorCode && <Notice t={t}>{workflowDiagnostic(run.errorCode, t)} <code>{run.errorCode}</code></Notice>}
      {action.error && <Notice t={t}>{t(workflowRequestError(action.error))}</Notice>}
      {run.agentOutcome && <p>{t('wfAgentOutcome')} · {t(run.agentOutcome === 'needs_info' ? 'wfNeedsInfo' : 'wfComplete')}</p>}
      {agentRunId && <Link path={`/app/agents/${agentRunId}`}>{t('wfAgentTrace')}</Link>}
      {eligible && <div className="wf-actions">
        <button className="button primary" disabled={action.isPending || run.dueAt > now} onClick={() => action.mutate({ operation: 'advance' })}>
          {t('wfAdvance')}</button>
        <button className="button secondary" disabled={action.isPending} onClick={() => {
          if (window.confirm(t('wfStopConfirm'))) action.mutate({ operation: 'cancel' })
        }}>{t('wfStop')}</button>
      </div>}
    </section>
    {approval && actionNode && <section className="wf-history">
      <h2>{t('wfApproval')}</h2><p>{labelNode(actionNode, t)}
        {actionNode.type === 'stage' && ` · ${t(stageLabels[actionNode.config.stage])}`}</p>
      {actionNode.type === 'task' && <><p>{t('priority')} · {t(taskLabels[actionNode.config.priority])}</p>
        {actionNode.config.description && <p>{actionNode.config.description}</p>}</>}
      {run.leadId && <p>{t('leads')} · <code>{run.leadId}</code></p>}
      {run.dealId && <p>{t('deals')} · <code>{run.dealId}</code> · v{run.dealVersion}</p>}
      <p>{t('wfApprovalUntil')} · {intakeDate(approval.expiresAt, language)}</p>
      <button className="button primary" disabled={action.isPending || approval.expiresAt <= now} onClick={() =>
        action.mutate({ operation: 'approve', body: { nodeId: approval.nodeId, hash: approval.hash } })}>{t('wfApprove')}</button>
    </section>}
    <section className="wf-history">
      <h2>{t('wfBlocks')}</h2>
      {steps.length === 0 && <p className="wf-muted">{workflowStatusText(run.status, t)}</p>}
      <ol className="wf-timeline">{steps.map((step) => {
        const node = graph.nodes.find((item) => item.id === step.nodeId)
        const result = step.result
        return <li key={step.nodeId}><div className="wf-heading"><h3>{node ? labelNode(node, t) : t(nodeLabels[step.type])}</h3>
          <span className="wf-chip" data-state={step.status}>{workflowStatusText(step.status, t)}</span></div>
          <p>{t('wfAttempts')} · {step.attempts}</p>
          {step.errorCode && <p>{workflowDiagnostic(step.errorCode, t)} <code>{step.errorCode}</code></p>}
          {result?.kind === 'condition' && <p>{t('wfOutcome')} · {t(portLabels[result.port])}{result.missing && ` · ${t('wfNoValue')}`}</p>}
          {result?.kind === 'task' && <Link path="/app/tasks">{t('tasks')}</Link>}
          {result?.kind === 'stage' && <p>{t(stageLabels[result.stage])} · v{result.version}</p>}
          {result?.kind === 'agent' && <p>{t('wfUnits')} · {result.estimatedUnits}</p>}
          <ul>{attempts.filter((attempt) => attempt.nodeId === step.nodeId).map((attempt) => <li key={attempt.attempt}>
            #{attempt.attempt} · {workflowStatusText(attempt.status, t)}{attempt.errorCode && <> · <code>{attempt.errorCode}</code></>}
          </li>)}</ul>
        </li>
      })}</ol>
    </section>
    {audit.length > 0 && <section className="wf-history"><h2>{t('wfAudit')}</h2>
      <ul className="wf-runs">{audit.map((entry) => <li key={`${entry.nodeId}:${entry.action}`}>
        <strong>{t(auditLabels[entry.action])}</strong><span>{intakeDate(entry.createdAt, language)}</span>
      </li>)}</ul>
    </section>}
  </>
}

export default function WorkflowStudio({ workflowId, runId, ...props }: IntakeProps & { workflowId?: string; runId?: string }) {
  if (runId) return <RunDetails {...props} id={runId} />
  if (workflowId) return <Automation {...props} id={workflowId} />
  return <AutomationList {...props} />
}
