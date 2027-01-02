# DevMind OS

[![CI/CD](https://github.com/SARTHAK-KAPOOR17/DevMind-OS/actions/workflows/ci.yml/badge.svg)](https://github.com/SARTHAK-KAPOOR17/DevMind-OS/actions/workflows/ci.yml)
![React 19](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![Node.js](https://img.shields.io/badge/Node.js-22.12%2B-5FA04E?logo=nodedotjs&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-4169E1?logo=postgresql&logoColor=white)
![Gemini](https://img.shields.io/badge/AI-Google%20Gemini-4285F4?logo=googlegemini&logoColor=white)

DevMind OS helps you understand a codebase. Connect a GitHub repository and it reads the code, grades its health, draws its architecture, shows what a change would break, and answers questions with the files and lines behind each answer.

**Try it online: [devmind-os.vercel.app](https://devmind-os.vercel.app)**. You need no account: the app opens with a built-in sample project, a small bookshop. The server sleeps when nobody visits, so the first page can take about half a minute.

**Contents:** [Features](#features) · [Quick start](#quick-start) · [Settings](#settings) · [Deploy online](#deploy-online-vercel-and-render) · [How it works](#how-it-works) · [Monitoring](#monitoring) · [API](#api) · [Tests](#tests) · [CI/CD](#cicd) · [Project structure](#project-structure)

## Features

| Page | What it does |
| :--- | :--- |
| **Overview** | Grades the project from A to D with up to 13 checks, such as secrets in the code, unprotected endpoints, tests, complexity and copied code. Says whether anything speaks against a release, and shows which features are ready, which files need care, and a short quiz about the project. A small [machine learning model](#bug-risk-model) ranks the files where the next bug fix is likely, from the history GitHub has now. |
| **Change Simulator** | Shows what a change would affect before you make it: files, functions, API routes and tests, directly and indirectly, with a risk score. The change can be an edit, a deleted file, uncommitted Git changes or a description. The report can be downloaded. |
| **Architecture** | Draws the project from its code: folders and what they depend on, data models, screens, endpoints, live messages and the settings it needs. |
| **Ask** | Answers questions about the project in plain language and names the source of every statement. Understands follow-up questions, and says so when the code has no answer. “What happens if I delete orderService.ts?” lists the affected files from the change simulator. “Explain everything about this project” gives a full report: how to run it, its structure, screens, endpoints, data and health. |
| **Bugs** (experimental, off by default) | Looks for possible bugs in the files most likely to need a fix, and shows for each one the line, how it happens, what it would affect and a suggested fix. It asks first, because it sends code to Google Gemini, then starts by itself after each scan. It shows only what AI models of two sizes found independently and a further check confirmed, so it misses most bugs, and some reports are wrong. |

**Languages:** the dependency graph covers JavaScript, TypeScript, Python and Prisma schemas. Ask also searches code in other languages and documentation.

**Accounts:** people sign in with email and password, Google or GitHub. Signing in is needed to connect a repository. Private repositories need the GitHub sign-in.

## Quick start

### With Docker

You need [Docker](https://docs.docker.com/get-docker/).

1. Get the code:

   ```bash
   git clone https://github.com/SARTHAK-KAPOOR17/DevMind-OS.git
   cd DevMind-OS
   ```

2. Copy `server/.env.example` to `server/.env` and set `JWT_SECRET` and `REFRESH_TOKEN_SECRET` (see [Settings](#settings)).

3. Start everything:

   ```bash
   docker compose up --build
   ```

Open <http://localhost:8088>. This starts the website, the server and a PostgreSQL database, and creates the tables. `DATABASE_URL` from `server/.env` is not used here.

To change the port, set `WEB_PORT` and also `PUBLIC_URL`, the address people open, for example `WEB_PORT=9000` and `PUBLIC_URL=http://localhost:9000`. Any address other than `localhost` needs HTTPS, because the sign-in cookies are only sent over a secure connection.

### Without Docker

You need Node.js 22.12 or newer, Git and a PostgreSQL database.

1. Get the code and install the packages:

   ```bash
   git clone https://github.com/SARTHAK-KAPOOR17/DevMind-OS.git
   cd DevMind-OS
   npm install
   npm --prefix server install
   ```

2. Copy `server/.env.example` to `server/.env` and set `DATABASE_URL`, `JWT_SECRET` and `REFRESH_TOKEN_SECRET`.

3. Create the database client and the tables. Run this again after an update that changes `server/prisma/schema.prisma`:

   ```bash
   cd server
   npx prisma generate
   npx prisma db push
   cd ..
   ```

4. Start the server (port 4000) and the website (port 5173) together:

   ```bash
   npm run dev
   ```

Open <http://localhost:5173>.

## Settings

All settings are in `server/.env`. [`server/.env.example`](server/.env.example) is the template to copy. Never commit `server/.env`.

| Setting | Needed | What it is for |
| :--- | :--- | :--- |
| `DATABASE_URL` | Yes, except with Docker | Address of the PostgreSQL database |
| `JWT_SECRET`, `REFRESH_TOKEN_SECRET` | Yes | Two different long random values that protect sign-in |
| `FRONTEND_URL`, `CORS_ORIGIN` | Yes, except with Docker | Address of the website. The values in the example fit local use |
| `GEMINI_API_KEY` | For written answers on the Ask page | Key from [Google AI Studio](https://aistudio.google.com/apikey). Without it, Ask only searches |
| `GEMINI_MODEL` | No | Model that writes the answers, `gemini-3.5-flash-lite` by default |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_CALLBACK_URL` | For GitHub sign-in | GitHub OAuth app |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_CALLBACK_URL` | For Google sign-in | Google OAuth client |
| `ML_SERVICE_URL` | No | Address of the Python service with the larger bug-risk model. Without it, the small model ranks |
| `BUG_FINDER` | No | `on` adds the experimental [Bugs page](#bug-finder-experimental). Off when empty |
| `METRICS_PORT` | No | Port where Prometheus reads the numbers for [monitoring](#monitoring). Off when empty. Docker sets it |
| `TRUST_PROXY` | Only behind a proxy | Number of proxies in front of the server, so that rate limits count visitors. Docker sets it |
| `WEBSITE_SECRET` | Only [online](#deploy-online-vercel-and-render) | Secret that the website adds to the requests it passes on. Once set, the server answers nobody else |
| `SCAN_MEMORY_MB` | No | Memory for reading the code of a project, 2048 by default. Below 1024 the server does one heavy thing at a time |
| `SCAN_TIME_LIMIT_S` | No | Longest that reading a project may take, 300 seconds by default |
| `MAX_REPOSITORY_MB` | No | Largest repository that is downloaded, 1000 by default |
| `SCANS_PER_HOUR` | No | Scans per account and hour, 30 by default |
| `COOKIE_SAME_SITE` | No | `lax`, `none` or `strict` for the sign-in cookie. By default `none` in production and `lax` otherwise |

This prints a random value. Run it once for each of the two secrets:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

With Docker, the OAuth callback addresses are `http://localhost:8088/auth/github/callback` and `http://localhost:8088/auth/google/callback`.

## Deploy online (Vercel and Render)

The website runs on [Vercel](https://vercel.com) and passes API calls on to the server on [Render](https://render.com).

1. Create a PostgreSQL database and its tables. In `server`, set `DATABASE_URL` to its address and run `npx prisma db push`.
2. On Render, create a Blueprint from this repository. It reads [`render.yaml`](render.yaml) and asks for the values it does not set. `FRONTEND_URL` and `CORS_ORIGIN` are the address of the website on Vercel. Leave the sign-in values empty if you do not use that sign-in.
3. On Vercel, import the repository. [`vercel.json`](vercel.json) has all settings. It expects the server at `https://devmind-os-api.onrender.com`; change that address there if Render gave you another one. Add the environment variable `WEBSITE_SECRET`, a random value like the two above, and deploy. Then set the same value on Render, and the server answers only what comes through the website.
4. For GitHub or Google sign-in, use the website's address for the callback, such as `https://your-site.vercel.app/auth/github/callback`, both at the provider and in `GITHUB_CALLBACK_URL` or `GOOGLE_CALLBACK_URL` on Render.

If Render does not let you create a Blueprint, create a Web Service instead: root directory `server`, Docker, health check path `/health`, and the values from `render.yaml` as environment variables.

On Render's free plan the server sleeps after 15 minutes without visitors. The next visitor sees “The server is starting” for up to a minute, and the page then continues by itself. Downloaded projects are lost then and have to be scanned again. Only small projects fit in its memory.

## How it works

```mermaid
graph LR
    R[GitHub repository] --> S[Scan and parse the code]
    S --> G[Dependency graph]
    S --> P[Passages for search]
    G --> O[Overview]
    G --> C[Change Simulator]
    G --> A[Architecture]
    G --> Q[Ask]
    P --> Q
    R --> H[History of two years]
    H --> B[Bug-risk model]
    B --> O
    Q <--> M[Google Gemini]
```

The Change Simulator and the Architecture page work from the code alone, the Overview from the code and its Git history. Only Ask uses Google Gemini.

### Ask (RAG)

1. **Cut:** the project is cut into functions, methods, routes, data models and document sections. `.env` and key files are skipped, and passwords and keys recognised in code are masked.
2. **Read by meaning:** each passage becomes a vector (`gemini-embedding-2`), stored in PostgreSQL under the hash of its text. After a new scan, only changed passages are read again.
3. **Find:** a word search and the vectors are combined. The dependency graph then adds code that the matches call or are called by.
4. **Answer:** Gemini writes statements that name their passages. Statements without a source, or with names that appear nowhere in the passages, are dropped.

The report on the whole project is put together from the code itself, so it also works with "Search only" and without a Gemini key. Gemini only adds an introduction. Questions about a change, such as “What if I rename cancelOrder to voidOrder?”, are answered by the change simulator: the affected files, endpoints and tests come from the dependency graph, and Gemini only explains them. A sentence of it that contradicts the graph is left out. When a name fits several places, Ask lets you choose. Greetings and thanks are answered on the server and are never sent to Gemini.

### Bug-risk model

The Overview ranks source files by how likely a bug fix is to touch them in the next six months.

- **Model:** a logistic regression with four inputs per file, each compared with the other files of the project: number of changes, how recent they are, lines, and complexity. It was trained on public projects and runs on the server without any AI service.
- **Live data:** the server keeps the history of the last two years of each connected repository, without the code. While somebody looks at the Overview, it checks GitHub every five minutes and ranks again when there are new commits.
- **Tested on 23 projects it had never seen**, in eight languages, looking only at what was known at the time:

| Order of the files | Average precision | Of the first 10 files, later fixed |
| :--- | ---: | ---: |
| **Model** | **0.469** | **60%** |
| Lines × (1 + changes) | 0.455 | 58% |
| Largest first | 0.427 | 53% |
| Most changed first | 0.414 | 53% |
| Most bug fixes so far | 0.382 | 53% |
| Random | 0.151 | 13% |

#### Larger model in Python (0.3.0, optional)

[`ml/`](ml) trains a larger model for the same question and runs it as a small Python service next to the server. It is **off by default**, because its final test did not show a clear gain:

| Average precision | Small model | Larger model | Middle 95% of the difference |
| :--- | ---: | ---: | ---: |
| 35 known projects, each judged by models that had not learned from it | 0.522 | 0.534 | +0.005 to +0.019 |
| **Final test: 18 projects no version had seen** | **0.446** | **0.452** | **−0.005 to +0.016** |

- **Rules first:** the [rules of the test](ml/EXAM.md) were written before the first training. It ran once, and the larger model was to replace the small one only if the whole range lay above zero. It was better in 12 of 18 projects, which is not enough to rule out chance.
- **LightGBM** learns from about 60 signals per file: changes, fixes, authors, code structure, and which files import each other.
- **UniXcoder**, a neural network with about 125 million parameters that reads the code itself, was trained in two ways and [left out](ml/devmind_ml/experiments/__init__.py): it did not improve the order of projects it had not seen.
- **To use it:** `ML_SERVICE_URL=http://ml:8000 docker compose --profile ml up --build`. The Overview names the version that ranked. While the service is away, the small model ranks.

#### Limits

What it cannot do: it gives an order, not a prediction for a single file. It favours large files that change often, so it does not save reading time per line, and its lead over the simple formula is small. Bug fixes are recognised by the first line of the commit message, which is sometimes wrong. A project needs six months of history with 30 commits, 20 source files and 5 bug fixes.

### Bug finder (experimental)

It is off by default: the server needs `BUG_FINDER=on`, and then somebody has to allow it for a project. It shows few bugs and misses most.

1. **Choose:** the bug-risk model picks 8 files. Without enough history, the largest ones are taken.
2. **Read:** each file is cut into parts of at most about 200 lines on function borders, with passwords and keys hidden. The code that calls a part or is called by it goes along.
3. **Find:** two small Gemini models, each with time to think, search every part on their own: `gemini-3.5-flash-lite` and `gemini-3.1-flash-lite` with a more thorough instruction. Reports that do not quote a real line are dropped. Two reports at most two lines apart with the same kind, or on the same line, count as one.
4. **Check:** a further request tries to disprove each report and says where the input comes from and how likely it is. What both found needs one check; what one found must hold for the other model and then for its own. Anything refuted, unclear or contrived is dropped.
5. **Second look:** where something is left, a larger Gemini model searches the whole file without being told what was found. Only what it reports too goes on. A last check sees the file and the places elsewhere that use the same names, and must name the strongest reason against each report. Only what it calls real is shown.
6. **Impact:** the dependency graph says which files, API routes and screens depend on the code. Severity follows from that and the kind of bug.

Parts that did not change are not sent again. One check covers at most 30 parts, the first of every file in turn, and the next one continues; it can take half an hour. A part costs 2 requests, plus 1 or 2 for each report; up to four parts share the 1 or 2 requests to a larger model. The free tier allows about 20 requests a day for each of the five larger models, and they are often busy. When all are, the check ends and is tried again later. An account sends at most 200 requests a day. At that limit, or the daily limit of the free tier, the search pauses and goes on by itself. When only one of the two models is out for the day, the other one goes on, and the unfinished parts wait with its answers. Each bug arrives over Socket.IO as soon as the last check confirms it, only to the account it belongs to.

**How good it is:** not good enough to rely on, which is why it is off. It was tested once, on 54 real bugs from 19 open-source projects that were not used while building it. Every report was read against the code and the later fix by an AI assistant (Claude); doubtful ones count as wrong.

| | Bug finder | One plain request to `gemini-3.5-flash-lite` | Goal set before the test |
| :--- | ---: | ---: | ---: |
| Real bugs found | 7 of 54 (13%) | 6 of 54 (11%) | 1 in 3 |
| Reports that were right | 14 of 25 (56%) | 13 of 60 (22%) | 2 in 3 |

Found means a report at most 5 lines from the line that was fixed. Counting reports further away too, the plain request found 9 and the bug finder still 7. So it does not find more, but far fewer of its reports are wrong. In made-up examples it showed 11 of 12 planted bugs and reported 1 of 12 harmless look-alikes.

### Privacy

- The Python service for the bug-risk model gets the source files, without the authors' names or the name of the project. It runs next to the server and keeps nothing.
- Each account has its own copy of the code it scanned. GitHub tokens are stored encrypted, sign-in tokens only as hashes. Changing `JWT_SECRET` means signing in with GitHub again.
- For their own projects, people choose whether code may be sent to Google. With "Search only", Ask sends nothing. The Bugs page sends nothing before it was allowed, and can be switched off.
- On Google's free tier, Google may use what it receives to improve its products.
- The free tier also limits how many passages can be read per minute and per day, so a large project takes a while the first time. Questions work in the meantime.

### Built with

- **Website:** React 19, Vite 8, Tailwind CSS 4, Framer Motion, three.js, Socket.IO
- **Server:** Node.js, Express 4, Prisma 5, PostgreSQL, Passport, Socket.IO
- **Code analysis:** TypeScript compiler API, Babel, own readers for Python and Prisma
- **AI:** Google Gemini
- **Machine learning:** Python, LightGBM, PyTorch, UniXcoder
- **Monitoring:** Prometheus, Grafana

## Monitoring

Prometheus collects numbers about the running app and Grafana shows them on a ready-made dashboard. Both are optional and run with Docker:

```bash
docker compose --profile monitoring up --build
```

Open <http://localhost:3001>. The dashboard shows:

- whether the server and the database are running
- requests, errors, response times and the slowest routes
- questions on the Ask page and how they ended
- requests to Gemini, how long they take, and whether a limit was reached
- scanned repositories, memory, processor and live connections

Good to know:

- Looking needs no account. To change something, sign in as `admin` with the password `admin`; Grafana then asks for a new one. `GRAFANA_PASSWORD` sets another password before the first start.
- Grafana and Prometheus (<http://localhost:9090>) can only be opened from the same computer. `GRAFANA_PORT` and `PROMETHEUS_PORT` change the ports.
- The numbers contain no questions, code, or names of people and projects. The server offers them on a separate port that the website does not pass on. Keep that port off the internet.
- Data is kept for 15 days.
- To stop everything: `docker compose --profile monitoring down`.

The metrics are defined in [`server/src/monitoring/metrics.js`](server/src/monitoring/metrics.js), the dashboard in [`docker/monitoring/grafana/dashboards/devmind.json`](docker/monitoring/grafana/dashboards/devmind.json).

## API

The main endpoints. They answer for the open project of the account, or for the sample project when there is none.

| Endpoint | Sign-in | What it does |
| :--- | :--- | :--- |
| `GET /api/health` | No | State of the server and whether Gemini is set up |
| `GET /api/v1/overview` | No | The report behind the Overview and Architecture pages |
| `GET /api/v1/bug-risk` | No | Files where the next bug fix is likely, and the latest commit on GitHub |
| `GET /api/v1/bugs` | No | Possible bugs of the open project and how far the search is |
| `POST /api/v1/bugs/consent` | Yes | Switches the search on or off: `{ "enabled": true }` |
| `POST /api/v1/bugs/hide` | Yes | Marks a report as not a bug: `{ "id": "…", "hidden": true }` |
| `GET /api/v1/ask` | No | Which project is open and whether answers can be written |
| `POST /api/v1/ask` | No | Answers a question: `{ "question": "…", "write": true }`. With `"write": false` it only searches. `kind` in the answer is `question`, `change`, `report` or `chat` |
| `GET /api/v1/twin/files` | No | Files that can be used in the Change Simulator |
| `POST /api/v1/twin/simulate` | No | Shows what a change would affect |
| `GET /api/v1/github/active-repo` | No | The open project and its scan |
| `POST /api/v1/github/select-repo` | Yes | Connects and scans a GitHub repository |
| `GET /api/v1/history` | No | Projects scanned before; empty without an account |

## Tests

```bash
npm run lint
npm test
npm --prefix server run test:impact
npm --prefix server run test:overview
npm --prefix server run test:bugrisk
npm --prefix server run test:bugfinder
npm --prefix server run test:ask
npm --prefix server run test:metrics
npm --prefix server run test:auth
npm --prefix server run test:security
npm --prefix server run test:capacity
```

`test:auth`, `test:security`, `test:capacity` and `test:bugfinder` need `TEST_DATABASE_URL`, the address of an empty database with the tables that may be overwritten. `test:ask` uses it too when it is set.

To measure how good the answers on the Ask page are, run `npm --prefix server run eval:ask -- <folder>`. It uses the questions in [`server/eval/questions.js`](server/eval/questions.js); the folder needs a checkout of each project listed there.

To repeat the test of the bug-risk model, run `npm --prefix server run eval:bugrisk -- <folder> --test` and again with `--confirmation` (18 projects added after the first result, with the model unchanged). The folder needs a bare clone named `<owner>_<name>.git` of each project in [`server/ml/projects.js`](server/ml/projects.js). Newer clones give slightly different numbers.

## CI/CD

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs on every pull request and on `main`:

1. Lint and build the website
2. Run every server test suite
3. Start the whole Docker setup and check the website, the API and the monitoring

When all of it passes on `main` or on a `v*` tag, the images `web`, `server` and `migrate` are published to the GitHub Container Registry.

## Project structure

```text
src/                  Website
  pages/              Overview, Change Simulator, Bugs, Architecture, Ask, sign-in
  components/         Parts of the pages
server/
  src/ask/            Search and answers (RAG)
  src/bugRisk/        Bug-risk model and the live history from GitHub
  src/bugFinder/      Search for possible bugs
  src/live/           Socket.IO connection, one room per account
  src/overview/       Health checks, features, architecture, sample project
  src/twin/           Dependency graph and change impact
  src/intelligence/   Repository scan and code parsing
  src/monitoring/     Numbers for Prometheus
  src/routes/         API routes
  src/__tests__/      Test suites
  eval/               Questions that measure the answers
  ml/                 Training and testing of the bug-risk model
  prisma/             Database schema
ml/                   Larger bug-risk model in Python: training, tests and service
docker/               Settings of nginx, Prometheus and Grafana
docker-compose.yml    Website, server and database together
```
