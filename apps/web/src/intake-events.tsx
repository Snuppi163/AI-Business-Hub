import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { z } from 'zod'
import { eventListSchema } from '../../../packages/shared/src/intake.js'
import { ApiError, errorMessage, request } from './api'
import { workspaceKey } from './crm'
import type { MessageKey } from './i18n'
import { intakeDate, IntakeList, useIntakeList, type IntakeProps } from './intake-ui'
import { Link, Notice, PageHeading } from './ui'

const labels = {
  queued: 'eventQueued',
  processing: 'eventProcessing',
  completed: 'eventCompleted',
  failed: 'eventFailed',
} as const satisfies Record<string, MessageKey>

const processSchema = z.strictObject({ claimed: z.int().nonnegative() })
const retrySchema = z.strictObject({ ok: z.literal(true) })

export default function IntakeEvents({ t, language, workspace }: IntakeProps) {
  const client = useQueryClient()
  const [status, setStatus] = useState('')
  const [feedback, setFeedback] = useState<string | null>(null)
  const list = useIntakeList(workspace, 'events', eventListSchema, { status })
  const canProcess = workspace.role === 'owner' || workspace.role === 'admin'
  const run = useMutation({
    mutationFn: async (id: string | null) => id
      ? request(`/api/intake/events/${id}/retry`, retrySchema, { method: 'POST', workspace })
      : request('/api/intake/events/process', processSchema, { method: 'POST', workspace }),
    onSuccess: (response) => {
      setFeedback('claimed' in response ? `${t('eventProcessOk')} — ${response.claimed}` : t('eventRetried'))
      void client.invalidateQueries({ queryKey: workspaceKey(workspace) })
    },
    onError: () => { void list.query.refetch() },
  })

  function trigger(eventId: string | null) {
    setFeedback(null)
    run.mutate(eventId)
  }

  return <>
    <PageHeading title={t('events')} description={t('eventsDescription')}>
      {canProcess && <button className="button primary" type="button" disabled={run.isPending} onClick={() => trigger(null)}>{t('eventProcess')}</button>}
    </PageHeading>
    {feedback && <Notice t={t} success onDismiss={() => setFeedback(null)}>{feedback}</Notice>}
    {run.error && <Notice t={t} onDismiss={run.reset}>{t(run.error instanceof ApiError && run.error.status === 409 ? 'eventRetryConflict' : errorMessage(run.error))}</Notice>}
    <div className="tools intake-filters">
      <select aria-label={t('status')} value={status} onChange={(event) => { list.page.reset(); setStatus(event.target.value) }}>
        <option value="">{t('allStatuses')}</option>
        {Object.entries(labels).map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)}
      </select>
      <button className="button secondary" type="button" onClick={() => void list.query.refetch()} disabled={list.query.isFetching}>{t('eventRefresh')}</button>
    </div>
    <IntakeList list={list} t={t} empty="noEvents" filtered={Boolean(status)}>{(items) => <ul className="intake-list">
      {items.map((event) => <li key={event.id} className="intake-card">
        <div className="intake-row-heading">
          <h2><Link path={`/app/leads/${event.resourceId}`}>{t('eventLeadReceived')}</Link></h2>
          <span className={`intake-badge ${event.status === 'completed' ? 'is-active' : event.status === 'failed' ? 'is-attention' : ''}`}>{t(labels[event.status])}</span>
        </div>
        <dl className="intake-detail-grid">
          <dt>{t('created')}</dt><dd>{intakeDate(event.createdAt, language)}</dd>
          <dt>{t('eventAttempts')}</dt><dd>{event.attempts}</dd>
          {event.status === 'queued' && <><dt>{t('eventNext')}</dt><dd>{intakeDate(event.nextAttemptAt, language)}</dd></>}
          {event.lastError && <><dt>{t('eventError')}</dt><dd><code>{event.lastError}</code></dd></>}
          <dt>{t('eventReference')}</dt><dd><code>{event.id}</code></dd>
        </dl>
        {canProcess && event.status === 'failed' && <div className="intake-actions"><button className="button secondary" type="button" disabled={run.isPending} onClick={() => trigger(event.id)}>{t('eventRetry')}</button></div>}
      </li>)}
    </ul>}</IntakeList>
  </>
}
