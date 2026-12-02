import { randomBytes, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import {
  clientSchema, dealSchema, sessionSchema, summarySchema,
} from '../../packages/shared/src/index'
import { digest, startFixtureRuntime } from '../support/runtime'

type Runtime = Awaited<ReturnType<typeof startFixtureRuntime>>
type JsonRequest = {
  method?: 'GET' | 'POST' | 'PATCH'
  body?: unknown
  cookie?: string
  key?: string
  origin?: string | null
  workspace?: string | null
  user?: string | null
}

let runtime: Runtime
let ownerCookie: string
let otherCookie: string
let viewerCookie: string
const identities = new Map<string, ReturnType<typeof sessionSchema.parse>>()

async function request(path: string, {
  method = 'GET', body, cookie, key, origin = runtime.origin, workspace, user,
}: JsonRequest = {}) {
  const headers = new Headers({ Accept: 'application/json' })
  if (origin !== null && method !== 'GET') headers.set('Origin', origin)
  if (cookie) headers.set('Cookie', cookie)
  if (key) headers.set('Idempotency-Key', key)
  if (body !== undefined) headers.set('Content-Type', 'application/json')
  const authMutation = path === '/api/auth/logout' || path === '/api/auth/revoke-sessions'
  if (path.startsWith('/api/crm/') || authMutation) {
    const identity = cookie ? identities.get(cookie) : undefined
    const expectedWorkspace = workspace === undefined ? identity?.organization.id : workspace
    const expectedUser = user === undefined ? identity?.user.id : user
    if (expectedWorkspace) headers.set('X-Workspace-Id', expectedWorkspace)
    if (expectedUser) headers.set('X-Workspace-User', expectedUser)
  }
  return fetch(`${runtime.origin}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
    signal: AbortSignal.timeout(5_000),
  })
}

async function expectError(response: Response, status: number, code: string) {
  expect(response.status).toBe(status)
  await expect(response.json()).resolves.toMatchObject({ error: { code, message: expect.any(String) } })
}

async function login(accessKey: string) {
  const response = await request('/api/auth/login', { method: 'POST', body: { accessKey } })
  expect(response.status).toBe(200)
  const header = response.headers.get('Set-Cookie') ?? ''
  expect(header).toMatch(/^abh_dev_session=[A-Za-z0-9_-]{43};/u)
  expect(header).toMatch(/;\s*HttpOnly/i)
  expect(header).toMatch(/;\s*SameSite=Strict/i)
  expect(header).toMatch(/;\s*Path=\//i)
  expect(header).not.toMatch(/;\s*Domain=/i)
  const cookie = header.split(';')[0]!
  const session = sessionSchema.parse(await response.json())
  identities.set(cookie, session)
  return { cookie, session }
}

describe('Cloudflare Worker and local D1', () => {
  beforeAll(async () => {
    runtime = await startFixtureRuntime()
    const [owner, other, viewer] = await Promise.all([
      login(runtime.fixtures.owner.accessKey),
      login(runtime.fixtures.secondOwner.accessKey),
      login(runtime.fixtures.viewer.accessKey),
    ])
    expect(owner.session.organization.id).toBe(runtime.fixtures.owner.organizationId)
    expect(other.session.organization.id).toBe(runtime.fixtures.secondOwner.organizationId)
    expect(viewer.session.role).toBe('viewer')
    ownerCookie = owner.cookie
    otherCookie = other.cookie
    viewerCookie = viewer.cookie
  }, 70_000)

  afterAll(async () => {
    await runtime?.dispose()
  }, 10_000)

  test('authenticates provisioned access keys and rejects missing, invalid and expired credentials', async () => {
    const signed = await request('/api/auth/session', { cookie: ownerCookie })
    expect(signed.status).toBe(200)
    expect(signed.headers.get('Cache-Control')).toContain('no-store')
    expect(sessionSchema.parse(await signed.json()).user.id).toBe(runtime.fixtures.owner.userId)

    await expectError(await request('/api/auth/session'), 401, 'AUTH_REQUIRED')
    await expectError(await request('/api/auth/session', {
      cookie: `abh_dev_session=${randomBytes(32).toString('base64url')}`,
    }), 401, 'AUTH_REQUIRED')
    const { owner, expiredToken } = runtime.fixtures
    await runtime.query(`
      INSERT OR REPLACE INTO sessions (token_hash, access_key_hash, organization_id, user_id, created_at, expires_at)
      VALUES ('${digest(expiredToken)}', '${digest(owner.accessKey)}', '${owner.organizationId}', '${owner.userId}', unixepoch() - 2, unixepoch() - 1)
    `)
    await expectError(await request('/api/auth/session', {
      cookie: `abh_dev_session=${expiredToken}`,
    }), 401, 'AUTH_REQUIRED')
    await expectError(await request('/api/auth/login', {
      method: 'POST',
      body: { accessKey: randomBytes(32).toString('base64url') },
    }), 401, 'INVALID_ACCESS_KEY')

    const loginToken = ownerCookie.split('=')[1]!
    const rows = await runtime.query<{ token_hash: string }>(
      `SELECT token_hash FROM sessions WHERE token_hash = '${digest(loginToken)}'`,
    )
    expect(rows).toEqual([{ token_hash: digest(loginToken) }])
  }, 15_000)

  test('returns JSON for unknown API paths and the application shell for /app navigation', async () => {
    const navigation = { headers: { Accept: 'text/html', 'Sec-Fetch-Mode': 'navigate' } }
    const missingApi = await fetch(`${runtime.origin}/api/no-such-endpoint`, navigation)
    expect(missingApi.status).toBe(404)
    expect(missingApi.headers.get('Content-Type')).toContain('application/json')
    expect(missingApi.headers.get('X-Content-Type-Options')).toBe('nosniff')

    const app = await fetch(`${runtime.origin}/app/clients`, navigation)
    expect(app.status).toBe(200)
    expect(app.headers.get('Content-Type')).toContain('text/html')
    expect(await app.text()).toContain('AI Business Hub')
  })

  test('rejects CSRF, read-only writes and stale or caller-supplied workspace IDs', async () => {
    const path = '/api/crm/clients'
    const mutation = { method: 'POST', body: { name: 'Клиент' }, key: randomUUID() } as const
    await expectError(await request(path, { ...mutation, cookie: ownerCookie, origin: 'https://unrelated.example' }), 403, 'INVALID_ORIGIN')
    await expectError(await request(path, { ...mutation, cookie: ownerCookie, origin: null }), 403, 'INVALID_ORIGIN')
    await expectError(await request(path, { ...mutation, cookie: viewerCookie }), 403, 'FORBIDDEN')
    await expectError(await request(path, { ...mutation, cookie: ownerCookie, workspace: null }), 409, 'WORKSPACE_CHANGED')
    await expectError(await request(path, {
      ...mutation, cookie: otherCookie, workspace: runtime.fixtures.owner.organizationId,
    }), 409, 'WORKSPACE_CHANGED')
    await expectError(await request(path, {
      cookie: otherCookie, workspace: runtime.fixtures.owner.organizationId,
    }), 409, 'WORKSPACE_CHANGED')
    await expectError(await request(path, {
      cookie: viewerCookie, user: runtime.fixtures.owner.userId,
    }), 409, 'WORKSPACE_CHANGED')
    await expectError(await request(path, {
      ...mutation,
      cookie: ownerCookie,
      body: { ...mutation.body, organization_id: runtime.fixtures.secondOwner.organizationId },
    }), 400, 'VALIDATION_ERROR')

    const viewerList = await request(path, { cookie: viewerCookie })
    expect(viewerList.status).toBe(200)
  })

  test('persists clients and deals with replay, concurrent edits, tenant isolation and real totals', async () => {
    const clients = '/api/crm/clients'
    const deals = '/api/crm/deals'
    const key = randomUUID()
    const clientData = { name: 'Ирина Тестова', email: 'team@example.com', company: 'Тестовая компания' }
    const clientMutation = { method: 'POST', body: clientData, key, cookie: ownerCookie } as const
    const responses = await Promise.all([request(clients, clientMutation), request(clients, clientMutation)])
    expect(responses.map((response) => response.status).sort()).toEqual([200, 201])
    const savedClients = await Promise.all(responses.map(async (response) => clientSchema.parse(await response.json())))
    const client = savedClients[0]!
    expect(savedClients[1]).toEqual(client)
    await expectError(await request(clients, {
      ...clientMutation,
      body: { ...clientData, name: 'Другое имя' },
    }), 409, 'IDEMPOTENCY_CONFLICT')
    await expectError(await request(clients, {
      ...clientMutation,
      key: randomUUID(),
      body: { name: 'Другой клиент', email: 'TEAM@example.com' },
    }), 409, 'DUPLICATE_EMAIL')

    const otherCreate = await request(clients, { ...clientMutation, cookie: otherCookie })
    expect(otherCreate.status).toBe(201)
    const otherClient = clientSchema.parse(await otherCreate.json())
    expect(otherClient.id).not.toBe(client.id)
    await expectError(await request(`${clients}/${otherClient.id}`, {
      method: 'PATCH', cookie: ownerCookie, body: { version: otherClient.version, name: 'Попытка изменения' },
    }), 404, 'NOT_FOUND')
    const clientSearch = await request(`${clients}?${new URLSearchParams({ q: 'ИРИНА' })}`, { cookie: ownerCookie })
    expect(clientSearch.status).toBe(200)
    await expect(clientSearch.json()).resolves.toEqual({ items: [client], nextCursor: null })
    const literalSearch = await request(`${clients}?${new URLSearchParams({ q: "%' OR 1=1 --" })}`, { cookie: ownerCookie })
    await expect(literalSearch.json()).resolves.toEqual({ items: [], nextCursor: null })

    const edits = await Promise.all(['Ирина Северова', 'Ирина Белова'].map((name) => request(`${clients}/${client.id}`, {
      method: 'PATCH', cookie: ownerCookie, body: { version: client.version, name },
    })))
    expect(edits.map((response) => response.status).sort()).toEqual([200, 409])
    const current = clientSchema.parse(await edits.find((response) => response.ok)!.json())
    expect(current.version).toBe(client.version + 1)
    await expectError(edits.find((response) => !response.ok)!, 409, 'VERSION_CONFLICT')

    const additional = await request(clients, {
      ...clientMutation, key: randomUUID(), body: { name: 'Ещё один контакт' },
    })
    expect(additional.status).toBe(201)
    const additionalClient = clientSchema.parse(await additional.json())
    const pageOne = await request(`${clients}?limit=1`, { cookie: ownerCookie })
    const first: { items: unknown[]; nextCursor: string | null } = await pageOne.json()
    expect(first.items).toHaveLength(1)
    expect(first.nextCursor).toEqual(expect.any(String))
    const pageTwo = await request(`${clients}?${new URLSearchParams({ limit: '1', cursor: first.nextCursor! })}`, {
      cookie: ownerCookie,
    })
    const second: { items: unknown[]; nextCursor: string | null } = await pageTwo.json()
    expect(second.items).toHaveLength(1)
    expect(second.nextCursor).toBeNull()
    expect(new Set([...first.items, ...second.items].map((item) => clientSchema.parse(item).id)))
      .toEqual(new Set([client.id, additionalClient.id]))

    const dealMutation = {
      method: 'POST',
      body: { clientId: client.id, title: 'Контракт на сопровождение', amount: 129_950, stage: 'new' },
      key: randomUUID(),
      cookie: ownerCookie,
    } as const
    await expectError(await request(deals, { ...dealMutation, cookie: otherCookie }), 404, 'CLIENT_NOT_FOUND')
    const created = await request(deals, dealMutation)
    expect(created.status).toBe(201)
    const deal = dealSchema.parse(await created.json())
    const replay = await request(deals, dealMutation)
    expect(replay.status).toBe(200)
    expect(dealSchema.parse(await replay.json())).toEqual(deal)
    expect(deal.clientName).toBe(current.name)
    await expectError(await request(`${deals}/${deal.id}`, {
      method: 'PATCH', cookie: otherCookie, body: { version: deal.version, stage: 'won' },
    }), 404, 'NOT_FOUND')

    const moved = await request(`${deals}/${deal.id}`, {
      method: 'PATCH', cookie: ownerCookie, body: { version: deal.version, stage: 'won' },
    })
    expect(moved.status).toBe(200)
    const updated = dealSchema.parse(await moved.json())
    expect(updated).toMatchObject({ id: deal.id, stage: 'won', version: deal.version + 1, amount: 129_950 })
    const dealList = await request(`${deals}?stage=won`, { cookie: ownerCookie })
    await expect(dealList.json()).resolves.toEqual({ items: [updated], nextCursor: null })
    const otherDeals = await request(deals, { cookie: otherCookie })
    await expect(otherDeals.json()).resolves.toEqual({ items: [], nextCursor: null })

    const summary = await request('/api/crm/summary', { cookie: ownerCookie })
    expect(summarySchema.parse(await summary.json())).toEqual({
      clients: 2, deals: 1, byStage: { new: 0, qualified: 0, proposal: 0, won: 1, lost: 0 },
    })
    const audit = await runtime.query<{ action: string; resource_version: number }>(
      `SELECT action, resource_version FROM crm_audit_events
       WHERE resource_id = '${deal.id}' ORDER BY resource_version`,
    )
    expect(audit).toEqual([
      { action: 'deal.create', resource_version: 1 },
      { action: 'deal.update', resource_version: 2 },
    ])
  }, 20_000)

  test('revokes an individual session on logout and other sessions on account revocation', async () => {
    const accessKey = runtime.fixtures.owner.accessKey
    const extra = await login(accessKey)
    const third = await login(accessKey)

    const staleLogout = await request('/api/auth/logout', {
      method: 'POST', cookie: viewerCookie, user: runtime.fixtures.owner.userId,
    })
    await expectError(staleLogout, 409, 'WORKSPACE_CHANGED')
    expect(staleLogout.headers.has('Set-Cookie')).toBe(false)
    await expectError(await request('/api/auth/revoke-sessions', {
      method: 'POST', cookie: viewerCookie, user: runtime.fixtures.owner.userId,
    }), 409, 'WORKSPACE_CHANGED')
    await expectError(await request('/api/auth/revoke-sessions', {
      method: 'POST', cookie: viewerCookie, user: null, workspace: null,
    }), 409, 'WORKSPACE_CHANGED')
    expect((await request('/api/auth/session', { cookie: viewerCookie })).status).toBe(200)

    for (const cookie of [undefined, `abh_dev_session=${randomBytes(32).toString('base64url')}`]) {
      const idempotentLogout = await request('/api/auth/logout', {
        method: 'POST', cookie, user: runtime.fixtures.owner.userId, workspace: runtime.fixtures.owner.organizationId,
      })
      expect(idempotentLogout.status).toBe(204)
      expect(idempotentLogout.headers.get('Set-Cookie')).toMatch(/Max-Age=0/i)
    }

    const logout = await request('/api/auth/logout', { method: 'POST', cookie: ownerCookie })
    expect(logout.status).toBe(204)
    expect(logout.headers.get('Set-Cookie')).toMatch(/Max-Age=0/i)
    await expectError(await request('/api/auth/session', { cookie: ownerCookie }), 401, 'AUTH_REQUIRED')
    const remains = await request('/api/auth/session', { cookie: extra.cookie })
    expect(remains.status).toBe(200)

    const revoke = await request('/api/auth/revoke-sessions', { method: 'POST', cookie: extra.cookie })
    expect(revoke.status).toBe(204)
    await expectError(await request('/api/auth/session', { cookie: extra.cookie }), 401, 'AUTH_REQUIRED')
    await expectError(await request('/api/auth/session', { cookie: third.cookie }), 401, 'AUTH_REQUIRED')
    expect((await request('/api/auth/session', { cookie: otherCookie })).status).toBe(200)
  })

  test('limits invalid access keys while allowing a provisioned key through an exhausted budget', async () => {
    const attempts = Array.from({ length: 9 }, () =>
      request('/api/auth/login', { method: 'POST', body: { accessKey: randomBytes(32).toString('base64url') } }),
    )
    const responses = await Promise.all(attempts)
    const limited = responses.filter((response) => response.status === 429)
    expect(limited.length).toBeGreaterThan(0)
    for (const response of limited) {
      expect(Number(response.headers.get('Retry-After'))).toBeGreaterThan(0)
      await expectError(response, 429, 'RATE_LIMITED')
    }
    expect(responses.every((response) => [401, 429].includes(response.status))).toBe(true)
    await runtime.query("DELETE FROM auth_login_limits WHERE scope <> 'platform'")
    await runtime.query(`
      INSERT INTO auth_login_limits (scope, window_start, attempts) VALUES ('platform', unixepoch() - unixepoch() % 600, 60)
      ON CONFLICT(scope) DO UPDATE SET window_start = excluded.window_start, attempts = excluded.attempts
    `)
    await expectError(await request('/api/auth/login', {
      method: 'POST', body: { accessKey: randomBytes(32).toString('base64url') },
    }), 429, 'RATE_LIMITED')
    const allowed = await login(runtime.fixtures.owner.accessKey)
    expect(allowed.session.user.id).toBe(runtime.fixtures.owner.userId)
  }, 15_000)
})
