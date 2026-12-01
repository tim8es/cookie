/** Presentation only: derive both civil dates from authoritative instants.
 * Offset labels distinguish repeated wall-clock hours at a DST transition.
 */
export function formatCustomerInterval(
  startAt: string,
  endAt: string,
  timeZone: string,
): string {
  const calendar = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    calendar: "iso8601",
    numberingSystem: "latn",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const clock = new Intl.DateTimeFormat("ru-RU", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "shortOffset",
  });
  function date(value: string): string {
    const parts = calendar.formatToParts(new Date(value));
    const field = (type: string) =>
      parts.find((part) => part.type === type)?.value ?? "";
    return field("year") + "-" + field("month") + "-" + field("day");
  }
  const startDay = date(startAt);
  const endDay = date(endAt);
  const start = clock.format(new Date(startAt));
  const end = clock.format(new Date(endAt));
  return (
    startDay +
    " · " +
    start +
    " – " +
    (startDay === endDay ? "" : endDay + " · ") +
    end
  );
}
