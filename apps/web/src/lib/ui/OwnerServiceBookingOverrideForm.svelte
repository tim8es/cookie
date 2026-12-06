<script lang="ts" module>
  import type { BookingPolicyConfig } from "../booking-policy-api";

  type Key = keyof BookingPolicyConfig;
  type Mode = "inherit" | "override";
  type FieldDraft = { mode: Mode; raw: string };
  type Draft = Record<Key, FieldDraft>;
  const MAX_INTEGER = 2147483647; // PostgreSQL INTEGER, not a business limit.

  function fieldDraft(value: number | null): FieldDraft {
    return value === null
      ? { mode: "inherit", raw: "" }
      : { mode: "override", raw: String(value) };
  }

  function toDraft(config: BookingPolicyConfig): Draft {
    return {
      customerCancelCutoffMinutes: fieldDraft(config.customerCancelCutoffMinutes),
      customerRescheduleCutoffMinutes: fieldDraft(config.customerRescheduleCutoffMinutes),
    };
  }

  function parse(field: FieldDraft): number | null | undefined {
    if (field.mode === "inherit") return null;
    if (!/^\d+$/.test(field.raw)) return undefined;
    const value = Number(field.raw);
    return Number.isSafeInteger(value) && value <= MAX_INTEGER ? value : undefined;
  }

  function configFrom(draft: Draft): BookingPolicyConfig | null {
    const cancel = parse(draft.customerCancelCutoffMinutes);
    const move = parse(draft.customerRescheduleCutoffMinutes);
    if (cancel === undefined || move === undefined) return null;
    return { customerCancelCutoffMinutes: cancel, customerRescheduleCutoffMinutes: move };
  }

  function salonLabel(value: number | null): string {
    return value === null ? "Не настроен" : `${value} мин`;
  }
</script>

<script lang="ts">
  import EntityEditor from "../components/rhythm/EntityEditor.svelte";
  import { Input } from "../components/ui/input/index.js";

  // Parent must key the form by service ID and provide loaded, validated values.
  export let serviceName: string;
  export let currentOverrides: BookingPolicyConfig;
  export let tenantDefaults: BookingPolicyConfig;
  export let busy = false;
  export let disabled = false;
  export let onSave: (config: BookingPolicyConfig) => void;

  const fields = [
    { key: "customerCancelCutoffMinutes", label: "Отмена" },
    { key: "customerRescheduleCutoffMinutes", label: "Перенос" },
  ] as const;

  let draft = toDraft(currentOverrides);
  $: source = { serviceName, overrides: currentOverrides };
  $: draft = toDraft(source.overrides);
  $: locked = busy || disabled;
  $: invalid = configFrom(draft) === null;

  function changeMode(key: Key, mode: string): void {
    if (busy || disabled || (mode !== "inherit" && mode !== "override")) return;
    draft = { ...draft, [key]: { ...draft[key], mode } };
  }

  function changeMinutes(key: Key, raw: string): void {
    if (busy || disabled || draft[key].mode !== "override") return;
    draft = { ...draft, [key]: { ...draft[key], raw } };
  }

  function save(): void {
    if (busy || disabled) return;
    const config = configFrom(draft);
    if (config !== null) onSave(config);
  }
</script>

<EntityEditor title="Правила записи для услуги" description={serviceName}
  className="owner-form" {busy} disabled={locked || invalid}
  submitLabel="Сохранить правила услуги" onSubmit={save}>
  <div class="owner-form-fields">
    {#each fields as field (field.key)}
      <fieldset class="min-w-0 border-0 p-0" disabled={locked}>
        <legend class="field-caption">{field.label} записи клиентом</legend>
        <p class="rhythm-muted">Общий срок салона: {salonLabel(tenantDefaults[field.key])}</p>
        <label class="field">
          Правило · {field.label}
          <select value={draft[field.key].mode} disabled={locked}
            onchange={(event) => changeMode(field.key, event.currentTarget.value)}>
            <option value="inherit">Как у салона</option>
            <option value="override">Свой срок</option>
          </select>
        </label>
        {#if draft[field.key].mode === "override"}
          <label class="field">
            Свой срок · {field.label} · мин
            <Input type="text" inputmode="numeric" required
              value={draft[field.key].raw} disabled={locked}
              oninput={(event) => changeMinutes(field.key, event.currentTarget.value)}
              aria-invalid={parse(draft[field.key]) === undefined} />
            {#if parse(draft[field.key]) === undefined}
              <span role="alert">Введите целое число от 0 до {MAX_INTEGER}.</span>
            {/if}
          </label>
        {/if}
      </fieldset>
    {/each}
    <p class="owner-form-note">«Как у салона» наследует общий срок, даже если он не настроен. 0 минут — отдельное заданное значение.</p>
  </div>
</EntityEditor>
