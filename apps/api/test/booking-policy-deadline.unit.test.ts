import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateBookingPolicyDeadline,
  type StoredBookingPolicy,
} from "../../../packages/domain-booking/src/policy-snapshot.js";

const start = new Date("2027-01-02T12:00:00.000Z");
const at = (offsetMs: number) => new Date(start.getTime() + offsetMs);
const snapshot = (
  cancelCutoffMinutes: number | null,
  rescheduleCutoffMinutes: number | null,
): StoredBookingPolicy => ({
  kind: "snapshot",
  snapshot: { cancelCutoffMinutes, rescheduleCutoffMinutes },
});
const within = { kind: "within-deadline" };
const expired = { kind: "administrator", reason: "deadline-passed" };
const operations = ["cancel", "reschedule"] as const;

test("each operation has its own strict millisecond boundary", () => {
  const policy = snapshot(60, 15);
  for (const [operation, minutes] of [
    ["cancel", 60],
    ["reschedule", 15],
  ] as const) {
    const deadline = -minutes * 60_000;
    assert.deepEqual(
      evaluateBookingPolicyDeadline(policy, operation, at(deadline - 1), start),
      within,
    );
    assert.deepEqual(
      evaluateBookingPolicyDeadline(policy, operation, at(deadline), start),
      expired,
    );
    assert.deepEqual(
      evaluateBookingPolicyDeadline(policy, operation, at(deadline + 1), start),
      expired,
    );
  }
  assert.deepEqual(
    evaluateBookingPolicyDeadline(policy, "cancel", at(-30 * 60_000), start),
    expired,
  );
  assert.deepEqual(
    evaluateBookingPolicyDeadline(
      policy,
      "reschedule",
      at(-30 * 60_000),
      start,
    ),
    within,
  );
});

test("legacy and null require administrator; zero is not null", () => {
  for (const operation of operations) {
    assert.deepEqual(
      evaluateBookingPolicyDeadline(
        { kind: "legacy" },
        operation,
        at(-1),
        start,
      ),
      { kind: "administrator", reason: "legacy" },
    );
    assert.deepEqual(
      evaluateBookingPolicyDeadline(
        snapshot(null, null),
        operation,
        at(-1),
        start,
      ),
      { kind: "administrator", reason: "no-rule" },
    );
    assert.deepEqual(
      evaluateBookingPolicyDeadline(snapshot(0, 0), operation, at(-1), start),
      within,
    );
    assert.deepEqual(
      evaluateBookingPolicyDeadline(snapshot(0, 0), operation, start, start),
      expired,
    );
    assert.deepEqual(
      evaluateBookingPolicyDeadline(snapshot(0, 0), operation, at(1), start),
      expired,
    );
  }
  const mixed = snapshot(null, 0);
  assert.deepEqual(
    evaluateBookingPolicyDeadline(mixed, "cancel", at(-1), start),
    { kind: "administrator", reason: "no-rule" },
  );
  assert.deepEqual(
    evaluateBookingPolicyDeadline(mixed, "reschedule", at(-1), start),
    within,
  );
});

test("unknown clock, operation and malformed snapshots never pass", () => {
  const invalid = new Date(NaN);
  for (const operation of operations) {
    for (const policy of [
      undefined,
      null,
      { kind: "unknown" },
      { kind: "snapshot" },
      snapshot(-1, 0),
      snapshot(0, 0.5),
      snapshot(0, 2147483648),
      snapshot(NaN, 0),
      { kind: "snapshot", snapshot: { cancelCutoffMinutes: 0 } },
    ]) {
      assert.deepEqual(
        evaluateBookingPolicyDeadline(
          policy as StoredBookingPolicy | null | undefined,
          operation,
          at(-1),
          start,
        ),
        { kind: "unknown" },
      );
    }
    assert.deepEqual(
      evaluateBookingPolicyDeadline(snapshot(0, 0), operation, invalid, start),
      { kind: "unknown" },
    );
    assert.deepEqual(
      evaluateBookingPolicyDeadline(snapshot(0, 0), operation, at(-1), invalid),
      { kind: "unknown" },
    );
  }
  assert.deepEqual(
    evaluateBookingPolicyDeadline(
      snapshot(0, 0),
      "other" as "cancel",
      at(-1),
      start,
    ),
    { kind: "unknown" },
  );
});

test("maximum stored integer and current start after a move use the same immutable terms", () => {
  const maximum = 2147483647;
  const policy = snapshot(maximum, maximum);
  const deadline = -maximum * 60_000;
  assert.deepEqual(
    evaluateBookingPolicyDeadline(policy, "cancel", at(deadline - 1), start),
    within,
  );
  assert.deepEqual(
    evaluateBookingPolicyDeadline(policy, "cancel", at(deadline), start),
    expired,
  );
  const terms = snapshot(60, 0);
  const now = at(-30 * 60_000);
  assert.deepEqual(
    evaluateBookingPolicyDeadline(terms, "cancel", now, start),
    expired,
  );
  assert.deepEqual(
    evaluateBookingPolicyDeadline(terms, "cancel", now, at(60 * 60_000)),
    within,
  );
  assert.deepEqual(terms, snapshot(60, 0));
});
