import assert from "node:assert/strict";
import { createHmac, randomBytes, randomInt, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { test } from "node:test";
import { Pool } from "pg";

import {
  evaluateBookingPolicyDeadline,
  readBookingPolicySnapshot,
} from "../../../packages/domain-booking/src/policy-snapshot.js";
import { provisionStagingCustomer } from "../../../packages/domain-customers/src/staging-customer.js";
import { issueStagingGrant } from "../../../packages/domain-entitlement/src/staging.js";
import { runMigrations } from "../../../packages/platform-db/src/migrations.js";
import { linkVerifiedTelegramOwner } from "../../../packages/platform-identity/src/link-telegram-owner.js";
import { PostgresOpaqueTelegramSessions } from "../../../packages/platform-identity/src/opaque-sessions.js";
import { provisionOwnerWorkspace } from "../../../packages/platform-identity/src/provision-owner-workspace.js";
import { createTelegramMiniAppProofVerifier } from "../../../packages/platform-identity/src/telegram-init-data.js";
import { createPostgresVerifiedTelegramLinkResolver } from "../../../packages/platform-identity/src/telegram-links.js";
import { createApp } from "../src/app.js";
import {
  customerBookingPolicyRuntimeOptions,
  ownerBookingPolicyRuntimeOptions,
  parseControlledBookingPolicyMode,
} from "../src/staging-booking-policy-mode.js";

const databaseUrl = process.env.TEST_DATABASE_URL;

test(
  "#285: two confirmed bookings retain different terms after service inheritance changes",
  { skip: !databaseUrl, timeout: 60000 },
  async () => {
    assert.ok(databaseUrl);
    const database = new URL(databaseUrl);
    assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(database.hostname));
    assert.equal(database.pathname, "/cookie_ci");
    const pool = new Pool({ connectionString: databaseUrl });
    const bot = "123456789:synthetic_booking_policy_ab";
    const secret = randomBytes(32);
    const verifier = createTelegramMiniAppProofVerifier({
      botToken: bot,
      maxAgeSeconds: 300,
    });
    const sessions = new PostgresOpaqueTelegramSessions({
      pool,
      fingerprintSecret: secret,
      telegramProofVerifier: verifier,
      resolveVerifiedTelegramLink: createPostgresVerifiedTelegramLinkResolver({
        userHashSecret: secret,
      }),
      issuer: "cookie-telegram",
      audience: "cookie-web",
      ttlSeconds: 900,
    });
    const dependencies = { pool, verifier: sessions, enabled: true };
    const enabled = parseControlledBookingPolicyMode(
      "enabled",
      true,
      false,
      "127.0.0.1",
    );
    const app = createApp(pool, {
      telegramAuthRoutes: { sessions },
      catalogRoutes: dependencies,
      staffRoutes: dependencies,
      shiftPlanRoutes: dependencies,
      stagingPublicationRoutes: dependencies,
      ...ownerBookingPolicyRuntimeOptions(enabled, dependencies),
      ...customerBookingPolicyRuntimeOptions(
        enabled,
        dependencies,
        undefined,
        undefined,
      ),
      stagingOwnerCalendarReschedule: { ...dependencies, cutoffMinutes: 0 },
    });
    let fixtureTenant: string | undefined;
    try {
      await runMigrations(pool, resolve(process.cwd(), "db/migrations"));
      let userId = randomInt(100_000_000, 900_000_000);
      const proof = () => {
        const fields = new URLSearchParams({
          auth_date: String(Math.floor(Date.now() / 1000)),
          query_id: randomUUID(),
          user: JSON.stringify({ id: ++userId, first_name: "Synthetic" }),
        });
        fields.sort();
        const check = [...fields]
          .map(([key, value]) => key + "=" + value)
          .join("\n");
        const key = createHmac("sha256", "WebAppData").update(bot).digest();
        fields.set(
          "hash",
          createHmac("sha256", key).update(check).digest("hex"),
        );
        return fields.toString();
      };
      const identityId = randomUUID();
      await pool.query(
        "INSERT INTO cookie_identity.identities(id) VALUES($1::uuid)",
        [identityId],
      );
      const owner = await provisionOwnerWorkspace(pool, {
        ownerIdentityId: identityId,
        organizationName: "Synthetic policy AB",
        locationName: "Synthetic UTC branch",
        timeZone: "UTC",
        idempotencyKey: randomUUID(),
      });
      const tenant = owner.tenantId;
      fixtureTenant = tenant;
      const prefix = "/v1/organizations/" + tenant;
      const ownerProof = proof();
      await linkVerifiedTelegramOwner(pool, verifier, secret, {
        tenantId: tenant,
        ownerIdentityId: identityId,
        rawInitData: ownerProof,
        consentConfirmed: true,
      });
      const login = async (initData: string): Promise<string> => {
        const response = await app.inject({
          method: "POST",
          url: "/v1/auth/telegram/exchange",
          payload: { initData },
        });
        assert.equal(response.statusCode, 201, response.body);
        return response.json().accessToken as string;
      };
      const ownerToken = await login(ownerProof);
      const request = async (
        method: "GET" | "PUT" | "POST",
        path: string,
        token: string,
        status: number,
        payload?: object,
      ) => {
        const response = await app.inject({
          method,
          url: prefix + path,
          headers: {
            authorization: "Bearer " + token,
            "idempotency-key": randomUUID(),
          },
          ...(payload === undefined ? {} : { payload }),
        });
        assert.equal(response.statusCode, status, path + ": " + response.body);
        return response.json();
      };
      const post = (path: string, payload: object, status = 201) =>
        request("POST", path, ownerToken, status, payload);
      const service = await post("/services", {
        displayName: "Synthetic policy service",
        durationMinutes: 60,
        basePriceKopecks: 100000,
      });
      const serviceId: string = service.service.id;
      await issueStagingGrant(
        pool,
        tenant,
        2,
        new Date(Date.now() + 3600000).toISOString(),
      );
      const staffIds: string[] = [];
      for (const [index, label] of ["A", "B"].entries()) {
        const staff = await post("/staff", {
          displayName: "Synthetic staff " + label,
          positionTitle: "Stylist",
          locationId: owner.locationId,
          serviceId,
        });
        const staffId: string = staff.staff.id;
        staffIds.push(staffId);
        await post("/staging-publication", {
          staffId,
          locationId: owner.locationId,
          serviceId,
          expectedServiceRevision: index,
        });
      }
      const customer = async () => {
        const rawInitData = proof();
        await provisionStagingCustomer(pool, verifier, secret, {
          tenantId: tenant,
          rawInitData,
          consentConfirmed: true,
        });
        return login(rawInitData);
      };
      const tokenA = await customer();
      const tokenB = await customer();

      // Both records use the same service and separate staff/customer fixtures.
      // Anchor slots to the actual PostgreSQL clock, rounded to a UTC minute.
      // No sleep, client-clock override, or direct booking/snapshot writes.
      const clock = await pool.query<{ now: Date }>(
        "SELECT clock_timestamp() AS now",
      );
      const anchor = Math.ceil(clock.rows[0]!.now.getTime() / 60000) * 60000;
      const at = (minutes: number) =>
        new Date(anchor + minutes * 60000).toISOString();
      const early = at(75);
      const initial = at(200);
      // Separate published windows anchor each target to the 15-minute grid.
      for (const staffId of staffIds) {
        for (const [start, end] of [
          [early, at(150)],
          [initial, at(270)],
        ] as const) {
          const draft = await post("/shift-plans", {
            staffId,
            locationId: owner.locationId,
            startLocal: start.slice(0, 16),
            endLocal: end.slice(0, 16),
          });
          await post(
            "/staging-shift-publication",
            {
              shiftId: draft.plan.shiftId,
              expectedRevision: draft.plan.revision,
            },
            200,
          );
        }
      }
      const config = (cancel: number | null, move: number | null) => ({
        customerCancelCutoffMinutes: cancel,
        customerRescheduleCutoffMinutes: move,
      });
      const salon = (revision: number, cancel: number, move: number) =>
        request("PUT", "/booking-policy", ownerToken, 200, {
          expectedRevision: revision,
          config: config(cancel, move),
        });
      const override = (
        revision: number,
        tenantRevision: number,
        move: number | null,
      ) =>
        request(
          "PUT",
          "/services/" + serviceId + "/booking-policy",
          ownerToken,
          200,
          {
            expectedRevision: revision,
            expectedTenantRevision: tenantRevision,
            config: config(null, move),
          },
        );
      const create = (token: string, staffId: string) =>
        request("POST", "/staging-customer-bookings", token, 201, {
          locationId: owner.locationId,
          staffId,
          serviceId,
          startAt: initial,
        });

      assert.equal((await salon(0, 60, 120)).revision, 1);
      assert.equal((await override(0, 1, 180)).revision, 1);
      const a = await create(tokenA, staffIds[0]!);
      assert.equal(a.status, "Confirmed");
      assert.equal((await salon(1, 90, 240)).revision, 2);
      assert.equal((await override(1, 2, null)).revision, 2);
      const b = await create(tokenB, staffIds[1]!);
      assert.equal(b.status, "Confirmed");
      assert.notEqual(a.bookingId, b.bookingId);

      const snapshots = async () => {
        const client = await pool.connect();
        try {
          return [
            await readBookingPolicySnapshot(client, tenant, a.bookingId),
            await readBookingPolicySnapshot(client, tenant, b.bookingId),
          ];
        } finally {
          client.release();
        }
      };
      const terms = await snapshots();
      assert.deepEqual(terms, [
        {
          kind: "snapshot",
          snapshot: { cancelCutoffMinutes: 60, rescheduleCutoffMinutes: 180 },
        },
        {
          kind: "snapshot",
          snapshot: { cancelCutoffMinutes: 90, rescheduleCutoffMinutes: 240 },
        },
      ]);
      const exactNow = new Date(anchor);
      for (const [operation, start] of [
        ["reschedule", initial],
        ["cancel", early],
      ] as const) {
        assert.deepEqual(
          evaluateBookingPolicyDeadline(
            terms[0],
            operation,
            exactNow,
            new Date(start),
          ),
          { kind: "within-deadline" },
        );
        assert.deepEqual(
          evaluateBookingPolicyDeadline(
            terms[1],
            operation,
            exactNow,
            new Date(start),
          ),
          { kind: "administrator", reason: "deadline-passed" },
        );
      }
      const history = (token: string) =>
        request("GET", "/staging-customer-history", token, 200);
      const capability = (token: string, id: string) =>
        request(
          "GET",
          "/staging-customer-bookings/" + id + "/capability",
          token,
          200,
        );
      assert.equal((await history(tokenA)).bookings[0].bookingId, a.bookingId);
      assert.equal((await history(tokenB)).bookings[0].bookingId, b.bookingId);
      assert.equal(
        (await capability(tokenA, a.bookingId)).reschedule,
        "within-deadline",
      );
      assert.equal(
        (await capability(tokenB, b.bookingId)).reschedule,
        "deadline-passed",
      );
      const move = (token: string, id: string, status: number) =>
        request("POST", "/staging-customer-reschedule/" + id, token, status, {
          newStartAt: early,
        });
      assert.deepEqual(await move(tokenB, b.bookingId, 409), {
        error: "RESCHEDULE_POLICY_DENIED",
      });
      assert.equal((await move(tokenA, a.bookingId, 200)).startAt, early);
      // Advance B to the cancellation window using ordinary owner assistance,
      // not SQL or a simulated clock. Both records retain the original terms.
      assert.equal(
        (
          await post(
            "/owner-calendar/" +
              b.bookingId +
              "/reschedule?locationId=" +
              owner.locationId,
            { newStartAt: early },
            200,
          )
        ).startAt,
        early,
      );
      assert.deepEqual(await snapshots(), terms);
      assert.equal(
        (await capability(tokenA, a.bookingId)).cancellation,
        "within-deadline",
      );
      assert.equal(
        (await capability(tokenB, b.bookingId)).cancellation,
        "deadline-passed",
      );
      const cancel = (token: string, id: string, status: number) =>
        request(
          "POST",
          "/staging-customer-cancellation/" + id,
          token,
          status,
          {},
        );
      assert.deepEqual(await cancel(tokenB, b.bookingId, 409), {
        error: "CANCELLATION_POLICY_DENIED",
      });
      await cancel(tokenA, a.bookingId, 200);
      assert.equal(
        (await history(tokenA)).bookings[0].status,
        "CancelledByClient",
      );
      assert.equal((await history(tokenB)).bookings[0].status, "Confirmed");
      assert.deepEqual(await snapshots(), terms);
    } finally {
      try {
        await app.close();
        // The integration suite shares a disposable database. Never leave
        // this fixture's ready events for subsequent global worker tests.
        if (fixtureTenant) {
          await pool.query(
            "DELETE FROM cookie_jobs.outbox_events WHERE tenant_id=$1::uuid",
            [fixtureTenant],
          );
        }
      } finally {
        await pool.end();
      }
    }
  },
);
