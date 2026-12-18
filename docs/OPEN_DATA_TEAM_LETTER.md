# Письмо команде NYC Open Data (черновик для владельца)

Куда: форма https://www.nyc.gov/opendata/contact-us (адрес электронной почты на странице не найден). Отправляет владелец от своего имени; ответ сохранить и записать в `docs/SOURCE_TERMS_TO_VERIFY.md`, «Решения владельца».

Subject: Question about commercial use and caching of NYC Open Data datasets (RentInside)

Hello NYC Open Data team,

I am building RentInside, an independent website that helps New York City renters learn about apartment buildings. It shows information from official open datasets (for example HPD, DOB, 311, DOHMH, NYPD complaint data, PLUTO and the Facilities Database, all from data.cityofnewyork.us) next to reviews from verified residents. The site is commercial or may become so, and it reads the data through the public SODA API from a server.

Your FAQ says "There are no restrictions on the use of Open Data." Before we launch, could you please confirm the following in writing?

1. Commercial use: may a commercial website use these datasets and publish information derived from them?
2. Storage and caching: may we keep short-lived copies of query results on our server (for example 12 hours to 30 days), and keep derived aggregates (counts by category and year, without names, addresses or complaint text) in a database?
3. Publication: may we publish such aggregates and nearby-facility lists on our public pages, each with the name of the source agency and the dataset?
4. Attribution: is any specific attribution text or link required beyond naming the agency and the dataset?
5. Automated access: are there rules for server-side API use, such as a limit per application token, that we should follow? We plan to use a free Socrata App Token and keep our request rate low.
6. Are there datasets on the list above that carry additional terms, or that you advise us not to cache?

Our pages will say that the data come from the city, may be incomplete or out of date, and are not an official determination.

Thank you very much for your help.

Kind regards,
[Name]
RentInside
[Contact e-mail]
