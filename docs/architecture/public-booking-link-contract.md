# Публичная ссылка записи — контракт F1 (#222)

Issue [#222](https://github.com/tim8es/cookie/issues/222), REQ-004/024, ADR-0005; зависит от #309, #223, #113/#165 и release gate #203. Владелец продукта подтвердил 2026-12-04: ссылку публикует и отзывает владелец вручную; её адрес нельзя редактировать; отозванный адрес навсегда закрывается и не переиспользуется; повторная публикация выдаёт новый адрес; существующие записи и история клиента сохраняются. Эти правила не означают разрешения на публичный запуск или production deployment.

## 1. Scope и идентификатор

Текущая интеграция использует `/book/{publicationId}` с непрозрачным UUID locator; это идентификатор опубликованной пары Organization + Location, не секрет, bearer или подтверждение прав. Locator создаётся только явной owner-командой, не редактируется и не переиспользуется после отзыва; повторное копирование возвращает текущий адрес. Публичный запрос всегда заново разрешает locator на сервере. F1 ограничен одним филиалом; F2 потребует отдельного решения о самостоятельной ссылке филиала. Человекочитаемый slug этим срезом не утверждён.

## 2. Границы API

| Операция | Доступ и результат |
| --- | --- |
| Owner link | `GET/POST /v1/organizations/:tenantId/booking-link` и `DELETE .../:publicationId`. Сессия owner, tenant permission, транзакционная сериализация и idempotency key для записи. URL показывается только после успешной публикации. |
| Resolve + catalog | `GET /v1/public/booking/:publicationId`. Разрешает только живую публикацию и scoped read grant, выдаёт опубликованные имя салона, услуги, цены/длительность и назначенные видимые имена мастеров. Не читает произвольный tenantId/locationId из запроса. |
| Slots | `GET .../:publicationId/slots`. Повторно разрешает публикацию и использует серверную Scheduling availability. Не раскрывает занятые записи или причину недоступности. |
| Login + booking | Клиент выбирает услугу/мастера/время до входа; этот выбор — локальный неавторитетный черновик. После верификации Identity через #309 каталог, цена и слот читаются повторно. Booking использует существующий транзакционный booking engine, проверки membership и idempotency key; успех возвращается после commit. Анонимная запись не допускается. |

Публичные read routes и общий booking UI включены в обычную сборку. API по умолчанию закрыт: включение требует `COOKIE_PUBLIC_BOOKING_MODE=enabled`, а также ранее существующих `COOKIE_STAGING_CUSTOMER_BOOKING_MODE` и `COOKIE_STAGING_PUBLICATION_MODE`. Owner publish дополнительно требует существующий staging entitlement. Публичные DTO отделены от owner endpoints; клиентская запись сохраняет текущие customer membership guards.

## 3. Статусы и безопасность

- Неизвестная, неопубликованная, отозванная или лишённая entitlement ссылка отвечает одинаковой недоступностью/404. Сбой инфраструктуры — 503, не фиктивное подтверждение. Изменение слота — 409 с повторным чтением. HTTP 200 каталога не означает успешную запись.
- Отзыв сериализуется с публикацией и booking; booking повторно блокирует и проверяет публикацию перед commit. После отзыва старый locator не используется, активные бронирования и история не удаляются. Изменение assignment, tenant isolation и существующие customer guards остаются серверными проверками.
- Не помещать токены, ПДн или доказательство владения в URL, analytics или логи. Ограничить размер запросов и выдачи; CORS/embed/WebView и abuse/rate limiting требуют отдельного security review.

## 4. Проверки этого интеграционного среза

Добавлен постоянный PostgreSQL lifecycle, owner UI для публикации/копирования/отзыва, обычный `/book/{publicationId}` UI, clean-context booking и вход #309. `tests/local-booking/run.sh` создаёт отдельный локальный PostgreSQL, запускает миграции и синтетический email/Chromium journey, проверяет reissue/history/calendar, перезапускает БД и восстанавливает её копию в новую БД. Снимки в этом тесте диагностические, не RC9.4 visual acceptance.

## 5. Оставшиеся release gates

Этот код использует существующие staging publication grants и `createStagingCustomerBooking`; общего production entitlement для публичных ссылок в текущей модели нет. Поэтому этот срез можно интегрировать и проверять на синтетическом staging окружении, но его нельзя объявлять готовым к реальным салонам или включать в production. Следующий продуктовый/архитектурный gate — утвердить и реализовать обычный entitlement для публикации и клиентской записи, затем прогнать exact-head CI и полный #203/RC9.4 release review. Текущий UUID locator и тестовые сценарии не утверждают человекочитаемый slug, F2 или публичное включение.

## 6. Машиночитаемый контракт текущей реализации (#22)

[OpenAPI 3.1 — F1 public booking link](../../packages/contracts/openapi/f1-public-booking-v1.json) фиксирует существующие шесть HTTP-операций, включая owner link state/publish/revoke, public catalog/slots/book. Это snapshot controlled staging, не новый утверждённый production API. Catalog возвращает `{ tenantId, catalog: { organizationName, locationName, offers } }`; slots — массив `{ startAt, endAt }`, а не объект с `slots`. `book` принимает только `serviceId`, `staffId`, `startAt` и заголовок `Idempotency-Key`; текущая серверная цена в копейках сериализуется строкой в Confirmed receipt, `endAt` отличается от `occupiedUntil` при буфере. Отдельных публичных quote/cancel/reschedule endpoints нет: существующие авторизованные customer management endpoints описаны в [staging customer OpenAPI](../../packages/contracts/openapi/f1-staging-customer-v1.json). Условия доступа и поведение не меняются. Позитивный PostgreSQL contract test (`apps/api/test/public-booking-openapi.integration.test.ts`) проверяет реальные DTO, заголовки, статусы и сохранённую запись; не заменяет independent review, полный #22 или #203.
