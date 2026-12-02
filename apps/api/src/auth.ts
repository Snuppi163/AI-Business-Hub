import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { accessKeySchema, loginSchema, type Role, type Session as SessionIdentity } from '../../../packages/shared/src/index.js'

const sessionLifetimeSeconds = 8 * 60 * 60
const loginWindowSeconds = 10 * 60
const sourceLoginLimit = 8
const platformLoginLimit = 60
const credentialLoginLimit = 30

type Permission = 'crm:read' | 'crm:write'

const permissions: Record<Role, readonly Permission[]> = {
  owner: ['crm:read', 'crm:write'],
  admin: ['crm:read', 'crm:write'],
  manager: ['crm:read', 'crm:write'],
  support: ['crm:read'],
  analyst: ['crm:read'],
  viewer: ['crm:read'],
  demo: [],
}

interface Session extends SessionIdentity {
  tokenHash: string
}

export type AppEnv = {
  Bindings: { DB: D1Database; APP_ENV?: string }
  Variables: { session: Session }
}

type AppContext = Context<AppEnv>

interface SessionRow {
  userId: string
  displayName: string
  organizationId: string
  organizationName: string
  role: Role
  expiresAt: number
}

function unixNow() {
  return Math.floor(Date.now() / 1_000)
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function createSessionToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function isSessionToken(token: string | undefined): token is string {
  return accessKeySchema.safeParse(token).success
}

export function authError(c: Context, status: ContentfulStatusCode, code: string, message: string) {
  return c.json({ error: { code, message } }, status)
}

function sessionCookie(c: AppContext) {
  const url = new URL(c.req.url)
  const development = c.env.APP_ENV === 'development' || c.env.APP_ENV === 'test'
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  const secure = !(development && loopback && url.protocol === 'http:')
  return {
    name: secure ? '__Host-abh_session' : 'abh_dev_session',
    options: { secure, httpOnly: true, sameSite: 'Strict' as const, path: '/' },
  }
}

export const mutationOrigin: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) return next()
  if (c.req.header('Origin') !== new URL(c.req.url).origin) {
    return authError(c, 403, 'INVALID_ORIGIN', 'Request origin is not allowed.')
  }
  const forwardedSite = c.req.header('Sec-Fetch-Site')
  if (forwardedSite && forwardedSite !== 'same-origin') {
    return authError(c, 403, 'INVALID_ORIGIN', 'Request origin is not allowed.')
  }
  return next()
}

function sessionQuery(db: D1Database, tokenHash: string, now: number) {
  return db.prepare(`
    SELECT s.user_id AS userId, u.display_name AS displayName, s.organization_id AS organizationId,
           o.name AS organizationName, m.role, s.expires_at AS expiresAt
    FROM sessions s
    JOIN access_keys k ON k.key_hash = s.access_key_hash
    JOIN organization_members m ON (m.organization_id, m.user_id) = (s.organization_id, s.user_id)
    JOIN users u ON u.id = s.user_id
    JOIN organizations o ON o.id = s.organization_id
    WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?
      AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > ?)
  `).bind(tokenHash, now, now)
}

function identity(row: SessionRow): SessionIdentity {
  return {
    user: { id: row.userId, displayName: row.displayName },
    organization: { id: row.organizationId, name: row.organizationName },
    role: row.role,
  }
}

function expectedWorkspace(c: AppContext) {
  return {
    organizationId: c.req.header('X-Workspace-Id'),
    userId: c.req.header('X-Workspace-User'),
  }
}

function workspaceChanged(c: AppContext) {
  return authError(c, 409, 'WORKSPACE_CHANGED', 'Your active workspace or account has changed.')
}

export const requireSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  const cookie = sessionCookie(c)
  const token = getCookie(c, cookie.name)
  if (!isSessionToken(token)) {
    return authError(c, 401, 'AUTH_REQUIRED', 'Sign in to continue.')
  }
  const tokenHash = await sha256Hex(token)
  const row = await sessionQuery(c.env.DB, tokenHash, unixNow()).first<SessionRow>()
  if (!row) {
    return authError(c, 401, 'AUTH_REQUIRED', 'Sign in to continue.')
  }
  c.set('session', { ...identity(row), tokenHash })
  return next()
}

export function requirePermission(permission: Permission): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!permissions[c.get('session').role].includes(permission)) {
      return authError(c, 403, 'FORBIDDEN', 'Your role does not allow this action.')
    }
    return next()
  }
}

async function reserveFailedLoginAttempt(c: AppContext, now: number) {
  const windowStart = now - (now % loginWindowSeconds)
  const source = c.req.header('CF-Connecting-IP')?.slice(0, 64) || 'unknown'
  const scope = `source:${await sha256Hex(`${windowStart}:${source}`)}`

  // Evaluate both counters before modifying either and update them as one SQL statement.
  const result = await c.env.DB.prepare(`
    WITH eligible AS MATERIALIZED (
      SELECT 1
      WHERE NOT EXISTS (
        SELECT 1 FROM auth_login_limits
        WHERE scope = 'platform' AND (window_start > ? OR (window_start = ? AND attempts >= ?))
      )
      AND NOT EXISTS (
        SELECT 1 FROM auth_login_limits WHERE scope = ? AND window_start = ? AND attempts >= ?
      )
    )
    INSERT INTO auth_login_limits (scope, window_start, attempts)
    SELECT 'platform', ?, 1 FROM eligible
    UNION ALL
    SELECT ?, ?, 1 FROM eligible WHERE 1
    ON CONFLICT(scope) DO UPDATE SET
      attempts = CASE WHEN auth_login_limits.window_start = excluded.window_start
        THEN auth_login_limits.attempts + 1 ELSE 1 END,
      window_start = excluded.window_start
    RETURNING scope
  `).bind(windowStart, windowStart, platformLoginLimit, scope, windowStart, sourceLoginLimit, windowStart, scope, windowStart)
    .all<{ scope: string }>()

  if (result.results.length !== 2) return windowStart + loginWindowSeconds - now

  await c.env.DB.prepare(`
    DELETE FROM auth_login_limits WHERE scope IN (
      SELECT scope FROM auth_login_limits WHERE window_start < ? ORDER BY window_start LIMIT 16
    )
  `).bind(windowStart).run()
  return 0
}

function activeAccessKey(db: D1Database, accessKeyHash: string, now: number) {
  return db.prepare(`
    SELECT 1 FROM access_keys
    WHERE key_hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
  `).bind(accessKeyHash, now).first()
}

function rateLimited(c: AppContext, retryAfter: number) {
  c.header('Retry-After', String(retryAfter))
  return authError(c, 429, 'RATE_LIMITED', 'Too many sign-in attempts. Try again later.')
}

function invalidAccessKey(c: AppContext) {
  return authError(c, 401, 'INVALID_ACCESS_KEY', 'The access key is invalid or has expired.')
}

function insertAudit(db: D1Database, session: Session, action: 'logout' | 'revoke_sessions', now: number) {
  return db.prepare(`
    INSERT INTO auth_audit_events (id, organization_id, user_id, action, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).bind(crypto.randomUUID(), session.organization.id, session.user.id, action, now)
}

function expiredSessions(db: D1Database, now: number) {
  return db.prepare(`
    DELETE FROM sessions WHERE token_hash IN (
      SELECT token_hash FROM sessions WHERE expires_at <= ? ORDER BY expires_at LIMIT 16
    )
  `).bind(now)
}

export function createAuthRoutes() {
  const route = new Hono<AppEnv>()
  route.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    return next()
  })
  route.use('*', mutationOrigin)

  route.post('/login', bodyLimit({
    maxSize: 1024,
    onError: (c) => authError(c, 413, 'PAYLOAD_TOO_LARGE', 'Request body is too large.'),
  }), async (c) => {
    const contentType = c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase()
    if (contentType !== 'application/json') {
      return authError(c, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Use application/json.')
    }
    const input = loginSchema.safeParse(await c.req.json<unknown>().catch(() => null))
    if (!input.success) {
      return authError(c, 400, 'VALIDATION_ERROR', 'Enter a valid access key.')
    }

    const db = c.env.DB
    const now = unixNow()
    const accessKeyHash = await sha256Hex(input.data.accessKey)
    if (!await activeAccessKey(db, accessKeyHash, now)) {
      const retryAfter = await reserveFailedLoginAttempt(c, now)
      return retryAfter > 0 ? rateLimited(c, retryAfter) : invalidAccessKey(c)
    }

    const token = createSessionToken()
    const tokenHash = await sha256Hex(token)
    const sessionExpires = now + sessionLifetimeSeconds
    const [, , lookup] = await db.batch<SessionRow>([
      db.prepare(`
        INSERT INTO sessions (token_hash, access_key_hash, organization_id, user_id, created_at, expires_at)
        SELECT ?, k.key_hash, k.organization_id, k.user_id, ?, min(coalesce(k.expires_at, ?), ?)
        FROM access_keys k
        WHERE k.key_hash = ? AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > ?)
          AND (SELECT COUNT(*) FROM (
            SELECT 1 FROM sessions WHERE access_key_hash = ? AND created_at > ? LIMIT ?
          )) < ?
      `).bind(tokenHash, now, sessionExpires, sessionExpires, accessKeyHash, now,
        accessKeyHash, now - loginWindowSeconds, credentialLoginLimit, credentialLoginLimit),
      db.prepare(`
        INSERT INTO auth_audit_events (id, organization_id, user_id, action, created_at)
        SELECT ?, organization_id, user_id, 'login', ? FROM sessions WHERE token_hash = ?
      `).bind(crypto.randomUUID(), now, tokenHash),
      sessionQuery(db, tokenHash, now),
      expiredSessions(db, now),
    ])

    const row = lookup?.results[0]
    if (!row) {
      return await activeAccessKey(db, accessKeyHash, now)
        ? rateLimited(c, loginWindowSeconds)
        : invalidAccessKey(c)
    }

    const cookie = sessionCookie(c)
    setCookie(c, cookie.name, token, { ...cookie.options, maxAge: row.expiresAt - now })
    return c.json(identity(row))
  })

  route.get('/session', requireSession, (c) => {
    const { user, organization, role } = c.get('session')
    return c.json({ user, organization, role })
  })

  route.post('/logout', async (c) => {
    const cookie = sessionCookie(c)
    const token = getCookie(c, cookie.name)
    if (isSessionToken(token)) {
      const db = c.env.DB
      const now = unixNow()
      const tokenHash = await sha256Hex(token)
      const expected = expectedWorkspace(c)
      if (expected.organizationId !== undefined || expected.userId !== undefined) {
        const session = await sessionQuery(db, tokenHash, now).first<SessionRow>()
        if (session && (expected.organizationId !== session.organizationId || expected.userId !== session.userId)) {
          return workspaceChanged(c)
        }
      }
      await db.batch([
        db.prepare(`
          INSERT INTO auth_audit_events (id, organization_id, user_id, action, created_at)
          SELECT ?, organization_id, user_id, 'logout', ? FROM sessions
          WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?
        `).bind(crypto.randomUUID(), now, tokenHash, now),
        db.prepare(`UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?`)
          .bind(now, tokenHash, now),
      ])
    }
    deleteCookie(c, cookie.name, cookie.options)
    return c.body(null, 204)
  })

  route.post('/revoke-sessions', requireSession, async (c) => {
    const session = c.get('session')
    const expected = expectedWorkspace(c)
    if (expected.organizationId !== session.organization.id || expected.userId !== session.user.id) {
      return workspaceChanged(c)
    }
    const db = c.env.DB
    const now = unixNow()
    await db.batch([
      db.prepare(`
        UPDATE sessions SET revoked_at = ?
        WHERE organization_id = ? AND user_id = ? AND revoked_at IS NULL AND expires_at > ?
      `).bind(now, session.organization.id, session.user.id, now),
      insertAudit(db, session, 'revoke_sessions', now),
    ])
    const cookie = sessionCookie(c)
    deleteCookie(c, cookie.name, cookie.options)
    return c.body(null, 204)
  })

  return route
}
