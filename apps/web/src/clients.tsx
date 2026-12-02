import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Pencil, Plus, Users } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { clientListSchema, clientSchema, createClientSchema, updateClientSchema, type Client, type Session } from '../../../packages/shared/src/index.js'
import { ApiError, errorMessage, request } from './api'
import { formatDate, queryString, usePage, workspaceKey } from './crm'
import type { Language, Translate } from './i18n'
import { Dialog, Empty, Failure, Notice, PageHeading, Pagination, Pending, SearchField, useCreateKey, useDebounce } from './ui'

function ClientEditor({ client, onClose, onSave, t, workspace }: { client: Client | null; workspace: Session; onClose: () => void; onSave: () => void; t: Translate }) {
  const queryClient = useQueryClient()
  const getKey = useCreateKey()
  const [invalid, setInvalid] = useState(false)
  const mutation = useMutation({
    mutationFn: (values: { name: string; email: string | null; company: string | null; phone: string | null }) => {
      if (client) {
        const body = updateClientSchema.parse({ ...values, version: client.version })
        return request(`/api/crm/clients/${client.id}`, clientSchema, { method: 'PATCH', body, workspace })
      }
      const body = createClientSchema.parse(values)
      return request('/api/crm/clients', clientSchema, { method: 'POST', body, idempotencyKey: getKey(body), workspace })
    },
    onSuccess: onSave,
    onError: (error) => { if (error instanceof ApiError && error.status === 409) void queryClient.invalidateQueries({ queryKey: [...workspaceKey(workspace), 'clients'] }) },
  })

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (mutation.isPending) return
    const form = new FormData(event.currentTarget)
    const text = (field: string) => String(form.get(field) ?? '').trim()
    const values = { name: text('name'), email: text('email') || null, company: text('company') || null, phone: text('phone') || null }
    const valid = createClientSchema.safeParse(values)
    setInvalid(!valid.success)
    if (valid.success) mutation.mutate(values)
  }

  function close() {
    if (!mutation.isPending) onClose()
  }

  return <Dialog title={t(client ? 'editClient' : 'addClient')} t={t} onClose={close}>
    <form className="editor" onSubmit={submit}>
      <p className="form-note">{t('fieldRequired')}</p>
      {(invalid || mutation.error) && <Notice t={t}>{t(invalid ? 'invalid' : errorMessage(mutation.error))}</Notice>}
      <label>{t('clientName')} *<input name="name" required maxLength={160} defaultValue={client?.name} autoComplete="off" /></label>
      <label>{t('company')}<input name="company" maxLength={160} defaultValue={client?.company ?? ''} autoComplete="off" /></label>
      <div className="form-row">
        <label>{t('email')}<input name="email" type="email" maxLength={254} defaultValue={client?.email ?? ''} autoComplete="off" /></label>
        <label>{t('phone')}<input name="phone" type="tel" maxLength={40} defaultValue={client?.phone ?? ''} autoComplete="off" /></label>
      </div>
      <footer className="dialog-actions"><button type="button" className="button secondary" onClick={close} disabled={mutation.isPending}>{t('cancel')}</button><button type="submit" className="button primary" disabled={mutation.isPending}>{t(mutation.isPending ? 'saving' : 'save')}</button></footer>
    </form>
  </Dialog>
}

function ContactName({ client }: { client: Client }) {
  return <div className="contact-name"><span className="contact-avatar" aria-hidden="true">{client.name.trim().charAt(0).toUpperCase()}</span><strong>{client.name}</strong></div>
}

export default function Clients({ t, language, canWrite, workspace }: { t: Translate; language: Language; canWrite: boolean; workspace: Session }) {
  const queryClient = useQueryClient()
  const [search, setSearch] = useState('')
  const [editor, setEditor] = useState<Client | null | undefined>()
  const [saved, setSaved] = useState(false)
  const filter = useDebounce(search.trim())
  const page = usePage()
  const clientList = useQuery({
    queryKey: [...workspaceKey(workspace), 'clients', filter, page.cursor],
    queryFn: ({ signal }) => request(`/api/crm/clients${queryString({ search: filter, cursor: page.cursor })}`, clientListSchema, { signal, workspace }),
  })
  const addButton = <button type="button" className="button primary" onClick={() => setEditor(null)}><Plus size={17} aria-hidden="true" />{t('addClient')}</button>
  const setFilter = (value: string) => { setSearch(value); page.reset() }

  function savedClient() {
    setEditor(undefined)
    setSaved(true)
    void queryClient.invalidateQueries({ queryKey: workspaceKey(workspace) })
  }

  return <>
    <PageHeading title={t('clients')} description={t('clientsDescription')}>{canWrite && addButton}</PageHeading>
    {saved && <Notice t={t} success onDismiss={() => setSaved(false)}>{t('clientSaved')}</Notice>}
    <div className="tools"><SearchField value={search} setValue={setFilter} label={t('searchClients')} placeholder={t('clientSearchPlaceholder')} t={t} /></div>
    {clientList.isPending && <Pending t={t} />}
    {clientList.isError && <Failure t={t} retry={() => void clientList.refetch()}>{t(errorMessage(clientList.error))}</Failure>}
    {clientList.data?.items.length === 0 && <Empty icon={<Users aria-hidden="true" />} title={t(filter ? 'noResults' : 'noClients')}>
      {t(filter ? 'changeSearch' : canWrite ? 'firstClient' : 'emptyWorkspace')}
    </Empty>}
    {!!clientList.data?.items.length && <div className="table-wrap">
      <table className="client-table" aria-label={t('clients')}>
        <thead><tr><th scope="col">{t('clientName')}</th><th scope="col">{t('company')}</th><th scope="col">{t('email')}</th><th scope="col">{t('phone')}</th><th scope="col">{t('updated')}</th>{canWrite && <th scope="col"><span className="visually-hidden">{t('action')}</span></th>}</tr></thead>
        <tbody>{clientList.data.items.map((client) => <tr key={client.id}>
          <td><ContactName client={client} /></td><td data-label={t('company')}>{client.company ?? t('emptyValue')}</td><td data-label={t('email')}>{client.email ?? t('emptyValue')}</td>
          <td data-label={t('phone')}>{client.phone ?? t('emptyValue')}</td><td data-label={t('updated')}>{formatDate(client.updatedAt, language)}</td>
          {canWrite && <td className="edit-cell"><button className="icon-button" type="button" title={t('edit')} aria-label={`${t('editClient')} ${client.name}`} onClick={() => setEditor(client)}><Pencil size={17} /></button></td>}
        </tr>)}</tbody>
      </table>
    </div>}
    <Pagination t={t} position={page.position} previous={page.position > 0 ? page.back : undefined} next={clientList.data?.nextCursor ? () => { if (clientList.data?.nextCursor) page.advance(clientList.data.nextCursor) } : undefined} />
    {editor !== undefined && <ClientEditor client={editor} t={t} workspace={workspace} onClose={() => setEditor(undefined)} onSave={savedClient} />}
  </>
}
