-- #222 isolated candidate. Applied only inside the PG integration test transaction.
-- The grant is specific to this read, independent of staff capacity and appearance.
CREATE TABLE IF NOT EXISTS cookie_entitlement.booking_scope_read_grants (
  tenant_id uuid NOT NULL REFERENCES cookie_tenancy.organizations(id),
  id uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS cookie_tenancy.booking_scope_publications (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  published_at timestamptz,
  revoked_at timestamptz,
  FOREIGN KEY (tenant_id, location_id) REFERENCES cookie_tenancy.locations(tenant_id, id),
  FOREIGN KEY (tenant_id, grant_id) REFERENCES cookie_entitlement.booking_scope_read_grants(tenant_id, id)
);
