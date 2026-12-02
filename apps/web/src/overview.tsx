import { useQuery } from '@tanstack/react-query'
import { BriefcaseBusiness, ChartNoAxesColumnIncreasing, Trophy, Users } from 'lucide-react'
import { dealStages, summarySchema, type Session } from '../../../packages/shared/src/index.js'
import { errorMessage, request } from './api'
import { formatNumber, stageLabels, workspaceKey } from './crm'
import type { Language, Translate } from './i18n'
import { Failure, Link, PageHeading, Pending } from './ui'

export default function Overview({ t, language, workspace }: { t: Translate; language: Language; workspace: Session }) {
  const summary = useQuery({ queryKey: [...workspaceKey(workspace), 'summary'], queryFn: ({ signal }) => request('/api/crm/summary', summarySchema, { signal, workspace }) })
  return <>
    <PageHeading title={t('overviewTitle')} description={t('overviewDescription')} />
    {summary.isPending && <Pending t={t} />}
    {summary.isError && <Failure t={t} retry={() => void summary.refetch()}>{t(errorMessage(summary.error))}</Failure>}
    {summary.data && <>
      <section className="stats" aria-label={t('overview')}>
        <article className="stat"><span className="stat-icon"><Users size={20} aria-hidden="true" /></span><span>{t('clientCount')}</span><strong>{formatNumber(summary.data.clients, language)}</strong></article>
        <article className="stat"><span className="stat-icon purple"><BriefcaseBusiness size={20} aria-hidden="true" /></span><span>{t('openDealCount')}</span><strong>{formatNumber(summary.data.byStage.new + summary.data.byStage.qualified + summary.data.byStage.proposal, language)}</strong></article>
        <article className="stat"><span className="stat-icon green"><Trophy size={20} aria-hidden="true" /></span><span>{t('wonDealCount')}</span><strong>{formatNumber(summary.data.byStage.won, language)}</strong></article>
        <article className="stat"><span className="stat-icon amber"><ChartNoAxesColumnIncreasing size={20} aria-hidden="true" /></span><span>{t('allDeals')}</span><strong>{formatNumber(summary.data.deals, language)}</strong></article>
      </section>
      <section className="pipeline-summary">
        <header className="section-heading"><h2>{t('pipeline')}</h2><Link path="/app/deals" className="button secondary">{t('openPipeline')}</Link></header>
        <div className="bars">
          {dealStages.map((stage) => {
            const count = summary.data.byStage[stage]
            return <div key={stage} className="bar-row">
              <span><span className={`stage-dot ${stage}`} aria-hidden="true" />{t(stageLabels[stage])}</span>
              <progress className={`bar-track ${stage}`} aria-hidden="true" value={count} max={Math.max(1, summary.data.deals)} />
              <strong>{formatNumber(count, language)}</strong>
            </div>
          })}
        </div>
      </section>
    </>}
  </>
}
