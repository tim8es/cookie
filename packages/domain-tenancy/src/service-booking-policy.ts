import type { PoolClient, QueryResultRow } from "pg";
import {
  BookingPolicyInputError,
  BookingPolicyRevisionConflict,
  validateSaveBookingPolicy,
  type BookingPolicyConfig,
} from "./booking-policy.js";

/** Explicit null inherits this operation; zero is an explicit override. */
export type ServiceBookingOverrideConfig = BookingPolicyConfig;

export interface ServiceBookingOverride extends ServiceBookingOverrideConfig {
  readonly tenantId: string;
  readonly serviceId: string;
  readonly revision: number;
  /** Base revision observed at save, not a Booking snapshot. */
  readonly tenantPolicyRevision: number;
}

export type ServiceBookingOverrideState =
  | { readonly kind: "unconfigured" }
  | { readonly kind: "stored"; readonly override: ServiceBookingOverride };

export interface SaveServiceBookingOverrideInput {
  readonly expectedTenantRevision: number;
  readonly expectedRevision: number;
  readonly config: ServiceBookingOverrideConfig;
}

export class BookingPolicyServiceNotFound extends Error {}

export function validateSaveServiceBookingOverride(
  value: unknown,
): SaveServiceBookingOverrideInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new BookingPolicyInputError("Invalid service override input");
  }
  const data = value as Record<string, unknown>;
  if (
    Object.keys(data).length !== 3 ||
    !Object.hasOwn(data, "expectedTenantRevision") ||
    !Object.hasOwn(data, "expectedRevision") ||
    !Object.hasOwn(data, "config") ||
    typeof data.expectedTenantRevision !== "number" ||
    !Number.isSafeInteger(data.expectedTenantRevision) ||
    data.expectedTenantRevision < 1
  ) {
    throw new BookingPolicyInputError("Explicit base revision required");
  }
  return {
    ...validateSaveBookingPolicy({
      expectedRevision: data.expectedRevision,
      config: data.config,
    }),
    expectedTenantRevision: data.expectedTenantRevision,
  };
}

interface OverrideRow extends QueryResultRow {
  tenant_id: string;
  service_id: string;
  revision: string;
  tenant_policy_revision: string;
  customer_cancel_cutoff_minutes: number | null;
  customer_reschedule_cutoff_minutes: number | null;
}

const FIELDS =
  "tenant_id::text, service_id::text, revision::text, tenant_policy_revision::text, customer_cancel_cutoff_minutes, customer_reschedule_cutoff_minutes";
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function record(row: OverrideRow): ServiceBookingOverride {
  const revision = Number(row.revision);
  const tenantPolicyRevision = Number(row.tenant_policy_revision);
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new Error("Invalid persisted service override revision");
  }
  const { config } = validateSaveServiceBookingOverride({
    expectedTenantRevision: tenantPolicyRevision,
    expectedRevision: revision,
    config: {
      customerCancelCutoffMinutes: row.customer_cancel_cutoff_minutes,
      customerRescheduleCutoffMinutes: row.customer_reschedule_cutoff_minutes,
    },
  });
  return {
    tenantId: row.tenant_id,
    serviceId: row.service_id,
    revision,
    tenantPolicyRevision,
    ...config,
  };
}

/** Existing tenant-scoped catalog identity, irrespective of publication. */
async function requireService(
  client: PoolClient,
  tenantId: string,
  serviceId: string,
): Promise<void> {
  if (typeof serviceId !== "string" || !UUID.test(serviceId)) {
    throw new BookingPolicyInputError("Invalid service ID");
  }
  const found = await client.query(
    `SELECT id FROM cookie_catalog.services
     WHERE tenant_id=$1::uuid AND id=$2::uuid FOR KEY SHARE`,
    [tenantId, serviceId],
  );
  if (found.rowCount !== 1) throw new BookingPolicyServiceNotFound();
}

/**
 * Resolve current terms after the caller's authorization, using its transaction.
 * One statement observes one MVCC snapshot; null inherits independently.
 * This is not a read of an existing Booking snapshot or an authorization check.
 */
export async function resolveBookingPolicySnapshot(
  client: PoolClient,
  scope: { readonly tenantId: string; readonly serviceId: string },
): Promise<{
  readonly cancelCutoffMinutes: number | null;
  readonly rescheduleCutoffMinutes: number | null;
}> {
  const result = await client.query<{
    cancelCutoffMinutes: number | null;
    rescheduleCutoffMinutes: number | null;
  }>(
    `SELECT
       COALESCE(o.customer_cancel_cutoff_minutes,
                p.customer_cancel_cutoff_minutes) AS "cancelCutoffMinutes",
       COALESCE(o.customer_reschedule_cutoff_minutes,
                p.customer_reschedule_cutoff_minutes) AS "rescheduleCutoffMinutes"
     FROM cookie_catalog.services AS s
     LEFT JOIN cookie_tenancy.booking_policies AS p
       ON p.tenant_id=s.tenant_id
     LEFT JOIN cookie_tenancy.service_booking_policy_overrides AS o
       ON o.tenant_id=s.tenant_id AND o.service_id=s.id
     WHERE s.tenant_id=$1::uuid AND s.id=$2::uuid`,
    [scope.tenantId, scope.serviceId],
  );
  const row = result.rows[0];
  if (!row) throw new BookingPolicyServiceNotFound();
  return row;
}

/** Caller holds current owner authorization and transaction. Raw read only. */
export async function readServiceBookingOverride(
  client: PoolClient,
  tenantId: string,
  serviceId: string,
): Promise<ServiceBookingOverrideState> {
  await requireService(client, tenantId, serviceId);
  const result = await client.query<OverrideRow>(
    `SELECT ${FIELDS} FROM cookie_tenancy.service_booking_policy_overrides
     WHERE tenant_id=$1::uuid AND service_id=$2::uuid`,
    [tenantId, serviceId],
  );
  const row = result.rows[0];
  return row
    ? { kind: "stored", override: record(row) }
    : { kind: "unconfigured" };
}

/** Caller owns AuthZ and transaction. No effective Booking policy resolution. */
export async function saveServiceBookingOverride(
  client: PoolClient,
  actor: {
    readonly tenantId: string;
    readonly identityId: string;
    readonly correlationId: string;
  },
  serviceId: string,
  rawInput: unknown,
): Promise<ServiceBookingOverride> {
  const { expectedTenantRevision, expectedRevision, config } =
    validateSaveServiceBookingOverride(rawInput);
  if (expectedRevision === Number.MAX_SAFE_INTEGER) {
    throw new BookingPolicyRevisionConflict();
  }
  // Same transaction: base lock conflicts with 285-B UPDATE. No auto-create.
  const base = await client.query<{ revision: string }>(
    `SELECT revision::text FROM cookie_tenancy.booking_policies
     WHERE tenant_id=$1::uuid FOR SHARE`,
    [actor.tenantId],
  );
  if (base.rows[0]?.revision !== String(expectedTenantRevision)) {
    throw new BookingPolicyRevisionConflict();
  }
  await requireService(client, actor.tenantId, serviceId);
  const changed =
    expectedRevision === 0
      ? `INSERT INTO cookie_tenancy.service_booking_policy_overrides
           (tenant_id,service_id,revision,tenant_policy_revision,
            customer_cancel_cutoff_minutes,customer_reschedule_cutoff_minutes,updated_at)
         SELECT $1::uuid,$2::uuid,1,$3::bigint,$4::integer,$5::integer,clock_timestamp()
         WHERE $6::bigint=0
         ON CONFLICT (tenant_id,service_id) DO NOTHING RETURNING *`
      : `UPDATE cookie_tenancy.service_booking_policy_overrides
         SET revision=revision+1,tenant_policy_revision=$3::bigint,
             customer_cancel_cutoff_minutes=$4::integer,
             customer_reschedule_cutoff_minutes=$5::integer,updated_at=clock_timestamp()
         WHERE tenant_id=$1::uuid AND service_id=$2::uuid AND revision=$6::bigint
         RETURNING *`;
  const result = await client.query<OverrideRow>(
    `WITH changed AS (${changed}), audited AS (
       INSERT INTO cookie_tenancy.service_booking_policy_override_audit
         (tenant_id,service_id,revision,tenant_policy_revision,
          customer_cancel_cutoff_minutes,customer_reschedule_cutoff_minutes,
          actor_identity_id,correlation_id,updated_at)
       SELECT tenant_id,service_id,revision,tenant_policy_revision,
              customer_cancel_cutoff_minutes,customer_reschedule_cutoff_minutes,
              $7::uuid,$8,updated_at FROM changed
       RETURNING tenant_id,service_id,revision
     ) SELECT ${FIELDS.split(", ")
       .map((field) => `changed.${field}`)
       .join(", ")}
       FROM changed JOIN audited USING (tenant_id,service_id,revision)`,
    [
      actor.tenantId,
      serviceId,
      expectedTenantRevision,
      config.customerCancelCutoffMinutes,
      config.customerRescheduleCutoffMinutes,
      expectedRevision,
      actor.identityId,
      actor.correlationId,
    ],
  );
  const row = result.rows[0];
  if (!row) throw new BookingPolicyRevisionConflict();
  return record(row);
}
