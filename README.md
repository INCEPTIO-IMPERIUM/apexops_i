# ApexOps

**DevPlatform for authentication, logging, notes, tickets, and real-time collaboration — one place to build, monitor, and ship.**

---

## Project Title & Description

**ApexOps** is a full-stack operations and development platform that gives teams a single place to manage users, application logs, notes, tickets, and real-time features (chat, calendar). It offers an in-app **Documentation** hub, **API Reference**-style docs, and **Analytics** (charts, dashboards) so you can run and observe your product without jumping between tools.

- **Value:** Unified auth, structured logging, real-time APIs (WebSocket/Socket.io), and built-in docs + analytics for faster onboarding and operations.


<img width="1912" height="983" alt="screencapture-localhost-5173-dashboard-2026-08-19-18_09_03" src="https://github.com/user-attachments/assets/c47acb97-5adf-4f05-949f-d26450553521" />

---

## Tech Stack

| Layer      | Technologies |
|-----------|--------------|
| **Frontend** | React 19, TypeScript, Vite, React Router, Tailwind CSS v4, MUI, TipTap (editor), Recharts, Socket.io-client |
| **Backend**  | Node.js, Express 5, TypeScript, Prisma, PostgreSQL, JWT, Zod, Socket.io, WebSocket (ws) |
| **DevOps**   | Git, npm, Prisma Migrate |

---

## Getting Started

### Prerequisites

- **Node.js** v18+
- **PostgreSQL** v14+
- **npm** (or yarn)

### 1. Clone the repository

```bash
git clone <repository-url>
cd apexops_i
```

### 2. Install dependencies

The repo is an npm-workspaces monorepo (`app/client`, `app/server`). From the repo root:

```bash
npm run install:all      # installs both workspaces
```

Or per package:

```bash
cd app/server && npm install
cd app/client && npm install
```

### 3. Environment variables

Create and configure environment for the **server** (no secrets in repo).

```bash
cd app/server
cp .env.example .env
```

Edit `app/server/.env` with your values. Minimum to run locally:

| Variable | Description | Example |
|----------|-------------|---------|
| `DATABASE_URL` | PostgreSQL connection string | `postgresql://user:pass@localhost:5432/apexops_db?schema=public` |
| `PG_*` | Or set `PG_USER`, `PG_HOST`, `PG_DATABASE`, `PG_PASSWORD`, `PG_PORT` and URL is built for you | — |
| `PORT` | API server port | `3000` |
| `JWT_SECRET` | Min 32 chars, used for access tokens | (strong random string) |
| `JWT_REFRESH_SECRET` | Min 32 chars, used for refresh tokens | (strong random string) |
| `GEMINI_API_KEY` | Optional; for AI features | (from Google AI Studio) |

Then run Prisma migrations and generate the client. The schema lives at
`database/prisma/schema.prisma`; the server package resolves it via its
`prisma.schema` config, so run these from `app/server`:

```bash
cd app/server
npm run db:migrate      # prisma migrate dev
npm run db:generate     # prisma generate
# npm run db:studio     # open Prisma Studio
```

The schema has a migration history in `database/prisma/migrations/`. After
changing `schema.prisma`, create its migration with `npm run db:migrate` and
commit it; CI fails if the two differ. A database that was built earlier with
`prisma db push` has no history yet — mark the baseline as already applied, once:

```bash
npx prisma migrate resolve --applied 0_init
```

### 4. Run the app

```bash
# From the repo root (runs both workspaces):
npm run dev

# …or per package, in separate terminals:
cd app/server && npm run dev      # backend
cd app/client && npm run dev      # frontend
```

- **Frontend:** http://localhost:5173  
- **Backend API:** http://localhost:3000  

### 5. Docker (one command)

```bash
cp .env.example .env     # root env for compose; fill in secrets
npm run docker:up        # builds client + server + postgres + mail catcher
```

| Address | What |
| --- | --- |
| http://localhost | Web app |
| http://localhost:3000 | API |
| http://localhost:8081 | Socket.IO (chat, live issue list, console monitor) |
| http://localhost:8025 | Mail the app sends. Caught here and delivered nowhere until `SMTP_*` points at a real provider (see `.env.example`) |

Serving it to other machines means setting `VITE_API_URL`, `VITE_WS_URL`, `APP_URL` and `CORS_ORIGIN` to the
addresses their browsers use, then rebuilding: the first two are compiled into the web app.

---

## Key Features

- **Authentication** — Register, login, JWT + refresh tokens, protected routes, account settings.
- **Logging** — Ingest and list application logs; filters and structure for debugging.
- **Notes** — Rich editor (TipTap), real-time updates, sharing.
- **Tickets** — Bug/task tracking with assignees and status.
- **Real-time** — Chat and live updates via WebSocket / Socket.io.
- **Documentation** — In-app docs hub at `/about/docs` with quickstart, API-style docs (e.g. logs, metrics, errors), and AI diagnostics.
- **Analytics & dashboards** — Dashboard with charts (Recharts), log overview, ticket status, note activity, and related metrics.

---

## Security Note

**Do not commit secrets or API keys to the repository.**

- Store all secrets in **environment variables** (e.g. `app/server/.env`). Use `app/server/.env.example` as a template; never put real values in `.env.example`.
- **`.gitignore`** is configured to exclude `.env`, `.env.local`, `.env.production`, and similar files so they are never pushed.
- If a key is ever committed (e.g. by mistake, or as in a past Stripe test key in sample code), remove it from the file, amend or rewrite the commit so the secret is no longer in history, then rotate the key. Rely on **push protection** and **secret scanning** (e.g. GitHub) to catch leaks before they go to the remote.

---

## Folder Structure

```
apexops_i/
├── app/
│   ├── client/             # Frontend (React + Vite)
│   │   ├── public/
│   │   └── src/
│   │       ├── components/  # UI (layouts, charts, chat, note, design-system)
│   │       ├── context/    # Auth and global state
│   │       ├── hooks/
│   │       ├── layouts/
│   │       ├── lib/        # motion variants + shared helpers
│   │       ├── pages/      # Route pages (Dashboard, Invoices, DesignSystem, …)
│   │       ├── routes/     # App routes and ProtectedRoute
│   │       ├── services/
│   │       ├── styles/
│   │       ├── types/
│   │       └── utils/
│   └── server/             # Backend (Express + Prisma)
│       ├── Dockerfile      # builds from repo root (needs ../../database/prisma)
│       └── src/
│           ├── api/        # Route handlers (auth, logs, notes, chat, …)
│           ├── lib/        # Prisma client (prisma.ts)
│           ├── middleware/ # Auth, rate limit, validation
│           ├── schemas/    # Zod schemas
│           ├── server.ts
│           ├── types/
│           └── utils/
├── database/
│   └── prisma/
│       └── schema.prisma   # Models: User, Log, Note, Ticket, etc.
│                           # server resolves this via package.json prisma.schema
├── docker-compose.yml      # postgres + server + client
└── package.json            # npm workspaces (app/client, app/server) + scripts
```

> **Prisma note:** the schema is intentionally kept out of the server package at
> `database/prisma/`. `app/server/package.json` points to it with
> `"prisma": { "schema": "../../database/prisma/schema.prisma" }`, and the server
> Dockerfile mirrors this layout inside the image, so the same relative path
> resolves in dev and in containers.

For more detail, see [Project Structure](./docs/project-structure.md) and [Installation](./docs/installation.md).

---

## Further documentation

- [Overview](./docs/overview.md) · [Features](./docs/features.md) · [Tech Stack (detailed)](./docs/tech-stack.md) · [Installation](./docs/installation.md) · [Database Setup](./docs/database/database-setup.md) · [Theme & Style](./docs/theme-style.md) · [Backend](./docs/backend/backend-tech-stack.md) · [Frontend](./docs/frontend/frontend-tech-stack.md)

---

**Last updated:** 2026-02-21
