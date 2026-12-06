<script lang="ts">
  import { onMount } from "svelte";
  import OwnerBookingPolicyForm from "./OwnerBookingPolicyForm.svelte";
  import type { VerifiedOwnerSession } from "../owner-auth";
  import {
    BookingPolicyApiFailure,
    readOwnerBookingPolicy,
    saveOwnerBookingPolicy,
    type SaveBookingPolicyInput,
    type TenantBookingPolicyState,
  } from "../booking-policy-api";

  export let session: VerifiedOwnerSession | null;

  let mounted = false;
  let requestedSession: VerifiedOwnerSession | null = null;
  let state: TenantBookingPolicyState | null = null;
  let busy = false;
  let saved = false;
  let message = "";
  let canReload = false;
  let version = 0;

  onMount(() => {
    mounted = true;
    return () => { version += 1; mounted = false; };
  });

  $: if (mounted && session !== requestedSession) void load(session);

  function describe(error: unknown, write: boolean): string {
    if (error instanceof BookingPolicyApiFailure) {
      if (error.reason === "unauthorized") return "Нет доступа к настройкам. Войди снова.";
      if (error.reason === "stale-revision") return "Настройки уже изменились. Загрузи актуальные значения.";
      if (error.reason === "invalid-request") return "Сервер не принял настройки. Проверь значения.";
    }
    return write
      ? "Не удалось подтвердить сохранение. Загрузи актуальные значения."
      : "Не удалось загрузить настройки.";
  }

  async function load(current: VerifiedOwnerSession | null): Promise<void> {
    requestedSession = current;
    const request = ++version;
    state = null;
    saved = false;
    message = "";
    canReload = false;
    busy = current !== null;
    if (!current) return;
    try {
      const result = await readOwnerBookingPolicy(current);
      if (request === version && session === current) state = result;
    } catch (error) {
      if (request === version && session === current) {
        message = describe(error, false);
        canReload = !(error instanceof BookingPolicyApiFailure && error.reason === "unauthorized");
      }
    } finally {
      if (request === version && session === current) busy = false;
    }
  }

  async function save(input: SaveBookingPolicyInput): Promise<void> {
    const current = session;
    if (!current || requestedSession !== current || state === null || busy) return;
    const request = ++version;
    busy = true;
    saved = false;
    message = "";
    try {
      const policy = await saveOwnerBookingPolicy(current, input);
      if (request === version && session === current) {
        state = { kind: "stored", policy };
        saved = true;
      }
    } catch (error) {
      if (request === version && session === current) {
        message = describe(error, true);
        const reason = error instanceof BookingPolicyApiFailure ? error.reason : null;
        if (reason !== "invalid-request") {
          state = null;
          canReload = reason !== "unauthorized";
        }
      }
    } finally {
      if (request === version && session === current) busy = false;
    }
  }
</script>

<section aria-label="Правила записи">
  {#if state && requestedSession === session}
    <OwnerBookingPolicyForm
      revision={state.kind === "stored" ? state.policy.revision : 0}
      customerCancelCutoffMinutes={state.kind === "stored" ? state.policy.customerCancelCutoffMinutes : null}
      customerRescheduleCutoffMinutes={state.kind === "stored" ? state.policy.customerRescheduleCutoffMinutes : null}
      {busy}
      onSave={save}
    />
  {:else if busy}
    <p role="status">Загружаем настройки…</p>
  {/if}
  {#if saved && requestedSession === session}<p role="status">Настройки сохранены.</p>{/if}
  {#if message && requestedSession === session}
    <p role="alert">{message}</p>
    {#if canReload}<button type="button" onclick={() => void load(session)}>Загрузить настройки</button>{/if}
  {/if}
</section>
