import type { OwnerCalendar } from "./owner-calendar-api";
import type { PublishedShift } from "./staging-shift-publication-api";

/** Select overlapping published windows, not available booking intervals. */
export function shiftsForCalendar(
  calendar: OwnerCalendar,
  shifts: readonly PublishedShift[],
): PublishedShift[] {
  const start = Date.parse(calendar.rangeStartAt ?? "");
  const end = Date.parse(calendar.rangeEndAt ?? "");
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    return [];
  }
  return shifts
    .filter(
      (shift) =>
        shift.active &&
        shift.locationId === calendar.locationId &&
        Date.parse(shift.startAt) < end &&
        Date.parse(shift.endAt) > start,
    )
    .sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));
}
