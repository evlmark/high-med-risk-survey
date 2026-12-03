# Анкеты KYB для бизнес-клиентов (Plata Negocios)

Веб-сервис, через который бизнес-клиенты Banco Plata заполняют дополнительные анкеты для KYB / EDD, а сотрудники комплаенса их просматривают в админке.

- Анкеты на **испанском и английском**, клиент переключает язык в шапке.
- Ответы и загруженные документы хранятся в **PostgreSQL**.
- Админка показывает все заявки, ищет по ним, отдаёт документы, PDF и CSV.

Стек: **Node.js (Express 4) + PostgreSQL**. Фронтенд — обычные HTML/CSS/JS без сборки и фреймворков. Сейчас сервис работает на Railway: https://survey-empresa.up.railway.app

---

## Анкеты

Каждая анкета — отдельная страница. Клиенту отправляют прямую ссылку на нужную. Главной страницы нет, `/` отдаёт 404.

| Страница | `survey_type` | Для кого | Документы |
|---|---|---|---|
| `/medium.html` | `medium` | Клиенты со средним риском (Medium Risk) | По каждому UBO: подтверждение адреса, подтверждение источника средств, CSF |
| `/high.html` | `high` | Клиенты с высоким риском (High Risk): дополнительно директора, совет, акционеры | По каждому UBO: адрес и источник средств; удостоверения директоров и членов совета |
| `/new-company.html` | `new_company` | Компания зарегистрирована **меньше 3 месяцев** назад | 3 документа: подтверждение регистрации, opinión de cumplimiento, программа комплаенса |
| `/existing-company.html` | `existing_company` | Компания зарегистрирована **больше 3 месяцев** назад | Те же 3 документа |
| `/basic-edd.html` | `basic_edd` | **Basic EDD**, от $250 000 до $1 000 000 | Нет. Только ответы: доля наличных, средний чек, каналы продаж, клиенты, поставщики, международные переводы, страны, сезонность, UBO |
| `/advanced-edd.html` | `advanced_edd` | **Advanced EDD**, от $1 000 000 до $10 000 000 | Лицензии, регистрация в Padrón de Actividades Vulnerables и avisos, годовая декларация (или помесячные, если компания новая), минимум 3 фото операции |
| `/full-edd.html` | `full_edd` | **Basic + Advanced EDD** в одной анкете | Как в Advanced EDD |

Во всех анкетах есть ФИО представителя и название компании, декларация «bajo protesta», декларация об отсутствии PEP и подпись от руки (canvas → PNG). После отправки клиент попадает на `success.html`.

Вопросы EDD-анкет взяты из файла `PYME SCHEME.xlsx` (лист EDD).

---

## Админка — `/admin.html`

Вход в два шага: корпоративный Google-аккаунт (Workspace-домены из `ALLOWED_EMAIL_DOMAINS`, по умолчанию `dif.tech` и `bancoplata.mx`) и общий пароль из `ADMIN_PASSWORD`. Сервер сам проверяет Google ID-токен через Google. Личный Gmail не пройдёт, и аккаунт, зарегистрированный в Google на корпоративный адрес без Workspace, тоже. Сессия — подписанная cookie на 12 часов, в ней записан email админа. Email виден в шапке админки и пишется в лог сервера при каждом входе.

Google-кнопка работает через OAuth-клиент `GOOGLE_CLIENT_ID`. В Google Cloud Console у этого клиента в **Authorized JavaScript origins** должен быть адрес сайта (`https://survey-empresa.up.railway.app`, для локального запуска — `http://localhost:3333`). Иначе Google покажет `origin_mismatch`.

- **Список заявок** с фильтром по типу анкеты.
- **Поиск** по ФИО, email, названию компании и **по всему тексту ответов**: поставщикам, клиентам, UBO, описанию бизнеса и т. д.
- **Карточка заявки:**
  - ответы под теми же номерами, что видел клиент;
  - документы для скачивания, фото превью;
  - подпись;
  - подсветка, если один и тот же файл загружен в несколько вопросов.
- **Флажок «Documents attached to the company's case».** Сотрудник отмечает, что перенёс документы в дело компании во внутренней системе.
- **PDF** по любой заявке и **CSV-выгрузка** списка, с учётом фильтра.
- **Плашка «A new version… Reload»**, если вкладка админки открыта со старой версией после деплоя.

---

## Версия в Google Forms — `google-forms/`

Basic EDD, Advanced EDD и объединённая анкета Basic + Advanced EDD (как `full-edd.html`: вопросы 1–11 из Basic, документы 12–15, декларации 16–17) перенесены в Google Forms: по форме на ES и на EN. Ответы обеих форм анкеты собираются в одну Google-таблицу, на вкладки ES и EN.

- `build.js` берёт тексты из `public/i18n.js` и `public/countries.js` и собирает `CreateEddForms.gs`, Apps Script, который создаёт формы.
- `builder.gs` — код создания форм.
- **Как пересоздать.** Инструкция в начале `builder.gs`. После генерации каждую форму с загрузкой файлов (Advanced EDD и Basic + Advanced EDD) нужно один раз открыть вручную:
  - нажать «Restore», чтобы восстановить папку для загрузок;
  - поднять общий лимит файлов до 10 ГБ;
  - после смены лимита окно «Missing File Upload folders» часто появляется снова: ещё раз нажать «Restore» и перезагрузить редактор. Если окно вернулось, форма закрыта для клиентов.

Чем формы отличаются от веб-версии:

- **Для загрузки файлов (Advanced EDD, Basic + Advanced EDD) клиент должен войти в Google-аккаунт.** Google показывает форме его имя и email.
- **Подпись** — ФИО текстом, а не рисунок.
- **Страны** выбираются из длинного списка, поиска нет.
- **UBO** — не больше 4.
- **«Минимум 3 фото»** указано в подсказке, но не проверяется.
- **Список поставщиков фиксированный:** 3 строки, первая обязательна.

---

## Структура репозитория

```
server.js            Express: статика, API анкет и админки, лимиты, заголовки безопасности
db.js                Пул PostgreSQL и создание схемы при старте (CREATE TABLE IF NOT EXISTS)
auth.js              Вход в админку: проверка пароля, подписанная HMAC cookie
pdf.js               PDF по заявке (pdfkit), свои строки для каждого типа анкеты

public/              Единственная папка, которая отдаётся наружу
  medium.html, high.html                Анкеты Medium / High Risk
  survey.js, survey-high.js             ...их логика (UBO, файлы, валидация, отправка)
  new-company.html, existing-company.html
  survey-registry.js                    ...логика анкет по возрасту компании
  basic-edd.html, advanced-edd.html, full-edd.html
  survey-edd-common.js                  Общее для EDD: подпись, общие поля, отправка
  survey-basic-edd.js                   Вопросы Basic EDD (подключаемая «часть»)
  survey-edd.js                         Вопросы Advanced EDD (подключаемая «часть»)
  survey-full-edd.js                    Собирает обе части в одну анкету с общей нумерацией
  countries.js                          Список стран (ISO 3166-1), названия через Intl.DisplayNames
  i18n.js                               Все тексты ES/EN и переключатель языка
  admin.html, admin.js                  Админка
  success.html, styles.css, logo.png

test/smoke.js        Smoke-тесты (npm test)
START-SERVER.md      Локальный запуск по шагам
DEPLOY-RAILWAY.md    Как сервис развёрнут на Railway
Design/, Task*.txt   Исходные макеты и постановки задач (не используются в коде)
```

---

## API

Публичный:

| Метод | Путь | Что делает |
|---|---|---|
| POST | `/api/submit` | Принимает анкету: `{ surveyType, language, answers }`. Файлы приходят base64 внутри `answers`. Сервер вынимает их в таблицу `files`, а в `answers` оставляет ссылки `fileId` |

Админка (нужна cookie после входа):

| Метод | Путь | Что делает |
|---|---|---|
| POST | `/api/admin/login`, `/api/admin/logout` | Вход / выход |
| GET | `/api/admin/me` | Проверка сессии |
| GET | `/api/admin/submissions?type=&q=` | Список заявок, фильтр по типу и поиск |
| GET | `/api/admin/submissions/export.csv?type=` | CSV |
| GET | `/api/admin/submissions/:id` | Заявка и список её файлов (с размером и md5) |
| GET | `/api/admin/submissions/:id/pdf` | PDF заявки |
| POST | `/api/admin/submissions/:id/docs-attached` | Поставить или снять флажок «документы перенесены» |
| GET | `/api/admin/files/:id` | Скачать файл |

Каждый ответ `/api/*` содержит заголовок `X-App-Version`. По нему админка понимает, что вышла новая версия.

---

## База данных

Схема создаётся сама при старте сервера, миграций нет.

```sql
submissions (
  id SERIAL PRIMARY KEY,
  survey_type TEXT NOT NULL,          -- medium | high | new_company | existing_company | basic_edd | advanced_edd | full_edd
  legal_rep_name TEXT,
  email TEXT,                          -- спрашивается только в medium / high
  language TEXT,                       -- es | en
  answers JSONB NOT NULL,              -- все ответы; структура своя у каждого типа анкеты
  docs_attached BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
)

files (
  id SERIAL PRIMARY KEY,
  submission_id INTEGER REFERENCES submissions(id) ON DELETE CASCADE,
  field TEXT,                          -- к какому вопросу относится, например "photos[2]" или "q6[0].proofOfAddress"
  file_name TEXT, mime_type TEXT,
  data BYTEA NOT NULL,                 -- сам файл хранится в базе
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
)
```

Страны в ответах хранятся кодами ISO (`"US"`), месяцы — числами 1–12. Так ответы не зависят от языка, на котором заполняли анкету.

---

## Переменные окружения

| Переменная | Обязательна | Описание |
|---|---|---|
| `DATABASE_URL` | да | Строка подключения к PostgreSQL |
| `ADMIN_PASSWORD` | да | Пароль админки. Без него вход отключён |
| `GOOGLE_CLIENT_ID` | нет | OAuth-клиент для входа через Google. По умолчанию — клиент `…fe45h` из проекта 151265251444 |
| `ALLOWED_EMAIL_DOMAINS` | нет | Через запятую. По умолчанию `dif.tech,bancoplata.mx` |
| `ADMIN_EMAILS` | нет | Через запятую. Если задан, войти могут только эти адреса (вдобавок к проверке домена) |
| `SESSION_SECRET` | желательно | Ключ подписи cookie. Если не задан, используется `ADMIN_PASSWORD` |
| `DATABASE_SSL` | нет | `true` / `false`. По умолчанию SSL выключен для localhost и `*.railway.internal` и включён для остальных хостов |
| `PORT` | нет | Порт, по умолчанию 3333 |
| `RAILWAY_GIT_COMMIT_SHA` | нет | Railway задаёт его сам. Это значение заголовка `X-App-Version`. Без него берётся время старта процесса |

---

## Лимиты и безопасность

- **Файлы:**
  - до 10 МБ на файл и не больше 60 файлов в заявке;
  - тело запроса до 50 МБ для Advanced EDD и Basic + Advanced EDD, до 15 МБ для остальных анкет;
  - фото в EDD сжимаются в браузере до 2000 px перед отправкой.
- **Rate limit по IP:**
  - 10 отправок анкет в час;
  - 10 неудачных входов в админку за 15 минут.
- **Helmet** со строгим CSP: скрипты только с того же домена, inline-скриптов нет.
- **Наружу отдаётся только `public/`.** Исходники сервера, `Design/` и `Task*.txt` недоступны по HTTP.
- **`trust proxy = 1`**: сервис рассчитан на работу за одним reverse proxy, чтобы правильно определялись IP клиента и HTTPS.

---

## Запуск локально

```bash
docker run --name survey-pg -e POSTGRES_PASSWORD=pg -p 5432:5432 -d postgres
npm install
export DATABASE_URL="postgres://postgres:pg@localhost:5432/postgres"
export ADMIN_PASSWORD="test123"
export DATABASE_SSL=false
npm start          # http://localhost:3333/medium.html, /admin.html и т. д.
```

Тесты: `npm test`. Они поднимают настоящий сервер с подставным драйвером БД, Postgres для них не нужен. Проверяются отправка всех типов анкет, хранение файлов, лимиты, вход в админку и генерация PDF.

Node.js 18+ с полной ICU (стандартные сборки Node подходят): названия стран и месяцев берутся из `Intl`.

---

## Что учесть при переносе во внутренний контур

- **Внешних зависимостей нет:** ни CDN, ни шрифтов, ни сторонних API. Нужны только Node.js и PostgreSQL.
- **Файлы лежат в Postgres (BYTEA)**, поэтому база растёт вместе с документами. При желании их можно вынести в объектное хранилище, переписав запись в `server.js` (`extractFiles` и вставка в `files`) и чтение в `/api/admin/files/:id`.
- **Перенос данных с Railway:** `pg_dump` из текущей базы и `pg_restore` в новую. Таблицы `submissions` и `files`, схема описана выше.
- **Railway-специфичное:** `trust proxy`, автоопределение SSL по хосту (`db.js`) и `RAILWAY_GIT_COMMIT_SHA`. Всё это настраивается переменными окружения или правится в паре строк.
- **В админке один общий пароль.** Ролей и персональных учёток нет. Во внутреннем контуре, скорее всего, стоит заменить это корпоративной авторизацией (SSO). Вся логика входа в `auth.js`, а `requireAdmin` — единственная точка проверки.
- **Уведомлений нет:** новые заявки видны только в админке, писем и интеграций сервис не отправляет.
