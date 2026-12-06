<script lang="ts">
  import ActionButton from "../components/rhythm/ActionButton.svelte";
  import { Input } from "../components/ui/input/index.js";
  import { projectScheduleWeek, scheduleMonday, shiftCivilDate, type ScheduleShift } from "../schedule-week";
  import { validPreviewDate } from "../slot-preview-validation";

  export let shifts: readonly ScheduleShift[];
  export let names: ReadonlyMap<string, string>;
  export let branches: ReadonlyMap<string, string>;
  export let zones: ReadonlyMap<string, string | null | undefined>;
  export let incomplete: boolean;
  export let displayTime: (instant: string, locationId: string) => string;

  let anchor = new Date().toISOString().slice(0, 10);
  $: week = projectScheduleWeek(anchor, shifts, zones);
  $: monday = scheduleMonday(anchor);
  const label = new Intl.DateTimeFormat("ru-RU", {
    timeZone: "UTC", weekday: "short", day: "numeric", month: "short",
  });
  function changeWeek(amount: number): void {
    const next = shiftCivilDate(scheduleMonday(anchor), amount * 7);
    if (validPreviewDate(next) && next >= "1900-01-01" && next <= "2099-12-24") anchor = next;
  }
  function chooseDate(value: string): void {
    if (validPreviewDate(value) && value >= "1900-01-01" && value <= "2099-12-24") anchor = value;
  }
</script>

<section class="card schedule-week" aria-label="Недельный график">
  <div class="week-toolbar">
    <h2>Неделя</h2>
    <div class="week-controls">
      <ActionButton label="Предыдущая неделя" onclick={() => changeWeek(-1)} disabled={monday <= "1900-01-07"}>‹</ActionButton>
      <label class="field">Дата недели
        <Input type="date" value={anchor} min="1900-01-01" max="2099-12-24"
          onchange={(event) => chooseDate(event.currentTarget.value)} />
      </label>
      <ActionButton label="Следующая неделя" onclick={() => changeWeek(1)} disabled={monday >= "2099-12-18"}>›</ActionButton>
    </div>
  </div>
  <p class="owner-form-note">Смены из текущей серверной выдачи. Даты — по часовому поясу каждого филиала. Пустая ячейка не означает выходной или свободное время.</p>
  {#if incomplete}
    <p role="status">Выдача неполная: часть смен может отсутствовать.</p>
  {/if}
  {#if week.unknownZoneCount}
    <p role="status">Не показано в сетке: {week.unknownZoneCount} смен без подтверждённого часового пояса. Проверьте список ниже.</p>
  {/if}
  {#snippet tile(shift: ScheduleShift)}
    <div class="week-tile" class:published={shift.active} data-week-state={shift.active ? "published" : "draft"}>
      <strong>{branches.get(shift.locationId) ?? "Филиал"}</strong>
      <span>{displayTime(shift.startAt, shift.locationId)} — {displayTime(shift.endAt, shift.locationId)}</span>
      <small>{shift.active ? "Опубликована в тестовом контуре" : "Черновик"}</small>
    </div>
  {/snippet}
  {#if week.rows.length}
    <div class="week-desktop" role="table" aria-label="Смены по мастерам и дням">
      <div class="week-row week-heading" role="row">
        <span role="columnheader">Мастер</span>
        {#each week.days as date (date)}
          <span role="columnheader">{label.format(new Date(date + "T00:00:00Z"))}</span>
        {/each}
      </div>
      {#each week.rows as row (row.staffId)}
        <div class="week-row" role="row">
          <strong role="rowheader">{names.get(row.staffId) ?? "Мастер"}</strong>
          {#each row.cells as cell (cell.date)}
            <div class="week-cell" role="cell" data-week-date={cell.date}>
              {#each cell.shifts as shift (shift.shiftId + ":" + shift.active)}
                {@render tile(shift)}
              {:else}
                <span class="week-empty" aria-label="Нет данных о смене">—</span>
              {/each}
            </div>
          {/each}
        </div>
      {/each}
    </div>
    <div class="week-mobile">
      {#each week.days as date, index (date)}
        <section class="week-mobile-day" aria-label={label.format(new Date(date + "T00:00:00Z"))} data-week-date={date}>
          <h3>{label.format(new Date(date + "T00:00:00Z"))}</h3>
          {#each week.rows.filter(row => row.cells[index]?.shifts.length) as row (row.staffId)}
            <div class="week-mobile-person">
              <strong>{names.get(row.staffId) ?? "Мастер"}</strong>
              {#each row.cells[index]?.shifts ?? [] as shift (shift.shiftId + ":" + shift.active)}
                {@render tile(shift)}
              {/each}
            </div>
          {:else}
            <p class="week-empty">Нет смен в текущей выдаче</p>
          {/each}
        </section>
      {/each}
    </div>
  {:else}
    <p role="status">На выбранной неделе нет смен в текущей выдаче.</p>
  {/if}
</section>

<style>
  .schedule-week { min-width: 0; margin-bottom: 16px; }
  .week-toolbar, .week-controls {
    display: flex;
    align-items: end;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 12px;
    min-width: 0;
  }
  .week-toolbar h2 { margin: 0; }
  .week-controls .field { margin: 0; min-width: 0; }
  .week-desktop {
    display: none;
    border: 1px solid var(--rhythm-line);
    border-radius: var(--rhythm-panel-radius);
    overflow: hidden;
  }
  .week-row {
    display: grid;
    grid-template-columns: minmax(90px, 1.1fr) repeat(7, minmax(0, 1fr));
  }
  .week-row > :is(span, strong, div) {
    min-width: 0;
    padding: 8px;
    border-bottom: 1px solid var(--rhythm-line);
    overflow-wrap: anywhere;
  }
  .week-row > :not(:last-child) { border-right: 1px solid var(--rhythm-line); }
  .week-heading { background: var(--rhythm-canvas); font-size: 12px; }
  .week-cell, .week-mobile-person { display: grid; align-content: start; gap: 6px; }
  .week-tile {
    display: grid;
    gap: 3px;
    padding: 6px;
    border-radius: var(--rhythm-radius);
    background: var(--rhythm-canvas);
    font-size: 12px;
    overflow-wrap: anywhere;
  }
  .week-tile.published { background: var(--rhythm-selected); color: var(--rhythm-on-selected); }
  .week-empty { color: var(--rhythm-muted); font-size: 12px; }
  .week-mobile { display: grid; gap: 12px; }
  .week-mobile-day { border-top: 1px solid var(--rhythm-line); padding-top: 8px; }
  .week-mobile-day h3 { margin: 0 0 8px; font-size: 14px; }
  .week-mobile-person { margin-bottom: 8px; }
  @media (min-width: 1100px) {
    .week-desktop { display: block; }
    .week-mobile { display: none; }
  }
</style>
