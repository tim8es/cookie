<script lang="ts">
  import ActionButton from "../components/rhythm/ActionButton.svelte";
  import PageHeader from "../components/rhythm/PageHeader.svelte";
  import DateStrip from "../components/rhythm/DateStrip.svelte";
  import Segment from "../components/rhythm/Segment.svelte";
  import ScrollArea from "../components/rhythm/ScrollArea.svelte";
  import MetricStrip from "../components/rhythm/MetricStrip.svelte";
  import MetricToggle from "../components/rhythm/MetricToggle.svelte";
  import { calendarDateOptions, calendarWeekHeading, calendarPeriodMetrics } from "../owner-calendar-presentation";
  import { onMount, tick } from "svelte";
  import { buildWeekDayView, type WeekDaySelection } from "../owner-calendar-week-selection";
  import { groupCalendar } from "../owner-calendar-groups";
  import { branchToday, type OwnerReads } from "../owner-reads";
  import OwnerReadPlaceholder from "./OwnerReadPlaceholder.svelte";
  import OwnerBookingDetail from "./OwnerBookingDetail.svelte";
  import OwnerCalendarFreeWindows from "./OwnerCalendarFreeWindows.svelte";
  import OwnerCalendarDayVisits from "./OwnerCalendarDayVisits.svelte";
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
  let weekSelection: WeekDaySelection | null = null;
  $: stripDate = !monthMode && days === 7 && weekSelection?.anchor === date && weekSelection.locationId === branchId
    ? weekSelection.selectedDate
    : date;
  let monthMode = false;
  let monthData: OwnerCalendarMonth | null = null;
  let data: OwnerCalendar | null = null;
  let loading = true;
  let error = "";
  let requestNumber = 0;
  let mounted = false;
  let expired = false;
  let dayMetricStrip: { toggle: () => void } | undefined;
  let dayMetricsExpanded = true;
  const dayMetricsGridId = "owner-calendar-day-metrics-grid";
  $: dayMetricsReady = !monthMode && days === 1 && !!data && !error && !!branches.length && !monthData &&
    !loading && !expired && data.days === days && data.locationId === branchId && data.localDate === date;
  function reflectDayMetricsExpanded(expanded: boolean): void {
    dayMetricsExpanded = expanded;
  }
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

  function getCalendarFocus(): HTMLElement | null { return calendarRoot ?? null; }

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
    if (fromNavigation) { pendingVisit = undefined; visitNotice = ""; weekSelection = null; }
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
        if (requestNumber === current) {
          data = result;
          weekSelection = buildWeekDayView(result, weekSelection)?.selection ?? null;
        }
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

  function afterBookingChange(notice?: string): void {
    // The detail sheet unmounts on refresh, so retain its confirmed conflict
    // in the calendar. Do not retain protected appointment fields here.
    visitNotice = notice ?? "";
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

  function selectPeriod(value: string): void {
    if (lockedBookingId || expired || !["day", "week", "month"].includes(value)) return;
    if (value === "day" && !monthMode && days === 7) date = stripDate;
    monthMode = value === "month";
    if (!monthMode) days = value === "week" ? 7 : 1;
    void load(true);
  }

  function selectDate(value: string): void {
    if (lockedBookingId || expired || value === stripDate) return;
    if (days === 7 && !monthMode) {
      if (loading || data?.locationId !== branchId || data.localDate !== date) return;
      weekSelection = buildWeekDayView(data, weekSelection, value)?.selection ?? null;
      return;
    }
    date = value;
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
    showTimeline = window.matchMedia("(width > 700px)").matches;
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
    {#if dayMetricsReady}
      <MetricToggle targetId={dayMetricsGridId} expanded={dayMetricsExpanded}
        compact disabled={!dayMetricStrip} onclick={() => dayMetricStrip?.toggle()} />
    {/if}
  {/snippet}
</PageHeader>

{#snippet calendarBranchField()}
      <label class="field">Филиал
        <select value={branchId} onchange={(event) => changeBranch(event.currentTarget.value)} disabled={expired || !!lockedBookingId}>
          {#each branches as branch (branch.id)}<option value={branch.id}>{branch.displayName}</option>{/each}
        </select>
      </label>
{/snippet}

{#snippet calendarDateInput()}
  <Input type="date" value={date} min="2000-01-01" max="2099-12-24" onchange={(event) => { if (!lockedBookingId) { date = event.currentTarget.value; void load(true); } }} disabled={expired || !!lockedBookingId} required />
{/snippet}

{#snippet calendarTodayButton()}
  <Button type="button" variant="outline" onclick={today} disabled={expired || !!lockedBookingId}>Сегодня</Button>
{/snippet}

{#snippet calendarMetrics(data: OwnerCalendar)}
      <MetricStrip label={days === 7 ? "Показатели недели филиала" : "Показатели дня филиала"}
        storageKey={"kuki:owner:calendar:metrics:" + session.tenantId}
        items={calendarPeriodMetrics(data)} />
      <p class="owner-form-note">Только подтверждённые записи за выбранный период; длительность услуг в его границах, без буфера. Мастера с записями — не все доступные мастера.</p>
{/snippet}

{#snippet calendarInspector(data: OwnerCalendar)}
  <div class="calendar-inspector">
    <OwnerCalendarDayVisits {data} locationId={branchId} localDate={stripDate} onOpen={openTimelineBooking} />
    {#if data.locationId === branchId && data.localDate === date}
      <OwnerCalendarFreeWindows {data} {session} {reads} locations={branches}
        open={showAvailability} disabled={expired || !!lockedBookingId}
        onToggle={() => { if (!lockedBookingId) showAvailability = !showAvailability; }} />
    {/if}
  </div>
{/snippet}

<section bind:this={calendarRoot} tabindex="-1" class="owner-calendar" class:card={monthMode || days !== 1} class:owner-calendar-is-day={!monthMode && days === 1} class:owner-calendar-is-week={!monthMode && days === 7} aria-label="Календарь записей владельца">
  {#if dayMetricsReady && data}
    <div class="calendar-day-metrics">
      <MetricStrip bind:this={dayMetricStrip} label="Показатели дня филиала"
        storageKey={"kuki:owner:calendar:metrics:" + session.tenantId}
        items={calendarPeriodMetrics(data)} externalToggle gridId={dayMetricsGridId}
        onExpandedChange={reflectDayMetricsExpanded} />
      <p class="calendar-day-metric-note">Только подтверждённые записи за период. Время услуг — в границах периода, без буфера. Мастера — только с записями, не все доступные.</p>
    </div>
  {/if}
  <div class="calendar-day-layout" class:day-with-rail={!!data && !error && !!branches.length && !monthData && !monthMode && days === 1 && data.days === days && data.locationId === branchId && data.localDate === date && !loading && !expired}>
    <div class="calendar-day-card" class:card={!monthMode && days === 1}>
  {#if branches.length}
    <div class="calendar-toolbar">
      {#if !monthMode && days === 1}
        <div class="calendar-move day-date-navigation" role="group" aria-label="Навигация по датам">
          <div class="day-branch-tools">
            {@render calendarBranchField()}
            {@render calendarTodayButton()}
          </div>
          <div class="day-date-controls">
            <Button type="button" variant="outline" aria-label="Предыдущий период" onclick={() => move(-1)} disabled={expired || !!lockedBookingId}>‹</Button>
            <label class="field day-date-field">
              <span class="sr-only">Начало периода</span>
              {@render calendarDateInput()}
            </label>
            <Button type="button" variant="outline" aria-label="Следующий период" onclick={() => move(1)} disabled={expired || !!lockedBookingId}>›</Button>
          </div>
        </div>
      {:else}
      {@render calendarBranchField()}
      <div class="calendar-move" role="group" aria-label="Навигация по датам">
        <Button type="button" variant="outline" aria-label="Предыдущий период" onclick={() => move(-1)} disabled={expired || !!lockedBookingId}>Назад</Button>
        {@render calendarTodayButton()}
        <Button type="button" variant="outline" aria-label="Следующий период" onclick={() => move(1)} disabled={expired || !!lockedBookingId}>Вперёд</Button>
      </div>
      {#if monthMode}
        <label class="field">Месяц
          <Input type="month" value={date.slice(0, 7)} min="2000-01" max="2099-12" onchange={(event) => { if (!lockedBookingId && isCalendarMonth(event.currentTarget.value)) { date = event.currentTarget.value + "-01"; void load(true); } }} disabled={expired || !!lockedBookingId} required />
        </label>
      {:else}
      <label class="field">Начало периода
        {@render calendarDateInput()}
      </label>
      {/if}
      {/if}
      <Segment label="Период календаря"
        options={[
          { id: "day", label: "День", disabled: expired || !!lockedBookingId },
          { id: "week", label: "Неделя", disabled: expired || !!lockedBookingId },
          { id: "month", label: "Месяц", disabled: expired || !!lockedBookingId },
        ]}
        selected={monthMode ? "month" : days === 7 ? "week" : "day"} onSelect={selectPeriod} />
    </div>
    {#if !monthMode && date}
      <div class="calendar-date-strip">
        <DateStrip label={days === 7 ? "Выбор дня недели" : "Выбор дня"}
          days={calendarDateOptions(date, days === 7, expired || !!lockedBookingId || (days === 7 && !data))}
          selected={stripDate} onSelect={selectDate} />
      </div>
    {/if}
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
    {#if days !== 1 && !monthMode && !loading && !expired && data.days === days && data.locationId === branchId && data.localDate === date}
      {@render calendarMetrics(data)}
    {/if}
    <div class="day-panel-content">
    <div class="panel-head day-panel-head">
      <p>Часовой пояс: {data.timeZone}. Записей: {data.entries.length} (все статусы).</p>
    </div>
    <div class="calendar-content-split" class:day-with-rail={days !== 1 && data.days === days && !monthMode && data.locationId === branchId && data.localDate === date && !loading && !expired}>
      <div class="calendar-content-main">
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
      {#if data.days === 7}
        <ScrollArea axis="x" label="Записи за выбранный период" className="owner-week-scroll">
          <div class="owner-calendar-week">
            {#each groups as group (group.id)}
              <section class="owner-week-day" aria-label={group.label}>
                <h3>{calendarWeekHeading(group.id)}</h3>
                {#each group.entries as item (item.id)}
                  {#key session}
                    {#key data.locationId + "/" + data.localDate + "/" + data.days}
                      <OwnerBookingDetail {session} {getCalendarFocus} fetcher={reads.fetch} locationId={data.locationId} bookingId={item.id}
                        disabled={loading || expired} mutationBlocked={!!lockedBookingId && lockedBookingId !== item.id}
                        tryLock={() => tryLock(item.id)} releaseLock={() => releaseLock(item.id)} onChanged={afterBookingChange}
                        calendarVisit={{
                          title: item.serviceName,
                          subtitle: item.staffName,
                          time: (calendarClock?.format(new Date(item.startAt)) ?? "") + " — " + (calendarClock?.format(new Date(item.endAt)) ?? ""),
                          status: statusNames[item.status],
                          amountLabel: prices.format(Number(item.priceKopecks) / 100),
                        }} />
                    {/key}
                  {/key}
                {:else}
                  <p class="owner-form-note">Нет записей</p>
                {/each}
              </section>
            {/each}
          </div>
        </ScrollArea>
      {:else if data.entries.length}
        <div class="list-items owner-calendar-groups" aria-label="Записи за выбранный период">
          {#each groups as group (group.id)}
            <section class="owner-calendar-group">
              <h3>{group.label}</h3>
              {#each group.entries as item (item.id)}
            <div class="schedule-summary day-visit-summary">
              {#key session}
                {#key data.locationId + "/" + data.localDate + "/" + data.days}
                  <OwnerBookingDetail {session} {getCalendarFocus} fetcher={reads.fetch} locationId={data.locationId} bookingId={item.id} disabled={loading || expired} mutationBlocked={!!lockedBookingId && lockedBookingId !== item.id} tryLock={() => tryLock(item.id)} releaseLock={() => releaseLock(item.id)} onChanged={afterBookingChange}>
                    {#snippet triggerContent(expanded)}
                      <span class="day-visit-content">
                        <strong>{item.serviceName}</strong>
                        <span class="day-visit-staff">{item.staffName}</span>
                        <span class="day-visit-interval">{calendarClock?.format(new Date(item.startAt))} — {calendarClock?.format(new Date(item.endAt))}</span>
                        <span class="day-visit-price">{prices.format(Number(item.priceKopecks) / 100)}</span>
                        <span class="status-pill">{statusNames[item.status]}</span>
                        <span class="day-visit-disclosure">{expanded ? "Скрыть детали" : "Подробнее"} <span aria-hidden="true">›</span></span>
                      </span>
                    {/snippet}
                  </OwnerBookingDetail>
                {/key}
              {/key}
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
      </div>
      {#if days !== 1 && data.days === days && !monthMode && !loading && !expired}
        {@render calendarInspector(data)}
      {/if}
    </div>
    </div>
    <p class="owner-form-note">Стоимость сохранена при бронировании. Названия услуг и мастеров — из текущего справочника.</p>
  {/if}
    </div>
    {#if data && !error && branches.length && !monthData && !monthMode && days === 1 && data.days === days && !loading && !expired}
      {@render calendarInspector(data)}
    {/if}
  </div>
</section>

<style>
  .calendar-content-split, .calendar-content-main,
  .calendar-day-layout, .calendar-day-card,
  .day-panel-content, .day-panel-head { display: contents; }
  /* Day only: the calendar card and inspector are siblings, as in RC9.4.
     Week/month keep their existing card and layout. */
  .owner-calendar-is-day .calendar-day-layout {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    align-items: start;
    gap: 16px;
  }
  .owner-calendar-is-day .calendar-day-card { display: block; min-width: 0; }
  .calendar-inspector { display: grid; min-width: 0; gap: 16px; }
  @media (min-width: 1100px) {
    .calendar-content-split.day-with-rail,
    .calendar-day-layout.day-with-rail {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(235px, 280px);
      gap: 18px;
      align-items: start;
    }
    .day-with-rail > .calendar-content-main,
    .calendar-day-layout.day-with-rail .calendar-content-main { display: grid; min-width: 0; gap: 12px; }
  }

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
  .calendar-toolbar {
    display: flex;
    align-items: end;
    flex-wrap: wrap;
    gap: 8px 12px;
    padding-block-end: 10px;
    border-bottom: 1px solid var(--border);
  }
  .owner-calendar .calendar-toolbar .field {
    flex: 1 1 150px;
    width: auto;
  }
  .calendar-move {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    min-width: 0;
    max-width: 100%;
  }
  .calendar-move :global(button) {
    min-height: 44px;
    max-width: 100%;
  }
  .calendar-date-strip {
    padding-block: 6px;
    border-bottom: 1px solid var(--border);
  }
  .calendar-date-strip :global(.rhythm-date-strip) {
    grid-auto-columns: minmax(44px, 1fr);
    gap: 4px;
  }
  .calendar-date-strip :global(.rhythm-day) {
    min-width: 44px;
    padding-inline: 2px;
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
  .owner-calendar-week {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    align-items: stretch;
    min-width: 0;
  }
  .owner-week-day {
    display: grid;
    align-content: start;
    gap: 6px;
    min-width: 0;
    padding: 12px 7px;
    border-block-end: 1px solid var(--border);
  }
  .owner-week-day h3 {
    margin: 0;
    font-size: 14px;
    overflow-wrap: anywhere;
  }
  @media (width > 700px) {
    .owner-calendar-week {
      grid-template-columns: repeat(7, minmax(146px, 1fr));
      grid-auto-flow: column;
      grid-auto-columns: minmax(146px, 1fr);
    }
    .owner-week-day {
      min-height: 180px;
      border-inline-start: 1px solid var(--border);
    }
  }
  @media (max-width: 900px) {
    .owner-calendar-groups { grid-template-columns: minmax(0, 1fr); }
  }
  /* RC9.4 calendar(): summary precedes day-split (concept lines 1335–1339).
     Keep MetricStrip's own preference, labels and authorized values. */
  .calendar-day-metrics {
    min-width: 0;
    margin-block-end: 12px;
  }
  /* The clarification is supporting text, not a second padded panel. */
  .calendar-day-metric-note {
    margin: 6px 0 0;
    color: var(--rhythm-muted, var(--muted-foreground));
    font-size: 11px;
    line-height: 1.45;
    overflow-wrap: anywhere;
  }
  /* RC9.4 eventRow -> compact VisitRow (concept 265–310, 1187–1188):
     the whole record is the native detail action, not a second button row.
     Keep the full server-backed interval, staff, price, status and action text. */
  .owner-calendar-is-day .owner-calendar-group {
    padding: 8px;
  }
  .owner-calendar-is-day .day-visit-summary {
    display: block;
    padding: 0;
    border-bottom-color: var(--rhythm-line);
  }
  .owner-calendar-is-day .day-visit-summary :global(.owner-booking-detail > button[data-slot="button"]) {
    display: block;
    box-sizing: border-box;
    width: 100%;
    min-width: 0;
    min-height: 90px;
    height: auto;
    padding: 12px 10px;
    border: 0;
    border-radius: 0;
    background: transparent;
    color: var(--rhythm-ink);
    text-align: start;
    white-space: normal;
    transition-property: color, background-color, box-shadow;
  }
  .owner-calendar-is-day .day-visit-summary :global(.owner-booking-detail > button[data-slot="button"]:hover:not(:disabled)) {
    background: var(--rhythm-selected);
  }
  .owner-calendar-is-day .day-visit-summary :global(.owner-booking-detail > button[data-slot="button"]:focus-visible) {
    outline: 2px solid var(--rhythm-focus);
    outline-offset: -3px;
  }
  .day-visit-content {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, max-content);
    align-items: start;
    gap: 4px 8px;
    min-width: 0;
    width: 100%;
    font-size: 12px;
    line-height: 1.4;
    font-weight: 400;
    overflow-wrap: anywhere;
  }
  .day-visit-content > strong, .day-visit-staff, .day-visit-interval {
    grid-column: 1 / -1;
  }
  .day-visit-staff, .day-visit-interval, .day-visit-price {
    color: var(--rhythm-muted);
    min-width: 0;
  }
  .day-visit-content > .status-pill {
    grid-column: 1;
    justify-self: start;
    max-width: 100%;
    white-space: normal;
    overflow-wrap: anywhere;
    padding: 3px 6px;
  }
  .day-visit-price { grid-column: 1; }
  .day-visit-disclosure {
    grid-column: 2;
    grid-row: 4 / span 2;
    align-self: center;
    color: var(--rhythm-ink);
    font-weight: 600;
    max-width: 100%;
  }
  /* RC9.4 compact day controls. Keep the real controls, DOM order and
     native date picker; scope every override to the day view. */
  .owner-calendar-is-day .calendar-toolbar {
    padding: 8px 0;
    gap: 8px;
  }
  .owner-calendar-is-day .calendar-toolbar .field {
    margin: 0;
    gap: 4px;
  }
  .owner-calendar-is-day .calendar-move :global(button) {
    font-size: 12px;
    padding-inline: 8px;
    white-space: nowrap;
  }
  /* RC9.4 calendar() (line 1190): previous / current date / next share
     one row. Preserve the native date picker and Today's real action;
     put Today beside the existing branch field instead of adding a row. */
  .owner-calendar-is-day .day-date-navigation {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(228px, 1.3fr);
    align-items: end;
    gap: 8px;
    flex: 1 1 450px;
    width: 100%;
  }
  .day-branch-tools, .day-date-controls {
    display: grid;
    min-width: 0;
    align-items: end;
    gap: 4px;
  }
  .day-branch-tools { grid-template-columns: minmax(0, 1fr) max-content; }
  .day-date-controls { grid-template-columns: 44px minmax(0, 1fr) 44px; }
  .owner-calendar-is-day .day-date-navigation .field { width: 100%; }
  .owner-calendar-is-day .day-date-navigation .day-date-field { gap: 0; }
  .owner-calendar-is-day .day-date-navigation :global(button),
  .owner-calendar-is-day .day-date-navigation :global(input[type="date"]),
  .owner-calendar-is-day .day-date-navigation select {
    box-sizing: border-box;
    min-width: 0;
    min-height: 44px;
    min-block-size: 44px;
    height: auto;
  }
  .owner-calendar-is-day .day-date-navigation :global(input[type="date"]) {
    padding: 4px;
    font-size: 12px;
  }
  .owner-calendar-is-day .day-branch-tools select {
    padding-inline: 6px;
    font-size: 12px;
  }
  .owner-calendar-is-day .day-branch-tools :global(button) {
    min-width: 44px;
    padding-inline: 6px;
  }
  .owner-calendar-is-day .day-date-controls :global(button) {
    width: 44px;
    min-width: 44px;
    padding: 0;
    font-size: 23px;
  }
  /* RC9.4 calendar() line 1190: date navigation and Segment share
     the desktop toolbar. Reuse the actual branch, Today and native date
     controls; allow the existing flex wrap when the rail leaves less room.
     Do not change the verified mobile three-row layout. */
  @media (min-width: 1100px) {
    .owner-calendar-is-day .day-date-navigation {
      flex: 1 1 420px;
      width: auto;
      min-width: min(100%, 420px);
      grid-template-columns: minmax(0, 1fr) minmax(229px, 1.3fr);
    }
    .owner-calendar-is-day .calendar-toolbar :global(.rhythm-segment[data-component="Segment"]) {
      flex: 0 0 auto;
      flex-wrap: nowrap;
      gap: 2px;
      padding: 3px;
      max-width: 100%;
    }
    .owner-calendar-is-day .calendar-toolbar :global(.rhythm-segment[data-component="Segment"] > button[data-slot="button"]) {
      box-sizing: border-box;
      min-width: 44px;
      min-height: 44px;
      min-block-size: 44px;
      height: auto;
      padding: 6px 8px;
      font-size: 12px;
      white-space: nowrap;
    }
  }
  /* Do not interpolate responsive control geometry (Button uses transition-all).
     Keep color/focus feedback, including while entering or leaving mobile Day. */
  .owner-calendar-is-day .calendar-toolbar :global(button[data-slot="button"]),
  .owner-calendar-is-day .calendar-date-strip :global(button[data-slot="button"]) {
    transition-property: color, background-color, border-color, box-shadow;
  }
  @media (max-width: 360px) {
    /* Classic scrollbar reduces clientWidth below the legacy body minimum.
       Only relax it while this verified day screen is mounted. */
    :global(body:has(.verified-owner-shell .owner-calendar-is-day)) {
      min-width: 0;
    }
  }
  @media (max-width: 600px) {
    /* RC9.4 calendar() mobile-list is directly inside the calendar panel
       (line 1190), with panel-head and compact VisitRow separators
       (lines 3, 265–310). Use the same single surface; keep real staff
       grouping and every native detail trigger. The other card content
       retains the existing mobile .card 21px inset. */
    .owner-calendar-is-day .calendar-day-card {
      --day-card-inline-inset: 21px;
      padding-inline: var(--day-card-inline-inset);
    }
    /* RC9.4 calendar() line 1190: panel-head immediately precedes the
       mobile list; original mobile padding 16px (lines 5, 83), one
       bottom separator (line 3). Keep real metadata and the existing
       native timeline disclosure in that same header row. The contents
       wrappers preserve desktop/Week DOM order and grid placement. */
    .owner-calendar-is-day .day-panel-content {
      display: grid;
      grid-template-columns: minmax(0, 1fr) max-content;
      align-items: start;
      margin-inline: calc(-1 * var(--day-card-inline-inset));
    }
    .owner-calendar-is-day .day-panel-content::before {
      content: "";
      grid-area: 1 / 1 / 2 / -1;
      align-self: stretch;
      border-bottom: 1px solid var(--rhythm-line);
      pointer-events: none;
    }
    .owner-calendar-is-day .day-panel-head {
      display: block;
      grid-area: 1 / 1;
      align-self: center;
      min-width: 0;
      padding: 16px 4px 16px 16px;
    }
    .owner-calendar-is-day .day-panel-head p {
      margin: 0;
      font-size: 11px;
      line-height: 1.45;
      overflow-wrap: anywhere;
    }
    .owner-calendar-is-day .day-panel-content:not(:has(:global(.owner-timeline-toggle))) .day-panel-head {
      grid-column: 1 / -1;
      padding-inline: 16px;
    }
    .owner-calendar-is-day .day-panel-content .calendar-content-main > :global(*) {
      grid-column: 1 / -1;
      min-width: 0;
      margin-inline: var(--day-card-inline-inset);
    }
    .owner-calendar-is-day .day-panel-content .calendar-content-main > :global(button) {
      justify-self: start;
    }
    .owner-calendar-is-day .day-panel-content .calendar-content-main > :global(.owner-timeline-toggle) {
      grid-area: 1 / 2;
      align-self: center;
      justify-self: end;
      margin: 16px 16px 16px 0;
      min-height: 44px;
      min-width: 44px;
      height: auto;
      font-size: 12px;
      padding-inline: 8px;
      transition-property: color, background-color, border-color, box-shadow;
    }
    .owner-calendar-is-day .day-panel-content .calendar-content-main > .owner-calendar-groups {
      margin: 0;
      gap: 0;
    }
    .owner-calendar-is-day .owner-calendar-group {
      border: 0;
      border-radius: 0;
      padding: 0;
    }
    .owner-calendar-is-day .owner-calendar-group h3 {
      margin: 0;
      padding: 12px 10px;
      border-bottom: 1px solid var(--rhythm-line);
    }
    .owner-calendar-is-day .calendar-toolbar {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      align-items: stretch;
    }
    .owner-calendar-is-day .calendar-toolbar .field {
      width: 100%;
    }
    .owner-calendar-is-day .day-date-navigation {
      grid-template-columns: minmax(0, 1fr);
    }
    .owner-calendar-is-day .calendar-toolbar :global([data-component="Segment"]) {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      min-width: 0;
      gap: 2px;
      padding: 3px;
    }
    /* Target the actual Rhythm Button slot, not only its element tag.
       Preserve a 44px minimum even when the shared Segment uses 40px. */
    .owner-calendar-is-day .calendar-toolbar :global(.rhythm-segment[data-component="Segment"] > button[data-slot="button"]) {
      min-width: 0;
      box-sizing: border-box;
      height: auto;
      min-height: 44px;
      min-block-size: 44px;
      padding: 6px 2px;
      font-size: 12px;
      white-space: nowrap;
    }
    .owner-calendar-is-day .calendar-date-strip :global(.rhythm-date-strip) {
      grid-template-columns: repeat(7, minmax(0, 1fr));
      grid-auto-columns: minmax(0, 1fr);
      gap: 2px;
      padding: 0;
    }
    .owner-calendar-is-day .calendar-date-strip :global(.rhythm-day) {
      width: 100%;
      min-width: 0;
      min-height: 44px;
      padding: 4px 1px;
      font-size: 12px;
    }
    .owner-calendar-is-day .calendar-date-strip :global(.rhythm-day small) {
      font-size: 10px;
    }
    .owner-calendar-is-week {
      padding: 12px;
    }
    .owner-calendar-is-week .calendar-toolbar {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px;
      align-items: end;
    }
    .owner-calendar-is-week .calendar-toolbar .field {
      grid-row: 1;
      margin: 0;
      gap: 4px;
    }
    .owner-calendar-is-week .calendar-move {
      display: grid;
      grid-column: 1 / -1;
      grid-template-columns: repeat(3, minmax(0, 1fr));
    }
    .owner-calendar-is-week .calendar-move :global(button) {
      font-size: 0.75rem;
      padding-inline: 4px;
      white-space: nowrap;
    }
    .owner-calendar-is-week .calendar-toolbar :global([data-component="Segment"]) {
      grid-column: 1 / -1;
    }
    .owner-calendar-is-week .calendar-date-strip :global(.rhythm-date-strip) {
      grid-auto-columns: minmax(0, 1fr);
      grid-template-columns: repeat(7, minmax(0, 1fr));
      gap: 2px;
    }
    .owner-calendar-is-week .calendar-date-strip :global(.rhythm-day) {
      min-width: 0;
      min-height: 44px;
      width: 100%;
    }
  }
  .owner-calendar .schedule-summary > div {
    min-width: 0;
    overflow-wrap: anywhere;
  }
</style>
