# AgroSat

Внутренняя система Бухоро Агрокластера: по снимкам Sentinel-2 замечать проблемы на полях,
доводить сигнал до агронома, фиксировать осмотр и меры. Суть, состояние и план — в
[`HANDOFF.md`](HANDOFF.md); обоснование решений — в [`docs/AUDIT_2026-11-21.md`](docs/AUDIT_2026-11-21.md).

Стек: FastAPI + SQLAlchemy + PostgreSQL 16 / PostGIS, React + Vite + MapLibre, отдельный
процесс сбора спутниковых данных по расписанию. Продакшен — один сервер Windows
(Планировщик Windows, доступ через Cloudflare-туннель).

## Запустить у себя (проверено на Linux)

Нужны: Python 3.13+, Node 22+, PostgreSQL 16 с PostGIS (пакет `postgresql-16-postgis-3`).

1. **База.** Создайте пустую базу (имя для тестов должно начинаться с `agrosat_h0a`, например
   `agrosat_h0a_local`) и пользователя.
2. **Настройки.** Backend читает переменные окружения и файл `backend/.env` (образца нет —
   создайте сами). Обязательные:
   - `DATABASE_URL=postgresql://пользователь:пароль@localhost:5432/имя_базы`
   - `SECRET_KEY=` любая длинная случайная строка (≥ 32 символа; пустая или «dev»-значение
     приложение не запустит)
   - `AGROSAT_BOOTSTRAP_ADMIN_PASSWORD=` пароль первого администратора (≥ 16 символов,
     заглавные, строчные, цифры и спецсимвол) — нужен только при первом заполнении
3. **Backend.**
   ```bash
   cd backend
   pip install -r requirements-dev.txt
   python -m alembic upgrade head          # создаёт все таблицы (ревизии 0001 → 0016)
   python scripts/seed_data.py             # справочник культур, ДЕМО-предприятия и ДЕМО-поля, админ admin@agrosat.uz
   python -m uvicorn main:app --port 8000
   ```
   Документация API: <http://localhost:8000/api/docs> (сейчас открыта всегда, в том числе в
   продакшене — известный дефект, закроется отдельной задачей).
4. **Frontend.**
   ```bash
   cd frontend
   npm ci
   npm run dev          # http://localhost:5173, запросы /api идут на localhost:8000
   npm run build        # продакшен-сборка
   ```
   Вход: `admin@agrosat.uz` и пароль из шага 2. Удалите `AGROSAT_BOOTSTRAP_ADMIN_PASSWORD`
   из окружения после первого входа.

Реальные спутниковые данные нужны только сборщику (`backend/scripts/run_ndvi_collection_cycle.py`,
ключи CDSE/Sentinel Hub — через переменные окружения на сервере, не в репозитории). Без ключей
приложение запускается и работает на уже загруженных данных; **тестовых (mock) данных в базу
система не пишет** — запись заблокирована намеренно.

## Тесты

```bash
cd backend
SECRET_KEY=любая-длинная-случайная-строка python -m pytest tests -q
```

- Тесты на настоящей базе пропускаются, пока не задан `AGROSAT_TEST_DATABASE_URL`
  (та же пустая база `agrosat_h0a_*`, после `alembic upgrade head`).
- Несколько тестов рассчитаны на Windows (пути и блокировки) и на Linux падают — их
  судья CI. Сейчас это 6 тестов.
- Фронтенд: `cd frontend && npm run test:contracts && npm run build`.

CI (GitHub Actions) запускается на каждую ветку `task/**` и обязателен перед слиянием в `main`.

## Устройство

```
backend/
  api/        REST-эндпоинты (FastAPI), роли: admin, manager, agronomist, viewer
  models/     модели SQLAlchemy/PostGIS
  services/   расчёт индексов, алерты, очередь «Внимание», PDF
  scripts/    сбор данных, импорт KML, управление учётками
  alembic/    миграции базы (одна ревизия на изменение схемы)
frontend/     React-интерфейс
ops/          выкатка и запуск на сервере Windows
docs/         аудит; архив старых задач — docs/archive/tasks/
```

## Правила работы

См. [`CLAUDE.md`](CLAUDE.md): одно изменение — один коммит `TASK_XXX`, готово = запущено своими
руками, миграции на продакшен накатывает человек, секреты не попадают в репозиторий.
