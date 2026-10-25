# Athena sync server

Accounts and settings sync for the Athena desktop app. Plain Node 24 with the built-in `node:sqlite`
and `node:crypto`; no npm dependencies.

## What it stores

One SQLite file (`/data/athena-sync.db`):

- **users**: GitHub id and profile, or an email with a scrypt password hash.
- **sessions**: SHA-256 hashes of session tokens, never the tokens themselves. 180-day lifetime.
- **documents**: one JSON document per user and name (`preferences`, `projects`, `sessions`), each
  with a revision number. A write that names an older `baseRevision` is refused with `409`, so two
  devices cannot silently overwrite each other.

Files, repositories and full conversations are never sent here; see `docs/PRIVACY.md`.

## API

| Method and path | Auth | What it does |
| --- | --- | --- |
| `GET /health` | none | Liveness check |
| `POST /auth/github` `{ access_token }` | none | Verifies the token with GitHub and opens a session |
| `POST /auth/register` `{ email, password, name? }` | none | Creates an email account (when registration is open) |
| `POST /auth/login` `{ email, password }` | none | Opens a session |
| `POST /auth/logout` | bearer | Ends this session |
| `GET /me`, `DELETE /me` | bearer | Reads or deletes the account with all its data |
| `GET /sync` | bearer | Lists documents with revisions |
| `GET /sync/:doc`, `PUT /sync/:doc` `{ payload, baseRevision? }` | bearer | Reads or writes a document |

Login and registration are rate limited per IP. Bodies are capped at 2 MB.

## Configuration

Optional, in `.env` next to `compose.yaml` on the server (see `.env.example`):

- `REGISTRATION=closed` allows GitHub sign-in only.
- `MAX_USERS` caps accounts (default 100).
- `ALLOWED_GITHUB_LOGINS` limits GitHub sign-in to listed logins.

The desktop app reads `ATHENA_SYNC_SERVER` and `ATHENA_SYNC_GITHUB_CLIENT_ID` to point at another
server or GitHub OAuth App.

## Develop and deploy

```sh
npm test                 # node --test, no install needed
npm start                # PORT=8787, DATABASE_PATH=/data/athena-sync.db by default
deploy/deploy.sh         # rsync to the VPS, rebuild the container, wire nginx and TLS
```

On the VPS the container listens on `127.0.0.1:3050`; the host's nginx terminates TLS for
`athena.kondogardenal.shop`. Back up `/opt/athena-sync/data`.

## Remote relay

`/relay` is a WebSocket the desktop app and the phone both connect to. Each sends
`{"type":"hello","role":"desktop"|"mobile","token":"<session token>"}` first; the relay then passes
messages between the desktop and the phones of the same account only (desktop to phones, phones to
desktop), stamped with `from` and `device`. The desktop asks `POST /relay/pairing` for a single-use
code (two minutes) shown as a QR code; the phone trades it at `POST /relay/pair` for its own
session. The phone web app is served from `/m` (files in `web/`) with a strict CSP. nginx needs the
`/relay` location with the Upgrade headers (see `deploy/athena.kondogardenal.shop.conf`);
`deploy/deploy.sh` adds it to an existing vhost once.
