# Ребрендинг RentTruth → RentInside

Дата: 2026-12-18. Новый бренд — **RentInside**, домен — **rentinside.nyc**, специализация — New York City.

## Что изменено

- **Интерфейс и заголовки страниц** (`src/app/**`): шапка, подвал, `title` всех страниц, тексты кнопок и пояснений, панель администрирования.
- **Метаданные корневого макета** (`src/app/layout.tsx`): название, `applicationName`, Open Graph (`siteName`, `type`, `locale`, `title`, `description`).
- **Письма** (`src/lib/server/auth-mail.ts`): темы и тексты писем подтверждения и сброса пароля. Имя отправителя задаётся `RENTTRUTH_SMTP_FROM_NAME`; в `.env.example` образец изменён на `RentInside`.
- **Авторизация** (`src/lib/server/auth.ts`): `appName` Better Auth, издатель TOTP (`issuer`), текст ошибки. Издатель попадает только в `otpauth://` при новой настройке; уже подключённые аутентификаторы продолжают работать (код TOTP от названия не зависит), в приложении пользователя прежняя подпись сохранится.
- **Юридические документы** (`docs/legal/drafts/*`, `LEGAL_REVIEW_PACKAGE.md`): название сервиса. Юридическое лицо и адрес по-прежнему в плейсхолдерах.
- **Проектная документация** (`docs/*.md`), письмо команде Open Data, руководство по токену Socrata (название приложения «RentInside server»).
- **nginx** (`ops/nginx/renttruth.conf`): `server_name` → `rentinside.nyc` (шаблон, на сервер не применялся).
- **Тесты**: ожидаемые строки интерфейса обновлены (`auth-postgres`, `public-building-feedback`, `ui-acceptance-browser`).

## Проверка SEO

В проекте **нет** `sitemap`, `robots.txt`, `<link rel="canonical">`, JSON-LD и `metadataBase`; по ним нечего было переименовывать. Единственная индексная директива — `X-Robots-Tag: noindex, nofollow` для `/account` и `/admin` (`next.config.ts`), она корректна. Каноничный origin приложения — `BETTER_AUTH_URL`; для продакшена должен быть `https://rentinside.nyc` (переменную задаёт оператор, в репозитории её значения нет).

Рекомендуется отдельной задачей перед публичным запуском: `app/robots.ts`, `app/sitemap.ts` (только опубликованные здания), `metadataBase` из `BETTER_AUTH_URL`, `alternates.canonical` на страницах зданий, Open Graph-изображение, JSON-LD `WebSite`/`Organization`. Это новая функциональность и решение об индексации, поэтому здесь не добавлялось. Также нужно решить судьбу `www.rentinside.nyc` (редирект) и дописать в письмо/юридические документы адрес сайта.

## Графика, требующая замены (логотип не менялся)

| Элемент | Где | Что это |
|---|---|---|
| Знак в шапке | `src/app/account-navigation.tsx` (inline SVG, дом в зелёном квадрате) | Рядом с текстовым названием |
| Фавикон | `src/app/icon.svg` | Тот же знак 36×36 |
| Декоративный знак | `src/app/page.tsx:18` (inline SVG иконки) | Проверить: набор иконок, не логотип |
| Open Graph-изображение | отсутствует | Создать (1200×630) |
| Apple touch icon, `manifest` иконки 192/512 | отсутствуют | Создать |
| Письма | только текст | Логотипа в письмах нет; при появлении нужен хостинг картинки |
| Фото на главной | `public/nyc-brownstones.webp` | Без бренда; менять не требуется |
| Шаблонные файлы create-next-app | `public/file.svg`, `globe.svg`, `next.svg`, `vercel.svg`, `window.svg` | Не используются в `src`; можно удалить |
| Скриншоты аудита | `.building-import/ui-*` (вне git) | Содержат «RentTruth» в заголовках; архивные |

## Сохранённые упоминания RentTruth и причины

| Что | Где | Причина |
|---|---|---|
| Репозиторий, `package.json` `name`, `package-lock.json` | корень | Запрещено переименовывать |
| База, роли PostgreSQL (`renttruth_*`) | `.env.example`, миграции, тесты, docs | Запрещено; миграции неизменяемы |
| Переменные окружения `RENTTRUTH_*` | `src/lib/**`, scripts, `.env.example`, docs | Запрещено; изменение сломало бы развёрнутые конфигурации |
| `ops/nginx/renttruth.conf`, пути `/etc/ssl/renttruth`, `renttruth.access.log` | ops | Серверные директории и имена файлов |
| `~/renttruth-backups`, `~/renttruth-publication`, `~/.renttruth-operator.env`, `PGAPPNAME=renttruth-apply-publication` | `scripts/ops/*`, `docs/CATALOG_PUBLICATION.md` | Серверные пути и внутренние идентификаторы |
| Сообщение «does not look like a RentTruth catalog backup» и комментарий в `verify-backup-restore.sh` | `scripts/ops/verify-backup-restore.sh` | Операторский скрипт, не публичный; не менялся |
| Контекст шифрования `"RentTruth evidence v1:"` | `src/lib/server/evidence-files.ts:136` | **Нельзя менять:** это AAD шифрования; смена сделает уже сохранённые доказательства нечитаемыми |
| HKDF/HMAC-метки `renttruth-auth-v1`, `renttruth-key-cache`; advisory-блокировки `renttruth.auth.*` | `auth-keys.ts`, `auth-account.ts` | Криптографические и внутренние идентификаторы; смена инвалидирует производные ключи и токены |
| `renttruth-session-changed`, `__renttruthCityData`, `__renttruthPostgresPool`, `blocked-by-renttruth` | `src/**` | Внутренние имена события, глобальных переменных и заглушки URL, пользователю не видны |
| Тестовые домены `renttruth.example`, `renttruth.test` | `tests/*` | Фикстуры, не публичные; имена не влияют на результат |
| «RentTruth» в `tests/migration-migrator.test.mjs` | тест | Относится к именам ролей БД |
| `.building-import/**` | вне git | Архивные артефакты прошлых аудитов |

## Отдельные будущие задачи (не реализованы)

1. **Новый логотип** RentInside: знак и вариант с названием для шапки, подвала и документов.
2. **Favicon и apple-touch-icon**: заменить `src/app/icon.svg`, добавить `apple-icon` и иконки манифеста 192/512.
3. **Open Graph image** (1200×630), общий и, при необходимости, для страниц зданий.
4. **Стратегия индексации более миллиона страниц зданий**: какие страницы допускаются в индекс (только опубликованные и с достаточным содержанием), шардирование sitemap, бюджет обхода и нагрузка на базу и кэш, поведение для неопубликованных зданий (`noindex`/404), каноничные адреса одного здания (BIN и адресные варианты).
5. **sitemap, robots.txt, canonical, metadataBase и JSON-LD**: `app/robots.ts`, индекс sitemap по частям, `alternates.canonical`, `metadataBase` из `BETTER_AUTH_URL`, JSON-LD `WebSite`/`Organization`. Сюда же: редирект `www.rentinside.nyc` (в nginx сейчас только `rentinside.nyc`).

## Состояние юридических документов

Все четыре текста в `docs/legal/drafts/` по-прежнему помечены «DRAFT — NOT APPROVED FOR PUBLICATION», плейсхолдеры юрлица, адреса и почты не заполнялись, в приложении на них нет ссылок.
