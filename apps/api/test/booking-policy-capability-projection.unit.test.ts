import assert from "node:assert/strict";
import { test } from "node:test";

import { projectBookingSelfServicePolicy } from "../../../packages/domain-booking/src/policy-capability-projection.js";

test("legacy remains distinct from a stored missing rule", () => {
  assert.deepEqual(projectBookingSelfServicePolicy({ kind: "legacy" }), {
    cancellation: "legacy",
    reschedule: "legacy",
  });
});

for (const [cancel, move, cancellation, reschedule] of [
  [null, null, "no-rule", "no-rule"],
  [0, null, "configured", "no-rule"],
  [null, 0, "no-rule", "configured"],
  [0, 0, "configured", "configured"],
  [15, 90, "configured", "configured"],
] as const) {
  test(`projects stored terms ${cancel}/${move} independently`, () => {
    const policy = Object.freeze({
      kind: "snapshot" as const,
      snapshot: Object.freeze({
        cancelCutoffMinutes: cancel,
        rescheduleCutoffMinutes: move,
      }),
    });
    assert.deepEqual(projectBookingSelfServicePolicy(policy), {
      cancellation,
      reschedule,
    });
  });
}
