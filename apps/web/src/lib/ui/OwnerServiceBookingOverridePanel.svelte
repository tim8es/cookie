<script lang="ts">
  import { onMount } from "svelte";
  import ActionButton from "../components/rhythm/ActionButton.svelte";
  import OwnerBookingPolicyForm from "./OwnerBookingPolicyForm.svelte";
  import OwnerServiceBookingOverrideForm from "./OwnerServiceBookingOverrideForm.svelte";
  import type { VerifiedOwnerSession } from "../owner-auth";
  import { createServicePolicyPanel, initialPolicyPanelState } from "../owner-service-booking-policy-panel";

  // Explicit isolated harness opt-in; not registered in the workspace or routes.
  export let enabled = false;
  export let session: VerifiedOwnerSession | null;
  export let serviceId: string;
  export let serviceName: string;
  export let fetcher: typeof fetch;

  const unset = { customerCancelCutoffMinutes: null, customerRescheduleCutoffMinutes: null };
  let mounted = false;
  let panel: ReturnType<typeof createServicePolicyPanel> | null = null;
  let view = initialPolicyPanelState;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  function close(): void {
    panel?.close();
    panel = null;
    clearTimeout(expiry);
    view = initialPolicyPanelState;
  }
  onMount(() => { mounted = true; return () => { mounted = false; close(); }; });
  $: configure(mounted, enabled, session, serviceId, fetcher);
  function configure(ready: boolean, optIn: boolean, owner: VerifiedOwnerSession | null,
    id: string, transport: typeof fetch): void {
    close();
    if (!ready || !optIn || !owner) return;
    panel = createServicePolicyPanel(owner, id, transport,
      () => mounted && enabled && session === owner && serviceId === id && fetcher === transport,
      (next) => { view = next; });
    expiry = setTimeout(() => {
      if (!mounted || !enabled || session !== owner || serviceId !== id || fetcher !== transport) return;
      close();
      view = { phase: "denied", snapshot: null, message: "Сеанс завершён. Войдите снова." };
    }, Math.max(0, owner.expiresAtUnixSeconds * 1000 - Date.now()));
  }
  $: busy = view.phase === "loading" || view.phase === "saving";
</script>

{#if enabled && session}
  <section aria-label="Настройки записи: проверочный режим" aria-busy={busy}>
    <p class="owner-form-note">Загрузка и сохранение сбрасывают несохранённые правки обеих форм.</p>
    <ActionButton disabled={busy || view.phase === "denied" || !panel}
      onclick={() => void panel?.reload()}>Загрузить актуальные настройки</ActionButton>
    {#if view.snapshot}
      {@const observed = view.snapshot}
      {@const base = observed.base.kind === "stored" ? observed.base.policy : unset}
      {#key observed}
        <OwnerBookingPolicyForm revision={observed.base.kind === "stored" ? observed.base.policy.revision : 0}
          customerCancelCutoffMinutes={base.customerCancelCutoffMinutes}
          customerRescheduleCutoffMinutes={base.customerRescheduleCutoffMinutes}
          {busy} onSave={(input) => void panel?.saveBase(observed, input)} />
        {#if observed.base.kind === "stored"}
          <OwnerServiceBookingOverrideForm {serviceName} tenantDefaults={base}
            currentOverrides={observed.service.kind === "stored" ? observed.service.override : unset}
            {busy} onSave={(config) => void panel?.saveService(observed, config)} />
        {:else}
          <p>Сначала сохраните общие настройки салона.</p>
        {/if}
      {/key}
    {/if}
    {#if view.phase === "loading"}<p role="status">Загружаем настройки…</p>{/if}
    {#if view.message}<p role={view.phase === "ready" ? "status" : "alert"}>{view.message}</p>{/if}
  </section>
{/if}
