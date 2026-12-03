import { clientSearch, normalizeSearch } from './crm-db';

const maxAttempts = 4;
const leaseSeconds = 35;
const maxClaimsPerRun = 2;

export interface LeadClaim {
  id: string;
  organizationId: string;
  resourceId: string;
  token: string;
}

export async function claimLeadEvent(db: D1Database, organizationId?: string): Promise<LeadClaim | null> {
  const token = crypto.randomUUID();
  const scope = organizationId === undefined ? '' : 'AND organization_id = ?';
  const args = organizationId === undefined ? [] : [organizationId];
  return db.prepare(`
    UPDATE automation_events
    SET status = 'processing', lease_token = ?, lease_until = unixepoch() + ?,
        transition_token = NULL, updated_at = unixepoch(), attempts = attempts + 1
    WHERE id = (
      SELECT id FROM (
        SELECT id, next_attempt_at AS ready_at FROM automation_events
        WHERE status = 'queued' AND next_attempt_at <= unixepoch() AND attempts < ? ${scope}
        UNION ALL
        SELECT id, lease_until AS ready_at FROM automation_events
        WHERE status = 'processing' AND lease_until <= unixepoch() AND attempts < ? ${scope}
      ) ORDER BY ready_at, id LIMIT 1
    )
    RETURNING id, organization_id AS organizationId, resource_id AS resourceId, lease_token AS token
  `).bind(token, leaseSeconds, maxAttempts, ...args, maxAttempts, ...args).first<LeadClaim>();
}

const liveFence = `id = ? AND organization_id = ? AND resource_id = ? AND status = 'processing'
  AND lease_token = ? AND lease_until > unixepoch()`;

// A successful transition takes the event out of the claimable set in the same D1 batch.
// Business statements require this transaction's token, and D1 rolls the transition back on any failure.
const committedLead = `
  SELECT l.* FROM leads l JOIN automation_events e
    ON e.organization_id = l.organization_id AND e.resource_id = l.id
  WHERE e.id = ? AND e.organization_id = ? AND e.resource_id = ? AND e.transition_token = ?
    AND e.status = 'completed' AND l.status = 'pending'
`;

const resolveClient = `
  WITH candidate AS (${committedLead}),
  email_match AS (
    SELECT cl.id FROM candidate l JOIN clients cl ON cl.organization_id = l.organization_id AND cl.email = l.email LIMIT 1
  ),
  phones AS (
    SELECT cl.id, cl.email FROM candidate l JOIN clients cl
      ON cl.organization_id = l.organization_id AND cl.phone_key = l.phone_key LIMIT 2
  ),
  resolution AS (
    SELECT l.*, coalesce((SELECT id FROM email_match), (SELECT id FROM phones LIMIT 1)) AS match_id,
      (SELECT count(*) FROM phones) > 1 OR EXISTS (
        SELECT 1 FROM email_match em JOIN phones pm ON em.id <> pm.id
      ) OR (l.email IS NOT NULL AND NOT EXISTS (SELECT 1 FROM email_match) AND EXISTS (
        SELECT 1 FROM phones pm WHERE pm.email IS NOT NULL AND pm.email <> l.email COLLATE NOCASE
      )) AS ambiguous
    FROM candidate l
  )
`;

interface LeadDetails {
  name: string;
  email: string | null;
  phone: string | null;
  company: string | null;
  subject: string;
}

export async function processLeadClaim(db: D1Database, claim: LeadClaim): Promise<boolean> {
  const args = [claim.id, claim.organizationId, claim.resourceId, claim.token] as const;
  const transition = crypto.randomUUID();
  const committed = [claim.id, claim.organizationId, claim.resourceId, transition];
  const lead = await db.prepare(`
    SELECT l.name, l.email, l.phone, l.company, l.subject FROM leads l
    WHERE l.id = ? AND l.organization_id = ? AND l.status = 'pending'
      AND EXISTS (SELECT 1 FROM automation_events WHERE ${liveFence})
  `).bind(claim.resourceId, claim.organizationId, ...args).first<LeadDetails>();
  if (!lead) return false;

  const dealId = crypto.randomUUID();
  const [fence] = await db.batch<{ id: string }>([
    db.prepare(`
      UPDATE automation_events
      SET status = 'completed', transition_token = ?, lease_token = NULL, lease_until = NULL,
          last_error = NULL, updated_at = unixepoch()
      WHERE ${liveFence} AND EXISTS (
        SELECT 1 FROM leads WHERE id = ? AND organization_id = ? AND status = 'pending'
      ) RETURNING id
    `).bind(transition, ...args, claim.resourceId, claim.organizationId),

    db.prepare(`
      INSERT INTO clients (id, organization_id, name, email, phone, company, search_text, created_at, updated_at)
      SELECT ?, l.organization_id, l.name, l.email, l.phone, l.company, ?, unixepoch(), unixepoch()
      FROM (${committedLead}) l
      WHERE NOT EXISTS (SELECT 1 FROM clients cl WHERE cl.organization_id = l.organization_id AND cl.email = l.email)
        AND NOT EXISTS (SELECT 1 FROM clients cl WHERE cl.organization_id = l.organization_id AND cl.phone_key = l.phone_key)
      ON CONFLICT (organization_id, email) DO NOTHING
    `).bind(crypto.randomUUID(), clientSearch(lead), ...committed),

    db.prepare(`
      ${resolveClient}
      INSERT INTO deals (id, organization_id, client_id, title, search_text, amount_minor, stage, created_at, updated_at)
      SELECT ?, organization_id, match_id, subject, ?, 0, 'new', unixepoch(), unixepoch()
      FROM resolution WHERE NOT ambiguous AND match_id IS NOT NULL
    `).bind(...committed, dealId, normalizeSearch(lead.subject)),

    db.prepare(`
      INSERT INTO tasks (id, organization_id, title, search_text, priority, client_id, lead_id, deal_id, origin, created_at, updated_at)
      SELECT ?, l.organization_id, l.subject, ?, CASE WHEN d.id IS NULL THEN 'high' ELSE 'normal' END,
             d.client_id, l.id, d.id, 'lead', unixepoch(), unixepoch()
      FROM (${committedLead}) l LEFT JOIN deals d ON d.id = ? AND d.organization_id = l.organization_id
    `).bind(crypto.randomUUID(), normalizeSearch(lead.subject), ...committed, dealId),

    db.prepare(`
      UPDATE leads
      SET status = CASE WHEN t.deal_id IS NULL THEN 'review' ELSE 'processed' END,
          client_id = t.client_id, deal_id = t.deal_id, updated_at = unixepoch()
      FROM (${committedLead}) l JOIN tasks t ON t.lead_id = l.id AND t.organization_id = l.organization_id AND t.origin = 'lead'
      WHERE leads.id = l.id AND leads.organization_id = l.organization_id
    `).bind(...committed),

    db.prepare(`
      INSERT INTO intake_audit (id, organization_id, actor_kind, action, resource_id, created_at)
      SELECT ?, l.organization_id, 'system',
        CASE WHEN l.status = 'review' THEN 'lead.review' ELSE 'lead.processed' END, l.id, unixepoch()
      FROM leads l JOIN automation_events e ON e.resource_id = l.id AND e.organization_id = l.organization_id
      WHERE e.id = ? AND e.organization_id = ? AND e.resource_id = ? AND e.transition_token = ?
        AND e.status = 'completed' AND l.status IN ('processed', 'review')
    `).bind(crypto.randomUUID(), ...committed),
  ]);
  return Boolean(fence?.results.length);
}

function auditFailedEvent(db: D1Database, token: string) {
  return db.prepare(`
    INSERT INTO intake_audit (id, organization_id, actor_kind, action, resource_id, created_at)
    SELECT ?, organization_id, 'system', 'event.failed', id, unixepoch()
    FROM automation_events WHERE transition_token = ? AND status = 'failed'
  `).bind(crypto.randomUUID(), token);
}

async function recordFailure(db: D1Database, claim: LeadClaim) {
  const transition = crypto.randomUUID();
  await db.batch([
    db.prepare(`
      UPDATE automation_events
      SET status = CASE WHEN attempts >= ? THEN 'failed' ELSE 'queued' END,
          next_attempt_at = unixepoch() + 60 * (1 << (attempts - 1)),
          transition_token = ?, lease_token = NULL, lease_until = NULL,
          last_error = 'PROCESSING_ERROR', updated_at = unixepoch()
      WHERE ${liveFence}
    `).bind(maxAttempts, transition, claim.id, claim.organizationId, claim.resourceId, claim.token),
    auditFailedEvent(db, transition),
  ]);
}

async function settleExpiredEvent(db: D1Database, organizationId?: string) {
  const token = crypto.randomUUID();
  const scope = organizationId === undefined ? '' : 'AND organization_id = ?';
  const args = organizationId === undefined ? [] : [organizationId];
  await db.batch([
    db.prepare(`
      UPDATE automation_events
      SET status = 'failed', transition_token = ?, lease_token = NULL, lease_until = NULL,
          last_error = 'LEASE_EXPIRED', updated_at = unixepoch()
      WHERE id = (
        SELECT id FROM automation_events WHERE status = 'processing' AND lease_until <= unixepoch()
          AND attempts >= ? ${scope} ORDER BY lease_until, id LIMIT 1
      )
    `).bind(token, maxAttempts, ...args),
    auditFailedEvent(db, token),
  ]);
}

export async function runLeadQueue(db: D1Database, organizationId?: string) {
  await settleExpiredEvent(db, organizationId);
  let claimed = 0;
  for (let index = 0; index < maxClaimsPerRun; index++) {
    const claim = await claimLeadEvent(db, organizationId);
    if (!claim) break;
    claimed++;
    try {
      await processLeadClaim(db, claim);
    } catch {
      await recordFailure(db, claim);
    }
  }
  if (organizationId === undefined) {
    await db.prepare(`
      DELETE FROM intake_limits WHERE (day_start, scope, scope_id) IN (
        SELECT day_start, scope, scope_id FROM intake_limits
        WHERE day_start < unixepoch() - 2 * 86400 ORDER BY day_start LIMIT 50
      )
    `).run();
  }
  return { claimed };
}

export async function retryLeadEvent(db: D1Database, input: { organizationId: string; userId: string; eventId: string }) {
  const token = crypto.randomUUID();
  const [result] = await db.batch<{ id: string }>([
    db.prepare(`
      UPDATE automation_events
      SET status = 'queued', attempts = 0, next_attempt_at = unixepoch(),
          transition_token = ?, last_error = NULL, updated_at = unixepoch()
      WHERE id = ? AND organization_id = ? AND status = 'failed' AND EXISTS (
        SELECT 1 FROM organization_members
        WHERE organization_id = automation_events.organization_id AND user_id = ? AND role IN ('owner', 'admin')
      ) RETURNING id
    `).bind(token, input.eventId, input.organizationId, input.userId),
    db.prepare(`
      INSERT INTO intake_audit (id, organization_id, actor_kind, actor_id, action, resource_id, created_at)
      SELECT ?, organization_id, 'member', ?, 'event.retry', id, unixepoch()
      FROM automation_events WHERE id = ? AND organization_id = ? AND transition_token = ? AND status = 'queued'
    `).bind(crypto.randomUUID(), input.userId, input.eventId, input.organizationId, token),
  ]);
  return Boolean(result?.results.length);
}
