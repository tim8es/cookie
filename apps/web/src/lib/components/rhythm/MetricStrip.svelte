<script lang="ts">
  import type { MetricItem } from "./contracts.js";
  import MetricToggle from "./MetricToggle.svelte";

  let {
    items,
    storageKey,
    label = "Показатели раздела",
    initiallyExpanded = true,
    externalToggle = false,
    gridId,
    onExpandedChange,
  }: {
    items: readonly MetricItem[];
    storageKey: string;
    label?: string;
    initiallyExpanded?: boolean;
    /** An external MetricToggle may render in the owning PageHeader. */
    externalToggle?: boolean;
    gridId?: string;
    onExpandedChange?: (expanded: boolean) => void;
  } = $props();

  let expanded = $state(initiallyExpanded);
  const generatedId = $props.id();
  const targetId = $derived(gridId ?? generatedId);

  // A mounted widget may be reused for another role, organization or screen.
  // Always hydrate the preference for the *current* scope, not the last one.
  // Effects run only in the browser, so SSR never reads localStorage.
  $effect(() => {
    const key = storageKey;
    const fallback = initiallyExpanded;
    let next = fallback;
    try {
      const cached = localStorage.getItem(key);
      if (cached === "hidden") next = false;
      if (cached === "shown") next = true;
    } catch {
      // Private browsing or blocked storage: the control still works.
    }
    expanded = next;
  });

  $effect(() => { onExpandedChange?.(expanded); });

  export function toggle() {
    expanded = !expanded;
    try {
      localStorage.setItem(storageKey, expanded ? "shown" : "hidden");
    } catch {
      // Preference persistence is best effort, never a blocker.
    }
  }
</script>

<section class="rhythm-metrics" data-component="MetricStrip" data-expanded={expanded} aria-label={label}>
  {#if !externalToggle}
    <div class="rhythm-metrics-toolbar">
      <MetricToggle {targetId} {expanded} onclick={toggle} />
    </div>
  {/if}
  <div class="rhythm-metrics-grid" id={targetId} hidden={!expanded}>
    {#each items as metric (metric.id)}
      <div class="rhythm-metric">
        <strong>{metric.value}</strong>
        <span>{metric.label}</span>
      </div>
    {/each}
  </div>
</section>
