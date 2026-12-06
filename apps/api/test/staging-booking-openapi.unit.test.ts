import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import type { Pool } from "pg";

import { createApp } from "../src/app.js";
import { assertSchema } from "./staging-booking-contract.js";

interface HandlerResponse {
  headers: Record<string, { schema: { const: string } }>;
  content: {
    "application/json": {
      schema: Parameters<typeof assertSchema>[0];
    };
  };
}
interface Operation {
  operationId: string;
  responses: Record<string, HandlerResponse>;
}
const contractPath = "packages/contracts/openapi/f1-staging-customer-v1.json";
const spec = JSON.parse(
  readFileSync(resolve(process.cwd(), contractPath), "utf8"),
) as { paths: Record<string, Partial<Record<"get" | "post", Operation>>> };

const tenant = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const foreign = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const identity = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const booking = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const bearer = "cs_" + "a".repeat(43);
const authorization = "Bearer " + bearer;
const key = "contract-test-key-001";
const prefix = "/v1/organizations/{tenantId}/";
const uuidFields = {
  locationId: booking,
  staffId: booking,
  serviceId: booking,
};

const cases = [
  { route: "staging-customer-offers", method: "GET", group: "read" },
  { route: "staging-customer-slots", method: "GET", group: "read" },
  {
    route: "staging-customer-bookings/capability",
    method: "GET",
    group: "create",
  },
  { route: "staging-customer-bookings", method: "POST", group: "create" },
  {
    route: "staging-customer-bookings/receipt",
    method: "GET",
    group: "create",
  },
  { route: "staging-customer-history", method: "GET", group: "read" },
  {
    route: "staging-customer-bookings/{bookingId}/capability",
    method: "GET",
    group: "snapshot",
  },
  {
    route: "staging-customer-cancellation/capability",
    method: "GET",
    group: "cancel",
  },
  {
    route: "staging-customer-cancellation/{bookingId}",
    method: "POST",
    group: "cancel",
  },
  {
    route: "staging-customer-reschedule/capability",
    method: "GET",
    group: "reschedule",
  },
  {
    route: "staging-customer-reschedule/{bookingId}",
    method: "POST",
    group: "reschedule",
  },
  {
    route: "staging-customer-reschedule/{bookingId}/slots",
    method: "GET",
    group: "reschedule-slots",
  },
] as const;

type RouteCase = (typeof cases)[number];

function operation(item: RouteCase): Operation {
  const method = item.method === "GET" ? "get" : "post";
  const op = spec.paths[prefix + item.route]?.[method];
  assert.ok(op);
  return op;
}

function url(item: RouteCase, tenantId = tenant): string {
  const path = (prefix + item.route)
    .replace("{tenantId}", tenantId)
    .replace("{bookingId}", booking);
  if (item.route === "staging-customer-reschedule/{bookingId}/slots")
    return path + "?localDate=2027-05-01";
  if (item.route !== "staging-customer-slots") return path;
  const query = new URLSearchParams({ ...uuidFields, localDate: "2027-05-01" });
  return path + "?" + query.toString();
}

function payload(item: RouteCase): object | undefined {
  if (item.method === "GET") return undefined;
  if (item.group === "create")
    return { ...uuidFields, startAt: "2027-05-01T10:00:00.000Z" };
  if (item.group === "reschedule")
    return { newStartAt: "2027-05-01T12:00:00.000Z" };
  return {};
}

test("customer Booking routes are opt-in and fail closed", async () => {
  let databaseCalls = 0;
  const pool = {
    async connect() {
      databaseCalls++;
      throw new Error("private-test-database-error");
    },
    async query() {
      databaseCalls++;
      throw new Error("private-test-database-error");
    },
  } as unknown as Pool;
  const verifier = {
    async verifyBearerToken(token: string) {
      if (token !== bearer) return null;
      return {
        identityId: identity,
        tenantId: tenant,
        expiresAtUnixSeconds: Math.floor(Date.now() / 1000) + 60,
        opaqueSessionAuthority: {
          tokenSha256: createHash("sha256").update(bearer).digest("hex"),
          issuer: "test",
          audience: "test",
        },
      };
    },
  };
  const dependencies = { pool, verifier, enabled: true };
  const legacyApp = createApp(pool, {
    stagingPublicationRoutes: dependencies,
    stagingCustomerBookingRoutes: dependencies,
    stagingCustomerCancellationRoutes: { ...dependencies, cutoffMinutes: 0 },
    stagingCustomerRescheduleRoutes: { ...dependencies, cutoffMinutes: 0 },
  });
  const disabled = createApp(pool);
  const snapshotApp = createApp(pool, {
    stagingCustomerBookingRoutes: { ...dependencies, policySnapshot: true },
  });
  try {
    assert.deepEqual(
      Object.keys(spec.paths).sort(),
      cases.map((item) => prefix + item.route).sort(),
    );
    for (const item of cases) {
      const op = operation(item);
      const input = {
        method: item.method,
        url: url(item),
        payload: payload(item),
      };
      const unmounted = await disabled.inject(input);
      assert.equal(unmounted.statusCode, 404, op.operationId);
      const app = item.group === "snapshot" ? snapshotApp : legacyApp;
      if (item.group === "snapshot") {
        assert.equal((await legacyApp.inject(input)).statusCode, 404);
      }
      const beforeDenials = databaseCalls;
      const check = (
        status: number,
        error: string,
        response: {
          statusCode: number;
          headers: Record<string, unknown>;
          json(): unknown;
        },
      ) => {
        assert.equal(response.statusCode, status, op.operationId);
        const contract = op.responses[String(status)];
        assert.ok(contract);
        const schema = contract.content["application/json"].schema;
        assertSchema(schema, response.json());
        assert.deepEqual(response.json(), { error });
        for (const [name, header] of Object.entries(contract.headers)) {
          const actual = response.headers[name.toLowerCase()];
          assert.equal(actual, header.schema.const);
        }
      };
      check(401, "unauthorized", await app.inject(input));
      check(
        403,
        "forbidden",
        await app.inject({
          ...input,
          url: url(item, foreign),
          headers: { authorization, "idempotency-key": key },
        }),
      );
      const hasInvalidRequest = Object.hasOwn(op.responses, "400");
      if (hasInvalidRequest) {
        const separator = input.url.includes("?") ? "&" : "?";
        const invalid = await app.inject({
          ...input,
          url: input.url + separator + "unexpected=1",
          headers: { authorization, "idempotency-key": key },
        });
        check(400, "invalid-request", invalid);
      }
      assert.equal(databaseCalls, beforeDenials, op.operationId);
      const before = databaseCalls;
      check(
        503,
        "unavailable",
        await app.inject({
          ...input,
          headers: { authorization, "idempotency-key": key },
        }),
      );
      assert.ok(databaseCalls > before, op.operationId);
    }
  } finally {
    await legacyApp.close();
    await snapshotApp.close();
    await disabled.close();
  }
});
test("staging schema assertions reject incompatible response shapes", () => {
  const schema = {
    type: "object",
    additionalProperties: false,
    required: ["bookingId", "status"],
    properties: {
      bookingId: { $ref: "#/components/schemas/Uuid" },
      status: { const: "Confirmed" },
    },
  };
  const good = { bookingId: booking, status: "Confirmed" };
  assert.doesNotThrow(() => assertSchema(schema, good));
  for (const invalid of [
    { bookingId: booking },
    { ...good, customerId: identity },
    { ...good, bookingId: "invalid" },
    { ...good, status: "Pending" },
  ]) {
    assert.throws(() => assertSchema(schema, invalid));
  }
  assert.throws(() =>
    assertSchema({ type: "string", format: "date-time" }, "2027-02-30"),
  );
});
