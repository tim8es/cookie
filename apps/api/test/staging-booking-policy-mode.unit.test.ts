import assert from "node:assert/strict";
import test from "node:test";

import {
  ownerBookingPolicyRuntimeOptions,
  parseControlledBookingPolicyMode,
} from "../src/staging-booking-policy-mode.js";

test("Booking policy stays off without its own opt-in", () => {
  for (const raw of [undefined, "disabled"]) {
    assert.equal(
      parseControlledBookingPolicyMode(raw, false, false, "127.0.0.1"),
      false,
    );
    assert.equal(
      parseControlledBookingPolicyMode(raw, true, true, "0.0.0.0"),
      false,
    );
  }
  assert.deepEqual(ownerBookingPolicyRuntimeOptions(false, null), {});
});

test("Booking policy opt-in requires closed staging and real AuthN", () => {
  for (const host of ["127.0.0.1", "::1"])
    assert.equal(
      parseControlledBookingPolicyMode("enabled", true, false, host),
      true,
    );
  assert.throws(
    () =>
      parseControlledBookingPolicyMode("enabled", false, false, "127.0.0.1"),
    /requires staging publication mode/,
  );
  assert.throws(
    () => parseControlledBookingPolicyMode("enabled", true, true, "127.0.0.1"),
    /requires public booking disabled/,
  );
  for (const host of ["0.0.0.0", "::", "example.com"])
    assert.throws(
      () => parseControlledBookingPolicyMode("enabled", true, false, host),
      /requires a loopback listener/,
    );
  assert.throws(
    () => ownerBookingPolicyRuntimeOptions(true, null),
    /requires a tenant session verifier/,
  );
});

test("Malformed booking policy mode fails closed", () => {
  for (const raw of ["", "Enabled", "true", "1", "enabled "])
    assert.throws(
      () => parseControlledBookingPolicyMode(raw, true, false, "127.0.0.1"),
      /Invalid staging publication mode/,
    );
});
