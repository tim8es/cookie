<script lang="ts">
  import { Button } from "../components/ui/button/index.js";
  import type { RealLocation } from "../locations-api";
  import type { VerifiedOwnerSession } from "../owner-auth";
  import type { OwnerCalendar } from "../owner-calendar-api";
  import type { OwnerReads } from "../owner-reads";
  import OwnerReadPlaceholder from "./OwnerReadPlaceholder.svelte";

  let {
    data,
    session,
    reads,
    locations,
    open,
    disabled = false,
    onToggle,
  }: {
    data: OwnerCalendar;
    session: VerifiedOwnerSession;
    reads: OwnerReads;
    locations: readonly Pick<RealLocation, "id" | "displayName" | "timeZone">[];
    open: boolean;
    disabled?: boolean;
    onToggle: () => void;
  } = $props();

  // The parent owns the disclosure and resets it before every calendar read,
  // on session expiry and when a booking operation locks the calendar.
  // Only the explicit disclosure mounts the existing read-only workflow.
  let expanded = $derived(open && !disabled && data.days === 1);
</script>

{#if data.days === 1}
  <section class="free-windows" aria-label="Свободные окна">
    <header>
      <h2>Свободные окна</h2>
    </header>
    <p class="free-windows-note">
      Выберите мастера и услугу, чтобы проверить доступность на выбранный день.
    </p>
    <Button type="button" variant="outline" class="free-windows-toggle"
      {disabled} aria-expanded={expanded} onclick={onToggle}>
      {expanded ? "Скрыть доступные интервалы" : "Проверить доступные интервалы"}
    </Button>
    {#if expanded}
      {#key session}
        {#key data}
          {#await import("./OwnerCalendarAvailability.svelte")}
            <OwnerReadPlaceholder label="Загружаем раздел доступности…" />
          {:then module}
            <module.default {session} {reads} {data} {locations} />
          {:catch}
            <p role="alert">Не удалось открыть раздел доступности. Сверните и откройте его повторно.</p>
          {/await}
        {/key}
      {/key}
    {/if}
  </section>
{/if}

<style>
  .free-windows {
    display: grid;
    align-content: start;
    gap: var(--rhythm-gap, 12px);
    min-width: 0;
    max-width: 100%;
    overflow-wrap: anywhere;
  }
  header {
    padding-bottom: 9px;
    border-bottom: 1px solid var(--border);
  }
  h2 {
    margin: 0;
    font-size: 1rem;
    font-weight: 600;
  }
  .free-windows-note {
    margin: 0;
    font-size: 0.875rem;
    color: var(--muted-foreground);
  }
  .free-windows :global(.free-windows-toggle) {
    width: 100%;
    min-width: 0;
    min-height: var(--rhythm-control-height, 44px);
    height: auto;
    white-space: normal;
    overflow-wrap: anywhere;
  }
</style>
