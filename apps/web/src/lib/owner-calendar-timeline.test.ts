import assert from "node:assert/strict";
import test from "node:test";

import type { OwnerCalendar, OwnerCalendarEntry } from "./owner-calendar-api";
import { buildDayTimeline } from "./owner-calendar-timeline";
import type { PublishedShift } from "./staging-shift-publication-api";

const base: OwnerCalendar = {
  locationId: "branch",
  localDate: "2027-03-14",
  days: 1,
  timeZone: "America/New_York",
  rangeStartAt: "2027-03-14T05:00:00.000Z",
  rangeEndAt: "2027-03-15T04:00:00.000Z",
  entries: [],
};

function entry(id: string, startAt: string, endAt: string): OwnerCalendarEntry {
  return {
    id,
    staffId: "staff",
    staffName: "Synthetic staff",
    serviceName: "Synthetic service",
    status: "Confirmed",
    priceKopecks: "100",
    startAt,
    endAt,
  };
}

test("spring transition uses actual 23-hour elapsed range", () => {
  const result = buildDayTimeline(base);
  assert.equal(result?.duration, 23 * 60);
  assert.equal(result?.ticks.length, 23);
  assert.ok(result?.ticks.every((tick) => !tick.label.startsWith("02:00")));
});

test("autumn repeated hour has separate positions and offset labels", () => {
  const result = buildDayTimeline({
    ...base,
    localDate: "2027-11-07",
    rangeStartAt: "2027-11-07T04:00:00.000Z",
    rangeEndAt: "2027-11-08T05:00:00.000Z",
  });
  assert.equal(result?.duration, 25 * 60);
  const repeated = result?.ticks.filter((tick) =>
    tick.label.startsWith("01:00"),
  );
  assert.equal(repeated?.length, 2);
  assert.notEqual(repeated?.[0]?.label, repeated?.[1]?.label);
  assert.equal((repeated?.[1]?.top ?? 0) - (repeated?.[0]?.top ?? 0), 60);
});

test("carry-in is clipped and overlapping hit targets have separate lanes", () => {
  const first = entry(
    "first",
    "2027-03-14T04:30:00.000Z",
    "2027-03-14T05:15:00.000Z",
  );
  const second = entry(
    "second",
    "2027-03-14T05:15:00.000Z",
    "2027-03-14T05:25:00.000Z",
  );
  const result = buildDayTimeline({ ...base, entries: [first, second] });
  const column = result?.columns[0];
  assert.equal(column?.events[0]?.top, 0);
  assert.equal(column?.events[0]?.height, 15);
  assert.equal(column?.events[0]?.carryIn, true);
  assert.equal(column?.events[1]?.top, 15);
  assert.equal(column?.lanes, 2);
  assert.notEqual(column?.events[0]?.lane, column?.events[1]?.lane);
});

function shift(
  shiftId: string,
  staffId: string,
  startAt: string,
  endAt: string,
): PublishedShift {
  return {
    shiftId,
    staffId,
    locationId: "branch",
    startAt,
    endAt,
    active: true,
  };
}

test("published windows extend the axis and include staff without visits", () => {
  const visit = entry(
    "visit",
    "2027-03-14T10:00:00.000Z",
    "2027-03-14T10:30:00.000Z",
  );
  const early = shift(
    "early",
    "staff",
    "2027-03-14T04:00:00.000Z",
    "2027-03-14T11:00:00.000Z",
  );
  const late = shift(
    "late",
    "other",
    "2027-03-15T02:00:00.000Z",
    "2027-03-15T05:00:00.000Z",
  );
  const foreign = { ...early, shiftId: "foreign", locationId: "elsewhere" };
  const result = buildDayTimeline(
    { ...base, entries: [visit] },
    [early, late, foreign],
    new Map([["other", "Synthetic staff"]]),
  );
  assert.equal(result?.columns.length, 2);
  const [first, second] = result?.columns ?? [];
  assert.equal(first?.id, "staff:staff");
  assert.deepEqual(first?.windows, [{ id: "early", top: 0, height: 360 }]);
  assert.equal(first?.events[0]?.top, 300);
  assert.equal(second?.id, "staff:other");
  assert.equal(second?.label, first?.label);
  assert.deepEqual(second?.events, []);
  assert.deepEqual(second?.windows, [
    { id: "late", top: 1260, height: 120 },
  ]);
  assert.equal(result?.duration, 1380);
});

test("a day without bookings still displays authorized shift resources", () => {
  const only = shift(
    "only",
    "staff",
    "2027-03-14T08:00:00.000Z",
    "2027-03-14T09:00:00.000Z",
  );
  const result = buildDayTimeline(base, [only]);
  assert.equal(result?.columns.length, 1);
  assert.deepEqual(result?.columns[0]?.events, []);
  assert.deepEqual(result?.columns[0]?.windows, [
    { id: "only", top: 60, height: 60 },
  ]);
  assert.equal(buildDayTimeline(base)?.columns.length, 0);
});

test("old server and week view retain list fallback", () => {
  assert.equal(buildDayTimeline({ ...base, days: 7 }), null);
  const { rangeStartAt, rangeEndAt, ...legacy } = base;
  assert.ok(rangeStartAt && rangeEndAt);
  assert.equal(buildDayTimeline(legacy), null);
});
