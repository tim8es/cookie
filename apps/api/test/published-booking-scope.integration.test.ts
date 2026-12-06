import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { Pool, type PoolClient } from "pg";

import {
  lockPublishedBookingScope,
  readPublishedBookingCatalog,
  readPublishedBookingSlots,
  readPublishedBookingScope,
} from "../../../packages/booking-read-adapter/src/publication-scope.js";
import { runMigrations } from "../../../packages/platform-db/src/migrations.js";
import { createApp } from "../src/app.js";
import { resolvePublicBookingCatalog } from "../src/public-booking-http.js";
import { registerCompiledWeb } from "../src/static-web.js";

test(
  "published booking scope isolates organizations, locations and grants",
  {
    skip: !process.env.TEST_DATABASE_URL,
  },
  async () => {
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    try {
      await runMigrations(pool, resolve("db/migrations"));
      const client = await pool.connect();
      try {
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        await client.query(
          await readFile(
            resolve(
              "packages/booking-read-adapter/sql/publication-scope.candidate.sql",
            ),
            "utf8",
          ),
        );
        const grantId = randomUUID();
        async function seed() {
          const tenantId = randomUUID(),
            locationId = randomUUID(),
            publicationId = randomUUID(),
            owner = randomUUID();
          await client.query(
            "INSERT INTO cookie_identity.identities(id) VALUES ($1)",
            [owner],
          );
          await client.query(
            "INSERT INTO cookie_tenancy.organizations(id,owner_identity_id,display_name) VALUES ($1,$2,'Synthetic salon')",
            [tenantId, owner],
          );
          await client.query(
            "INSERT INTO cookie_tenancy.locations(tenant_id,id,display_name) VALUES ($1,$2,'Synthetic location')",
            [tenantId, locationId],
          );
          await client.query(
            "INSERT INTO cookie_entitlement.booking_scope_read_grants(tenant_id,id,expires_at) VALUES ($1,$2,now()+interval '1 day')",
            [tenantId, grantId],
          );
          await client.query(
            "INSERT INTO cookie_tenancy.booking_scope_publications(id,tenant_id,location_id,grant_id) VALUES ($1,$2,$3,$4)",
            [publicationId, tenantId, locationId, grantId],
          );
          return { owner, publicationId, scope: { tenantId, locationId } };
        }
        const a = await seed(),
          b = await seed();
        const read = (id: string) => readPublishedBookingScope(client, id);
        assert.equal(await read(randomUUID()), null);
        assert.equal(await read(a.publicationId), null);
        await client.query(
          "UPDATE cookie_tenancy.booking_scope_publications SET published_at=now()",
        );
        assert.deepEqual(await read(a.publicationId), a.scope);
        assert.equal(
          await lockPublishedBookingScope(client, a.publicationId, a.scope),
          true,
        );
        assert.equal(
          await lockPublishedBookingScope(client, a.publicationId, b.scope),
          false,
        );
        assert.equal(
          await lockPublishedBookingScope(client, a.publicationId, {
            ...a.scope,
            locationId: b.scope.locationId,
          }),
          false,
        );
        assert.deepEqual(await read(b.publicationId), b.scope);
        await client.query("SAVEPOINT pair_check");
        await assert.rejects(
          client.query(
            "UPDATE cookie_tenancy.booking_scope_publications SET location_id=$2 WHERE id=$1",
            [a.publicationId, b.scope.locationId],
          ),
          { code: "23503" },
        );
        await client.query("ROLLBACK TO SAVEPOINT pair_check");
        const staffGrant = randomUUID();
        await client.query(
          "INSERT INTO cookie_entitlement.staging_publication_grants(tenant_id,id,seat_limit,expires_at) VALUES ($1,$2,1,now()+interval '1 day')",
          [a.scope.tenantId, staffGrant],
        );
        const catalog = (id: string) => readPublishedBookingCatalog(client, id);
        assert.equal(await catalog(b.publicationId), null);
        const otherGrant = randomUUID();
        await client.query(
          "INSERT INTO cookie_entitlement.staging_publication_grants(tenant_id,id,seat_limit,expires_at) VALUES ($1,$2,1,now()+interval '1 day')",
          [b.scope.tenantId, otherGrant],
        );
        const serviceId = randomUUID(),
          staffId = randomUUID();
        async function place(
          salon: typeof a,
          label: string,
          placementGrant: string,
        ) {
          const { tenantId, locationId } = salon.scope;
          await client.query(
            "UPDATE cookie_tenancy.organizations SET display_name=$2 WHERE id=$1",
            [tenantId, label],
          );
          await client.query(
            "UPDATE cookie_tenancy.locations SET time_zone='UTC', display_name=$2 WHERE tenant_id=$1",
            [tenantId, label + " branch"],
          );
          await client.query(
            "INSERT INTO cookie_catalog.services(tenant_id,id,display_name,duration_minutes,base_price_kopecks,active) VALUES ($1,$2,$3,30,10000,true)",
            [tenantId, serviceId, label + " service"],
          );
          await client.query(
            "INSERT INTO cookie_staff.staff_profiles(tenant_id,id,display_name,active,bookable) VALUES ($1,$2,$3,true,true)",
            [tenantId, staffId, label + " staff"],
          );
          await client.query(
            "INSERT INTO cookie_staff.location_assignments(tenant_id,staff_id,location_id,active) VALUES ($1,$2,$3,true)",
            [tenantId, staffId, locationId],
          );
          await client.query(
            "INSERT INTO cookie_staff.service_assignments(tenant_id,staff_id,location_id,service_id,active) VALUES ($1,$2,$3,$4,true)",
            [tenantId, staffId, locationId, serviceId],
          );
          assert.deepEqual((await catalog(salon.publicationId))?.offers, []);
          await client.query(
            "INSERT INTO cookie_staff.staging_publication_receipts(tenant_id,actor_identity_id,idempotency_key,request_sha256,staff_id,location_id,service_id,grant_id) VALUES ($1,$2,$3,repeat('0',64),$4,$5,$6,$7)",
            [
              tenantId,
              salon.owner,
              randomUUID(),
              staffId,
              locationId,
              serviceId,
              placementGrant,
            ],
          );
        }
        await place(a, "A", staffGrant);
        await place(b, "B", otherGrant);
        for (const [salon, label] of [
          [a, "A"],
          [b, "B"],
        ] as const) {
          assert.deepEqual(await catalog(salon.publicationId), {
            organizationName: label,
            locationName: label + " branch",
            offers: [
              {
                staffId,
                staffName: label + " staff",
                serviceId,
                serviceName: label + " service",
                durationMinutes: 30,
                basePriceKopecks: "10000",
              },
            ],
          });
        }
        const unpublished = await seed();
        const root = await mkdtemp(join(tmpdir(), "cookie-public-html-"));
        const app = createApp(pool);
        const disabled = createApp(pool);
        try {
          const html = "<!doctype html><html>Cookie</html>";
          await writeFile(join(root, "index.html"), html);
          await registerCompiledWeb(app, root, async (id) =>
            Boolean(
              await resolvePublicBookingCatalog(
                true,
                (work) => work(client),
                id,
              ),
            ),
          );
          await registerCompiledWeb(disabled, root, async (id) =>
            Boolean(
              await resolvePublicBookingCatalog(
                false,
                (work) => work(client),
                id,
              ),
            ),
          );
          const path = "/book/" + a.publicationId;
          for (const [server, url, status] of [
            [app, path, 200],
            [disabled, path, 404],
            [app, "/book/" + unpublished.publicationId, 404],
            [app, "/book/" + randomUUID(), 404],
            [app, "/booking", 200],
          ] as const) {
            const response = await server.inject({ method: "GET", url });
            assert.equal(response.statusCode, status, url);
            assert.equal(response.body, html);
            assert.match(response.headers["content-type"] ?? "", /text\/html/);
            assert.equal(response.headers["cache-control"], "no-store");
            assert.equal(
              response.headers["x-robots-tag"],
              url === "/booking" ? undefined : "noindex, nofollow",
            );
          }
        } finally {
          await app.close();
          await disabled.close();
          await rm(root, { recursive: true, force: true });
        }
        const day = "2090-03-01";
        await client.query(
          "INSERT INTO cookie_scheduling.shift_windows(tenant_id,id,staff_id,location_id,start_at,end_at,active) VALUES ($1,$2,$3,$4,'2090-03-01T09:00Z','2090-03-01T09:30Z',true)",
          [a.scope.tenantId, randomUUID(), staffId, a.scope.locationId],
        );
        const fixtureTransaction = <T>(work: (db: PoolClient) => Promise<T>) =>
          work(client);
        const slots = (id: string) =>
          readPublishedBookingSlots(fixtureTransaction, id, {
            staffId,
            serviceId,
            localDate: day,
          });
        assert.deepEqual(await slots(a.publicationId), [
          { startAt: day + "T09:00:00.000Z", endAt: day + "T09:30:00.000Z" },
        ]);
        assert.deepEqual(await slots(b.publicationId), []);
        const customer = randomUUID();
        await client.query(
          "INSERT INTO cookie_customers.customers(tenant_id,id) VALUES ($1,$2)",
          [a.scope.tenantId, customer],
        );
        await client.query(
          `INSERT INTO cookie_booking.bookings(tenant_id,id,customer_id,staff_id,location_id,service_id,status,start_at,end_at,occupied_until,service_duration_minutes_snapshot,post_service_buffer_minutes_snapshot,price_kopecks_snapshot)
          VALUES ($1,$2,$3,$4,$5,$6,'Confirmed','2090-03-01T09:00Z','2090-03-01T09:30Z','2090-03-01T09:30Z',30,0,10000)`,
          [
            a.scope.tenantId,
            randomUUID(),
            customer,
            staffId,
            a.scope.locationId,
            serviceId,
          ],
        );
        assert.deepEqual(await slots(a.publicationId), []);
        await client.query(
          "UPDATE cookie_staff.location_assignments SET active=false WHERE tenant_id=$1",
          [a.scope.tenantId],
        );
        assert.deepEqual((await catalog(a.publicationId))?.offers, []);
        assert.equal((await catalog(b.publicationId))?.offers.length, 1);
        await client.query("SAVEPOINT grant_check");
        await assert.rejects(
          client.query(
            "UPDATE cookie_tenancy.booking_scope_publications SET grant_id=$2 WHERE id=$1",
            [a.publicationId, staffGrant],
          ),
          { code: "23503" },
        );
        await client.query("ROLLBACK TO SAVEPOINT grant_check");

        await client.query(
          "UPDATE cookie_entitlement.booking_scope_read_grants SET expires_at=now() WHERE tenant_id=$1",
          [a.scope.tenantId],
        );
        assert.equal(await read(a.publicationId), null);
        assert.deepEqual(await read(b.publicationId), b.scope);
        await client.query(
          "UPDATE cookie_entitlement.booking_scope_read_grants SET expires_at=now()+interval '1 day',revoked_at=now() WHERE tenant_id=$1",
          [a.scope.tenantId],
        );
        assert.equal(await read(a.publicationId), null);
        assert.equal(await catalog(a.publicationId), null);
        await client.query(
          "UPDATE cookie_tenancy.booking_scope_publications SET revoked_at=now() WHERE id=$1",
          [b.publicationId],
        );
        assert.equal(await read(b.publicationId), null);
        assert.equal(await catalog(b.publicationId), null);
        assert.equal(await slots(b.publicationId), null);
        assert.equal(
          await lockPublishedBookingScope(client, b.publicationId, b.scope),
          false,
        );
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    } finally {
      await pool.end();
    }
  },
);
