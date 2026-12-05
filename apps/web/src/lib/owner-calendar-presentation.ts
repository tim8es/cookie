import type { OwnerCalendar } from "./owner-calendar-api";
import type { DayOption, MetricItem } from "./components/rhythm/contracts.js";

const DAY = 86_400_000;
const MIN = "2000-01-01";
const MAX = "2099-12-24";
const full = new Intl.DateTimeFormat("ru-RU", {
  timeZone: "UTC",
  dateStyle: "full",
});
const weekday = new Intl.DateTimeFormat("ru-RU", {
  timeZone: "UTC",
  weekday: "short",
});
const heading = new Intl.DateTimeFormat("ru-RU", {
  timeZone: "UTC",
  day: "numeric",
  month: "short",
});

/** Civil dates only: the branch's calendar date is already supplied by the caller.
 * Day uses a Monday-based strip. Week retains the existing seven-day read window.
 */
export function calendarDateOptions(
  date: string,
  week: boolean,
  disabled: boolean,
): DayOption[] {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return [];
  const selected = new Date(date + "T00:00:00Z");
  if (
    !Number.isFinite(selected.getTime()) ||
    selected.toISOString().slice(0, 10) !== date
  )
    return [];
  const start =
    selected.getTime() - (week ? 0 : (selected.getUTCDay() + 6) % 7) * DAY;
  return Array.from({ length: 7 }, (_, index) => {
    const value = new Date(start + index * DAY);
    const id = value.toISOString().slice(0, 10);
    return {
      id,
      label: full.format(value),
      weekday: weekday.format(value),
      day: String(value.getUTCDate()),
      disabled: disabled || id < MIN || id > MAX,
    };
  });
}

export function calendarWeekHeading(id: string): string {
  const date = new Date(id + "T00:00:00Z");
  return Number.isFinite(date.getTime())
    ? weekday.format(date) + " · " + heading.format(date)
    : id;
}

/** The authorized day/week feed includes overlapping visits, not availability. */
export function calendarPeriodMetrics(data: OwnerCalendar): MetricItem[] {
  const active = data.entries.filter((entry) => entry.status === "Confirmed");
  const from = Date.parse(data.rangeStartAt ?? "");
  const to = Date.parse(data.rangeEndAt ?? "");
  // Older servers omit range bounds: do not infer a 24-hour local day (DST).
  const minutes =
    active.length === 0
      ? 0
      : Number.isFinite(from) && Number.isFinite(to) && to > from
        ? active.reduce(
            (sum, entry) =>
              sum +
              Math.max(
                0,
                Math.min(to, Date.parse(entry.endAt)) -
                  Math.max(from, Date.parse(entry.startAt)),
              ),
            0,
          ) / 60_000
        : null;
  const staff = active.every((entry) => entry.staffId !== undefined)
    ? new Set(active.map((entry) => entry.staffId)).size
    : null;
  const duration =
    minutes === null
      ? "—"
      : Math.floor(minutes / 60) +
        " ч " +
        new Intl.NumberFormat("ru-RU", {
          maximumFractionDigits: 2,
        }).format(minutes % 60) +
        " мин";
  return [
    {
      id: "visits",
      label: "Подтверждённые записи",
      value: String(active.length),
    },
    { id: "duration", label: "Забронировано", value: duration },
    {
      id: "staff",
      label: "Мастера с записями",
      value: staff === null ? "—" : String(staff),
    },
  ];
}
