<script lang="ts">
  import { Button } from "../components/ui/button/index.js";
  import type { OwnerCalendarMonth } from "../owner-calendar-api";

  export let data: OwnerCalendarMonth;
  export let onDay: (date: string) => void;
  export let selectedDate: string;

  const weekdays = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
  const monthLabel = new Intl.DateTimeFormat("ru-RU", {
    timeZone: "UTC", month: "long", year: "numeric",
  });
  const dayLabel = new Intl.DateTimeFormat("ru-RU", {
    timeZone: "UTC", dateStyle: "full",
  });
  $: offset = (new Date(data.month + "-01T00:00:00Z").getUTCDay() + 6) % 7;
  $: total = data.days.reduce((sum, day) => sum + day.visits, 0);
</script>

<section class="owner-month-calendar" aria-label="Календарь на месяц">
  <h3>{monthLabel.format(new Date(data.month + "-01T00:00:00Z"))}</h3>
  <p>Часовой пояс: {data.timeZone}. Записей: {total}.</p>
  <p class="owner-form-note">Все статусы. Запись учитывается один раз по дате начала; переходящие с прошлого месяца — в первом дне. Количество не означает свободное время.</p>
  <div class="owner-month-grid">
    {#each weekdays as weekday}
      <span class="owner-month-weekday" aria-hidden="true">{weekday}</span>
    {/each}
    {#each Array.from({length: offset}) as _}
      <span class="owner-month-blank" aria-hidden="true"></span>
    {/each}
    {#each data.days as day (day.localDate)}
      <Button type="button" variant="outline" class="owner-month-day"
        data-day={day.localDate} data-selected={day.localDate === selectedDate} disabled={day.localDate > "2099-12-24"}
        aria-label={(day.localDate === selectedDate ? "Выбранная дата, " : "") + dayLabel.format(new Date(day.localDate + "T00:00:00Z")) + ", записей: " + day.visits}
        onclick={() => onDay(day.localDate)}>
        <strong>{Number(day.localDate.slice(-2))}</strong>
        {#if day.visits > 0}<span>{day.visits} виз.</span>{/if}
      </Button>
    {/each}
  </div>
  {#if data.month === "2099-12"}
    <p class="owner-form-note">Подробный календарь поддерживает даты до 24 декабря 2099 года.</p>
  {/if}
</section>
