<script lang="ts">
  import { tick } from "svelte";
  import { Button } from "../components/ui/button/index.js";
  import type { OwnerBookingDetail } from "../owner-calendar-api.js";
  import {
    browseMonth, chooseDate, chooseSlot, currentSlots, dateStatus, intervalLabel,
    monthCells, reloadDate, selectedInterval, selectionLocked, shiftMonth, slotGroups, validCivilDate,
    type RescheduleViewInput,
  } from "../owner-reschedule-presentation.js";

  // The parent owns every prop, including the presentation-only month cursor.
  export let state: RescheduleViewInput;
  export let detail: OwnerBookingDetail;
  export let onMonth: (month: string) => void;
  export let onDate: (date: string) => void;
  export let onSlot: (startAt: string) => void;
  export let onReload: () => void;

  let calendarExpanded = false;
  let presentationWidth = 0;
  let dateToggle: HTMLButtonElement | undefined;
  function selectDate(date: string) {
    chooseDate(state, date, (next) => {
      onDate(next);
      if (calendarExpanded) {
        calendarExpanded = false;
        void tick().then(() => {
          if (dateToggle?.getClientRects().length) dateToggle.focus();
        });
      }
    });
  }

  const weekdays = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
  const monthLabel = new Intl.DateTimeFormat("ru-RU", { timeZone: "UTC", month: "long", year: "numeric" });
  const dateLabel = new Intl.DateTimeFormat("ru-RU", { timeZone: "UTC", dateStyle: "full" });
  const price = new Intl.NumberFormat("ru-RU", { style: "currency", currency: "RUB" });
  const civil = (date: string) => new Date(date + "T00:00:00Z");
  $: cells = monthCells(state.month);
  $: locked = selectionLocked(state);
  $: slots = currentSlots(state);
  $: groups = slotGroups(slots ?? [], state.timeZone);
  $: selected = selectedInterval(state);
  $: collapseSummary = presentationWidth > 0 && presentationWidth < 560 && !state.slotId && state.pendingStartAt === null;
  $: clock = new Intl.DateTimeFormat("ru-RU", { timeZone: detail.timeZone, hour: "2-digit", minute: "2-digit", timeZoneName: "shortOffset" });
  $: fullClock = new Intl.DateTimeFormat("ru-RU", { timeZone: detail.timeZone, day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "shortOffset" });
</script>

<!-- This is the body of a full-size presentation, not a dialog or a new route.
     The existing shell owns heading focus, close/back and operation lifecycle. -->
<div class="owner-reschedule-presentation" bind:clientWidth={presentationWidth}>
  <p class="context">Меняется только дата и время. Мастер, филиал, услуга и исходная стоимость сохранятся.</p>
  <div class="presentation-layout">
    <section class="summary" class:compact-summary={collapseSummary} aria-label="Сводка переноса">
      {#if !collapseSummary}
        <h4>{detail.serviceName}</h4>
        <p>{detail.staffName} · {detail.durationMinutes} мин</p>
        <p class="summary-price">
          <span>Стоимость записи</span>
          <strong class="price">{price.format(Number(detail.priceKopecks) / 100)}</strong>
        </p>
      {/if}
      <details open={!collapseSummary} class:compact={collapseSummary}>
        <summary class:compact-heading={collapseSummary}>
          {#if collapseSummary}
            <span class="summary-copy">
              <strong>{detail.serviceName}</strong>
              <span class="context">{detail.durationMinutes} мин</span>
            </span>
            <strong class="price">{price.format(Number(detail.priceKopecks) / 100)}</strong>
            <span class="summary-chevron" aria-hidden="true"></span>
          {:else}
            Детали записи
          {/if}
        </summary>
        {#if collapseSummary}<p class="context">Мастер: {detail.staffName}</p>{/if}
        <dl>
          <dt>Прежнее время</dt><dd>{fullClock.format(new Date(detail.startAt))} — {fullClock.format(new Date(detail.endAt))}</dd>
          <dt>Новое время</dt>
          <dd>{#if selected}{intervalLabel(selected, detail.timeZone)}{:else if state.pendingStartAt}{fullClock.format(new Date(state.pendingStartAt))}{:else}Не выбрано{/if}</dd>
        </dl>
        <p class="context">Стоимость исходной записи сохраняется.</p>
      </details>
    </section>

    <section class="date-panel" aria-label="Выбор даты филиала">
      <button type="button" class="compact-date" aria-expanded={calendarExpanded} bind:this={dateToggle}
        aria-disabled={locked && !calendarExpanded}
        onclick={() => { if (!locked || calendarExpanded) calendarExpanded = !calendarExpanded; }}>
        <span>{validCivilDate(state.date) ? dateLabel.format(civil(state.date)) : "Дата не выбрана"}</span>
        <span>{calendarExpanded ? "Скрыть календарь" : "Изменить дату"}</span>
      </button>
      <div class="date-calendar" class:expanded={calendarExpanded}>
      <div class="month-heading">
        <Button variant="outline" aria-label="Предыдущий месяц" disabled={!shiftMonth(state.month, -1)} aria-disabled={locked || !shiftMonth(state.month, -1)} onclick={() => browseMonth(state, -1, onMonth)}>‹</Button>
        <h4 aria-live="polite">{cells.length ? monthLabel.format(civil(state.month + "-01")) : "Дата не выбрана"}</h4>
        <Button variant="outline" aria-label="Следующий месяц" disabled={!shiftMonth(state.month, 1)} aria-disabled={locked || !shiftMonth(state.month, 1)} onclick={() => browseMonth(state, 1, onMonth)}>›</Button>
      </div>
      <div class="month-grid" role="group" aria-label="Даты месяца">
        {#each weekdays as weekday}<span class="weekday" aria-hidden="true">{weekday}</span>{/each}
        {#each cells as date, index (date ?? `blank-${index}`)}
          {#if date}
            <Button variant={date === state.date ? "default" : "outline"} aria-pressed={date === state.date}
              aria-disabled={locked} data-date={date}
              aria-label={`${dateLabel.format(civil(date))}, ${dateStatus(state, date)}`}
              onclick={() => selectDate(date)}>{Number(date.slice(-2))}</Button>
          {:else}<span aria-hidden="true"></span>{/if}
        {/each}
      </div>
      <p class="context">Доступность проверяется только для выбранной даты. Остальные даты не проверены.</p>
      </div>
    </section>

    <section class="time-panel" aria-label="Свободное время">
      <h4>{validCivilDate(state.date) ? dateLabel.format(civil(state.date)) : "Выберите дату"}</h4>
      <p class="context">Часовой пояс филиала: {state.timeZone}</p>
      {#if state.slotsBusy}
        <p role="status">Проверяем интервалы филиала…</p>
      {:else if state.slotsError}
        <p role="alert">{state.slotsError}</p>
      {:else if slots === null}
        <p>Интервалы ещё не проверены.</p>
      {:else if slots.length === 0}
        <p>На выбранную дату нет свободного времени для переноса. Выберите другую дату.</p>
      {:else}
        {#each groups as group (group.label)}
          <div class="time-group">
            <h5>{group.label}</h5>
            <div class="slots-grid" role="group" aria-label={group.label}>
              {#each group.slots as slot (slot.startAt)}
                <Button variant={selected?.startAt === slot.startAt ? "default" : "outline"}
                  aria-pressed={selected?.startAt === slot.startAt} aria-disabled={locked}
                  aria-label={intervalLabel(slot, state.timeZone)} data-slot-start={slot.startAt}
                  onclick={() => chooseSlot(state, slot.startAt, onSlot)}>{clock.format(new Date(slot.startAt))}</Button>
              {/each}
            </div>
          </div>
        {/each}
      {/if}
      <Button variant="outline" aria-disabled={locked} onclick={() => reloadDate(state, onReload)}>Показать свободное время</Button>
      <p class="context">Слоты предварительные: сервер заново проверяет свободное время при подтверждении.</p>
    </section>

  </div>
  <!-- Keep the parent's existing moveMessage, prepareMove, confirmMove and back controls here. -->
  <slot />
</div>

<style>
  .owner-reschedule-presentation { container: owner-reschedule / inline-size; display: grid; gap: 12px; min-width: 0; overflow-wrap: anywhere; }
  .presentation-layout, .date-panel, .time-panel, .time-group, .summary { display: grid; gap: 10px; min-width: 0; align-content: start; }
  .date-panel, .summary { border: 1px solid var(--border); border-radius: var(--cookie-radius-panel); padding: 12px; background: var(--card); }
  .summary.compact-summary { padding-block: 5px; }
  .month-heading { display: grid; grid-template-columns: 44px minmax(0, 1fr) 44px; align-items: center; gap: 4px; text-align: center; }
  .month-grid { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 3px; }
  .date-calendar { display: grid; gap: 10px; }
  .compact-date { display: none; }
  @container owner-reschedule (max-width: 539px) {
    .date-calendar:not(.expanded) { display: none; }
    .compact-date {
      display: flex; justify-content: space-between; align-items: center; gap: 8px;
      min-height: 44px; background: transparent; border: 0; padding: 0;
      color: inherit; text-align: start; cursor: pointer;
    }
    .compact-date span + span { text-decoration: underline; text-align: end; font-size: 12px; }
    .compact-date:focus-visible { outline: 2px solid var(--ring); }
  }
  .weekday { text-align: center; color: var(--muted-foreground); font-size: 12px; }
  .slots-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
  .owner-reschedule-presentation :global(button[data-slot=button]) { min-height: 44px; min-width: 0; max-width: 100%; height: auto; white-space: normal; padding-inline: 4px; }
  .owner-reschedule-presentation :global(button[aria-disabled="true"]) { opacity: .55; cursor: default; }
  .context { color: var(--muted-foreground); font-size: 13px; }
  h4, h5, p, dl, dd { margin: 0; }
  dl { display: grid; gap: 5px; }
  dt { font-size: 12px; color: var(--muted-foreground); }
  dd { margin-bottom: 5px; }
  .price { font-size: 20px; font-weight: 650; font-variant-numeric: tabular-nums; }
  .summary-price { display: grid; gap: 2px; }
  .summary-price > span { font-size: 12px; }
  .summary details > summary { cursor: pointer; min-height: 44px; align-content: center; font-size: 13px; }
  .summary details:not(.compact) > summary { display: none; }
  .summary details > summary:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
  .summary details > summary.compact-heading {
    display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, .75fr) 10px;
    align-items: center; gap: 6px; list-style: none;
  }
  .compact-heading::-webkit-details-marker { display: none; }
  .summary-copy { display: grid; min-width: 0; gap: 2px; font-size: 14px; line-height: 1.3; }
  .summary-copy > strong { font-weight: 650; }
  .compact-heading .price { min-width: 0; font-size: 16px; line-height: 1.2; text-align: end; }
  .summary-chevron {
    width: 7px; height: 7px; border: solid currentColor; border-width: 0 1.5px 1.5px 0;
    justify-self: center; transform: rotate(45deg);
  }
  details[open] .summary-chevron { transform: rotate(225deg); }
  .summary details > dl { margin-top: 6px; }
  .summary details > .context { margin-top: 6px; }
  @container owner-reschedule (max-width: 559px) {
    .summary { grid-template-columns: minmax(0, 1fr) minmax(0, .7fr); }
    .summary > h4 { grid-column: 1; grid-row: 1; }
    .summary > p:nth-child(2) { grid-column: 1; grid-row: 2; }
    .summary-price { grid-column: 2; grid-row: 1 / span 2; text-align: end; align-self: center; }
    .summary > :is(details, dl, .context) { grid-column: 1 / -1; }
  }
  @container owner-reschedule (min-width: 560px) {
    .presentation-layout { grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: start; }
    .summary { grid-column: 1 / -1; grid-row: 2; }
  }
  @container owner-reschedule (min-width: 920px) {
    .presentation-layout { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) minmax(0, .9fr); }
    .summary { grid-column: 3; grid-row: 1; }
  }
</style>
