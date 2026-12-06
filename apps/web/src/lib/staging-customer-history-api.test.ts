import assert from "node:assert/strict";
import { test } from "node:test";
import {
  readOwnBookings,
  readBookingCapability,
} from "./staging-customer-history-api";

const session = {
  tenantId: "11111111-1111-4111-8111-111111111111",
  customerId: "22222222-2222-4222-8222-222222222222",
  accessToken: "synthetic-bearer",
  expiresAtUnixSeconds: Math.floor(Date.now() / 1000) + 600,
};
const row = {
  bookingId: "33333333-3333-4333-8333-333333333333",
  status: "Confirmed",
  startAt: "2028-12-14T10:00:00.000Z",
  endAt: "2028-12-14T11:00:00.000Z",
  priceKopecks: "125050",
  locationName: "Branch",
  serviceName: "Service",
  staffName: "Staff",
  timeZone: "Europe/Moscow",
};

test("own history uses exact bearer and no customer input", async () => {
  const fetcher: typeof fetch = async (url, init) => {
    const root = "/v1/organizations/" + session.tenantId;
    assert.equal(url, root + "/staging-customer-history");
    assert.equal(init?.method, "GET");
    assert.equal(init?.cache, "no-store");
    assert.equal(init?.redirect, "error");
    const authorization = new Headers(init?.headers).get("authorization");
    assert.equal(authorization, "Bearer " + session.accessToken);
    return Response.json({ bookings: [row], hasMore: false });
  };
  assert.deepEqual(await readOwnBookings(session, fetcher), {
    bookings: [row],
    hasMore: false,
  });
});

test("one booking capability GET reads both independent states", async () => {
  let calls = 0;
  const fetcher: typeof fetch = async (url, init) => {
    calls++;
    assert.equal(
      url,
      "/v1/organizations/" +
        session.tenantId +
        "/staging-customer-bookings/" +
        row.bookingId +
        "/capability",
    );
    assert.equal(init?.method, "GET");
    assert.equal(init?.cache, "no-store");
    assert.equal(
      new Headers(init?.headers).get("authorization"),
      "Bearer " + session.accessToken,
    );
    return Response.json({
      cancellation: "legacy",
      reschedule: "within-deadline",
    });
  };
  assert.deepEqual(
    await readBookingCapability(session, row.bookingId, fetcher),
    { cancellation: "legacy", reschedule: "within-deadline" },
  );
  assert.equal(calls, 1);
  for (const state of [
    "no-rule",
    "deadline-passed",
    "not-confirmed",
    "not-permitted",
  ]) {
    assert.deepEqual(
      await readBookingCapability(session, row.bookingId, async () =>
        Response.json({ cancellation: state, reschedule: state }),
      ),
      { cancellation: state, reschedule: state },
    );
  }
});
test("capability fails closed on bad response and unavailable endpoint", async () => {
  for (const status of [401, 403, 404, 503])
    await assert.rejects(
      readBookingCapability(session, row.bookingId, async () =>
        Response.json({}, { status }),
      ),
      status < 404 ? /unauthorized/ : /unavailable/,
    );
  await assert.rejects(
    readBookingCapability(session, row.bookingId, async () =>
      Response.json({ cancellation: "unknown", reschedule: "within-deadline" }),
    ),
    /unavailable/,
  );
  await assert.rejects(
    readBookingCapability(session, row.bookingId, async () => {
      throw Error("offline");
    }),
    /unavailable/,
  );
});

test("malformed history cannot be rendered", async () => {
  for (const bookings of [
    [{ ...row, status: "Pending" }],
    [{ ...row, priceKopecks: 125050 }],
    [{ ...row, customerId: session.customerId }],
    [{ ...row, endAt: row.startAt }],
    [{ ...row, timeZone: "bad-zone" }],
    [row, row],
  ]) {
    const fetcher = async () => Response.json({ bookings, hasMore: false });
    await assert.rejects(readOwnBookings(session, fetcher), /unavailable/);
  }
});

test("expired history access never reaches transport", async () => {
  const fetcher = async () => {
    throw new Error("must not fetch");
  };
  await assert.rejects(
    readOwnBookings({ ...session, expiresAtUnixSeconds: 0 }, fetcher),
    /unauthorized/,
  );
});

test("own history distinguishes revoked context from temporary failure", async () => {
  for (const status of [401, 403]) {
    await assert.rejects(
      readOwnBookings(session, async () => Response.json({}, { status })),
      /unauthorized/,
    );
  }
  await assert.rejects(
    readOwnBookings(session, async () => Response.json({}, { status: 503 })),
    /unavailable/,
  );
});
