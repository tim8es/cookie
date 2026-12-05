import assert from "node:assert/strict";
import { test } from "node:test";

import {
  BookingPolicyInputError,
  validateSaveBookingPolicy,
} from "../../../packages/domain-tenancy/src/booking-policy.js";

const config = (cancel: unknown, move: unknown) => ({
  customerCancelCutoffMinutes: cancel,
  customerRescheduleCutoffMinutes: move,
});

for (const [cancel, move] of [
  [0, 120],
  [60, 0],
  [null, 30],
  [45, null],
  [null, null],
  [2147483647, 0],
]) {
  test(`explicit policy values ${cancel}/${move} are preserved`, () => {
    const input = { expectedRevision: 0, config: config(cancel, move) };
    assert.deepEqual(validateSaveBookingPolicy(input), input);
  });
}

for (const value of [
  -1,
  0.5,
  NaN,
  Infinity,
  2147483648,
  "0",
  true,
  undefined,
]) {
  test(`invalid cutoff ${String(value)} rejected for either operation`, () => {
    for (const pair of [config(value, 1), config(1, value)]) {
      assert.throws(
        () => validateSaveBookingPolicy({ expectedRevision: 1, config: pair }),
        BookingPolicyInputError,
      );
    }
  });
}

test("no implicit values, unknown fields, or caller-supplied tenant", () => {
  for (const value of [
    null,
    {},
    { expectedRevision: 0, config: {} },
    { expectedRevision: 0, config: { customerCancelCutoffMinutes: 0 } },
    { expectedRevision: 0, config: { customerRescheduleCutoffMinutes: 0 } },
    { expectedRevision: 0, config: config(0, 1), tenantId: "other" },
    { expectedRevision: 0, config: { ...config(0, 1), ownerCutoff: 0 } },
  ]) {
    assert.throws(
      () => validateSaveBookingPolicy(value),
      BookingPolicyInputError,
    );
  }
});

test("revision must be an explicitly supplied nonnegative safe integer", () => {
  for (const expectedRevision of [
    undefined,
    null,
    -1,
    0.1,
    "0",
    NaN,
    2 ** 53,
  ]) {
    assert.throws(
      () =>
        validateSaveBookingPolicy({ expectedRevision, config: config(1, 2) }),
      BookingPolicyInputError,
    );
  }
  assert.equal(
    validateSaveBookingPolicy({ expectedRevision: 7, config: config(1, 2) })
      .expectedRevision,
    7,
  );
});
