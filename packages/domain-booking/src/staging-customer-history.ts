import type { PoolClient, QueryResultRow } from "pg";

import { readStagingCustomerContext } from "../../domain-customers/src/index.js";
import {
  AuthorizationDeniedError,
  requireTenantPermission,
  type TrustedActor,
} from "../../platform-identity/src/index.js";
import {
  projectBookingSelfServicePolicy,
  type BookingSelfServicePolicy,
} from "./policy-capability-projection.js";
import {
  readBookingPolicySnapshot,
  evaluateBookingPolicyDeadline,
  type BookingPolicyDeadline,
} from "./policy-snapshot.js";

interface BookingRow extends QueryResultRow {
  booking_id: string;
  status: string;
  start_at: Date;
  end_at: Date;
  price_kopecks: string;
  location_name: string;
  service_name: string;
  staff_name: string;
  time_zone: string | null;
}

/** Only the exact bearer-bound Customer; neither request IDs nor an active
 * publication grant can substitute for current client authorization.
 * History remains readable after grant expiry. Names are current catalog
 * labels; time and price come from the persisted booking, not the catalog.
 */
export async function listOwnStagingBookings(
  client: PoolClient,
  actor: TrustedActor,
) {
  const context = await readStagingCustomerContext(client, actor);
  await requireTenantPermission(
    client,
    actor,
    {
      kind: "customer-self",
      tenantId: actor.tenantId,
      clientIdentityId: actor.identityId,
    },
    "staging.customer.bookings.read",
  );
  const result = await client.query<BookingRow>(
    `SELECT b.id::text AS booking_id,b.status,b.start_at,b.end_at,
            b.price_kopecks_snapshot::text AS price_kopecks,
            l.display_name AS location_name,l.time_zone,
            s.display_name AS service_name,p.display_name AS staff_name
       FROM cookie_booking.bookings b
       JOIN cookie_tenancy.locations l ON l.tenant_id=b.tenant_id AND l.id=b.location_id
       JOIN cookie_catalog.services s ON s.tenant_id=b.tenant_id AND s.id=b.service_id
       JOIN cookie_staff.staff_profiles p ON p.tenant_id=b.tenant_id AND p.id=b.staff_id
      WHERE b.tenant_id=$1::uuid AND b.customer_id=$2::uuid
      ORDER BY b.start_at DESC,b.id DESC LIMIT 201`,
    [context.tenantId, context.customerId],
  );
  const current = await readStagingCustomerContext(client, actor);
  if (current.customerId !== context.customerId) {
    throw new AuthorizationDeniedError();
  }
  return {
    bookings: result.rows.slice(0, 200).map((row) => ({
      bookingId: row.booking_id,
      status: row.status,
      startAt: row.start_at.toISOString(),
      endAt: row.end_at.toISOString(),
      priceKopecks: row.price_kopecks,
      locationName: row.location_name,
      serviceName: row.service_name,
      staffName: row.staff_name,
      timeZone: row.time_zone,
    })),
    hasMore: result.rows.length > 200,
  };
}

/** Read only the stored terms of one bearer-bound Customer's Booking.
 * Caller owns the transaction, as for listOwnStagingBookings.
 * Null means no own Booking; legacy means an own Booking without a snapshot.
 */
export async function readOwnStagingBookingPolicy(
  client: PoolClient,
  actor: TrustedActor,
  bookingId: string,
): Promise<BookingSelfServicePolicy | null> {
  const context = await readStagingCustomerContext(client, actor);
  await requireTenantPermission(
    client,
    actor,
    {
      kind: "customer-self",
      tenantId: actor.tenantId,
      clientIdentityId: actor.identityId,
    },
    "staging.customer.bookings.read",
  );
  const result = await client.query<{ booking_id: string }>(
    `SELECT id::text AS booking_id FROM cookie_booking.bookings
      WHERE tenant_id=$1::uuid AND customer_id=$2::uuid AND id=$3::uuid`,
    [context.tenantId, context.customerId, bookingId],
  );
  const own = result.rows[0];
  const policy = own
    ? await readBookingPolicySnapshot(client, context.tenantId, own.booking_id)
    : null;
  const current = await readStagingCustomerContext(client, actor);
  if (current.customerId !== context.customerId) {
    throw new AuthorizationDeniedError();
  }
  return policy === null ? null : projectBookingSelfServicePolicy(policy);
}

type BookingActionCapability =
  | BookingPolicyDeadline
  | { readonly kind: "not-confirmed" | "not-permitted" };

export interface BookingSelfServiceCapability {
  readonly cancellation: BookingActionCapability;
  readonly reschedule: BookingActionCapability;
}

/** Advisory only; caller owns the transaction. Commands revalidate on write. */
export async function readOwnStagingBookingCapability(
  client: PoolClient,
  actor: TrustedActor,
  bookingId: string,
): Promise<BookingSelfServiceCapability | null> {
  const context = await readStagingCustomerContext(client, actor);
  const resource = {
    kind: "customer-self" as const,
    tenantId: actor.tenantId,
    clientIdentityId: actor.identityId,
  };
  await requireTenantPermission(
    client,
    actor,
    resource,
    "staging.customer.bookings.read",
  );
  const result = await client.query<{
    booking_id: string;
    status: string;
    start_at: Date;
  }>(
    `SELECT id::text AS booking_id,status,start_at FROM cookie_booking.bookings
      WHERE tenant_id=$1::uuid AND customer_id=$2::uuid AND id=$3::uuid`,
    [context.tenantId, context.customerId, bookingId],
  );
  const own = result.rows[0];
  let capability: BookingSelfServiceCapability | null = null;
  if (own && own.status !== "Confirmed") {
    capability = {
      cancellation: { kind: "not-confirmed" },
      reschedule: { kind: "not-confirmed" },
    };
  } else if (own) {
    const permitted = async (operation: "cancel" | "reschedule") => {
      try {
        await requireTenantPermission(
          client,
          actor,
          resource,
          `staging.customer.booking.${operation}`,
        );
        return true;
      } catch (error) {
        if (error instanceof AuthorizationDeniedError) return false;
        throw error;
      }
    };
    const canCancel = await permitted("cancel");
    const canMove = await permitted("reschedule");
    const policy = await readBookingPolicySnapshot(
      client,
      context.tenantId,
      own.booking_id,
    );
    const clock = await client.query<{ now: Date }>(
      "SELECT clock_timestamp() AS now",
    );
    const now = clock.rows[0]?.now;
    capability = {
      cancellation: !canCancel
        ? { kind: "not-permitted" }
        : now
          ? evaluateBookingPolicyDeadline(policy, "cancel", now, own.start_at)
          : { kind: "unknown" },
      reschedule: !canMove
        ? { kind: "not-permitted" }
        : now
          ? evaluateBookingPolicyDeadline(
              policy,
              "reschedule",
              now,
              own.start_at,
            )
          : { kind: "unknown" },
    };
  }
  const current = await readStagingCustomerContext(client, actor);
  if (current.customerId !== context.customerId)
    throw new AuthorizationDeniedError();
  return capability;
}
