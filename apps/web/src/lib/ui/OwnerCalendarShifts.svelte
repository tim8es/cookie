<script lang="ts">
  import { onMount } from "svelte";
  import ScheduleRow from "../components/rhythm/ScheduleRow.svelte";
  import ActionButton from "../components/rhythm/ActionButton.svelte";
  import OwnerReadPlaceholder from "./OwnerReadPlaceholder.svelte";
  import type { OwnerCalendar } from "../owner-calendar-api";
  import type { VerifiedOwnerSession } from "../owner-auth";
  import type { OwnerReads } from "../owner-reads";
  import { shiftsForCalendar } from "../owner-calendar-shifts";
  import { readPublishedShifts, type PublishedShift } from "../staging-shift-publication-api";

  export let data: OwnerCalendar;
  export let session: VerifiedOwnerSession;
  export let reads: OwnerReads;
  export let onSnapshot: (calendar: OwnerCalendar, shifts: PublishedShift[], names: ReadonlyMap<string, string>) => void = () => {};

  let generation = 0;
  let loading = true;
  let error = "";
  let shifts: PublishedShift[] = [];
  let names = new Map<string, string>();
  let hasMore = false;
  $: clock = new Intl.DateTimeFormat("ru-RU", {
    timeZone: data.timeZone, dateStyle: "short", timeStyle: "short",
  });

  async function load(): Promise<void> {
    const current = ++generation;
    loading = true;
    error = "";
    shifts = [];
    names = new Map();
    hasMore = false;
    onSnapshot(data, [], names);
    try {
      const [result, directory] = await Promise.all([
        readPublishedShifts(session, reads.fetch),
        reads.staff.load(),
      ]);
      if (generation !== current) return;
      if (Date.now() / 1000 >= session.expiresAtUnixSeconds) {
        error = "Срок сеанса истёк.";
        return;
      }
      shifts = shiftsForCalendar(data, result.published);
      names = new Map(directory.staff.map(member => [member.id, member.displayName]));
      hasMore = result.hasMore;
      onSnapshot(data, shifts, names);
    } catch {
      if (generation === current) error = "Не удалось подтвердить опубликованные смены. Повторите загрузку.";
    } finally {
      if (generation === current) loading = false;
    }
  }

  onMount(() => {
    void load();
    return () => { generation++; };
  });
</script>

<section class="owner-calendar-shifts" aria-label="Опубликованные смены периода">
  <h3>Опубликованные смены</h3>
  <p class="owner-form-note">Только ещё не завершившиеся смены, опубликованные в тестовом контуре. Это рабочие интервалы, а не свободные слоты: доступность услуги проверяется отдельно сервером.</p>
  {#if loading}
    <OwnerReadPlaceholder label="Загружаем рабочие смены…" />
  {:else if error}
    <p role="alert">{error}</p>
    <ActionButton onclick={() => void load()}>Повторить загрузку смен</ActionButton>
  {:else}
    {#if hasMore}
      <p role="status">Сервер вернул только ближайшие 200 смен. Данные выбранного периода могут быть неполными.</p>
    {/if}
    {#each shifts as shift (shift.shiftId)}
      <ScheduleRow schedule={{
        label: names.get(shift.staffId) ?? "Мастер (профиль недоступен)",
        period: clock.format(new Date(shift.startAt)) + " — " + clock.format(new Date(shift.endAt)),
        status: "Опубликована в тестовом контуре",
      }} />
    {:else}
      <p>В полученной выдаче нет опубликованных смен, пересекающих выбранный период.</p>
    {/each}
  {/if}
</section>
