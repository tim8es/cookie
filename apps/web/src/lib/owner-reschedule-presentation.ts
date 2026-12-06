// Pure presentation model. No fetch, operation state, clock or request token.
export interface PresentationSlot {
  readonly startAt: string;
  readonly endAt: string;
}
export interface PresentationSlots {
  readonly localDate: string;
  readonly timeZone: string;
  readonly slots: readonly PresentationSlot[];
}
export interface RescheduleViewInput {
  readonly month: string;
  readonly date: string;
  readonly timeZone: string;
  readonly originalStartAt: string;
  readonly slots: PresentationSlots | null;
  readonly slotId: string;
  readonly pendingStartAt: string | null;
  readonly disabled: boolean;
  readonly slotsBusy: boolean;
  readonly busy: boolean;
  readonly uncertain: boolean;
  readonly slotsError: string;
}

const civil = (date: string) => new Date(date + "T00:00:00Z");
export function validCivilDate(date: string): boolean {
  const value = civil(date);
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(date) &&
    Number.isFinite(value.getTime()) &&
    value.toISOString().slice(0, 10) === date
  );
}
export function shiftMonth(month: string, delta: -1 | 1): string | null {
  if (!validCivilDate(month + "-01")) return null;
  const value = civil(month + "-01");
  value.setUTCMonth(value.getUTCMonth() + delta);
  const next = value.toISOString().slice(0, 7);
  return validCivilDate(next + "-01") ? next : null;
}
export function monthCells(month: string): (string | null)[] {
  if (!validCivilDate(month + "-01")) return [];
  const start = civil(month + "-01");
  const cells: (string | null)[] = Array.from(
    { length: (start.getUTCDay() + 6) % 7 },
    () => null,
  );
  for (
    const date = new Date(start);
    date.getUTCMonth() === start.getUTCMonth();
    date.setUTCDate(date.getUTCDate() + 1)
  ) {
    cells.push(date.toISOString().slice(0, 10));
  }
  return cells;
}
export const selectionLocked = (state: RescheduleViewInput): boolean =>
  state.disabled ||
  state.slotsBusy ||
  state.busy ||
  state.uncertain ||
  state.pendingStartAt !== null;

export function currentSlots(
  state: RescheduleViewInput,
): readonly PresentationSlot[] | null {
  if (
    state.slotsBusy ||
    state.slotsError ||
    !state.slots ||
    state.slots.localDate !== state.date ||
    state.slots.timeZone !== state.timeZone
  )
    return null;
  // The API parser has already verified the actual instants and their branch date.
  return state.slots.slots.filter(
    (slot) => slot.startAt !== state.originalStartAt,
  );
}
export function dateStatus(state: RescheduleViewInput, date: string): string {
  if (date !== state.date) return "Не проверено";
  if (state.slotsBusy) return "Проверяем";
  const slots = currentSlots(state);
  return slots === null
    ? "Не проверено"
    : slots.length
      ? "Есть интервалы"
      : "Нет интервалов";
}
export function selectedInterval(
  state: RescheduleViewInput,
): PresentationSlot | null {
  const id = state.pendingStartAt ?? state.slotId;
  return currentSlots(state)?.find((slot) => slot.startAt === id) ?? null;
}
export function slotGroups(slots: readonly PresentationSlot[], zone: string) {
  const clock = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hour: "2-digit",
    hourCycle: "h23",
  });
  const groups = [
    { label: "Утро", slots: [] as PresentationSlot[] },
    { label: "День", slots: [] as PresentationSlot[] },
    { label: "Вечер", slots: [] as PresentationSlot[] },
  ];
  for (const slot of slots) {
    const hour = Number(clock.format(new Date(slot.startAt)));
    groups[hour < 12 ? 0 : hour < 15 ? 1 : 2]?.slots.push(slot);
  }
  return groups.filter((group) => group.slots.length);
}
export function intervalLabel(slot: PresentationSlot, zone: string): string {
  const clock = new Intl.DateTimeFormat("ru-RU", {
    timeZone: zone,
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "shortOffset",
  });
  return `${clock.format(new Date(slot.startAt))} — ${clock.format(new Date(slot.endAt))}`;
}
// Only user gestures invoke these functions. No effects or automatic requests.
export function chooseDate(
  state: RescheduleViewInput,
  date: string,
  onDate: (date: string) => void,
): void {
  if (
    !selectionLocked(state) &&
    date !== state.date &&
    validCivilDate(date) &&
    date.startsWith(state.month + "-")
  )
    onDate(date);
}
export function chooseSlot(
  state: RescheduleViewInput,
  id: string,
  onSlot: (id: string) => void,
): void {
  if (
    !selectionLocked(state) &&
    id !== state.slotId &&
    currentSlots(state)?.some((slot) => slot.startAt === id)
  )
    onSlot(id);
}
export function browseMonth(
  state: RescheduleViewInput,
  delta: -1 | 1,
  onMonth: (month: string) => void,
): void {
  if (selectionLocked(state)) return;
  const month = shiftMonth(state.month, delta);
  if (month) onMonth(month);
}
export function reloadDate(
  state: RescheduleViewInput,
  onReload: () => void,
): void {
  if (!selectionLocked(state) && validCivilDate(state.date)) onReload();
}
