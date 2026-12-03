import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Plus } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import type { z } from 'zod'
import { clientListSchema, dealListSchema } from '../../../packages/shared/src/index.js'
import {
  assigneesSchema, createTaskSchema, leadListSchema, taskListSchema, taskSchema, updateTaskSchema,
  type Task,
} from '../../../packages/shared/src/intake.js'
import { ApiError, errorMessage, request } from './api'
import { usePage, workspaceKey } from './crm'
import type { MessageKey } from './i18n'
import { intakeDate, IntakeList, useIntakeList, type IntakeProps, type List } from './intake-ui'
import { Dialog, Failure, Link, Notice, PageHeading, Pagination, Pending, SearchField, useCreateKey, useDebounce } from './ui'

const statuses = {
  open: 'taskOpen',
  in_progress: 'taskInProgress',
  completed: 'taskCompleted',
} as const satisfies Record<Task['status'], MessageKey>
const priorities = {
  low: 'priorityLow',
  normal: 'priorityNormal',
  high: 'priorityHigh',
  urgent: 'priorityUrgent',
} as const satisfies Record<Task['priority'], MessageKey>

function choiceValues(values: Record<string, MessageKey>, t: IntakeProps['t']) {
  return Object.entries(values).map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)
}

function useAssignees(workspace: IntakeProps['workspace']) {
  return useQuery({
    queryKey: [...workspaceKey(workspace), 'intake', 'assignees'],
    queryFn: ({ signal }) => request('/api/intake/assignees', assigneesSchema, { signal, workspace }),
  })
}

function localTime(timestamp: number) {
  const time = new Date(timestamp * 1000)
  return new Date(time.getTime() - time.getTimezoneOffset() * 60_000).toISOString().slice(0, 19)
}

function RelationSelect<T extends { id: string }>({ workspace, t, name, label, endpoint, schema, title, initial, enabled }: {
  workspace: IntakeProps['workspace']
  t: IntakeProps['t']
  name: string
  label: MessageKey
  endpoint: string
  schema: z.ZodType<List<T>>
  title: (item: T) => string
  initial: string | null
  enabled: boolean
}) {
  const [selected, setSelected] = useState<{ id: string; title: string } | null>(initial ? { id: initial, title: initial } : null)
  const [search, setSearch] = useState('')
  const page = usePage()
  const q = useDebounce(search.trim())
  const params = new URLSearchParams({ limit: '10' })
  if (q) params.set('q', q)
  if (page.cursor) params.set('cursor', page.cursor)
  const query = useQuery({
    queryKey: [...workspaceKey(workspace), 'intake', 'task-options', endpoint, params.toString()],
    queryFn: ({ signal }) => request(`${endpoint}?${params.toString()}`, schema, { signal, workspace }),
    enabled,
  })
  const options = query.data?.items ?? []
  return <div className="intake-relation">
    <SearchField label={`${t(label)} · ${t('tasksSearch')}`} placeholder={t(label)} value={search} setValue={(value) => { page.reset(); setSearch(value) }} t={t} />
    <label>{t(label)}
      <select name={name} value={selected?.id ?? ''} onChange={(event) => {
        const record = options.find((item) => item.id === event.target.value)
        setSelected(record ? { id: record.id, title: title(record) } : event.target.value ? selected : null)
      }}>
        <option value="">{t('noRelations')}</option>
        {selected && !options.some(({ id }) => id === selected.id) && <option value={selected.id}>{selected.title}</option>}
        {options.map((record) => <option value={record.id} key={record.id}>{title(record)}</option>)}
      </select>
    </label>
    {enabled && query.isPending && <Pending t={t} />}
    {query.isError && <Failure t={t} retry={() => void query.refetch()}>{t(errorMessage(query.error))}</Failure>}
    {query.data && !options.length && <p className="form-note">{t('noRelationAvailable')}</p>}
    <Pagination t={t} position={page.position} previous={page.position ? page.back : undefined} next={query.data?.nextCursor ? () => { if (query.data?.nextCursor) page.advance(query.data.nextCursor) } : undefined} />
  </div>
}

function TaskEditor({ task, close, done, t, workspace }: IntakeProps & { task: Task | null; close: () => void; done: () => void }) {
  const keyFor = useCreateKey()
  const [invalid, setInvalid] = useState(false)
  const [relations, setRelations] = useState(false)
  const client = useQueryClient()
  const assignees = useAssignees(workspace)
  const automatic = task?.origin === 'lead'
  const save = useMutation({
    mutationFn: (data: z.infer<typeof createTaskSchema>) => {
      if (!task) return request('/api/intake/tasks', taskSchema, { method: 'POST', body: data, idempotencyKey: keyFor(data), workspace })
      const { clientId, leadId, dealId, ...fields } = data
      const values = automatic ? fields : { ...fields, clientId, leadId, dealId }
      return request(`/api/intake/tasks/${task.id}`, taskSchema, { method: 'PATCH', body: updateTaskSchema.parse({ ...values, version: task.version }), workspace })
    },
    onSuccess: done,
    onError: (error) => {
      if (error instanceof ApiError && error.status === 409) void client.invalidateQueries({ queryKey: [...workspaceKey(workspace), 'intake', 'tasks'] })
    },
  })

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (save.isPending) return
    const fields = new FormData(event.currentTarget)
    const text = (field: string) => String(fields.get(field) ?? '')
    const related = automatic ? {} : {
      clientId: text('clientId') || null,
      leadId: text('leadId') || null,
      dealId: text('dealId') || null,
    }
    const due = text('dueAt')
    const result = createTaskSchema.safeParse({
      title: text('title'),
      description: text('description'),
      priority: text('priority'),
      status: text('status'),
      assigneeId: text('assigneeId') || null,
      dueAt: due ? new Date(due).getTime() / 1000 : null,
      ...related,
    })
    setInvalid(!result.success)
    if (result.success) save.mutate(result.data)
  }

  function closeEditor() {
    if (!save.isPending) close()
  }

  const assigneeOptions = assignees.data?.items ?? []
  return <Dialog t={t} title={t(task ? 'taskEdit' : 'taskAdd')} onClose={closeEditor}>
    <form className="editor" onSubmit={submit}>
      {(invalid || save.error) && <Notice t={t}>{t(invalid ? 'invalid' : errorMessage(save.error))}</Notice>}
      <label>{t('taskTitle')}<input name="title" required maxLength={200} defaultValue={task?.title} /></label>
      <label>{t('taskDescription')}<textarea name="description" rows={3} maxLength={2000} defaultValue={task?.description} /></label>
      <div className="form-row">
        <label>{t('status')}<select name="status" defaultValue={task?.status ?? 'open'}>{choiceValues(statuses, t)}</select></label>
        <label>{t('priority')}<select name="priority" defaultValue={task?.priority ?? 'normal'}>{choiceValues(priorities, t)}</select></label>
      </div>
      <div className="form-row">
        <label>{t('taskAssignee')}<select name="assigneeId" defaultValue={task?.assigneeId ?? ''}>
          <option value="">{t('noAssignee')}</option>
          {task?.assigneeId && !assigneeOptions.some(({ id }) => id === task.assigneeId) && <option value={task.assigneeId}>{task.assigneeId}</option>}
          {assigneeOptions.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select></label>
        <label>{t('taskDue')}<input name="dueAt" type="datetime-local" step="1" defaultValue={task?.dueAt === null || task?.dueAt === undefined ? '' : localTime(task.dueAt)} /></label>
      </div>
      {assignees.isPending && <Pending t={t} />}
      {assignees.isError && <Failure t={t} retry={() => void assignees.refetch()}>{t(errorMessage(assignees.error))}</Failure>}
      {!automatic && <details className="intake-picker" onToggle={(event) => setRelations(event.currentTarget.open)}>
        <summary>{t('taskRelations')}</summary>
        <div className="intake-relation-stack">
          <RelationSelect workspace={workspace} t={t} name="clientId" label="linkedClient" endpoint="/api/crm/clients" schema={clientListSchema} title={(client) => client.name} initial={task?.clientId ?? null} enabled={relations} />
          <RelationSelect workspace={workspace} t={t} name="leadId" label="linkedLead" endpoint="/api/intake/leads" schema={leadListSchema} title={(lead) => lead.subject} initial={task?.leadId ?? null} enabled={relations} />
          <RelationSelect workspace={workspace} t={t} name="dealId" label="linkedDeal" endpoint="/api/crm/deals" schema={dealListSchema} title={(deal) => deal.title} initial={task?.dealId ?? null} enabled={relations} />
        </div>
      </details>}
      <footer className="dialog-actions">
        <button className="button secondary" type="button" onClick={closeEditor} disabled={save.isPending}>{t('cancel')}</button>
        <button className="button primary" type="submit" disabled={save.isPending}>{t(save.isPending ? 'saving' : 'save')}</button>
      </footer>
    </form>
  </Dialog>
}

export default function Tasks(props: IntakeProps) {
  const { t, language, workspace } = props
  const client = useQueryClient()
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState('')
  const [priority, setPriority] = useState('')
  const [assigneeId, setAssignee] = useState('')
  const [overdue, setOverdue] = useState(false)
  const [editor, setEditor] = useState<Task | null | undefined>()
  const [saved, setSaved] = useState(false)
  const [selected, setSelected] = useState<Task | null>(null)
  const q = useDebounce(search.trim())
  const assignees = useAssignees(workspace)
  const list = useIntakeList(workspace, 'tasks', taskListSchema, { q, status, priority, assigneeId, overdue: overdue ? 'true' : '' })
  const canWrite = workspace.role === 'owner' || workspace.role === 'admin' || workspace.role === 'manager'
  const names = new Map(assignees.data?.items.map(({ id, name }) => [id, name]))
  const filtered = Boolean(q || status || priority || assigneeId || overdue)
  const detail = useQuery({
    queryKey: [...workspaceKey(workspace), 'intake', 'task', selected?.id],
    queryFn: ({ signal }) => request(`/api/intake/tasks/${selected?.id}`, taskSchema, { signal, workspace }),
    enabled: selected !== null,
  })

  const add = <button className="button primary" type="button" onClick={() => { setSaved(false); setEditor(null) }}><Plus size={18} aria-hidden="true" />{t('taskAdd')}</button>
  return <>
    <PageHeading title={t('tasks')} description={t('tasksDescription')}>{canWrite && add}</PageHeading>
    {saved && <Notice t={t} success onDismiss={() => setSaved(false)}>{t('taskSaved')}</Notice>}
    <div className="tools intake-filters">
      <SearchField label={t('tasksSearch')} placeholder={t('taskTitle')} t={t} value={search} setValue={(value) => { list.page.reset(); setSearch(value) }} />
      <select aria-label={t('status')} value={status} onChange={(event) => { list.page.reset(); setStatus(event.target.value) }}>
        <option value="">{t('allStatuses')}</option>{choiceValues(statuses, t)}
      </select>
      <select aria-label={t('priority')} value={priority} onChange={(event) => { list.page.reset(); setPriority(event.target.value) }}>
        <option value="">{t('allPriorities')}</option>{choiceValues(priorities, t)}
      </select>
      <select aria-label={t('taskAssignee')} value={assigneeId} onChange={(event) => { list.page.reset(); setAssignee(event.target.value) }}>
        <option value="">{t('anyAssignee')}</option>
        {assignees.data?.items.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select>
      <label className="intake-filter-check"><input type="checkbox" checked={overdue} onChange={(event) => { list.page.reset(); setOverdue(event.target.checked) }} />{t('overdue')}</label>
    </div>
    {assignees.isError && <Failure t={t} retry={() => void assignees.refetch()}>{t(errorMessage(assignees.error))}</Failure>}
    <IntakeList list={list} t={t} empty="noTasks" filtered={filtered}>{(items) => <ul className="intake-list">
      {items.map((task) => {
        const late = task.status !== 'completed' && task.dueAt !== null && task.dueAt * 1000 < Date.now()
        return <li className="intake-card" key={task.id}>
          <div className="intake-row-heading">
            <h2><button className="intake-title-button" type="button" onClick={() => setSelected(task)}>{task.title}</button></h2>
            <span className={`intake-badge ${task.status === 'completed' ? 'is-active' : ''}`}>{t(statuses[task.status])}</span>
          </div>
          <div className="intake-meta">
            <span>{t(priorities[task.priority])}</span>
            <span>{task.assigneeId ? names.get(task.assigneeId) ?? task.assigneeId : t('noAssignee')}</span>
            {task.dueAt !== null && <span className={late ? 'intake-late' : ''}>{t(late ? 'overdue' : 'taskDue')} · {intakeDate(task.dueAt, language)}</span>}
            {task.origin === 'lead' && <span>{t('taskOrigin')}</span>}
          </div>
          {(task.leadId || canWrite) && <div className="intake-actions">
            {task.leadId && <Link className="button secondary" path={`/app/leads/${task.leadId}`}>{t('linkedLead')}</Link>}
            {canWrite && <button className="button secondary" type="button" onClick={() => { setSaved(false); setEditor(task) }}>{t('edit')}</button>}
          </div>}
        </li>
      })}
    </ul>}</IntakeList>
    {selected && <Dialog t={t} title={detail.data?.title ?? selected.title} onClose={() => setSelected(null)}>
      <div className="editor">
        {detail.isPending && <Pending t={t} />}
        {detail.isError && <Failure t={t} retry={() => void detail.refetch()}>{t(errorMessage(detail.error))}</Failure>}
        {detail.data && <>
          {detail.data.description && <p className="intake-plain">{detail.data.description}</p>}
          <dl className="intake-detail-grid">
            <dt>{t('status')}</dt><dd>{t(statuses[detail.data.status])}</dd>
            <dt>{t('priority')}</dt><dd>{t(priorities[detail.data.priority])}</dd>
            <dt>{t('created')}</dt><dd>{intakeDate(detail.data.createdAt, language)}</dd>
            <dt>{t('taskAssignee')}</dt><dd>{detail.data.assigneeId ? names.get(detail.data.assigneeId) ?? detail.data.assigneeId : t('noAssignee')}</dd>
            {detail.data.dueAt !== null && <><dt>{t('taskDue')}</dt><dd>{intakeDate(detail.data.dueAt, language)}</dd></>}
            {detail.data.clientId && <><dt>{t('linkedClient')}</dt><dd><Link path="/app/clients" >{detail.data.clientId}</Link></dd></>}
            {detail.data.dealId && <><dt>{t('linkedDeal')}</dt><dd><Link path="/app/deals">{detail.data.dealId}</Link></dd></>}
            {detail.data.leadId && <><dt>{t('linkedLead')}</dt><dd><Link path={`/app/leads/${detail.data.leadId}`}>{detail.data.leadId}</Link></dd></>}
          </dl>
          {canWrite && <button className="button secondary" type="button" onClick={() => { setEditor(detail.data); setSelected(null) }}>{t('edit')}</button>}
        </>}
      </div>
    </Dialog>}
    {editor !== undefined && <TaskEditor {...props} task={editor} close={() => setEditor(undefined)} done={() => {
      setEditor(undefined)
      setSaved(true)
      void client.invalidateQueries({ queryKey: [...workspaceKey(workspace), 'intake'] })
    }} />}
  </>
}
