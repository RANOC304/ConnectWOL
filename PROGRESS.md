# Progress

Legend: `[x]` done and verified · `[~]` done but not verifiable in this environment · `[ ]` not done

Plan, data model and API: see [docs/PLAN.md](docs/PLAN.md).

## Stage 0 – Scaffold
- [x] package.json, tsconfig (strict + noUncheckedIndexedAccess), next.config (standalone, CSP/security headers), eslint, vitest, .gitignore, .env.example
- [x] Library APIs checked against installed versions (Next 16.3.8 docs in node_modules, Drizzle 0.45 typings, better-sqlite3 13, zod 4.6)
- [x] TypeScript pinned to 5.9 and ESLint to 9 (typescript-eslint / eslint-config-next do not yet support TS 7 / ESLint 10)

## Stage 1 – Wake engine
- [x] MAC parser/normaliser: 5 notations + macOS short groups, rejects mixed separators, bad chars, wrong lengths, all-zero/broadcast
- [x] Magic packet builder incl. 4- and 6-byte SecureOn (102/106/108 bytes)
- [x] Destination planning: derived/explicit broadcast, per-interface binding, multi-NIC, remote unicast with DNS
- [x] UDP sender with repeats, tested against real loopback sockets
- [x] TCP status probe (connected / refused / timeout / DNS failure)

## Stage 2 – Database & request safety
- [x] Drizzle schema + generated migration (`drizzle/0000_init.sql`), lazy open + auto-migrate
- [x] Same-origin check, client identity, in-memory rate limiter. **No accounts**: the login/users/sessions system was built first and then removed on request (migration `0001_remove_accounts`)

## Stage 3 – API
- [x] Route wrapper (same-origin → rate limit → zod → uniform errors)
- [x] Devices (CRUD, duplicate, reorder), wake (single / group / ids), status, history, settings, import/export, health
- [x] Integration tests: every state-changing route rejects cross-site requests; DB has no account tables

## Stage 4 – Device UI
- [x] Design tokens (light/dark), base + component CSS, responsive shell (bottom tabs ↔ sidebar), logo, icon set
- [x] Device list: search, group chips, wake-all-in-group, wake animation, honest result messages, live status polling after a wake
- [x] Add / edit (live MAC feedback) / duplicate / delete / reorder; empty state and guide banner
- [x] Checked in a real browser: setup → add device → wake (listener received 3 × 106-byte packets) → status badge; mobile + light + dark

## Stage 5 – Setup wizard
- [x] 7 steps with original SVG diagrams / mock screens, OS tabs, copyable commands, persisted checklists
- [x] Step 6 embeds a real test-wake widget with status watching
- [x] Troubleshooting section; guide index with remembered progress; any step reopenable

## Stage 6 – Settings & backup
- [x] Theme (system/light/dark), default port, repeat count
- [x] Import / export UI (append or replace, all-or-nothing)
- [x] History page, About + privacy statement

## Stage 7 – Packaging
- [x] PWA manifest, generated icons (dependency-free script), service worker + offline page
- [x] Service-worker policy verified by unit tests in a sandbox (no API/HTML caching, offline fallback)
- [~] Service-worker *registration* could not be observed: the embedded browser used for UI checks refuses to register even a one-line worker
- [x] Dockerfile + docker-compose.yml (host networking) + docker-compose.desktop.yml; compose files validated with `docker compose config`
- [~] Docker **image build** not run: no Docker daemon available here. Standalone output was verified instead (native modules, migrations, headers; started from its own directory like the image does)
- [x] README (install, first run, Tailscale/WireGuard/reverse proxy, why not serverless, manual test checklist, limitations, privacy)

## Verification log (latest run)
- `npm run typecheck`: clean
- `npm run lint`: clean
- `npm test`: 322 tests across 13 files, all passing
- `npm run build` / `npm run dev` use webpack (Turbopack is blocked on this machine by an Application Control policy that stops the native SWC binary loading); `dev:turbo` / `build:turbo` are the opt-in alternatives
- `npm run dev` verified on port 3000: health 200, pages render, no files created outside `.next`
- Contrast: every text/UI colour pair in both themes meets WCAG AA (enforced by `tests/unit/contrast.test.ts`)
- Not verifiable here: waking real hardware, Docker image build, multi-NIC/VLAN behaviour, PWA install. Covered by the manual checklist in the README.
- Device form: mode ("Same network" / "Another network") is chosen first, warns when an internet address is used in Same-network mode (and a LAN address in Another-network mode); wake cards say where the packet went. Verified on a real adapter that the engine emits correct broadcasts (dummy MAC).
