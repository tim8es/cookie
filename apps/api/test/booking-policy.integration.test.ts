import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { test } from "node:test";

import { Pool } from "pg";
import {
  BookingPolicyInputError,
  BookingPolicyRevisionConflict,
  saveTenantBookingPolicy,
} from "../../../packages/domain-tenancy/src/index.js";
import {
  AuthorizationDeniedError,
  provisionOwnerWorkspace,
  requireTenantPermission,
  type TrustedActor,
} from "../../../packages/platform-identity/src/index.js";
import { runSqlTransaction } from "../../../packages/platform-db/src/index.js";
import { runMigrations } from "../../../packages/platform-db/src/migrations.js";
import {
  readOwnerBookingPolicy,
  saveOwnerBookingPolicy,
} from "../src/booking-policy-config.js";

const permission = "organization.booking-policy.manage";
const databaseUrl = process.env.TEST_DATABASE_URL;

function input(revision: number, cancel: number | null, move: number | null) {
  return {
    expectedRevision: revision,
    config: {
      customerCancelCutoffMinutes: cancel,
      customerRescheduleCutoffMinutes: move,
    },
  };
}

test(
  "explicit tenant booking policies: ownership, revisions and atomic audit",
  { skip: !databaseUrl },
  async () => {
    assert.ok(databaseUrl);
    // The suite is for isolated synthetic CI, never a deployed database.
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
          organizationName: "Synthetic policy studio",
          locationName: "Synthetic branch",
          timeZone: "Europe/Moscow",
          idempotencyKey: randomUUID(),
        });
        // Trusted internal synthetic actor, not an HTTP or bearer bypass.
        return {
          identityId,
          tenantId: workspace.tenantId,
          correlationId: randomUUID(),
        };
      };
      const a = await owner();
      const b = await owner();
      const audit = async (tenantId: string) =>
        (
          await pool.query(
            `SELECT revision::text,customer_cancel_cutoff_minutes,
                customer_reschedule_cutoff_minutes,actor_identity_id::text,correlation_id
         FROM cookie_tenancy.booking_policy_audit WHERE tenant_id=$1::uuid ORDER BY revision`,
            [tenantId],
          )
        ).rows;
      assert.deepEqual(await readOwnerBookingPolicy(pool, a), {
        kind: "unconfigured",
      });
      assert.deepEqual(await readOwnerBookingPolicy(pool, b), {
        kind: "unconfigured",
      });
      assert.deepEqual(await audit(a.tenantId), []);
      const first = await saveOwnerBookingPolicy(pool, a, input(0, 0, 90));
      const secondTenant = await saveOwnerBookingPolicy(
        pool,
        b,
        input(0, null, 15),
      );
      assert.deepEqual(first, {
        tenantId: a.tenantId,
        revision: 1,
        ...input(0, 0, 90).config,
      });
      assert.deepEqual(secondTenant, {
        tenantId: b.tenantId,
        revision: 1,
        ...input(0, null, 15).config,
      });
      // Reopen a connection without restarting any service.
      const reader = new Pool({ connectionString: databaseUrl, max: 1 });
      try {
        assert.deepEqual(await readOwnerBookingPolicy(reader, a), {
          kind: "stored",
          policy: first,
        });
        assert.deepEqual(await readOwnerBookingPolicy(reader, b), {
          kind: "stored",
          policy: secondTenant,
        });
      } finally {
        await reader.end();
      }
      await assert.rejects(
        saveOwnerBookingPolicy(pool, a, input(0, 4, 5)),
        BookingPolicyRevisionConflict,
      );
      await assert.rejects(
        saveOwnerBookingPolicy(pool, a, input(1, -1, 5)),
        BookingPolicyInputError,
      );
      const foreign = { ...a, tenantId: b.tenantId };
      await assert.rejects(
        readOwnerBookingPolicy(pool, foreign),
        AuthorizationDeniedError,
      );
      await assert.rejects(
        saveOwnerBookingPolicy(pool, foreign, input(1, 4, 5)),
        AuthorizationDeniedError,
      );
      assert.equal((await audit(a.tenantId)).length, 1);
      // Ordinary synthetic client and admin do not manage salon policy.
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
          readOwnerBookingPolicy(pool, actor),
          AuthorizationDeniedError,
        );
        await assert.rejects(
          saveOwnerBookingPolicy(pool, actor, input(1, 5, 6)),
          AuthorizationDeniedError,
        );
      }
      // Two updates with the same expected revision cannot silently overwrite.
      const races = await Promise.allSettled([
        saveOwnerBookingPolicy(pool, a, input(1, 11, null)),
        saveOwnerBookingPolicy(pool, a, input(1, 22, 33)),
      ]);
      const successes = races.filter((result) => result.status === "fulfilled");
      const failures = races.filter((result) => result.status === "rejected");
      assert.equal(successes.length, 1);
      assert.equal(failures.length, 1);
      assert.ok(failures[0]?.reason instanceof BookingPolicyRevisionConflict);
      const latest = successes[0]!.value;
      assert.equal(latest.revision, 2);
      assert.deepEqual(await readOwnerBookingPolicy(pool, a), {
        kind: "stored",
        policy: latest,
      });
      assert.deepEqual(await audit(a.tenantId), [
        {
          revision: "1",
          customer_cancel_cutoff_minutes: 0,
          customer_reschedule_cutoff_minutes: 90,
          actor_identity_id: a.identityId,
          correlation_id: a.correlationId,
        },
        {
          revision: "2",
          customer_cancel_cutoff_minutes: latest.customerCancelCutoffMinutes,
          customer_reschedule_cutoff_minutes:
            latest.customerRescheduleCutoffMinutes,
          actor_identity_id: a.identityId,
          correlation_id: a.correlationId,
        },
      ]);
      // Roll back a valid save after both configuration and audit were written.
      const abort = new Error("synthetic transaction rollback");
      await assert.rejects(
        runSqlTransaction(pool, async (client) => {
          await requireTenantPermission(
            client,
            a,
            { kind: "organization", tenantId: a.tenantId },
            permission,
          );
          await saveTenantBookingPolicy(client, a, input(2, 0, 0));
          throw abort;
        }),
        (error) => error === abort,
      );
      assert.deepEqual(await readOwnerBookingPolicy(pool, a), {
        kind: "stored",
        policy: latest,
      });
      assert.equal((await audit(a.tenantId)).length, 2);
      assert.deepEqual(await readOwnerBookingPolicy(pool, b), {
        kind: "stored",
        policy: secondTenant,
      });
      assert.equal((await audit(b.tenantId)).length, 1);
      // First creation has the same compare-and-set guarantee.
      const c = await owner();
      const initial = await Promise.allSettled([
        saveOwnerBookingPolicy(pool, c, input(0, 1, 2)),
        saveOwnerBookingPolicy(pool, c, input(0, 3, 4)),
      ]);
      assert.equal(
        initial.filter((result) => result.status === "fulfilled").length,
        1,
      );
      const rejected = initial.find((result) => result.status === "rejected");
      assert.ok(rejected?.reason instanceof BookingPolicyRevisionConflict);
      assert.equal((await audit(c.tenantId)).length, 1);
      await pool.query(
        "UPDATE cookie_identity.roles SET permissions=array_remove(permissions,$2) WHERE tenant_id=$1::uuid AND base_type='owner'",
        [a.tenantId, permission],
      );
      await assert.rejects(
        readOwnerBookingPolicy(pool, a),
        AuthorizationDeniedError,
      );
      await assert.rejects(
        saveOwnerBookingPolicy(pool, a, input(2, 5, 6)),
        AuthorizationDeniedError,
      );
      assert.equal((await audit(a.tenantId)).length, 2);
    } finally {
      await pool.end();
    }
  },
);
