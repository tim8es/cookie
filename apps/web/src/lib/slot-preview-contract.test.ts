import assert from "node:assert/strict";
import { test } from "node:test";
import { previewStagingSlots } from "./staging-availability-api";
import {
  readCustomerSlots,
  type CustomerOffer,
} from "./staging-customer-offers-api";

const session = {
  tenantId: "11111111-1111-4111-8111-111111111111",
  customerId: "22222222-2222-4222-8222-222222222222",
  accessToken: "synthetic-test-bearer",
  expiresAtUnixSeconds: Math.floor(Date.now() / 1000) + 600,
};
const selection = {
  locationId: "33333333-3333-4333-8333-333333333333",
  staffId: "44444444-4444-4444-8444-444444444444",
  serviceId: "55555555-5555-4555-8555-555555555555",
};
const offer: CustomerOffer = {
  ...selection,
  locationName: "Branch",
  staffName: "Staff",
  serviceName: "Service",
  timeZone: "America/New_York",
  durationMinutes: 30,
  basePriceKopecks: "10000",
};
const date = "2026-11-01";
const first = {
  startAt: "2026-11-01T05:30:00.000Z",
  endAt: "2026-11-01T06:00:00.000Z",
};
const second = {
  startAt: "2026-11-01T06:30:00.000Z",
  endAt: "2026-11-01T07:00:00.000Z",
};
const nextDay = {
  startAt: "2026-11-02T05:00:00.000Z",
  endAt: "2026-11-02T05:30:00.000Z",
};
const previousUtcDay = {
  startAt: "2026-11-01T03:30:00.000Z",
  endAt: "2026-11-01T04:00:00.000Z",
};
const midnight = {
  startAt: "2026-11-02T04:30:00.000Z",
  endAt: "2026-11-02T05:00:00.000Z",
};

const readBoth = (slots: (typeof first)[]) => {
  const ownerSlots = slots.map((slot) => ({
    ...slot,
    occupiedUntil: slot.endAt,
  }));
  return [
    previewStagingSlots(session, { ...selection, localDate: date }, async () =>
      Response.json({
        localDate: date,
        timeZone: offer.timeZone,
        slots: ownerSlots,
      }),
    ),
    readCustomerSlots(session, offer, date, async () =>
      Response.json({ localDate: date, timeZone: offer.timeZone, slots }),
    ),
  ] as const;
};

test("slot previews preserve DST fold instants and cross-midnight visits", async () => {
  const slots = [first, second, midnight];
  const [owner, customer] = await Promise.all(readBoth(slots));
  assert.deepEqual(customer.slots, slots);
  assert.deepEqual(
    owner.slots.map((slot) => slot.startAt),
    slots.map((slot) => slot.startAt),
  );
  const empty = await Promise.all(readBoth([]));
  assert.deepEqual(empty[0].slots, []);
  assert.deepEqual(empty[1].slots, []);
});

test("slot previews reject wrong branch-local day and unordered or duplicate starts", async () => {
  for (const slots of [
    [nextDay],
    [previousUtcDay],
    [second, first],
    [first, first],
  ]) {
    await Promise.all(
      readBoth(slots).map((result) =>
        assert.rejects(result, /invalid-response/),
      ),
    );
  }
});

test("impossible civil dates are rejected before requesting slots", async () => {
  let called = false;
  const fetcher: typeof fetch = async () => {
    called = true;
    return Response.json({});
  };
  const impossible = "2026-02-30";
  await assert.rejects(
    previewStagingSlots(
      session,
      { ...selection, localDate: impossible },
      fetcher,
    ),
    /invalid-request/,
  );
  await assert.rejects(
    readCustomerSlots(session, offer, impossible, fetcher),
    /invalid-response/,
  );
  assert.equal(called, false);
});
