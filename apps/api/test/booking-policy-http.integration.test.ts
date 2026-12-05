import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { test } from "node:test";
import { Pool } from "pg";

import { createTenantDraftService } from "../../../packages/domain-catalog/src/index.js";
import { provisionOwnerWorkspace } from "../../../packages/platform-identity/src/index.js";
import { runMigrations } from "../../../packages/platform-db/src/migrations.js";
import { createApp } from "../src/app.js";
import { registerOwnerBookingPolicyRoutes } from "../src/booking-policy-http.js";
import { withTenantPermission } from "../src/protected-tenant-transaction.js";

const databaseUrl = process.env.TEST_DATABASE_URL;

test(
  "opt-in owner booking policy GET/PUT contract",
  { skip: !databaseUrl },
  async () => {
    assert.ok(databaseUrl);
    const database = new URL(databaseUrl);
    assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(database.hostname));
    assert.equal(database.pathname, "/cookie_ci");
    const pool = new Pool({ connectionString: databaseUrl });
    const app = createApp(pool);
    const disabled = createApp(pool);
    try {
      await runMigrations(pool, resolve(process.cwd(), "db/migrations"));
      const identity = async () => {
        const id = randomUUID();
        await pool.query(
          "INSERT INTO cookie_identity.identities(id) VALUES($1::uuid)",
          [id],
        );
        return id;
      };
      const owner = async () => {
        const identityId = await identity();
        const { tenantId } = await provisionOwnerWorkspace(pool, {
          ownerIdentityId: identityId,
          organizationName: "Synthetic policy HTTP",
          locationName: "Synthetic branch",
          timeZone: "Europe/Moscow",
          idempotencyKey: randomUUID(),
        });
        return { identityId, tenantId };
      };
      const a = await owner();
      const b = await owner();
      const adminId = await identity();
      const roleId = randomUUID();
      await pool.query(
        "INSERT INTO cookie_identity.memberships(tenant_id,identity_id) VALUES($1,$2)",
        [a.tenantId, adminId],
      );
      await pool.query(
        `INSERT INTO cookie_identity.roles(tenant_id,id,base_type,display_name,permissions)
         VALUES($1,$2,'admin','Synthetic admin',ARRAY['organization.booking-policy.manage'])`,
        [a.tenantId, roleId],
      );
      await pool.query(
        "INSERT INTO cookie_identity.role_assignments(tenant_id,id,identity_id,role_id) VALUES($1,$2,$3,$4)",
        [a.tenantId, randomUUID(), adminId, roleId],
      );
      const sessions = new Map([
        ["owner-a", a],
        ["owner-b", b],
        ["admin-a", { tenantId: a.tenantId, identityId: adminId }],
      ]);
      registerOwnerBookingPolicyRoutes(app, {
        pool,
        verifier: {
          async verifyBearerToken(token) {
            const session = sessions.get(token);
            return session
              ? { ...session, expiresAtUnixSeconds: Date.now() / 1000 + 120 }
              : null;
          },
        },
      });
      const path = (tenantId: string) =>
        `/v1/organizations/${tenantId}/booking-policy`;
      const url = path(a.tenantId);
      const headers = { authorization: "Bearer owner-a" };
      const input = {
        expectedRevision: 0,
        config: {
          customerCancelCutoffMinutes: null,
          customerRescheduleCutoffMinutes: 0,
        },
      };
      const expect = async (
        method: "GET" | "PUT",
        status: number,
        options: {
          url?: string;
          headers?: Record<string, string>;
          payload?: object | string;
        } = {},
      ) => {
        const response = await app.inject({ method, url, headers, ...options });
        assert.equal(response.statusCode, status, response.body);
        assert.equal(response.headers["cache-control"], "no-store");
        assert.equal(response.headers.vary, "Authorization");
        return response.json();
      };
      assert.equal(
        (await disabled.inject({ method: "GET", url })).statusCode,
        404,
      );
      assert.equal(
        (await disabled.inject({ method: "PUT", url, payload: input }))
          .statusCode,
        404,
      );
      await expect("GET", 401, { headers: {} });
      await expect("PUT", 401, { headers: {}, payload: input });
      for (const authorization of ["Bearer owner-b", "Bearer admin-a"]) {
        await expect("GET", 403, { headers: { authorization } });
        await expect("PUT", 403, {
          headers: { authorization },
          payload: input,
        });
      }
      assert.deepEqual(await expect("GET", 200), { kind: "unconfigured" });
      await expect("GET", 400, { url: url + "?tenantId=other" });
      await expect("PUT", 400, { url: url + "?extra=1", payload: input });
      for (const payload of [
        { ...input, tenantId: b.tenantId },
        { ...input, actor: a },
        { ...input, config: {} },
        { ...input, expectedRevision: "0" },
        {
          ...input,
          config: { ...input.config, customerCancelCutoffMinutes: -1 },
        },
      ]) {
        await expect("PUT", 400, { payload });
      }
      await expect("PUT", 400, {
        headers: { ...headers, "content-type": "application/json" },
        payload: "{",
      });
      const saved = { tenantId: a.tenantId, revision: 1, ...input.config };
      assert.deepEqual(await expect("PUT", 200, { payload: input }), saved);
      assert.deepEqual(await expect("PUT", 409, { payload: input }), {
        error: "stale-revision",
      });
      const updated = {
        expectedRevision: 1,
        config: {
          customerCancelCutoffMinutes: 0,
          customerRescheduleCutoffMinutes: null,
        },
      };
      const latest = { tenantId: a.tenantId, revision: 2, ...updated.config };
      assert.deepEqual(await expect("PUT", 200, { payload: updated }), latest);
      assert.deepEqual(await expect("GET", 200), {
        kind: "stored",
        policy: latest,
      });
      assert.deepEqual(
        await expect("GET", 200, {
          url: path(b.tenantId),
          headers: { authorization: "Bearer owner-b" },
        }),
        { kind: "unconfigured" },
      );
      const createService = async (owner: typeof a) => {
        const actor = { ...owner, correlationId: randomUUID() };
        const result = await withTenantPermission(
          pool,
          actor,
          "catalog.service.create",
          (client) =>
            createTenantDraftService(
              client,
              actor.tenantId,
              actor.identityId,
              randomUUID(),
              {
                displayName: "Synthetic policy service",
                durationMinutes: 60,
                basePriceKopecks: 10000,
                postServiceBufferMinutes: 0,
              },
            ),
        );
        return result.service.id;
      };
      const serviceId = await createService(a);
      const foreignId = await createService(b);
      const servicePath = (id: string) =>
        `/v1/organizations/${a.tenantId}/services/${id}/booking-policy`;
      const overrideUrl = servicePath(serviceId);
      const overrideInput = { ...input, expectedTenantRevision: 2 };
      assert.equal(
        (await disabled.inject({ method: "GET", url: overrideUrl })).statusCode,
        404,
      );
      assert.equal(
        (
          await disabled.inject({
            method: "PUT",
            url: overrideUrl,
            payload: overrideInput,
          })
        ).statusCode,
        404,
      );
      for (const method of ["GET", "PUT"] as const) {
        const body = method === "PUT" ? { payload: overrideInput } : {};
        await expect(method, 401, { url: overrideUrl, headers: {}, ...body });
        for (const authorization of ["Bearer owner-b", "Bearer admin-a"]) {
          await expect(method, 403, {
            url: overrideUrl,
            headers: { authorization },
            ...body,
          });
        }
        for (const id of [foreignId, randomUUID()]) {
          assert.deepEqual(
            await expect(method, 404, { url: servicePath(id), ...body }),
            { error: "not-found" },
          );
        }
      }
      assert.deepEqual(await expect("GET", 200, { url: overrideUrl }), {
        kind: "unconfigured",
      });
      for (const payload of [
        input,
        { ...overrideInput, expectedTenantRevision: 0 },
        { ...overrideInput, expectedRevision: -1 },
        { ...overrideInput, serviceId: foreignId },
        { ...overrideInput, config: {} },
      ]) {
        await expect("PUT", 400, { url: overrideUrl, payload });
      }
      const staleBase = { ...overrideInput, expectedTenantRevision: 1 };
      await expect("PUT", 409, { url: overrideUrl, payload: staleBase });
      const override = {
        tenantId: a.tenantId,
        serviceId,
        revision: 1,
        tenantPolicyRevision: 2,
        ...input.config,
      };
      assert.deepEqual(
        await expect("PUT", 200, { url: overrideUrl, payload: overrideInput }),
        override,
      );
      await expect("PUT", 409, { url: overrideUrl, payload: overrideInput });
      const revisedOverride = {
        ...overrideInput,
        expectedRevision: 1,
        config: updated.config,
      };
      const savedOverride = { ...override, revision: 2, ...updated.config };
      assert.deepEqual(
        await expect("PUT", 200, {
          url: overrideUrl,
          payload: revisedOverride,
        }),
        savedOverride,
      );
      assert.deepEqual(await expect("GET", 200, { url: overrideUrl }), {
        kind: "stored",
        override: savedOverride,
      });
      assert.deepEqual(await expect("GET", 200), {
        kind: "stored",
        policy: latest,
      });
      await pool.query(
        "UPDATE cookie_identity.roles SET permissions=array_remove(permissions,'organization.booking-policy.manage') WHERE tenant_id=$1 AND base_type='owner'",
        [a.tenantId],
      );
      await expect("GET", 403);
      await expect("PUT", 403, {
        payload: { ...updated, expectedRevision: 2 },
      });
      await expect("GET", 403, { url: overrideUrl });
      await expect("PUT", 403, {
        url: overrideUrl,
        payload: { ...revisedOverride, expectedRevision: 2 },
      });
      const overrideAudit = await pool.query(
        "SELECT count(*)::int AS count FROM cookie_tenancy.service_booking_policy_override_audit WHERE tenant_id=$1 AND service_id=$2",
        [a.tenantId, serviceId],
      );
      assert.equal(overrideAudit.rows[0]?.count, 2);
      const audit = await pool.query(
        "SELECT count(*)::int AS count FROM cookie_tenancy.booking_policy_audit WHERE tenant_id=$1",
        [a.tenantId],
      );
      assert.equal(audit.rows[0]?.count, 2);
    } finally {
      await app.close();
      await disabled.close();
      await pool.end();
    }
  },
);
