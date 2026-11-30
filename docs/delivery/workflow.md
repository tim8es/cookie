# Правила планирования, задач и принятия решений

**Статус: PROPOSED** для процесса работы в cookie.

## Система учёта
- GitHub Issues — задачи и эпики.
- Документы в docs — источник требований, рисков, контрактов и решений.
- PR — единица review изменений и доказательств тестирования.
- Roadmap связывает фазы и задачи. Не плодить issue на каждый UI-клик или отдельную функцию внутреннего метода.

## Номенклатура
Префиксы Issue: [EPIC], [DOC], [ARCH], [UX], [ENG], [OPS], [GTM]. Приоритет в title: P0 блокирует следующую фазу, P1 важен для первого коммерческого релиза, P2 расширение, P3 идеи/исследование. Фаза: F0 docs, F1 technical slice, F2 sellable, F3 growth.

## Статусы
Backlog -> Ready (REQ + AC + deps) -> In progress -> Review -> Done. Blocked фиксируется в Issue с причиной. Предлагаемые теги, если GitHub labels не настроены, читаются в теле и названии задач.

## Definition of Ready
Детальное ожидаемое поведение, область ответственности, link на документы/REQ/ADR, критерии приёмки, зависимости, не-сценарии/ограничения. Не нужно писать низкоуровневые TODO до начала coding.

## Definition of Done — docs
Текст полный, непротиворечивый, соседние документы согласованы; сохранён реестр решений; все открытые блокирующие вопросы представлены Issue; PR просмотрен человеком и влит.

## Definition of Done — code
См. ../quality/test-strategy.md

Для UI/бизнес-функций действует требование владельца [#311](https://github.com/tim8es/cookie/issues/311): demo и рабочий режим используют один runtime, общие компоненты и бизнес-правила; различия допустимы для synthetic data, безопасной изоляции и отключённых реальных внешних эффектов. В PR указывать проверенные общие сценарии, исключения и оставшиеся расхождения. Не засчитывать успех legacy mock как рабочий E2E.

## Review cadence
В F0 первая ревизия по PR, затем consistency audit: требования -> ADR -> модули -> roadmap -> Issues. После принятия docs freeze можно начать F1. ADR менять через новый ADR или update с историей/ссылкой на Issue.

## Приоритизация
P0: критический путь и блокеры архитектуры/безопасности. P1: продаваемый UX и расширения, обещанные первой коммерческой версии. P2: важная функциональность после проверки спроса. P3: идеи без доказанной ценности. Приоритет не равен очереди выполнения: зависимости определяют порядок.

## Review-by-exception вместо последовательного интервью (ACCEPTED owner workflow, 2026-11-14)

По прямому поручению владельца от 2026-11-14, когда продуктовые принципы ACCEPTED, агент самостоятельно выбирает и документирует рекомендуемые инженерные default-решения с tradeoffs, альтернативой и acceptance tests, **не запрашивая согласие на каждый технический нюанс**. Владелец получает единый пакет ревью; **это утверждённый порядок подготовки и согласования, но НЕ утверждение конкретного нового стека/архитектуры**: статус каждого нового default — PROPOSED до review, никаких скрытых ACCEPTED. Вопрос выносить только при изменении бизнес-модели, риске утечки/денег, нарушении уже ACCEPTED правил, неопределённости прав или необратимом инфраструктурном/договорном решении.

Пакет [F0-P01..P12](../decisions/f0-owner-review-package-20261114.md); ADR/Issue связывать через [сквозную матрицу](requirements-traceability-f0.md). Если F0 Gate не одобрен, не создавать production code и не сливать Draft PR.

## Как работать с агентами
AGENTS.md содержит правила проекта; никаких пушей в main без PR; отсутствие самовольного выбора стека/изменения ADR; не писать production code до явной команды пользователя о старте разработки.

## Definition of Done — production UI (ACCEPTED owner direction 2026-11-30)

RC9.4 parity is mandatory for user-facing screens. Apply [production acceptance](../design/rc9.4/PRODUCTION_ACCEPTANCE.md): matched reference/actual screenshots of real runtime, states and responsive checks, API/DB and permission evidence, exact-head CI, independent review. Functional-only or fixture-only success is not screen Done. Visual deviations require explicit owner approval; partial integration PRs must declare remaining work. Existing phase/security gates remain unchanged.
