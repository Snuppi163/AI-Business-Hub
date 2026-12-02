CREATE TABLE clients (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  name TEXT NOT NULL,
  email TEXT COLLATE NOCASE,
  phone TEXT,
  company TEXT,
  search_text TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, email)
) STRICT;

CREATE INDEX clients_organization_created ON clients (organization_id, created_at DESC, id DESC);

CREATE TABLE deals (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  client_id TEXT NOT NULL,
  title TEXT NOT NULL,
  search_text TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
  stage TEXT NOT NULL CHECK (stage IN ('new', 'qualified', 'proposal', 'won', 'lost')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (organization_id, client_id) REFERENCES clients (organization_id, id)
) STRICT;

CREATE INDEX deals_organization_created ON deals (organization_id, created_at DESC, id DESC);
CREATE INDEX deals_organization_stage_created ON deals (organization_id, stage, created_at DESC, id DESC);
CREATE INDEX deals_organization_client ON deals (organization_id, client_id);

CREATE TABLE crm_idempotency_keys (
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  actor_id TEXT NOT NULL REFERENCES users(id),
  operation TEXT NOT NULL CHECK (operation IN ('client.create', 'deal.create')),
  request_key TEXT NOT NULL,
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
  resource_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (organization_id, actor_id, operation, request_key)
) STRICT;

CREATE TABLE crm_audit_events (
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  actor_id TEXT NOT NULL REFERENCES users(id),
  action TEXT NOT NULL CHECK (action IN ('client.create', 'client.update', 'deal.create', 'deal.update')),
  resource_id TEXT NOT NULL,
  resource_version INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (organization_id, action, resource_id, resource_version)
) STRICT;

CREATE INDEX crm_audit_events_organization_created ON crm_audit_events (organization_id, created_at DESC);

CREATE TABLE crm_metrics (
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  metric TEXT NOT NULL CHECK (metric IN ('clients', 'new', 'qualified', 'proposal', 'won', 'lost')),
  total INTEGER NOT NULL CHECK (total >= 0),
  PRIMARY KEY (organization_id, metric)
) STRICT;

CREATE TRIGGER crm_count_client_insert AFTER INSERT ON clients
BEGIN
  INSERT INTO crm_metrics (organization_id, metric, total)
  VALUES (NEW.organization_id, 'clients', 1)
  ON CONFLICT (organization_id, metric) DO UPDATE SET total = total + 1;
END;

CREATE TRIGGER crm_count_client_delete AFTER DELETE ON clients
BEGIN
  UPDATE crm_metrics SET total = total - 1
  WHERE organization_id = OLD.organization_id AND metric = 'clients';
END;

CREATE TRIGGER crm_count_deal_insert AFTER INSERT ON deals
BEGIN
  INSERT INTO crm_metrics (organization_id, metric, total)
  VALUES (NEW.organization_id, NEW.stage, 1)
  ON CONFLICT (organization_id, metric) DO UPDATE SET total = total + 1;
END;

CREATE TRIGGER crm_count_deal_update AFTER UPDATE OF stage ON deals
WHEN OLD.stage <> NEW.stage
BEGIN
  UPDATE crm_metrics SET total = total - 1
  WHERE organization_id = OLD.organization_id AND metric = OLD.stage;

  INSERT INTO crm_metrics (organization_id, metric, total)
  VALUES (NEW.organization_id, NEW.stage, 1)
  ON CONFLICT (organization_id, metric) DO UPDATE SET total = total + 1;
END;

CREATE TRIGGER crm_count_deal_delete AFTER DELETE ON deals
BEGIN
  UPDATE crm_metrics SET total = total - 1
  WHERE organization_id = OLD.organization_id AND metric = OLD.stage;
END;
