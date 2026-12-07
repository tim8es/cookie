<script lang="ts">
  import { Pencil, Plus, Scissors } from "@lucide/svelte";
  import ActionButton from "../components/rhythm/ActionButton.svelte";
  import PageHeader from "../components/rhythm/PageHeader.svelte";
  import { onMount, tick } from "svelte";
  import RecordRow from "../components/rhythm/RecordRow.svelte";
  import EmptyState from "../components/rhythm/EmptyState.svelte";
  import Segment from "../components/rhythm/Segment.svelte";
  import ThemeScope from "../components/rhythm/ThemeScope.svelte";
  import { Input } from "../components/ui/input/index.js";
  import type { OwnerReads } from "../owner-reads";
  import OwnerReadPlaceholder from "./OwnerReadPlaceholder.svelte";
  import { Button } from "../components/ui/button/index.js";

  import type { VerifiedOwnerSession } from "../owner-auth";
  import {
    createRealService,
    editRealService,
    ServiceApiFailure,
    serviceSaveIsUncertain,
    type RealService,
  } from "../services-api";
  import ServiceForm from "./ServiceForm.svelte";
  import { emptyRealServiceForm, realServiceDraftFromForm } from "../real-service-form";

  export let session: VerifiedOwnerSession;
  export let reads: OwnerReads;

  // Explicit build-time opt-in for the closed synthetic staging artifact.
  const servicePolicyEnabled = import.meta.env.MODE === "owner-policy-staging" ||
    import.meta.env.MODE === "booking-policy-staging";
  const loadPolicyPanel = servicePolicyEnabled
    ? () => import("./OwnerServiceBookingOverridePanel.svelte")
    : undefined;

  let editor: ServiceForm | undefined;

  let services: RealService[] = [];
  let query = "";
  let status: "all" | "active" | "draft" = "all";
  const statusOptions = [
    { id: "all", label: "Все" },
    { id: "active", label: "Активные" },
    { id: "draft", label: "Черновики" },
  ];
  $: normalizedQuery = query.trim().toLocaleLowerCase("ru-RU");
  $: visibleServices = services.filter(service =>
    (status === "all" || service.active === (status === "active")) &&
    service.displayName.toLocaleLowerCase("ru-RU").includes(normalizedQuery));
  function selectStatus(id: string): void {
    if (id === "all" || id === "active" || id === "draft") status = id;
  }
  function clearFilters(): void {
    query = "";
    status = "all";
  }
  let loading = true;
  let loaded = false;
  let saving = false;
  let readError = "";
  let saveError = "";
  let notice = "";
  let form = emptyRealServiceForm();
  // Keep the same key when an uncertain HTTP response is retried.
  let pendingKey = "";
  let editing: RealService | null = null;
  // Published services use the policy panel only, never the catalog editor.
  let policyOnly: RealService | null = null;
  let stale = false;
  let uncertain = false;

  $: policyTarget = policyOnly ?? editing;
  $: policyService = servicePolicyEnabled && loaded && !loading && !saving && !stale && !uncertain && policyTarget
    ? services.find(service => service.id === policyTarget?.id &&
        service.revision === policyTarget?.revision && service.active === policyTarget?.active)
    : undefined;

  const priceFormatter = new Intl.NumberFormat("ru-RU", {
    style: "currency",
    currency: "RUB",
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  });

  function description(reason: unknown): string {
    if (reason instanceof ServiceApiFailure) {
      if (reason.reason === "unauthorized")
        return "Сеанс или права изменились. Выполните вход заново.";
      if (reason.reason === "capacity")
        return "Достигнут предельный размер каталога (100 услуг в F1).";
      if (reason.reason === "conflict")
        return "Этот ключ уже использован с другими параметрами. Измените форму.";
      if (reason.reason === "stale-revision")
        return "Черновик уже изменён. Обновите список и заново откройте его, чтобы не затереть чужие изменения.";
      if (reason.reason === "draft-unavailable")
        return "Услуга не является доступным для изменения черновиком.";
      if (reason.reason === "invalid-response")
        return "Сервер вернул неподтверждённый формат ответа.";
    }
    return "Сервер недоступен. Данные не подтверждены; повторите запрос.";
  }

  function editName(value: string): void {
    if (saving || uncertain || stale) return;
    form.serviceName = value;
    pendingKey = "";
    saveError = "";
  }
  function editDuration(value: number): void {
    if (saving || uncertain || stale) return;
    form.serviceDuration = Number.isNaN(value) ? undefined : value;
    pendingKey = "";
    saveError = "";
  }
  function editPrice(value: number): void {
    if (saving || uncertain || stale) return;
    form.servicePrice = Number.isNaN(value) ? undefined : value;
    pendingKey = "";
    saveError = "";
  }

  function editBuffer(value: number): void {
    if (saving || uncertain || stale) return;
    form.serviceBuffer = Number.isNaN(value) ? undefined : value;
    pendingKey = "";
    saveError = "";
  }

  function startEdit(service: RealService): void {
    if (saving || loading || uncertain || service.active) return;
    policyOnly = null;
    editing = service;
    form = {
      serviceName: service.displayName,
      serviceDuration: service.durationMinutes,
      servicePrice: service.basePriceKopecks / 100,
      serviceBuffer: service.postServiceBufferMinutes,
    };
    pendingKey = "";
    stale = false;
    saveError = "";
    notice = "";
    void tick().then(() => editor?.focusName());
  }

  function startPolicyEdit(service: RealService): void {
    if (!servicePolicyEnabled || !service.active || !loaded || saving || loading || uncertain || stale) return;
    resetForm();
    notice = "";
    policyOnly = service;
  }

  function resetForm(): void {
    policyOnly = null;
    editing = null;
    form = emptyRealServiceForm();
    pendingKey = "";
    stale = false;
    uncertain = false;
    saveError = "";
  }

  async function refresh(): Promise<void> {
    loading = true;
    readError = "";
    try {
      services = await reads.services.load();
      loaded = true;
    } catch (reason) {
      loaded = false;
      services = [];
      readError = description(reason);
    } finally {
      loading = false;
    }
  }

  async function save(): Promise<void> {
    if (saving || loading || !loaded || stale || policyOnly) return;
    const draft = realServiceDraftFromForm(form);
    if (!draft) {
      saveError = "Укажите название, длительность, цену и буфер. Введите 0, если услуга бесплатная или не требует буфера.";
      return;
    }

    saving = true;
    saveError = "";
    notice = "";
    const key = pendingKey || crypto.randomUUID();
    pendingKey = key;
    try {
      const wasEditing = editing !== null;
      if (editing) await editRealService(session, editing.id,
        { ...draft, expectedRevision: editing.revision }, key, reads.fetch);
      else await createRealService(session, draft, key, reads.fetch);
      // Receipt proves the command committed, not that its snapshot is
      // still current. Always re-read after both initial write and replay.
      resetForm();
      notice = wasEditing ? "Изменения черновика сохранены." : "Черновик услуги сохранён на сервере. Для записи клиентов он пока недоступен.";
      reads.services.invalidate();
      reads.staff.invalidate();
      reads.invalidateCalendars();
      reads.shifts.invalidate();
      await refresh();
    } catch (reason) {
      reads.services.invalidate();
      reads.staff.invalidate();
      reads.invalidateCalendars();
      reads.shifts.invalidate();
      uncertain = serviceSaveIsUncertain(uncertain, reason);
      stale = !uncertain && reason instanceof ServiceApiFailure &&
        (reason.reason === "stale-revision" || reason.reason === "draft-unavailable");
      saveError = uncertain
        ? "Результат исходного сохранения не подтверждён. Повторите запрос с прежними параметрами."
        : description(reason);
    } finally {
      saving = false;
    }
  }

  onMount(() => {
    void refresh();
  });
</script>

<PageHeader title="Услуги и цены" organization={session.organizationName}
  description="Новые услуги доступны клиентам после публикации.">
  {#snippet secondaryActions()}
    <ActionButton onclick={() => void refresh()} disabled={loading || saving}>Обновить</ActionButton>
  {/snippet}
  {#snippet primaryAction()}
    {#if loaded && !editing && !policyOnly && !uncertain && !stale}
      <ActionButton tone="primary" onclick={() => editor?.focusName()} disabled={loading || saving}>
        <Plus size={17} aria-hidden="true" />Новая услуга
      </ActionButton>
    {/if}
  {/snippet}
</PageHeader>

{#if readError}
  <div class="alert-error" role="alert">
    <p>{readError}</p>
    <Button type="button" variant="outline" onclick={() => void refresh()} disabled={loading}>Повторить загрузку</Button>
  </div>
{/if}
{#if saveError}
  <div class="alert-error" role="alert"><p>{saveError}</p></div>
{/if}
{#if notice}
  <div class="alert-ok" role="status"><p>{notice}</p></div>
{/if}

<div class="service-workspace">
  <section class="card service-catalog" aria-label="Каталог услуг">
    <div class="card-title">
      <h2>Сохранённые услуги</h2>
      {#if loaded && !loading}<span class="counter-pill">{services.length}</span>{/if}
    </div>
    <ThemeScope>
      {#if loading}
        <OwnerReadPlaceholder label="Загружаем услуги с сервера…" />
      {:else if loaded && services.length === 0}
        <EmptyState title="Услуг пока нет" description="Создайте первый черновик."
          actionLabel={!saving && !uncertain && !stale && !editing && !policyOnly ? "Добавить услугу" : undefined}
          onAction={() => editor?.focusName()} />
      {:else if loaded}
        <div class="service-directory" aria-label="Фильтры услуг">
          <label class="field">Поиск услуг
            <Input type="search" bind:value={query} placeholder="Название услуги" />
          </label>
          <div class="service-filter-status">
            <Segment label="Статус услуги" options={statusOptions} selected={status} onSelect={selectStatus} />
            <p class="rhythm-muted" role="status">Найдено: {visibleServices.length} из {services.length}</p>
          </div>
        </div>
        {#if visibleServices.length === 0}
          <EmptyState title="Услуги не найдены" description="Измените поиск или статус."
            actionLabel="Сбросить фильтры" onAction={clearFilters} />
        {:else}
          <div class="list-items" aria-label="Сохранённые услуги">
            {#each visibleServices as service (service.id)}
              <RecordRow record={{
                title: service.displayName,
                subtitle: service.durationMinutes + " мин · " + (service.active ? "Активна" : "Черновик") + " · Буфер: " + service.postServiceBufferMinutes + " мин",
                detail: priceFormatter.format(service.basePriceKopecks / 100),
              }}>
                {#snippet leading()}
                  <span class="service-record-icon" aria-hidden="true"><Scissors size={18} /></span>
                {/snippet}
                {#snippet action()}
                  {#if !service.active}
                    <ActionButton disabled={saving || uncertain || loading}
                      label={"Изменить услугу: " + service.displayName}
                      onclick={() => startEdit(service)}>
                      <span class="service-edit-icon" aria-hidden="true"><Pencil size={18} /></span>
                      <span class="service-edit-text">Изменить</span>
                    </ActionButton>
                  {:else if servicePolicyEnabled}
                    <ActionButton disabled={saving || uncertain || loading || stale}
                      label={"Правила записи: " + service.displayName}
                      onclick={() => startPolicyEdit(service)}>
                      <span class="service-edit-icon" aria-hidden="true"><Pencil size={18} /></span>
                      <span class="service-edit-text">Правила записи</span>
                    </ActionButton>
                  {/if}
                {/snippet}
              </RecordRow>
            {/each}
          </div>
        {/if}
      {/if}
    </ThemeScope>
  </section>
  {#if loaded}
    {#if servicePolicyEnabled && policyOnly}
      <section class="card" aria-label="Правила опубликованной услуги">
        <h2>Правила записи: {policyOnly.displayName}</h2>
        <p class="owner-form-note">Услуга опубликована. Название, длительность, цена и буфер недоступны для изменения.</p>
        <ActionButton onclick={resetForm}>Закрыть правила записи</ActionButton>
      </section>
      {#if !loading && !policyService}
        <p role="status">Выберите актуальную опубликованную услугу повторно.</p>
      {/if}
    {:else}
    <ServiceForm
      bind:this={editor}
      serviceName={form.serviceName}
      serviceDuration={form.serviceDuration}
      servicePrice={form.servicePrice}
      serviceBuffer={form.serviceBuffer}
      onNameChange={editName}
      onDurationChange={editDuration}
      onPriceChange={editPrice}
      onBufferChange={editBuffer}
      onSubmit={() => void save()}
      apiMode={true}
      busy={saving || loading || stale}
      editing={editing !== null}
      onCancelEdit={resetForm}
      frozen={uncertain}
    />
    {/if}
    {#if policyService && loadPolicyPanel}
      {#key policyService.id}
        {#await loadPolicyPanel()}
          <p role="status">Загружаем настройки записи…</p>
        {:then module}
          <svelte:component this={module.default} enabled={true} {session}
            serviceId={policyService.id} serviceName={policyService.displayName}
            fetcher={reads.fetch} />
        {:catch}
          <p role="alert">Не удалось открыть настройки записи.</p>
        {/await}
      {/key}
    {/if}
    {#if stale}
      <p class="owner-form-note">Обновите список и выберите актуальный черновик или отмените редактирование.</p>
      <Button type="button" variant="outline" onclick={resetForm}>Сбросить форму</Button>
    {/if}
    {#if uncertain}
      <p class="owner-form-note">Ответ не подтверждён. Повторите сохранение с теми же параметрами; не создавайте новый черновик до подтверждения.</p>
    {/if}
  {/if}
</div>

<style>
  .service-workspace {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    align-items: start;
    gap: 16px;
    min-width: 0;
  }
  .service-catalog {
    min-width: 0;
  }
  .service-directory {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 12px;
    margin-bottom: 12px;
  }
  .service-filter-status {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px 12px;
    min-width: 0;
  }
  .service-filter-status p {
    margin: 0;
  }
  .service-record-icon,
  .service-edit-icon { display: none; }
  @media (max-width: 767px) {
    .service-catalog :global(.rhythm-record) {
      display: grid;
      grid-template-columns: 36px minmax(0, 1fr);
      gap: 4px 12px;
      min-height: 86px;
      padding: 12px 0;
    }
    .service-catalog :global(.rhythm-record:has(> .rhythm-action)) {
      grid-template-columns: 36px minmax(0, 1fr) 44px;
    }
    .service-record-icon {
      display: grid;
      place-items: center;
      grid-column: 1;
      grid-row: 1 / 3;
      width: 36px;
      height: 36px;
      border-radius: var(--rhythm-radius);
      background: var(--rhythm-selected);
      color: var(--rhythm-on-selected);
    }
    .service-catalog :global(.rhythm-record > .rhythm-copy) {
      grid-column: 2;
      grid-row: 1;
    }
    .service-catalog :global(.rhythm-record > .rhythm-trailing) {
      grid-column: 2;
      grid-row: 2;
      max-width: 100%;
      justify-self: start;
      text-align: left;
      font-variant-numeric: tabular-nums;
    }
    .service-catalog :global(.rhythm-record > .rhythm-action) {
      grid-column: 3;
      grid-row: 1 / 3;
      width: 44px;
      min-height: var(--rhythm-control-height);
      padding: 0;
    }
    .service-edit-icon { display: inline-flex; }
    .service-edit-text { display: none; }
  }
  @media (max-width: 360px) {
    .service-catalog :global(.rhythm-record) { column-gap: 8px; }
  }
  @media (min-width: 900px) {
    .service-directory {
      grid-template-columns: minmax(12rem, 1fr) minmax(0, 2fr);
      align-items: end;
    }
  }
</style>
