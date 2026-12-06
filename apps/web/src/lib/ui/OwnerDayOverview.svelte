<script lang="ts">
  import { onMount, type Snippet } from "svelte";
  import ActionButton from "../components/rhythm/ActionButton.svelte";
  import MetricStrip from "../components/rhythm/MetricStrip.svelte";
  import VisitRow from "../components/rhythm/VisitRow.svelte";
  import type { VerifiedOwnerSession } from "../owner-auth";
  import { branchToday, type OwnerReads } from "../owner-reads";
  import { CalendarReadError, type CalendarStatus, type OwnerCalendar, type OwnerCalendarVisitTarget } from "../owner-calendar-api";
  import { summarizeOwnerDay } from "../owner-overview-day";
  import type { WorkspaceLocation } from "../workspace-overview-api";
  import OwnerReadPlaceholder from "./OwnerReadPlaceholder.svelte";

  export let session: VerifiedOwnerSession;
  export let reads: OwnerReads;
  export let locations: readonly WorkspaceLocation[];
  export let overviewReady: boolean;
  export let overviewUnavailable: Snippet;
  export let selectedId = "";
  export let supportingContent: Snippet<[readonly WorkspaceLocation[]]>;
  export let onOpenCalendar: (locationId: string, visit?: OwnerCalendarVisitTarget) => void;

  let data: OwnerCalendar | null = null;
  let loading = false;
  let error = "";
  let generation = 0;
  let mounted = false;
  let activated = false;
  const limit = 10;
  const currency = new Intl.NumberFormat("ru-RU", { style: "currency", currency: "RUB" });
  const statusNames: Record<CalendarStatus, string> = {
    Confirmed: "Подтверждена",
    CancelledByClient: "Отменена клиентом",
    CancelledByBusiness: "Отменена салоном",
    Completed: "Завершена",
    NoShow: "Неявка",
  };

  $: branches = locations.filter((location) => location.timeZone !== null);
  $: summary = data ? summarizeOwnerDay(data.entries) : null;
  $: clock = data ? new Intl.DateTimeFormat("ru-RU", {
    timeZone: data.timeZone, dateStyle: "short", timeStyle: "short",
  }) : null;

  async function load(id: string): Promise<void> {
    const current = ++generation;
    selectedId = id;
    data = null;
    error = "";
    loading = false;
    const branch = locations.find((location) => location.locationId === id);
    if (!branch?.timeZone) return;
    loading = true;
    try {
      const date = branchToday(branch.timeZone);
      const result = await reads.calendar(id, date, 1).load();
      if (generation !== current) return;
      if (result.localDate !== branchToday(result.timeZone)) {
        error = "Дата филиала изменилась. Обновите ленту.";
        return;
      }
      data = result;
    } catch (reason) {
      if (generation !== current) return;
      error = reason instanceof CalendarReadError && reason.reason === "period-too-dense"
        ? "Слишком много записей для обзора. Откройте календарь."
        : reason instanceof CalendarReadError && reason.reason === "unauthorized"
          ? "Сеанс завершился или права изменились. Войдите заново."
          : "Не удалось загрузить записи филиала.";
    } finally {
      if (generation === current) loading = false;
    }
  }

  function setAvailability(ready: boolean, nextBranches: readonly WorkspaceLocation[], lastSelected: string): void {
    if (!mounted || activated === ready) return;
    activated = ready;
    if (!ready) {
      generation++;
      data = null;
      error = "";
      loading = false;
      return;
    }
    const initial = nextBranches.find((branch) => branch.locationId === lastSelected) ?? nextBranches[0];
    void load(initial?.locationId ?? "");
  }

  $: setAvailability(overviewReady && mounted, branches, selectedId);
  onMount(() => {
    mounted = true;
    return () => { generation++; };
  });
</script>

<section class="owner-day-overview" aria-label="Обзор дня">
  {#if overviewReady && branches.length}
    <div class="overview-context">
      <label class="field">Филиал ленты
        <select value={selectedId} onchange={(event) => void load(event.currentTarget.value)}>
          {#each branches as branch (branch.locationId)}
            <option value={branch.locationId}>{branch.displayName}</option>
          {/each}
        </select>
      </label>
      {#if data && summary && clock}
        <p class="owner-form-note">Дата: {data.localDate}. Часовой пояс: {data.timeZone}.</p>
      {/if}
    </div>
    {#if data && summary && clock}
      <MetricStrip label="Показатели дня филиала" storageKey={"kuki:owner:overview:metrics:" + session.tenantId}
        items={[
          { id: "visits", label: "Записи за день", value: String(summary.entries) },
          { id: "cost", label: "Стоимость подтверждённых", value: currency.format(summary.confirmedPriceKopecks / 100) },
          { id: "staff", label: "Мастеров с подтверждёнными", value: summary.confirmedStaff === null ? "—" : String(summary.confirmedStaff) },
        ]} />
      <p class="owner-form-note">Стоимость записей не означает полученную оплату. Учитываются записи, пересекающие день филиала.</p>
    {/if}
  {/if}
  <div class="overview-board">
    {#if !overviewReady}
      <div class="overview-day-feed">
        {@render overviewUnavailable()}
      </div>
    {:else}
    <section class="card overview-day-feed" class:overview-empty-feed={data && summary && clock && !loading && !error && !data.entries.length} aria-label="Лента дня">
      <h2>Лента дня</h2>
      {#if !branches.length}
        <p class="empty-mini">Нет филиалов с настроенным часовым поясом.</p>
      {:else}
        {#if loading}
          <OwnerReadPlaceholder label="Загружаем записи филиала…" />
        {:else if error}
          <p class="alert-error" role="alert">{error}</p>
          <ActionButton onclick={() => void load(selectedId)}>Повторить загрузку</ActionButton>
        {:else if data && summary && clock}
          {#if data.entries.length}
            <div class="overview-visit-list">
              {#each data.entries.slice(0, limit) as entry (entry.id)}
                <VisitRow wholeRowAction visit={{
                  time: clock.format(new Date(entry.startAt)),
                  title: entry.serviceName,
                  subtitle: entry.staffName,
                  status: statusNames[entry.status],
                  amountLabel: currency.format(Number(entry.priceKopecks) / 100),
                }} onOpen={() => {
                  if (data && data.locationId === selectedId) {
                    onOpenCalendar(data.locationId, { bookingId: entry.id, localDate: data.localDate });
                  }
                }} />
              {/each}
            </div>
            {#if data.entries.length > limit}
              <p>Первые {limit} из {data.entries.length} записей. Остальные — в календаре.</p>
            {/if}
          {:else}
            <p class="empty-mini">На сегодня записей нет.</p>
          {/if}
        {/if}
        <div class="overview-calendar-action">
          <ActionButton onclick={() => onOpenCalendar(selectedId)}>Весь календарь</ActionButton>
        </div>
      {/if}
    </section>
    {/if}
    <div class="overview-support">
      {@render supportingContent(locations)}
    </div>
  </div>
</section>

<style>
  .owner-day-overview {
    display: grid;
    gap: 12px;
    min-width: 0;
    max-width: 100%;
    overflow-wrap: anywhere;
  }
  .overview-context {
    display: flex;
    align-items: end;
    flex-wrap: wrap;
    gap: 8px 16px;
  }
  .overview-context .field {
    flex: 0 1 19rem;
    min-width: 0;
  }
  .owner-day-overview select {
    min-width: 0;
    max-width: 100%;
    width: 100%;
  }
  .overview-context p {
    flex: 1 1 14rem;
    margin: 0;
  }
  .overview-board {
    display: grid;
    grid-template-columns: minmax(0, 1.3fr) minmax(280px, .85fr);
    gap: 22px;
    align-items: start;
    min-width: 0;
  }
  .overview-day-feed, .overview-support, .overview-visit-list {
    display: grid;
    min-width: 0;
    gap: 16px;
    align-content: start;
  }
  .overview-calendar-action {
    border-top: 1px solid var(--cookie-border);
    padding-top: 14px;
    display: grid;
    min-width: 0;
  }
  .overview-calendar-action :global(button) {
    width: 100%;
  }
  /* RC9.4 empty desktop feed: separate header, empty message, and action. */
  @media (min-width: 761px) {
    .overview-empty-feed {
      padding: 0;
      gap: 0;
    }
    .overview-empty-feed h2 {
      margin: 0;
      padding: 20px;
      border-bottom: 1px solid var(--cookie-border);
    }
    .overview-empty-feed .empty-mini {
      min-height: 0;
      margin: 0;
      padding: 28px 20px;
    }
    .overview-empty-feed .overview-calendar-action {
      padding: 20px;
    }
  }
  /* Keep the service name readable when the tablet overview has two columns. */
  @media (min-width: 761px) and (max-width: 950px) {
    .overview-visit-list { gap: 0; }
    .overview-visit-list :global(.rhythm-record) {
      display: grid;
      grid-template-columns: minmax(0, max-content) minmax(0, 1fr);
      align-items: start;
      gap: 8px 10px;
    }
    .overview-visit-list :global(.rhythm-copy) { min-width: 0; }
    .overview-visit-list :global(.rhythm-record > button) { justify-self: start; }
  }
  @media (max-width: 760px) {
    .overview-board {
      grid-template-columns: minmax(0, 1fr);
      gap: 16px;
    }
  }
  /* RC9.4: keep the day feed early on mobile without hiding its context. */
  @media (max-width: 680px) {
    .owner-day-overview {
      gap: 8px;
    }
    .overview-context {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: 4px;
    }
    .overview-context .field {
      display: grid;
      grid-template-columns: minmax(0, 6.25rem) minmax(0, 1fr);
      align-items: center;
      gap: 8px;
      margin: 0;
    }
    .overview-context select {
      min-height: 44px;
      font-size: 16px;
    }
    .overview-context p.owner-form-note,
    .owner-day-overview > p.owner-form-note {
      display: block;
      margin: 0;
      padding: 0;
      border: 0;
      background: transparent;
      color: var(--rhythm-muted, var(--muted-foreground));
      font-size: 12px;
      line-height: 1.35;
    }
    .overview-board {
      gap: 12px;
    }
    .overview-day-feed {
      padding: 16px;
      gap: 10px;
    }
    .overview-day-feed h2 {
      margin: 0;
      font-size: 18px;
      line-height: 1.3;
    }
    .overview-visit-list :global(.rhythm-record) {
      display: grid;
      grid-template-columns: minmax(0, 6rem) minmax(0, 1fr);
      align-items: start;
      gap: 8px 10px;
    }
    .overview-visit-list :global(.rhythm-record > *) { min-width: 0; }
    .overview-visit-list :global(.rhythm-record > .rhythm-trailing) {
      max-width: 100%;
      text-align: start;
    }
    .overview-visit-list :global(.rhythm-copy) { overflow-wrap: anywhere; }
    .overview-visit-list :global(.rhythm-record > button) { justify-self: start; }
    .overview-day-feed .empty-mini {
      min-height: 76px;
      margin: 0;
      padding: 12px 0;
    }
    .overview-calendar-action {
      padding-top: 10px;
    }
  }
</style>
