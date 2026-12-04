CREATE TABLE cookie_entitlement.booking_scope_read_grants (
  tenant_id uuid NOT NULL REFERENCES cookie_tenancy.organizations(id),
  id uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  PRIMARY KEY (tenant_id, id)
);
CREATE TABLE cookie_tenancy.booking_scope_publications (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  published_at timestamptz,
  revoked_at timestamptz,
  FOREIGN KEY (tenant_id, location_id) REFERENCES cookie_tenancy.locations(tenant_id, id),
  FOREIGN KEY (tenant_id, grant_id) REFERENCES cookie_entitlement.booking_scope_read_grants(tenant_id, id)
);
CREATE UNIQUE INDEX booking_scope_one_live_publication_per_location
  ON cookie_tenancy.booking_scope_publications(tenant_id, location_id)
  WHERE revoked_at IS NULL;
CREATE TABLE cookie_tenancy.booking_scope_publication_commands (
  tenant_id uuid NOT NULL REFERENCES cookie_tenancy.organizations(id),
  operation text NOT NULL CHECK (operation IN ('publish', 'revoke')),
  idempotency_key text NOT NULL,
  publication_id uuid NOT NULL REFERENCES cookie_tenancy.booking_scope_publications(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, operation, idempotency_key)
);
