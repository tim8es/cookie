import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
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
import { assertSchema } from "./staging-booking-contract.js";

type Schema = Parameters<typeof assertSchema>[0];
type PublicSchema = Schema & {
  properties?: Record<string, PublicSchema>;
  items?: PublicSchema;
  anyOf?: PublicSchema[];
};
interface WireResponse {
  headers: Record<string, { schema: Schema }>;
  content: { "application/json": { schema: PublicSchema } };
}
const spec = JSON.parse(
  readFileSync(
    resolve(
      process.cwd(),
      "packages/contracts/openapi/f1-public-booking-v1.json",
    ),
    "utf8",
  ),
) as {
  paths: Record<
    string,
    Record<string, { responses: Record<string, WireResponse> }>
  >;
};

function checkSchema(schema: PublicSchema, value: unknown): void {
  // The only union in this contract is the nullable owner publication.
  if (schema.anyOf) {
    assert.equal(schema.anyOf.length, 2);
    assert.deepEqual(schema.anyOf[1], { type: "null" });
    assertSchema(value === null ? schema.anyOf[1]! : schema.anyOf[0]!, value);
    return;
  }
  const { properties, items, ...rest } = schema;
  if (properties) {
    assertSchema(
      {
        ...rest,
        properties: Object.fromEntries(
          Object.keys(properties).map((name) => [name, {}]),
        ),
      },
      value,
    );
    const record = value as Record<string, unknown>;
    for (const [name, member] of Object.entries(properties)) {
      if (Object.hasOwn(record, name)) checkSchema(member, record[name]);
    }
  } else if (items) {
    assertSchema(rest, value);
    assert.ok(Array.isArray(value));
    for (const item of value) checkSchema(items, item);
  } else {
    assertSchema(rest, value);
  }
}

function checkResponse(
  path: string,
  method: string,
  status: number,
  response: {
    statusCode: number;
    headers: Record<string, unknown>;
    json(): unknown;
  },
): void {
  assert.equal(response.statusCode, status, path);
  const contract = spec.paths[path]?.[method]?.responses[String(status)];
  assert.ok(contract, "Missing response schema: " + path);
  checkSchema(contract.content["application/json"].schema, response.json());
  for (const [name, header] of Object.entries(contract.headers)) {
    assertSchema(header.schema, response.headers[name.toLowerCase()]);
  }
}

const BOT = "123456789:synthetic_public_contract_not_real";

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
  "public booking link success responses match the OpenAPI contract",
  { skip: !process.env.TEST_DATABASE_URL, timeout: 60000 },
  async () => {
    const pool = new Pool({
      connectionString: process.env.TEST_DATABASE_URL,
      application_name: "cookie-public-booking-contract",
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
      const signed = proof(19222001);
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

      const rawInitData = proof(19222002);
      await provisionStagingCustomer(pool, verifier, secret, {
        tenantId: tenant,
        rawInitData,
        consentConfirmed: true,
      });
      const token = await login(rawInitData);
      const ownerPath = "/v1/organizations/{tenantId}/booking-link";
      const linkUrl = prefix + "/booking-link";
      const ownerHeaders = { authorization: "Bearer " + ownerToken };
      const initial = await app.inject({
        method: "GET",
        url: linkUrl,
        headers: ownerHeaders,
      });
      checkResponse(ownerPath, "get", 200, initial);
      assert.deepEqual(initial.json(), { enabled: true, publication: null });
      const published = await post("/booking-link", ownerToken, {});
      checkResponse(ownerPath, "post", 201, published);
      const publicationId: string = published.json().publication.id;
      const link = { id: publicationId, path: "/book/" + publicationId };
      assert.deepEqual(published.json(), { publication: link });
      const state = await app.inject({
        method: "GET",
        url: linkUrl,
        headers: ownerHeaders,
      });
      checkResponse(ownerPath, "get", 200, state);
      assert.deepEqual(state.json(), { enabled: true, publication: link });

      const publicPath = "/v1/public/booking/{publicationId}";
      const publicUrl = "/v1/public/booking/" + publicationId;
      const catalog = await app.inject({ method: "GET", url: publicUrl });
      checkResponse(publicPath, "get", 200, catalog);
      assert.deepEqual(catalog.json(), {
        tenantId: tenant,
        catalog: {
          organizationName: "Synthetic contract studio",
          locationName: "Synthetic UTC branch",
          offers: [
            {
              staffId,
              staffName: "Synthetic contract staff",
              serviceId,
              serviceName: "Synthetic contract service",
              durationMinutes: 60,
              basePriceKopecks: "100000",
            },
          ],
        },
      });
      const slotsUrl =
        publicUrl +
        "/slots?" +
        new URLSearchParams({ staffId, serviceId, date }).toString();
      const slots = await app.inject({ method: "GET", url: slotsUrl });
      checkResponse(publicPath + "/slots", "get", 200, slots);
      const startAt = date + "T09:00:00.000Z";
      const endAt = date + "T10:00:00.000Z";
      assert.ok(
        slots
          .json()
          .some(
            (slot: { startAt: string; endAt: string }) =>
              slot.startAt === startAt && slot.endAt === endAt,
          ),
      );
      const created = await app.inject({
        method: "POST",
        url: publicUrl + "/book",
        headers: {
          authorization: "Bearer " + token,
          "idempotency-key": randomUUID(),
        },
        payload: { serviceId, staffId, startAt },
      });
      checkResponse(publicPath + "/book", "post", 201, created);
      const bookingId: string = created.json().bookingId;
      assert.deepEqual(created.json(), {
        bookingId,
        status: "Confirmed",
        startAt,
        endAt,
        occupiedUntil: date + "T10:15:00.000Z",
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
          occupied_until: new Date(date + "T10:15:00.000Z"),
          price: "100000",
        },
      ]);
      const revoked = await app.inject({
        method: "DELETE",
        url: linkUrl + "/" + publicationId,
        headers: { ...ownerHeaders, "idempotency-key": randomUUID() },
      });
      checkResponse(ownerPath + "/{publicationId}", "delete", 200, revoked);
      assert.deepEqual(revoked.json(), { revoked: true });
      const finalState = await app.inject({
        method: "GET",
        url: linkUrl,
        headers: ownerHeaders,
      });
      checkResponse(ownerPath, "get", 200, finalState);
      assert.deepEqual(finalState.json(), { enabled: true, publication: null });
      console.log(
        "PASS #22 public link six operations match OpenAPI success DTOs",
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
