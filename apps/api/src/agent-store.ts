import { agentConfigSchema, agentModel, type AgentConfig } from '../../../packages/shared/src/agents';
import { agentParentAuthority } from './workflow-policy';

export const runColumns = `id, lead_id AS leadId, config_version AS configVersion, source, status, step,
  tools_used AS toolsUsed, estimated_units AS estimatedUnits, due_at AS dueAt, lease_until AS leaseUntil, error_code AS errorCode,
  result, created_at AS createdAt, updated_at AS updatedAt, finished_at AS finishedAt, retry_of AS retryOf`;

export type AgentClaim = { id: string; organizationId: string; token: string };

export const runFence = `r.id = ? AND r.organization_id = ? AND r.status = 'running'
  AND r.lease_token = ? AND r.lease_until > unixepoch()`;

export function fenceArgs(claim: AgentClaim) {
  return [claim.id, claim.organizationId, claim.token] as const;
}

// This policy is checked in the SQL that authorizes a new external call or tool write.
export const providerVerified = `EXISTS (SELECT 1 FROM agent_provider_smokes smoke
  WHERE smoke.organization_id = a.organization_id AND smoke.model = '${agentModel}'
    AND smoke.status = 'verified' AND smoke.created_at >= unixepoch() - 7 * 86400)`;

export const permissionFence = `EXISTS (
  SELECT 1 FROM agent_configs a JOIN organization_members m ON m.organization_id = a.organization_id
  WHERE a.id = r.agent_id AND a.organization_id = r.organization_id AND a.enabled = 1
    AND m.user_id = r.initiator_id AND ${providerVerified} AND ${agentParentAuthority}
    AND ((r.source = 'manual' AND m.role IN ('owner','admin','manager'))
      OR (r.source = 'automatic' AND m.role = 'owner' AND a.auto_enabled = 1 AND a.updated_by = r.initiator_id))
)`;

export async function getAgentConfig(db: D1Database, organizationId: string) {
  const row = await db.prepare(`
    SELECT v.config_json AS configJson FROM agent_configs a JOIN agent_versions v
      ON v.organization_id = a.organization_id AND v.agent_id = a.id AND v.version = a.version
    WHERE a.organization_id = ?
  `).bind(organizationId).first<{ configJson: string }>();
  return row ? agentConfigSchema.parse(JSON.parse(row.configJson)) : null;
}

export async function saveAgentConfig(db: D1Database, organizationId: string, userId: string, config: AgentConfig) {
  const next = config.version;
  if (next === 1) {
    const id = crypto.randomUUID();
    const [created] = await db.batch<{ id: string }>([
      db.prepare(`
        INSERT INTO agent_configs (id, organization_id, enabled, auto_enabled, auto_since, version, updated_at, updated_by)
        SELECT ?, ?, ?, ?, CASE WHEN ? THEN unixepoch() END, 1, unixepoch(), ?
        WHERE EXISTS (SELECT 1 FROM organization_members WHERE organization_id = ? AND user_id = ? AND role = 'owner')
        ON CONFLICT (organization_id) DO NOTHING RETURNING id
      `).bind(id, organizationId, Number(config.enabled), Number(config.autoEnabled), Number(config.autoEnabled), userId, organizationId, userId),
      db.prepare(`
        INSERT INTO agent_versions (organization_id, agent_id, version, config_json, created_at)
        SELECT organization_id, id, 1, ?, unixepoch() FROM agent_configs WHERE id = ? AND organization_id = ?
      `).bind(JSON.stringify(config), id, organizationId),
    ]);
    return Boolean(created?.results.length);
  }

  const [version] = await db.batch<{ agent_id: string }>([
    db.prepare(`
      INSERT INTO agent_versions (organization_id, agent_id, version, config_json, created_at)
      SELECT a.organization_id, a.id, ?, ?, unixepoch()
      FROM agent_configs a JOIN organization_members m ON m.organization_id = a.organization_id
      WHERE a.organization_id = ? AND a.version = ? AND m.user_id = ? AND m.role = 'owner'
      RETURNING agent_id
    `).bind(next, JSON.stringify(config), organizationId, next - 1, userId),
    db.prepare(`
      UPDATE agent_configs
      SET enabled = ?, auto_enabled = ?, auto_since = CASE WHEN ? = 0 THEN NULL
        WHEN auto_enabled = 0 THEN unixepoch() ELSE auto_since END,
        version = ?, updated_at = unixepoch(), updated_by = ?
      WHERE organization_id = ? AND version = ?
        AND EXISTS (SELECT 1 FROM agent_versions WHERE agent_id = agent_configs.id AND version = ?)
    `).bind(Number(config.enabled), Number(config.autoEnabled), Number(config.autoEnabled), next, userId, organizationId, next - 1, next),
  ]);
  return Boolean(version?.results.length);
}

export type RunScope = { organizationId: string; runId: string; actorId?: string };

export async function claimAgentRun(db: D1Database, scope?: RunScope) {
  const location = !scope ? '' : scope.actorId ? `AND organization_id = ? AND id = ? AND EXISTS (
    SELECT 1 FROM organization_members m WHERE m.organization_id = agent_runs.organization_id AND m.user_id = ?
      AND (m.role IN ('owner','admin') OR (m.role = 'manager' AND m.user_id = agent_runs.initiator_id))
  )` : 'AND organization_id = ? AND id = ?';
  const args = scope ? [scope.organizationId, scope.runId, ...(scope.actorId ? [scope.actorId] : [])] : [];
  return db.prepare(`
    UPDATE agent_runs
    SET status = 'running', lease_token = ?, lease_until = unixepoch() + 40, updated_at = unixepoch()
    WHERE id = (
      SELECT id FROM (
        SELECT id, due_at AS ready FROM agent_runs WHERE status = 'pending' AND due_at <= unixepoch() ${location}
        UNION ALL
        SELECT id, lease_until AS ready FROM agent_runs WHERE status = 'running' AND lease_until <= unixepoch() ${location}
      ) ORDER BY ready, id LIMIT 1
    ) RETURNING id, organization_id AS organizationId, lease_token AS token
  `).bind(crypto.randomUUID(), ...args, ...args).first<AgentClaim>();
}

export async function enqueueAutomaticRun(db: D1Database) {
  await db.prepare(`
    INSERT INTO agent_runs (id, organization_id, agent_id, config_version, lead_id, initiator_id,
      source, status, due_at, created_at, updated_at)
    SELECT ?, a.organization_id, a.id, a.version, l.id, a.updated_by,
      'automatic', 'pending', unixepoch(), unixepoch(), unixepoch()
    FROM agent_configs a JOIN leads l ON l.organization_id = a.organization_id
    JOIN lead_sources s ON s.organization_id = a.organization_id AND s.id = l.source_id
    JOIN organization_members m ON m.organization_id = a.organization_id AND m.user_id = a.updated_by
    WHERE a.enabled = 1 AND a.auto_enabled = 1 AND m.role = 'owner' AND s.active = 1 AND ${providerVerified}
      AND l.status = 'processed' AND l.agent_enqueued_at IS NULL AND l.created_at > a.auto_since
      AND NOT EXISTS (SELECT 1 FROM agent_runs WHERE organization_id = a.organization_id AND status IN ('pending','running','waiting_approval'))
    ORDER BY l.created_at, l.id LIMIT 1
    ON CONFLICT DO NOTHING
  `).bind(crypto.randomUUID()).run();
}

type ActorRun = {
  organizationId: string; userId: string; leadId: string;
  requestKey: string; retryOf: string | null;
};
export async function enqueueManualRun(db: D1Database, args: ActorRun) {
  const runId = crypto.randomUUID();
  const [, lookup] = await db.batch([
    db.prepare(`
      INSERT INTO agent_runs (id, organization_id, agent_id, config_version, lead_id, initiator_id,
        source, status, due_at, created_at, updated_at, request_key, retry_of)
      SELECT ?, a.organization_id, a.id, a.version, l.id, ?,
             'manual', 'pending', unixepoch(), unixepoch(), unixepoch(), ?, ?
      FROM agent_configs a JOIN leads l ON l.organization_id = a.organization_id
      JOIN organization_members m ON m.organization_id = a.organization_id
      WHERE a.organization_id = ? AND l.id = ? AND l.status IN ('processed','review') AND a.enabled = 1
        AND m.user_id = ? AND m.role IN ('owner','admin','manager')
        AND (? IS NULL OR EXISTS (
          SELECT 1 FROM agent_runs previous WHERE previous.organization_id = a.organization_id
            AND previous.id = ? AND previous.lead_id = l.id AND previous.status IN ('completed','failed','cancelled','quota_exceeded')
            AND (previous.initiator_id = m.user_id OR m.role IN ('owner','admin'))
        ))
      ON CONFLICT DO NOTHING
    `).bind(runId, args.userId, args.requestKey, args.retryOf, args.organizationId, args.leadId, args.userId,
      args.retryOf, args.retryOf),
    db.prepare(`
      SELECT ${runColumns} FROM agent_runs WHERE organization_id = ? AND initiator_id = ? AND request_key = ?
    `).bind(args.organizationId, args.userId, args.requestKey),
  ]);
  return { runId, row: lookup?.results[0] };
}

export interface RunContext {
  step: number;
  toolsUsed: number;
  estimatedUnits: number;
  leadId: string;
  subject: string;
  message: string;
  leadStatus: 'pending' | 'processed' | 'review';
  source: 'manual' | 'automatic';
  config: AgentConfig;
  current: AgentConfig;
  role: 'owner' | 'admin' | 'manager' | 'support' | 'analyst' | 'viewer' | 'demo' | null;
  errorCode: string | null;
  allowed: number;
  verified: number;
}

export async function loadRunContext(db: D1Database, claim: AgentClaim) {
  const row = await db.prepare(`
    SELECT r.step, r.tools_used AS toolsUsed, r.estimated_units AS estimatedUnits, r.lead_id AS leadId,
      l.subject, l.message, l.status AS leadStatus, r.source, m.role, r.error_code AS errorCode,
      snapshot.config_json AS snapshotJson, latest.config_json AS latestJson,
      ${permissionFence} AS allowed, ${providerVerified} AS verified
    FROM agent_runs r JOIN leads l ON l.organization_id = r.organization_id AND l.id = r.lead_id
    JOIN agent_configs a ON a.organization_id = r.organization_id AND a.id = r.agent_id
    JOIN agent_versions snapshot ON snapshot.organization_id = r.organization_id
      AND snapshot.agent_id = r.agent_id AND snapshot.version = r.config_version
    JOIN agent_versions latest ON latest.organization_id = r.organization_id AND latest.agent_id = a.id AND latest.version = a.version
    LEFT JOIN organization_members m ON m.organization_id = r.organization_id AND m.user_id = r.initiator_id
    WHERE ${runFence}
  `).bind(...fenceArgs(claim)).first<Omit<RunContext, 'config' | 'current'> & { snapshotJson: string; latestJson: string }>();
  if (!row) return null;
  const { snapshotJson, latestJson, ...fields } = row;
  return { ...fields, config: agentConfigSchema.parse(JSON.parse(snapshotJson)), current: agentConfigSchema.parse(JSON.parse(latestJson)) };
}

export async function finishRun(db: D1Database, claim: AgentClaim, status: 'failed' | 'quota_exceeded', error: string) {
  await db.prepare(`
    UPDATE agent_runs AS r SET status = ?, error_code = ?, lease_token = NULL, lease_until = NULL,
      updated_at = unixepoch(), finished_at = unixepoch()
    WHERE ${runFence}
  `).bind(status, error, ...fenceArgs(claim)).run();
}

export async function completeAgentRun(db: D1Database, claim: AgentClaim, currentVersion: number) {
  const liveVersion = '(SELECT version FROM agent_configs WHERE id = r.agent_id AND organization_id = r.organization_id)';
  const [completed, deferred] = await db.batch([
    db.prepare(`
    UPDATE agent_runs AS r SET status = 'completed',
      error_code = CASE WHEN EXISTS (SELECT 1 FROM agent_lead_outputs o
        WHERE o.organization_id = r.organization_id AND o.run_id = r.id AND o.category = 'review')
        THEN 'NEEDS_INFORMATION' END,
      lease_token = NULL, lease_until = NULL,
      updated_at = unixepoch(), finished_at = unixepoch()
    WHERE ${runFence} AND ${permissionFence} AND ${liveVersion} = ?
    `).bind(...fenceArgs(claim), currentVersion),
    db.prepare(`
      UPDATE agent_runs AS r SET status = 'pending', due_at = unixepoch(), lease_token = NULL, lease_until = NULL,
        updated_at = unixepoch()
      WHERE ${runFence} AND ${permissionFence} AND ${liveVersion} <> ?
    `).bind(...fenceArgs(claim), currentVersion),
  ]);
  return Boolean(completed?.meta.changes || deferred?.meta.changes);
}

export async function expireAgentApprovals(db: D1Database) {
  await db.prepare(`
    UPDATE agent_runs SET status = 'failed', error_code = 'APPROVAL_EXPIRED', updated_at = unixepoch(), finished_at = unixepoch()
    WHERE id = (SELECT r.id FROM agent_actions a JOIN agent_runs r ON r.organization_id = a.organization_id AND r.id = a.run_id
      WHERE r.status = 'waiting_approval' AND a.status = 'waiting_approval' AND a.approval_until <= unixepoch()
      ORDER BY a.approval_until LIMIT 1)
  `).run();
}

export const platformDailyUnits = 7000;
export const organizationDailyUnits = 500;
export const utcDayStart = 'unixepoch() - unixepoch() % 86400';

export async function reserveAgentCall(
  db: D1Database, claim: AgentClaim, input: { step: number; attempt: number; units: number; maxUnits: number },
) {
  const id = crypto.randomUUID();
  const [reserved] = await db.batch<{ id: string }>([
    db.prepare(`
      INSERT INTO agent_calls (id, organization_id, run_id, step, attempt, reservation_token, day_start,
        estimated_units, status, created_at)
      SELECT ?, r.organization_id, r.id, ?, ?, r.lease_token, ${utcDayStart}, ?, 'reserved', unixepoch()
      FROM agent_runs r WHERE ${runFence} AND ${permissionFence} AND estimated_units + ? <= ?
        AND coalesce((SELECT estimated_units FROM agent_budget
          WHERE day_start = ${utcDayStart} AND scope = 'platform' AND scope_id = '*'), 0) + ? <= ?
        AND coalesce((SELECT estimated_units FROM agent_budget
          WHERE day_start = ${utcDayStart} AND scope = 'organization' AND scope_id = r.organization_id), 0) + ? <= ?
      ON CONFLICT (organization_id, run_id, step, attempt) DO NOTHING RETURNING id
    `).bind(id, input.step, input.attempt, input.units, ...fenceArgs(claim), input.units, input.maxUnits,
      input.units, platformDailyUnits, input.units, organizationDailyUnits),
    db.prepare(`
      INSERT INTO agent_budget (day_start, scope, scope_id, estimated_units, calls)
      SELECT day_start, 'platform', '*', estimated_units, 1 FROM agent_calls WHERE id = ?
      UNION ALL SELECT day_start, 'organization', organization_id, estimated_units, 1 FROM agent_calls WHERE id = ?
      ON CONFLICT (day_start, scope, scope_id) DO UPDATE SET
        estimated_units = agent_budget.estimated_units + excluded.estimated_units, calls = agent_budget.calls + 1
    `).bind(id, id),
    db.prepare(`
      UPDATE agent_runs SET estimated_units = estimated_units + ?, updated_at = unixepoch()
      WHERE id = ? AND organization_id = ? AND EXISTS (SELECT 1 FROM agent_calls WHERE id = ?)
    `).bind(input.units, claim.id, claim.organizationId, id),
  ]);
  return reserved?.results[0]?.id ?? null;
}
