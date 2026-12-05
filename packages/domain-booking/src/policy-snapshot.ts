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
