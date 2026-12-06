import assert from "node:assert/strict";
import test from "node:test";

import type { OwnerCalendar, OwnerCalendarEntry } from "./owner-calendar-api";
import { dayVisits } from "./owner-calendar-day-visits";

const day: OwnerCalendar = {
  locationId: "synthetic-branch",
  localDate: "2027-03-14",
  days: 1,
  timeZone: "America/New_York",
  rangeStartAt: "2027-03-14T05:00:00.000Z",
  rangeEndAt: "2027-03-15T04:00:00.000Z",
  entries: [],
};

function visit(id: string, startAt: string, endAt: string): OwnerCalendarEntry {
  return {
    id,
    startAt,
    endAt,
    staffName: "Synthetic staff",
    serviceName: "Synthetic service",
    status: "Confirmed",
    priceKopecks: "12345",
  };
}

const first = visit(
  "a",
  "2027-03-14T05:00:00.000Z",
  "2027-03-14T06:00:00.000Z",
);
const carry = visit(
  "b",
  "2027-03-14T04:30:00.000Z",
  "2027-03-14T05:15:00.000Z",
);
const endsAtStart = visit(
  "c",
  "2027-03-14T04:00:00.000Z",
  "2027-03-14T05:00:00.000Z",
);
const startsAtEnd = visit(
  "d",
  "2027-03-15T04:00:00.000Z",
  "2027-03-15T05:00:00.000Z",
);
const late = visit("e", "2027-03-15T03:30:00.000Z", "2027-03-15T04:30:00.000Z");

test("only a matching loaded day is renderable; empty is distinct", () => {
  assert.equal(dayVisits(day, "other", day.localDate), null);
  assert.equal(dayVisits(day, day.locationId, "2027-03-15"), null);
  assert.deepEqual(dayVisits(day, day.locationId, day.localDate), []);
});

test("half-open overlap, chronology and no source mutation", () => {
  const entries = [late, startsAtEnd, first, endsAtStart, carry];
  const snapshot = [...entries];
  const result = dayVisits({ ...day, entries }, day.locationId, day.localDate);
  assert.deepEqual(
    result?.map((item) => item.id),
    ["b", "a", "e"],
  );
  assert.deepEqual(entries, snapshot);
  assert.match(result?.[0]?.time ?? "", /13\/03\/2027.*23:30/);
  assert.match(result?.[1]?.time ?? "", /^00:00/);
  assert.match(result?.[2]?.time ?? "", /^23:30/);
});

test("legacy feed without range still uses branch-local day boundaries", () => {
  const { rangeStartAt, rangeEndAt, ...legacy } = day;
  assert.ok(rangeStartAt && rangeEndAt);
  const entries = [startsAtEnd, carry, endsAtStart, late, first];
  assert.deepEqual(
    dayVisits({ ...legacy, entries }, day.locationId, day.localDate)?.map(
      (item) => item.id,
    ),
    ["b", "a", "e"],
  );
});

test("server statuses are retained; client attributes are not projected", () => {
  const statuses = [
    "Confirmed",
    "CancelledByClient",
    "CancelledByBusiness",
    "Completed",
    "NoShow",
  ] as const;
  const entries = statuses.map((status, index) => ({
    ...first,
    id: String(index),
    status,
    clientName: "Synthetic extra field",
    clientAvatar: "Synthetic extra field",
  }));
  const result = dayVisits({ ...day, entries }, day.locationId, day.localDate);
  assert.deepEqual(
    result?.map((item) => item.status),
    [
      "Подтверждена",
      "Отменена клиентом",
      "Отменена салоном",
      "Завершена",
      "Неявка",
    ],
  );
  assert.deepEqual(Object.keys(result?.[0] ?? {}).sort(), [
    "id",
    "status",
    "subtitle",
    "time",
    "title",
  ]);
  assert.equal(result?.[0]?.title, first.serviceName);
  assert.equal(result?.[0]?.subtitle, first.staffName);
});

test("repeated autumn hour has distinct offsets and absolute ordering", () => {
  const autumn: OwnerCalendar = {
    ...day,
    localDate: "2027-11-07",
    rangeStartAt: "2027-11-07T04:00:00.000Z",
    rangeEndAt: "2027-11-08T05:00:00.000Z",
    entries: [
      visit("later", "2027-11-07T06:30:00.000Z", "2027-11-07T06:45:00.000Z"),
      visit("earlier", "2027-11-07T05:30:00.000Z", "2027-11-07T05:45:00.000Z"),
    ],
  };
  const result = dayVisits(autumn, autumn.locationId, autumn.localDate);
  assert.deepEqual(
    result?.map((item) => item.id),
    ["earlier", "later"],
  );
  assert.ok(result?.every((item) => item.time.startsWith("01:30")));
  assert.notEqual(result?.[0]?.time, result?.[1]?.time);
});

test("weekly selection shows local overlaps on any loaded date, but not beyond", () => {
  const week: OwnerCalendar = {
    ...day,
    days: 7,
    rangeEndAt: "2027-03-21T04:00:00.000Z",
    entries: [first, carry, late, startsAtEnd, endsAtStart],
  };
  assert.deepEqual(
    dayVisits(week, day.locationId, day.localDate)?.map((item) => item.id),
    ["b", "a", "e"],
  );
  assert.deepEqual(
    dayVisits(week, day.locationId, "2027-03-15")?.map((item) => item.id),
    ["e", "d"],
  );
  assert.deepEqual(dayVisits(week, day.locationId, "2027-03-20"), []);
  assert.equal(dayVisits(week, day.locationId, "2027-03-21"), null);
  assert.equal(dayVisits(week, "different-branch", "2027-03-15"), null);
});
