# СкороХод — информационная система курьерской службы

Учебный проект по дисциплине «Проектирование информационных систем»:
полноценный прототип ИС доставки — от схемы базы данных до мобильного клиента курьера.

**Стек:** Node.js 20, Express 4, PostgreSQL 16, ванильный JavaScript (без сборки),
Leaflet + OpenStreetMap, OSRM, PWA.

## Что внутри

| Каталог | Содержимое |
|---|---|
| `db/` | SQL-скрипты развёртывания базы `skorokhod` (PostgreSQL 16+) |
| `app/server/` | REST API на Node.js + Express + pg |
| `app/web/` | Адаптивный веб-кабинет клиента и оператора |
| `app/mobile/` | Мобильный клиент курьера (PWA) |
| `app/api/openapi.yaml` | Спецификация REST API (OpenAPI 3.0.3) |
| `app/test/` | Автоматические тесты API (`node:test`) |
| `deploy/` | Скрипты развёртывания на VPS, nginx, systemd |
| `docs/` | Пояснительная записка, ERD, скриншоты, генераторы документации |

## База данных

42 таблицы, 12 представлений, 24 триггера, 500+ ограничений. Используются расширения
`btree_gist`, `pgcrypto`, `unaccent`, row-level security, триггеры аудита,
хеширование паролей bcrypt (`crypt(pwd, gen_salt('bf', 10))`).

```bat
set PGPASSWORD=postgres
psql -U postgres -h localhost -d postgres -c "CREATE DATABASE skorokhod ENCODING 'UTF8';"
cd db
psql -U postgres -h localhost -d skorokhod -f main.sql
```

## Запуск прототипа

```bat
cd app
npm install
set PGPASSWORD=postgres
node server/index.js
```

- Веб-кабинет: http://localhost:3000/web/
- Мобильный клиент курьера: http://localhost:3000/m/
- API: http://localhost:3000/api/v1
- Health-check: http://localhost:3000/api/v1/health

## Возможности

- **Заказ и подбор курьера** — сервер подбирает курьера на линии с учётом транспорта,
  веса, габаритов и радиуса; экспресс вне очереди; оффер курьеру живёт 20 секунд.
- **Живой трекинг** — GPS с мобильного клиента раз в 30 секунд, позиции курьеров
  на доске, ETA в личном кабинете клиента, обновление раз в 15 секунд.
- **Маршруты** — через OSRM, при недоступности сети — прямая линия по координатам.
- **Пять ролей** — admin, operator, dispatcher, courier, client, с RBAC и изоляцией данных.
- **Уведомления** — о смене статуса заказа, сохранённые адреса клиента.
- **PWA** — мобильный клиент ставится на главный экран и работает офлайн (service worker).

## Тестирование

```bat
cd app
npm test

cd ..\db
psql -U postgres -h localhost -d skorokhod -f _integrity_tests.sql
psql -U postgres -h localhost -d skorokhod -f 14_checks_stage2.sql
```

- `app/test/api.test.js` — 26 тестов: аутентификация, RBAC, изоляция клиента и курьера,
  SQL-инъекции, калькулятор стоимости, настройки, аудит, офферы, админка, полный
  курьерский сценарий с POD и COD;
- `db/_integrity_tests.sql` — 14 сценариев нарушения целостности;
- `db/14_checks_stage2.sql` — полный цикл заявки, смена курьера со сверкой COD,
  претензия, импорт, RLS.

## Демонстрационные учётные записи

| Логин | Пароль | Роль |
|---|---|---|
| admin | admin123 | admin |
| operator1, operator2 | operator123 | operator |
| dispatcher1 | dispatcher123 | dispatcher |
| courier1 … courier3 | courier123 | courier |
| client1 | client123 | client |

## Развёртывание

Инструкция по VPS, nginx, HTTPS и systemd — в [`deploy/README.md`](deploy/README.md).
Скрипт обновления DuckDNS читает домен, токен и IP из `deploy/.env`
(шаблон — [`deploy/.env.example`](deploy/.env.example)).
