<script lang="ts">
  import { onMount } from "svelte";
  import { Button } from "../components/ui/button/index.js";
  import { Input } from "../components/ui/input/index.js";
  import type { VerifiedOwnerSession } from "../owner-auth";
  import type { RealStaff } from "../staff-api";
  import type { RealLocation } from "../locations-api";
  import { readRealServices, type RealService } from "../services-api";
  import { previewStagingSlots, StagingAvailabilityError, type SlotPreview } from "../staging-availability-api";

  export let session: VerifiedOwnerSession;
  export let fetcher: typeof fetch;
  export let staff: readonly RealStaff[];
  export let locations: readonly Pick<RealLocation, "id" | "displayName" | "timeZone">[];
  export let scope: { locationId: string; localDate: string; timeZone: string } | undefined = undefined;
  export let disabled = false;
  let services: readonly RealService[] = [];
  let loading = true;
  let previewLoading = false;
  let target = "";
  let localDate = scope?.localDate ?? "";
  let generation = 0;
  let slots: SlotPreview | null = null;
  let readError = "";
  let previewError = "";
  $: options = staff.filter(member => member.active && member.bookable).flatMap(member =>
    member.assignments.flatMap(assignment => {
      const branch = locations.find(location => location.id === assignment.locationId && (!scope || location.id === scope.locationId));
      return assignment.serviceIds.flatMap(serviceId => {
        const service = services.find(s => s.id === serviceId && s.active);
        return branch && branch.timeZone && service ? [{
          id: member.id + ":" + branch.id + ":" + service.id,
          label: member.displayName + " · " + branch.displayName + " · " + service.displayName,
          staffId: member.id, locationId: branch.id, serviceId: service.id, timeZone: branch.timeZone,
        }] : [];
      });
    }));
  function describe(reason: unknown): string {
    if (reason instanceof StagingAvailabilityError) {
      if (reason.reason === "unauthorized") return "Сеанс или права изменились. Войдите заново.";
      if (reason.reason === "target-unavailable") return "Назначение или действующее тестовое разрешение отсутствует.";
      if (reason.reason === "invalid-request") return "Проверьте дату и выбранное назначение.";
    }
    return "Не удалось подтвердить доступность. Повторите запрос.";
  }
  $: clock = slots ? new Intl.DateTimeFormat("ru-RU", { timeZone: slots.timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", timeZoneName: "shortOffset" }) : null;
  async function refresh(): Promise<void> {
    const current = ++generation;
    loading = true;
    readError = "";
    previewError = "";
    slots = null;
    target = "";
    try {
      const result = await readRealServices(session, fetcher);
      if (generation === current) services = result;
    } catch (reason) {
      if (generation === current) { services = []; readError = describe(reason); }
    } finally { if (generation === current) loading = false; }
  }
  async function preview(): Promise<void> {
    const option = options.find(item => item.id === target);
    if (!option || !localDate || loading || previewLoading || disabled) return;
    const current = ++generation;
    previewLoading = true; slots = null; previewError = "";
    try {
      const result = await previewStagingSlots(session, {staffId:option.staffId, locationId:option.locationId, serviceId:option.serviceId, localDate}, fetcher);
      if (generation !== current) return;
      if (result.timeZone !== option.timeZone || (scope && result.timeZone !== scope.timeZone)) throw new StagingAvailabilityError("invalid-response");
      if (Date.now() / 1000 >= session.expiresAtUnixSeconds) throw new StagingAvailabilityError("unauthorized");
      slots = result;
    } catch (reason) { if (generation === current) previewError = describe(reason); }
    finally { if (generation === current) previewLoading = false; }
  }
  onMount(() => {
    void refresh();
    return () => { generation++; };
  });
</script>

<section class="card availability-preview" aria-label="Предпросмотр записи staging">
  <div class="card-title">
    <div><span class="eyebrow">STAGING / ДОСТУПНОСТЬ</span><h2>{scope ? "Доступные интервалы" : "Предпросмотр записи"}</h2></div>
    <Button variant="outline" type="button" disabled={disabled || loading || previewLoading} onclick={() => void refresh()}>Обновить услуги</Button>
  </div>
  {#if loading}<p role="status">Загружаем услуги…</p>
  {:else if readError}<p role="alert" class="alert-error">{readError}</p>
  {:else if options.length}
    <label class="field">Мастер, филиал и услуга
      <select value={target} disabled={previewLoading || disabled} onchange={event => {target = event.currentTarget.value; slots = null; previewError = "";}}>
        <option value="">Выберите назначение</option>
        {#each options as option (option.id)}<option value={option.id}>{option.label}</option>{/each}
      </select>
    </label>
    {#if scope}
      <p>Дата филиала: {scope.localDate}. Часовой пояс: {scope.timeZone}.</p>
    {:else}
      <label class="field">Дата филиала
        <Input type="date" value={localDate} disabled={previewLoading || disabled} onchange={event => {localDate = event.currentTarget.value; slots = null; previewError = "";}} />
      </label>
    {/if}
    <Button type="button" variant="outline" disabled={!target || !localDate || previewLoading || disabled} onclick={() => void preview()}>Проверить слоты</Button>
  {:else}<p>Сначала активируйте мастера и услугу в staging.</p>{/if}
  {#if previewError}<p class="alert-error" role="alert">{previewError}</p>{/if}
  {#if previewLoading}<p role="status">Рассчитываем слоты…</p>{/if}
  {#if slots}
    <p role="status">Найдено слотов: {slots.slots.length}. Часовой пояс: {slots.timeZone}.</p>
    {#if !slots.slots.length}<p>Сервер не вернул доступных вариантов для этого назначения и даты.</p>{/if}
    <div class="list-items">
      {#each slots.slots.slice(0,100) as slot (slot.startAt)}
        <div class="availability-slot" data-slot-start={slot.startAt} data-slot-end={slot.endAt} data-slot-occupied-until={slot.occupiedUntil}>
          <p data-slot-service>Услуга: {clock?.format(new Date(slot.startAt))} – {clock?.format(new Date(slot.endAt))}</p>
          <p data-slot-occupancy>Мастер занят до: {clock?.format(new Date(slot.occupiedUntil))}</p>
        </div>
      {/each}
      {#if slots.slots.length>100}<p>Показаны первые 100 вариантов.</p>{/if}
    </div>
  {/if}
  <p class="owner-form-note">Слоты — снимок доступности, не резервирование. Шаг предпросмотра 15 минут. Финальная запись потребует отдельной атомарной проверки.</p>
</section>

<style>
  .availability-preview {
    min-width: 0;
    max-width: 100%;
    overflow-wrap: anywhere;
  }
  .availability-slot {
    display: grid;
    gap: 4px;
    min-width: 0;
  }
  .availability-slot p {
    margin: 0;
  }
  .availability-preview .card-title {
    flex-wrap: wrap;
    gap: 12px;
  }
  .availability-preview .card-title > div,
  .availability-preview .field {
    min-width: 0;
    max-width: 100%;
  }
  .availability-preview .field select,
  .availability-preview .field :global(input) {
    width: 100%;
    min-width: 0;
    max-width: 100%;
    box-sizing: border-box;
  }
  .availability-preview :global(button) {
    min-width: 0;
    max-width: 100%;
    height: auto;
    white-space: normal;
    overflow-wrap: anywhere;
  }
</style>
