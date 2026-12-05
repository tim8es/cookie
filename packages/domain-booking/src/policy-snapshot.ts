import type { PoolClient } from "pg";

export interface BookingPolicySnapshot {
  readonly cancelCutoffMinutes: number | null;
  readonly rescheduleCutoffMinutes: number | null;
}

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
