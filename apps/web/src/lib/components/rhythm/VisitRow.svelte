<script lang="ts">
  import ActionButton from "./ActionButton.svelte";
  import { Button } from "$lib/components/ui/button/index.js";
  import RowContent from "./RowContent.svelte";
  import type { VisitDisplay } from "./contracts.js";

  let {
    visit,
    onOpen,
    expanded,
    wholeRowAction = false,
    disabled = false,
  }: {
    visit: VisitDisplay;
    onOpen?: () => void;
    expanded?: boolean;
    wholeRowAction?: boolean;
    disabled?: boolean;
  } = $props();
</script>

{#if expanded !== undefined && onOpen}
  <Button type="button" variant="outline" class="rhythm-visit-calendar" data-component="VisitRow"
    aria-expanded={expanded} aria-label={(expanded ? "Скрыть детали: " : "Подробнее: ") + visit.title + ", " + visit.time + ", " + (visit.subtitle ?? "") + ", " + visit.status + ", " + (visit.amountLabel ?? "")}
    {disabled} onclick={onOpen}>
    <span class="visit-time">{visit.time}</span>
    <RowContent title={visit.title} description={visit.subtitle} status={visit.status} detail={visit.amountLabel} />
  </Button>
{:else if wholeRowAction && onOpen}
  <button type="button" class="rhythm-record overview-visit-action" data-component="VisitRow"
    aria-label={["Открыть запись: " + visit.title, visit.time, visit.subtitle, visit.status, visit.amountLabel].filter(Boolean).join(", ")}
    {disabled} onclick={onOpen}>
    <RowContent title={visit.title} description={visit.subtitle} status={visit.status} detail={visit.amountLabel}>
      {#snippet leading()}<span class="rhythm-trailing">{visit.time}</span>{/snippet}
    </RowContent>
  </button>
{:else}
<div class="rhythm-record" data-component="VisitRow">
  <RowContent title={visit.title} description={visit.subtitle} status={visit.status} detail={visit.amountLabel}>
    {#snippet leading()}<span class="rhythm-trailing">{visit.time}</span>{/snippet}
  </RowContent>
  {#if onOpen}
    <ActionButton
      label={"Открыть запись: " + visit.title + ", " + visit.time}
      {disabled} onclick={onOpen}
    >Открыть</ActionButton>
  {/if}
</div>
{/if}

<style>
  button.overview-visit-action {
    width: 100%;
    min-height: 44px;
    text-align: start;
    white-space: normal;
    font: inherit;
    color: inherit;
    background: transparent;
    border: 0;
    border-bottom: 1px solid var(--rhythm-line);
  }
  button.overview-visit-action:hover:not(:disabled) {
    background: var(--rhythm-selected);
  }
  :global(button.rhythm-visit-calendar) {
    display: grid;
    justify-items: start;
    align-content: start;
    gap: 4px;
    width: 100%;
    min-width: 0;
    min-height: 60px;
    height: auto;
    padding: 9px;
    text-align: start;
    white-space: normal;
    overflow-wrap: anywhere;
    background: var(--rhythm-selected, var(--muted));
    color: var(--rhythm-on-selected, var(--foreground));
    border: 1px solid var(--rhythm-line, var(--border));
    border-inline-start: 3px solid var(--rhythm-selected-line, var(--primary));
    border-radius: 6px;
    font-size: 12px;
  }
  :global(button.rhythm-visit-calendar .rhythm-trailing) {
    max-width: 100%;
    text-align: start;
  }
  .visit-time { font-variant-numeric: tabular-nums; }
  @media (max-width: 900px) {
    :global(button.rhythm-visit-calendar) {
      grid-template-columns: minmax(0, 84px) minmax(0, 1fr);
      align-items: start;
    }
    .visit-time { grid-row: 1 / span 2; }
    :global(button.rhythm-visit-calendar .rhythm-copy),
    :global(button.rhythm-visit-calendar .rhythm-trailing) { grid-column: 2; }
  }
</style>
