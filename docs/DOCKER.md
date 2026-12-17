# Running Sprint Time Tracker for a team (Docker)

This is the multi-user version (branch `docker-multiuser`). It runs as one container, signs people in with their Microsoft account, saves each person's data separately, and keeps the Azure DevOps tokens encrypted on the server. The local single-user version on `main` is unchanged.

## Quick start
```bash
cp .env.example .env          # fill in BASE_URL, ENTRA_* (docs/ENTRA-SETUP.md) and TOKEN_KEY
docker compose up -d --build  # SQLite in a Docker volume
```
Put a reverse proxy with HTTPS in front of port 8787 (nginx, Caddy, Traefik). Example for nginx:
```nginx
location / {
  proxy_pass http://127.0.0.1:8787;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $remote_addr;
  proxy_set_header X-Forwarded-Proto $scheme;
}
```
and set `TRUST_PROXY=1` in `.env`. Open `BASE_URL` and sign in. The first user whose e-mail is in `ADMIN_EMAILS` can open `/admin`.

## Choosing the database
| `DB_URL` | What |
|---|---|
| *(not set)* or `sqlite:/data/sprinttimer.db` | SQLite file in the `data` volume. Fine for teams of a few dozen. |
| `postgres://user:pass@host:5432/db` | Your own PostgreSQL (any recent version). The tables are created automatically. |
| bundled PostgreSQL | `docker compose --profile postgres up -d`, set `POSTGRES_PASSWORD` and `DB_URL=postgres://sprinttimer:<password>@postgres:5432/sprinttimer` in `.env`. |

The user needs the right to create tables the first time. Schema changes in later versions are applied automatically at start.

## What is stored, and how it is protected
| Data | Where | Protection |
|---|---|---|
| Time entries, notes, settings | `user_state` (one JSON document per user) | Only readable through that user's session |
| Azure DevOps refresh and access tokens | `credentials` | AES-256-GCM, key `TOKEN_KEY` from the environment or a Docker secret, bound to the user id. The browser never receives them |
| Sessions | `sessions` | Only a SHA-256 hash of the cookie is stored; cookie is `HttpOnly`, `SameSite=Lax`, `Secure` over https |
| Audit log | `audit` | Sign-ins, failures, admin actions. No tokens. Kept 180 days |

Other protection: CSRF token on every API call plus origin check, the host name must match `BASE_URL`, rate limiting, ID-token validation (signature, issuer, audience, tenant, nonce, PKCE), and the DevOps proxy only reaches `dev.azure.com` (optionally only the organizations in `ALLOWED_ORGS`).

## Secrets as Docker secrets
Any secret can be given as a file instead: `ENTRA_CLIENT_SECRET_FILE=/run/secrets/entra_secret`, `TOKEN_KEY_FILE=/run/secrets/token_key`.

## Backup and operations
- Back up the database (the `data` volume, or `pg_dump`) **and** `TOKEN_KEY` separately. Without the key the stored DevOps tokens cannot be read; users just sign in again, their time data is not affected.
- Rotate `TOKEN_KEY`: change it and restart. Users reconnect on their next login.
- Disable or delete a user in `/admin`. Disabling ends their sessions immediately.
- Run one container (not several) against the same database.
- Logs are JSON lines on stdout.

## Tests
`cd server && npm test` starts the server against a mock of Microsoft sign-in and Azure DevOps (no real accounts needed). `TEST_PG_URL=postgres://... npm test` runs the same tests on PostgreSQL.
