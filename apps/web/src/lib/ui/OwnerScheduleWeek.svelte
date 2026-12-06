<script lang="ts">
  import type { Snippet } from "svelte";
  import ActionButton from "../components/rhythm/ActionButton.svelte";
  import Avatar from "../components/rhythm/Avatar.svelte";
  import { Button } from "../components/ui/button/index.js";
  import { Input } from "../components/ui/input/index.js";
  import { projectScheduleWeek, scheduleMonday, shiftCivilDate, type ScheduleShift } from "../schedule-week";
  import { validPreviewDate } from "../slot-preview-validation";

  export let shifts: readonly ScheduleShift[];
  export let names: ReadonlyMap<string, string>;
  export let branches: ReadonlyMap<string, string>;
  export let zones: ReadonlyMap<string, string | null | undefined>;
  export let incomplete: boolean;
  export let filters: Snippet;
  export let displayTime: (instant: string, locationId: string) => string;

  let anchor = new Date().toISOString().slice(0, 10);
  let dateExpanded = false;
  $: week = projectScheduleWeek(anchor, shifts, zones);
  $: monday = scheduleMonday(anchor);
  $: sunday = shiftCivilDate(monday, 6);
  const rangeDay = new Intl.DateTimeFormat("ru-RU", {
    timeZone: "UTC", day: "numeric", month: "short",
  });
  $: weekRange = rangeDay.format(new Date(monday + "T00:00:00Z")) + " — " +
    rangeDay.format(new Date(sunday + "T00:00:00Z"));
  $: weekYear = monday.slice(0, 4) === sunday.slice(0, 4)
    ? monday.slice(0, 4) : monday.slice(0, 4) + " — " + sunday.slice(0, 4);
  const label = new Intl.DateTimeFormat("ru-RU", {
    timeZone: "UTC", weekday: "short", day: "numeric", month: "short",
  });
  const mobileDayLabel = new Intl.DateTimeFormat("ru-RU", {
    timeZone: "UTC", weekday: "short", month: "short",
  });
  function shortInterval(shift: ScheduleShift, zone: string | null | undefined): string {
    if (zone) {
      const start = new Date(shift.startAt), end = new Date(shift.endAt);
      const date = new Intl.DateTimeFormat("ru-RU", { timeZone: zone, dateStyle: "short" });
      const clock = new Intl.DateTimeFormat("ru-RU", {
        timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
      });
      if (date.format(start) === date.format(end)) return clock.format(start) + "–" + clock.format(end);
      return date.format(start) + " " + clock.format(start) + " — " + date.format(end) + " " + clock.format(end);
    }
    return displayTime(shift.startAt, shift.locationId) + " — " + displayTime(shift.endAt, shift.locationId);
  }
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
    <div class="week-controls">
      <ActionButton label="Предыдущая неделя" onclick={() => changeWeek(-1)} disabled={monday <= "1900-01-07"}>‹</ActionButton>
      <div class="week-range">
        <h2 class="week-range-static">{weekRange}</h2>
        <small class="week-range-static">{weekYear}</small>
        <Button
          type="button"
          variant="outline"
          class="rhythm-action rhythm-action--secondary week-date-toggle"
          aria-label={"Выбрать дату недели: " + weekRange + " " + weekYear}
          aria-expanded={dateExpanded}
          aria-controls="week-date-field"
          onclick={() => dateExpanded = !dateExpanded}
        >
          <span>
            {weekRange}
            <small>{weekYear} <span aria-hidden="true">⌄</span></small>
          </span>
        </Button>
      </div>
      <ActionButton label="Следующая неделя" onclick={() => changeWeek(1)} disabled={monday >= "2099-12-18"}>›</ActionButton>
      <label id="week-date-field" class="field" class:week-date-collapsed={!dateExpanded}>Дата недели
        <Input type="date" value={anchor} min="1900-01-01" max="2099-12-24"
          onchange={(event) => chooseDate(event.currentTarget.value)} />
      </label>
    </div>
    <div class="week-filters">
      {@render filters()}
    </div>
  </div>
  {#snippet weekExplanation(mobile: boolean)}
    <p class="owner-form-note" class:week-note-mobile={mobile} class:week-note-desktop={!mobile}>Смены из текущей серверной выдачи. Даты — по часовому поясу каждого филиала. Пустая ячейка не означает выходной или свободное время.</p>
  {/snippet}
  {@render weekExplanation(false)}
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
          <h3><span>{Number(date.slice(-2))}</span><small>{mobileDayLabel.format(new Date(date + "T00:00:00Z"))}</small></h3>
          <div class="week-mobile-rows">
            {#each week.rows.filter(row => row.cells[index]?.shifts.length) as row (row.staffId)}
              {@const staffName = names.get(row.staffId) ?? "Мастер"}
              <div class="week-mobile-person">
                <div class="week-mobile-identity">
                  <Avatar initials={staffName.trim().split(/\s+/).slice(0, 2).map(part => Array.from(part)[0] ?? "").join("").toUpperCase()} />
                  <strong>{staffName}</strong>
                </div>
                <div class="week-mobile-shifts">
                  {#each row.cells[index]?.shifts ?? [] as shift (shift.shiftId + ":" + shift.active)}
                    <details class="week-tile" class:published={shift.active} data-week-state={shift.active ? "published" : "draft"}>
                      <summary>
                        <strong class="week-short-time">{shortInterval(shift, zones.get(shift.locationId))}</strong>
                        <span class="week-time-chevron" aria-hidden="true"></span>
                        <span class="week-branch">{branches.get(shift.locationId) ?? "Филиал"}</span>
                        <small>{shift.active ? "Опубликована в тестовом контуре" : "Черновик"}</small>
                      </summary>
                      <p class="week-full-time">{displayTime(shift.startAt, shift.locationId)} — {displayTime(shift.endAt, shift.locationId)}</p>
                    </details>
                  {/each}
                </div>
              </div>
            {:else}
              <p class="week-empty">Нет смен в текущей выдаче</p>
            {/each}
          </div>
        </section>
      {/each}
    </div>
  {:else}
    <p role="status">На выбранной неделе нет смен в текущей выдаче.</p>
  {/if}
  {@render weekExplanation(true)}
</section>

<style>
  .schedule-week { min-width: 0; margin-bottom: 16px; }
  .week-toolbar {
    display: flex; align-items: flex-start; flex-wrap: wrap;
    gap: var(--rhythm-gap); min-width: 0;
  }
  .week-controls {
    flex: 1 1 280px; display: grid;
    grid-template-columns: var(--rhythm-control-height) minmax(0, 1fr) var(--rhythm-control-height);
    align-items: center; gap: 10px; min-width: 0;
  }
  .week-range { min-width: 0; text-align: center; overflow-wrap: anywhere; }
  .week-range h2 { margin: 0; font-size: 16px; font-variant-numeric: tabular-nums; }
  .week-range small { display: block; font-size: 12px; color: var(--rhythm-muted); }
  .week-controls .field { grid-column: 1 / -1; margin: 0; min-width: 0; }
  .week-controls .field :global(input) { width: 100%; min-width: 0; }
  .week-filters { flex: 1 1 348px; min-width: 0; }
  @media (max-width: 1100px) {
    .week-controls, .week-filters { flex-basis: 100%; }
  }
  .week-range :global(.week-date-toggle) { display: none; }
  .schedule-week > .week-note-mobile { display: none; }
  @media (max-width: 767px) {
    .schedule-week > .week-note-desktop { display: none; }
    .schedule-week > .week-note-mobile { display: block; }
    .week-range .week-range-static { display: none; }
    .week-range :global(.week-date-toggle) {
      display: inline-flex; width: 100%; min-width: 0;
      min-height: var(--rhythm-control-height); height: auto; padding: 4px 6px;
      white-space: normal; overflow-wrap: anywhere;
      font-size: 14px; font-weight: 700; font-variant-numeric: tabular-nums;
    }
    .week-controls .field.week-date-collapsed { display: none; }
    .schedule-week > .owner-form-note { padding: 8px 10px; margin: 8px 0; line-height: 1.4; }
  }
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
  .week-mobile {
    display: grid; gap: 0;
    border: 1px solid var(--rhythm-line);
    border-radius: var(--rhythm-panel-radius);
  }
  .week-mobile-day {
    display: grid;
    grid-template-columns: 52px minmax(0, 1fr);
    border-bottom: 1px solid var(--rhythm-line);
    min-width: 0;
  }
  .week-mobile-day:last-child { border-bottom: 0; }
  .week-mobile-day h3 {
    margin: 0; padding: 14px 8px;
    text-align: center;
    background: var(--rhythm-canvas);
    font-size: 21px; line-height: 1.2;
    font-variant-numeric: tabular-nums;
  }
  .week-mobile-day h3 small { display: block; font-size: 12px; color: var(--rhythm-muted); overflow-wrap: anywhere; }
  .week-mobile-rows { display: grid; gap: 0; min-width: 0; }
  .week-mobile-shifts { display: grid; gap: 6px; min-width: 0; }
  .week-mobile-rows > p { margin: 0; padding: 12px; }
  .week-mobile-person {
    grid-template-columns: minmax(0, 1fr) minmax(112px, 1fr);
    min-width: 0; margin: 0; align-items: stretch; gap: 4px;
    border-bottom: 1px solid var(--rhythm-line);
  }
  .week-mobile-person:last-child { border-bottom: 0; }
  .week-mobile-identity {
    display: flex; align-items: center; gap: 8px;
    padding: 12px 8px; min-width: 0;
  }
  .week-mobile-identity > strong {
    font-size: 13px; overflow-wrap: anywhere; min-width: 0;
  }
  .week-mobile-identity :global(.rhythm-avatar) {
    width: 30px; height: 30px; flex: none;
  }
  .week-mobile .week-tile {
    display: block; min-width: 0;
    min-height: 72px; padding: 10px 12px;
  }
  @media (max-width: 360px) {
    .week-mobile-day { grid-template-columns: 38px minmax(0, 1fr); }
    .week-mobile-identity :global(.rhythm-avatar) { display: none; }
    .week-mobile .week-tile { padding: 8px; }
  }
  .week-mobile .week-tile > summary {
    display: grid; grid-template-columns: minmax(0, 1fr) 8px; gap: 3px;
    align-items: center; min-height: 44px; cursor: pointer; list-style: none;
  }
  .week-mobile summary::-webkit-details-marker { display: none; }
  .week-mobile summary:focus-visible { outline: 2px solid var(--rhythm-focus); outline-offset: 2px; }
  .week-short-time { font-size: 13px; font-variant-numeric: tabular-nums; }
  .week-time-chevron {
    width: 6px; height: 6px; border: solid currentColor; border-width: 0 1.5px 1.5px 0;
    transform: rotate(45deg); justify-self: center;
  }
  .week-mobile details[open] .week-time-chevron { transform: rotate(225deg); }
  .week-mobile summary > :is(.week-branch, small) { grid-column: 1 / -1; }
  .week-full-time { margin: 6px 0 0; font-size: 12px; overflow-wrap: anywhere; }
  @media (min-width: 1100px) {
    .week-desktop { display: block; }
    .week-mobile { display: none; }
  }
</style>
