import assert from "node:assert/strict";
import test from "node:test";
import {
  projectScheduleWeek,
  scheduleMonday,
  shiftCivilDate,
  type ScheduleShift,
} from "./schedule-week";

function draft(
  shiftId: string,
  staffId: string,
  locationId: string,
  startAt: string,
  endAt: string,
): ScheduleShift {
  return {
    shiftId,
    staffId,
    locationId,
    startAt,
    endAt,
    active: false,
    revision: 0,
  };
}

test("civil week begins on Monday across year boundaries", () => {
  assert.equal(scheduleMonday("2027-01-01"), "2026-12-28");
  assert.equal(shiftCivilDate("2026-12-28", 6), "2027-01-03");
  assert.throws(() => scheduleMonday("2026-02-30"));
});

test("local midnight end is exclusive and overnight shifts span civil dates", () => {
  const shifts = [
    draft("a", "s", "east", "2026-12-06T20:00:00Z", "2026-12-06T21:00:00Z"),
    draft("b", "s", "east", "2026-12-06T20:00:00Z", "2026-12-06T22:00:00Z"),
  ];
  const week = projectScheduleWeek(
    "2026-12-07",
    shifts,
    new Map([["east", "Europe/Moscow"]]),
  );
  assert.deepEqual(
    week.rows[0]?.cells[0]?.shifts.map((s) => s.shiftId),
    ["b"],
  );
  assert.equal(week.rows[0]?.cells[1]?.shifts.length, 0);
});

test("distinct staff, multiple shifts and branch time zones retain identity", () => {
  const shifts = [
    draft(
      "late",
      "one",
      "east",
      "2026-12-06T22:00:00Z",
      "2026-12-06T23:00:00Z",
    ),
    draft(
      "early",
      "one",
      "east",
      "2026-12-06T21:00:00Z",
      "2026-12-06T22:00:00Z",
    ),
    draft(
      "west",
      "two",
      "west",
      "2026-12-07T01:00:00Z",
      "2026-12-07T02:00:00Z",
    ),
    draft(
      "unknown",
      "three",
      "unknown",
      "2026-12-07T01:00:00Z",
      "2026-12-07T02:00:00Z",
    ),
  ];
  const result = projectScheduleWeek(
    "2026-12-07",
    shifts,
    new Map([
      ["east", "Europe/Moscow"],
      ["west", "America/New_York"],
    ]),
  );
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0]?.staffId, "one");
  assert.deepEqual(
    result.rows[0]?.cells[0]?.shifts.map((s) => s.shiftId),
    ["early", "late"],
  );
  assert.equal(result.unknownZoneCount, 1);
});

test("DST fold keeps both UTC-ordered shifts on the same local day", () => {
  const shifts = [
    draft("second", "s", "ny", "2026-11-01T06:00:00Z", "2026-11-01T06:30:00Z"),
    draft("first", "s", "ny", "2026-11-01T05:00:00Z", "2026-11-01T05:30:00Z"),
  ];
  const result = projectScheduleWeek(
    "2026-11-01",
    shifts,
    new Map([["ny", "America/New_York"]]),
  );
  assert.deepEqual(
    result.rows[0]?.cells[6]?.shifts.map((s) => s.shiftId),
    ["first", "second"],
  );
});
