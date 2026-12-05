import type { OwnerCalendar } from "./owner-calendar-api";
import { groupCalendar, type CalendarGroup } from "./owner-calendar-groups";

/** Transient presentation state, not a calendar request or a booking target. */
export interface WeekDaySelection {
  readonly locationId: string;
  readonly anchor: string;
  readonly timeZone: string;
  readonly selectedDate: string;
}

export interface WeekDayView {
  readonly selection: WeekDaySelection;
  readonly dayIds: readonly string[];
  readonly group: CalendarGroup;
}

/**
 * Project an already authorized seven-day feed without changing its anchor.
 * A new branch, anchor or zone starts at the first day. Same-scope refreshes
 * retain the selection; callers must clear it when leaving week mode/session.
 * A requested day is accepted only within the current selection's scope.
 */
export function buildWeekDayView(
  data: OwnerCalendar | null,
  previous: WeekDaySelection | null = null,
  requestedDate?: string,
): WeekDayView | null {
  if (!data || data.days !== 7) return null;

  // groupCalendar pre-creates seven civil-date groups in anchor order, then
  // assigns each record once by branch-local start date (carry-in to first).
  // Its additional unexpected-date groups remain in the main calendar but
  // must not become selectable dates outside the loaded seven-day range.
  const groups = groupCalendar(data).slice(0, data.days);
  const dayIds = groups.map((group) => group.id);
  const sameScope =
    previous !== null &&
    previous.locationId === data.locationId &&
    previous.anchor === data.localDate &&
    previous.timeZone === data.timeZone;

  let selectedDate = data.localDate;
  if (sameScope && dayIds.includes(previous.selectedDate)) {
    selectedDate = previous.selectedDate;
  }
  if (sameScope && requestedDate && dayIds.includes(requestedDate)) {
    selectedDate = requestedDate;
  }
  const group = groups.find((item) => item.id === selectedDate);
  if (!group) return null;

  return {
    selection: {
      locationId: data.locationId,
      anchor: data.localDate,
      timeZone: data.timeZone,
      selectedDate,
    },
    dayIds,
    group,
  };
}
