# ConnectWOL MCP server

Lets Claude and Codex start the local ConnectWOL app and do what its UI does: manage computers, wake them, check who is online, read history, change settings, back up, and read the setup guide. Local only (stdio).

## Setup

Needs Node.js 22+ and the app's dependencies. `--ignore-scripts` stops npm from compiling `better-sqlite3` (which needs C++ build tools); its bundled prebuilt module is used.

```powershell
npm ci --ignore-scripts
```

```powershell
npm --prefix mcp ci
```

```powershell
npm --prefix mcp run build
```

Replace `<repo>` below with the absolute path of this repository.

**Claude Code** (terminal and desktop Code tab):

```powershell
claude mcp add --scope user connectwol -- node <repo>/mcp/dist/index.js
```

**Claude Desktop** chat: add to `claude_desktop_config.json` (Settings → Developer → Edit Config), then restart the app:

```json
{ "mcpServers": { "connectwol": { "command": "node", "args": ["<repo>/mcp/dist/index.js"] } } }
```

**Codex**: add to `~/.codex/config.toml` (or `codex mcp add connectwol -- node <repo>/mcp/dist/index.js`, which rewrites the file):

```toml
[mcp_servers.connectwol]
command = "node"
args = ["<repo>/mcp/dist/index.js"]
tool_timeout_sec = 120
```

Check with `claude mcp list` or `codex mcp list`.

## How the agent uses it

1. `connectwol_app_start`: starts the app on `http://127.0.0.1:3000`, building it first when the code changed. If an app is already running there, it is used as it is.
2. Any other tool.

The app keeps running after the agent session ends, until `connectwol_app_stop` or a reboot. Only an app started by this server can be stopped by it. Logs are in `mcp/.runtime/`.

## Tools

| Tool | Does | Risk |
|---|---|---|
| `connectwol_app_status` / `_start` / `_stop` | Run the app | read / write |
| `connectwol_devices_list` / `_get` | List, search, filter by group | read |
| `connectwol_devices_wake` | Wake some computers or a group | write |
| `connectwol_devices_check_online` | Status-port check | read |
| `connectwol_devices_add` / `_update` / `_duplicate` / `_reorder` | Edit the list | write |
| `connectwol_devices_delete` | Delete one | destructive |
| `connectwol_devices_export` | Save a JSON backup file | read |
| `connectwol_devices_import` | Add from a file or list | write |
| `connectwol_devices_replace_all` | Replace the whole list | destructive |
| `connectwol_history_list` / `_clear` | Wake history | read / destructive |
| `connectwol_settings_get` / `_update` | Default port, repeat count | read / write |
| `connectwol_guide_read` | Setup guide, troubleshooting, about | read |

Destructive tools first answer with a preview and a token; the second call with that token executes.

## Environment variables (all optional)

| Name | Effect |
|---|---|
| `CONNECTWOL_URL` | App address, default `http://127.0.0.1:3000` (local only) |
| `CONNECTWOL_BIND` | Interface the app listens on, default `127.0.0.1`. `0.0.0.0` lets a phone on the LAN open it |
| `CONNECTWOL_DATABASE_PATH` | Database file, default the app's `data/connectwol.db` |
| `CONNECTWOL_DIR`, `CONNECTWOL_RUNTIME_DIR` | App folder; folder for pid and logs |
| `APPMCP_MODE` | `safe` (default), `readonly` (read tools only; start the app yourself), `full` (no confirmation) |
| `APPMCP_FILES_DIR`, `APPMCP_INPUT_DIRS` | Where exports are saved (default `Downloads/connectwol-mcp-files`); other folders imports may read |

## Assumptions

- Waking is a normal write, not a confirmed action: it is the point of the app.
- The agent-started app listens on this computer only (see `CONNECTWOL_BIND`).
- SecureOn passwords are never shown to the model; export files contain them.
- Theme, PWA install and guide checkmarks are excluded: they live in one browser.

## Coverage and tests

29 of 29 in-scope capabilities verified: [coverage/COVERAGE.md](coverage/COVERAGE.md). `coverage/plan.json` is the smoke plan. Run it only against a throwaway instance (it replaces the device list): set `CONNECTWOL_URL=http://127.0.0.1:3999`, a temporary `CONNECTWOL_DATABASE_PATH` and `CONNECTWOL_RUNTIME_DIR`, call `connectwol_app_start`, then run the plan with the `app-to-mcp` skill's `mcp_probe.py smoke --allow-writes`.
