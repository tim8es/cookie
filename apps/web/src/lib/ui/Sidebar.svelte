<script lang="ts">
  import { ArrowUpRight, CalendarDays, Check, Clock3, Ellipsis, House, LayoutDashboard, MapPin, Menu, Palette, Scissors, UsersRound } from "@lucide/svelte";
  import { screens, type Screen } from "../navigation";
  import PopoverMenu from "../components/rhythm/PopoverMenu.svelte";
  import type { MenuOption } from "../components/rhythm/contracts";

  export let screen: Screen;
  export let stepCount: number;
  export let realOwner = false;
  export let navigationLocked = false;
  export let onNavigate: (next: Screen) => void;
  export let organizationName: string | undefined = undefined;
  export let onLogout: (() => void) | undefined = undefined;
  export let onSwitchAccount: (() => void) | undefined = undefined;

  $: accountItems = [
    ...(onSwitchAccount && !navigationLocked ? [{ id: "switch", label: "Сменить кабинет" }] : []),
    { id: "logout", label: "Выйти" },
  ] satisfies MenuOption[];

  let moreOpen = false;
  function navigate(next: Screen): void {
    if (navigationLocked && next !== screen) return;
    moreOpen = false;
    onNavigate(next);
  }
</script>

{#snippet workspaceAccount()}
  <div class="workspace-account" data-component="WorkspaceAccount">
    <PopoverMenu label={organizationName || "Кабинет салона"} items={accountItems}
      onSelect={(id) => id === "switch" ? onSwitchAccount?.() : onLogout?.()} />
  </div>
{/snippet}

<aside class="sidebar" class:real-owner-nav={realOwner} aria-label="Главная навигация">
  <div class="brand">
    <span class="brand-seal" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
    <div>
      <strong>kuki<span class="brand-dot">.</span></strong>
      <small>studio manager</small>
    </div>
  </div>

  {#if realOwner && onLogout}
    <div class="sidebar-bottom owner-account-card">
      {@render workspaceAccount()}
    </div>
  {:else if !realOwner}
    <div class="sidebar-heading">Пространство</div>
  {/if}
  <nav class="nav-links" aria-label="Разделы kuki">
    {#each screens as item (item.id)}
      {#if realOwner && item.id === "home"}
        <div class="owner-nav-group">Рабочий день</div>
      {:else if realOwner && item.id === "services"}
        <div class="owner-nav-group">Салон</div>
      {:else if realOwner && item.id === "appearance"}
        <div class="owner-nav-group">Развитие</div>
      {/if}
      <button type="button" data-screen={item.id} class:active={screen === item.id}
        onclick={() => navigate(item.id)} disabled={navigationLocked && item.id !== screen}
        aria-current={screen === item.id ? "page" : undefined}>
        <span class="nav-glyph" aria-hidden="true">
          {#if item.id === "home"}
            {#if realOwner}<House size={18} strokeWidth={1.85}/>{:else}<LayoutDashboard size={18} strokeWidth={1.85}/>{/if}
          {:else if item.id === "calendar"}
            <CalendarDays size={18} strokeWidth={1.85}/>
          {:else if item.id === "services"}
            <Scissors size={18} strokeWidth={1.85}/>
          {:else if item.id === "staff"}
            <UsersRound size={18} strokeWidth={1.85}/>
          {:else if item.id === "schedule"}
            <Clock3 size={18} strokeWidth={1.85}/>
          {:else if item.id === "locations"}
            <MapPin size={18} strokeWidth={1.85}/>
          {:else if item.id === "appearance"}
            <Palette size={18} strokeWidth={1.85}/>
          {:else}
            <ArrowUpRight size={18} strokeWidth={1.85}/>
          {/if}
        </span>
        <span>{item.label}</span>
      </button>
    {/each}
  </nav>

  <nav class="mobile-nav" aria-label="Основные разделы">
    <button type="button" data-screen="home" class:active={screen === "home"} aria-current={screen === "home" ? "page" : undefined} onclick={() => navigate("home")} disabled={navigationLocked && screen !== "home"}>
      {#if realOwner}<House size={20} aria-hidden="true"/>{:else}<LayoutDashboard size={20} aria-hidden="true"/>{/if}<span>Обзор</span>
    </button>
    <button type="button" data-screen="calendar" class:active={screen === "calendar"} aria-current={screen === "calendar" ? "page" : undefined} onclick={() => navigate("calendar")} disabled={navigationLocked && screen !== "calendar"}>
      <CalendarDays size={20} aria-hidden="true"/><span>Календарь</span>
    </button>
    <button type="button" data-screen="booking" class:active={screen === "booking"} aria-current={screen === "booking" ? "page" : undefined} onclick={() => navigate("booking")} disabled={navigationLocked && screen !== "booking"}>
      <ArrowUpRight size={20} aria-hidden="true"/><span>Запись</span>
    </button>
    <button type="button" class:active={moreOpen || ["services", "staff", "schedule", "locations", "appearance"].includes(screen)}
      aria-expanded={moreOpen} aria-controls="mobile-more-panel" onclick={() => moreOpen = !moreOpen}>
      {#if realOwner}<Ellipsis size={18} aria-hidden="true"/>{:else}<Menu size={20} aria-hidden="true"/>{/if}<span>Ещё</span>
    </button>
  </nav>
  {#if moreOpen}
    <nav class="mobile-more-panel" id="mobile-more-panel" aria-label="Дополнительные разделы">
      {#if realOwner && onLogout}{@render workspaceAccount()}{/if}
      {#each screens.filter((item) => ["services", "staff", "schedule", "locations", "appearance"].includes(item.id)) as item (item.id)}
        <button type="button" data-screen={item.id} aria-current={screen === item.id ? "page" : undefined} onclick={() => navigate(item.id)} disabled={navigationLocked && item.id !== screen}>{item.label}</button>
      {/each}
    </nav>
  {/if}

  {#if !realOwner}
  <div class="sidebar-bottom">
    <div class="sidebar-tip">
      <div class="tip-progress-header">
        <span>Настройка пространства</span>
        <span>{stepCount} / 5</span>
      </div>
      <div class="progress-track" role="progressbar" aria-label="Прогресс первоначальной настройки"
        aria-valuemin="0" aria-valuemax="5" aria-valuenow={stepCount}>
        <div style:width={`${stepCount * 20}%`}></div>
      </div>
      <p>{stepCount === 5 ? "Все шаги демонстрации выполнены" : "Добавьте услуги, команду и расписание"}</p>
    </div>
    <div class="workspace-identity">
      <span class="identity-avatar" aria-hidden="true"><Check size={16}/></span>
      <div><strong>Демо-пространство</strong><small>Локальные данные</small></div>
    </div>
  </div>
  {/if}
</aside>
