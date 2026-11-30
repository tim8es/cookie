/** Validate a civil date without using the browser's local timezone. */
export function validPreviewDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    return false;
  const timestamp = Date.parse(value + "T00:00:00Z");
  return (
    Number.isFinite(timestamp) &&
    new Date(timestamp).toISOString().slice(0, 10) === value
  );
}

/** After DTO validation, enforce the server's ordered, branch-local day contract.
 * Compare UTC starts, not display labels: repeated DST hours are distinct slots.
 * The end of an appointment may legitimately be on the following local day.
 */
export function validPreviewStarts(
  slots: readonly { readonly startAt: string }[],
  date: string,
  timeZone: string,
): boolean {
  try {
    const formatter = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      calendar: "iso8601",
      numberingSystem: "latn",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    let previous = "";
    for (const { startAt } of slots) {
      if (startAt <= previous) return false;
      const parts = formatter.formatToParts(new Date(startAt));
      const field = (kind: string) =>
        parts.find((part) => part.type === kind)?.value ?? "";
      const local =
        field("year") + "-" + field("month") + "-" + field("day");
      if (local !== date) return false;
      previous = startAt;
    }
    return true;
  } catch {
    return false;
  }
}
