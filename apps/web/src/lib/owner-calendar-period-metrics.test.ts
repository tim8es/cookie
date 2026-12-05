import assert from "node:assert/strict";
import test from "node:test";
import type { OwnerCalendar, OwnerCalendarEntry } from "./owner-calendar-api";
import { calendarPeriodMetrics } from "./owner-calendar-presentation";

test("calendar metrics count confirmed visits, clip duration and use stable staff IDs", () => {
  const row = (
    id: string,
    startAt: string,
    endAt: string,
    status: OwnerCalendarEntry["status"] = "Confirmed",
    staffId = "a",
  ): OwnerCalendarEntry => ({
    id,
    startAt,
    endAt,
    status,
    staffId,
    staffName: "Same name",
    serviceName: "Synthetic service",
    priceKopecks: "0",
  });
  // A 23-hour branch day (DST), including carry-in and carry-out visits.
  const day: OwnerCalendar = {
    locationId: "fixture",
    localDate: "2027-03-14",
    days: 1,
    timeZone: "America/New_York",
    rangeStartAt: "2027-03-14T05:00:00.000Z",
    rangeEndAt: "2027-03-15T04:00:00.000Z",
    entries: [
      row("1", "2027-03-14T04:30:00Z", "2027-03-14T05:30:00Z"),
      row("2", "2027-03-14T12:00:00Z", "2027-03-14T13:00:00Z"),
      row(
        "3",
        "2027-03-15T03:30:00Z",
        "2027-03-15T04:30:00Z",
        "Confirmed",
        "b",
      ),
      ...(
        [
          "CancelledByClient",
          "CancelledByBusiness",
          "Completed",
          "NoShow",
        ] as const
      ).map((status) =>
        row(
          status,
          "2027-03-14T14:00:00Z",
          "2027-03-14T15:00:00Z",
          status,
          "c",
        ),
      ),
    ],
  };
  const values = (data: OwnerCalendar) =>
    calendarPeriodMetrics(data).map((m) => m.value);
  assert.deepEqual(values(day), ["3", "2 ч 0 мин", "2"]);
  assert.deepEqual(
    values({
      ...day,
      days: 7,
      rangeEndAt: "2027-03-21T04:00:00.000Z",
      entries: [
        ...day.entries,
        row("4", "2027-03-20T12:00:00Z", "2027-03-20T12:45:00Z"),
      ],
    }),
    ["4", "3 ч 15 мин", "2"],
  );
  assert.deepEqual(values({ ...day, entries: [] }), ["0", "0 ч 0 мин", "0"]);
  const legacy = { ...day.entries[0]! };
  delete legacy.staffId;
  assert.deepEqual(
    values({ ...day, entries: [legacy, ...day.entries.slice(1)] }),
    ["3", "2 ч 0 мин", "—"],
  );
  const legacyFeed = { ...day };
  delete legacyFeed.rangeStartAt;
  delete legacyFeed.rangeEndAt;
  assert.deepEqual(values(legacyFeed), ["3", "—", "2"]);
  assert.equal(calendarPeriodMetrics(day)[2]?.label, "Мастера с записями");
});
