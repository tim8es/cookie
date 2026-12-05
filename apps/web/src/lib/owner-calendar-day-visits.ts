import type { VisitDisplay } from "./components/rhythm/contracts.js";
import type { CalendarStatus, OwnerCalendar } from "./owner-calendar-api";

export interface DayVisit extends VisitDisplay {
  readonly id: string;
}

const statusNames: Record<CalendarStatus, string> = {
  Confirmed: "Подтверждена",
  CancelledByClient: "Отменена клиентом",
  CancelledByBusiness: "Отменена салоном",
  Completed: "Завершена",
  NoShow: "Неявка",
};

/** Project the selected date from the already authorized calendar feed; null is not an empty day. */
export function dayVisits(
  data: OwnerCalendar,
  locationId: string,
  localDate: string,
): DayVisit[] | null {
  if (data.locationId !== locationId) return null;
  if (data.days === 1) {
    if (data.localDate !== localDate) return null;
  } else {
    const anchor = Date.parse(data.localDate + "T00:00:00Z");
    const selected = Date.parse(localDate + "T00:00:00Z");
    if (
      !Number.isFinite(anchor) ||
      !Number.isFinite(selected) ||
      new Date(selected).toISOString().slice(0, 10) !== localDate ||
      selected < anchor ||
      selected >= anchor + data.days * 86_400_000
    ) {
      return null;
    }
  }
  const civil = new Intl.DateTimeFormat("en-GB", {
    timeZone: data.timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const clock = new Intl.DateTimeFormat("ru-RU", {
    timeZone: data.timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "shortOffset",
  });
  function dateOf(ms: number): string {
    const parts = civil.formatToParts(ms);
    const part = (type: string) => parts.find((p) => p.type === type)?.value;
    return `${part("year")}-${part("month")}-${part("day")}`;
  }

  return data.entries
    .filter((entry) => {
      const start = Date.parse(entry.startAt);
      const end = Date.parse(entry.endAt);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start)
        return false;
      // The server day uses half-open overlap, including a carry-in visit.
      // Weekly ranges span seven days; use branch-local civil dates for the selected day.
      if (data.days === 1 && data.rangeStartAt && data.rangeEndAt) {
        return (
          start < Date.parse(data.rangeEndAt) &&
          end > Date.parse(data.rangeStartAt)
        );
      }
      return dateOf(start) <= localDate && dateOf(end - 1) >= localDate;
    })
    .sort(
      (a, b) =>
        Date.parse(a.startAt) - Date.parse(b.startAt) ||
        a.id.localeCompare(b.id),
    )
    .map((entry) => {
      const start = Date.parse(entry.startAt);
      const startDate = dateOf(start);
      const time = clock.format(start);
      return {
        id: entry.id,
        time: startDate === localDate ? time : `${civil.format(start)} ${time}`,
        title: entry.serviceName,
        subtitle: entry.staffName,
        status: statusNames[entry.status],
      };
    });
}
