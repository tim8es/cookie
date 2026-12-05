import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { test } from "node:test";

import { Pool } from "pg";
import { createTenantDraftService } from "../../../packages/domain-catalog/src/index.js";
import {
  BookingPolicyRevisionConflict,
  BookingPolicyServiceNotFound,
  saveServiceBookingOverride,
} from "../../../packages/domain-tenancy/src/index.js";
import {
  AuthorizationDeniedError,
  provisionOwnerWorkspace,
  type TrustedActor,
} from "../../../packages/platform-identity/src/index.js";
import { runMigrations } from "../../../packages/platform-db/src/migrations.js";
import { resolveBookingPolicySnapshot } from "../../../packages/domain-tenancy/src/service-booking-policy.js";
import { withTenantPermission } from "../src/protected-tenant-transaction.js";
import {
  readOwnerBookingPolicy,
  readOwnerServiceBookingOverride,
  saveOwnerBookingPolicy,
  saveOwnerServiceBookingOverride,
} from "../src/booking-policy-config.js";

const permission = "organization.booking-policy.manage";
const databaseUrl = process.env.TEST_DATABASE_URL;
const config = (cancel: number | null, move: number | null) => ({
  customerCancelCutoffMinutes: cancel,
  customerRescheduleCutoffMinutes: move,
});
const input = (
  base: number,
  revision: number,
  cancel: number | null,
  move: number | null,
) => ({
  expectedTenantRevision: base,
  expectedRevision: revision,
  config: config(cancel, move),
});

test(
  "service overrides: catalog scope, independent inheritance, revisions and audit",
  { skip: !databaseUrl },
  async () => {
    assert.ok(databaseUrl);
    const url = new URL(databaseUrl);
    assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
    assert.equal(url.pathname, "/cookie_ci");
    const pool = new Pool({ connectionString: databaseUrl, max: 4 });
    try {
      await runMigrations(pool, resolve(process.cwd(), "db/migrations"));
      const owner = async (): Promise<TrustedActor> => {
        const identityId = randomUUID();
        await pool.query(
          "INSERT INTO cookie_identity.identities(id) VALUES($1::uuid)",
          [identityId],
        );
        const workspace = await provisionOwnerWorkspace(pool, {
          ownerIdentityId: identityId,
          organizationName: "Synthetic override studio",
          locationName: "Synthetic branch",
          timeZone: "Europe/Moscow",
          idempotencyKey: randomUUID(),
        });
        return {
          identityId,
          tenantId: workspace.tenantId,
          correlationId: randomUUID(),
        };
      };
      const service = async (actor: TrustedActor) => {
        const receipt = await withTenantPermission(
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
                displayName: "Synthetic service",
                durationMinutes: 60,
                basePriceKopecks: 10000,
                postServiceBufferMinutes: 0,
              },
            ),
        );
        return receipt.service.id;
      };
      const a = await owner();
      const b = await owner();
      const s1 = await service(a);
      const s2 = await service(a);
      const foreign = await service(b);
      const effective = (actor: TrustedActor, serviceId: string) =>
        withTenantPermission(pool, actor, permission, (client) =>
          resolveBookingPolicySnapshot(client, {
            tenantId: actor.tenantId,
            serviceId,
          }),
        );
      assert.deepEqual(await effective(a, s1), {
        cancelCutoffMinutes: null,
        rescheduleCutoffMinutes: null,
      });
      const audit = async (actor: TrustedActor, id: string) =>
        (
          await pool.query(
            `SELECT revision::text,tenant_policy_revision::text,customer_cancel_cutoff_minutes,
              customer_reschedule_cutoff_minutes,actor_identity_id::text,correlation_id
       FROM cookie_tenancy.service_booking_policy_override_audit
       WHERE tenant_id=$1::uuid AND service_id=$2::uuid ORDER BY revision`,
            [actor.tenantId, id],
          )
        ).rows;
      const read = (id: string) => readOwnerServiceBookingOverride(pool, a, id);
      const save = (id: string, raw: unknown) =>
        saveOwnerServiceBookingOverride(pool, a, id, raw);
      assert.deepEqual(await read(s1), { kind: "unconfigured" });
      await assert.rejects(
        save(s1, input(1, 0, 0, null)),
        BookingPolicyRevisionConflict,
      );
      assert.deepEqual(await readOwnerBookingPolicy(pool, a), {
        kind: "unconfigured",
      });
      assert.deepEqual(await audit(a, s1), []);
      const base = await saveOwnerBookingPolicy(pool, a, {
        expectedRevision: 0,
        config: config(null, null),
      });
      const otherBase = await saveOwnerBookingPolicy(pool, b, {
        expectedRevision: 0,
        config: config(9, 10),
      });
      const first = await save(s1, input(1, 0, 0, null));
      const second = await save(s2, input(1, 0, null, 45));
      assert.deepEqual(first, {
        tenantId: a.tenantId,
        serviceId: s1,
        revision: 1,
        tenantPolicyRevision: 1,
        ...config(0, null),
      });
      assert.deepEqual(second, {
        tenantId: a.tenantId,
        serviceId: s2,
        revision: 1,
        tenantPolicyRevision: 1,
        ...config(null, 45),
      });
      const other = await saveOwnerServiceBookingOverride(
        pool,
        b,
        foreign,
        input(1, 0, 20, 30),
      );
      assert.deepEqual(await readOwnerBookingPolicy(pool, a), {
        kind: "stored",
        policy: base,
      });
      assert.deepEqual(await readOwnerBookingPolicy(pool, b), {
        kind: "stored",
        policy: otherBase,
      });
      for (const id of [foreign, randomUUID()]) {
        await assert.rejects(read(id), BookingPolicyServiceNotFound);
        await assert.rejects(
          save(id, input(1, 0, 0, 0)),
          BookingPolicyServiceNotFound,
        );
      }
      // A genuine owner of B cannot read A's service through B's context.
      await assert.rejects(
        readOwnerServiceBookingOverride(pool, b, s1),
        BookingPolicyServiceNotFound,
      );
      const updatedBase = await saveOwnerBookingPolicy(pool, a, {
        expectedRevision: 1,
        config: config(90, 120),
      });
      assert.deepEqual(await read(s1), { kind: "stored", override: first });
      await assert.rejects(
        save(s1, input(1, 1, null, null)),
        BookingPolicyRevisionConflict,
      );
      // Stored overrides inherit each operation from the current base,
      // even when their recorded base revision is older.
      assert.deepEqual(await effective(a, s1), {
        cancelCutoffMinutes: 0,
        rescheduleCutoffMinutes: 120,
      });
      assert.deepEqual(await effective(a, s2), {
        cancelCutoffMinutes: 90,
        rescheduleCutoffMinutes: 45,
      });
      const plain = await service(a);
      assert.deepEqual(await effective(a, plain), {
        cancelCutoffMinutes: 90,
        rescheduleCutoffMinutes: 120,
      });
      assert.deepEqual(await effective(b, foreign), {
        cancelCutoffMinutes: 20,
        rescheduleCutoffMinutes: 30,
      });
      for (const id of [foreign, randomUUID()]) {
        await assert.rejects(effective(a, id), BookingPolicyServiceNotFound);
      }
      const cleared = await save(s1, input(2, 1, null, null));
      assert.deepEqual(await effective(a, s1), {
        cancelCutoffMinutes: 90,
        rescheduleCutoffMinutes: 120,
      });
      assert.deepEqual(cleared, {
        ...first,
        revision: 2,
        tenantPolicyRevision: 2,
        ...config(null, null),
      });
      await assert.rejects(
        save(s1, input(2, 1, 5, 6)),
        BookingPolicyRevisionConflict,
      );
      const race = await Promise.allSettled([
        save(s1, input(2, 2, 15, null)),
        save(s1, input(2, 2, null, 25)),
      ]);
      assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
      const rejected = race.find((r) => r.status === "rejected");
      assert.ok(rejected?.reason instanceof BookingPolicyRevisionConflict);
      const state = await read(s1);
      assert.equal(state.kind, "stored");
      if (state.kind !== "stored") throw new Error("Missing override");
      assert.equal(state.override.revision, 3);
      const before = await audit(a, s1);
      assert.deepEqual(
        before,
        [first, cleared, state.override].map((entry) => ({
          revision: String(entry.revision),
          tenant_policy_revision: String(entry.tenantPolicyRevision),
          customer_cancel_cutoff_minutes: entry.customerCancelCutoffMinutes,
          customer_reschedule_cutoff_minutes:
            entry.customerRescheduleCutoffMinutes,
          actor_identity_id: a.identityId,
          correlation_id: a.correlationId,
        })),
      );
      const abort = new Error("synthetic rollback after save and audit");
      await assert.rejects(
        withTenantPermission(pool, a, permission, async (client) => {
          await saveServiceBookingOverride(client, a, s1, input(2, 3, 0, 0));
          throw abort;
        }),
        (error) => error === abort,
      );
      assert.deepEqual(await read(s1), state);
      assert.deepEqual(await audit(a, s1), before);
      assert.deepEqual(await read(s2), { kind: "stored", override: second });
      assert.deepEqual(
        await readOwnerServiceBookingOverride(pool, b, foreign),
        { kind: "stored", override: other },
      );
      assert.deepEqual(await readOwnerBookingPolicy(pool, a), {
        kind: "stored",
        policy: updatedBase,
      });
      // Existing owner permission is mandatory, and non-owners have no settings access.
      for (const baseType of ["client", "admin"]) {
        const identityId = randomUUID();
        const roleId = randomUUID();
        await pool.query(
          "INSERT INTO cookie_identity.identities(id) VALUES($1::uuid)",
          [identityId],
        );
        await pool.query(
          "INSERT INTO cookie_identity.memberships(tenant_id,identity_id) VALUES($1::uuid,$2::uuid)",
          [a.tenantId, identityId],
        );
        await pool.query(
          `INSERT INTO cookie_identity.roles(tenant_id,id,base_type,display_name,permissions)
        VALUES($1::uuid,$2::uuid,$3,$3,ARRAY[]::text[])`,
          [a.tenantId, roleId, baseType],
        );
        await pool.query(
          "INSERT INTO cookie_identity.role_assignments(tenant_id,id,identity_id,role_id) VALUES($1::uuid,$2::uuid,$3::uuid,$4::uuid)",
          [a.tenantId, randomUUID(), identityId, roleId],
        );
        const actor = {
          tenantId: a.tenantId,
          identityId,
          correlationId: randomUUID(),
        };
        await assert.rejects(
          readOwnerServiceBookingOverride(pool, actor, s1),
          AuthorizationDeniedError,
        );
        await assert.rejects(
          saveOwnerServiceBookingOverride(pool, actor, s1, input(2, 3, 4, 5)),
          AuthorizationDeniedError,
        );
      }
      await pool.query(
        "UPDATE cookie_identity.roles SET permissions=array_remove(permissions,$2) WHERE tenant_id=$1::uuid AND base_type='owner'",
        [a.tenantId, permission],
      );
      await assert.rejects(
        save(s1, input(2, 3, 4, 5)),
        AuthorizationDeniedError,
      );
      assert.deepEqual(await audit(a, s1), before);
    } finally {
      await pool.end();
    }
  },
);
