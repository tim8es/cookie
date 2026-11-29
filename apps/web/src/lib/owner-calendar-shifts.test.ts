import assert from "node:assert/strict";
import test from "node:test";

import type { OwnerCalendar } from "./owner-calendar-api";
import type { PublishedShift } from "./staging-shift-publication-api";
import { shiftsForCalendar } from "./owner-calendar-shifts";

const calendar: OwnerCalendar = {
  locationId: "branch",
  localDate: "2027-03-14",
  days: 1,
  timeZone: "America/New_York",
  rangeStartAt: "2027-03-14T05:00:00.000Z",
  rangeEndAt: "2027-03-15T04:00:00.000Z",
  entries: [],
};

function shift(id: string, startAt: string, endAt: string): PublishedShift {
  return {
    shiftId: id,
    locationId: "branch",
    staffId: "staff",
    startAt,
    endAt,
    active: true,
  };
}

test("selects overlap across actual DST bounds and excludes other branches", () => {
  const carry = shift(
    "carry",
    "2027-03-14T04:00:00.000Z",
    "2027-03-14T06:00:00.000Z",
  );
  const later = shift(
    "later",
    "2027-03-15T03:00:00.000Z",
    "2027-03-15T06:00:00.000Z",
  );
  const before = shift(
    "before",
    "2027-03-14T04:00:00.000Z",
    "2027-03-14T05:00:00.000Z",
  );
  const after = shift(
    "after",
    "2027-03-15T04:00:00.000Z",
    "2027-03-15T06:00:00.000Z",
  );
  const foreign = { ...carry, shiftId: "foreign", locationId: "other" };
  const shifts = [later, after, before, foreign, carry];
  assert.deepEqual(shiftsForCalendar(calendar, shifts), [carry, later]);
});

test("missing server bounds do not guess a calendar range", () => {
  const { rangeStartAt, rangeEndAt, ...legacy } = calendar;
  assert.ok(rangeStartAt && rangeEndAt);
  const window = shift(
    "visible",
    "2027-03-14T08:00:00.000Z",
    "2027-03-14T10:00:00.000Z",
  );
  assert.deepEqual(shiftsForCalendar(legacy, [window]), []);
});
