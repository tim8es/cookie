import assert from "node:assert/strict";
import { test } from "node:test";

import { BookingPolicyInputError } from "../../../packages/domain-tenancy/src/booking-policy.js";
import { validateSaveServiceBookingOverride } from "../../../packages/domain-tenancy/src/service-booking-policy.js";

const config = (cancel: unknown, move: unknown) => ({
  customerCancelCutoffMinutes: cancel,
  customerRescheduleCutoffMinutes: move,
});
const input = (cancel: unknown, move: unknown) => ({
  expectedTenantRevision: 3,
  expectedRevision: 0,
  config: config(cancel, move),
});

for (const [cancel, move] of [
  [null, null],
  [0, null],
  [null, 0],
  [15, 90],
  [2147483647, 0],
] as const) {
  test(`service override preserves explicit values ${cancel}/${move}`, () => {
    assert.deepEqual(
      validateSaveServiceBookingOverride(input(cancel, move)),
      input(cancel, move),
    );
  });
}

for (const [name, raw] of [
  ["missing base revision", { expectedRevision: 0, config: config(0, null) }],
  ["base revision zero", { ...input(0, null), expectedTenantRevision: 0 }],
  [
    "base revision fraction",
    { ...input(0, null), expectedTenantRevision: 1.5 },
  ],
  [
    "unsafe base revision",
    { ...input(0, null), expectedTenantRevision: 2 ** 53 },
  ],
  [
    "missing service revision",
    { expectedTenantRevision: 1, config: config(null, null) },
  ],
  ["negative service revision", { ...input(0, null), expectedRevision: -1 }],
  [
    "missing cancel",
    { ...input(0, null), config: { customerRescheduleCutoffMinutes: null } },
  ],
  [
    "missing move",
    { ...input(0, null), config: { customerCancelCutoffMinutes: 0 } },
  ],
  ["undefined instead of inheritance", input(undefined, null)],
  ["negative minutes", input(null, -1)],
  ["fractional minutes", input(0.5, null)],
  ["string minutes", input("0", null)],
  ["overflow minutes", input(null, 2147483648)],
  ["extra tenant field", { ...input(0, null), tenantId: "extra" }],
  ["extra service field", { ...input(0, null), serviceId: "extra" }],
] as const) {
  test(`service override rejects ${name}`, () => {
    assert.throws(
      () => validateSaveServiceBookingOverride(raw),
      BookingPolicyInputError,
    );
  });
}
