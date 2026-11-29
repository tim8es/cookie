<script lang="ts">
  import { onMount } from "svelte";
  import StagingAvailabilityPanel from "./StagingAvailabilityPanel.svelte";
  import OwnerReadPlaceholder from "./OwnerReadPlaceholder.svelte";
  import ActionButton from "../components/rhythm/ActionButton.svelte";
  import type { OwnerCalendar } from "../owner-calendar-api";
  import type { VerifiedOwnerSession } from "../owner-auth";
  import type { OwnerReads } from "../owner-reads";
  import type { RealStaff } from "../staff-api";
  import type { RealLocation } from "../locations-api";

  export let data: OwnerCalendar;
  export let session: VerifiedOwnerSession;
  export let reads: OwnerReads;
  export let locations: readonly Pick<RealLocation, "id" | "displayName" | "timeZone">[];

  let staff: readonly RealStaff[] = [];
  let loading = true;
  let error = "";
  let generation = 0;

  async function load(): Promise<void> {
    const current = ++generation;
    loading = true;
    error = "";
    staff = [];
    try {
      const directory = await reads.staff.load();
      if (generation === current) staff = directory.staff;
    } catch {
      if (generation === current) error = "Не удалось загрузить мастеров. Повторите запрос.";
    } finally {
      if (generation === current) loading = false;
    }
  }

  onMount(() => {
    void load();
    return () => { generation++; };
  });
</script>

<div class="owner-calendar-availability">
  {#if loading}
    <OwnerReadPlaceholder label="Загружаем мастеров…" />
  {:else if error}
    <p role="alert">{error}</p>
    <ActionButton onclick={() => void load()}>Повторить загрузку мастеров</ActionButton>
  {:else}
    <StagingAvailabilityPanel {session} fetcher={reads.fetch} {staff} {locations}
      scope={{ locationId: data.locationId, localDate: data.localDate, timeZone: data.timeZone }} />
  {/if}
</div>
