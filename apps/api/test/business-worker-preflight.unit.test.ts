import assert from "node:assert/strict";
import test from "node:test";

import {
  preflightBusinessWorker,
  type BusinessOutboxHandler,
} from "../src/business-worker-preflight.js";

const neverRun: BusinessOutboxHandler = () => {
  assert.fail("Preflight must not invoke handlers");
};

const registered = {
  "booking.confirmed": neverRun,
  "booking.cancelled": neverRun,
  "booking.rescheduled": neverRun,
} as const;

test("business worker rejects missing and unknown topics", () => {
  for (const topic of [
    undefined,
    "",
    "test.synthetic",
    "booking.*",
    "booking.confirmed,booking.cancelled",
    " booking.confirmed",
  ]) {
    assert.throws(
      () =>
        preflightBusinessWorker(
          { COOKIE_BUSINESS_OUTBOX_TOPIC: topic },
          registered,
        ),
      /COOKIE_BUSINESS_OUTBOX_TOPIC/,
    );
  }
});

test("known topic without its own registered handler fails closed", () => {
  const env = { COOKIE_BUSINESS_OUTBOX_TOPIC: "booking.cancelled" };
  assert.throws(
    () => preflightBusinessWorker(env, {}),
    /handler is not registered/,
  );
  assert.throws(
    () => preflightBusinessWorker(env, { "booking.confirmed": neverRun }),
    /handler is not registered/,
  );
});

test("preflight selects an exact registered topic without invoking it", () => {
  for (const topic of Object.keys(registered)) {
    const result = preflightBusinessWorker(
      { COOKIE_BUSINESS_OUTBOX_TOPIC: topic },
      registered,
    );
    assert.equal(result.topic, topic);
    assert.equal(result.handler, neverRun);
  }
});
