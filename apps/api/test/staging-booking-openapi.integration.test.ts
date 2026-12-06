import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import test from "node:test";

import { Pool } from "pg";

import { createApp } from "../src/app.js";
import {
  customerBookingPolicyRuntimeOptions,
  parseControlledBookingPolicyMode,
} from "../src/staging-booking-policy-mode.js";
import { saveOwnerBookingPolicy } from "../src/booking-policy-config.js";
import { verifyTenantActor } from "../src/session-context.js";
import {
  createStagingCustomerBooking,
  createStagingCustomerBookingWithPolicySnapshot,
} from "../../../packages/domain-booking/src/create.js";
import { cancelStagingCustomerBookingWithPolicySnapshot } from "../../../packages/domain-booking/src/cancel.js";
import { rescheduleStagingCustomerBookingWithPolicySnapshot } from "../../../packages/domain-booking/src/reschedule.js";
import { readBookingPolicySnapshot } from "../../../packages/domain-booking/src/policy-snapshot.js";
import { resolveBookingPolicySnapshot } from "../../../packages/domain-tenancy/src/service-booking-policy.js";
import { provisionStagingCustomer } from "../../../packages/domain-customers/src/staging-customer.js";
import { issueStagingGrant } from "../../../packages/domain-entitlement/src/staging.js";
import { runMigrations } from "../../../packages/platform-db/src/migrations.js";
import { linkVerifiedTelegramOwner } from "../../../packages/platform-identity/src/link-telegram-owner.js";
import { PostgresOpaqueTelegramSessions } from "../../../packages/platform-identity/src/opaque-sessions.js";
import { provisionOwnerWorkspace } from "../../../packages/platform-identity/src/provision-owner-workspace.js";
import { createTelegramMiniAppProofVerifier } from "../../../packages/platform-identity/src/telegram-init-data.js";
import { createPostgresVerifiedTelegramLinkResolver } from "../../../packages/platform-identity/src/telegram-links.js";
import { assertStagingBookingResponse } from "./staging-booking-contract.js";

const BOT = "123456789:synthetic_booking_contract_not_real";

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

test(
  "staging customer success responses match the OpenAPI contract",
  { skip: !process.env.TEST_DATABASE_URL, timeout: 60000 },
  async () => {
    const pool = new Pool({
      connectionString: process.env.TEST_DATABASE_URL,
      application_name: "cookie-staging-booking-contract",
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
      stagingCustomerBookingRoutes: { pool, verifier: sessions, enabled: true },
      stagingCustomerCancellationRoutes: {
        pool,
        verifier: sessions,
        enabled: true,
        cutoffMinutes: 60,
      },
      stagingCustomerRescheduleRoutes: {
        pool,
        verifier: sessions,
        enabled: true,
        cutoffMinutes: 30,
      },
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
        organizationName: "Synthetic contract studio",
        locationName: "Synthetic UTC branch",
        timeZone: "UTC",
        idempotencyKey: randomUUID(),
      });
      tenantId = owner.tenantId;
      const tenant = owner.tenantId;
      const prefix = "/v1/organizations/" + tenant;
      const signed = proof(19192001);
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
        displayName: "Synthetic contract service",
        durationMinutes: 60,
        basePriceKopecks: 100000,
        postServiceBufferMinutes: 15,
      });
      assert.equal(service.statusCode, 201);
      const serviceId: string = service.json().service.id;
      const staff = await post("/staff", ownerToken, {
        displayName: "Synthetic contract staff",
        positionTitle: "Stylist",
        locationId: owner.locationId,
        serviceId,
      });
      assert.equal(staff.statusCode, 201);
      const staffId: string = staff.json().staff.id;
      const date = new Date(Date.now() + 3 * 86400000)
        .toISOString()
        .slice(0, 10);
      const draft = await post("/shift-plans", ownerToken, {
        staffId,
        locationId: owner.locationId,
        startLocal: date + "T09:00",
        endLocal: date + "T18:00",
      });
      assert.equal(draft.statusCode, 201);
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

      const rawInitData = proof(19192002);
      await provisionStagingCustomer(pool, verifier, secret, {
        tenantId: tenant,
        rawInitData,
        consentConfirmed: true,
      });
      const token = await login(rawInitData);
      const headers = { authorization: "Bearer " + token };
      const get = (route: string, extra: Record<string, string> = {}) =>
        app.inject({
          method: "GET",
          url: prefix + "/" + route,
          headers: { ...headers, ...extra },
        });
      const offers = await get("staging-customer-offers");
      assertStagingBookingResponse(
        "staging-customer-offers",
        "get",
        200,
        offers,
      );
      assert.equal(offers.json().offers.length, 1);
      const selection = { locationId: owner.locationId, staffId, serviceId };
      const query = new URLSearchParams({ ...selection, localDate: date });
      const slots = await get("staging-customer-slots?" + query.toString());
      assertStagingBookingResponse("staging-customer-slots", "get", 200, slots);
      assert.ok(slots.json().slots.length > 0);
      const createCapability = "staging-customer-bookings/capability";
      assertStagingBookingResponse(
        createCapability,
        "get",
        200,
        await get(createCapability),
      );
      const createKey = randomUUID();
      const created = await post(
        "/staging-customer-bookings",
        token,
        { ...selection, startAt: date + "T09:00:00.000Z" },
        createKey,
      );
      assertStagingBookingResponse(
        "staging-customer-bookings",
        "post",
        201,
        created,
      );
      const receiptRoute = "staging-customer-bookings/receipt";
      const receipt = await get(receiptRoute, { "idempotency-key": createKey });
      assertStagingBookingResponse(receiptRoute, "get", 200, receipt);
      assert.deepEqual(receipt.json(), created.json());
      const historyRoute = "staging-customer-history";
      const history = await get(historyRoute);
      assertStagingBookingResponse(historyRoute, "get", 200, history);
      assert.equal(history.json().bookings.length, 1);
      const bookingId: string = created.json().bookingId;
      assert.equal(history.json().bookings[0].bookingId, bookingId);
      const moveSlotsRoute = "staging-customer-reschedule/{bookingId}/slots";
      const moveSlots = await get(
        "staging-customer-reschedule/" + bookingId + "/slots?localDate=" + date,
      );
      assertStagingBookingResponse(moveSlotsRoute, "get", 200, moveSlots);
      assert.equal(moveSlots.json().localDate, date);
      assert.equal(moveSlots.json().timeZone, "UTC");
      assert.ok(moveSlots.json().slots.length > 0);
      assert.ok(
        !moveSlots
          .json()
          .slots.some(
            (slot: { startAt: string }) =>
              slot.startAt === created.json().startAt,
          ),
      );
      const moveCapability = "staging-customer-reschedule/capability";
      const capability = await get(moveCapability);
      assertStagingBookingResponse(moveCapability, "get", 200, capability);
      assert.deepEqual(capability.json(), { cutoffMinutes: 30 });

      const moveRoute = "staging-customer-reschedule/{bookingId}";
      const moveUrl = "/staging-customer-reschedule/" + bookingId;
      const newStartAt = date + "T12:00:00.000Z";
      const candidates: { startAt: string }[] = moveSlots.json().slots;
      assert.ok(candidates.some((slot) => slot.startAt === newStartAt));
      const moveKey = randomUUID();
      const moved = await post(moveUrl, token, { newStartAt }, moveKey);
      assertStagingBookingResponse(moveRoute, "post", 200, moved);
      assert.deepEqual(moved.json(), {
        bookingId,
        status: "Confirmed",
        previousStartAt: created.json().startAt,
        startAt: newStartAt,
        endAt: date + "T13:00:00.000Z",
        occupiedUntil: date + "T13:15:00.000Z",
        priceKopecks: created.json().priceKopecks,
      });
      const replay = await post(moveUrl, token, { newStartAt }, moveKey);
      assertStagingBookingResponse(moveRoute, "post", 200, replay);
      assert.deepEqual(replay.json(), moved.json());
      const changedReplay = await post(
        moveUrl,
        token,
        { newStartAt: date + "T14:00:00.000Z" },
        moveKey,
      );
      assertStagingBookingResponse(moveRoute, "post", 409, changedReplay);
      assert.deepEqual(changedReplay.json(), {
        error: "IDEMPOTENCY_KEY_REUSED",
      });

      const movedHistory = await get(historyRoute);
      assertStagingBookingResponse(historyRoute, "get", 200, movedHistory);
      assert.deepEqual(movedHistory.json().bookings, [
        {
          ...history.json().bookings[0],
          startAt: newStartAt,
          endAt: moved.json().endAt,
        },
      ]);
      // The original Create receipt remains a committed historical result,
      // not a mutable projection of the current booking.
      const originalReceipt = await get(receiptRoute, {
        "idempotency-key": createKey,
      });
      assertStagingBookingResponse(receiptRoute, "get", 200, originalReceipt);
      assert.deepEqual(originalReceipt.json(), created.json());

      const cancelCapability = "staging-customer-cancellation/capability";
      assertStagingBookingResponse(
        cancelCapability,
        "get",
        200,
        await get(cancelCapability),
      );
      const cancelKey = randomUUID();
      const cancelled = await post(
        "/staging-customer-cancellation/" + bookingId,
        token,
        {},
        cancelKey,
      );
      assertStagingBookingResponse(
        "staging-customer-cancellation/{bookingId}",
        "post",
        200,
        cancelled,
      );
      assert.equal(cancelled.json().bookingId, bookingId);
      const finalHistory = await get(historyRoute);
      assertStagingBookingResponse(historyRoute, "get", 200, finalHistory);
      assert.deepEqual(finalHistory.json().bookings, [
        {
          ...movedHistory.json().bookings[0],
          status: "CancelledByClient",
        },
      ]);

      const actor = (
        await verifyTenantActor("Bearer " + token, tenant, sessions)
      ).actor;
      assert.ok(actor?.opaqueSessionAuthority);
      const readSnapshot = async (id: string) => {
        const client = await pool.connect();
        try {
          return await readBookingPolicySnapshot(client, tenant, id);
        } finally {
          client.release();
        }
      };
      assert.deepEqual(await readSnapshot(bookingId), { kind: "legacy" });
      const verifiedOwner = (
        await verifyTenantActor("Bearer " + ownerToken, tenant, sessions)
      ).actor;
      assert.ok(verifiedOwner?.opaqueSessionAuthority);
      await saveOwnerBookingPolicy(pool, verifiedOwner, {
        expectedRevision: 0,
        config: {
          customerCancelCutoffMinutes: 0,
          customerRescheduleCutoffMinutes: 90,
        },
      });
      const optInCommand = {
        ...selection,
        actor,
        startAt: date + "T13:00:00Z",
        idempotencyKey: randomUUID(),
      };
      const optedIn = await createStagingCustomerBookingWithPolicySnapshot(
        pool,
        optInCommand,
        resolveBookingPolicySnapshot,
      );
      assert.deepEqual(await readSnapshot(optedIn.bookingId), {
        kind: "snapshot",
        snapshot: { cancelCutoffMinutes: 0, rescheduleCutoffMinutes: 90 },
      });
      await saveOwnerBookingPolicy(pool, verifiedOwner, {
        expectedRevision: 1,
        config: {
          customerCancelCutoffMinutes: 10080,
          customerRescheduleCutoffMinutes: 120,
        },
      });
      assert.deepEqual(
        await createStagingCustomerBookingWithPolicySnapshot(
          pool,
          optInCommand,
          async () => {
            throw new Error("Resolver must not run on a receipt replay");
          },
        ),
        optedIn,
      );
      assert.deepEqual(await readSnapshot(optedIn.bookingId), {
        kind: "snapshot",
        snapshot: { cancelCutoffMinutes: 0, rescheduleCutoffMinutes: 90 },
      });

      // Old HTTP mode still permits its legacy booking. Authorized replay
      // must return that receipt even in snapshot mode, without a new write.
      const cancel = (id: string, key = randomUUID()) =>
        cancelStagingCustomerBookingWithPolicySnapshot(pool, {
          actor,
          bookingId: id,
          idempotencyKey: key,
        });
      assert.deepEqual(await cancel(bookingId, cancelKey), cancelled.json());

      const expired = await createStagingCustomerBookingWithPolicySnapshot(
        pool,
        {
          ...optInCommand,
          startAt: date + "T14:15:00Z",
          idempotencyKey: randomUUID(),
        },
        resolveBookingPolicySnapshot,
      );
      assert.deepEqual(await readSnapshot(expired.bookingId), {
        kind: "snapshot",
        snapshot: { cancelCutoffMinutes: 10080, rescheduleCutoffMinutes: 120 },
      });
      // The live rule is now stricter, but the stored zero still permits cancel.
      const ledger = async () =>
        (
          await pool.query(
            `SELECT
          (SELECT count(*)::int FROM cookie_booking.command_receipts
            WHERE tenant_id=$1 AND operation='booking.cancel') AS receipts,
          (SELECT count(*)::int FROM cookie_booking.booking_state_audit
            WHERE tenant_id=$1 AND command='booking.cancel') AS audits,
          (SELECT count(*)::int FROM cookie_jobs.outbox_events
            WHERE tenant_id=$1 AND topic='booking.cancelled') AS events`,
            [tenant],
          )
        ).rows[0];
      const before = await ledger();
      const key = randomUUID();
      const snapshotCancelled = await cancel(optedIn.bookingId, key);
      assert.equal(snapshotCancelled.status, "CancelledByClient");
      assert.deepEqual(await cancel(optedIn.bookingId, key), snapshotCancelled);
      assert.deepEqual(await ledger(), {
        receipts: before.receipts + 1,
        audits: before.audits + 1,
        events: before.events + 1,
      });

      await saveOwnerBookingPolicy(pool, verifiedOwner, {
        expectedRevision: 2,
        config: {
          customerCancelCutoffMinutes: null,
          customerRescheduleCutoffMinutes: 0,
        },
      });
      const noRule = await createStagingCustomerBookingWithPolicySnapshot(
        pool,
        {
          ...optInCommand,
          startAt: date + "T15:30:00Z",
          idempotencyKey: randomUUID(),
        },
        resolveBookingPolicySnapshot,
      );
      const legacy = await createStagingCustomerBooking(pool, {
        ...optInCommand,
        startAt: date + "T16:45:00Z",
        idempotencyKey: randomUUID(),
      });
      assert.deepEqual(await readSnapshot(noRule.bookingId), {
        kind: "snapshot",
        snapshot: { cancelCutoffMinutes: null, rescheduleCutoffMinutes: 0 },
      });
      assert.deepEqual(await readSnapshot(legacy.bookingId), {
        kind: "legacy",
      });
      // A new live zero must not replace legacy, missing or expired terms.
      await saveOwnerBookingPolicy(pool, verifiedOwner, {
        expectedRevision: 3,
        config: {
          customerCancelCutoffMinutes: 0,
          customerRescheduleCutoffMinutes: 0,
        },
      });
      const beforeDenied = await ledger();
      for (const id of [
        expired.bookingId,
        noRule.bookingId,
        legacy.bookingId,
      ]) {
        await assert.rejects(cancel(id), {
          code: "CANCELLATION_POLICY_DENIED",
        });
        assert.equal(
          (
            await pool.query(
              "SELECT status FROM cookie_booking.bookings WHERE tenant_id=$1 AND id=$2",
              [tenant, id],
            )
          ).rows[0]?.status,
          "Confirmed",
        );
      }
      assert.deepEqual(await ledger(), beforeDenied);
      const moveTo = date + "T13:00:00Z";
      const move = (id: string, key = randomUUID()) =>
        rescheduleStagingCustomerBookingWithPolicySnapshot(pool, {
          actor,
          bookingId: id,
          idempotencyKey: key,
          newStartAt: moveTo,
        });
      await assert.rejects(move(legacy.bookingId), {
        code: "RESCHEDULE_POLICY_DENIED",
      });
      const policyMoveKey = randomUUID();
      const policyMove = await move(noRule.bookingId, policyMoveKey);
      assert.equal(policyMove.bookingId, noRule.bookingId);
      assert.equal(policyMove.previousStartAt, date + "T15:30:00.000Z");
      assert.equal(policyMove.startAt, new Date(moveTo).toISOString());
      assert.deepEqual(await move(noRule.bookingId, policyMoveKey), policyMove);
      assert.deepEqual(await readSnapshot(noRule.bookingId), {
        kind: "snapshot",
        snapshot: { cancelCutoffMinutes: null, rescheduleCutoffMinutes: 0 },
      });

      assert.deepEqual(await readSnapshot(optedIn.bookingId), {
        kind: "snapshot",
        snapshot: { cancelCutoffMinutes: 0, rescheduleCutoffMinutes: 90 },
      });

      const snapshotApp = createApp(pool, {
        ...customerBookingPolicyRuntimeOptions(
          parseControlledBookingPolicyMode("enabled", true, false, "127.0.0.1"),
          { pool, verifier: sessions, enabled: true },
          undefined,
          undefined,
        ),
      });
      try {
        const snapshotPost = (path: string, payload: object, key: string) =>
          snapshotApp.inject({
            method: "POST",
            url: prefix + path,
            headers: {
              authorization: "Bearer " + token,
              "idempotency-key": key,
            },
            payload,
          });
        const capabilityPath = (id: string) =>
          prefix + "/staging-customer-bookings/" + id + "/capability";
        const capabilityOf = (id: string, accessToken: string | null = token) =>
          snapshotApp.inject({
            method: "GET",
            url: capabilityPath(id),
            ...(accessToken
              ? { headers: { authorization: "Bearer " + accessToken } }
              : {}),
          });
        const capRoute = "staging-customer-bookings/{bookingId}/capability";
        const expectCapability = async (
          id: string,
          cancellation: string,
          reschedule: string,
        ) => {
          const response = await capabilityOf(id);
          assertStagingBookingResponse(capRoute, "get", 200, response);
          assert.deepEqual(response.json(), { cancellation, reschedule });
        };
        await expectCapability(legacy.bookingId, "legacy", "legacy");
        await expectCapability(noRule.bookingId, "no-rule", "within-deadline");
        await expectCapability(
          expired.bookingId,
          "deadline-passed",
          "within-deadline",
        );
        assertStagingBookingResponse(
          capRoute,
          "get",
          401,
          await capabilityOf(legacy.bookingId, null),
        );
        const unknown = await capabilityOf(randomUUID());
        assertStagingBookingResponse(capRoute, "get", 404, unknown);
        assert.deepEqual(unknown.json(), { error: "BOOKING_NOT_FOUND" });
        assert.equal(
          (
            await app.inject({
              method: "GET",
              url: capabilityPath(legacy.bookingId),
              headers: { authorization: "Bearer " + token },
            })
          ).statusCode,
          404,
        );
        const body = { ...selection, startAt: date + "T10:00:00.000Z" };
        const createKey = randomUUID();
        const created = await snapshotPost(
          "/staging-customer-bookings",
          body,
          createKey,
        );
        assertStagingBookingResponse(
          "staging-customer-bookings",
          "post",
          201,
          created,
        );
        const id: string = created.json().bookingId;
        assert.deepEqual(await readSnapshot(id), {
          kind: "snapshot",
          snapshot: { cancelCutoffMinutes: 0, rescheduleCutoffMinutes: 0 },
        });
        await saveOwnerBookingPolicy(pool, verifiedOwner, {
          expectedRevision: 4,
          config: {
            customerCancelCutoffMinutes: 10080,
            customerRescheduleCutoffMinutes: 10080,
          },
        });
        assert.deepEqual(
          (
            await snapshotPost("/staging-customer-bookings", body, createKey)
          ).json(),
          created.json(),
        );
        await expectCapability(id, "within-deadline", "within-deadline");
        const movePath = "/staging-customer-reschedule/" + id;
        const moveBody = { newStartAt: date + "T11:15:00.000Z" };
        const snapshotSlots = (booking: string) =>
          snapshotApp.inject({
            method: "GET",
            url:
              prefix +
              "/staging-customer-reschedule/" +
              booking +
              "/slots?localDate=" +
              date,
            headers: { authorization: "Bearer " + token },
          });
        const allowedSlots = await snapshotSlots(id);
        assertStagingBookingResponse(moveSlotsRoute, "get", 200, allowedSlots);
        assert.ok(
          allowedSlots
            .json()
            .slots.some(
              (slot: { startAt: string }) =>
                slot.startAt === moveBody.newStartAt,
            ),
        );
        const deniedSlots = await snapshotSlots(legacy.bookingId);
        assert.equal(deniedSlots.statusCode, 409);
        assert.deepEqual(deniedSlots.json(), {
          error: "RESCHEDULE_POLICY_DENIED",
        });
        const moveKey = randomUUID();
        const moved = await snapshotPost(movePath, moveBody, moveKey);
        assertStagingBookingResponse(
          "staging-customer-reschedule/{bookingId}",
          "post",
          200,
          moved,
        );
        assert.equal(moved.json().startAt, moveBody.newStartAt);
        assert.deepEqual(
          (await snapshotPost(movePath, moveBody, moveKey)).json(),
          moved.json(),
        );
        const cancelPath = "/staging-customer-cancellation/" + id;
        const cancelKey = randomUUID();
        const cancelled = await snapshotPost(cancelPath, {}, cancelKey);
        assertStagingBookingResponse(
          "staging-customer-cancellation/{bookingId}",
          "post",
          200,
          cancelled,
        );
        assert.deepEqual(
          (await snapshotPost(cancelPath, {}, cancelKey)).json(),
          cancelled.json(),
        );
        assert.deepEqual(await readSnapshot(id), {
          kind: "snapshot",
          snapshot: { cancelCutoffMinutes: 0, rescheduleCutoffMinutes: 0 },
        });
        await expectCapability(id, "not-confirmed", "not-confirmed");
        const beforeHttpDenied = await ledger();
        for (const target of [legacy.bookingId, noRule.bookingId]) {
          const denied = await snapshotPost(
            "/staging-customer-cancellation/" + target,
            {},
            randomUUID(),
          );
          assert.deepEqual(denied.json(), {
            error: "CANCELLATION_POLICY_DENIED",
          });
          assert.equal(denied.statusCode, 409);
        }
        const deniedMove = await snapshotPost(
          "/staging-customer-reschedule/" + legacy.bookingId,
          moveBody,
          randomUUID(),
        );
        assert.equal(deniedMove.statusCode, 409);
        assert.deepEqual(deniedMove.json(), {
          error: "RESCHEDULE_POLICY_DENIED",
        });
        assert.deepEqual(await ledger(), beforeHttpDenied);
      } finally {
        await snapshotApp.close();
      }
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
