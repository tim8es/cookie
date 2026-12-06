import assert from "node:assert/strict";
import test from "node:test";
import type { VerifiedOwnerSession } from "./owner-auth";
import {
  createServicePolicyPanel,
  initialPolicyPanelState,
  type PolicyPanelState,
} from "./owner-service-booking-policy-panel";

const session: VerifiedOwnerSession = {
  tenantId: "11111111-1111-4111-8111-111111111111",
  accessToken: "cs_" + "B".repeat(43),
  expiresAtUnixSeconds: Date.now() / 1000 + 900,
};
const serviceId = "22222222-2222-4222-8222-222222222222";
const inherited = {
  customerCancelCutoffMinutes: null,
  customerRescheduleCutoffMinutes: 0,
};
const basePath = `/v1/organizations/${session.tenantId}/booking-policy`;
const servicePath = `/v1/organizations/${session.tenantId}/services/${serviceId}/booking-policy`;

test("explicit reload, separate CAS revisions, inherited null and explicit zero, conflict recovery", async () => {
  let view: PolicyPanelState = initialPolicyPanelState;
  let base = {
    tenantId: session.tenantId,
    revision: 1,
    customerCancelCutoffMinutes: 60,
    customerRescheduleCutoffMinutes: 30,
  };
  let override: import("./service-booking-policy-api").ServiceBookingOverride =
    {
      tenantId: session.tenantId,
      serviceId,
      revision: 0,
      tenantPolicyRevision: 1,
      ...inherited,
    };
  let gets = 0,
    puts = 0;
  const commands: unknown[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    assert.equal(
      new Headers(init?.headers).get("authorization"),
      "Bearer " + session.accessToken,
    );
    assert.ok(url === basePath || url === servicePath);
    if (init?.method === "GET") {
      gets++;
      return Response.json(
        url === basePath
          ? { kind: "stored", policy: base }
          : override.revision
            ? { kind: "stored", override }
            : { kind: "unconfigured" },
      );
    }
    assert.equal(init?.method, "PUT");
    puts++;
    const command = JSON.parse(String(init?.body));
    commands.push(command);
    if (url === basePath) {
      if (command.expectedRevision !== base.revision)
        return Response.json({ error: "stale-revision" }, { status: 409 });
      base = { ...base, ...command.config, revision: base.revision + 1 };
      return Response.json(base);
    }
    if (
      command.expectedRevision !== override.revision ||
      command.expectedTenantRevision !== base.revision
    )
      return Response.json({ error: "stale-revision" }, { status: 409 });
    override = {
      ...override,
      ...command.config,
      revision: override.revision + 1,
      tenantPolicyRevision: base.revision,
    };
    return Response.json(override);
  };
  const panel = createServicePolicyPanel(
    session,
    serviceId,
    fetcher,
    () => true,
    (next) => {
      view = next;
    },
  );
  const current = () => {
    assert.ok(view.snapshot);
    return view.snapshot;
  };
  assert.equal(gets, 0);
  await panel.reload();
  assert.equal(gets, 2);
  await panel.saveService(current(), inherited);
  assert.deepEqual(commands[0], {
    expectedTenantRevision: 1,
    expectedRevision: 0,
    config: inherited,
  });
  await panel.reload();
  assert.equal(gets, 4);
  assert.deepEqual(current().service, { kind: "stored", override });
  const old = current();
  await panel.saveBase(old, {
    expectedRevision: 1,
    config: {
      customerCancelCutoffMinutes: 120,
      customerRescheduleCutoffMinutes: 30,
    },
  });
  assert.equal(base.revision, 2);
  assert.equal(override.tenantPolicyRevision, 1);
  assert.equal(override.customerCancelCutoffMinutes, null);
  assert.deepEqual(current().base, { kind: "stored", policy: base });
  await panel.saveService(old, inherited); // stale UI callback cannot rebase
  assert.equal(puts, 2);
  await panel.saveService(current(), inherited);
  assert.deepEqual(commands[2], {
    expectedTenantRevision: 2,
    expectedRevision: 1,
    config: inherited,
  });
  const stale = current();
  override = { ...override, revision: 3, customerRescheduleCutoffMinutes: 15 };
  await panel.saveService(stale, inherited);
  assert.equal(view.phase, "blocked");
  assert.equal(view.snapshot, null);
  await panel.saveService(stale, inherited);
  assert.equal(puts, 4);
  assert.equal(override.customerRescheduleCutoffMinutes, 15);
  await panel.reload();
  assert.deepEqual(current().service, { kind: "stored", override });
  base = { ...base, revision: 3 }; // another window updates base
  await panel.saveService(current(), inherited);
  assert.equal(view.phase, "blocked");
  assert.equal(puts, 5);
  assert.equal(override.revision, 3);
});

test("closing a scope during reload prevents further reads and stale state", async () => {
  let calls = 0,
    updates = 0;
  let release!: (response: Response) => void;
  const fetcher: typeof fetch = async () => {
    calls++;
    return new Promise((resolve) => {
      release = resolve;
    });
  };
  const panel = createServicePolicyPanel(
    session,
    serviceId,
    fetcher,
    () => true,
    () => {
      updates++;
    },
  );
  const pending = panel.reload();
  panel.close();
  release(Response.json({ kind: "unconfigured" }));
  await pending;
  assert.equal(calls, 1);
  assert.equal(updates, 1);
});
