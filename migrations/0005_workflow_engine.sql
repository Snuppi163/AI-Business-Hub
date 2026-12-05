CREATE TABLE workflows (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  created_by TEXT NOT NULL REFERENCES users(id),
  create_key TEXT NOT NULL,
  create_hash TEXT NOT NULL CHECK (length(create_hash) = 64),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  draft_json TEXT NOT NULL CHECK (json_valid(draft_json) AND length(CAST(draft_json AS BLOB)) <= 12000),
  published_version INTEGER,
  active_version INTEGER,
  blocked_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(blocked_json) AND json_type(blocked_json) = 'array' AND length(blocked_json) <= 40),
  activated_by TEXT REFERENCES users(id),
  archived_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, created_by, create_key),
  CHECK ((active_version IS NULL) = (activated_by IS NULL)),
  CHECK (archived_at IS NULL OR active_version IS NULL),
  FOREIGN KEY (organization_id, id, published_version) REFERENCES workflow_versions(organization_id, workflow_id, version),
  FOREIGN KEY (organization_id, id, active_version) REFERENCES workflow_versions(organization_id, workflow_id, version)
) STRICT;
CREATE INDEX workflows_history ON workflows(organization_id, created_at DESC, id DESC);
CREATE INDEX workflows_active ON workflows(organization_id, id) WHERE active_version IS NOT NULL;

CREATE TABLE workflow_versions (
  organization_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 40),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  source_revision INTEGER NOT NULL CHECK (source_revision > 0),
  graph_json TEXT NOT NULL CHECK (json_valid(graph_json) AND length(CAST(graph_json AS BLOB)) <= 12000),
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('manual','lead_processed','deal_stage_changed')),
  manual_context TEXT CHECK (manual_context IN ('none','lead','deal')),
  entry_node TEXT NOT NULL,
  published_by TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (organization_id, workflow_id, version),
  UNIQUE (organization_id, workflow_id, source_revision),
  CHECK ((trigger_kind = 'manual') = (manual_context IS NOT NULL)),
  FOREIGN KEY (organization_id, workflow_id) REFERENCES workflows(organization_id, id)
) STRICT;
CREATE TRIGGER workflow_version_immutable_update BEFORE UPDATE ON workflow_versions
BEGIN SELECT RAISE(ABORT, 'WORKFLOW_VERSION_IMMUTABLE'); END;
CREATE TRIGGER workflow_version_immutable_delete BEFORE DELETE ON workflow_versions
BEGIN SELECT RAISE(ABORT, 'WORKFLOW_VERSION_IMMUTABLE'); END;

CREATE TABLE workflow_events (
  id TEXT PRIMARY KEY NOT NULL DEFAULT (lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) ||
    '-4' || substr(hex(randomblob(2)), 2) || '-8' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))),
  organization_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('manual','lead_processed','deal_stage_changed')),
  source_key TEXT NOT NULL,
  initiator_id TEXT NOT NULL REFERENCES users(id),
  request_hash TEXT CHECK (request_hash IS NULL OR length(request_hash) = 64),
  lead_id TEXT,
  lead_status TEXT CHECK (lead_status IN ('processed','review')),
  deal_id TEXT,
  deal_stage TEXT CHECK (deal_stage IN ('new','qualified','proposal','won','lost')),
  deal_version INTEGER CHECK (deal_version >= 1),
  created_at INTEGER NOT NULL,
  UNIQUE (organization_id, id, workflow_id, version),
  UNIQUE (organization_id, workflow_id, source, source_key),
  CHECK ((source = 'manual') = (request_hash IS NOT NULL)),
  CHECK ((lead_id IS NULL) = (lead_status IS NULL)),
  CHECK ((deal_id IS NULL) = (deal_version IS NULL) AND (deal_id IS NULL) = (deal_stage IS NULL)),
  FOREIGN KEY (organization_id, workflow_id, version) REFERENCES workflow_versions(organization_id, workflow_id, version),
  FOREIGN KEY (organization_id, lead_id) REFERENCES leads(organization_id, id),
  FOREIGN KEY (organization_id, deal_id) REFERENCES deals(organization_id, id)
) STRICT;
CREATE INDEX workflow_events_manual_recent ON workflow_events(organization_id, created_at) WHERE source = 'manual';

CREATE TABLE workflow_runs (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','running','delayed','retry','waiting_approval','waiting_agent',
    'completed','failed','quota_exceeded','cancelled')),
  current_node TEXT NOT NULL,
  deal_stage TEXT CHECK (deal_stage IN ('new','qualified','proposal','won','lost')),
  deal_version INTEGER CHECK (deal_version >= 1),
  agent_outcome TEXT CHECK (agent_outcome IN ('completed','needs_info')),
  error_code TEXT,
  due_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  lease_token TEXT,
  lease_until INTEGER,
  transition_token TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER,
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, id, version),
  CHECK ((status = 'running' AND lease_token IS NOT NULL AND lease_until IS NOT NULL)
    OR (status <> 'running' AND lease_token IS NULL AND lease_until IS NULL)),
  CHECK ((status IN ('completed','failed','quota_exceeded','cancelled')) = (finished_at IS NOT NULL)),
  FOREIGN KEY (organization_id, id, workflow_id, version) REFERENCES workflow_events(organization_id, id, workflow_id, version)
) STRICT;
CREATE INDEX workflow_runs_queue ON workflow_runs(due_at, id) WHERE finished_at IS NULL;
CREATE INDEX workflow_runs_active_org ON workflow_runs(organization_id, workflow_id) WHERE finished_at IS NULL;
CREATE INDEX workflow_runs_history ON workflow_runs(organization_id, created_at DESC, id DESC);
CREATE INDEX workflow_runs_status ON workflow_runs(organization_id, status, created_at DESC, id DESC);
CREATE INDEX workflow_runs_workflow_status ON workflow_runs(organization_id, workflow_id, status, created_at DESC, id DESC);
CREATE INDEX workflow_runs_history_workflow ON workflow_runs(organization_id, workflow_id, created_at DESC, id DESC);
CREATE UNIQUE INDEX workflow_runs_lease ON workflow_runs(lease_token) WHERE lease_token IS NOT NULL;

CREATE TABLE workflow_steps (
  organization_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('start','condition','agent','task','stage','wait','approval','end')),
  status TEXT NOT NULL CHECK (status IN ('running','delayed','retry','waiting_approval','waiting_agent','completed',
    'failed','quota_exceeded','cancelled')),
  attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts BETWEEN 1 AND 3),
  attempt_lease TEXT NOT NULL,
  resume_at INTEGER,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (organization_id, run_id, node_id),
  FOREIGN KEY (organization_id, run_id) REFERENCES workflow_runs(organization_id, id)
) STRICT;

CREATE TABLE workflow_attempts (
  organization_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt BETWEEN 1 AND 3),
  status TEXT NOT NULL CHECK (status IN ('running','waiting','completed','failed','interrupted','cancelled')),
  error_code TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  PRIMARY KEY (organization_id, run_id, node_id, attempt),
  FOREIGN KEY (organization_id, run_id, node_id) REFERENCES workflow_steps(organization_id, run_id, node_id)
) STRICT;

CREATE TABLE workflow_results (
  organization_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  result_json TEXT NOT NULL CHECK (json_valid(result_json) AND length(result_json) <= 1024),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (organization_id, run_id, node_id),
  FOREIGN KEY (organization_id, run_id, node_id) REFERENCES workflow_steps(organization_id, run_id, node_id)
) STRICT;

CREATE TABLE workflow_approvals (
  organization_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  node_id TEXT NOT NULL,
  action_node TEXT NOT NULL,
  action_kind TEXT NOT NULL CHECK (action_kind IN ('task','stage')),
  args_hash TEXT NOT NULL CHECK (length(args_hash) = 64),
  status TEXT NOT NULL CHECK (status IN ('pending','approved','consumed','expired','cancelled')),
  expires_at INTEGER NOT NULL,
  approved_by TEXT REFERENCES users(id),
  decision_token TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (organization_id, run_id, node_id),
  UNIQUE (organization_id, run_id, action_node),
  FOREIGN KEY (organization_id, run_id, version) REFERENCES workflow_runs(organization_id, id, version),
  FOREIGN KEY (organization_id, run_id, node_id) REFERENCES workflow_steps(organization_id, run_id, node_id)
) STRICT;

CREATE TABLE workflow_agent_links (
  organization_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  agent_run_id TEXT NOT NULL,
  owned INTEGER NOT NULL CHECK (owned IN (0,1)),
  PRIMARY KEY (organization_id, run_id, node_id),
  FOREIGN KEY (organization_id, run_id, node_id) REFERENCES workflow_steps(organization_id, run_id, node_id),
  FOREIGN KEY (organization_id, agent_run_id) REFERENCES agent_runs(organization_id, id)
) STRICT;
CREATE INDEX workflow_agent_child ON workflow_agent_links(organization_id, agent_run_id) WHERE owned = 1;

CREATE TABLE workflow_audit (
  organization_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  node_id TEXT,
  actor_id TEXT NOT NULL REFERENCES users(id),
  action TEXT NOT NULL CHECK (action IN ('task.created','deal.stage_changed','action.approved','agent.enqueued','agent.reused','run.cancelled')),
  resource_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (organization_id, run_id, node_id, action),
  CHECK ((action = 'run.cancelled') = (node_id IS NULL)),
  FOREIGN KEY (organization_id, run_id) REFERENCES workflow_runs(organization_id, id),
  FOREIGN KEY (organization_id, run_id, node_id) REFERENCES workflow_steps(organization_id, run_id, node_id)
) STRICT;
CREATE UNIQUE INDEX workflow_audit_run_control ON workflow_audit(organization_id, run_id) WHERE node_id IS NULL;

CREATE TABLE workflow_turns (
  organization_id TEXT PRIMARY KEY NOT NULL REFERENCES organizations(id),
  last_turn INTEGER NOT NULL
) STRICT;
CREATE INDEX workflow_turns_latest ON workflow_turns(last_turn DESC);

CREATE TABLE workflow_daily (
  day_start INTEGER NOT NULL,
  scope_id TEXT NOT NULL,
  admissions INTEGER NOT NULL DEFAULT 0 CHECK (admissions >= 0),
  operations INTEGER NOT NULL DEFAULT 0 CHECK (operations >= 0),
  rejected_receipts INTEGER NOT NULL DEFAULT 0 CHECK (rejected_receipts >= 0),
  PRIMARY KEY (day_start, scope_id)
) STRICT;

-- Limit diagnostic writes for rejected automatic deliveries, including unthrottled CRM edits.
-- IGNORE skips only this event insertion. The originating CRM change remains part of its batch.
CREATE TRIGGER workflow_limit_rejected_receipts BEFORE INSERT ON workflow_events
WHEN NEW.source <> 'manual' AND (
  coalesce((SELECT rejected_receipts FROM workflow_daily WHERE scope_id = NEW.organization_id
    AND day_start = NEW.created_at - NEW.created_at % 86400), 0) >= 8
  OR coalesce((SELECT rejected_receipts FROM workflow_daily WHERE scope_id = '*'
    AND day_start = NEW.created_at - NEW.created_at % 86400), 0) >= 40
) AND (
  (SELECT count(*) FROM workflow_runs WHERE organization_id = NEW.organization_id AND finished_at IS NULL) >= 8
  OR (SELECT count(*) FROM workflow_runs WHERE finished_at IS NULL) >= 64
  OR coalesce((SELECT admissions FROM workflow_daily WHERE day_start = NEW.created_at - NEW.created_at % 86400
    AND scope_id = NEW.organization_id), 0) >= 24
  OR coalesce((SELECT admissions FROM workflow_daily WHERE day_start = NEW.created_at - NEW.created_at % 86400
    AND scope_id = '*'), 0) >= 120
)
BEGIN SELECT RAISE(IGNORE); END;

CREATE TRIGGER workflow_event_admission AFTER INSERT ON workflow_events
BEGIN
  INSERT INTO workflow_runs (id, organization_id, workflow_id, version, status, current_node,
    deal_stage, deal_version, error_code, due_at, expires_at, created_at, updated_at, finished_at)
  SELECT NEW.id, NEW.organization_id, NEW.workflow_id, NEW.version,
    CASE WHEN admitted THEN 'queued' ELSE 'quota_exceeded' END, v.entry_node, NEW.deal_stage, NEW.deal_version,
    CASE WHEN NOT admitted THEN 'ADMISSION_LIMIT' END, NEW.created_at, NEW.created_at + 14400,
    NEW.created_at, NEW.created_at, CASE WHEN NOT admitted THEN NEW.created_at END
  FROM workflow_versions v, (SELECT
    (SELECT count(*) FROM workflow_runs WHERE organization_id = NEW.organization_id AND finished_at IS NULL) < 8
    AND (SELECT count(*) FROM workflow_runs WHERE finished_at IS NULL) < 64
    AND coalesce((SELECT admissions FROM workflow_daily WHERE day_start = NEW.created_at - NEW.created_at % 86400
      AND scope_id = NEW.organization_id), 0) < 24
    AND coalesce((SELECT admissions FROM workflow_daily WHERE day_start = NEW.created_at - NEW.created_at % 86400
      AND scope_id = '*'), 0) < 120 AS admitted)
  WHERE v.organization_id = NEW.organization_id AND v.workflow_id = NEW.workflow_id AND v.version = NEW.version;

  INSERT INTO workflow_daily (day_start, scope_id, admissions, rejected_receipts)
    SELECT NEW.created_at - NEW.created_at % 86400, NEW.organization_id, status = 'queued', status = 'quota_exceeded'
      FROM workflow_runs WHERE id = NEW.id
    UNION ALL SELECT NEW.created_at - NEW.created_at % 86400, '*', status = 'queued', status = 'quota_exceeded'
      FROM workflow_runs WHERE id = NEW.id
    ON CONFLICT (day_start, scope_id) DO UPDATE SET admissions = admissions + excluded.admissions,
      rejected_receipts = rejected_receipts + excluded.rejected_receipts;
END;

CREATE TRIGGER workflow_capture_lead AFTER UPDATE OF status ON leads
WHEN OLD.status = 'pending' AND NEW.status IN ('processed','review') AND EXISTS (
  SELECT 1 FROM automation_events e WHERE e.organization_id = NEW.organization_id AND e.resource_id = NEW.id
    AND e.type = 'lead.received' AND e.status = 'completed'
)
BEGIN
  INSERT INTO workflow_events (organization_id, workflow_id, version, source, source_key, initiator_id,
    lead_id, lead_status, deal_id, deal_stage, deal_version, created_at)
  SELECT w.organization_id, w.id, v.version, v.trigger_kind, NEW.id, w.activated_by,
    NEW.id, NEW.status, d.id, d.stage, d.version, unixepoch()
  FROM workflows w
  JOIN workflow_versions v ON v.organization_id = w.organization_id AND v.workflow_id = w.id AND v.version = w.active_version
  JOIN organization_members m ON m.organization_id = w.organization_id AND m.user_id = w.activated_by AND m.role = 'owner'
  LEFT JOIN deals d ON d.organization_id = NEW.organization_id AND d.id = NEW.deal_id
  WHERE w.organization_id = NEW.organization_id AND w.active_version IS NOT NULL AND v.trigger_kind = 'lead_processed'
  ON CONFLICT (organization_id, workflow_id, source, source_key) DO NOTHING;
END;

-- The CRM update batch inserts this audit stamp before its versioned UPDATE. Workflow effects use workflow_audit.
CREATE TRIGGER workflow_capture_deal AFTER UPDATE OF stage ON deals
WHEN OLD.stage <> NEW.stage AND EXISTS (
  SELECT 1 FROM crm_audit_events a WHERE a.organization_id = NEW.organization_id
    AND a.action = 'deal.update' AND a.resource_id = NEW.id AND a.resource_version = NEW.version
)
BEGIN
  INSERT INTO workflow_events (organization_id, workflow_id, version, source, source_key, initiator_id,
    deal_id, deal_stage, deal_version, created_at)
  SELECT w.organization_id, w.id, v.version, v.trigger_kind, NEW.id || ':' || NEW.version, w.activated_by,
    NEW.id, NEW.stage, NEW.version, unixepoch()
  FROM workflows w
  JOIN workflow_versions v ON v.organization_id = w.organization_id AND v.workflow_id = w.id AND v.version = w.active_version
  JOIN organization_members m ON m.organization_id = w.organization_id AND m.user_id = w.activated_by AND m.role = 'owner'
  WHERE w.organization_id = NEW.organization_id AND w.active_version IS NOT NULL AND v.trigger_kind = 'deal_stage_changed'
  ON CONFLICT (organization_id, workflow_id, source, source_key) DO NOTHING;
END;

CREATE TRIGGER workflow_run_terminal_guard BEFORE UPDATE OF status ON workflow_runs
WHEN OLD.finished_at IS NOT NULL AND NEW.status <> OLD.status
BEGIN SELECT RAISE(ABORT, 'WORKFLOW_TERMINAL'); END;

CREATE TRIGGER workflow_run_terminal_cleanup AFTER UPDATE OF status ON workflow_runs
WHEN OLD.finished_at IS NULL AND NEW.finished_at IS NOT NULL
BEGIN
  UPDATE workflow_steps SET status = NEW.status, error_code = NEW.error_code, updated_at = unixepoch()
  WHERE organization_id = NEW.organization_id AND run_id = NEW.id AND status <> 'completed'
    AND NEW.status <> 'completed';
  UPDATE workflow_attempts SET status = CASE WHEN NEW.status = 'cancelled' THEN 'cancelled' ELSE 'failed' END,
    error_code = NEW.error_code, finished_at = unixepoch()
  WHERE organization_id = NEW.organization_id AND run_id = NEW.id AND status IN ('running','waiting');
  UPDATE workflow_approvals SET status = CASE WHEN expires_at <= unixepoch() THEN 'expired' ELSE 'cancelled' END
  WHERE organization_id = NEW.organization_id AND run_id = NEW.id AND status IN ('pending','approved');
  UPDATE agent_runs SET status = 'cancelled', lease_token = NULL, lease_until = NULL,
    finished_at = unixepoch(), updated_at = unixepoch()
  WHERE organization_id = NEW.organization_id AND status IN ('pending','running','waiting_approval')
    AND id IN (SELECT agent_run_id FROM workflow_agent_links
      WHERE organization_id = NEW.organization_id AND run_id = NEW.id AND owned = 1);
END;

CREATE TRIGGER workflow_disable_runs AFTER UPDATE OF active_version ON workflows
WHEN OLD.active_version IS NOT NULL AND NEW.active_version IS NULL
BEGIN
  UPDATE workflow_runs SET status = 'cancelled', error_code = 'WORKFLOW_DISABLED', updated_at = unixepoch(),
    finished_at = unixepoch(), lease_token = NULL, lease_until = NULL
  WHERE organization_id = NEW.organization_id AND workflow_id = NEW.id AND finished_at IS NULL;
END;
