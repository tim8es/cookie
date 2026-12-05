import assert from "node:assert/strict";
import test from "node:test";
import type { VerifiedOwnerSession } from "./owner-auth";
import {
  BookingPolicyApiFailure,
  readOwnerBookingPolicy,
  saveOwnerBookingPolicy,
} from "./booking-policy-api";

const session: VerifiedOwnerSession = {
  tenantId: "11111111-1111-4111-8111-111111111111",
  accessToken: "cs_" + "B".repeat(43),
  expiresAtUnixSeconds: Math.floor(Date.now() / 1000) + 900,
};
const config = {
  customerCancelCutoffMinutes: null,
  customerRescheduleCutoffMinutes: 0,
};
const policy = { tenantId: session.tenantId, revision: 1, ...config };
const input = { expectedRevision: 0, config };
const reply =
  (body: unknown, status = 200): typeof fetch =>
  async () =>
    Response.json(body, { status });
const failure =
  (reason: BookingPolicyApiFailure["reason"]) => (error: unknown) =>
    error instanceof BookingPolicyApiFailure && error.reason === reason;

test("GET distinguishes unconfigured from stored null and zero; PUT sends both fields", async () => {
  assert.deepEqual(
    await readOwnerBookingPolicy(session, reply({ kind: "unconfigured" })),
    { kind: "unconfigured" },
  );
  const stored = { kind: "stored", policy };
  assert.deepEqual(
    await readOwnerBookingPolicy(session, reply(stored)),
    stored,
  );
  let calls = 0;
  const fetcher: typeof fetch = async (url, init) => {
    calls++;
    assert.equal(url, `/v1/organizations/${session.tenantId}/booking-policy`);
    assert.equal(init?.method, "PUT");
    assert.equal(init?.credentials, "omit");
    assert.equal(init?.cache, "no-store");
    assert.equal(
      new Headers(init?.headers).get("authorization"),
      "Bearer " + session.accessToken,
    );
    assert.deepEqual(JSON.parse(String(init?.body)), input);
    return Response.json(policy);
  };
  assert.deepEqual(
    await saveOwnerBookingPolicy(session, input, fetcher),
    policy,
  );
  assert.equal(calls, 1);
});

test("reject wrong tenant, revision, missing fields and mismatched PUT receipt", async () => {
  for (const bad of [
    { ...policy, tenantId: "foreign" },
    { ...policy, revision: 0 },
    { ...policy, revision: 1.5 },
    { ...policy, customerCancelCutoffMinutes: undefined },
  ]) {
    await assert.rejects(
      readOwnerBookingPolicy(session, reply({ kind: "stored", policy: bad })),
      failure("invalid-response"),
    );
    await assert.rejects(
      saveOwnerBookingPolicy(session, input, reply(bad)),
      failure("invalid-response"),
    );
  }
  await assert.rejects(
    saveOwnerBookingPolicy(session, input, reply({ ...policy, revision: 2 })),
    failure("invalid-response"),
  );
  await assert.rejects(
    saveOwnerBookingPolicy(
      session,
      input,
      reply({ ...policy, customerCancelCutoffMinutes: 0 }),
    ),
    failure("invalid-response"),
  );
});

test("401/403/409/offline never become unconfigured or saved", async () => {
  for (const [status, reason] of [
    [401, "unauthorized"],
    [403, "unauthorized"],
    [409, "stale-revision"],
    [503, "unavailable"],
  ] as const) {
    await assert.rejects(
      readOwnerBookingPolicy(session, reply({}, status)),
      failure(reason),
    );
    await assert.rejects(
      saveOwnerBookingPolicy(session, input, reply({}, status)),
      failure(reason),
    );
  }
  const offline: typeof fetch = async () => {
    throw Error("offline");
  };
  await assert.rejects(
    readOwnerBookingPolicy(session, offline),
    failure("unavailable"),
  );
  await assert.rejects(
    saveOwnerBookingPolicy(session, input, offline),
    failure("unavailable"),
  );
  const expired = { ...session, expiresAtUnixSeconds: 1 };
  await assert.rejects(
    readOwnerBookingPolicy(expired, offline),
    failure("unauthorized"),
  );
});
