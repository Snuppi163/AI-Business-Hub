import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Plus } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import type { z } from 'zod'
import { createSourceSchema, sourceListSchema, sourceSchema, updateSourceSchema } from '../../../packages/shared/src/intake.js'
import { ApiError, errorMessage, request } from './api'
import { workspaceKey } from './crm'
import { IntakeList, useIntakeList, type IntakeProps } from './intake-ui'
import { Dialog, Notice, PageHeading, useCreateKey } from './ui'

type Source = z.infer<typeof sourceSchema>

function SourceEditor({ source, done, close, t, workspace }: IntakeProps & { source: Source | null; done: () => void; close: () => void }) {
  const keyFor = useCreateKey()
  const [invalid, setInvalid] = useState(false)
  const client = useQueryClient()
  const save = useMutation({
    mutationFn: (data: z.infer<typeof createSourceSchema>) => source
      ? request(`/api/intake/sources/${source.id}`, sourceSchema, { method: 'PATCH', body: updateSourceSchema.parse({ ...data, version: source.version }), workspace })
      : request('/api/intake/sources', sourceSchema, { method: 'POST', body: data, idempotencyKey: keyFor(data), workspace }),
    onSuccess: done,
    onError: (error) => {
      if (error instanceof ApiError && error.status === 409) void client.invalidateQueries({ queryKey: [...workspaceKey(workspace), 'intake', 'sources'] })
    },
  })

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (save.isPending) return
    const fields = new FormData(event.currentTarget)
    const result = createSourceSchema.safeParse({
      name: fields.get('name'),
      consentText: fields.get('consentText'),
      companyEnabled: fields.has('companyEnabled'),
      utmEnabled: fields.has('utmEnabled'),
      active: fields.has('active'),
    })
    setInvalid(!result.success)
    if (result.success) save.mutate(result.data)
  }

  function closeEditor() {
    if (!save.isPending) close()
  }

  return <Dialog t={t} title={t(source ? 'editSource' : 'createSource')} onClose={closeEditor}>
    <form className="editor" onSubmit={submit}>
      {(invalid || save.error) && <Notice t={t}>{t(invalid ? 'invalid' : errorMessage(save.error))}</Notice>}
      <label>{t('sourceTitle')}<input name="name" maxLength={120} required defaultValue={source?.name} /></label>
      <label>{t('consentText')}<textarea name="consentText" maxLength={1000} rows={4} required defaultValue={source?.consentText} /></label>
      <div className="intake-checklist">
        <label><input type="checkbox" name="companyEnabled" defaultChecked={source?.companyEnabled ?? true} />{t('sourceCompany')}</label>
        <label><input type="checkbox" name="utmEnabled" defaultChecked={source?.utmEnabled ?? false} />{t('sourceUtm')}</label>
        <label><input type="checkbox" name="active" defaultChecked={source?.active ?? false} />{t('sourceEnabled')}</label>
      </div>
      <footer className="dialog-actions">
        <button className="button secondary" type="button" onClick={closeEditor} disabled={save.isPending}>{t('cancel')}</button>
        <button className="button primary" type="submit" disabled={save.isPending}>{t(save.isPending ? 'saving' : 'save')}</button>
      </footer>
    </form>
  </Dialog>
}

export default function Sources(props: IntakeProps) {
  const { t, workspace } = props
  const list = useIntakeList(workspace, 'sources', sourceListSchema)
  const client = useQueryClient()
  const [editor, setEditor] = useState<Source | null | undefined>()
  const [notice, setNotice] = useState<'sourceSaved' | 'linkCopied' | 'requestFailed' | null>(null)
  const add = <button className="button primary" type="button" onClick={() => { setNotice(null); setEditor(null) }}><Plus size={18} aria-hidden="true" />{t('createSource')}</button>

  async function copy(path: string) {
    try {
      await navigator.clipboard.writeText(new URL(path, window.location.origin).href)
      setNotice('linkCopied')
    } catch {
      setNotice('requestFailed')
    }
  }

  return <>
    <PageHeading title={t('sources')} description={t('sourcesDescription')}>{add}</PageHeading>
    {notice && <Notice t={t} success={notice !== 'requestFailed'} onDismiss={() => setNotice(null)}>{t(notice)}</Notice>}
    <IntakeList list={list} t={t} empty="noSources">{(items) => <ul className="intake-list">
      {items.map((source) => {
        const path = `/p/${source.id}`
        return <li className="intake-card" key={source.id}>
          <div className="intake-row-heading"><h2>{source.name}</h2><span className={`intake-badge ${source.active ? 'is-active' : ''}`}>{t(source.active ? 'sourceActive' : 'sourceInactive')}</span></div>
          <div className="intake-actions">
            {source.active && <a className="button secondary" href={path} target="_blank" rel="noopener noreferrer">{t('sourceLink')}</a>}
            <button type="button" className="button secondary" onClick={() => void copy(path)}>{t('copyLink')}</button>
            <button type="button" className="button secondary" onClick={() => { setNotice(null); setEditor(source) }}>{t('edit')}</button>
          </div>
        </li>
      })}
    </ul>}</IntakeList>
    {editor !== undefined && <SourceEditor {...props} source={editor} close={() => setEditor(undefined)} done={() => {
      setEditor(undefined)
      setNotice('sourceSaved')
      void client.invalidateQueries({ queryKey: [...workspaceKey(workspace), 'intake', 'sources'] })
    }} />}
  </>
}
