<script lang="ts">
  import ActionButton from "../components/rhythm/ActionButton.svelte";
  import PageHeader from "../components/rhythm/PageHeader.svelte";
  import { onMount, tick } from "svelte";
  import { groupCalendar } from "../owner-calendar-groups";
  import { branchToday, type OwnerReads } from "../owner-reads";
  import OwnerReadPlaceholder from "./OwnerReadPlaceholder.svelte";
  import OwnerBookingDetail from "./OwnerBookingDetail.svelte";
  import OwnerCalendarTimeline from "./OwnerCalendarTimeline.svelte";
  import OwnerCalendarMonthView from "./OwnerCalendarMonth.svelte";
  import type { PublishedShift } from "../staging-shift-publication-api";
  import { Button } from "../components/ui/button/index.js";
  import { Input } from "../components/ui/input/index.js";
  import type { VerifiedOwnerSession } from "../owner-auth";
  import { LocationApiFailure, type RealLocation } from "../locations-api";
  import { CalendarReadError, type CalendarDays, type CalendarStatus, type OwnerCalendar, type OwnerCalendarVisitTarget, type OwnerCalendarMonth, readOwnerCalendarMonth, isCalendarMonth } from "../owner-calendar-api";

  export let session: VerifiedOwnerSession;
  export let reads: OwnerReads;
  export let initialLocationId = "";
  export let initialVisit: OwnerCalendarVisitTarget | undefined = undefined;
  export let onVisitConsumed: () => void = () => {};
  export let onOperationLock: (locked: boolean) => void = () => {};

  let branches: Pick<RealLocation, "id" | "displayName" | "timeZone">[] = [];
  let branchId = "";
  let date = "";
  let days: CalendarDays = 1;
  let monthMode = false;
  let monthData: OwnerCalendarMonth | null = null;
  let data: OwnerCalendar | null = null;
  let loading = true;
  let error = "";
  let requestNumber = 0;
  let mounted = false;
  let expired = false;
  let showTimeline = false;
  let calendarRoot: HTMLElement;
  let lockedBookingId = "";
  let pendingVisit: OwnerCalendarVisitTarget | undefined;
  let visitNotice = "";
  let showShifts = false;
  let showAvailability = false;
  let publishedShifts: PublishedShift[] = [];
  let shiftStaffNames: ReadonlyMap<string, string> = new Map();

  function receiveShifts(calendar: OwnerCalendar, shifts: PublishedShift[], names: ReadonlyMap<string, string>): void {
    if (!mounted || expired || !showShifts || calendar !== data) return;
    publishedShifts = shifts;
    shiftStaffNames = names;
  }

  function clearShiftOverlay(): void {
    publishedShifts = [];
    shiftStaffNames = new Map();
  }

  function toggleShifts(): void {
    showShifts = !showShifts;
    clearShiftOverlay();
  }

  function tryLock(id: string): boolean {
    if (!mounted || loading || expired || (lockedBookingId && lockedBookingId !== id)) return false;
    lockedBookingId = id;
    onOperationLock(true);
    showAvailability = false;
    return true;
  }

  function releaseLock(id: string): void {
    if (lockedBookingId === id) {
      lockedBookingId = "";
      onOperationLock(false);
    }
  }

  function openTimelineBooking(id: string): void {
    if (!data?.entries.some((entry) => entry.id === id) || expired || loading) return;
    const detail = calendarRoot.querySelector<HTMLElement>(
      '[data-booking-id="' + id + '"]',
    );
    const trigger = detail?.querySelector<HTMLButtonElement>("button[aria-expanded]");
    if (!trigger) return;
    detail?.scrollIntoView({ block: "nearest" });
    if (trigger.disabled) return;
    trigger.focus();
    if (trigger.getAttribute("aria-expanded") === "false") trigger.click();
  }
  $: groups = data ? groupCalendar(data) : [];
  $: calendarClock = data && new Intl.DateTimeFormat("ru-RU", {
    timeZone: data.timeZone, dateStyle: "short", timeStyle: "short",
  });

  const statusNames: Record<CalendarStatus, string> = {
    Confirmed: "Подтверждена",
    CancelledByClient: "Отменена клиентом",
    CancelledByBusiness: "Отменена салоном",
    Completed: "Завершена",
    NoShow: "Неявка",
  };
  const prices = new Intl.NumberFormat("ru-RU", { style: "currency", currency: "RUB", maximumFractionDigits: 2 });

  function describe(reason: unknown): string {
    if (reason instanceof LocationApiFailure && reason.reason === "unauthorized") {
      return "Сеанс завершился или права отозваны. Войдите заново.";
    }
    if (reason instanceof CalendarReadError) {
      if (reason.reason === "unauthorized") return "Сеанс завершился или права отозваны. Войдите заново.";
      if (reason.reason === "invalid-period") return "Не удалось определить этот период в часовом поясе филиала.";
      if (reason.reason === "branch-unavailable") return "Филиал или его часовой пояс недоступен.";
      if (reason.reason === "period-too-dense") return "Слишком много записей. Выберите один день или другой филиал.";
      if (reason.reason === "invalid-response") return "Не удалось подтвердить ответ календаря.";
    }
    return "Календарь недоступен. Повторите загрузку.";
  }

  function expire(): void {
    expired = true;
    showShifts = false;
    showAvailability = false;
    clearShiftOverlay();
    requestNumber++;
    data = null;
    monthData = null;
    branches = [];
    loading = false;
    error = "Срок сеанса истёк. Войдите заново.";
  }

  async function load(fromNavigation = false): Promise<void> {
    if (!mounted || expired || Date.now() / 1000 >= session.expiresAtUnixSeconds) {
      if (mounted && !expired) expire();
      return;
    }
    if (lockedBookingId) return;
    if (fromNavigation) { pendingVisit = undefined; visitNotice = ""; }
    const current = ++requestNumber;
    showShifts = false;
    showAvailability = false;
    clearShiftOverlay();
    data = null;
    monthData = null;
    loading = true;
    error = "";
    try {
      if (!branches.length) {
        const loaded = await reads.calendarBranches();
        if (requestNumber !== current) return;
        branches = loaded.filter((branch) => branch.timeZone !== null);
      }
      if (!branches.some((branch) => branch.id === branchId)) {
        const initial = branches.find((branch) => branch.id === initialLocationId) ?? branches[0];
        branchId = initial?.id ?? "";
        date = initial?.timeZone ? branchToday(initial.timeZone) : "";
        if (pendingVisit && initial?.id === initialLocationId) date = pendingVisit.localDate;
      }
      if (!branchId) { pendingVisit = undefined; return; }
      if (fromNavigation) {
        // Coalesce rapid date changes before sending a new database read.
        await new Promise<void>((resolve) => window.setTimeout(resolve, 120));
        if (requestNumber !== current) return;
      }
      if (monthMode) {
        const result = await readOwnerCalendarMonth(session, branchId, date.slice(0, 7), reads.fetch);
        if (requestNumber === current) monthData = result;
      } else {
        const result = await reads.calendar(branchId, date, days).load();
        if (requestNumber === current) data = result;
      }
    } catch (reason) {
      if (requestNumber === current) {
        data = null;
        monthData = null;
        error = describe(reason);
      }
    } finally {
      if (requestNumber === current) loading = false;
    }
    // Do not open a stale feed snapshot. Only the newly authorized calendar
    // response may lead to a separate protected detail read.
    if (requestNumber !== current || !data || !pendingVisit) return;
    await tick();
    if (!mounted || requestNumber !== current || !data || !pendingVisit || expired) return;
    const target = pendingVisit;
    pendingVisit = undefined;
    if (data.locationId === initialLocationId && data.localDate === target.localDate &&
        data.entries.some((entry) => entry.id === target.bookingId)) {
      openTimelineBooking(target.bookingId);
    } else {
      visitNotice = "Запись больше не отображается за выбранный день или филиал. Проверьте календарь.";
    }
  }

  function afterBookingChange(): void {
    reads.invalidateCalendars();
    void load();
  }

  function changeBranch(value: string): void {
    if (lockedBookingId) return;
    branchId = value;
    const branch = branches.find((item) => item.id === value);
    if (branch?.timeZone) date = branchToday(branch.timeZone);
    void load(true);
  }

  function move(delta: number): void {
    if (lockedBookingId) return;
    if (monthMode) {
      const next = new Date(date.slice(0, 7) + "-01T00:00:00Z");
      if (!Number.isFinite(next.getTime())) return;
      next.setUTCMonth(next.getUTCMonth() + delta);
      const month = next.toISOString().slice(0, 7);
      if (isCalendarMonth(month)) { date = month + "-01"; void load(true); }
      return;
    }
    const next = new Date(Date.parse(date + "T00:00:00Z") + delta * days * 86400000);
    if (!Number.isFinite(next.getTime())) return;
    date = next.toISOString().slice(0, 10);
    void load(true);
  }

  function openMonthDay(value: string): void {
    if (lockedBookingId || loading || expired || !monthData?.days.some(day => day.localDate === value) || value > "2099-12-24") return;
    date = value;
    monthMode = false;
    days = 1;
    void load(true);
  }

  function today(): void {
    if (lockedBookingId) return;
    const branch = branches.find((item) => item.id === branchId);
    if (branch?.timeZone) {
      date = branchToday(branch.timeZone);
      void load(true);
    }
  }

  onMount(() => {
    mounted = true;
    pendingVisit = initialVisit;
    onVisitConsumed();
    showTimeline = window.matchMedia("(min-width: 901px)").matches;
    const timer = window.setTimeout(expire, Math.max(0, session.expiresAtUnixSeconds * 1000 - Date.now()));
    void load();
    return () => {
      mounted = false;
      onOperationLock(false);
      window.clearTimeout(timer);
      requestNumber++;
    };
  });
</script>

<PageHeader title="Календарь записей" organization={session.organizationName}>
  {#snippet secondaryActions()}
    <ActionButton onclick={() => void load()} disabled={loading || expired || !!lockedBookingId}>Обновить</ActionButton>
  {/snippet}
</PageHeader>

<section bind:this={calendarRoot} class="card owner-calendar" aria-label="Календарь записей владельца">
  {#if branches.length}
    <div class="owner-form-fields">
      <label class="field">Филиал
        <select value={branchId} onchange={(event) => changeBranch(event.currentTarget.value)} disabled={expired || !!lockedBookingId}>
          {#each branches as branch (branch.id)}<option value={branch.id}>{branch.displayName}</option>{/each}
        </select>
      </label>
      {#if monthMode}
        <label class="field">Месяц
          <Input type="month" value={date.slice(0, 7)} min="2000-01" max="2099-12" onchange={(event) => { if (!lockedBookingId && isCalendarMonth(event.currentTarget.value)) { date = event.currentTarget.value + "-01"; void load(true); } }} disabled={expired || !!lockedBookingId} required />
        </label>
      {:else}
      <label class="field">Начало периода
        <Input type="date" value={date} min="2000-01-01" max="2099-12-24" onchange={(event) => { if (!lockedBookingId) { date = event.currentTarget.value; void load(true); } }} disabled={expired || !!lockedBookingId} required />
      </label>
      {/if}
      <div class="segmented" role="group" aria-label="Период календаря">
        <Button type="button" variant={!monthMode && days === 1 ? "default" : "outline"} aria-pressed={!monthMode && days === 1} onclick={() => { if (!lockedBookingId) { monthMode = false; days = 1; void load(true); } }} disabled={expired || !!lockedBookingId}>День</Button>
        <Button type="button" variant={!monthMode && days === 7 ? "default" : "outline"} aria-pressed={!monthMode && days === 7} onclick={() => { if (!lockedBookingId) { monthMode = false; days = 7; void load(true); } }} disabled={expired || !!lockedBookingId}>Неделя</Button>
        <Button type="button" variant={monthMode ? "default" : "outline"} aria-pressed={monthMode} onclick={() => { if (!lockedBookingId) { monthMode = true; void load(true); } }} disabled={expired || !!lockedBookingId}>Месяц</Button>
      </div>
      <div class="calendar-move" role="group" aria-label="Навигация по датам">
        <Button type="button" variant="outline" aria-label="Предыдущий период" onclick={() => move(-1)} disabled={expired || !!lockedBookingId}>Назад</Button>
        <Button type="button" variant="outline" onclick={today} disabled={expired || !!lockedBookingId}>Сегодня</Button>
        <Button type="button" variant="outline" aria-label="Следующий период" onclick={() => move(1)} disabled={expired || !!lockedBookingId}>Вперёд</Button>
      </div>
    </div>
  {/if}
  {#if visitNotice}<p role="status" class="owner-form-note">{visitNotice}</p>{/if}
  {#if lockedBookingId}
    <p class="owner-form-note" role="status">Дождитесь результата операции или повторите исходный запрос в карточке записи. Смена периода и обновление временно недоступны.</p>
  {/if}
  {#if loading && !data}
    <OwnerReadPlaceholder label="Загружаем календарь…" />
  {:else if error}
    <div class="alert-error" role="alert"><p>{error}</p></div>
  {:else if !branches.length}
    <div class="empty-mini"><strong>Нет филиалов с часовым поясом</strong></div>
  {:else if monthData}
    <OwnerCalendarMonthView data={monthData} selectedDate={date} onDay={openMonthDay} />
  {:else if data}
    <p>Часовой пояс: {data.timeZone}. Записей: {data.entries.length}.</p>
    {#if data.days === 1 && data.rangeStartAt && data.rangeEndAt && (data.entries.length || publishedShifts.length)}
        <Button type="button" variant="outline" class="owner-timeline-toggle" aria-expanded={showTimeline} onclick={() => { showTimeline = !showTimeline; }}>
          {showTimeline ? "Скрыть сетку" : "Показать сетку"}
        </Button>
        {#if showTimeline}
          <OwnerCalendarTimeline {data} {publishedShifts} {shiftStaffNames} onOpen={openTimelineBooking} />
        {/if}
      {/if}
    {#if !data.entries.length}
      <div class="empty-mini"><strong>За выбранный период записей нет</strong><p>Это не означает, что всё время доступно для бронирования.</p></div>
    {/if}
    {#if data.entries.length || data.days === 7}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard users need to focus the labelled scroll region, including an empty week.) -->
      <div
        class="list-items owner-calendar-groups"
        class:owner-calendar-week={data.days === 7}
        role={data.days === 7 ? "region" : undefined}
        aria-label={data.days === 7 ? "Записи на неделю" : undefined}
        tabindex={data.days === 7 ? 0 : undefined}
      >
        {#each groups as group (group.id)}
          <section class="owner-calendar-group">
            <h3>{group.label}</h3>
            {#each group.entries as item (item.id)}
          <div class="schedule-summary">
            <div>
              <strong>{item.serviceName}</strong>
              <p>{item.staffName}</p>
              <p>{calendarClock?.format(new Date(item.startAt))} — {calendarClock?.format(new Date(item.endAt))}</p>
              <p>{prices.format(Number(item.priceKopecks) / 100)}</p>
              <span class="status-pill">{statusNames[item.status]}</span>
              {#key session}
                {#key data.locationId + "/" + data.localDate + "/" + data.days}
                  <OwnerBookingDetail {session} fetcher={reads.fetch} locationId={data.locationId} bookingId={item.id} disabled={loading || expired} mutationBlocked={!!lockedBookingId && lockedBookingId !== item.id} tryLock={() => tryLock(item.id)} releaseLock={() => releaseLock(item.id)} onChanged={afterBookingChange} />
                {/key}
              {/key}
            </div>
          </div>
            {:else}
              <p class="owner-form-note">Нет записей</p>
            {/each}
          </section>
        {/each}
      </div>
    {/if}
    {#if data.rangeStartAt && data.rangeEndAt}
      <Button type="button" variant="outline" aria-expanded={showShifts} onclick={toggleShifts} disabled={expired}>
        {showShifts ? "Скрыть рабочие смены" : "Показать рабочие смены"}
      </Button>
      {#if showShifts}
        {#await import("./OwnerCalendarShifts.svelte")}
          <OwnerReadPlaceholder label="Загружаем раздел смен…" />
        {:then module}
          <svelte:component this={module.default} {session} {reads} {data} onSnapshot={receiveShifts} />
        {:catch}
          <p role="alert">Не удалось открыть раздел смен. Сверните и откройте его повторно.</p>
        {/await}
      {/if}
    {/if}
    {#if data.days === 1}
      <Button type="button" variant="outline" aria-expanded={showAvailability} disabled={expired || !!lockedBookingId}
        onclick={() => { if (!lockedBookingId) showAvailability = !showAvailability; }}>
        {showAvailability ? "Скрыть доступные интервалы" : "Проверить доступные интервалы"}
      </Button>
      {#if showAvailability}
        {#await import("./OwnerCalendarAvailability.svelte")}
          <OwnerReadPlaceholder label="Загружаем раздел доступности…" />
        {:then module}
          <svelte:component this={module.default} {session} {reads} {data} locations={branches} />
        {:catch}
          <p role="alert">Не удалось открыть раздел доступности. Сверните и откройте его повторно.</p>
        {/await}
      {/if}
    {/if}
    <p class="owner-form-note">Стоимость сохранена при бронировании. Названия услуг и мастеров — из текущего справочника.</p>
  {/if}
</section>

<style>
  .owner-calendar {
    min-width: 0;
    max-width: 100%;
    overflow-wrap: anywhere;
  }
  .owner-calendar .field {
    min-width: 0;
    width: 100%;
  }
  .owner-calendar .field select,
  .owner-calendar .field :global(input) {
    min-width: 0;
    width: 100%;
    max-width: 100%;
    box-sizing: border-box;
  }
  .owner-calendar .calendar-move,
  .owner-calendar .segmented {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    min-width: 0;
    max-width: 100%;
  }
  .owner-calendar .calendar-move :global(button),
  .owner-calendar .segmented :global(button) {
    flex: 1 1 auto;
    min-width: 0;
    max-width: 100%;
  }
  .owner-calendar-groups {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr));
    align-items: start;
    gap: 12px;
  }
  .owner-calendar-group {
    min-width: 0;
    border: 1px solid var(--border);
    border-radius: var(--cookie-radius-panel);
    padding: 12px;
  }
  .owner-calendar-group h3 {
    margin: 0 0 8px;
    font-size: 1rem;
    overflow-wrap: anywhere;
  }
  @media (min-width: 901px) {
    .owner-calendar-week {
      grid-template-columns: repeat(7, minmax(168px, 1fr));
      grid-auto-flow: column;
      grid-auto-columns: minmax(168px, 1fr);
      overflow-x: auto;
      overscroll-behavior-inline: contain;
    }
  }
  .owner-calendar-week:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
  @media (max-width: 900px) {
    .owner-calendar-groups { grid-template-columns: minmax(0, 1fr); }
  }
  .owner-calendar .schedule-summary > div {
    min-width: 0;
    overflow-wrap: anywhere;
  }
</style>
