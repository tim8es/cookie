<script lang="ts">
  let { targetId, expanded, onclick, compact = false, disabled = false }: {
    targetId: string;
    expanded: boolean;
    onclick: () => void;
    compact?: boolean;
    disabled?: boolean;
  } = $props();
</script>

<button type="button" class="rhythm-metrics-toggle" class:compact aria-controls={targetId}
  aria-expanded={expanded} aria-label={compact ? (expanded ? "Скрыть показатели" : "Показать показатели") : undefined}
  {disabled} {onclick}>
  {compact ? "Показатели" : expanded ? "Скрыть показатели" : "Показать показатели"}
  <span aria-hidden="true">{expanded ? "⌃" : "⌄"}</span>
</button>

<style>
  /* RC9.4 context action, with the actual native target at least 44px. */
  button.rhythm-metrics-toggle.compact {
    min-height: 44px;
    min-width: 44px;
    max-width: 100%;
    font-size: 13px;
    white-space: nowrap;
  }
  button.rhythm-metrics-toggle.compact:focus-visible {
    outline: 2px solid var(--rhythm-focus);
    outline-offset: 2px;
  }
</style>
