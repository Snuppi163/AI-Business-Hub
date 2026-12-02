import { useState } from 'react'
import type { DealStage, Session } from '../../../packages/shared/src/index.js'
import type { Language, MessageKey } from './i18n'

export function workspaceKey(workspace: Session) {
  return ['crm', workspace.organization.id, workspace.user.id] as const
}

export const stageLabels: Record<DealStage, MessageKey> = {
  new: 'stageNew', qualified: 'stageQualified', proposal: 'stageProposal', won: 'stageWon', lost: 'stageLost',
}

export function queryString({ search, cursor, stage, limit = 20 }: { search?: string; cursor?: string; stage?: DealStage | ''; limit?: number }) {
  const params = new URLSearchParams({ limit: String(limit) })
  if (search) params.set('q', search)
  if (cursor) params.set('cursor', cursor)
  if (stage) params.set('stage', stage)
  return `?${params.toString()}`
}

export function usePage() {
  const [cursors, setCursors] = useState<string[]>([])
  return {
    cursor: cursors.at(-1),
    position: cursors.length,
    advance: (next: string) => setCursors((values) => [...values, next]),
    back: () => setCursors((values) => values.slice(0, -1)),
    reset: () => setCursors([]),
  }
}

export function formatNumber(value: number, language: Language) {
  return new Intl.NumberFormat(language === 'ru' ? 'ru-RU' : 'en-GB').format(value)
}

export function formatDate(value: number, language: Language) {
  return new Intl.DateTimeFormat(language === 'ru' ? 'ru-RU' : 'en-GB', { dateStyle: 'medium' }).format(value * 1000)
}

export function formatAmount(minorUnits: number, language: Language) {
  return new Intl.NumberFormat(language === 'ru' ? 'ru-RU' : 'en-GB', { style: 'currency', currency: 'RUB' }).format(minorUnits / 100)
}
