import assert from "node:assert/strict";
import test from "node:test";

import type { OwnerCalendar, OwnerCalendarEntry } from "./owner-calendar-api";
import { groupCalendar } from "./owner-calendar-groups";
import { buildWeekDayView } from "./owner-calendar-week-selection";

const week: OwnerCalendar = {
  locationId: "synthetic-branch-a",
  localDate: "2027-03-14",
  days: 7,
  timeZone: "America/New_York",
  rangeStartAt: "2027-03-14T05:00:00.000Z",
  rangeEndAt: "2027-03-21T04:00:00.000Z",
  entries: [],
};

const legacy: OwnerCalendar = {
  locationId: week.locationId,
  localDate: week.localDate,
  days: week.days,
  timeZone: week.timeZone,
  entries: week.entries,
};

function visit(id: string, startAt: string, endAt: string): OwnerCalendarEntry {
  return {
    id,
    startAt,
    endAt,
    staffName: "Synthetic staff",
    serviceName: "Synthetic service",
    status: "Confirmed",
    priceKopecks: "100",
  };
}

function initial(data: OwnerCalendar = week) {
  const view = buildWeekDayView(data);
  assert.ok(view);
  return view;
}

test("seven civil days start at the loaded anchor, not Monday or UTC today", () => {
  const view = initial();
  assert.deepEqual(view.dayIds, [
    "2027-03-14",
    "2027-03-15",
    "2027-03-16",
    "2027-03-17",
    "2027-03-18",
    "2027-03-19",
    "2027-03-20",
  ]);
  assert.equal(view.selection.selectedDate, week.localDate);
  assert.equal(view.selection.anchor, week.localDate);
  assert.equal(view.selection.timeZone, week.timeZone);
  assert.deepEqual(view.group.entries, []);
});

test("in-range selection changes only the view, not the request anchor or DTO", () => {
  const entry = visit(
    "a",
    "2027-03-17T14:00:00.000Z",
    "2027-03-17T15:00:00.000Z",
  );
  const data = { ...week, entries: [entry] };
  const before = structuredClone(data);
  Object.freeze(entry);
  Object.freeze(data.entries);
  Object.freeze(data);
  const first = initial(data);
  Object.freeze(first.selection);
  const chosen = buildWeekDayView(data, first.selection, "2027-03-17");
  assert.equal(chosen?.selection.selectedDate, "2027-03-17");
  assert.equal(chosen?.selection.anchor, week.localDate);
  assert.equal(chosen?.group.entries[0], entry);
  assert.deepEqual(chosen?.dayIds, first.dayIds);
  assert.deepEqual(data, before);
  assert.equal(first.selection.selectedDate, week.localDate);
  // The existing arrow arithmetic still starts from the same anchor.
  const next = new Date(
    Date.parse(data.localDate + "T00:00:00Z") + 7 * 86400000,
  );
  assert.equal(next.toISOString().slice(0, 10), "2027-03-21");
});

test("out-of-range, invalid, and unexpected legacy dates are not selectable", () => {
  const unexpected = visit(
    "extra",
    "2027-03-21T12:00:00.000Z",
    "2027-03-21T13:00:00.000Z",
  );
  const data = { ...legacy, entries: [unexpected] };
  const first = initial(data);
  assert.equal(groupCalendar(data).length, 8);
  assert.equal(first.dayIds.length, 7);
  const selected = buildWeekDayView(data, first.selection, "2027-03-16");
  assert.ok(selected);
  for (const date of [
    "2027-03-13",
    "2027-03-21",
    "2027-02-30",
    "",
    "not-a-date",
  ]) {
    assert.equal(
      buildWeekDayView(data, selected.selection, date)?.selection.selectedDate,
      "2027-03-16",
    );
  }
});

test("branch, anchor and timezone changes reset even when dates overlap", () => {
  const chosen = buildWeekDayView(week, initial().selection, "2027-03-17");
  assert.ok(chosen);
  for (const data of [
    { ...legacy, locationId: "synthetic-branch-b" },
    { ...legacy, localDate: "2027-03-15" },
    { ...legacy, timeZone: "Europe/Moscow" },
  ]) {
    const next = buildWeekDayView(data, chosen.selection, "2027-03-17");
    assert.equal(next?.selection.selectedDate, data.localDate);
    assert.equal(next?.selection.locationId, data.locationId);
    assert.equal(next?.selection.anchor, data.localDate);
    assert.equal(next?.selection.timeZone, data.timeZone);
  }
});

test("same-scope refresh preserves selection but uses only fresh records", () => {
  const first = initial();
  const chosen = buildWeekDayView(week, first.selection, "2027-03-17");
  assert.ok(chosen);
  const newEntry = visit(
    "fresh",
    "2027-03-17T12:00:00.000Z",
    "2027-03-17T13:00:00.000Z",
  );
  const fresh = buildWeekDayView(
    { ...week, entries: [newEntry] },
    chosen.selection,
  );
  assert.equal(fresh?.selection.selectedDate, "2027-03-17");
  assert.deepEqual(fresh?.group.entries, [newEntry]);
  assert.deepEqual(buildWeekDayView(week, fresh?.selection)?.group.entries, []);
});

test("no loaded week is distinct from a loaded day with zero visits", () => {
  const first = initial();
  assert.equal(buildWeekDayView(null, first.selection), null);
  assert.equal(buildWeekDayView({ ...week, days: 1 }, first.selection), null);
  assert.deepEqual(first.group.entries, []);
});

test("midnight and spring DST preserve the existing once-per-week grouping", () => {
  const carry = visit(
    "carry",
    "2027-03-14T04:30:00.000Z",
    "2027-03-14T05:15:00.000Z",
  );
  const cross = visit(
    "cross",
    "2027-03-15T03:30:00.000Z",
    "2027-03-15T04:30:00.000Z",
  );
  const next = visit(
    "next",
    "2027-03-15T04:00:00.000Z",
    "2027-03-15T05:00:00.000Z",
  );
  const data = { ...week, entries: [carry, cross, next] };
  const first = initial(data);
  assert.deepEqual(first.group.entries, [carry, cross]);
  const second = buildWeekDayView(data, first.selection, "2027-03-15");
  assert.deepEqual(second?.group.entries, [next]);
  const entries = first.dayIds.flatMap(
    (date) =>
      buildWeekDayView(data, first.selection, date)?.group.entries ?? [],
  );
  assert.deepEqual(entries, data.entries);
});

test("repeated autumn hour retains both original visits and server instants", () => {
  const early = visit(
    "early",
    "2027-11-07T05:30:00.000Z",
    "2027-11-07T05:45:00.000Z",
  );
  const late = visit(
    "late",
    "2027-11-07T06:30:00.000Z",
    "2027-11-07T06:45:00.000Z",
  );
  const data: OwnerCalendar = {
    ...week,
    localDate: "2027-11-06",
    rangeStartAt: "2027-11-06T04:00:00.000Z",
    rangeEndAt: "2027-11-13T05:00:00.000Z",
    entries: [early, late],
  };
  assert.deepEqual(
    buildWeekDayView(data, initial(data).selection, "2027-11-07")?.group
      .entries,
    [early, late],
  );
});

test("civil-date options cross leap day and year boundary without moving anchor", () => {
  for (const [anchor, last] of [
    ["2028-02-26", "2028-03-03"],
    ["2027-12-29", "2028-01-04"],
  ] as const) {
    const data = { ...legacy, localDate: anchor };
    const first = initial(data);
    assert.equal(first.dayIds.at(-1), last);
    const selected = buildWeekDayView(data, first.selection, last);
    assert.equal(selected?.selection.anchor, anchor);
    assert.equal(selected?.selection.selectedDate, last);
  }
});
