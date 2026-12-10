# ConnectWOL – implementation plan

ConnectWOL is a self-hosted Wake-on-LAN web app: unlimited devices, no accounts, no login, no analytics.
Browsers cannot send raw UDP, so the **server** sends the magic packet from a machine on the
same LAN as the targets. The browser UI (installable as a PWA) only talks to the app's own API.

## Architecture

```
Phone / laptop browser (PWA)  ──LAN / VPN──►  Next.js server on an always-on LAN host
                                              ├─ route handlers (Node.js runtime)
                                              ├─ SQLite file (better-sqlite3 + Drizzle)
                                              └─ node:dgram ──UDP broadcast/unicast──► sleeping PC
```

* **Next.js 16 (App Router), TypeScript strict.** Every route handler is `runtime = 'nodejs'`.
* **SQLite via better-sqlite3 + Drizzle ORM.** One file, zero services, synchronous driver (no
  async gaps inside transactions), prebuilt binaries for x64/arm64. Drizzle gives a typed schema
  that is the single source of truth for generated SQL migrations (`drizzle/`), applied at start-up.
* **Validation: zod 4**, with schemas in `src/lib/schemas.ts` shared by server and client.
* **Plain CSS with design tokens** (no UI framework): one distinctive identity, no third-party
  requests (fonts are the system stack), tiny bundle.
* **Tests: Vitest.** Unit tests for the MAC parser, packet builder, broadcast planning, UDP sender
  (real loopback sockets), TCP status probe, rate limiter; integration tests call the exported
  route handlers directly with `Request` objects against an in-memory database.

## Folder structure

```
src/
  app/                 routes: (app) devices/history/guide/settings/about, api/*
  components/          client UI (device list, forms, wizard, illustrations, nav)
  lib/                 isomorphic code: mac parser, zod schemas, brand, api client
  server/
    config.ts          env parsing
    db/                schema.ts, index.ts (lazy open + migrate)
    security/          same-origin check, client identity, rate limiter
    wol/               packet, network planning, dgram sender, TCP status probe
    services/          devices, history, settings (the only code that touches tables)
    http.ts            route wrapper: same-origin, rate limit, validation, error mapping
drizzle/               generated SQL migrations
public/                sw.js, offline.html, icons
tests/                 unit/ and integration/
```

## Data model

| table      | columns |
|------------|---------|
| `devices`  | id, name, mac (normalised), target, port (default 9), wake_mode (`local`/`remote`), broadcast?, secure_on?, icon?, color?, group_name?, status_port?, sort_order, created_at, updated_at |
| `wake_log` | id, device_id? (no FK: history outlives devices), device_name, mac, mode, destinations (JSON), repeat, result (`sent`/`partial`/`failed`), detail?, created_at |
| `settings` | key, value (JSON): `defaultPort`, `repeatCount` |

There are no user or session tables: the app has no accounts. (`drizzle/0001_remove_accounts.sql`
drops the two tables that the first version created.)

## API routes (all JSON; no authentication)

| route | purpose |
|-------|---------|
| `GET /api/health` | liveness for Docker |
| `GET/POST /api/devices` | list / create |
| `GET/PATCH/DELETE /api/devices/:id` | read / update / delete |
| `POST /api/devices/:id/duplicate` | duplicate |
| `POST /api/devices/:id/wake` (rate limited) | wake one device |
| `POST /api/wake` (rate limited) | wake a group (`{group}`) or a set (`{ids}`) |
| `POST /api/devices/reorder` | persist a new order |
| `POST /api/devices/status` (rate limited) | best-effort TCP probe for devices that have a status port |
| `GET /api/devices/export`, `POST /api/devices/import` | JSON backup / restore |
| `GET/DELETE /api/history` | wake log / clear |
| `GET/PUT /api/settings` | default port, repeat count |

## Security model

ConnectWOL has **no login**: anyone who can reach the address can use it. It is meant for a trusted
home network or a VPN, and a public reverse proxy must add its own authentication.

What the app enforces itself:

* **Same-origin only** on every state-changing request (`Sec-Fetch-Site`, falling back to
  `Origin` vs host) and JSON-only bodies, so another website cannot drive it through the browser.
  No CORS headers are ever sent.
* Rate limiting (in memory) on wake, group wake and status checks.
* Every input validated with zod; request bodies size-capped.
* Standard hardening headers and a restrictive CSP; `Cache-Control: no-store` on the API.
* No cookies and no stored credentials.

## Wake engine

* Packet = 6×`FF` + 16×MAC (+ SecureOn password) → 102 / 106 / 108 bytes.
* **Local mode:** broadcast sockets, bound per local interface, sent to the subnet-directed
  broadcast (explicit, derived from the target's subnet, or every interface's) *and*
  `255.255.255.255`.
* **Remote mode:** resolve host (DDNS ok) and send unicast.
* Each packet is repeated *N* times with a short delay; the UI only ever claims "sent", never "woke".
* Status check = TCP connect probe (connect → online, refused → host answered, timeout → no answer).

## Build order

1. Wake engine + unit tests → 2. DB → 3. API + integration tests → 4. Device UI →
5. Wizard → 6. Settings & import/export → 7. Docker, PWA, README. Run typecheck/lint/tests after each stage.
