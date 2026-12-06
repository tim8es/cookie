import assert from "node:assert/strict";
import { test } from "node:test";
import type { PoolClient } from "pg";

import { readBookingPolicySnapshot } from "../../../packages/domain-booking/src/policy-snapshot.js";

const tenantId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const bookingId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function fixture(rows: readonly unknown[]) {
  let calls = 0;
  const client = {
    async query(sql: string, params: unknown[]) {
      calls++;
      assert.equal(
        sql.replace(/\s+/g, " ").trim(),
        "SELECT cancel_cutoff_minutes, reschedule_cutoff_minutes FROM cookie_booking.booking_policy_snapshots WHERE tenant_id=$1::uuid AND booking_id=$2::uuid",
      );
      assert.deepEqual(params, [tenantId, bookingId]);
      return { rows };
    },
  } as unknown as PoolClient;
  return { client, calls: () => calls };
}

test("absent snapshot remains legacy without a fallback read", async () => {
  const { client, calls } = fixture([]);
  assert.deepEqual(
    await readBookingPolicySnapshot(client, tenantId, bookingId),
    {
      kind: "legacy",
    },
  );
  assert.equal(calls(), 1);
});

for (const [cancel, move] of [
  [null, null],
  [0, null],
  [null, 0],
  [30, 90],
  [2147483647, 0],
] as const) {
  test(`stored snapshot preserves ${cancel}/${move}`, async () => {
    const { client, calls } = fixture([
      { cancel_cutoff_minutes: cancel, reschedule_cutoff_minutes: move },
    ]);
    assert.deepEqual(
      await readBookingPolicySnapshot(client, tenantId, bookingId),
      {
        kind: "snapshot",
        snapshot: {
          cancelCutoffMinutes: cancel,
          rescheduleCutoffMinutes: move,
        },
      },
    );
    assert.equal(calls(), 1);
  });
}

test("invalid persisted values fail rather than becoming legacy or null", async () => {
  for (const value of [undefined, -1, 0.5, "0", 2147483648]) {
    for (const [cancel, move] of [
      [value, null],
      [null, value],
    ]) {
      const { client, calls } = fixture([
        { cancel_cutoff_minutes: cancel, reschedule_cutoff_minutes: move },
      ]);
      await assert.rejects(
        readBookingPolicySnapshot(client, tenantId, bookingId),
        /Invalid persisted booking policy snapshot/,
      );
      assert.equal(calls(), 1);
    }
  }
});

test("database error propagates without treating it as legacy", async () => {
  const failure = new Error("synthetic database failure");
  const client = {
    async query() {
      throw failure;
    },
  } as unknown as PoolClient;
  await assert.rejects(
    readBookingPolicySnapshot(client, tenantId, bookingId),
    (error) => error === failure,
  );
});
