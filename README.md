# myPanel

myPanel is a self-hosted VPS hosting control panel. It gives a server owner a web interface for domains, DNS, mail, SSL, files, databases, firewall rules, backups, and application deployments on a Linux VPS.

The project is in active development. The repository contains a working multi-service application with admin and account portals, background workers, and install scripts for Ubuntu 22.04 and AlmaLinux 9. Production hardening, full live-service validation, and a tagged release are still open.

## What it does

myPanel is organized around two web portals:

- **Admin portal** for the server owner: accounts, packages, domains, DNS, mail, firewall, files, deployments, databases, backups, terminal access, Guardian monitoring, and panel settings.
- **Account portal** for a hosting account: that account's domains, DNS, SSL, files, mail, databases, deployments, and terminal.

From the admin UI, an operator can:

- Sign in as the superadmin, with optional TOTP two-factor authentication and device login
- Create hosting accounts and reusable package templates
- Manage domains, subdomains, DNS records, and Let's Encrypt SSL jobs
- Create mailboxes and open webmail
- Edit files in a scoped file manager
- Queue application deployments from Git, then start, stop, restart, and inspect logs
- Provision project databases
- Review firewall rules in dry-run or live mode
- Create panel backups
- Watch server health, incidents, and deployment diagnostics in Guardian

Live changes on the VPS go through a localhost-only system agent. Those actions stay behind configuration flags and a reviewed sudoers policy.

## Screenshots

These screenshots were captured from a local run of the real UI, using sample seed data. On that machine, Nginx, BIND9, Postfix, and Dovecot were not installed as system services, so the dashboard reports those services as down.

### Superadmin login

![Superadmin login](docs/screenshots/login.png)

### Dashboard

![Admin dashboard](docs/screenshots/dashboard.png)

### Domains and DNS

![Domain inventory](docs/screenshots/domains.png)

![DNS record manager](docs/screenshots/dns.png)

### Deployments

![Deployment project view](docs/screenshots/deployments.png)

### Accounts, mail, firewall, and Guardian

![Hosting accounts](docs/screenshots/accounts.png)

![Mail server](docs/screenshots/mail.png)

![Firewall](docs/screenshots/firewall.png)

![Guardian monitoring](docs/screenshots/guardian.png)

### Mobile dashboard

![Mobile dashboard](docs/screenshots/dashboard-mobile.png)

## Architecture

```text
Browser
  -> Nginx
       -> Next.js frontend
       -> Fastify API
            -> PostgreSQL (panel data)
            -> Redis / BullMQ (queues and workers)
            -> FastAPI system agent on 127.0.0.1
                 -> host services: Nginx, BIND, mail, firewall, files, processes, SSL, backups
```

The API owns authentication, panel data, and job orchestration. Long-running work such as deployments, SSL, mail processing, Guardian checks, and backups runs in worker processes. Privileged host operations stay in the Python system agent, which is intended to listen on localhost only.

Production installs expose two Nginx listeners:

- Admin / WHM-style portal on port `8453`
- Account / cPanel-style portal on port `3138`

## Stack

Verified from the application manifests and service layout:

| Layer | Technology |
| --- | --- |
| Frontend | Next.js 16, React 19, TypeScript, Tailwind CSS, TanStack Query |
| API | Node.js, Fastify 5, Prisma, BullMQ |
| System agent | Python, FastAPI, Uvicorn |
| Data | PostgreSQL, Redis, PgBouncer |
| Runtime / ops | Docker Compose for local datastores, Nginx, systemd install scripts |

## Current status

This is an in-progress technical project.

Already in the repository:

- Admin and account frontends with the modules listed above
- Fastify API routes, Prisma schema, and migrations
- FastAPI system agent routers for system, DNS, Nginx, SSL, mail config, files, firewall, databases, deployments, Guardian, and backups
- Background workers for deploy, SSL, mail, Guardian, and backups
- Install scripts for Ubuntu 22.04 LTS and AlmaLinux 9.x

Still open, according to the project trackers:

- Full production VPS setup and live verification with a real domain
- Module-by-module live system actions after sudoers and command-policy review
- Remaining mail, DNS, firewall, and deployment checks on a staging VPS
- Broader automated tests, hardening, and a first tagged release

See [docs/incomplete-work.md](docs/incomplete-work.md) and [docs/build-plan.md](docs/build-plan.md) for the detailed tracker.

## Local setup

Requirements: Node.js 22, Python 3, Docker, PostgreSQL client tools.

1. Copy the example environment file and replace every placeholder secret.

```bash
cp .env.example .env
cp .env api/.env
```

Generate a bcrypt hash for the superadmin password, then put that hash in `SUPERADMIN_PASSWORD_HASH`:

```bash
export PANEL_ADMIN_PASSWORD='choose-a-strong-password'
cd api
node -e "const bcrypt=require('bcrypt'); bcrypt.hash(process.env.PANEL_ADMIN_PASSWORD, 12).then(console.log)"
```

Also set strong values for `JWT_SECRET` and `TOTP_ENCRYPTION_KEY`.

2. Start PostgreSQL, PgBouncer, and Redis.

```bash
docker compose up -d postgres redis pgbouncer
```

Docker Compose publishes PostgreSQL on host port `5433` and PgBouncer on `6432`. Point `DATABASE_URL` and `DIRECT_DATABASE_URL` at the ports you actually start. The example file uses PgBouncer on `6432` and PostgreSQL on `5432`.

3. Install dependencies, generate the Prisma client, and apply migrations.

```bash
npm install
cd api
npm run prisma:generate
npx prisma migrate deploy
npm run prisma:seed
cd ..
python3 -m venv sysagent/.venv
sysagent/.venv/bin/pip install -r sysagent/requirements.txt
```

4. Start the services in separate terminals.

```bash
cd api && npm run dev
cd api && npm run dev:workers
cd sysagent && .venv/bin/uvicorn app.main:app --reload --host 127.0.0.1 --port 5000
cd frontend && npm run dev
```

5. Open the UI.

The frontend calls `/api/v1` on the same origin. In production, Nginx proxies that path to the API. For local UI login, put a reverse proxy in front of the frontend and API, or use the production-style Nginx templates in `infra/nginx/`.

On Windows, the same steps apply with PowerShell paths, for example `.\.venv\Scripts\uvicorn` after creating the virtualenv.

## VPS install

Supported production systems:

- Ubuntu 22.04 LTS
- AlmaLinux 9.x

```bash
curl -fsSL "https://raw.githubusercontent.com/Hasib0607/myPanel/main/scripts/install/quick.sh" | sudo bash
```

Use `PROMPT_SECRETS=true` to keep passwords out of shell history. When the panel domain already points at the server, you can add `ENABLE_SSL=true SSL_EMAIL=admin@example.com PANEL_DOMAIN=panel.example.com`.

Keep `sysagent` bound to `127.0.0.1` and place Nginx in front of the frontend and API.

More install detail: [docs/one-click-install.md](docs/one-click-install.md). AlmaLinux notes: [docs/almalinux-missing-tracker.md](docs/almalinux-missing-tracker.md).

## Service ports

| Service | Port |
| --- | --- |
| Frontend | `3000` |
| Main API | `4000` |
| System agent | `5000` |
| Admin portal (Nginx) | `8453` |
| Account portal (Nginx) | `3138` |
| PostgreSQL | `5432` |
| PgBouncer | `6432` |
| Redis | `6379` |

## Safety notes

- Bind the system agent to `127.0.0.1` only.
- Review the sudoers policy and allow only the commands the panel needs.
- Keep live system actions disabled until each module has been reviewed on a disposable VPS.
- Store real secrets in `.env` on the server. Do not commit `.env`, password hashes from production, or API tokens.

## Further documentation

- [Architecture summary](docs/architecture-summary.md)
- [Operations notes](docs/operations.md)
- [Incomplete work tracker](docs/incomplete-work.md)
