import type { PoolClient } from "pg";

export interface BookingPolicySnapshot {
  readonly cancelCutoffMinutes: number | null;
  readonly rescheduleCutoffMinutes: number | null;
}

export type StoredBookingPolicy =
  | { readonly kind: "legacy" }
  | { readonly kind: "snapshot"; readonly snapshot: BookingPolicySnapshot };

export interface BookingPolicySnapshotScope {
  readonly tenantId: string;
  readonly serviceId: string;
}

/**
 * Trusted internal resolver.
 * Must resolve both values consistently using the current transaction.
 * Null means no applicable rule; zero is an explicit configured value.
 */
export type ResolveBookingPolicySnapshot = (
  client: PoolClient,
  scope: BookingPolicySnapshotScope,
) => Promise<BookingPolicySnapshot>;

function validCutoff(value: unknown): boolean {
  return (
    value === null ||
    (typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 0 &&
      value <= 2147483647)
  );
}

export type BookingPolicyDeadline =
  | { readonly kind: "within-deadline" }
  | {
      readonly kind: "administrator";
      readonly reason: "legacy" | "no-rule" | "deadline-passed";
    }
  | { readonly kind: "unknown" };

/**
 * Evaluate only the immutable terms and the current Booking start time.
 * The caller supplies server time. This is not authorization, a slot check,
 * or permission to mutate a Booking. Never resolve live settings here.
 */
export function evaluateBookingPolicyDeadline(
  policy: StoredBookingPolicy | null | undefined,
  operation: "cancel" | "reschedule",
  now: Date,
  startAt: Date,
): BookingPolicyDeadline {
  if (
    (operation !== "cancel" && operation !== "reschedule") ||
    !(now instanceof Date) ||
    !(startAt instanceof Date) ||
    !Number.isFinite(now.getTime()) ||
    !Number.isFinite(startAt.getTime())
  )
    return { kind: "unknown" };
  if (policy?.kind === "legacy")
    return { kind: "administrator", reason: "legacy" };
  if (
    policy?.kind !== "snapshot" ||
    !policy.snapshot ||
    !validCutoff(policy.snapshot.cancelCutoffMinutes) ||
    !validCutoff(policy.snapshot.rescheduleCutoffMinutes)
  )
    return { kind: "unknown" };

  const cutoff =
    operation === "cancel"
      ? policy.snapshot.cancelCutoffMinutes
      : policy.snapshot.rescheduleCutoffMinutes;
  if (cutoff === null) return { kind: "administrator", reason: "no-rule" };
  // Strict boundary, matching the existing staging deadline comparison.
  return now.getTime() < startAt.getTime() - cutoff * 60_000
    ? { kind: "within-deadline" }
    : { kind: "administrator", reason: "deadline-passed" };
}

/**
 * Caller must already have authorized the existing Booking in this same
 * transaction. Both IDs come from that trusted Booking context. This read
 * grants no access and does not resolve current settings or infer legacy terms.
 */
export async function readBookingPolicySnapshot(
  client: PoolClient,
  tenantId: string,
  bookingId: string,
): Promise<StoredBookingPolicy> {
  const result = await client.query<{
    cancel_cutoff_minutes: number | null;
    reschedule_cutoff_minutes: number | null;
  }>(
    `SELECT cancel_cutoff_minutes, reschedule_cutoff_minutes
       FROM cookie_booking.booking_policy_snapshots
      WHERE tenant_id=$1::uuid AND booking_id=$2::uuid`,
    [tenantId, bookingId],
  );
  const row = result.rows[0];
  if (!row) return { kind: "legacy" };

  if (
    !validCutoff(row.cancel_cutoff_minutes) ||
    !validCutoff(row.reschedule_cutoff_minutes)
  ) {
    throw new Error("Invalid persisted booking policy snapshot");
  }
  return {
    kind: "snapshot",
    snapshot: {
      cancelCutoffMinutes: row.cancel_cutoff_minutes,
      rescheduleCutoffMinutes: row.reschedule_cutoff_minutes,
    },
  };
}

/**
 * Insert-only persistence within the existing CreateBooking transaction.
 * Never resolve current settings here, update snapshots or backfill bookings.
 */
export async function persistBookingPolicySnapshot(
  client: PoolClient,
  tenantId: string,
  bookingId: string,
  snapshot: BookingPolicySnapshot,
): Promise<void> {
  if (
    !snapshot ||
    !validCutoff(snapshot.cancelCutoffMinutes) ||
    !validCutoff(snapshot.rescheduleCutoffMinutes)
  ) {
    throw new Error("Invalid booking policy snapshot");
  }

  const inserted = await client.query(
    `INSERT INTO cookie_booking.booking_policy_snapshots
       (tenant_id, booking_id,
        cancel_cutoff_minutes, reschedule_cutoff_minutes)
     VALUES ($1::uuid, $2::uuid, $3::integer, $4::integer)`,
    [
      tenantId,
      bookingId,
      snapshot.cancelCutoffMinutes,
      snapshot.rescheduleCutoffMinutes,
    ],
  );

  if (inserted.rowCount !== 1) {
    throw new Error("Booking policy snapshot was not persisted");
  }
}
