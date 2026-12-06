-- #285-C: raw per-service configuration only; NULL inherits one field.
-- Zero is explicit. No numeric defaults, backfill or Booking mutation.
CREATE TABLE cookie_tenancy.service_booking_policy_overrides (
  tenant_id uuid NOT NULL,
  service_id uuid NOT NULL,
  revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  tenant_policy_revision bigint NOT NULL,
  customer_cancel_cutoff_minutes integer CHECK (customer_cancel_cutoff_minutes >= 0),
  customer_reschedule_cutoff_minutes integer CHECK (customer_reschedule_cutoff_minutes >= 0),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, service_id),
  FOREIGN KEY (tenant_id)
    REFERENCES cookie_tenancy.booking_policies(tenant_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, service_id)
    REFERENCES cookie_catalog.services(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, tenant_policy_revision)
    REFERENCES cookie_tenancy.booking_policy_audit(tenant_id, revision) ON DELETE RESTRICT
);

CREATE TABLE cookie_tenancy.service_booking_policy_override_audit (
  tenant_id uuid NOT NULL,
  service_id uuid NOT NULL,
  revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  tenant_policy_revision bigint NOT NULL,
  customer_cancel_cutoff_minutes integer CHECK (customer_cancel_cutoff_minutes >= 0),
  customer_reschedule_cutoff_minutes integer CHECK (customer_reschedule_cutoff_minutes >= 0),
  updated_at timestamptz NOT NULL,
  actor_identity_id uuid NOT NULL REFERENCES cookie_identity.identities(id) ON DELETE RESTRICT,
  correlation_id text NOT NULL CHECK (length(correlation_id) BETWEEN 1 AND 128),
  PRIMARY KEY (tenant_id, service_id, revision),
  FOREIGN KEY (tenant_id, service_id)
    REFERENCES cookie_catalog.services(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, tenant_policy_revision)
    REFERENCES cookie_tenancy.booking_policy_audit(tenant_id, revision) ON DELETE RESTRICT
);
