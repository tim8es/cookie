import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import test from "node:test";

import { Pool } from "pg";

import { createApp } from "../src/app.js";
import { provisionStagingCustomer } from "../../../packages/domain-customers/src/staging-customer.js";
import { issueStagingGrant } from "../../../packages/domain-entitlement/src/staging.js";
import { runMigrations } from "../../../packages/platform-db/src/migrations.js";
import { linkVerifiedTelegramOwner } from "../../../packages/platform-identity/src/link-telegram-owner.js";
import { PostgresOpaqueTelegramSessions } from "../../../packages/platform-identity/src/opaque-sessions.js";
import { provisionOwnerWorkspace } from "../../../packages/platform-identity/src/provision-owner-workspace.js";
import { createTelegramMiniAppProofVerifier } from "../../../packages/platform-identity/src/telegram-init-data.js";
import { createPostgresVerifiedTelegramLinkResolver } from "../../../packages/platform-identity/src/telegram-links.js";

const BOT = "123456789:synthetic_dst_booking_not_real";

function proof(userId: number): string {
  const fields = {
    auth_date: String(Math.floor(Date.now() / 1000)),
    query_id: randomUUID(),
    user: JSON.stringify({ id: userId, first_name: "Synthetic" }),
  };
  const check = Object.entries(fields)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => name + "=" + value)
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(BOT).digest();
  const hash = createHmac("sha256", secret).update(check).digest("hex");
  return new URLSearchParams({ ...fields, hash }).toString();
}

// The second Sunday in March in America/New_York under the current IANA
// rules. Choose a future date, without changing the application clock.
function nextSpringTransition(): string {
  const now = Date.now();
  const year = new Date(now).getUTCFullYear();
  const secondSunday = (y: number) => {
    const march8 = new Date(Date.UTC(y, 2, 8));
    return new Date(Date.UTC(y, 2, 8 + ((7 - march8.getUTCDay()) % 7)));
  };
  const thisYear = secondSunday(year);
  if (thisYear.getTime() > now + 2 * 86400000) {
    return thisYear.toISOString().slice(0, 10);
  }
  return secondSunday(year + 1)
    .toISOString()
    .slice(0, 10);
}

test(
  "BOOK-11 spring DST: public slot, Confirmed Booking and owner calendar preserve the same UTC instants",
  { skip: !process.env.TEST_DATABASE_URL, timeout: 60000 },
  async () => {
    const pool = new Pool({
      connectionString: process.env.TEST_DATABASE_URL,
      application_name: "cookie-public-booking-dst",
      max: 6,
    });
    const secret = randomBytes(32);
    const verifier = createTelegramMiniAppProofVerifier({
      botToken: BOT,
      maxAgeSeconds: 300,
    });
    const sessions = new PostgresOpaqueTelegramSessions({
      pool,
      telegramProofVerifier: verifier,
      fingerprintSecret: secret,
      resolveVerifiedTelegramLink: createPostgresVerifiedTelegramLinkResolver({
        userHashSecret: secret,
      }),
      issuer: "cookie-telegram",
      audience: "cookie-web",
      ttlSeconds: 900,
    });
    const app = createApp(pool, {
      telegramAuthRoutes: { sessions },
      catalogRoutes: { pool, verifier: sessions },
      staffRoutes: { pool, verifier: sessions },
      shiftPlanRoutes: { pool, verifier: sessions },
      stagingPublicationRoutes: { pool, verifier: sessions, enabled: true },
      publicBookingRoutes: { pool, verifier: sessions, enabled: true },
      ownerCalendar: { pool, verifier: sessions },
    });
    let tenantId: string | undefined;
    try {
      await runMigrations(pool, resolve(process.cwd(), "db/migrations"));
      const ownerIdentityId = randomUUID();
      await pool.query(
        "INSERT INTO cookie_identity.identities(id) VALUES($1::uuid)",
        [ownerIdentityId],
      );
      const owner = await provisionOwnerWorkspace(pool, {
        ownerIdentityId,
        organizationName: "Synthetic DST studio",
        locationName: "Synthetic New York branch",
        timeZone: "America/New_York",
        idempotencyKey: randomUUID(),
      });
      tenantId = owner.tenantId;
      const tenant = owner.tenantId;
      const prefix = "/v1/organizations/" + tenant;
      const signed = proof(19222811);
      await linkVerifiedTelegramOwner(pool, verifier, secret, {
        tenantId: tenant,
        ownerIdentityId,
        rawInitData: signed,
        consentConfirmed: true,
      });
      async function login(initData: string): Promise<string> {
        const response = await app.inject({
          method: "POST",
          url: "/v1/auth/telegram/exchange",
          payload: { initData },
        });
        assert.equal(response.statusCode, 201);
        assert.equal(typeof response.json().accessToken, "string");
        return response.json().accessToken as string;
      }
      const ownerToken = await login(signed);
      const post = (
        url: string,
        token: string,
        payload: object,
        key: string = randomUUID(),
      ) =>
        app.inject({
          method: "POST",
          url: prefix + url,
          headers: {
            authorization: "Bearer " + token,
            "idempotency-key": key,
          },
          payload,
        });
      const service = await post("/services", ownerToken, {
        displayName: "Synthetic DST service",
        durationMinutes: 60,
        basePriceKopecks: 100000,
        postServiceBufferMinutes: 15,
      });
      assert.equal(service.statusCode, 201);
      const serviceId: string = service.json().service.id;
      const staff = await post("/staff", ownerToken, {
        displayName: "Synthetic DST staff",
        positionTitle: "Stylist",
        locationId: owner.locationId,
        serviceId,
      });
      assert.equal(staff.statusCode, 201);
      const staffId: string = staff.json().staff.id;
      const date = nextSpringTransition();
      const nextDate = new Date(Date.parse(date) + 86400000)
        .toISOString()
        .slice(0, 10);
      const draft = await post("/shift-plans", ownerToken, {
        staffId,
        locationId: owner.locationId,
        startLocal: date + "T00:30",
        endLocal: date + "T05:00",
      });
      assert.equal(draft.statusCode, 201);
      assert.equal(draft.json().plan.startAt, date + "T05:30:00.000Z");
      assert.equal(draft.json().plan.endAt, date + "T09:00:00.000Z");
      await issueStagingGrant(
        pool,
        tenant,
        1,
        new Date(Date.now() + 3600000).toISOString(),
      );
      assert.equal(
        (
          await post("/staging-publication", ownerToken, {
            staffId,
            locationId: owner.locationId,
            serviceId,
            expectedServiceRevision: 0,
          })
        ).statusCode,
        201,
      );
      assert.equal(
        (
          await post("/staging-shift-publication", ownerToken, {
            shiftId: draft.json().plan.shiftId,
            expectedRevision: draft.json().plan.revision,
          })
        ).statusCode,
        200,
      );

      const rawInitData = proof(19222812);
      await provisionStagingCustomer(pool, verifier, secret, {
        tenantId: tenant,
        rawInitData,
        consentConfirmed: true,
      });
      const token = await login(rawInitData);
      const published = await post("/booking-link", ownerToken, {});
      assert.equal(published.statusCode, 201);
      const publicUrl = "/v1/public/booking/" + published.json().publication.id;
      const catalog = await app.inject({ method: "GET", url: publicUrl });
      assert.equal(catalog.statusCode, 200);
      assert.equal(
        catalog.json().catalog.locationName,
        "Synthetic New York branch",
      );
      const slotsQuery = new URLSearchParams({ staffId, serviceId, date });
      const slots = await app.inject({
        method: "GET",
        url: publicUrl + "/slots?" + slotsQuery.toString(),
      });
      assert.equal(slots.statusCode, 200);
      // 03:00 EDT is unambiguous after the spring transition.
      const startAt = date + "T07:00:00.000Z";
      const endAt = date + "T08:00:00.000Z";
      const occupiedUntil = date + "T08:15:00.000Z";
      const offered: { startAt: string; endAt: string }[] = slots.json();
      const selected = offered.find((slot) => slot.startAt === startAt);
      assert.ok(selected);
      assert.deepEqual(selected, { startAt, endAt });
      const created = await app.inject({
        method: "POST",
        url: publicUrl + "/book",
        headers: {
          authorization: "Bearer " + token,
          "idempotency-key": randomUUID(),
        },
        payload: { serviceId, staffId, startAt: selected.startAt },
      });
      assert.equal(created.statusCode, 201);
      const bookingId: string = created.json().bookingId;
      assert.deepEqual(created.json(), {
        bookingId,
        status: "Confirmed",
        startAt,
        endAt,
        occupiedUntil,
        priceKopecks: "100000",
      });
      const saved = await pool.query(
        "SELECT id::text,status,start_at,end_at,occupied_until,price_kopecks_snapshot::text AS price FROM cookie_booking.bookings WHERE tenant_id=$1::uuid",
        [tenant],
      );
      assert.deepEqual(saved.rows, [
        {
          id: bookingId,
          status: "Confirmed",
          start_at: new Date(startAt),
          end_at: new Date(endAt),
          occupied_until: new Date(occupiedUntil),
          price: "100000",
        },
      ]);
      const calendarQuery = new URLSearchParams({
        locationId: owner.locationId,
        date,
        days: "1",
      });
      const calendar = await app.inject({
        method: "GET",
        url: prefix + "/owner-calendar?" + calendarQuery.toString(),
        headers: { authorization: "Bearer " + ownerToken },
      });
      assert.equal(calendar.statusCode, 200);
      assert.deepEqual(calendar.json(), {
        locationId: owner.locationId,
        localDate: date,
        days: 1,
        timeZone: "America/New_York",
        rangeStartAt: date + "T05:00:00.000Z",
        rangeEndAt: nextDate + "T04:00:00.000Z",
        entries: [
          {
            id: bookingId,
            status: "Confirmed",
            startAt,
            endAt,
            staffId,
            staffName: "Synthetic DST staff",
            serviceName: "Synthetic DST service",
            priceKopecks: "100000",
          },
        ],
      });
      console.log(
        "PASS BOOK-11 spring DST: real public slot, Confirmed Booking, PostgreSQL and 23-hour owner day share exact UTC instants",
      );
    } finally {
      try {
        await app.close();
        if (tenantId) {
          await pool.query(
            "DELETE FROM cookie_jobs.outbox_events WHERE tenant_id=$1::uuid",
            [tenantId],
          );
        }
      } finally {
        await pool.end();
      }
    }
  },
);
