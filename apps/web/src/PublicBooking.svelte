<script lang="ts">
  import { onMount } from "svelte";
  import IdentityAuthGate from "./lib/ui/IdentityAuthGate.svelte";
  import { Button } from "./lib/components/ui/button/index.js";
  import type { VerifiedCustomerSession } from "./lib/owner-auth";
  type Offer = {staffId:string;serviceId:string;staffName:string;serviceName:string;basePriceKopecks:string};
  type Draft = {publicationId:string;staffId:string;serviceId:string;date:string;startAt:string;key:string};
  const storage = "kuki.public.booking.draft";
  let draft: Draft | null = null;
  let publicationId = "";
  let tenantId = "";
  let salon = "";
  let offers: Offer[] = [];
  let index = 0;
  let date = new Date().toISOString().slice(0,10);
  let slots: {startAt:string}[] = [];
  let startAt = "";
  let session: VerifiedCustomerSession | null = null;
  let state: "loading"|"select"|"auth"|"review"|"done"|"error" = "loading";
  let notice = "";
  let receipt = "";
  let busy = false;
  const endpoint = () => "/v1/public/booking/"+publicationId;
  async function read(path:string) {
    const res=await fetch(path,{cache:"no-store"});
    if(!res.ok) throw Error();
    return res.json();
  }
  async function catalog() {
    const data=await read(endpoint());
    offers=data.catalog.offers; tenantId=data.tenantId; salon=data.catalog.organizationName;
  }
  async function refreshSlots() {
    slots=[]; startAt="";
    const offer=offers[index];
    if(!offer || !date) return;
    const query=new URLSearchParams({staffId:offer.staffId,serviceId:offer.serviceId,date});
    slots=await read(endpoint()+"/slots?"+query);
  }
  onMount(async () => {
    try {
      const link=location.pathname.match(/^\/book\/([0-9a-f-]{36})$/i)?.[1] ?? null;
      const saved=JSON.parse(sessionStorage.getItem(storage)??"null") as Draft|null;
      publicationId=link??saved?.publicationId??"";
      if (!/^[0-9a-f-]{36}$/.test(publicationId)) throw Error();
      await catalog();
      if(saved?.publicationId===publicationId) { draft=saved; state="auth"; }
      else {sessionStorage.removeItem(storage); state="select";}
    } catch {state="error";}
  });
  async function loadSlots() {
    busy=true;
    try {await refreshSlots(); notice=slots.length?"":"Свободного времени нет.";}
    catch {notice="Не удалось получить доступное время.";}
    finally {busy=false;}
  }
  function select() {
    const offer=offers[index];
    if(!offer || !slots.some(s=>s.startAt===startAt)) return;
    draft={publicationId,serviceId:offer.serviceId,staffId:offer.staffId,date,startAt,key:crypto.randomUUID()};
    sessionStorage.setItem(storage,JSON.stringify(draft));
    if(session) void resume(session); else state="auth";
  }
  async function resume(current:VerifiedCustomerSession) {
    state="loading";
    try {
      await catalog();
      if(!draft || current.tenantId!==tenantId) throw Error();
      session=current;
      index=offers.findIndex(o=>o.serviceId===draft?.serviceId && o.staffId===draft?.staffId);
      date=draft.date;
      await refreshSlots();
      if(index<0 || !slots.some(s=>s.startAt===draft?.startAt)){
        index=Math.max(0,index);notice="Выбранное время недоступно. Выберите снова.";state="select";return;
      }
      startAt=draft.startAt;notice="";state="review";
    }catch{state="error";}
  }
  async function confirm() {
    if(!draft || !session || busy) return;
    busy=true;
    try {
      const res=await fetch(endpoint()+"/book",{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+session.accessToken,"Idempotency-Key":draft.key},body:JSON.stringify({serviceId:draft.serviceId,staffId:draft.staffId,startAt:draft.startAt})});
      if(res.status===409){await resume(session);notice="Доступность изменилась. Проверьте время.";return;}
      if(!res.ok) throw Error();
      const result=await res.json();if(result.status!=="Confirmed" || !result.bookingId) throw Error();
      receipt=result.bookingId;sessionStorage.removeItem(storage);state="done";
    }catch{notice="Подтверждение не получено. Можно повторить с тем же ключом.";}
    finally{busy=false;}
  }
</script>
<main class="content" data-cookie-mode="api">
{#if state==="auth"}
  <IdentityAuthGate customerSurface={true} customerTenantId={tenantId} onCustomerSession={resume} onOwnerSession={()=>state="error"}/>
{:else}
<section class="card">
<h1>{salon || "Запись в салон"}</h1>
{#if state==="select"}
<label>Услуга и мастер <select bind:value={index} disabled={busy} onchange={()=>{slots=[];startAt="";}}>{#each offers as o,i}<option value={i}>{o.serviceName} · {o.staffName}</option>{/each}</select></label>
{#if offers[index]}<p>Цена: {Number(offers[index]?.basePriceKopecks)/100} ₽</p>{/if}
<label>Дата записи <input type="date" bind:value={date} disabled={busy} onchange={()=>{slots=[];startAt="";}}/></label>
<Button disabled={busy} onclick={loadSlots}>Показать время</Button>
{#if slots.length}<label>Доступное время <select bind:value={startAt}><option value="">Выберите время</option>{#each slots as slot}<option value={slot.startAt}>{new Date(slot.startAt).toLocaleString("ru-RU")}</option>{/each}</select></label>
<Button disabled={!startAt || busy} onclick={select}>{session?"Проверить выбор":"Продолжить ко входу"}</Button>{/if}
{:else if state==="review" && offers[index]}
{@const offer=offers[index]!}
<h2>Подтверждение записи</h2><p>{offer.serviceName} · {offer.staffName}</p><p><time datetime={startAt}>{new Date(startAt).toLocaleString("ru-RU")}</time></p>
<p>Цена: {Number(offer.basePriceKopecks)/100} ₽</p><Button disabled={busy} onclick={confirm}>Подтвердить запись</Button>
{:else if state==="done"}
<h2>Запись подтверждена</h2><p>{receipt}</p><a href={"/?surface=customer-staging&tenantId="+tenantId}>Мои записи</a>
{:else if state==="error"}<p role="alert">Запись недоступна.</p>
{:else}<p>Загружаем запись…</p>{/if}
<p role="status">{notice}</p>
</section>
{/if}
</main>
