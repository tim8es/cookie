<script lang="ts">
  import VisitRow from "../components/rhythm/VisitRow.svelte";
  import ScrollArea from "../components/rhythm/ScrollArea.svelte";
  import type { OwnerCalendar } from "../owner-calendar-api";
  import { dayVisits } from "../owner-calendar-day-visits";

  let {
    data,
    locationId,
    localDate,
    onOpen,
  }: {
    data: OwnerCalendar;
    locationId: string;
    localDate: string;
    onOpen: (bookingId: string) => void;
  } = $props();

  const visits = $derived(dayVisits(data, locationId, localDate));
</script>

{#if visits !== null}
  <aside class="day-visits" class:compact-day={data.days === 1} aria-label="Визиты дня">
    <header class="day-visits-head">
      <h2>Визиты дня</h2>
      <span>{visits.length}</span>
    </header>
    {#if visits.length}
      <ScrollArea label="Список визитов дня" className="day-visits-scroll">
        <ul class="day-visits-list">
          {#each visits as visit (visit.id)}
            <li><VisitRow {visit} wholeRowAction onOpen={() => onOpen(visit.id)} /></li>
          {/each}
        </ul>
      </ScrollArea>
    {:else}
      <p>На выбранный день нет визитов.</p>
    {/if}
  </aside>
{/if}

<style>
  .day-visits {
    min-width: 0;
    max-width: 100%;
    display: grid;
    gap: 12px;
    align-self: start;
    overflow-wrap: anywhere;
  }
  .day-visits-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding-bottom: 9px;
    border-bottom: 1px solid var(--border);
  }
  .day-visits-head h2 {
    margin: 0;
    font-size: 1rem;
  }
  .day-visits-head span,
  .day-visits p {
    color: var(--muted-foreground);
    font-size: 0.875rem;
    margin: 0;
  }
  .day-visits-list {
    display: grid;
    gap: 12px;
    list-style: none;
    margin: 0;
    padding: 0;
    min-width: 0;
  }
  .day-visits-list li {
    min-width: 0;
  }
  /* RC9.4 inspector-row: one native row action, compact columns and
     one separator. Retain the authorized time (including offset), service,
     staff and status; the time column is wider than the prototype's 46px.
     Scoped here so Overview and other VisitRow consumers stay unchanged. */
  .day-visits-list li :global(button.rhythm-record.overview-visit-action) {
    display: grid;
    grid-template-columns: minmax(64px, 80px) minmax(0, 1fr) 10px;
    align-items: center;
    gap: 8px;
    width: 100%;
    min-width: 0;
    max-width: 100%;
    min-height: 46px;
    padding: 10px 0;
    border: 0;
    border-bottom: 1px solid var(--border);
    text-align: start;
    white-space: normal;
    word-break: normal;
    overflow-wrap: break-word;
  }
  .day-visits-list li :global(button.rhythm-record.overview-visit-action:focus-visible) {
    outline: 2px solid var(--rhythm-focus);
    outline-offset: -2px;
  }
  .day-visits-list li :global(button.rhythm-record.overview-visit-action::after) {
    content: "";
    width: 7px;
    height: 7px;
    border-block-start: 1px solid currentColor;
    border-inline-end: 1px solid currentColor;
    transform: rotate(45deg);
    justify-self: center;
  }
  .day-visits-list li :global(.rhythm-trailing) {
    max-width: 100%;
    text-align: start;
    font-size: 13px;
    font-variant-numeric: tabular-nums;
    line-height: 1.35;
    word-break: normal;
    overflow-wrap: break-word;
  }
  .day-visits-list li :global(.rhythm-copy) {
    min-width: 0;
    gap: 2px;
    word-break: normal;
    overflow-wrap: break-word;
  }
  .day-visits-list li :global(.rhythm-copy strong) {
    font-size: 13px;
    line-height: 1.35;
  }
  .day-visits-list li :global(.rhythm-copy small) {
    font-size: 12px;
    line-height: 1.35;
  }
  /* RC9.4 inspector-row (44, 1337): 13px subject, 11px supporting
     copy, 10px vertical padding and a 46px minimum native row. Unlike
     the prototype, we must keep both real staff and booking status.
     Let the two supporting fields share a line when they fit, otherwise
     wrap naturally without clipping; preserve DOM order and labels. */
  .compact-day .day-visits-list li :global(.rhythm-copy) {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 2px 6px;
  }
  .compact-day .day-visits-list li :global(.rhythm-copy strong) {
    flex: 0 0 100%;
    min-width: 0;
  }
  .compact-day .day-visits-list li :global(.rhythm-copy small) {
    flex: 0 1 auto;
    min-width: 0;
    max-width: 100%;
    font-size: 11px;
    line-height: 1.4;
  }
  @media (min-width: 1100px) {
    .day-visits :global(.day-visits-scroll) {
      max-block-size: 65vh;
      overflow-y: auto;
      overscroll-behavior-block: contain;
    }
  }
  @media (max-width: 1099px) {
    .day-visits :global(.day-visits-scroll) {
      max-block-size: none;
      overflow: visible;
    }
  }
</style>
