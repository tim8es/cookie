-- REQ-032 / #285-B: stored configuration only; no Booking backfill or defaults.
-- NULL means explicitly unconfigured, not an effective policy or a fallback.
CREATE TABLE cookie_tenancy.booking_policies (
  tenant_id uuid PRIMARY KEY REFERENCES cookie_tenancy.organizations(id) ON DELETE RESTRICT,
  customer_cancel_cutoff_minutes integer CHECK (customer_cancel_cutoff_minutes >= 0),
  customer_reschedule_cutoff_minutes integer CHECK (customer_reschedule_cutoff_minutes >= 0),
  revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  updated_at timestamptz NOT NULL
);

CREATE TABLE cookie_tenancy.booking_policy_audit (
  tenant_id uuid NOT NULL REFERENCES cookie_tenancy.organizations(id) ON DELETE RESTRICT,
  revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  customer_cancel_cutoff_minutes integer CHECK (customer_cancel_cutoff_minutes >= 0),
  customer_reschedule_cutoff_minutes integer CHECK (customer_reschedule_cutoff_minutes >= 0),
  actor_identity_id uuid NOT NULL REFERENCES cookie_identity.identities(id) ON DELETE RESTRICT,
  correlation_id text NOT NULL CHECK (length(correlation_id) BETWEEN 1 AND 128),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, revision)
);

-- Add only the new owner-only capability to genuine organization owner roles.
-- Existing permissions are preserved; no client/admin capability is added.
UPDATE cookie_identity.roles AS r
SET permissions = array_append(r.permissions, 'organization.booking-policy.manage')
WHERE r.base_type = 'owner'
  AND r.active
  AND NOT ('organization.booking-policy.manage' = ANY(r.permissions))
  AND EXISTS (
    SELECT 1 FROM cookie_tenancy.organizations AS o
    JOIN cookie_identity.role_assignments AS a
      ON a.tenant_id = o.id AND a.identity_id = o.owner_identity_id
    JOIN cookie_identity.memberships AS m
      ON m.tenant_id = a.tenant_id AND m.identity_id = a.identity_id
    WHERE o.id = r.tenant_id AND a.role_id = r.id
      AND a.active AND a.location_id IS NULL AND m.active
  );
