import assert from "node:assert/strict";
import test from "node:test";
import type { VerifiedOwnerSession } from "./owner-auth";
import {
  readOwnerServiceBookingOverride,
  saveOwnerServiceBookingOverride,
  ServiceBookingPolicyApiFailure,
} from "./service-booking-policy-api";

const session: VerifiedOwnerSession = {
  tenantId: "11111111-1111-4111-8111-111111111111",
  accessToken: "cs_" + "B".repeat(43),
  expiresAtUnixSeconds: Date.now() / 1000 + 900,
};
const serviceId = "22222222-2222-4222-8222-222222222222";
const config = {
  customerCancelCutoffMinutes: null,
  customerRescheduleCutoffMinutes: 0,
};
const input = { expectedTenantRevision: 2, expectedRevision: 0, config };
const saved = {
  tenantId: session.tenantId,
  serviceId,
  revision: 1,
  tenantPolicyRevision: 2,
  ...config,
};
const path = `/v1/organizations/${session.tenantId}/services/${serviceId}/booking-policy`;
const reply =
  (body: unknown, status = 200): typeof fetch =>
  async () =>
    Response.json(body, { status });
const failure =
  (reason: ServiceBookingPolicyApiFailure["reason"]) => (error: unknown) =>
    error instanceof ServiceBookingPolicyApiFailure && error.reason === reason;
const read = (fetcher: typeof fetch) =>
  readOwnerServiceBookingOverride(session, serviceId, fetcher);
const save = (fetcher: typeof fetch) =>
  saveOwnerServiceBookingOverride(session, serviceId, input, fetcher);

test("GET and PUT preserve null and zero and use exact owner transport", async () => {
  const calls: RequestInit[] = [];
  const transport: typeof fetch = async (url, init) => {
    calls.push(init!);
    assert.equal(url, path);
    assert.equal(init?.credentials, "omit");
    assert.equal(init?.cache, "no-store");
    assert.equal(init?.redirect, "error");
    assert.equal(init?.referrerPolicy, "no-referrer");
    assert.equal(
      new Headers(init?.headers).get("authorization"),
      "Bearer " + session.accessToken,
    );
    if (init?.method === "GET")
      return Response.json({ kind: "stored", override: saved });
    assert.equal(init?.method, "PUT");
    assert.equal(
      new Headers(init?.headers).get("content-type"),
      "application/json",
    );
    assert.deepEqual(JSON.parse(String(init?.body)), input);
    return Response.json(saved);
  };
  assert.deepEqual(await read(reply({ kind: "unconfigured" })), {
    kind: "unconfigured",
  });
  assert.deepEqual(await read(transport), { kind: "stored", override: saved });
  assert.deepEqual(await save(transport), saved);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.body, undefined);
  const update = {
    expectedTenantRevision: 3,
    expectedRevision: 1,
    config: {
      customerCancelCutoffMinutes: 0,
      customerRescheduleCutoffMinutes: null,
    },
  };
  const updated = {
    ...saved,
    revision: 2,
    tenantPolicyRevision: 3,
    ...update.config,
  };
  assert.deepEqual(
    await saveOwnerServiceBookingOverride(
      session,
      serviceId,
      update,
      reply(updated),
    ),
    updated,
  );
});

test("reject wrong scope, invalid revisions, and mismatched receipts", async () => {
  for (const bad of [
    { ...saved, tenantId: "foreign" },
    { ...saved, serviceId: session.tenantId },
    { ...saved, revision: 0 },
    { ...saved, revision: 1.5 },
    { ...saved, tenantPolicyRevision: 0 },
    { ...saved, customerCancelCutoffMinutes: undefined },
    { ...saved, customerRescheduleCutoffMinutes: -1 },
  ]) {
    await assert.rejects(
      read(reply({ kind: "stored", override: bad })),
      failure("invalid-response"),
    );
    await assert.rejects(save(reply(bad)), failure("invalid-response"));
  }
  for (const bad of [
    { ...saved, revision: 2 },
    { ...saved, tenantPolicyRevision: 1 },
    { ...saved, customerCancelCutoffMinutes: 0 },
  ])
    await assert.rejects(save(reply(bad)), failure("invalid-response"));
  // The persisted base revision is historical: GET must not reject an older valid one.
  const historical = { ...saved, tenantPolicyRevision: 1 };
  assert.deepEqual(
    await read(reply({ kind: "stored", override: historical })),
    { kind: "stored", override: historical },
  );
  await assert.rejects(
    read(reply({ kind: "stored", policy: saved })),
    failure("invalid-response"),
  );
  await assert.rejects(
    save(async () => new Response("not json")),
    failure("invalid-response"),
  );
});

test("invalid scope, revision or configuration sends no request", async () => {
  let calls = 0;
  const transport: typeof fetch = async () => {
    calls++;
    return Response.json(saved);
  };
  await assert.rejects(
    readOwnerServiceBookingOverride(session, "../invalid", transport),
    failure("invalid-request"),
  );
  await assert.rejects(
    readOwnerServiceBookingOverride(
      { ...session, tenantId: "bad" },
      serviceId,
      transport,
    ),
    failure("unauthorized"),
  );
  await assert.rejects(
    readOwnerServiceBookingOverride(
      { ...session, expiresAtUnixSeconds: 1 },
      serviceId,
      transport,
    ),
    failure("unauthorized"),
  );
  for (const bad of [
    { ...input, expectedTenantRevision: 0 },
    { ...input, expectedRevision: -1 },
    {
      ...input,
      config: { ...config, customerRescheduleCutoffMinutes: 2147483648 },
    },
  ])
    await assert.rejects(
      saveOwnerServiceBookingOverride(session, serviceId, bad, transport),
      failure("invalid-request"),
    );
  assert.equal(calls, 0);
});

test("HTTP failures and offline do not become success or unconfigured", async () => {
  for (const [status, body, reason] of [
    [401, {}, "unauthorized"],
    [403, {}, "unauthorized"],
    [409, { error: "stale-revision" }, "stale-revision"],
    [400, {}, "invalid-request"],
    [404, { error: "not-found" }, "not-found"],
    [404, { message: "Route not found" }, "unavailable"],
    [503, {}, "unavailable"],
  ] as const) {
    await assert.rejects(read(reply(body, status)), failure(reason));
    await assert.rejects(save(reply(body, status)), failure(reason));
  }
  let calls = 0;
  const offline: typeof fetch = async () => {
    calls++;
    throw Error("offline");
  };
  await assert.rejects(read(offline), failure("unavailable"));
  await assert.rejects(save(offline), failure("unavailable"));
  assert.equal(calls, 2);
});
