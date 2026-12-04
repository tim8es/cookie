<script lang="ts">
  import { onMount } from "svelte";
  import { Button } from "../components/ui/button/index.js";
  import type { VerifiedOwnerSession } from "../owner-auth";
  export let session: VerifiedOwnerSession;
  type Publication = { id: string; path: string };
  let publication: Publication | null = null;
  let enabled = false;
  let loaded = false;
  let busy = false;
  let notice = "";
  let commandKey = "";
  $: link = publication ? new URL(publication.path, location.origin).href : "";
  async function refresh() {
    const response = await fetch("/v1/organizations/" + session.tenantId + "/booking-link", {
      headers: { Authorization: "Bearer " + session.accessToken }, cache: "no-store",
    });
    if (!response.ok) { loaded = true; return; }
    const data = await response.json();
    enabled = data.enabled === true;
    publication = data.publication;
    loaded = true;
  }
  onMount(() => { void refresh().catch(() => { loaded = true; }); });
  async function publish() {
    busy = true;
    commandKey ||= crypto.randomUUID();
    try {
      const response = await fetch("/v1/organizations/" + session.tenantId + "/booking-link", {
        method: "POST", headers: {
          Authorization: "Bearer " + session.accessToken,
          "Content-Type": "application/json", "Idempotency-Key": commandKey,
        }, body: "{}",
      });
      if (!response.ok) throw Error();
      const data = await response.json();
      publication = data.publication;
      commandKey = "";
      notice = "Ссылка опубликована.";
    } catch { notice = "Не удалось подтвердить публикацию. Повторите действие."; }
    finally { busy = false; }
  }
  async function revoke() {
    if (!publication) return;
    busy = true;
    commandKey ||= crypto.randomUUID();
    try {
      const response = await fetch("/v1/organizations/" + session.tenantId + "/booking-link/" + publication.id, {
        method: "DELETE", headers: { Authorization: "Bearer " + session.accessToken, "Idempotency-Key": commandKey },
      });
      if (!response.ok) throw Error();
      publication = null;
      commandKey = "";
      notice = "Ссылка отозвана. Старый адрес больше не работает.";
    } catch { notice = "Не удалось подтвердить отзыв. Повторите действие."; }
    finally { busy = false; }
  }
  async function copy() {
    try { await navigator.clipboard.writeText(link); notice = "Ссылка скопирована."; }
    catch { notice = "Выделите ссылку и скопируйте вручную."; }
  }
</script>
{#if loaded && enabled}
  <section class="card" aria-labelledby="booking-link-heading">
    <h2 id="booking-link-heading">Ссылка для записи</h2>
    {#if publication}
      <input aria-label="Ссылка для записи" readonly value={link} />
      <Button
        variant="outline"
        href={link}
        target="_blank"
        rel="noopener noreferrer"
        disabled={busy}
        aria-label="Посмотреть как клиент (в новой вкладке)"
      >Посмотреть как клиент</Button>
      <Button disabled={busy} onclick={copy}>Скопировать</Button>
      <Button variant="outline" disabled={busy} onclick={revoke}>Отозвать ссылку</Button>
    {:else}
      <Button disabled={busy} onclick={publish}>Опубликовать ссылку</Button>
    {/if}
    <p role="status">{notice}</p>
  </section>
{/if}
