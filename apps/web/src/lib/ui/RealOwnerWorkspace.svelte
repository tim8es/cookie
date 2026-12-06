<script lang="ts">
  import { onDestroy } from "svelte";
  import { createOwnerReads } from "../owner-reads";
  import type { VerifiedOwnerSession } from "../owner-auth";
  import type { Screen } from "../navigation";
  import type { OwnerCalendarVisitTarget } from "../owner-calendar-api";
  import { ownerRouteLoaders } from "../owner-route-loaders";
  import type { AuthMethods } from "../identity-auth";
  import PageHeader from "../components/rhythm/PageHeader.svelte";
  import RealOwnerUnavailablePage from "./RealOwnerUnavailablePage.svelte";
  import { Button } from "../components/ui/button/index.js";

  export let session: VerifiedOwnerSession;
  export let screen: Screen;
  export let onNavigate: (next: Screen) => void;
  export let onAccessDenied: (session: VerifiedOwnerSession) => void;
  export let onOperationLock: (session: VerifiedOwnerSession, locked: boolean) => void = () => {};

  export let takeInitialOverviewMethods: (session: VerifiedOwnerSession) => AuthMethods | undefined = () => undefined;

  let overviewCalendarLocation = "";
  let overviewVisit: OwnerCalendarVisitTarget | undefined;
  const currentSession = session;
  const reads = createOwnerReads(
    currentSession,
    () => onAccessDenied(currentSession),
  );
  onDestroy(reads.close);
</script>

{#snippet loadFailure()}
  <section class="card">
    <p role="alert">Не удалось загрузить раздел.</p>
    <Button type="button" variant="outline" onclick={() => window.location.reload()}>Перезагрузить страницу</Button>
  </section>
{/snippet}

{#if screen === "home"}
  {#await ownerRouteLoaders.home()}
    <PageHeader title="Обзор" organization={session.organizationName} />
    <p class="card" role="status">Загружаем раздел…</p>
    {#await import("./PublicBookingLink.svelte") then publication}
      <svelte:component this={publication.default} {session} />
    {/await}
  {:then module}
    <svelte:component this={module.default}
      {session}
      {reads}
      {takeInitialOverviewMethods}
      onOpenLocations={() => onNavigate("locations")}
      onOpenServices={() => onNavigate("services")}
      onOpenStaff={() => onNavigate("staff")}
      onOpenCalendar={(locationId, visit) => { overviewCalendarLocation = locationId; overviewVisit = visit; onNavigate("calendar"); }}
    />
  {:catch}
    <PageHeader title="Обзор" organization={session.organizationName} />
    {@render loadFailure()}
    {#await import("./PublicBookingLink.svelte") then publication}
      <svelte:component this={publication.default} {session} />
    {/await}
  {/await}
{:else if screen === "services"}
  {#await ownerRouteLoaders.services()}
    <PageHeader title="Услуги и цены" organization={session.organizationName} />
    <p class="card" role="status">Загружаем раздел…</p>
  {:then module}
    <svelte:component this={module.default} {session} {reads} />
  {:catch}
    <PageHeader title="Услуги и цены" organization={session.organizationName} />
    {@render loadFailure()}
  {/await}
{:else if screen === "staff"}
  {#await ownerRouteLoaders.staff()}
    <PageHeader title="Команда" organization={session.organizationName} />
    <p class="card" role="status">Загружаем раздел…</p>
  {:then module}
    <svelte:component this={module.default} {session} {reads} onOpenServices={() => onNavigate("services")} />
  {:catch}
    <PageHeader title="Команда" organization={session.organizationName} />
    {@render loadFailure()}
  {/await}
{:else if screen === "locations"}
  {#await ownerRouteLoaders.locations()}
    <PageHeader title="Филиалы" organization={session.organizationName} />
    <p class="card" role="status">Загружаем раздел…</p>
  {:then module}
    <svelte:component this={module.default} {session} {reads} />
  {:catch}
    <PageHeader title="Филиалы" organization={session.organizationName} />
    {@render loadFailure()}
  {/await}
{:else if screen === "calendar"}
  {#await ownerRouteLoaders.calendar()}
    <PageHeader title="Календарь записей" organization={session.organizationName} />
    <p class="card" role="status">Загружаем раздел…</p>
  {:then module}
    <svelte:component this={module.default} {session} {reads} initialLocationId={overviewCalendarLocation} initialVisit={overviewVisit} onVisitConsumed={() => { overviewVisit = undefined; }} onOperationLock={(locked) => onOperationLock(currentSession, locked)} />
  {:catch}
    <PageHeader title="Календарь записей" organization={session.organizationName} />
    {@render loadFailure()}
  {/await}
{:else if screen === "schedule"}
  {#await ownerRouteLoaders.schedule()}
    <PageHeader title="Расписание" organization={session.organizationName} />
    <p class="card" role="status">Загружаем расписание…</p>
  {:then module}
    <svelte:component this={module.default} {session} {reads} onOpenStaff={() => onNavigate("staff")} />
  {:catch}
    <PageHeader title="Расписание" organization={session.organizationName} />
    <section class="card">
      <p role="alert">Не удалось загрузить расписание.</p>
      <Button type="button" variant="outline" onclick={() => window.location.reload()}>Перезагрузить страницу</Button>
    </section>
  {/await}
{:else if screen === "appearance"}
  <PageHeader title="Оформление" organization={session.organizationName} />
  {#key session.accessToken}
    {#await ownerRouteLoaders.appearance()}
      <section class="card" role="status">Загружаем редактор оформления…</section>
    {:then module}
      <svelte:component this={module.default} {session} {reads} />
    {:catch}
      <section class="card">
        <p role="alert">Не удалось загрузить редактор оформления. Проверьте соединение и перезагрузите страницу.</p>
        <Button type="button" variant="outline" onclick={() => window.location.reload()}>Перезагрузить страницу</Button>
      </section>
    {/await}
  {/key}
{:else if screen === "booking"}
  <RealOwnerUnavailablePage {screen} organizationName={session.organizationName} onReturn={() => onNavigate("home")} />
{/if}
