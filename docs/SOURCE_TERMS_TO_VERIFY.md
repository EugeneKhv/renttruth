# Условия использования источников (этап 8.3)

Проверено 2026-12-16 непосредственно по официальным документам: страницы читались скриптом (`fetch`, без подмены браузера), PDF скачан и переведён в текст `pdftotext`. Пересказы субагентов не использовались. Если страница не читалась автоматически, это сказано отдельно. Цитаты дословные. «Не указано» не означает «разрешено». Это не юридическое заключение: окончательное решение за владельцем.

## 1. Open NY (data.ny.gov) и Health Data NY (health.data.ny.gov)

Документ: «OPEN-NY Terms of Use», PDF https://data.ny.gov/download/77gx-ii52/application/pdf (скачан 2026-12-16, 2966 слов, «LAST MODIFIED: March 8, 2013»). Страница набора: https://data.ny.gov/dataset/OPEN-NY-Terms-Of-Use/77gx-ii52. Подвал health.data.ny.gov («Terms of Service») ведёт на тот же PDF.

| Вопрос | Положение документа | Вывод |
|---|---|---|
| Коммерческое использование | «Then use our government information however you wish, in private sector projects or in government collaborations, to generate useful apps…» ; «So long as you are not doing anything malicious with NYS data, you may use it as you wish, subject to no other requirements.» | Разрешено |
| Атрибуция | «The OPEN NY Terms of Service do not contain restrictions requiring members of the public to use attribution, to re-post the license terms with any re-uses of the data, to impose share-alike or technical restrictions, nor require the public to obtain pre-approval before re-use of the data.» | Не требуется (мы всё равно указываем источник в блоке) |
| Копирование, локальное хранение | «You are welcome to freely download and use this Content as long as you abide by these Terms of Use»; «The State grants you a non-exclusive, revocable license to use the Content contained on this website in a manner consistent with the Terms of Use.» Запрета на хранение копий нет; кэш прямо не назван | Хранение копий согласуется с «freely download and use»; прямого упоминания кэша нет |
| Публикация производных данных, агрегатов | «…you will not reproduce, modify, adapt, prepare derivative works based on, perform, display, publish, distribute, transmit, broadcast, sell, license or otherwise exploit OPEN-NY Content in a manner inconsistent with the Terms of Use.» То есть производные работы допустимы, если не нарушают сами условия (законное использование) | Допустимо |
| Условие законности | «you warrant to the State that you will not use this website or its Content for purposes that are unlawful or prohibited by these Terms of Use» | Соблюдать |
| Условия конкретных наборов | «Other terms may apply generally to the OPEN-NY website, such as its Privacy Policy, or may be imposed specifically on specific Content.» | Проверять набор. Метаданные Socrata четырёх наборов Open NY и набора Health Data NY (`/api/views/<id>.json`, 2026-12-16): поле `license` пусто, атрибуция = ведомство, ограничений в описании нет. У `vn5v-hh5r` есть оговорка точности: «does not guarantee or warrant that the information in this dataset is complete, accurate or up-to-date» |
| Автоматический доступ | В разделе «Public Participation» (форумы и загрузка материалов пользователями): «You must not create accounts with OPEN-NY or access the site through unauthorized means, including but not limited to, by using an automated device, script, bot, spider, crawler or scraper.» Условие стоит среди правил модуля участия; про API данных отдельных правил нет | Неоднозначно: читаем как относящееся к модулю участия и к созданию учётных записей, не к API данных. Остаётся вопрос к ITS Counsel (контакт в документе: opendata@its.ny.gov) |
| Отзыв | «The State reserves the right to modify, discontinue or remove any Content on OPEN-NY or terminate your access to OPEN-NY for any reason, without notice, at any time, and without liability to you.» Лицензия отзывная; «The State may modify these Terms of Use at any time and without notice» | Нельзя строить продукт на гарантии доступности; пересматривать условия периодически |
| Отказ от гарантий | «the State does not assume legal liability or responsibility for the accuracy, timeliness, completeness, or quality of the Content» | Оставить оговорки о неполноте в блоках |
| Запрещено | Печать и графика штата: «the State Seal and all page headers, custom graphics, button icons and scripts … may not be copied, imitated or used» | Не использовать герб и оформление портала |
| Персональные данные | «Content published on OPEN-NY has been vetted by the government agencies supplying the Content in order to reasonably ensure that information protected from disclosure by law is not released therein.» | Агентство отвечает за проверку; вопросы к нему |

Не прочитано: «Data Policy» Минздрава https://www.health.ny.gov/about/data_use.htm: сервер отвечает 403 автоматическому запросу (проверено 2026-12-16), обходить блокировку не стали. Владельцу прочитать её в браузере.

## 2. NYC Open Data (data.cityofnewyork.us)

Прочитано 2026-12-16:
- FAQ https://www.nyc.gov/opendata/get-started/FAQs : «Are there restrictions on how I can use Open Data? Open Data belongs to all New Yorkers. There are no restrictions on the use of Open Data.»; «The NYC Open Data team is committed to making aggregated City data available for anyone to access online. We cannot accommodate requests to perform individual look-ups or queries for single data points or records available in an Open Data dataset.»; «Some public datasets include individual names and phone numbers.» (со ссылкой на Committee on Open Government).
- Общие условия https://www.nyc.gov/main/terms-of-use (редирект с /home/terms-of-use.page): «All other design, information, text, graphics, images, pages, interfaces, links, software, and other items and materials contained in or displayed on NYC.gov, and the selection and arrangements thereof, are the property of the City of New York. All rights are reserved.»; «The City reserves the right to revise and otherwise change these Terms at any time and without notice.» Эти условия относятся к сайту NYC.gov, про открытые наборы данных, коммерческое использование, кэш и автоматический доступ в них слов нет.
- Метаданные 25 наборов NYC, используемых блоками (`https://data.cityofnewyork.us/api/views/<id>.json`, 2026-12-16): поле `license` пусто у всех 25; поле атрибуции — ведомство (у `qnem-b8re` пусто). Ограничительных оговорок в описаниях нет.

Вывод: единственное прямое заявление об использовании — «no restrictions»; лицензий на наборах нет; формулировки про кэш, коммерческое использование и атрибуцию отсутствуют. «All rights are reserved» относится к сайту, а не к наборам, но с FAQ формально не согласовано. Остаётся неясным: условия платформы Socrata/Tyler для порталов и отдельное письменное подтверждение. Рекомендация: письмо в команду Open Data (контакт на странице FAQ) с вопросом о коммерческом использовании, хранении производных агрегатов и автоматическом доступе по API; ответ сохранить.

## 3. FEMA NFHL

Прочитано 2026-12-16:
- https://www.fema.gov/flood-maps/national-flood-hazard-layer («Last updated April 3, 2025»): «The NFHL Database and NFHL GIS Services can be used in maps or application that combine the NFHL flood hazard data with basemaps and other reference data from other sources. However, to use the effective NFHL data for official purposes, you are responsible for making sure base map data meet FEMA's accuracy standards and the locations depicted are interpreted properly.»; «Technical GIS users can also utilize a series of dedicated GIS web services that allow the NFHL database to be incorporated into websites and GIS applications.»; MSC: «you can download the NFHL data for a County or State in a GIS file format».
- Сервис https://hazards.fema.gov/arcgis/rest/services/public/NFHL/MapServer?f=pjson : `copyrightText` пусто, `maxRecordCount` 2000, `capabilities` Map,Query,Data. Условий, лимитов, SLA нет.
- Не прочитано: руководство NFHL GIS Services User Guide https://hazards.fema.gov/femaportal/wps/portal/NFHLWMS (503), страница статуса, MSC (502 на 8.1).

Вывод: использование NFHL в приложениях прямо предусмотрено; лицензии, коммерческого использования, кэша, атрибуции, лимитов и SLA в прочитанном нет. Условия OpenFEMA API (https://www.fema.gov/about/openfema/terms-conditions) относятся к другому API. Кэш `flood-zone` остаётся выключенным до решения владельца; блок уже честно сообщает о недоступности и о неполноте.

## 4. Что владельцу сделать

1. Открыть в браузере и прочитать: PDF Open NY (выписки выше), Data Policy Минздрава.
2. Решить и записать ниже: считать ли Open NY подтверждённым для кэша четырёх проверенных наборов; Health Data NY (после чтения Data Policy); NYC Open Data (желательно с письмом команды Open Data); FEMA.
3. Решение влияет только на конфигурацию кэша (`RENTTRUTH_CITY_CACHE_UNVERIFIED_SOURCES`, `dataset-reviews.ts`); в код отметка `confirmed` не возвращается без записи ниже.

## Решения владельца

2026-12-15, NYC Open Data: агрегаты `hpd-violations` и `hpd-complaints` разрешено хранить (`hpd-aggregates-2026-12-15`). **Временное решение владельца до окончательной проверки условий** (письмо команде Open Data: `docs/OPEN_DATA_TEAM_LETTER.md`). Других решений пока нет.

Формат строки: дата, источник, что прочитано (ссылка, дата), решение (кэш разрешён / запрещён), кто решил.
