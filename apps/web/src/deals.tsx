import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { BriefcaseBusiness, GripVertical, Pencil, Plus } from 'lucide-react'
import { useState, type DragEvent, type FormEvent } from 'react'
import { clientListSchema, createDealSchema, dealListSchema, dealSchema, dealStages, updateDealSchema, type Deal, type DealStage, type Session } from '../../../packages/shared/src/index.js'
import { ApiError, errorMessage, request } from './api'
import { formatAmount, queryString, stageLabels, usePage, workspaceKey } from './crm'
import type { Language, Translate } from './i18n'
import { Dialog, Empty, Failure, Link, Notice, PageHeading, Pagination, Pending, SearchField, useCreateKey, useDebounce } from './ui'

type DealValues = { clientId: string; title: string; amount: number; stage: DealStage }

function StageOptions({ t }: { t: Translate }) {
  return dealStages.map((stage) => <option key={stage} value={stage}>{t(stageLabels[stage])}</option>)
}

function ClientSelect({ selected, setSelected, t, workspace }: { workspace: Session; selected: { id: string; name: string } | null; setSelected: (value: { id: string; name: string } | null) => void; t: Translate }) {
  const [search, setSearch] = useState('')
  const filter = useDebounce(search.trim())
  const page = usePage()
  const clients = useQuery({
    queryKey: [...workspaceKey(workspace), 'clients', 'select', filter, page.cursor],
    queryFn: ({ signal }) => request(`/api/crm/clients${queryString({ search: filter, cursor: page.cursor })}`, clientListSchema, { signal, workspace }),
  })
  const options = [...(clients.data?.items ?? [])]
  const addSelected = selected && !options.some((item) => item.id === selected.id)

  return <div className="client-picker">
    <SearchField value={search} setValue={(value) => { page.reset(); setSearch(value) }} label={t('searchClients')} placeholder={t('clientSearchPlaceholder')} t={t} />
    <label>{t('client')} *<select required name="clientId" value={selected?.id ?? ''} onChange={(event) => {
      setSelected(options.find(({ id }) => id === event.target.value) ?? null)
    }}>
      <option value="">{t('noClient')}</option>
      {addSelected && <option value={selected.id}>{selected.name}</option>}
      {options.map(({ id, name, email }) => <option key={id} value={id}>{email ? `${name} (${email})` : name}</option>)}
    </select></label>
    {clients.isPending && <Pending t={t} />}
    {clients.isError && <Failure t={t} retry={() => void clients.refetch()}>{t(errorMessage(clients.error, 'clientSelectionError'))}</Failure>}
    {clients.data?.items.length === 0 && !filter && !selected && <Link path="/app/clients" className="back-link">{t('addClient')}</Link>}
    <Pagination t={t} position={page.position} previous={page.position ? page.back : undefined} next={clients.data?.nextCursor ? () => { if (clients.data?.nextCursor) page.advance(clients.data.nextCursor) } : undefined} />
  </div>
}

function parseAmount(value: string) {
  const match = /^(\d{1,12})(?:[,.](\d{1,2}))?$/.exec(value.trim())
  if (!match) return NaN
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'))
}

function DealEditor({ deal, defaultStage, onClose, onSave, t, workspace }: { workspace: Session; deal: Deal | null; defaultStage: DealStage; onClose: () => void; onSave: () => void; t: Translate }) {
  const queryClient = useQueryClient()
  const getKey = useCreateKey()
  const [selected, setSelected] = useState(deal ? { id: deal.clientId, name: deal.clientName } : null)
  const [invalid, setInvalid] = useState(false)
  const mutation = useMutation({
    mutationFn: (values: DealValues) => {
      if (deal) return request(`/api/crm/deals/${deal.id}`, dealSchema, { method: 'PATCH', body: updateDealSchema.parse({ ...values, version: deal.version }), workspace })
      const body = createDealSchema.parse(values)
      return request('/api/crm/deals', dealSchema, { method: 'POST', body, idempotencyKey: getKey(body), workspace })
    },
    onSuccess: onSave,
    onError: (error) => { if (error instanceof ApiError && error.status === 409) void queryClient.invalidateQueries({ queryKey: [...workspaceKey(workspace), 'deals'] }) },
  })

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (mutation.isPending) return
    const form = new FormData(event.currentTarget)
    const values = { clientId: String(form.get('clientId') ?? ''), title: String(form.get('title') ?? '').trim(), amount: parseAmount(String(form.get('amount') ?? '')), stage: form.get('stage') }
    const result = createDealSchema.safeParse(values)
    setInvalid(!result.success)
    if (result.success) mutation.mutate({ ...result.data, stage: result.data.stage ?? defaultStage })
  }

  function close() {
    if (!mutation.isPending) onClose()
  }

  return <Dialog title={t(deal ? 'editDeal' : 'addDeal')} t={t} onClose={close}>
    <form className="editor" onSubmit={submit}>
      <p className="form-note">{t('fieldRequired')}</p>
      {(invalid || mutation.error) && <Notice t={t}>{t(invalid ? 'invalid' : errorMessage(mutation.error))}</Notice>}
      <label>{t('dealTitle')} *<input name="title" required maxLength={200} defaultValue={deal?.title} autoComplete="off" /></label>
      <ClientSelect selected={selected} setSelected={setSelected} t={t} workspace={workspace} />
      <div className="form-row">
        <label>{t('amount')} (RUB) *<input name="amount" inputMode="decimal" required autoComplete="off" maxLength={15} defaultValue={deal ? (deal.amount / 100).toFixed(2) : '0'} /></label>
        <label>{t('stage')} *<select name="stage" defaultValue={deal?.stage ?? defaultStage}><StageOptions t={t} /></select></label>
      </div>
      <footer className="dialog-actions"><button type="button" className="button secondary" onClick={close} disabled={mutation.isPending}>{t('cancel')}</button><button type="submit" className="button primary" disabled={!selected || mutation.isPending}>{t(mutation.isPending ? 'saving' : 'save')}</button></footer>
    </form>
  </Dialog>
}

function DealCard({ deal, t, language, canWrite, busy, edit, move, startDrag, endDrag }: { deal: Deal; t: Translate; language: Language; canWrite: boolean; busy: boolean; edit: () => void; move: (stage: DealStage) => void; startDrag: (event: DragEvent<HTMLElement>) => void; endDrag: () => void }) {
  return <article className="deal-card" draggable={canWrite && !busy} onDragStart={startDrag} onDragEnd={endDrag}>
    <div className="deal-card-title"><h3>{deal.title}</h3>{canWrite && <GripVertical className="grab" size={17} aria-hidden="true" />}</div>
    <p>{deal.clientName}</p><strong>{formatAmount(deal.amount, language)}</strong>
    {canWrite && <div className="deal-actions">
      <select aria-label={`${t('moveDeal')} ${deal.title}`} value={deal.stage} onChange={(event) => move(event.target.value as DealStage)} disabled={busy}><StageOptions t={t} /></select>
      <button type="button" className="icon-button" aria-label={`${t('editDeal')} ${deal.title}`} title={t('editDeal')} onClick={edit} disabled={busy}><Pencil size={16} /></button>
    </div>}
  </article>
}

export default function Deals({ t, language, canWrite, workspace }: { t: Translate; language: Language; canWrite: boolean; workspace: Session }) {
  const queryClient = useQueryClient()
  const [search, setSearch] = useState('')
  const [stage, setStage] = useState<DealStage | ''>('')
  const [editor, setEditor] = useState<Deal | null | undefined>()
  const [notice, setNotice] = useState<'dealSaved' | 'dealMoved' | null>(null)
  const [dragging, setDragging] = useState<string | null>(null)
  const [hover, setHover] = useState<DealStage | null>(null)
  const filter = useDebounce(search.trim())
  const page = usePage()
  const listKey = [...workspaceKey(workspace), 'deals', filter, stage, page.cursor] as const
  const deals = useQuery({
    queryKey: listKey,
    queryFn: ({ signal }) => request(`/api/crm/deals${queryString({ search: filter, cursor: page.cursor, stage })}`, dealListSchema, { signal, workspace }),
  })
  const moveDeal = useMutation({
    mutationFn: ({ deal, target }: { deal: Deal; target: DealStage }) => request(`/api/crm/deals/${deal.id}`, dealSchema, { method: 'PATCH', body: updateDealSchema.parse({ stage: target, version: deal.version }), workspace }),
    onMutate: async ({ deal, target }) => {
      await queryClient.cancelQueries({ queryKey: listKey })
      const previous = deals.data
      if (previous) queryClient.setQueryData(listKey, {
        ...previous,
        items: previous.items.flatMap((item) => {
          if (item.id !== deal.id) return [item]
          if (stage && stage !== target) return []
          return [{ ...item, stage: target }]
        }),
      })
      return { previous, key: listKey }
    },
    onError: (error, _variables, context) => {
      const sessionChanged = error instanceof ApiError && (error.status === 401 || error.code === 'WORKSPACE_CHANGED')
      if (!sessionChanged && context?.previous) queryClient.setQueryData(context.key, context.previous)
      if (error instanceof ApiError && error.status === 409) void queryClient.invalidateQueries({ queryKey: [...workspaceKey(workspace), 'deals'] })
    },
    onSuccess: () => {
      setNotice('dealMoved')
      return queryClient.invalidateQueries({ queryKey: workspaceKey(workspace) })
    },
  })

  function saveDeal() {
    setEditor(undefined)
    setNotice('dealSaved')
    void queryClient.invalidateQueries({ queryKey: workspaceKey(workspace) })
  }

  function move(deal: Deal, target: DealStage) {
    if (!canWrite || moveDeal.isPending || deal.stage === target) return
    setNotice(null)
    moveDeal.mutate({ deal, target })
  }

  function drop(event: DragEvent<HTMLElement>, target: DealStage) {
    if (!dragging) return
    event.preventDefault()
    const deal = deals.data?.items.find(({ id }) => id === dragging)
    setHover(null)
    setDragging(null)
    if (deal) move(deal, target)
  }

  const addButton = <button type="button" className="button primary" onClick={() => setEditor(null)}><Plus size={17} aria-hidden="true" />{t('addDeal')}</button>
  const stages = stage ? [stage] : dealStages
  const hasFilter = Boolean(filter || stage)

  return <>
    <PageHeading title={t('deals')} description={t('dealsDescription')}>{canWrite && addButton}</PageHeading>
    {notice && <Notice t={t} success onDismiss={() => setNotice(null)}>{t(notice)}</Notice>}
    {moveDeal.error && <Notice t={t} onDismiss={moveDeal.reset}>{t(errorMessage(moveDeal.error))}</Notice>}
    <div className="tools">
      <SearchField value={search} setValue={(value) => { setSearch(value); page.reset() }} label={t('searchDeals')} placeholder={t('dealSearchPlaceholder')} t={t} />
      <select aria-label={t('stage')} value={stage} onChange={(event) => { setStage(event.target.value as DealStage | ''); page.reset() }}><option value="">{t('allStages')}</option><StageOptions t={t} /></select>
    </div>
    {deals.isPending && <Pending t={t} />}
    {deals.isError && <Failure t={t} retry={() => void deals.refetch()}>{t(errorMessage(deals.error))}</Failure>}
    {deals.data?.items.length === 0 && <Empty icon={<BriefcaseBusiness aria-hidden="true" />} title={t(hasFilter ? 'noResults' : 'noDeals')}>
      {t(hasFilter ? 'changeSearch' : canWrite ? 'firstDeal' : 'emptyWorkspace')}
    </Empty>}
    {!!deals.data?.items.length && <div className={`board ${stage ? 'single-stage' : ''}`} aria-label={t('pipeline')}>
      {stages.map((target) => {
        const cards = deals.data.items.filter(({ stage: current }) => current === target)
        return <section className={`lane ${hover === target ? 'drop-zone' : ''}`} key={target} aria-labelledby={`lane-${target}`}
          onDragOver={(event) => { if (dragging) { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; setHover(target) } }}
          onDrop={(event) => drop(event, target)}>
          <header><span className={`stage-dot ${target}`} aria-hidden="true" /><h2 id={`lane-${target}`}>{t(stageLabels[target])}</h2><span>{cards.length}</span></header>
          {cards.map((deal) => <DealCard key={deal.id} deal={deal} t={t} language={language} canWrite={canWrite} busy={moveDeal.isPending} edit={() => setEditor(deal)} move={(next) => move(deal, next)}
            startDrag={(event) => { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', deal.id); setDragging(deal.id) }} endDrag={() => { setDragging(null); setHover(null) }} />)}
          {!cards.length && <p className="lane-empty">{t('noStageDeals')}</p>}
        </section>
      })}
    </div>}
    <Pagination t={t} position={page.position} previous={page.position ? page.back : undefined} next={deals.data?.nextCursor ? () => { if (deals.data?.nextCursor) page.advance(deals.data.nextCursor) } : undefined} />
    {editor !== undefined && <DealEditor deal={editor} defaultStage={stage || 'new'} t={t} workspace={workspace} onClose={() => setEditor(undefined)} onSave={saveDeal} />}
  </>
}
