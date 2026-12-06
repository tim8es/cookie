<script lang="ts">
  import ActionButton from "../components/rhythm/ActionButton.svelte";
  import PageHeader from "../components/rhythm/PageHeader.svelte";
  import { onMount } from "svelte";
  import type { OwnerReads } from "../owner-reads";
  import type { OwnerCalendarVisitTarget } from "../owner-calendar-api";
  import OwnerReadPlaceholder from "./OwnerReadPlaceholder.svelte";
  import OwnerDayOverview from "./OwnerDayOverview.svelte";
  import { Button } from "../components/ui/button/index.js";
  import { discoverAuthMethods, type AuthMethods } from "../identity-auth.js";
  import type { VerifiedOwnerSession } from "../owner-auth";
  import {
    WorkspaceOverviewFailure,
    type RealWorkspaceOverview,
    type WorkspaceLocation,
  } from "../workspace-overview-api";

  export let session: VerifiedOwnerSession;
  export let reads: OwnerReads;
  export let takeInitialOverviewMethods: (session: VerifiedOwnerSession) => AuthMethods | undefined = () => undefined;
  export let onOpenLocations: () => void;
  export let onOpenServices: () => void;
  export let onOpenStaff: () => void;
  export let onOpenCalendar: (locationId: string, visit?: OwnerCalendarVisitTarget) => void;

  let overview: RealWorkspaceOverview | null = null;
  let loading = true;
  let error = "";
  let requestNumber = 0;
  let expired = false;
  let stagingCustomerEnabled = false;
  let selectedDayBranch = "";

  function customerStagingPath(): string {
    const url = new URL("/", window.location.origin);
    url.searchParams.set("surface", "customer-staging");
    url.searchParams.set("tenantId", session.tenantId);
    return url.pathname + url.search;
  }

  function description(reason: unknown): string {
    if (reason instanceof WorkspaceOverviewFailure) {
      if (reason.reason === "unauthorized")
        return "Сеанс завершился или права изменились. Войдите заново.";
      if (reason.reason === "invalid-response")
        return "Не удалось подтвердить данные организации на сервере.";
    }
    return "Сервер недоступен. Повторите загрузку.";
  }

  function expire(): void {
    expired = true;
    requestNumber++;
    overview = null;
    loading = false;
    error = "Срок действия сеанса истёк. Войдите заново.";
  }

  async function refresh(): Promise<void> {
    if (expired || Date.now() / 1000 >= session.expiresAtUnixSeconds) {
      expire();
      return;
    }
    const request = ++requestNumber;
    overview = null;
    loading = true;
    error = "";
    try {
      const result = await reads.overview.load();
      if (requestNumber === request) {
        overview = result;
      }
    } catch (reason) {
      if (requestNumber === request) {
        overview = null;
        error = description(reason);
      }
    } finally {
      if (requestNumber === request) {
        loading = false;
      }
    }
  }

  onMount(() => {
    void refresh();
    const initial = takeInitialOverviewMethods(session);
    if (initial) {
      // Public discovery only, never authority for enrollment or data access.
      stagingCustomerEnabled = initial.stagingCustomerEnrollment;
    } else {
      void discoverAuthMethods()
        .then((methods) => (stagingCustomerEnabled = methods.stagingCustomerEnrollment))
        .catch(() => undefined);
    }
    return () => {
      requestNumber++;
    };
  });
</script>

<PageHeader title="Обзор" organization={overview?.organization.displayName ?? session.organizationName}>
  {#snippet secondaryActions()}
    <ActionButton onclick={() => void refresh()} disabled={loading || expired}>Обновить</ActionButton>
  {/snippet}
  {#snippet primaryAction()}
    <ActionButton tone="primary" onclick={() => onOpenCalendar(selectedDayBranch)}>Календарь</ActionButton>
  {/snippet}
</PageHeader>

<OwnerDayOverview {session} {reads} locations={overview?.locations ?? []}
  overviewReady={overview !== null} bind:selectedId={selectedDayBranch} {onOpenCalendar}>
  {#snippet overviewUnavailable()}
    {#if loading}
      <div class="card"><OwnerReadPlaceholder label="Загружаем данные организации…" /></div>
    {:else if error}
      <div class="alert-error" role="alert"><p>{error}</p></div>
    {/if}
  {/snippet}
    {#snippet supportingContent(supportLocations: readonly WorkspaceLocation[])}
      {#if overview}
      <section class="overview-focus">
        <span class="overview-focus-kicker">Настройка салона</span>
        <h2>Подготовьте салон к записи</h2>
        <p>Настройте услуги и профили мастеров. Доступность записи и опубликованные графики пока не подтверждены.</p>
        <div class="overview-focus-actions">
          <Button type="button" variant="outline" onclick={onOpenServices}>Услуги</Button>
          <Button type="button" variant="outline" onclick={onOpenStaff}>Мастера</Button>
        </div>
      </section>
      {/if}
      {#await import("./PublicBookingLink.svelte") then publication}
        <svelte:component this={publication.default} {session} />
      {/await}
      {#if overview}
    <section class="card">
      <div class="card-title">
        <div><span class="eyebrow">ОРГАНИЗАЦИЯ</span><h2>Филиалы</h2></div>
        <span class="counter-pill">{supportLocations.length}</span>
      </div>
      {#if supportLocations.length === 0}
        <div class="empty-mini"><strong>Филиалов пока нет</strong></div>
      {:else}
        <div class="list-items">
          {#each supportLocations as location (location.locationId)}
            <div class="entity-row">
              <div class="entity-text">
                <strong>{location.displayName}</strong>
                <small>{location.timeZone ?? "Часовой пояс не задан"}</small>
              </div>
            </div>
          {/each}
        </div>
      {/if}
      <Button type="button" variant="outline" onclick={onOpenLocations}>Управлять филиалами</Button>
    </section>

    {#if stagingCustomerEnabled}
      <section class="card" aria-label="Клиентский тест staging">
        <span class="eyebrow">PRIVATE STAGING</span>
        <h2>Проверить вход клиента</h2>
        <p>Откройте тестовую страницу для этой организации. Сервер создаст клиентскую роль только после явного согласия и проверки staging-разрешения.</p>
        <Button variant="outline" href={customerStagingPath()}>Открыть клиентский staging</Button>
      </section>
    {/if}
      {/if}
    {/snippet}
</OwnerDayOverview>

<style>
  .overview-focus {
    background: var(--cookie-hero);
    color: var(--cookie-surface);
    padding: 26px;
    border-radius: var(--cookie-radius-panel);
    display: grid;
    gap: 18px;
    min-width: 0;
    align-content: start;
  }
  .overview-focus h2 {
    margin: 0;
    color: inherit;
    font: 400 29px/1.12 var(--cookie-font-editorial);
    letter-spacing: -.03em;
  }
  .overview-focus p, .overview-focus-kicker {
    color: var(--cookie-border);
    font-size: 13px;
    margin: 0;
  }
  .overview-focus-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .overview-focus-actions :global(button) {
    background: var(--cookie-surface);
    color: var(--cookie-ink);
  }
  @media (max-width: 1000px) {
    .overview-focus { padding: 20px; }
  }
</style>
