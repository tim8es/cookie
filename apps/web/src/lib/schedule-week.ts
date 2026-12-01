import type { ShiftPlan } from "./shift-plans-api";
import type { PublishedShift } from "./staging-shift-publication-api";
import { validPreviewDate } from "./slot-preview-validation";

export type ScheduleShift = ShiftPlan | PublishedShift;
export interface WeekCell {
  readonly date: string;
  readonly shifts: readonly ScheduleShift[];
}
export interface WeekRow {
  readonly staffId: string;
  readonly cells: readonly WeekCell[];
}

export function shiftCivilDate(date: string, days: number): string {
  if (!validPreviewDate(date)) throw new Error("Invalid civil date");
  const value = new Date(date + "T00:00:00Z");
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

export function scheduleMonday(date: string): string {
  if (!validPreviewDate(date)) throw new Error("Invalid civil date");
  const day = new Date(date + "T00:00:00Z").getUTCDay();
  return shiftCivilDate(date, -((day + 6) % 7));
}

export function projectScheduleWeek(
  anchor: string,
  shifts: readonly ScheduleShift[],
  zones: ReadonlyMap<string, string | null | undefined>,
): { days: string[]; rows: WeekRow[]; unknownZoneCount: number } {
  const monday = scheduleMonday(anchor);
  const days = Array.from({ length: 7 }, (_, i) => shiftCivilDate(monday, i));
  const rows = new Map<string, Map<string, ScheduleShift[]>>();
  const formatters = new Map<string, Intl.DateTimeFormat>();
  let unknownZoneCount = 0;
  for (const shift of shifts) {
    const zone = zones.get(shift.locationId);
    let first: string;
    let last: string;
    try {
      if (!zone) throw new Error("Unknown zone");
      let formatter = formatters.get(zone);
      if (!formatter) {
        formatter = new Intl.DateTimeFormat("en-GB", {
          timeZone: zone,
          calendar: "iso8601",
          numberingSystem: "latn",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        });
        formatters.set(zone, formatter);
      }
      const date = (instant: number) => {
        const parts = formatter.formatToParts(new Date(instant));
        const field = (kind: string) =>
          parts.find((part) => part.type === kind)?.value ?? "";
        return field("year") + "-" + field("month") + "-" + field("day");
      };
      first = date(Date.parse(shift.startAt));
      // Half-open interval: an end at midnight does not occupy the next day.
      last = date(Date.parse(shift.endAt) - 1);
    } catch {
      unknownZoneCount++;
      continue;
    }
    for (const day of days) {
      if (day < first || day > last) continue;
      let row = rows.get(shift.staffId);
      if (!row) {
        row = new Map();
        rows.set(shift.staffId, row);
      }
      const cell = row.get(day) ?? [];
      cell.push(shift);
      row.set(day, cell);
    }
  }
  return {
    days,
    rows: [...rows].map(([staffId, row]) => ({
      staffId,
      cells: days.map((date) => ({
        date,
        shifts: (row.get(date) ?? []).sort(
          (a, b) =>
            Date.parse(a.startAt) - Date.parse(b.startAt) ||
            a.shiftId.localeCompare(b.shiftId),
        ),
      })),
    })),
    unknownZoneCount,
  };
}
