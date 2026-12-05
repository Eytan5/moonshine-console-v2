# MoonShine Console v2

DB-backed admin console for the MoonShine Minecraft mod bridge.

```
browser ──HTTPS/WSS──► server.js ◄──WSS (?token=MOD_TOKEN)── MoonShine mod
         /api/login, /ws/web              /ws/mod
         /api/keys/*  /api/license/validate
```

This is a **new** site. It does **not** replace or modify any old live console.

## Features

- Access-code login + session-gated web console
- WebSocket bridge `/ws/mod` (token auth) and `/ws/web` (session auth)
- Send chat / command / whisper to connected game clients
- Shared live command log (with `/login` `/reg` `/l` argument redaction on the feed)
- Presence: online game clients + web users
- **Server-authoritative license keys** (Postgres or local JSON)
  - Admin generates random `MS-XXXX-XXXX-XXXX` keys — **no HWID needed**
  - Key binds to HWID on first in-game activation
  - New key for same HWID revokes the previous active key
  - Disable / reset binding / delete from the console
  - Live push `{type:"license", ok:false, reason:"revoked"}` when a key is disabled and that client is online

## Environment

| Variable | Required | Meaning |
|---|---|---|
| `PORT` | platform | HTTP listen port (Koyeb/Fly set this; default `8787` locally / `8000` in Docker) |
| `HOST` | no | Bind address (default `0.0.0.0` — required in containers) |
| `ACCESS_CODE` | **yes** | Console login code |
| `MOD_TOKEN` | **yes** | Bridge secret the mod uses on `/ws/mod` |
| `DATABASE_URL` | prod | Postgres URL (Neon). If unset → local JSON under `DATA_DIR` |
| `DATA_DIR` | no | Local JSON store directory (default `./data`) |

Never commit `.env`. Never bake `ACCESS_CODE` into the jar — only `MOD_TOKEN` is baked for the bridge socket.

## Run locally

```bash
cp .env.example .env
# edit ACCESS_CODE and MOD_TOKEN
npm install
npm start
# open http://localhost:8787
```

Without `DATABASE_URL`, keys and logs persist under `./data/` (JSON) — good for box testing (`npm run verify`).

With Postgres / Neon:

```bash
export DATABASE_URL='postgresql://USER:PASS@ep-….eu-central-1.aws.neon.tech/neondb?sslmode=require'
# sql/schema.sql is applied automatically on boot
npm start
```

## Mod connection (for the mod team)

- **WS path:** `/ws/mod`
- **Auth:** `?token=<MOD_TOKEN>` or `Authorization: Bearer <MOD_TOKEN>`
- **DEFAULT_URL to bake** (after Koyeb deploy): `wss://<your-app>-<org>.koyeb.app/ws/mod`
  - Exact hostname is shown in the Koyeb dashboard after deploy (also supports a custom domain).
- **DEFAULT_TOKEN to bake:** the same value as server `MOD_TOKEN`
- License over the same socket:

```json
{ "type": "license", "key": "MS-....", "hwid": "..." }
```

Server replies `{ "type":"license", "ok": true }` or `{ "type":"license", "ok": false, "reason": "unknown|revoked|bound_elsewhere" }`.

Also: `POST /api/license/validate` with the same body.

The mod should keep a WS keepalive / reconnect (already typical) so the bridge stays useful when free hosts sleep and wake.

---

## Deploy (primary): Koyeb + Neon — free

**Recommended free stack:** Node app on **Koyeb** (WebSockets + Docker) + **Neon** (serverless Postgres via `DATABASE_URL`).

### A. Neon (database)

1. Create a free account at [neon.tech](https://neon.tech) and a new project (pick a region near your players, e.g. Frankfurt / EU).
2. Copy the connection string (**pooled** or direct — both work). It looks like:
   `postgresql://…@ep-….neon.tech/neondb?sslmode=require`
3. You do **not** need to run SQL by hand: on first boot the app applies `sql/schema.sql` (`license_keys`, `command_log`).

### B. Koyeb (app)

1. Push **this** folder to a **new private** Git repo (do not overwrite any old console repo).
2. In [Koyeb](https://www.koyeb.com): **Create Web Service** → deploy from that Git repo (or a container registry).
3. Builder: **Dockerfile** (repo root `Dockerfile`). Start command is already `node server.js`.
4. Instance: **Free**, region Frankfurt or Washington D.C., **1 instance** (single instance keeps WS presence / sessions coherent).
5. Port / networking:
   - Listen on `0.0.0.0` + `$PORT` (the app does this; Koyeb injects `PORT`).
   - Public HTTPS URL; WebSockets use the same host as `wss://…/ws/mod`.
6. Health check: HTTP `GET /api/health`.
7. Environment variables (Secrets / Env in the dashboard — never commit them):

| Key | Value |
|---|---|
| `ACCESS_CODE` | your console login code |
| `MOD_TOKEN` | bridge token (same string baked into the mod) |
| `DATABASE_URL` | Neon connection string from step A |
| `HOST` | `0.0.0.0` (optional; already default) |

8. Deploy. Open `https://<app>.koyeb.app`, log in with `ACCESS_CODE`, generate a key.
9. Bake into the mod:
   - `DEFAULT_URL = wss://<app>.koyeb.app/ws/mod` (use the real hostname from the dashboard)
   - `DEFAULT_TOKEN = <same MOD_TOKEN>`

### Free-tier honesty (read this)

**Neither free tier is magically “always-on with zero caveats.”**

| Layer | Free behavior | Effect on MoonShine |
|---|---|---|
| **Koyeb Free instance** | Scales to **zero after ~1 hour with no traffic**. Cannot disable. Cold start ~1–5 s. | An **active mod WebSocket** counts as held traffic and helps keep the service awake. If nobody is connected and nothing hits HTTP for an hour, the app sleeps; next connect wakes it (mod must reconnect). A cheap external ping to `/api/health` every ~45–50 min also keeps it warm. |
| **Neon Free** | Compute **suspends after ~5 min idle**. Cannot disable on Free. Wakes in a few hundred ms on the next query. Limited monthly CU-hours / transfer. | Fine for this app: the pool releases idle connections so Neon can sleep when quiet; the next license/key API call wakes it. Keeping Neon awake 24/7 with pings would burn Free CU-hours — **don’t**. |
| **True 24/7** | Needs a paid always-on compute (Koyeb paid instance with scale-to-zero off, or Fly Machine left running). | See Fly backup below if you add a card for always-on within free credit. |

**Practical free setup:** Koyeb + Neon works well when at least one mod client stays connected (or you ping `/api/health`). Expect occasional cold starts when everything has been idle. The mod’s reconnect + local last-known-good / revoke-cache behavior (PROTOCOL.md) covers brief downtime.

---

## Deploy (backup): Fly.io

Use when you want a Machine that stays up (Fly Free plan: ~$5/mo usage after adding a card — enough for a small always-on `shared-cpu-1x` ~$2.19/mo in cheap regions). Without a card you only get a tiny one-time credit.

```bash
# from this folder, after installing flyctl and logging in
fly launch --no-deploy --name moonshine-console-v2 --region fra
# edit fly.toml if needed (already sets min_machines_running = 1, auto_stop off)
fly secrets set ACCESS_CODE='…' MOD_TOKEN='…' DATABASE_URL='postgresql://…neon…/neondb?sslmode=require'
fly deploy --ha=false
```

Mod URL pattern: `wss://moonshine-console-v2.fly.dev/ws/mod` (or your Fly app hostname).

`fly.toml` is included. Still use **Neon** (or another Postgres) for `DATABASE_URL` unless you pay for Fly Postgres.

---

## Optional: Render

`render.yaml` is kept only as an optional Blueprint. **Not recommended** for the free path (Render free web sleeps quickly). Prefer Koyeb + Neon.

---

## Verify

```bash
npm run verify
```

Exercises: generate key → mod WS hello+license bind → admin disable → re-validate rejected → new key works → command + presence + log.

## Schema

See `sql/schema.sql` (Postgres / Neon compatible):

- `license_keys(key, hwid, status, player, version, created_at, bound_at, last_seen, online)`
- `command_log(...)` for the shared feed
