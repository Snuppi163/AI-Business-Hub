import type { z } from 'zod'
import { errorSchema, type Session } from '../../../packages/shared/src/index.js'
import type { MessageKey } from './i18n'

export class ApiError extends Error {
  constructor(public readonly status: number, public readonly code: string) {
    super(code)
    this.name = 'ApiError'
  }
}

type ApiOptions = Omit<RequestInit, 'body'> & { body?: unknown; idempotencyKey?: string; workspace?: Session }

export async function request<T>(path: string, schema: z.ZodType<T>, options?: ApiOptions): Promise<T>
export async function request(path: string, schema: null, options?: ApiOptions): Promise<undefined>
export async function request<T>(path: string, schema: z.ZodType<T> | null, options: ApiOptions = {}) {
  const { body, idempotencyKey, workspace, ...init } = options
  const headers = new Headers(init.headers)
  headers.set('Accept', 'application/json')
  if (body !== undefined) headers.set('Content-Type', 'application/json')
  if (idempotencyKey) headers.set('Idempotency-Key', idempotencyKey)
  if (workspace) {
    headers.set('X-Workspace-Id', workspace.organization.id)
    headers.set('X-Workspace-User', workspace.user.id)
  }
  const response = await fetch(path, {
    ...init,
    credentials: init.credentials ?? 'same-origin',
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  if (!response.ok) {
    const payload = errorSchema.safeParse(await response.json().catch(() => null))
    const error = new ApiError(response.status, payload.success ? payload.data.error.code : 'REQUEST_FAILED')
    if (error.status === 401 && workspace) window.dispatchEvent(new Event('session-expired'))
    if (error.code === 'WORKSPACE_CHANGED') window.dispatchEvent(new Event('workspace-changed'))
    throw error
  }
  if (schema === null) return undefined
  const result = schema.safeParse(await response.json())
  if (!result.success) throw new ApiError(502, 'invalid_response')
  return result.data
}

export function errorMessage(error: unknown, fallback: MessageKey = 'requestFailed'): MessageKey {
  if (!navigator.onLine) return 'offline'
  if (!(error instanceof ApiError)) return fallback
  if (error.code === 'WORKSPACE_CHANGED') return 'workspaceChanged'
  if (error.code === 'DATABASE_DAILY_LIMIT') return 'dailyQuota'
  if (error.code === 'DATABASE_STORAGE_LIMIT') return 'storageQuota'
  if (error.code === 'DATABASE_BUSY') return 'databaseBusy'
  if (error.status === 401) return 'sessionExpired'
  if (error.status === 403) return 'forbidden'
  if (error.status === 404) return 'notFound'
  if (error.status === 409) {
    const code = error.code.toLowerCase()
    return /version|stale/.test(code) ? 'editConflict' : 'duplicate'
  }
  if (error.status === 429) return 'rateLimit'
  if (error.status >= 500) return 'unavailable'
  if ([400, 413, 415, 422].includes(error.status)) return 'invalid'
  return fallback
}
