import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { leadListSchema, leadSchema } from '../../../packages/shared/src/intake.js'
import { errorMessage, request } from './api'
import { workspaceKey } from './crm'
import type { MessageKey } from './i18n'
import { intakeDate, IntakeList, useIntakeList, type IntakeProps } from './intake-ui'
import { Failure, Link, PageHeading, Pending, SearchField, useDebounce } from './ui'

export const leadLabels = {
  pending: 'leadPending',
  processed: 'leadProcessed',
  review: 'leadReview',
} as const satisfies Record<string, MessageKey>

export default function LeadInbox({ t, language, workspace, leadId }: IntakeProps & { leadId?: string }) {
  if (leadId) return <LeadDetails t={t} language={language} workspace={workspace} leadId={leadId} />
  return <Leads t={t} language={language} workspace={workspace} />
}

function Leads({ t, language, workspace }: IntakeProps) {
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState('')
  const q = useDebounce(search.trim())
  const list = useIntakeList(workspace, 'leads', leadListSchema, { q, status })
  return <>
    <PageHeading title={t('leads')} description={t('leadsDescription')} />
    <div className="tools intake-filters">
      <SearchField label={t('leadsSearch')} placeholder={t('leadSubject')} t={t} value={search} setValue={(value) => { list.page.reset(); setSearch(value) }} />
      <select aria-label={t('status')} value={status} onChange={(event) => { list.page.reset(); setStatus(event.target.value) }}>
        <option value="">{t('allStatuses')}</option>
        {Object.entries(leadLabels).map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)}
      </select>
    </div>
    <IntakeList list={list} t={t} empty="noLeads" filtered={Boolean(q || status)}>{(items) => <ul className="intake-list">
      {items.map((lead) => <li className="intake-card" key={lead.id}>
        <div className="intake-row-heading">
          <h2><Link path={`/app/leads/${lead.id}`}>{lead.subject}</Link></h2>
          <span className={`intake-badge ${lead.status === 'processed' ? 'is-active' : lead.status === 'review' ? 'is-attention' : ''}`}>{t(leadLabels[lead.status])}</span>
        </div>
        <div className="intake-meta"><span>{lead.name}</span><time dateTime={new Date(lead.createdAt * 1000).toISOString()}>{intakeDate(lead.createdAt, language)}</time></div>
      </li>)}
    </ul>}</IntakeList>
  </>
}

function LeadDetails({ leadId, t, language, workspace }: IntakeProps & { leadId: string }) {
  const query = useQuery({
    queryKey: [...workspaceKey(workspace), 'intake', 'lead', leadId],
    queryFn: ({ signal }) => request(`/api/intake/leads/${encodeURIComponent(leadId)}`, leadSchema, { signal, workspace }),
  })
  const lead = query.data
  return <>
    <div className="intake-back"><Link path="/app/leads" className="button secondary">{t('leads')}</Link></div>
    {query.isPending && <Pending t={t} />}
    {query.isError && <Failure t={t} retry={() => void query.refetch()}>{t(errorMessage(query.error))}</Failure>}
    {lead && <>
      <PageHeading title={lead.subject} description={intakeDate(lead.createdAt, language)}>
        <span className={`intake-badge ${lead.status === 'processed' ? 'is-active' : lead.status === 'review' ? 'is-attention' : ''}`}>{t(leadLabels[lead.status])}</span>
      </PageHeading>
      <article className="intake-card intake-detail">
        <h2>{t('leadMessage')}</h2>
        <p className="intake-plain">{lead.message}</p>
        <h2>{t('leadCustomer')}</h2>
        <dl className="intake-detail-grid">
          <dt>{t('clientName')}</dt><dd>{lead.name}</dd>
          {lead.email && <><dt>{t('email')}</dt><dd>{lead.email}</dd></>}
          {lead.phone && <><dt>{t('phone')}</dt><dd>{lead.phone}</dd></>}
          {lead.company && <><dt>{t('company')}</dt><dd>{lead.company}</dd></>}
          {lead.clientId && <><dt>{t('linkedClient')}</dt><dd><Link path="/app/clients">{lead.clientId}</Link></dd></>}
          {lead.dealId && <><dt>{t('linkedDeal')}</dt><dd><Link path="/app/deals">{lead.dealId}</Link></dd></>}
        </dl>
        <h2>{t('leadConsent')}</h2>
        <p className="intake-plain">{lead.consentText}</p>
        {lead.utm && Object.keys(lead.utm).length > 0 && <>
          <h2>{t('leadUtm')}</h2>
          <dl className="intake-detail-grid">{Object.entries(lead.utm).map(([field, value]) => <div key={field}><dt>{`utm_${field}`}</dt><dd>{value}</dd></div>)}</dl>
        </>}
      </article>
    </>}
  </>
}
