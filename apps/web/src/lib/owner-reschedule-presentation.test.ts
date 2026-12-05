import assert from "node:assert/strict";
import test from "node:test";
import {
  browseMonth,
  chooseDate,
  chooseSlot,
  currentSlots,
  dateStatus,
  intervalLabel,
  monthCells,
  reloadDate,
  selectedInterval,
  selectionLocked,
  shiftMonth,
  slotGroups,
  type RescheduleViewInput,
} from "./owner-reschedule-presentation.js";

const first = {
  startAt: "2026-11-01T05:30:00.000Z",
  endAt: "2026-11-01T05:50:00.000Z",
};
const second = {
  startAt: "2026-11-01T06:30:00.000Z",
  endAt: "2026-11-01T06:50:00.000Z",
};
const original = {
  startAt: "2026-11-01T08:00:00.000Z",
  endAt: "2026-11-01T08:20:00.000Z",
};
const state: RescheduleViewInput = {
  month: "2026-11",
  date: "2026-11-01",
  timeZone: "America/New_York",
  originalStartAt: original.startAt,
  slots: {
    localDate: "2026-11-01",
    timeZone: "America/New_York",
    slots: [first, second, original],
  },
  slotId: "",
  pendingStartAt: null,
  disabled: false,
  slotsBusy: false,
  busy: false,
  uncertain: false,
  slotsError: "",
};

test("civil month geometry is independent of timezone, leap day and year rollover", () => {
  assert.deepEqual(monthCells("2026-11").slice(0, 7), [
    null,
    null,
    null,
    null,
    null,
    null,
    "2026-11-01",
  ]);
  assert.equal(monthCells("2028-02").at(-1), "2028-02-29");
  assert.equal(monthCells("2027-02").at(-1), "2027-02-28");
  assert.deepEqual(monthCells("2026-13"), []);
  assert.equal(shiftMonth("2026-12", 1), "2027-01");
  assert.equal(shiftMonth("2027-01", -1), "2026-12");
});

test("only selected date with matching server response has known availability", () => {
  assert.equal(dateStatus(state, state.date), "Есть интервалы");
  assert.equal(dateStatus(state, "2026-11-02"), "Не проверено");
  assert.equal(
    dateStatus({ ...state, slots: null }, state.date),
    "Не проверено",
  );
  assert.equal(
    dateStatus({ ...state, slotsBusy: true }, state.date),
    "Проверяем",
  );
  assert.equal(
    dateStatus(
      {
        ...state,
        slots: {
          localDate: state.date,
          timeZone: state.timeZone,
          slots: [original],
        },
      },
      state.date,
    ),
    "Нет интервалов",
  );
});

test("month browsing emits only month changes; date gesture emits one callback", () => {
  const months: string[] = [],
    dates: string[] = [];
  browseMonth(state, 1, (month) => months.push(month));
  chooseDate(state, state.date, (date) => dates.push(date));
  chooseDate(state, "2026-12-01", (date) => dates.push(date));
  chooseDate(state, "2026-11-31", (date) => dates.push(date));
  chooseDate(state, "2026-11-02", (date) => dates.push(date));
  assert.deepEqual(months, ["2026-12"]);
  assert.deepEqual(dates, ["2026-11-02"]);
});

test("late, failed or wrong-zone slots cannot be rendered or selected", () => {
  for (const invalid of [
    { ...state, date: "2026-11-02" },
    { ...state, timeZone: "Europe/Moscow" },
    { ...state, slotsError: "conflict" },
    { ...state, slotsBusy: true },
  ]) {
    assert.equal(currentSlots(invalid), null);
    assert.equal(selectedInterval({ ...invalid, slotId: first.startAt }), null);
    chooseSlot(invalid, first.startAt, () =>
      assert.fail("stale slot callback"),
    );
  }
});

test("original slot is excluded; DST repeated hours retain distinct UTC IDs and offsets", () => {
  assert.deepEqual(currentSlots(state), [first, second]);
  assert.deepEqual(slotGroups(currentSlots(state) ?? [], state.timeZone), [
    { label: "Утро", slots: [first, second] },
  ]);
  assert.notEqual(
    intervalLabel(first, state.timeZone),
    intervalLabel(second, state.timeZone),
  );
  const chosen: string[] = [];
  chooseSlot(state, original.startAt, (id) => chosen.push(id));
  chooseSlot(state, "10:30", (id) => chosen.push(id));
  chooseSlot(state, second.startAt, (id) => chosen.push(id));
  assert.deepEqual(chosen, [second.startAt]);
});

test("pending command, busy, unknown and disabled block all selection/reload callbacks", () => {
  for (const locked of [
    { ...state, pendingStartAt: second.startAt },
    { ...state, busy: true },
    { ...state, uncertain: true },
    { ...state, slotsBusy: true },
    { ...state, disabled: true },
  ]) {
    assert.equal(selectionLocked(locked), true);
    const reject = () => assert.fail("locked selection callback");
    browseMonth(locked, 1, reject);
    chooseDate(locked, "2026-11-02", reject);
    chooseSlot(locked, first.startAt, reject);
    reloadDate(locked, reject);
  }
  assert.equal(
    selectedInterval({
      ...state,
      pendingStartAt: second.startAt,
      slotId: first.startAt,
    })?.startAt,
    second.startAt,
  );
});

test("explicit reload is a single callback, not a month or slot query", () => {
  let calls = 0;
  reloadDate(state, () => calls++);
  assert.equal(calls, 1);
});
