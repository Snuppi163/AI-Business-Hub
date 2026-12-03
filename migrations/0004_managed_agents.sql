CREATE TABLE agent_configs (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL UNIQUE REFERENCES organizations(id),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  auto_enabled INTEGER NOT NULL DEFAULT 0 CHECK (auto_enabled IN (0, 1)),
  auto_since INTEGER,
  version INTEGER NOT NULL CHECK (version > 0),
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL REFERENCES users(id),
  UNIQUE (organization_id, id),
  CHECK (auto_enabled = 0 OR (enabled = 1 AND auto_since IS NOT NULL))
) STRICT;

CREATE TABLE agent_versions (
  organization_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  config_json TEXT NOT NULL CHECK (json_valid(config_json)),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (organization_id, agent_id, version),
  FOREIGN KEY (organization_id, agent_id) REFERENCES agent_configs(organization_id, id)
) STRICT;

CREATE TABLE agent_runs (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  agent_id TEXT NOT NULL,
  config_version INTEGER NOT NULL,
  lead_id TEXT NOT NULL,
  initiator_id TEXT NOT NULL REFERENCES users(id),
  source TEXT NOT NULL CHECK (source IN ('manual', 'automatic')),
  retry_of TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'waiting_approval', 'completed', 'failed', 'cancelled', 'quota_exceeded')),
  step INTEGER NOT NULL DEFAULT 0 CHECK (step BETWEEN 0 AND 5),
  tools_used INTEGER NOT NULL DEFAULT 0 CHECK (tools_used BETWEEN 0 AND 8),
  estimated_units INTEGER NOT NULL DEFAULT 0 CHECK (estimated_units >= 0),
  due_at INTEGER NOT NULL,
  lease_token TEXT,
  lease_until INTEGER,
  error_code TEXT,
  result TEXT,
  request_key TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER,
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, id, lead_id),
  UNIQUE (organization_id, initiator_id, request_key),
  CHECK ((status = 'running' AND lease_token IS NOT NULL AND lease_until IS NOT NULL)
     OR (status <> 'running' AND lease_token IS NULL AND lease_until IS NULL)),
  FOREIGN KEY (organization_id, agent_id, config_version) REFERENCES agent_versions(organization_id, agent_id, version),
  FOREIGN KEY (organization_id, lead_id) REFERENCES leads(organization_id, id),
  FOREIGN KEY (organization_id, retry_of) REFERENCES agent_runs(organization_id, id)
) STRICT;

CREATE UNIQUE INDEX agent_runs_org_active ON agent_runs(organization_id)
  WHERE status IN ('pending', 'running', 'waiting_approval');
CREATE UNIQUE INDEX agent_runs_auto_lead ON agent_runs(organization_id, lead_id) WHERE source = 'automatic';
CREATE INDEX agent_runs_ready ON agent_runs(due_at, id) WHERE status = 'pending';
CREATE INDEX agent_runs_leases ON agent_runs(lease_until, id) WHERE status = 'running';
CREATE INDEX agent_runs_history ON agent_runs(organization_id, created_at DESC, id DESC);
CREATE INDEX agent_runs_lead ON agent_runs(organization_id, lead_id, created_at DESC);

ALTER TABLE leads ADD COLUMN agent_enqueued_at INTEGER;
CREATE INDEX leads_agent_ready ON leads(organization_id, created_at, id)
  WHERE status = 'processed' AND agent_enqueued_at IS NULL;

CREATE TRIGGER agent_mark_enqueued_lead AFTER INSERT ON agent_runs
BEGIN
  UPDATE leads SET agent_enqueued_at = NEW.created_at
  WHERE organization_id = NEW.organization_id AND id = NEW.lead_id AND agent_enqueued_at IS NULL;
END;

CREATE TABLE agent_calls (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  step INTEGER NOT NULL CHECK (step BETWEEN 1 AND 5),
  attempt INTEGER NOT NULL CHECK (attempt BETWEEN 1 AND 2),
  reservation_token TEXT NOT NULL,
  day_start INTEGER NOT NULL,
  estimated_units INTEGER NOT NULL CHECK (estimated_units > 0),
  input_tokens INTEGER CHECK (input_tokens >= 0),
  output_tokens INTEGER CHECK (output_tokens >= 0),
  status TEXT NOT NULL CHECK (status IN ('reserved', 'completed', 'failed', 'interrupted')),
  transition_token TEXT,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  finished_at INTEGER,
  UNIQUE (organization_id, run_id, step, attempt),
  FOREIGN KEY (organization_id, run_id) REFERENCES agent_runs(organization_id, id)
) STRICT;

CREATE TABLE agent_actions (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  step INTEGER NOT NULL CHECK (step BETWEEN 1 AND 5),
  tool TEXT NOT NULL CHECK (tool IN (
    'get_lead', 'get_linked_client', 'get_linked_deal', 'classify_lead', 'ensure_followup_task', 'save_reply_draft'
  )),
  args_json TEXT NOT NULL CHECK (json_valid(args_json)),
  args_hash TEXT NOT NULL CHECK (length(args_hash) = 64),
  status TEXT NOT NULL CHECK (status IN ('pending', 'waiting_approval', 'approved', 'applied', 'rejected')),
  approval_hash TEXT,
  approval_until INTEGER,
  approved_by TEXT REFERENCES users(id),
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  transition_token TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, run_id, step),
  CHECK (status <> 'waiting_approval' OR (approval_until IS NOT NULL AND approval_hash IS NULL AND approved_by IS NULL)),
  CHECK (status <> 'approved' OR (approval_until IS NOT NULL AND approval_hash IS args_hash AND approved_by IS NOT NULL)),
  FOREIGN KEY (organization_id, run_id) REFERENCES agent_runs(organization_id, id)
) STRICT;

CREATE TABLE agent_budget (
  day_start INTEGER NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('platform', 'organization')),
  scope_id TEXT NOT NULL,
  estimated_units INTEGER NOT NULL CHECK (estimated_units > 0),
  calls INTEGER NOT NULL CHECK (calls > 0),
  PRIMARY KEY (day_start, scope, scope_id)
) STRICT;

CREATE TABLE agent_lead_outputs (
  organization_id TEXT NOT NULL,
  lead_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  category TEXT CHECK (category IN ('sales', 'support', 'partnership', 'other', 'review')),
  priority TEXT CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  recommendation TEXT,
  reply_draft TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (organization_id, run_id),
  FOREIGN KEY (organization_id, run_id, lead_id) REFERENCES agent_runs(organization_id, id, lead_id)
) STRICT;

CREATE INDEX agent_runs_approvals ON agent_runs(organization_id, updated_at) WHERE status = 'waiting_approval';
CREATE INDEX agent_actions_approval_expiry ON agent_actions(approval_until) WHERE status = 'waiting_approval';
CREATE UNIQUE INDEX agent_actions_applied_tool ON agent_actions(organization_id, run_id, tool) WHERE status = 'applied';

CREATE TRIGGER agent_runs_terminal_cleanup AFTER UPDATE OF status ON agent_runs
WHEN OLD.status <> NEW.status AND NEW.status IN ('completed', 'failed', 'cancelled', 'quota_exceeded')
BEGIN
  UPDATE agent_calls
  SET status = 'interrupted', error_code = CASE WHEN NEW.status = 'cancelled' THEN 'AI_CANCELLED' ELSE 'AI_INTERRUPTED' END,
      finished_at = unixepoch()
  WHERE organization_id = NEW.organization_id AND run_id = NEW.id AND status = 'reserved';
  UPDATE agent_actions SET status = 'rejected', updated_at = unixepoch()
  WHERE organization_id = NEW.organization_id AND run_id = NEW.id
    AND status IN ('pending', 'waiting_approval', 'approved');
END;

CREATE TABLE agent_provider_smokes (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  actor_id TEXT NOT NULL REFERENCES users(id),
  model TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reserved','verified','failed')),
  day_start INTEGER NOT NULL,
  estimated_units INTEGER NOT NULL CHECK (estimated_units > 0),
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX agent_smokes_recent ON agent_provider_smokes(organization_id, created_at DESC);
CREATE INDEX agent_smokes_verified ON agent_provider_smokes(organization_id, model, created_at DESC) WHERE status = 'verified';
