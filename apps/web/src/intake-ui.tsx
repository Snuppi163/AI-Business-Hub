import { useQuery } from '@tanstack/react-query'
import { Inbox } from 'lucide-react'
import type { z } from 'zod'
import type { Session } from '../../../packages/shared/src/index.js'
import { errorMessage, request } from './api'
import { usePage, workspaceKey } from './crm'
import type { Language, MessageKey, Translate } from './i18n'
import { Empty, Failure, Pagination, Pending } from './ui'
import './intake.css'

export interface IntakeProps {
  t: Translate
  language: Language
  workspace: Session
}

type Collection = 'sources' | 'leads' | 'events' | 'tasks'

export type List<T> = { items: T[]; nextCursor: string | null }

export function useIntakeList<T>(workspace: Session, path: Collection, schema: z.ZodType<List<T>>, filters: Record<string, string> = {}) {
  const page = usePage()
  const params = new URLSearchParams({ limit: '20' })
  if (page.cursor) params.set('cursor', page.cursor)
  for (const [key, value] of Object.entries(filters)) {
    if (value) params.set(key, value)
  }
  const query = useQuery({
    queryKey: [...workspaceKey(workspace), 'intake', path, params.toString()],
    queryFn: ({ signal }) => request(`/api/intake/${path}?${params.toString()}`, schema, { signal, workspace }),
  })
  return { query, page }
}

export function IntakeList<T>({ list, t, empty, filtered, children }: {
  list: ReturnType<typeof useIntakeList<T>>
  t: Translate
  empty: MessageKey
  filtered?: boolean
  children: (items: T[]) => React.ReactNode
}) {
  const { query, page } = list
  if (query.isPending) return <Pending t={t} />
  if (query.isError) return <Failure t={t} retry={() => void query.refetch()}>{t(errorMessage(query.error))}</Failure>
  const { items, nextCursor } = query.data
  return <>
    {items.length ? children(items) : <Empty icon={<Inbox size={26} aria-hidden="true" />} title={t(filtered ? 'noResults' : empty)}>
      {t(filtered ? 'changeSearch' : 'emptyWorkspace')}
    </Empty>}
    <Pagination t={t} position={page.position} previous={page.position ? page.back : undefined} next={nextCursor ? () => page.advance(nextCursor) : undefined} />
  </>
}

export function intakeDate(timestamp: number, language: Language) {
  return new Intl.DateTimeFormat(language === 'ru' ? 'ru-RU' : 'en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(timestamp * 1000)
}
