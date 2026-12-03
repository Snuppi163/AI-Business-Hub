ALTER TABLE clients ADD COLUMN phone_key TEXT GENERATED ALWAYS AS (
  replace(replace(replace(replace(replace(
    CASE WHEN substr(trim(phone), 1, 1) = '+' THEN substr(trim(phone), 2) ELSE trim(phone) END,
    ' ', ''), '(', ''), ')', ''), '.', ''), '-', '')
) VIRTUAL;

CREATE INDEX clients_organization_phone_key ON clients (organization_id, phone_key) WHERE phone_key IS NOT NULL;
CREATE UNIQUE INDEX deals_organization_id ON deals (organization_id, id);

CREATE TABLE lead_sources (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  company_enabled INTEGER NOT NULL CHECK (company_enabled IN (0, 1)),
  utm_enabled INTEGER NOT NULL CHECK (utm_enabled IN (0, 1)),
  consent_text TEXT NOT NULL CHECK (length(consent_text) BETWEEN 1 AND 1000),
  active INTEGER NOT NULL DEFAULT 0 CHECK (active IN (0, 1)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(id),
  request_key TEXT NOT NULL,
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, created_by, request_key)
) STRICT;

CREATE INDEX lead_sources_organization_created ON lead_sources (organization_id, created_at DESC, id DESC);

CREATE TABLE leads (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  source_id TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT COLLATE NOCASE,
  phone TEXT,
  phone_key TEXT,
  company TEXT,
  subject TEXT NOT NULL,
  message TEXT NOT NULL,
  search_text TEXT NOT NULL,
  utm_json TEXT NOT NULL CHECK (json_valid(utm_json)),
  consent_text TEXT NOT NULL,
  form_version INTEGER NOT NULL CHECK (form_version > 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processed', 'review')),
  client_id TEXT,
  deal_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (email IS NOT NULL OR phone IS NOT NULL),
  CHECK ((status = 'processed' AND client_id IS NOT NULL AND deal_id IS NOT NULL)
    OR (status <> 'processed' AND client_id IS NULL AND deal_id IS NULL)),
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, source_id, id),
  UNIQUE (organization_id, deal_id),
  FOREIGN KEY (organization_id, source_id) REFERENCES lead_sources (organization_id, id),
  FOREIGN KEY (organization_id, client_id) REFERENCES clients (organization_id, id),
  FOREIGN KEY (organization_id, deal_id) REFERENCES deals (organization_id, id)
) STRICT;

CREATE INDEX leads_organization_created ON leads (organization_id, created_at DESC, id DESC);
CREATE INDEX leads_organization_status_created ON leads (organization_id, status, created_at DESC, id DESC);

CREATE TABLE public_lead_keys (
  organization_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  request_key TEXT NOT NULL,
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
  lead_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (organization_id, source_id, request_key),
  FOREIGN KEY (organization_id, source_id, lead_id) REFERENCES leads (organization_id, source_id, id)
) STRICT;

CREATE TABLE automation_events (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  type TEXT NOT NULL CHECK (type = 'lead.received'),
  schema_version INTEGER NOT NULL DEFAULT 1 CHECK (schema_version = 1),
  resource_id TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'processing', 'completed', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 4),
  next_attempt_at INTEGER NOT NULL,
  lease_token TEXT,
  lease_until INTEGER,
  transition_token TEXT,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK ((status = 'processing' AND lease_token IS NOT NULL AND lease_until IS NOT NULL)
    OR (status <> 'processing' AND lease_token IS NULL AND lease_until IS NULL)),
  UNIQUE (organization_id, type, resource_id),
  FOREIGN KEY (organization_id, resource_id) REFERENCES leads (organization_id, id)
) STRICT;

CREATE INDEX events_organization_created ON automation_events (organization_id, created_at DESC, id DESC);
CREATE INDEX events_ready ON automation_events (next_attempt_at, id) WHERE status = 'queued';
CREATE INDEX events_leases ON automation_events (lease_until, id) WHERE status = 'processing';
CREATE UNIQUE INDEX events_transition_token ON automation_events (transition_token) WHERE transition_token IS NOT NULL;
CREATE INDEX events_unfinished ON automation_events (status) WHERE status IN ('queued', 'processing');
CREATE INDEX events_organization_status ON automation_events (organization_id, status);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  description TEXT NOT NULL DEFAULT '',
  search_text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'completed')),
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  assignee_id TEXT,
  client_id TEXT,
  lead_id TEXT,
  deal_id TEXT,
  due_at INTEGER,
  origin TEXT NOT NULL CHECK (origin IN ('manual', 'lead')),
  created_by TEXT REFERENCES users(id),
  request_key TEXT,
  request_hash TEXT CHECK (request_hash IS NULL OR length(request_hash) = 64),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK ((origin = 'manual' AND created_by IS NOT NULL AND request_key IS NOT NULL AND request_hash IS NOT NULL)
    OR (origin = 'lead' AND lead_id IS NOT NULL AND request_key IS NULL AND request_hash IS NULL)),
  UNIQUE (organization_id, created_by, request_key),
  FOREIGN KEY (organization_id, assignee_id) REFERENCES organization_members (organization_id, user_id),
  FOREIGN KEY (organization_id, client_id) REFERENCES clients (organization_id, id),
  FOREIGN KEY (organization_id, lead_id) REFERENCES leads (organization_id, id),
  FOREIGN KEY (organization_id, deal_id) REFERENCES deals (organization_id, id)
) STRICT;

CREATE UNIQUE INDEX tasks_automatic_lead ON tasks (organization_id, lead_id) WHERE origin = 'lead';
CREATE INDEX tasks_organization_created ON tasks (organization_id, created_at DESC, id DESC);
CREATE INDEX tasks_organization_status_created ON tasks (organization_id, status, created_at DESC, id DESC);
CREATE INDEX tasks_organization_assignee_created ON tasks (organization_id, assignee_id, created_at DESC, id DESC);
CREATE INDEX tasks_organization_due ON tasks (organization_id, due_at) WHERE status <> 'completed' AND due_at IS NOT NULL;

CREATE TABLE intake_audit (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('public', 'system', 'member')),
  actor_id TEXT REFERENCES users(id),
  action TEXT NOT NULL CHECK (action IN ('lead.received', 'lead.processed', 'lead.review', 'event.retry',
    'event.failed', 'task.created', 'task.updated', 'source.created', 'source.updated')),
  resource_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  CHECK ((actor_kind = 'member') = (actor_id IS NOT NULL))
) STRICT;

CREATE INDEX intake_audit_organization_created ON intake_audit (organization_id, created_at DESC, id DESC);
CREATE UNIQUE INDEX intake_audit_lead_outcome ON intake_audit (organization_id, resource_id)
  WHERE action IN ('lead.processed', 'lead.review');

CREATE TABLE intake_limits (
  day_start INTEGER NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('source', 'organization', 'platform')),
  scope_id TEXT NOT NULL,
  accepted INTEGER NOT NULL CHECK (accepted > 0),
  PRIMARY KEY (day_start, scope, scope_id)
) STRICT;

CREATE TRIGGER lead_count_admission AFTER INSERT ON leads
BEGIN
  INSERT INTO intake_limits (day_start, scope, scope_id, accepted)
  VALUES
    (NEW.created_at - NEW.created_at % 86400, 'source', NEW.source_id, 1),
    (NEW.created_at - NEW.created_at % 86400, 'organization', NEW.organization_id, 1),
    (NEW.created_at - NEW.created_at % 86400, 'platform', '*', 1)
  ON CONFLICT (day_start, scope, scope_id) DO UPDATE SET accepted = accepted + 1;
END;
