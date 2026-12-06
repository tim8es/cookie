<script lang="ts">
  import EntityEditor from "../components/rhythm/EntityEditor.svelte";
  import { Input } from "../components/ui/input/index.js";

  type Config = {
    customerCancelCutoffMinutes: number | null;
    customerRescheduleCutoffMinutes: number | null;
  };
  export let revision: number;
  export let customerCancelCutoffMinutes: number | null;
  export let customerRescheduleCutoffMinutes: number | null;
  export let busy: boolean;
  export let onSave: (input: { expectedRevision: number; config: Config }) => void;

  const MAX_INTEGER = 2147483647; // PostgreSQL INTEGER, not a business limit.
  let cancel = "";
  let reschedule = "";
  $: snapshot = { revision, customerCancelCutoffMinutes, customerRescheduleCutoffMinutes };
  $: {
    cancel = String(snapshot.customerCancelCutoffMinutes ?? "");
    reschedule = String(snapshot.customerRescheduleCutoffMinutes ?? "");
  }

  function parse(raw: string): number | null | undefined {
    if (raw === "") return null;
    if (!/^\d+$/.test(raw)) return undefined;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value <= MAX_INTEGER ? value : undefined;
  }

  $: cancelValue = parse(cancel);
  $: rescheduleValue = parse(reschedule);
  $: invalid = cancelValue === undefined || rescheduleValue === undefined;

  function save(): void {
    if (busy || cancelValue === undefined || rescheduleValue === undefined) return;
    onSave({ expectedRevision: snapshot.revision, config: {
      customerCancelCutoffMinutes: cancelValue,
      customerRescheduleCutoffMinutes: rescheduleValue,
    } });
  }
</script>

<EntityEditor title="Общие настройки записи" className="owner-form"
  description="Пустое поле означает, что значение не настроено."
  {busy} disabled={invalid} onSubmit={save} submitLabel="Сохранить настройки">
  <div class="owner-form-fields">
    <label class="field">
      Срок отмены записи клиентом · мин
      <Input type="text" inputmode="numeric" bind:value={cancel}
        name="customerCancelCutoffMinutes" disabled={busy}
        aria-invalid={cancelValue === undefined} />
    </label>
    <label class="field">
      Срок переноса записи клиентом · мин
      <Input type="text" inputmode="numeric" bind:value={reschedule}
        name="customerRescheduleCutoffMinutes" disabled={busy}
        aria-invalid={rescheduleValue === undefined} />
    </label>
    {#if invalid}
      <p role="alert">Введите целое число от 0 до {MAX_INTEGER} или оставьте поле пустым.</p>
    {/if}
  </div>
</EntityEditor>
