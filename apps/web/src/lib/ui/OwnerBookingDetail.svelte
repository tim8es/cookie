<script module lang="ts">
  // Share the formatter across up to 500 mounted calendar detail controls.
  const price = new Intl.NumberFormat("ru-RU", { style: "currency", currency: "RUB" });
</script>

<script lang="ts">
  import { onDestroy, tick, type Snippet } from "svelte";
  import { Button } from "../components/ui/button/index.js";
  import VisitRow from "../components/rhythm/VisitRow.svelte";
  import type { VisitDisplay } from "../components/rhythm/contracts.js";
  import Avatar from "../components/rhythm/Avatar.svelte";
  import OwnerReschedulePresentation from "./OwnerReschedulePresentation.svelte";
  import OwnerVisitPresentationShell from "./OwnerVisitPresentationShell.svelte";
  import type { VerifiedOwnerSession } from "../owner-auth";
  import { BookingDetailReadError, readOwnerBookingDetail, type OwnerBookingDetail, type CalendarStatus } from "../owner-calendar-api";
  import { cancelOwnerCalendarBooking, readStagingOwnerCancellationCutoff, OwnerCancellationError } from "../staging-owner-calendar-cancellation-api";
  import { readStagingOwnerRescheduleCutoff, readOwnerRescheduleSlots, rescheduleOwnerCalendarBooking, OwnerRescheduleError, type OwnerRescheduleSlots } from "../staging-owner-calendar-reschedule-api";

  export let session: VerifiedOwnerSession;
  export let fetcher: typeof fetch;
  export let locationId: string;
  export let bookingId: string;
  export let disabled = false;
  export let onChanged: (notice?: string) => void = () => {};
  export let tryLock: () => boolean = () => true;
  export let releaseLock: () => void = () => {};
  export let mutationBlocked = false;
  export let calendarVisit: VisitDisplay | undefined = undefined;
  // Day can present the same native disclosure as a full record.
  export let triggerContent: Snippet<[boolean]> | undefined = undefined;

  export let getCalendarFocus: () => HTMLElement | null = () => null;
  let detailRoot: HTMLDivElement;
  let presentationMounted = false;
  let open = false;
  let request: AbortController | null = null;
  let detail: OwnerBookingDetail | null = null;
  let error = "";
  let cancelCutoff: number | null = null;
  let cancelPending: { key: string } | null = null;
  let cancelBusy = false;
  let cancelUncertain = false;
  let cancelMessage = "";
  let moveCutoff: number | null = null;
  let moveOpen = false;
  let moveDate = "";
  let moveMonth = "";
  let moveSlots: OwnerRescheduleSlots | null = null;
  let moveSlotId = "";
  let moveSlotsBusy = false;
  let moveSlotsError = "";
  let moveGeneration = 0;
  let movePending: { newStartAt: string; key: string } | null = null;
  let moveBusy = false;
  let moveUncertain = false;
  let moveMessage = "";
  let mounted = true;
  const statusNames: Record<CalendarStatus, string> = {
    Confirmed: "Подтверждена",
    CancelledByClient: "Отменена клиентом",
    CancelledByBusiness: "Отменена салоном",
    Completed: "Завершена",
    NoShow: "Неявка",
  };

  function close(): void {
    request?.abort();
    request = null;
    detail = null;
    error = "";
    cancelCutoff = null;
    cancelPending = null;
    cancelUncertain = false;
    cancelMessage = "";
    moveGeneration++;
    moveCutoff = null;
    moveOpen = false;
    moveDate = "";
    moveSlots = null;
    moveSlotId = "";
    moveSlotsBusy = false;
    moveSlotsError = "";
    movePending = null;
    moveUncertain = false;
    moveMessage = "";
    open = false;
  }

  function requestClose(): void {
    if (cancelBusy || cancelUncertain || moveBusy || moveUncertain) return;
    close();
  }

  function getDetailTrigger(): HTMLElement | null {
    return detailRoot?.querySelector<HTMLElement>("button[aria-expanded]") ?? null;
  }

  $: if (disabled) close();
  onDestroy(() => { mounted = false; close(); releaseLock(); });

  async function load(): Promise<void> {
    if (disabled) return;
    close();
    presentationMounted = true;
    open = true;
    const current = new AbortController();
    request = current;
    try {
      const result = await readOwnerBookingDetail(session, locationId, bookingId, fetcher, current.signal);
      if (request === current && !current.signal.aborted && !disabled) {
        const [cancelPolicy, movePolicy] = await Promise.all([
          readStagingOwnerCancellationCutoff(session, fetcher),
          readStagingOwnerRescheduleCutoff(session, fetcher),
        ]);
        if (request === current && !current.signal.aborted && mounted && !disabled) {
          detail = result;
          cancelCutoff = cancelPolicy;
          moveCutoff = movePolicy;
        }
      }
    } catch (reason) {
      if (request !== current || current.signal.aborted) return;
      error = reason instanceof BookingDetailReadError && reason.reason === "unauthorized"
        ? "Сеанс завершился или права отозваны."
        : reason instanceof BookingDetailReadError && reason.reason === "not-found"
          ? "Запись недоступна в этом филиале."
          : "Не удалось загрузить детали записи.";
    } finally {
      if (request === current) request = null;
    }
  }

  function branchDate(value: string, zone: string): string {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(new Date(value));
    const field = (kind: string) => parts.find((part) => part.type === kind)?.value ?? "";
    return field("year") + "-" + field("month") + "-" + field("day");
  }

  function closeMove(): void {
    if (moveBusy || moveUncertain) return;
    moveGeneration++;
    moveOpen = false;
    movePending = null;
    moveSlots = null;
    moveSlotId = "";
    moveSlotsBusy = false;
    moveSlotsError = "";
    moveMessage = "";
  }

  // Presentation only: the same component owns the original move state.
  function focusMoveHeading(node: HTMLElement): void {
    void tick().then(() => {
      if (mounted && open && moveOpen && !disabled && node.isConnected) node.focus();
    });
  }

  function returnToVisit(event: MouseEvent): void {
    const card = (event.currentTarget as HTMLElement | null)?.closest(".owner-visit-card");
    closeMove();
    if (moveOpen) return;
    void tick().then(() => {
      if (!mounted || !open || moveOpen || disabled || !card?.isConnected) return;
      const trigger = card.querySelector<HTMLButtonElement>("[data-owner-visit-move-trigger]");
      if (trigger && !trigger.disabled) trigger.focus();
      else card.querySelector<HTMLElement>(".owner-visit-heading")?.focus();
    });
  }

  function changeMoveDate(date: string): void {
    if (date === moveDate || moveBusy || movePending || moveUncertain || moveSlotsBusy || disabled) return;
    moveDate = date;
    void loadMoveSlots();
  }

  async function loadMoveSlots(): Promise<void> {
    if (!detail || !moveOpen || !moveDate || movePending || moveBusy || disabled) return;
    const version = ++moveGeneration;
    const date = moveDate;
    moveSlotsBusy = true;
    moveSlots = null;
    moveSlotId = "";
    moveSlotsError = "";
    try {
      const slots = await readOwnerRescheduleSlots(
        session, locationId, bookingId, date, detail.timeZone, fetcher,
      );
      if (!mounted || version !== moveGeneration || !moveOpen) return;
      moveSlots = slots;
    } catch (reason) {
      if (!mounted || version !== moveGeneration || !moveOpen) return;
      moveSlotsError = reason instanceof OwnerRescheduleError && reason.reason === "denied"
        ? "Нет прав на перенос или сеанс завершён."
        : reason instanceof OwnerRescheduleError && reason.reason === "conflict"
          ? "Запись или расписание уже изменились. Обновите календарь."
          : "Не удалось загрузить свободное время. Повторите запрос.";
    } finally {
      if (mounted && version === moveGeneration) moveSlotsBusy = false;
    }
  }

  function startMove(): void {
    if (!detail || detail.status !== "Confirmed" || moveCutoff === null ||
        disabled || mutationBlocked || cancelBusy || cancelPending || moveBusy || movePending ||
        Date.parse(detail.startAt) <= Date.now() + moveCutoff * 60000) return;
    moveOpen = true;
    moveDate = branchDate(detail.startAt, detail.timeZone);
    moveMonth = moveDate.slice(0, 7);
    moveMessage = "";
    void loadMoveSlots();
  }

  function prepareMove(): void {
    if (!detail || !moveOpen || moveBusy || moveSlotsBusy || movePending) return;
    const selected = moveSlots?.slots.find((slot) => slot.startAt === moveSlotId);
    if (!selected || selected.startAt === detail.startAt) {
      moveSlotsError = "Выберите доступное время из списка сервера.";
      return;
    }
    movePending = { newStartAt: selected.startAt, key: globalThis.crypto.randomUUID() };
    moveUncertain = false;
    moveMessage = "";
  }

  async function confirmMove(): Promise<void> {
    if (!movePending || moveBusy || disabled || mutationBlocked || !detail || !tryLock()) return;
    const attempt = movePending;
    const previouslyUncertain = moveUncertain;
    moveBusy = true;
    moveMessage = "";
    try {
      const receipt = await rescheduleOwnerCalendarBooking(
        session, locationId, bookingId, attempt.newStartAt, attempt.key, fetcher,
      );
      if (!mounted || !open) return;
      if (receipt.priceKopecks !== detail.priceKopecks) {
        // A response with a changed monetary snapshot is never UI success.
        moveUncertain = true;
        moveMessage = "Ответ сервера о переносе не соответствует исходной стоимости. Проверьте запись.";
        return;
      }
      movePending = null;
      moveUncertain = false;
      moveMessage = "Перенос подтверждён сервером.";
      releaseLock();
      onChanged();
    } catch (reason) {
      if (!mounted || !open) return;
      if (previouslyUncertain) {
        // A rejection of this retry cannot disprove the original COMMIT.
        moveUncertain = true;
        moveMessage = "Результат исходного переноса неизвестен. Проверьте запись или повторите исходный запрос с тем же ключом.";
      } else if (reason instanceof OwnerRescheduleError && reason.reason === "denied") {
        movePending = null;
        moveUncertain = false;
        moveMessage = "Нет прав на перенос или сеанс завершён.";
      } else if (reason instanceof OwnerRescheduleError && reason.reason === "conflict") {
        movePending = null;
        moveUncertain = false;
        moveMessage = "Перенос не выполнен. Запись или свободный интервал изменились.";
        releaseLock();
        onChanged(moveMessage);
      } else {
        moveUncertain = true;
        moveMessage = "Результат переноса неизвестен. Повторите исходный запрос с тем же ключом.";
      }
    } finally {
      if (mounted) {
        moveBusy = false;
        if (!moveUncertain) releaseLock();
      }
    }
  }

  function startCancellation(): void {
    if (!detail || detail.status !== "Confirmed" || cancelCutoff === null ||
        cancelBusy || cancelPending || moveOpen || moveBusy || disabled || mutationBlocked ||
        Date.parse(detail.startAt) <= Date.now() + cancelCutoff * 60000) return;
    cancelPending = { key: globalThis.crypto.randomUUID() };
    cancelUncertain = false;
    cancelMessage = "";
    void tick().then(() => {
      if (mounted && open && cancelPending && !disabled)
        detailRoot.querySelector<HTMLElement>("[data-visit-shell-title]")?.focus();
    });
  }

  function leaveCancellation(): void {
    if (!cancelPending || cancelBusy || cancelUncertain || disabled) return;
    cancelPending = null;
    void tick().then(() => {
      if (!mounted || !open || cancelPending || disabled) return;
      const trigger = detailRoot.querySelector<HTMLButtonElement>("[data-owner-visit-cancel-trigger]");
      if (trigger && !trigger.disabled) trigger.focus();
      else detailRoot.querySelector<HTMLElement>(".owner-visit-heading")?.focus();
    });
  }

  async function confirmCancellation(): Promise<void> {
    if (!cancelPending || cancelBusy || !detail || disabled || mutationBlocked || !tryLock()) return;
    const attempt = cancelPending;
    const previouslyUncertain = cancelUncertain;
    cancelBusy = true;
    cancelMessage = "";
    try {
      await cancelOwnerCalendarBooking(
        session, locationId, bookingId, attempt.key, fetcher,
      );
      if (!mounted || !open) return;
      cancelPending = null;
      cancelUncertain = false;
      cancelMessage = "Отмена подтверждена сервером.";
      releaseLock();
      onChanged();
    } catch (reason) {
      if (!mounted || !open) return;
      if (previouslyUncertain) {
        // A rejected retry does not establish whether the earlier cancellation
        // committed. Keep its original key and require positive confirmation.
        cancelUncertain = true;
        cancelMessage = "Результат исходной отмены неизвестен. Проверьте запись или повторите исходный запрос с тем же ключом.";
      } else if (reason instanceof OwnerCancellationError && reason.reason === "conflict") {
        cancelPending = null;
        cancelUncertain = false;
        cancelMessage = "Отмена не выполнена. Статус записи или тестовый срок изменился.";
        releaseLock();
        onChanged(cancelMessage);
      } else if (reason instanceof OwnerCancellationError && reason.reason === "denied") {
        cancelPending = null;
        cancelUncertain = false;
        cancelMessage = "Нет прав на отмену или сеанс завершён.";
      } else {
        cancelUncertain = true;
        cancelMessage = "Результат отмены неизвестен. Повторите исходный запрос с тем же ключом; не создавайте новую операцию.";
      }
    } finally {
      if (mounted) {
        cancelBusy = false;
        if (!cancelUncertain) releaseLock();
      }
    }
  }

  $: detailClock = detail ? new Intl.DateTimeFormat("ru-RU", {
    timeZone: detail.timeZone, dateStyle: "short", timeStyle: "short",
  }) : null;

  function format(value: string, zone: string): string {
    return (detailClock ?? new Intl.DateTimeFormat("ru-RU", { timeZone: zone, dateStyle: "short", timeStyle: "short" })).format(new Date(value));
  }
</script>

<div bind:this={detailRoot} class="owner-booking-detail" data-booking-id={bookingId}>
  {#if calendarVisit}
    <VisitRow visit={calendarVisit} expanded={open} onOpen={() => open ? requestClose() : void load()}
      disabled={disabled || cancelBusy || cancelUncertain || moveBusy || moveUncertain} />
  {:else}
  <Button type="button" variant="outline" aria-expanded={open} onclick={() => open ? requestClose() : void load()} disabled={disabled || cancelBusy || cancelUncertain || moveBusy || moveUncertain}>
    {#if triggerContent}
      {@render triggerContent(open)}
    {:else}
      {open ? "Скрыть детали" : "Подробнее"}
    {/if}
  </Button>
  {/if}
  {#if presentationMounted}
    <OwnerVisitPresentationShell {open} screen={moveOpen ? "reschedule" : cancelPending ? "cancel" : "detail"}
      title={moveOpen ? "Перенос записи" : cancelPending ? "Отменить запись?" : "Карточка записи"} busy={cancelBusy || moveBusy}
      unknown={cancelUncertain || moveUncertain} revoked={disabled}
      onRequestClose={requestClose} getReturnFocus={getDetailTrigger} getFallbackFocus={getCalendarFocus}>
    {#if request}
      <p role="status">Загружаем детали записи…</p>
    {:else if error}
      <p role="alert">{error}</p>
      <Button type="button" variant="outline" onclick={() => void load()} {disabled}>Повторить</Button>
    {:else if detail && cancelPending}
      <div class="owner-visit-card owner-cancel-confirmation" aria-label="Подтверждение отмены">
        <p>{detail.serviceName} · {format(detail.startAt, detail.timeZone)}</p>
        {#if cancelMessage}<p role={cancelUncertain ? "alert" : "status"}>{cancelMessage}</p>{/if}
        {#if !cancelUncertain}
          <p>Отменить подтверждённую запись для клиента? Это освободит время. Операция требует подтверждения сервера.</p>
        {/if}
        <Button type="button" variant="destructive" disabled={cancelBusy || disabled || mutationBlocked} onclick={() => void confirmCancellation()}>
          {cancelUncertain ? "Повторить исходную отмену" : "Подтвердить отмену"}
        </Button>
        {#if !cancelUncertain}
          <Button type="button" variant="outline" disabled={cancelBusy} onclick={leaveCancellation}>Оставить запись</Button>
        {/if}
      </div>
    {:else if detail}
      <div class="owner-visit-card" aria-label="Детали записи">
        {#if !moveOpen}
        <header class="owner-visit-heading" tabindex="-1">
          <span class="status-pill" data-status={detail.status}>{statusNames[detail.status]}</span>
          <div class="owner-visit-time">
            <span>{new Intl.DateTimeFormat("ru-RU", { timeZone: detail.timeZone, day: "numeric", month: "long" }).format(new Date(detail.startAt))}</span>
            <strong>
              <time datetime={detail.startAt}>{new Intl.DateTimeFormat("ru-RU", { timeZone: detail.timeZone, timeStyle: "short" }).format(new Date(detail.startAt))}</time>
              <span class="owner-visit-time-end"><span class="owner-visit-time-dash">–</span> <time datetime={detail.endAt}>{new Intl.DateTimeFormat("ru-RU", { timeZone: detail.timeZone, timeStyle: "short" }).format(new Date(detail.endAt))}</time></span>
            </strong>
            {#if branchDate(detail.startAt, detail.timeZone) !== branchDate(detail.endAt, detail.timeZone)}
              <span class="owner-visit-overnight">Окончание: {format(detail.endAt, detail.timeZone)}</span>
            {/if}
          </div>
          <h4>{detail.serviceName}</h4>
          <p class="owner-form-note">{detail.durationMinutes} мин · {detail.timeZone}</p>
        </header>
        <dl class="owner-visit-fields">
          <div class="owner-visit-person">
            <dt>Мастер</dt><dd><Avatar initials={detail.staffName.trim().split(/\s+/).slice(0, 2).map((word) => word[0]?.toUpperCase() ?? "").join("")} />{detail.staffName}</dd>
          </div>
          <div class="owner-visit-price">
            <dt>Стоимость записи</dt><dd>{price.format(Number(detail.priceKopecks) / 100)}</dd>
          </div>
            <div class="owner-visit-fact"><dt>Номер записи</dt><dd>{detail.id}</dd></div>
            <div class="owner-visit-fact"><dt>Статус</dt><dd>{statusNames[detail.status]}</dd></div>
            <div class="owner-visit-fact"><dt>Услуга</dt><dd>{detail.serviceName}</dd></div>
            <div class="owner-visit-fact"><dt>Начало</dt><dd>{format(detail.startAt, detail.timeZone)}</dd></div>
            <div class="owner-visit-fact"><dt>Окончание услуги</dt><dd>{format(detail.endAt, detail.timeZone)}</dd></div>
            <div class="owner-visit-fact"><dt>Длительность</dt><dd>{detail.durationMinutes} мин</dd></div>
            <div class="owner-visit-fact"><dt>Буфер после услуги</dt><dd>{detail.bufferMinutes} мин</dd></div>
            <div class="owner-visit-fact"><dt>Сохранённое окончание интервала с буфером</dt><dd>{format(detail.occupiedUntil, detail.timeZone)}</dd></div>
            {#if detail.cancelledAt}<div class="owner-visit-fact"><dt>Отменена</dt><dd>{format(detail.cancelledAt, detail.timeZone)}</dd></div>{/if}
        </dl>
        {/if}
        {#if cancelMessage}<p role={cancelUncertain ? "alert" : "status"}>{cancelMessage}</p>{/if}
        {#if moveMessage}<p role={moveUncertain ? "alert" : "status"}>{moveMessage}</p>{/if}
        <div class="owner-visit-actions">
        {#if moveOpen && detail.status === "Confirmed"}
          <section class="owner-calendar-move owner-reschedule-screen" aria-label="Перенос записи владельцем">
            <h3 tabindex="-1" use:focusMoveHeading>Выберите дату и время</h3>
            <OwnerReschedulePresentation {detail}
              state={{ month: moveMonth, date: moveDate, timeZone: detail.timeZone, originalStartAt: detail.startAt,
                slots: moveSlots, slotId: moveSlotId, pendingStartAt: movePending?.newStartAt ?? null,
                disabled, slotsBusy: moveSlotsBusy, busy: moveBusy, uncertain: moveUncertain, slotsError: moveSlotsError }}
              onMonth={(month) => { moveMonth = month; }}
              onDate={changeMoveDate}
              onSlot={(slot) => { moveSlotId = slot; moveSlotsError = ""; }}
              onReload={() => void loadMoveSlots()}>
            {#if movePending}
              <p>Подтвердить перенос на {format(movePending.newStartAt, detail.timeZone)}? Услуга, мастер, филиал и исходная стоимость сохранятся.</p>
              <Button type="button" disabled={moveBusy || disabled || mutationBlocked} onclick={() => void confirmMove()}>
                {moveUncertain ? "Повторить исходный перенос" : "Подтвердить перенос"}
              </Button>
              {#if !moveUncertain}
                <Button type="button" variant="outline" disabled={moveBusy} onclick={returnToVisit}>Оставить время</Button>
              {/if}
            {:else}
              <Button type="button" disabled={moveBusy || moveSlotsBusy || !moveSlotId}
                onclick={prepareMove}>Проверить новое время</Button>
              <Button type="button" variant="outline" disabled={moveBusy} onclick={returnToVisit}>Назад к записи</Button>
            {/if}
            </OwnerReschedulePresentation>
          </section>
        {:else if !cancelPending && detail.status === "Confirmed" && moveCutoff !== null &&
          Date.parse(detail.startAt) > Date.now() + moveCutoff * 60000}
          <Button type="button" variant="default" disabled={disabled || cancelBusy || mutationBlocked} data-owner-visit-move-trigger="" onclick={startMove}>Перенести время</Button>
        {/if}
          <div class="owner-visit-destructive">
        {#if !moveOpen && detail.status === "Confirmed" && cancelCutoff !== null &&
          Date.parse(detail.startAt) > Date.now() + cancelCutoff * 60000}
          <Button type="button" variant="destructive" disabled={disabled || mutationBlocked} data-owner-visit-cancel-trigger="" onclick={startCancellation}>Отменить запись</Button>
        {/if}
          </div>
        </div>
        <p class="owner-form-note">{cancelCutoff === null
          ? "Отмена из календаря недоступна в этом контуре."
          : "Тестовый срок отмены: более " + cancelCutoff + " мин. до начала."}
          {moveCutoff === null
            ? "Перенос из календаря недоступен в этом контуре."
            : "Тестовый срок переноса: более " + moveCutoff + " мин. до начала."}
          Сервер проверяет ограничения при выполнении. Правила салона #285 пока не подключены.</p>
      </div>
    {/if}
    </OwnerVisitPresentationShell>
  {/if}
</div>

<style>
  .owner-cancel-confirmation { display: grid; gap: 12px; }
  .owner-cancel-confirmation p { margin: 0; }
  .owner-cancel-confirmation :global(button) { width: 100%; }
  .owner-reschedule-screen { display: grid; gap: 12px; min-width: 0; }
  .owner-reschedule-screen h3 { margin: 0; font-size: 20px; line-height: 1.3; }
  .owner-reschedule-screen h3:focus-visible { outline: 2px solid var(--ring); outline-offset: 3px; }
  .owner-booking-detail { min-width: 0; max-width: 100%; overflow-wrap: anywhere; }

</style>
