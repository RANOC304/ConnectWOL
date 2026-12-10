# ConnectWOL

Wake your computers from your phone, or from anywhere, with a self-hosted Wake-on-LAN app.

* **Unlimited devices.** Add, edit, duplicate, reorder, group, search, back up. No paywall, no cap.
* **One tap.** A big power button per computer, with a satisfying animation and honest feedback.
* **Guided setup.** A seven-step wizard (BIOS/UEFI, Windows/macOS/Linux adapter settings, Fast Startup, finding your MAC, testing, remote access) with original diagrams and a troubleshooting guide.
* **Private by design.** No accounts, no login, no analytics, no ads, no cloud. Everything lives in one SQLite file on your own server.
* **Installable.** Works as a PWA: add it to your phone's home screen.

> **No login.** ConnectWOL has no accounts and no password: you open it and your computers are there. That means **anyone who can reach its address can wake them**. Run it on your home network, or reach it through a VPN. Do not expose it to the open internet. If you must, put authentication in the reverse proxy in front of it ([see below](#b-https-reverse-proxy-with-a-password)).

> **Honesty note.** Wake-on-LAN has no acknowledgement. ConnectWOL can tell you that magic packets were *sent*, and, if you configure a status port, whether the computer starts *answering* afterwards. It can never prove a packet reached the network card. Whether a machine wakes depends on its hardware, firmware, OS settings and network. The in-app guide covers all of it.

---

## Contents

1. [How it works](#how-it-works)
2. [Why it cannot run on Vercel (or any serverless host)](#why-it-cannot-run-on-vercel-or-any-serverless-host)
3. [Install](#install): Raspberry Pi / Linux with Docker · Node.js without Docker · Docker Desktop
4. [First run](#first-run)
5. [Configuration](#configuration)
6. [Waking from anywhere](#waking-from-anywhere) and [Remote access](#remote-access): Tailscale · WireGuard · reverse proxy · port forwarding
7. [Security model](#security-model)
8. [Data, backups and upgrades](#data-backups-and-upgrades)
9. [Technology choices](#technology-choices)
10. [Development](#development)
11. [Manual testing checklist on a real network](#manual-testing-checklist-on-a-real-network)
12. [Known limitations](#known-limitations)
13. [Privacy statement](#privacy-statement)
14. [Contributing and license](#contributing-and-license)

---

## How it works

```
 phone / laptop browser (PWA)
        │  HTTPS or VPN
        ▼
 ┌─────────────────────────── always-on machine on your LAN ──────────────────────────┐
 │  ConnectWOL (Next.js, Node.js runtime)                                              │
 │   ├─ SQLite file  ← devices, wake history, settings                                 │
 │   └─ node:dgram ──► UDP magic packet ──► broadcast on the LAN (or unicast, remote)  │
 └──────────────────────────────────────────────────────────────────────────────────────┘
                                         ▼
                              sleeping computer's network card
```

A magic packet is 6 × `FF` followed by the target MAC repeated 16 times (102 bytes, plus an optional 4- or 6-byte SecureOn password). Browsers cannot send raw UDP, so the **server** sends it, from a machine on the same network as your computers.

* **Same network (default):** the packet is broadcast on the subnet of the target. ConnectWOL works out the subnet-directed broadcast address (or uses your override), binds one socket per network interface so multi-homed hosts use the right card, and also sends to `255.255.255.255`. Each packet is repeated (default 3×) because UDP is unreliable.
* **Another network:** the host name or DDNS name is resolved and the packet is sent unicast to that address and port, for example to a forwarded port on your home router. See [step 7 of the guide](#remote-access) for why that needs a static ARP entry.
* **Status check (optional):** the server tries a TCP connection to a port you choose (3389, 22, 445…). Accepted or refused means the computer answered; a timeout means no answer. It is labelled *best effort* everywhere because a firewall that drops packets looks like a machine that is off.

## Why it cannot run on Vercel (or any serverless host)

It is tempting to deploy a Next.js app to Vercel, Netlify or Cloudflare. **Don't**, for these reasons:

1. **Same-network wake-ups need to start inside your LAN.** A magic packet is normally a *local broadcast*. Serverless functions run in a provider's data centre, so they cannot reach your 192.168.x.x network, and broadcasts do not cross the internet.
2. **Browsers cannot send UDP, and serverless runtimes are a poor place to.** Edge runtimes have no UDP sockets at all, and ordinary serverless functions give you no control over networking and no guarantee that outbound UDP is allowed. A long-running Node.js process, as ConnectWOL is designed to be, is what the wake engine needs.
3. **The data would not persist.** ConnectWOL stores everything in a local SQLite file. Serverless file systems are ephemeral, and each invocation may run on a different machine.

What *does* work, and what a phone app like SupaWOL effectively does, is covered in [Waking from anywhere](#waking-from-anywhere): ConnectWOL runs as a normal long-running server on any machine you control (at home, or a small VPS), and either wakes computers locally through a VPN, or sends the packet over the internet to your router's public address and a forwarded port ("Another network" mode).

---

## Install

You need an always-on machine on the same network (ideally on **Ethernet**) as the computers you want to wake.

### Raspberry Pi or any Linux host, with Docker (recommended)

Docker's `network_mode: host` is what lets the container send UDP **broadcast** packets onto your real LAN. (In bridge mode the broadcast never leaves Docker's private network and Wake-on-LAN silently fails.)

```bash
# 1. Install Docker (skip if you have it) – https://docs.docker.com/engine/install/
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker "$USER"   # log out and in again afterwards

# 2. Get ConnectWOL
git clone <your repository URL> connectwol
cd connectwol

# 3. Optional: configure (port, reverse-proxy mode). The defaults work as they are.
cp .env.example .env
nano .env

# 4. Build and start
docker compose up -d --build
```

Open `http://<host-ip>:3000` from a phone or laptop on the same network. Data lives in the `connectwol-data` volume (`/data/connectwol.db` inside the container).

* Works on 64-bit Raspberry Pi OS (arm64) and x86-64. On 32-bit ARM the native modules compile from source, which takes a few minutes.
* The first build on a Raspberry Pi takes a while (several minutes) and the Next.js build is memory-hungry; on boards with little RAM, add swap or build the image on a bigger machine.
* The compose file uses `env_file` with `required: false`, which needs Docker Compose v2.24 or newer.
* Change the port with `PORT=` in `.env`. With host networking the `ports:` mapping does not apply.
* Logs: `docker compose logs -f`. Update: `git pull && docker compose up -d --build`.

### Node.js without Docker

Requires Node.js **22 or newer** (better-sqlite3 13 needs it).

```bash
git clone <your repository URL> connectwol && cd connectwol
npm ci
npm run build
DATABASE_PATH=./data/connectwol.db PORT=3000 npm start
```

To run it as a service on Linux, create `/etc/systemd/system/connectwol.service`:

```ini
[Unit]
Description=ConnectWOL
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=connectwol
WorkingDirectory=/opt/connectwol
Environment=NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0
Environment=DATABASE_PATH=/var/lib/connectwol/connectwol.db
EnvironmentFile=-/etc/connectwol.env
ExecStart=/usr/bin/npm start
Restart=on-failure
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
```

```bash
sudo useradd --system --home /var/lib/connectwol --create-home connectwol
sudo systemctl enable --now connectwol
```

On Windows or macOS this is also the way to run ConnectWOL **on a home PC/Mac that stays on**: the packets then really do leave your machine onto your LAN.

### Docker Desktop (Windows / macOS) or an internet server (VPS): bridge mode

Docker Desktop runs containers in a VM; `network_mode: host` there means the VM, not your computer. So:

| | Works | Does not work |
|---|---|---|
| Web UI, accounts, device list, history, import/export, the guide | ✔ | |
| “Another network” (unicast) wake to a routable address, e.g. a forwarded port on a DDNS name | ✔ | |
| “Same network” broadcast wake-up | | ✘ the broadcast stays inside the VM |
| Unicast to a LAN IP of a *sleeping* computer | | ✘ unreliable: nothing answers ARP (guide, step 7) |

Use `docker compose -f docker-compose.desktop.yml up -d --build` for this bridge-network mode. It is also the right file for a **VPS or cloud server** that wakes your home computer over the internet in *Another network* mode (see [Waking from anywhere](#waking-from-anywhere)). For a home server that wakes computers on its own LAN, use the main compose file on Linux, or run ConnectWOL directly with Node.js.

---

## First run

1. Open the app. There is nothing to sign up for: you land straight on **Your computers**, empty on a fresh install. Remember there is no login, so keep the address on your own network or behind a VPN.
2. Tap **Add a computer**: name, MAC address (any format), address and port. Advanced options cover the broadcast address, SecureOn password, a status-check port and “another network” mode.
3. New to Wake-on-LAN? Open the **Guide**: seven steps from BIOS settings to remote access, plus troubleshooting. It is optional, never forced, and any step can be reopened later. Step 6 sends a real test packet from inside the guide.
4. **Install it on your phone** (Settings → Install on your phone). Browsers only offer installing over HTTPS or `localhost`, so for a phone use a [VPN with HTTPS or a reverse proxy](#remote-access).

---

## Configuration

All environment variables are optional. See [`.env.example`](.env.example).

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | HTTP port. |
| `HOSTNAME` | `0.0.0.0` (Docker) | Bind address. |
| `DATABASE_PATH` | `./data/connectwol.db` (`/data/connectwol.db` in Docker) | SQLite file. Created on first start; migrations run automatically. |
| `TRUST_PROXY` | `false` | Trust `X-Forwarded-For` / `X-Forwarded-Host` (per-client rate limiting, origin check). **Only behind a reverse proxy you control.** |
| `ALLOWED_ORIGINS` | *(none)* | Extra origins allowed to call the API from a browser (comma separated). Rarely needed. |
| `NEXT_TELEMETRY_DISABLED` | set in the Dockerfile | Next.js's *build tool* has its own anonymous telemetry. Set `1` for local builds too (or run `npx next telemetry disable`). It is unrelated to the app, which sends nothing. |

In **Settings** (stored in the database): default UDP port and packet repeat count (1–10). The theme is stored per browser.

---

## Waking from anywhere

A phone app such as SupaWOL sends the magic packet **from the phone**, straight to your home's public address and a UDP port your router forwards to the computer. A web page cannot do that: browsers have no UDP. So ConnectWOL needs a small server to send the packet for you, and **that server has to be reachable from wherever you are**. There are two ways to set that up:

| | How it works | You need | Best for |
|---|---|---|---|
| **1. Server at home + VPN** | You reach ConnectWOL at home through Tailscale/WireGuard. It broadcasts on the LAN ("Same network" mode). | An always-on machine at home (Raspberry Pi, mini PC, NAS…) and a VPN. No port forwarding. | Most reliable. Nothing is exposed to the internet. |
| **2. Server anywhere + “Another network”** | ConnectWOL runs on any machine with internet (a cheap VPS, a cloud VM…) and sends the packet to `your-public-address:forwarded-port`, exactly like the phone app. | A UDP port forwarded on your router, a DDNS name (or stable public IP), and a static ARP / IP–MAC binding if the router forgets sleeping computers. | You have no always-on home machine, or you want the same setup as SupaWOL. |

**Setting up way 2** (what your device card needs):

1. On your router, forward an external **UDP** port (for example `17009`) to the computer's LAN IP on UDP port 9 (or to the broadcast address, if your router allows it). Give the computer a DHCP reservation, and add a static ARP / IP–MAC binding if the router has one. Without it a sleeping computer's entry expires and forwarded packets are dropped ([guide step 7](#remote-access) explains why).
2. In ConnectWOL add the computer with **Where is this computer? → Another network**, **Public IP or DDNS name** = your router's public address, **Forwarded UDP port** = `17009`.
3. Run ConnectWOL on a machine reachable from your phone (see the security warning below).

**Test it from outside your home.** From inside your own network, a packet addressed to your own public IP often never comes back in, because many routers do not support "NAT loopback" ("hairpin NAT"). A "Same network" test at home proves nothing about the remote path, and a "Another network" test at home may fail even when the remote path is fine. The easy honest test: connect the machine running ConnectWOL to your phone's hotspot, or run it on a VPS, and wake the computer from there.

> **Security.** ConnectWOL has no login. A ConnectWOL instance that anyone on the internet can open is a button that wakes your computer and shows your public address to everyone. If you host it on the internet (way 2), put it behind something that asks for a password or a private network: Tailscale (no public exposure at all), a Cloudflare Tunnel with Access, or a reverse proxy with basic auth ([Option B below](#b-https-reverse-proxy-with-a-password)).

## Remote access

The recommended pattern is to **reach ConnectWOL securely and let it send the packet locally** (way 1 above). Pick one.

### A. A VPN (safest)

Your phone joins your home network virtually; ConnectWOL is never exposed to the internet.

**Tailscale** (easiest):

```bash
# on the ConnectWOL host
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
sudo tailscale serve --bg 3000      # optional: HTTPS on your tailnet name, needed for PWA install
```

Install Tailscale on your phone, sign in to Tailscale with the same account, then open `http://<host-name>:3000` (or the HTTPS name from `tailscale serve`). When you use `tailscale serve`, set `TRUST_PROXY=true` so ConnectWOL sees each client's real address. Tailscale uses its own coordination service to connect your devices (traffic is end-to-end encrypted). ConnectWOL itself talks to nothing.

**WireGuard** (fully self-hosted): run a WireGuard server on your router or on the ConnectWOL host (PiVPN / wg-easy make this a guided install), add your phone, and open `http://<host-LAN-IP>:3000` while connected. You forward one UDP port for WireGuard itself and nothing else.

### B. HTTPS reverse proxy with a password

Use this if you want to open ConnectWOL from any browser without a VPN. **ConnectWOL has no login of its own, so the proxy in front of it must ask for a password** (or a client certificate). Without that, anyone who finds the address can wake your computers.

**Caddy** (HTTPS certificates are automatic):

```caddyfile
wol.example.com {
	basic_auth {
		# create the hash with:  caddy hash-password
		yourname $2a$14$REPLACE_WITH_THE_GENERATED_HASH
	}
	reverse_proxy 127.0.0.1:3000
}
```

**nginx:**

```nginx
server {
  listen 443 ssl http2;
  server_name wol.example.com;
  # ssl_certificate ... (e.g. from certbot)

  auth_basic           "ConnectWOL";
  auth_basic_user_file /etc/nginx/connectwol.htpasswd;   # create with: htpasswd -c /etc/nginx/connectwol.htpasswd yourname

  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host              $host;
    proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
  }
}
```

Then set `TRUST_PROXY=true` for ConnectWOL. This makes it trust the proxy's `X-Forwarded-For` (the right-most entry, the one your proxy appended) for per-client rate limiting, and `X-Forwarded-Host` for the origin check. **Never set it when the app is directly reachable**, or clients could forge those headers. Add HSTS at the proxy (`Strict-Transport-Security`) once HTTPS works.

### C. Port forwarding to the computer (SupaWOL-style)

Run ConnectWOL anywhere and wake the computer by sending a unicast packet to your home's public address and a forwarded UDP port (computer → *Another network*). This is the same thing a phone app does. See [Waking from anywhere](#waking-from-anywhere) for the full steps. It opens a UDP port on your router, and a sleeping computer's ARP entry on the router expires, so you need a static ARP / IP–MAC binding or the packet is dropped. The guide's step 7 explains both with diagrams. Prefer A or B when you can.

### Serverless hosting

See [above](#why-it-cannot-run-on-vercel-or-any-serverless-host): run ConnectWOL as a normal server process (a VPS or home machine), not on a serverless platform.

---

## Security model

**ConnectWOL has no login, no accounts and no passwords.** Whoever can reach the address can use every feature, including waking every computer you saved and exporting your device list (which contains SecureOn passwords, if you set any). The security model is therefore *network-level*: keep it on your home network or reach it over a VPN, and put authentication in a reverse proxy if it is ever published (see [Remote access](#remote-access)).

What the app itself still enforces:

* **Same-origin only.** Because there is no login, the thing to prevent is *another website* in your browser sending requests to ConnectWOL. Every state-changing request must pass a same-origin check (`Sec-Fetch-Site`, falling back to `Origin` vs host) and must be JSON, which browsers will not send cross-site without a CORS preflight that the app never approves. No CORS headers are ever sent, so other sites cannot read your data either.
* **Rate limiting** (in memory): wake 60/min, group wake 12/min, status checks 120/min, per client.
* **Validation:** every input is parsed with zod on the server (strict MAC/host/port rules, length caps, body-size caps: 64 KiB, 5 MiB for imports). Imports are all-or-nothing.
* **Headers:** a strict Content-Security-Policy (no third-party anything), `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy`, `Permissions-Policy`, and `Cache-Control: no-store` on all API responses.
* **Service worker:** never caches API responses or HTML, only versioned build assets and icons.
* **No cookies, no stored credentials.** The database holds only your devices, the wake history and two settings.

What it does *not* do: authenticate anyone, separate users, or audit who did what (the wake history records *what*, not *who*). The wake and status endpoints make the *server* send UDP / open TCP connections to addresses stored in the device list or typed into it (needed for remote mode), which is one more reason not to expose it publicly.

---

## Data, backups and upgrades

* **Where:** one SQLite file (WAL mode). In Docker: the `connectwol-data` volume. Otherwise `DATABASE_PATH`.
* **Back up devices:** Settings → *Export devices* downloads JSON (it includes SecureOn passwords, so keep it private). *Import* can add to or replace the list, and is all-or-nothing with per-entry error messages.
* **Back up everything:** copy the database file while the app is stopped (or use `sqlite3 connectwol.db ".backup backup.db"`).
* **Upgrade:** pull and rebuild. Schema migrations (`drizzle/`) are applied automatically on start.
* **Erase everything:** stop the app and delete the data volume/folder.

---

## Technology choices

* **Next.js 16 (App Router), TypeScript strict.** All route handlers run on the Node.js runtime (UDP/TCP and SQLite need it). Output is `standalone` for a small Docker image.
* **SQLite via better-sqlite3 + Drizzle ORM.** One file and zero services suits a self-hosted home tool; better-sqlite3's synchronous driver keeps transactions simple and race-free (reordering, duplicating and importing devices are single transactions) and ships prebuilt binaries for x64/arm64. Drizzle keeps the typed schema (`src/server/db/schema.ts`) as the single source of truth for generated SQL migrations.
* **zod 4.** One schema set (`src/lib/schemas.ts`) validates the same rules in the browser form and on the server.
* **Plain CSS with design tokens, system font stack.** No UI framework and no third-party requests. The colour tokens are tested against WCAG contrast.
* **Vitest** for unit and integration tests.

---

## Development

```bash
npm ci
npm run dev            # http://localhost:3000   (webpack; use npm run dev:turbo for Turbopack)
npm test               # unit + integration tests
npm run typecheck
npm run lint
npm run build && npm start
npm run db:generate    # after editing src/server/db/schema.ts: writes a new SQL migration to drizzle/
npm run icons          # regenerate PWA icons (dependency-free script)
```

Project layout:

```
src/app/            routes: (app) devices, history, guide, settings, about · api/*
src/components/     UI: device list/cards/form, guide (steps, diagrams), settings, shell
src/lib/            code shared by browser and server: MAC parser, zod schemas, API client, brand
src/server/         config · db · security (same-origin check, rate limits) · wol (packet, plan, send, status) · services
tests/              unit/ (parser, packet, planning, UDP/TCP on loopback, rate limiter, service worker, contrast)
                    integration/ (every API route against an in-memory database, incl. cross-site protection)
drizzle/            generated SQL migrations
docs/PLAN.md        architecture, data model and API plan
PROGRESS.md         build checklist and verification log
```

**Tests.** The wake engine is tested against real loopback UDP/TCP sockets: byte-exact packets, repeats, SecureOn, interface binding, partial failures. The integration tests call every exported route handler with real `Request` objects and assert that *each* state-changing route rejects cross-site browser requests (403) without changing anything, and that the database really has no account tables.

**Why webpack by default?** On Windows machines with an Application Control policy (corporate or locked-down laptops), the native SWC binary that Turbopack requires cannot load, and `next dev` fails with "Turbopack is not supported on this platform". `npm run dev` and `npm run build` therefore use webpack, which works everywhere. If your machine allows native binaries, `npm run dev:turbo` / `npm run build:turbo` use Turbopack. This only affects the build tooling.

If `npm run dev` ever fails with a missing file under `.next/`, delete the `.next` folder (it is generated output) and start again.

`next dev` can also try to write its own instructions into an `AGENTS.md` file at the project root. `agentRules: false` in `next.config.ts` turns that off, because this project does not want that file touched.

---

## AI agents (MCP)

Claude and Codex can start and control a local ConnectWOL through the MCP server in [`mcp/`](mcp/README.md).

---

## Manual testing checklist on a real network

Automated tests cannot see your NICs and router. Work through this once on your own network (tick as you go). For each wake test use a computer you have already prepared with the in-app guide.

**Install & first run**
- [ ] A fresh start opens straight onto an empty *Your computers* screen (no sign-up, no login page).
- [ ] The Guide is offered but not forced; any step can be reopened.

**Devices**
- [ ] Add a device using each MAC notation (`AA:BB:…`, `AA-BB-…`, `AABB.CCDD.EEFF`, plain hex). All save as `AA:BB:CC:DD:EE:FF`. Invalid ones show an error.
- [ ] Edit, duplicate (copy appears right after the original), reorder, delete.
- [ ] Search finds by name, address, MAC fragment and group. Group chips filter.

**Wake engine (on the ConnectWOL host, watch the wire)**
- [ ] `sudo tcpdump -ni any -X 'udp and (port 7 or port 9)'` while pressing the power button shows 3 datagrams of 102 bytes (106/108 with SecureOn), starting `ff ff ff ff ff ff`, to the subnet broadcast **and** `255.255.255.255`.
- [ ] On a host with several interfaces (Ethernet + Wi-Fi, VPN), the packet leaves from the interface that matches the computer's subnet.
- [ ] History shows each attempt; a failed attempt (disconnect the host's cable) shows a clear error.

**Actually waking (per computer)**
- [ ] From **sleep**: the computer wakes within ~30 s.
- [ ] From **hibernate**.
- [ ] From a full **shutdown** (Windows: Fast Startup off).
- [ ] Status check: with a status port set, the badge reads *No answer* while off, then *Online* shortly after waking.
- [ ] *Wake all* on a group wakes every member.
- [ ] Computer on another subnet: the *Broadcast address* override works.

**Remote**
- [ ] From a phone on mobile data via your VPN (Tailscale/WireGuard): open the app, wake a computer.
- [ ] Reverse proxy: HTTPS works, the proxy asks for its password *before* ConnectWOL loads, `TRUST_PROXY=true`; a second client gets its own rate-limit bucket.
- [ ] Port-forward + DDNS wake (*Another network*): works right after the computer sleeps. Retest after **30+ minutes** asleep, with and without a static ARP / IP–MAC binding (expect failure without it).

**PWA**
- [ ] Android Chrome/Edge: *Install app*. iOS Safari: *Add to Home Screen*. Launches full-screen with the icon.
- [ ] Stop the server: the installed app shows the “Can’t reach your server” page and *Try again* recovers when it is back.

**Backup & persistence**
- [ ] Export → delete all devices → Import: list restored in the same order. Importing the file twice adds nothing the second time.
- [ ] Restart the container/service: devices, history and settings survive.

**Security spot checks**
- [ ] From another device on the network, the app opens without any prompt (expected: there is no login), so confirm that the network you put it on is one you trust.
- [ ] `curl -i -X POST http://host:3000/api/devices -H 'Content-Type: application/json' -H 'Sec-Fetch-Site: cross-site' -d '{}'` → `403`.
- [ ] Browser dev-tools network tab: no requests to any other host, and no cookies set.

---

## Known limitations

* **No delivery confirmation.** A sent packet is not a woken computer. Status checks are best-effort heuristics.
* **Wi-Fi targets** can rarely be woken, and almost never from a full shutdown. A shut-down **Mac** cannot be woken this way.
* **Docker Desktop** cannot send LAN broadcasts (see [above](#docker-desktop-windows--macos-or-an-internet-server-vps-bridge-mode)).
* **Broadcasts do not cross routers.** The server must be on the same subnet as the computer (or have an interface on it); a per-device broadcast override covers multi-subnet hosts. Routers rarely forward directed broadcasts.
* **Remote unicast to a sleeping computer** needs a static ARP / IP–MAC binding on the router, and a VPN is far simpler.
* **No login.** Anyone who can reach the address can use it. A web page you visit could also try a *DNS rebinding* attack to make your browser talk to a no-login app on your LAN; the same-origin check cannot tell that apart from normal use. Keeping the app off networks you do not control, and letting a reverse proxy (or VPN) be the gate, is the real defence.
* **Rate limiting is in memory** (per process, reset on restart). Without a reverse proxy, the server cannot see client IPs, so the limits are effectively shared by everyone.
* **SecureOn passwords** are stored unencrypted in the database and exported JSON (they travel in clear text inside the packet anyway).
* **Host names:** mDNS names (`pc.local`) often do not resolve from inside Docker or on minimal Linux installs. Use IP addresses (with a DHCP reservation).
* **IPv6:** magic packets use IPv4 broadcast (IPv6 has no broadcast). IPv6 unicast works in *Another network* mode.
* **PWA install and the service worker** need HTTPS or `localhost`. Plain `http://192.168.x.x` works as a website but not as an installable app.
* **Not verified here:** the Docker image build and behaviour on a real LAN were not exercised in the development environment (no Docker daemon, no sleeping computer). Use the checklist above.

---

## Privacy statement

ConnectWOL has **no accounts, no login, no analytics, no tracking, no ads and no cloud service.** Everything stays on the machine that runs it.

**Stored on your server:** the computers you add (name, MAC, address, port, and optionally SecureOn password, icon, colour, group); a log of wake attempts (time, computer, result); your two settings (default port, packet repeats).

**Leaves your server:** only the magic packets you send and the optional TCP status probes to addresses you configured. No third-party scripts, fonts, images or trackers are loaded: the Content-Security-Policy forbids them.

**In your browser:** no cookies; your theme and a few dismissed-hint flags in local storage; a service worker that caches the app's own static files (never your data).

**Your control:** export your computers as JSON, delete anything in the app, clear the history, or delete the data folder to erase everything.

The same text is shown in the app under **Settings → About**.

## Contributing and license

See the [contributor guide](CONTRIBUTING.md) for bug reports and pull requests. ConnectWOL's original code is available under the [MIT License](LICENSE). [Third-party notices](THIRD_PARTY_NOTICES.md) cover its dependencies.
