import type { PoolClient, QueryResultRow } from "pg";

/** Raw tenant configuration, never an effective Booking deadline. */
export interface BookingPolicyConfig {
  readonly customerCancelCutoffMinutes: number | null;
  readonly customerRescheduleCutoffMinutes: number | null;
}

export interface TenantBookingPolicy extends BookingPolicyConfig {
  readonly tenantId: string;
  readonly revision: number;
}

export type TenantBookingPolicyState =
  | { readonly kind: "unconfigured" }
  | { readonly kind: "stored"; readonly policy: TenantBookingPolicy };

export interface SaveBookingPolicyInput {
  readonly expectedRevision: number;
  readonly config: BookingPolicyConfig;
}

export class BookingPolicyInputError extends Error {}
export class BookingPolicyRevisionConflict extends Error {}

// PostgreSQL INTEGER representability, not a commercial or staging cutoff.
const MAX_INTEGER = 2147483647;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cutoff(value: unknown): value is number | null {
  return (
    value === null ||
    (typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 0 &&
      value <= MAX_INTEGER)
  );
}

export function validateSaveBookingPolicy(
  value: unknown,
): SaveBookingPolicyInput {
  if (
    !object(value) ||
    Object.keys(value).length !== 2 ||
    !Object.hasOwn(value, "expectedRevision") ||
    !Object.hasOwn(value, "config") ||
    typeof value.expectedRevision !== "number" ||
    !Number.isSafeInteger(value.expectedRevision) ||
    value.expectedRevision < 0 ||
    !object(value.config)
  ) {
    throw new BookingPolicyInputError("Invalid policy input");
  }
  const config = value.config;
  if (
    Object.keys(config).length !== 2 ||
    !Object.hasOwn(config, "customerCancelCutoffMinutes") ||
    !Object.hasOwn(config, "customerRescheduleCutoffMinutes") ||
    !cutoff(config.customerCancelCutoffMinutes) ||
    !cutoff(config.customerRescheduleCutoffMinutes)
  ) {
    throw new BookingPolicyInputError("Both explicit settings are required");
  }
  return {
    expectedRevision: value.expectedRevision,
    config: {
      customerCancelCutoffMinutes: config.customerCancelCutoffMinutes,
      customerRescheduleCutoffMinutes: config.customerRescheduleCutoffMinutes,
    },
  };
}

interface PolicyRow extends QueryResultRow {
  tenant_id: string;
  revision: string;
  customer_cancel_cutoff_minutes: number | null;
  customer_reschedule_cutoff_minutes: number | null;
}

const FIELDS =
  "tenant_id::text, revision::text, customer_cancel_cutoff_minutes, customer_reschedule_cutoff_minutes";

function record(row: PolicyRow): TenantBookingPolicy {
  const revision = Number(row.revision);
  if (
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    !cutoff(row.customer_cancel_cutoff_minutes) ||
    !cutoff(row.customer_reschedule_cutoff_minutes)
  ) {
    throw new Error("Invalid persisted booking policy");
  }
  return {
    tenantId: row.tenant_id,
    revision,
    customerCancelCutoffMinutes: row.customer_cancel_cutoff_minutes,
    customerRescheduleCutoffMinutes: row.customer_reschedule_cutoff_minutes,
  };
}

/** Caller holds current owner authorization in the same transaction. */
export async function readTenantBookingPolicy(
  client: PoolClient,
  tenantId: string,
): Promise<TenantBookingPolicyState> {
  const result = await client.query<PolicyRow>(
    `SELECT ${FIELDS} FROM cookie_tenancy.booking_policies WHERE tenant_id=$1::uuid`,
    [tenantId],
  );
  const row = result.rows[0];
  return row
    ? { kind: "stored", policy: record(row) }
    : { kind: "unconfigured" };
}

/**
 * Caller owns authorization and transaction, including rollback on any error.
 * Compare-and-set serializes concurrent first saves and updates. Audit is
 * appended in the same SQL statement; no independent commit or event.
 * Never call this as an effective policy resolver for Booking commands.
 */
export async function saveTenantBookingPolicy(
  client: PoolClient,
  actor: {
    readonly tenantId: string;
    readonly identityId: string;
    readonly correlationId: string;
  },
  rawInput: unknown,
): Promise<TenantBookingPolicy> {
  const { expectedRevision, config } = validateSaveBookingPolicy(rawInput);
  if (expectedRevision === Number.MAX_SAFE_INTEGER) {
    throw new BookingPolicyRevisionConflict();
  }
  const changed =
    expectedRevision === 0
      ? `INSERT INTO cookie_tenancy.booking_policies
           (tenant_id,customer_cancel_cutoff_minutes,customer_reschedule_cutoff_minutes,revision,updated_at)
         SELECT $1::uuid,$2::integer,$3::integer,1,clock_timestamp()
         WHERE $4::bigint=0
         ON CONFLICT (tenant_id) DO NOTHING RETURNING *`
      : `UPDATE cookie_tenancy.booking_policies
         SET customer_cancel_cutoff_minutes=$2::integer,
             customer_reschedule_cutoff_minutes=$3::integer,
             revision=revision+1,updated_at=clock_timestamp()
         WHERE tenant_id=$1::uuid AND revision=$4::bigint RETURNING *`;
  const result = await client.query<PolicyRow>(
    `WITH changed AS (${changed}), audited AS (
       INSERT INTO cookie_tenancy.booking_policy_audit
         (tenant_id,revision,customer_cancel_cutoff_minutes,
          customer_reschedule_cutoff_minutes,actor_identity_id,correlation_id,updated_at)
       SELECT tenant_id,revision,customer_cancel_cutoff_minutes,
              customer_reschedule_cutoff_minutes,$5::uuid,$6,updated_at
       FROM changed RETURNING tenant_id,revision
     ) SELECT ${FIELDS.split(", ")
       .map((field) => `changed.${field}`)
       .join(", ")}
       FROM changed JOIN audited USING (tenant_id,revision)`,
    [
      actor.tenantId,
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
