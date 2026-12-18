# Socrata App Token: инструкция владельцу

Аккаунт и токен создаёт только владелец. Токен никогда не отправляется в чат, не пишется в Git, документы, логи, клиентский код и публичные ответы. Проект ничего не регистрирует сам.

## Что известно из официальной документации (https://dev.socrata.com/docs/app-tokens.html, прочитано 2026-12-16)

- «You can obtain an application token by registering for one in your Socrata profile.»
- Без токена: «requests that aren't using an application token come from a shared pool via IP address»; «a much lower throttling limit». Чисел нет.
- С токеном: «Currently we do not throttle API requests that are using an application token, unless those requests are determined to be abusive or malicious»; «We reserve the right to change these throttling limits with notice». Ответ при троттлинге: HTTP 429.
- Передача: заголовок `X-App-Token` (предпочтительный способ), только по HTTPS. «If your application token is duplicated by another developer, their requests will count against your quota.»
- Токен приложения не является паролем, но его нужно хранить в тайне: чужое использование расходует вашу квоту.

## Три портала, три токена (реализовано на этапе 8.3)

Проверено 2026-12-16 выдуманным токеном: все три портала отвечают **403 `Invalid app_token specified`** (без токена 200). Документация не говорит, действует ли токен одного портала на другом, поэтому код хранит токены раздельно и **отправляет каждый только на свой портал**. Портал без токена работает без него.

| Портал | Переменная (только сервер) | Вход / создание токена |
|---|---|---|
| data.cityofnewyork.us (NYC Open Data) | `SOCRATA_NYC_APP_TOKEN` | https://data.cityofnewyork.us/signup, затем https://data.cityofnewyork.us/profile/edit/developer_settings (без входа перенаправляет на https://data.cityofnewyork.us/login) |
| data.ny.gov (Open NY) | `SOCRATA_OPEN_NY_APP_TOKEN` | https://data.ny.gov/signup, затем https://data.ny.gov/profile/edit/developer_settings |
| health.data.ny.gov (Health Data NY) | `SOCRATA_HEALTH_NY_APP_TOKEN` | https://health.data.ny.gov/signup, затем https://health.data.ny.gov/profile/edit/developer_settings |

Возможно, учётная запись Socrata одна на все порталы, но токен всё равно создаётся на каждом, где вы входите. Если один портал не принимает вход или токен, оставьте его переменную пустой: он продолжит работать без токена.

## Шаги

Подписи в интерфейсе без входа проверить нельзя (страницы строятся в браузере; статья поддержки Socrata https://support.socrata.com/hc/en-us/articles/210138558-Generating-an-App-Token отвечает 403 автоматическому чтению). Ориентируйтесь на смысл.

1. Откройте адрес регистрации портала из таблицы (поля: имя, e-mail, пароль), подтвердите e-mail по письму.
2. Войдите, откройте профиль (имя вверху справа), «Edit Profile», раздел «Developer Settings» (прямая ссылка в таблице).
3. «Create New App Token». Поля: название приложения (например `RentInside server`), описание («server-side reads of open datasets»), организация/адрес сайта, если спрашивает (можно оставить пустым, если необязательно). OAuth и секретные ключи нам не нужны.
4. Скопируйте только значение **App Token** (латинские буквы и цифры). Секретный ключ, если он показан, не копируйте.
5. Добавьте в локальный `.env` по одной строке на портал, без кавычек и пробелов (название переменной из таблицы):
   `SOCRATA_NYC_APP_TOKEN=значение`
   Файлы `.env*` исключены из Git (`.gitignore`: `.env*`, кроме `.env.example`); в `.env.example` значения остаются пустыми. Перед коммитом: `git status` не показывает `.env`.
   Значение должно состоять из 10–64 латинских букв и цифр: иначе оно отбрасывается, в журнале появляется строка «City data token variable ignored» с **именем** переменной (значение не пишется), портал работает без токена.
6. Старая переменная `RENTTRUTH_SOCRATA_APP_TOKEN` больше не читается (при наличии в журнале то же предупреждение): единый токен мог бы уйти на чужой портал.
7. Проверка (значение не публиковать; подставьте переменную из своего окружения):
   `curl -s -o /dev/null -w "%{http_code}\n" -H "X-App-Token: $SOCRATA_OPEN_NY_APP_TOKEN" 'https://data.ny.gov/resource/9a8c-vfzj.json?$limit=1'`
   200 значит токен принят. 403 значит токен недействителен для этого портала: оставьте переменную пустой или создайте токен на этом портале. Аналогично для NYC (`https://data.cityofnewyork.us/resource/kj4p-ruqc.json?$limit=1`) и Health (`https://health.data.ny.gov/resource/vn5v-hh5r.json?$limit=1`).
8. В чат сообщайте только результат («NYC 200, Open NY 403, Health 200»), не значения.
9. Продакшен: переменные задаются в секретах сервера (окружение процесса или файл с правами только для сервисного пользователя), не в образе и не в репозитории.

## Что делает приложение при ошибке токена

Недействительный токен одного портала даёт 403: шлюз считает это ошибкой настройки (`configuration`), **не повторяет** запрос, блоки этого портала отвечают «недоступно» (не «пусто»), в журнале строка «City data source failure» с источником, `kind: configuration`, `httpStatus: 403`. Счётчик ошибок и пауза у каждого портала свои, остальные порталы не затронуты. После пяти подряд ошибок источник на минуту отключается. Тесты: `tests/stage8.test.mjs`.

## Полезные ссылки

- Условия Open NY: https://data.ny.gov/download/77gx-ii52/application/pdf (юридический контакт в документе: opendata@its.ny.gov); Health Data NY: те же условия плюс «Data Policy» http://www.health.ny.gov/about/data_use.htm, обратная связь портала opendatanydoh@health.ny.gov.
- Обращение в команду NYC Open Data: форма https://www.nyc.gov/opendata/contact-us ; текст письма на английском: `docs/OPEN_DATA_TEAM_LETTER.md`.
- Документация токенов: https://dev.socrata.com/docs/app-tokens.html

## Как токен защищён в коде (проверено 2026-12-16)

- Читаются только на сервере (`readCityDataConfig`, `runtime.ts` с `server-only`), токен выбирается по хосту запроса и добавляется заголовком `X-App-Token` в `querySocrata` только если хост адреса совпал с хостом токена; в адрес запроса не попадает. Шлюз запрещает редиректы (`redirect: "error"`), поэтому токен не уйдёт на чужой адрес.
- FEMA получает только `Accept`, токена не получает.
- В логах и ответах токена нет: тесты `the token and cache URL stay server-side` и проверки `doesNotMatch(... test-secret-token ...)`; ошибки шлюза не содержат адресов и заголовков. Ключ общего ответа шлюза (адрес запроса) токена не содержит.
- Токены не передаются клиентскому JavaScript: переменные без префикса `NEXT_PUBLIC_` (тест проверяет клиентские файлы и `.env.example`).
- Повторить после подключения: открыть исходный код страницы и `/_next/static` (поиск значения токена не должен ничего найти), посмотреть журнал приложения за время нагрузки.

## Пока не делается

Реальные токены не подключены, лимиты и бюджет шлюза не меняются. После подключения: нагрузочные испытания по плану в `docs/CACHE_POLICY_PROPOSAL.md`, затем отдельное решение о минутном бюджете.
