import assert from "node:assert/strict";
import test from "node:test";
import {
  calendarDateOptions,
  calendarWeekHeading,
} from "./owner-calendar-presentation";

const ids = (date: string, week: boolean) =>
  calendarDateOptions(date, week, false).map((day) => day.id);

test("day strip is Monday through Sunday across a month boundary", () => {
  assert.deepEqual(ids("2026-12-01", false), [
    "2026-11-30",
    "2026-12-01",
    "2026-12-02",
    "2026-12-03",
    "2026-12-04",
    "2026-12-05",
    "2026-12-06",
  ]);
});

test("week preserves the existing seven-day server period across DST", () => {
  assert.deepEqual(ids("2027-03-14", true), [
    "2027-03-14",
    "2027-03-15",
    "2027-03-16",
    "2027-03-17",
    "2027-03-18",
    "2027-03-19",
    "2027-03-20",
  ]);
});

test("locked and out-of-range days are disabled", () => {
  assert.ok(
    calendarDateOptions("2026-12-01", false, true).every((day) => day.disabled),
  );
  assert.deepEqual(
    calendarDateOptions("2099-12-24", true, false).map((day) => day.disabled),
    [false, true, true, true, true, true, true],
  );
  assert.ok(
    calendarDateOptions("2000-01-01", false, false)
      .slice(0, 5)
      .every((day) => day.disabled),
  );
});

test("invalid dates do not produce selectable options", () => {
  assert.deepEqual(calendarDateOptions("", false, false), []);
  assert.deepEqual(calendarDateOptions("2026-02-30", false, false), []);
  assert.equal(calendarWeekHeading("unexpected"), "unexpected");
});

test("week column heading identifies the actual month", () => {
  assert.notEqual(
    calendarWeekHeading("2026-11-30"),
    calendarWeekHeading("2026-12-30"),
  );
  assert.match(calendarWeekHeading("2026-12-01"), /1/);
});
