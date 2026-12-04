import type { PoolClient } from "pg";
import {
  previewStagingAvailability,
  PreviewUnavailable,
  type AvailabilitySelection,
} from "../../domain-scheduling/src/index.js";

const scopeQuery = `SELECT p.tenant_id AS "tenantId", p.location_id AS "locationId"
       FROM cookie_tenancy.booking_scope_publications p
       JOIN cookie_entitlement.booking_scope_read_grants g
         ON (g.tenant_id, g.id) = (p.tenant_id, p.grant_id)
      WHERE p.id = $1::uuid
        AND p.published_at <= statement_timestamp()
        AND p.revoked_at IS NULL
        AND g.revoked_at IS NULL
        AND g.expires_at > statement_timestamp()`;

/** Internal publication identity. A resolved pair conveys no customer or owner authority. */
export async function readPublishedBookingScope(
  client: PoolClient,
  publicationId: string,
): Promise<{ tenantId: string; locationId: string } | null> {
  const result = await client.query<{ tenantId: string; locationId: string }>(
    scopeQuery,
    [publicationId],
  );
  return result.rows[0] ?? null;
}

/** Keep the publication and its read grant stable through the booking commit.
 * Re-evaluate the clock after any lock wait, including on a final precommit check. */
export async function lockPublishedBookingScope(
  client: PoolClient,
  publicationId: string,
  expected: { tenantId: string; locationId: string },
): Promise<boolean> {
  const locked = await client.query(scopeQuery + " FOR SHARE OF p,g", [
    publicationId,
  ]);
  if (locked.rowCount !== 1) return false;
  const current = await readPublishedBookingScope(client, publicationId);
  return (
    current?.tenantId === expected.tenantId &&
    current.locationId === expected.locationId
  );
}

interface PublishedOffer {
  staffId: string;
  staffName: string;
  serviceId: string;
  serviceName: string;
  durationMinutes: number;
  basePriceKopecks: string;
}

/** The scope check and placement reads share one PostgreSQL statement snapshot. */
export async function readPublishedBookingCatalog(
  client: PoolClient,
  publicationId: string,
) {
  const result = await client.query<{
    organizationName: string;
    locationName: string;
    offers: PublishedOffer[];
  }>(
    `WITH scope AS (${scopeQuery})
     SELECT org.display_name AS "organizationName", loc.display_name AS "locationName",
            ARRAY(SELECT row_to_json(offer) FROM (
              SELECT DISTINCT staff.id AS "staffId", staff.display_name AS "staffName",
                service.id AS "serviceId", service.display_name AS "serviceName",
                service.duration_minutes AS "durationMinutes", service.base_price_kopecks::text AS "basePriceKopecks"
              FROM cookie_staff.staging_publication_receipts r
              JOIN cookie_staff.staff_profiles staff ON (staff.tenant_id,staff.id)=(r.tenant_id,r.staff_id)
              JOIN cookie_catalog.services service ON (service.tenant_id,service.id)=(r.tenant_id,r.service_id)
              JOIN cookie_staff.location_assignments la ON (la.tenant_id,la.staff_id,la.location_id)=(r.tenant_id,r.staff_id,r.location_id)
              JOIN cookie_staff.service_assignments sa ON (sa.tenant_id,sa.staff_id,sa.location_id,sa.service_id)=(r.tenant_id,r.staff_id,r.location_id,r.service_id)
              WHERE (r.tenant_id,r.location_id,r.grant_id)=(loc.tenant_id,loc.id,g.id)
                AND staff.active AND staff.bookable AND service.active AND la.active AND sa.active
              ORDER BY "serviceName","staffName","serviceId","staffId" LIMIT 201
            ) offer) AS offers
       FROM scope
       JOIN cookie_tenancy.organizations org ON org.id=scope."tenantId"
       JOIN cookie_tenancy.locations loc ON (loc.tenant_id,loc.id)=(org.id,scope."locationId")
       JOIN cookie_entitlement.staging_publication_grants g ON g.tenant_id=org.id
      WHERE loc.time_zone IS NOT NULL AND g.revoked_at IS NULL AND g.expires_at>statement_timestamp()`,
    [publicationId],
  );
  const row = result.rows[0];
  if (!row || row.offers.length > 200) return null;
  return row;
}

// The transaction runner opens a fresh transaction and commits only on success.
// Callers supply a publication, never an organization or a location.
export async function readPublishedBookingSlots(
  transaction: <T>(work: (client: PoolClient) => Promise<T>) => Promise<T>,
  publicationId: string,
  selection: Omit<AvailabilitySelection, "locationId">,
) {
  return transaction(async (client) => {
    await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    const scope = await readPublishedBookingScope(client, publicationId);
    if (!scope) return null;
    try {
      const preview = await previewStagingAvailability(client, scope.tenantId, {
        ...selection,
        locationId: scope.locationId,
      });
      return preview.slots.map(({ startAt, endAt }) => ({ startAt, endAt }));
    } catch (error) {
      if (error instanceof PreviewUnavailable) return null;
      throw error;
    }
  });
}
