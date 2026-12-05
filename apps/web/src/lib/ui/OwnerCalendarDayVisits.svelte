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
  <aside class="day-visits" aria-label="Визиты дня">
    <header class="day-visits-head">
      <h2>Визиты дня</h2>
      <span>{visits.length}</span>
    </header>
    {#if visits.length}
      <ScrollArea label="Список визитов дня" className="day-visits-scroll">
        <ul class="day-visits-list">
          {#each visits as visit (visit.id)}
            <li><VisitRow {visit} onOpen={() => onOpen(visit.id)} /></li>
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
    gap: 8px;
    list-style: none;
    margin: 0;
    padding: 0;
    min-width: 0;
  }
  .day-visits-list li {
    min-width: 0;
    padding-bottom: 8px;
    border-bottom: 1px solid var(--border);
  }
  .day-visits-list li :global(.rhythm-record) {
    min-width: 0;
    max-width: 100%;
    flex-wrap: wrap;
  }
  .day-visits-list li :global(.rhythm-copy) {
    min-width: 0;
    overflow-wrap: anywhere;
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
