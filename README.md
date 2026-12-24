# casita-be

Local-first home automation gateway. The iOS app is in [casita-ui](https://github.com/willylatorre/casita-ui).

## Architecture

Casita is local-first: the Raspberry Pi 5 (4 GB) is the always-on home gateway, while the existing Hetzner CX42 can optionally monitor the gateway over a private network. Home Assistant handles hardware integrations; Casita exposes a consistent device API.

```mermaid
flowchart LR
    subgraph Home["Home network"]
        subgraph Pi["Raspberry Pi 5 - planned installation"]
            API["Casita gateway<br/>Hono / TypeScript"]
            HA["Home Assistant"]
            API <-->|REST commands + WebSocket states| HA
        end
        Hue["Philips Hue bridge and lights"] <-->|LAN| HA
        Kasa["TP-Link Kasa plugs"] <-->|LAN| HA
        Living["SwitchBot Meter Plus<br/>Living room"] -->|BLE| HA
        Bedroom["SwitchBot Meter Plus<br/>Bedroom"] -->|BLE| HA
    end
    Phone["iPhones<br/>Casita SwiftUI + Tailscale"] <-->|Private HTTPS via Tailscale Serve| API
    Cloud["Hetzner CX42<br/>Optional readiness monitor"] -.->|Private HTTPS| API
    API -.->|Optional chat requests| AI["OpenAI Responses API"]
    API --> History[("Local SQLite history")]
```

Solid connections represent the intended local deployment using the existing gateway API and Home Assistant integrations, not verified hardware connections. Dashed connections are optional and not deployed. Home Assistant and Casita can run as separate containers on a suitable Raspberry Pi OS installation, or Casita can run separately from Home Assistant OS. See the [deployment guide](docs/deployment.md) for the Raspberry Pi OS + Compose option.

### Development before the hardware arrives

```mermaid
flowchart LR
    Client["curl / iOS simulator"] -->|Authenticated HTTP| Gateway["Casita gateway on Mac"]
    Gateway --> Mode{"DEVICE_MODE"}
    Mode -->|mock| Fixtures["Synthetic lights, plug and room readings"]
    Mode -->|home-assistant| HA["Home Assistant VM or reachable instance"]
    HA <-->|LAN| Devices["Hue / Kasa"]
```

Mock mode needs neither the Pi nor Home Assistant. The real-device path requires a configured Home Assistant instance and working network access.

### Device control and state updates

```mermaid
sequenceDiagram
    participant App as Casita client
    participant API as Casita gateway
    participant HA as Home Assistant
    participant Light as Hue light
    API->>HA: Authenticate WebSocket
    API->>HA: subscribe_events state_changed
    API->>HA: get_states
    HA-->>API: Initial snapshot
    App->>API: GET /v1/devices?kind=all
    API-->>App: Cached normalized devices
    App->>API: GET /v1/events?kind=all
    API-->>App: Initial snapshot
    App->>API: POST /v1/devices/:id/control
    API->>HA: REST light service
    HA->>Light: Set light state
    HA-->>API: Service response
    API-->>App: accepted: true
    Note over App,API: Accepted is not physical confirmation
    Light-->>HA: State changes
    HA-->>API: WebSocket state_changed
    API-->>App: Updated SSE snapshot
    Note over API,HA: Reconnect with backoff and fresh snapshot after disconnect
```

### Hardware and placement

| Hardware | Quantity | Role |
| --- | ---: | --- |
| Raspberry Pi 5 (4 GB) | 1 | Home gateway; ordered |
| SwitchBot Meter Plus | 2 | Living room and bedroom temperature/humidity; ordered |
| ESPHome Bluetooth proxy | 0 initially | Add one only if reception testing indicates a need |
| SwitchBot Curtain | 0 | Deferred |

For the 1,100 sq ft rental, start with a centrally positioned Pi, preferably connected via Ethernet, and test BLE readings in both rooms before purchasing a proxy. No thermostat or permanent appliance modifications are required.

## Development (no Raspberry Pi needed)

Node 22+. On macOS:

```sh
npm ci
cp .env.example .env
# Replace CASITA_TOKEN in .env with the output of: openssl rand -hex 32
node --env-file=.env --import tsx --watch src/index.ts
```

The server listens on localhost by default. In a second terminal:

```sh
set -a; source .env; set +a
curl -H "Authorization: Bearer $CASITA_TOKEN" 'http://localhost:3000/v1/devices?kind=all'
curl -N -H "Authorization: Bearer $CASITA_TOKEN" http://localhost:3000/v1/events
npm test
npm run build
```

CI runs npm ci, the TypeScript build, the test suite, a production dependency audit, Compose persistence verification, and a Docker build with a mock-mode HTTP smoke test on pushes to main and pull requests. The committed npm lockfile is used for both local development and Docker builds.

Mock mode includes two lights, one plug, and temperature/humidity readings for two rooms. Values are synthetic, not live measurements.

## Real devices

Run Home Assistant on the home network (a VM on the Mac during development or the Raspberry Pi when it arrives). Add Hue and Kasa integrations; manual IP configuration may be necessary in a VM. Add SwitchBot Bluetooth on a gateway with supported Bluetooth access. Set DEVICE_MODE=home-assistant, HA_URL, HA_TOKEN (a Home Assistant long-lived access token). HA_SWITCH_IDS is a comma-separated allowlist of safe switches, e.g. switch.desk_lamp. No real switches are exposed by default. All light entities and temperature/humidity sensors are currently discovered.

The example token is intentionally blank; the gateway rejects the legacy placeholder and short tokens. Never commit tokens. Use HTTPS or an encrypted private tunnel for remote access. Do not expose Home Assistant directly to the internet. For a trusted development network only, HOST=0.0.0.0 enables LAN access; prefer an encrypted tunnel when sending credentials. The Docker image listens on all container interfaces, so bind its host port privately.

## API

Machine-readable OpenAPI 3.1: GET /openapi.json (no credentials required). The specification is defined in src/openapi.ts.

All v1 endpoints require a bearer token. Use distinct per-person tokens in household mode; the legacy single token is supported for development and migration.

- GET /health (unauthenticated liveness)
- GET /ready (unauthenticated readiness; 503 when device service or history storage is unavailable)
- GET /v1/me (authenticated user identity)
- GET /v1/status (gateway ID, mode, device readiness, history status, last SQLite write and query duration in milliseconds, process RSS, uptime and event-loop delay since startup at 20ms resolution)
- GET /v1/history/:id?hours=24&bucket=raw (history for one sensor; 1–168 hours, Unix milliseconds, original units; optional 5m or 1h UTC-aligned aggregation with average in value plus min, max, count; gaps remain empty and units are never mixed)
- GET /v1/devices?kind=all (default kind=light for compatibility with the initial iOS prototype; other filters: switch, temperature, humidity)
- POST /v1/devices/:id/control with JSON {"on":true,"brightness":70} (brightness optional for lights only; sensors are read-only)
- GET /v1/events?kind=all (server-sent events; default all). Sends an initial devices snapshot and subsequent changed snapshots, heartbeat when unchanged, gateway_error when unavailable. Uses a single authenticated Home Assistant WebSocket subscription per gateway (mock mode emits changes in memory). Sends heartbeat every 15 seconds of inactivity. Reconnect to obtain a fresh snapshot. No event replay.

The adapter maintains an incremental normalized-device cache shared by all clients; irrelevant or unchanged events do not wake SSE clients. The gateway subscribes before requesting the initial state snapshot, buffers concurrent changes, and invalidates its cache on disconnect. It reconnects with exponential backoff (1–30 seconds), reauthenticates, and resynchronizes. Application-level ping/pong detects silent disconnects. GET /v1/devices returns 502 until the cache is synchronized; SSE sends gateway_error and recovers with a fresh snapshot. REST commands still use the Home Assistant service API.

Device IDs are Home Assistant entity IDs. Temperature units are preserved from Home Assistant. An accepted command is not confirmation of the physical state; refresh or wait for the next snapshot.

## Scope

This is a single-household gateway prototype, not a public cloud relay. Household users have separate static tokens with equal permissions; rotation requires a gateway restart. Local history stores one sample per sensor per minute, retains 30 days and does not replicate to Hetzner. Private access and monitoring are documented but not deployed. Local automation and additional adapters are future milestones. The existing iOS prototype still uses the light-only API. No deployment or real-device verification has been performed.

## Future devices

- Midea 10,000 BTU U-shaped window inverter AC, purchased July 2026 (2026 product version, SmartHome app). Exact model number and compatible HA integration to confirm in summer; no AC commands implemented.
- Blink doorbell, Petcube 360, Apple TV, LG TV and Samsung laundry: pending integration research and testing.

## Virtual home (Phase 4)

Run without hardware using DEVICE_MODE=simulator. The legacy mock mode remains unchanged. See [simulator guide](docs/simulator.md) for the capability catalog, scenarios, history and automations. Real mode continues to expose only the existing verified API domains; simulator actions never reach Home Assistant.

## Optional chat

Set OPENAI_API_KEY and OPENAI_MODEL in the gateway process environment and restart. Chat uses Vercel AI SDK (`ai` and `@ai-sdk/openai`) with strict structured output. Use a model supporting strict JSON Schema on the Responses API. Keep credentials out of source control and the iPhone. When either variable is absent the endpoint returns 503. Enabling this allows all authenticated household users to incur API charges. Each user can send ten requests per minute per process.

POST /v1/chat takes a message (1–1200 characters) and an optional history of up to six user/assistant turns with role and text. Each call sends these and a current device snapshot including IDs, room and device names and states to OpenAI with store set to false. No API calls occur just from opening the sheet. The gateway does not persist transcripts. Review provider data policies before enabling.

The response contains answer and actions. A plan can propose up to eight light or switch power changes, with optional brightness for dimmable lights. Proposals never execute inside chat. After explicit review the app submits individual requests to the existing control endpoint. These are sequential and can partially succeed. No schedules, appliance start commands or direct Home Assistant service calls are exposed through the model.

### Streaming chat
POST /v1/chat/stream accepts the same body and authorization as /v1/chat, sharing the same rate limit. It streams server-sent events: preview contains only a provisional answer string (replace the previous preview), result contains the entire schema- and capability-validated answer and action list, and error is terminal. Treat EOF before result as incomplete. Never apply a preview. The client can close the stream to abort generation; the server also bounds generation to 30 seconds. The existing non-streaming endpoint remains available for older clients. No action executes in either endpoint.


## Connect Casita to ChatGPT (MCP)

Casita includes an opt-in, stateless Streamable HTTP MCP server at `POST /mcp`, using the official TypeScript MCP SDK. It shares the existing device adapter and history store. It does not require an OpenAI API key or the in-app chat endpoint. The Raspberry Pi is not required in simulator mode.

```mermaid
flowchart LR
    GPT["ChatGPT custom MCP plugin"] -->|OAuth consent / access token| IdP["OAuth 2.1 authorization server"]
    GPT -->|HTTPS MCP + access token| MCP["Casita /mcp"]
    MCP -->|Cached JWKS / verify JWT| IdP
    MCP --> Gate["Read scope + subject allowlist<br/>Write scope + device allowlist"]
    Gate --> Adapter["Shared Casita device adapter"]
    Gate --> DB[("SQLite sensor history")]
    Adapter -->|simulator or real| HA["Simulator / Home Assistant"]
```

| MCP tool | Access | Purpose |
| --- | --- | --- |
| `list_devices` | Read | Paginated current device states with room IDs and control availability |
| `get_device` | Read | Current state by exact device ID |
| `get_sensor_history` | Read | Hourly temperature/humidity readings, up to 168 hours |
| `set_device_power` | Write | Explicitly approved lights/switches only, optional light brightness |

Camera and doorbell states, footage, account credentials, user favorites and raw Home Assistant services are not exposed. Writes are absent by default and only appear for an authorized connection when an explicit device allowlist is configured. A successful write is an accepted command, not confirmation of hardware state. Simulator outputs are marked as simulated. The gateway limits request bodies to 32 KiB, requests to 120/minute and concurrent authenticated MCP requests to eight per process. Device listing is paginated in groups of 50; history is hourly to bound response size.

### ChatGPT setup (OAuth)

For private household data, connect ChatGPT using OAuth, not anonymous access. Casita is an OAuth **resource server**; it does not issue login credentials. Configure an external OAuth 2.1 authorization server that supports ChatGPT's client registration and PKCE requirements (see [OpenAI's authentication guide](https://developers.openai.com/plugins/build/auth)). Its access tokens must be signed JWTs (RS256 or ES256) with an exact issuer, audience matching the MCP URL, expiry, issued-at time, subject and space-separated `scope` claim. Configure `casita:read` and optionally `casita:write` as API scopes. Use short token lifetimes and limit authorized users in the identity provider as well.

Set these environment variables on the gateway (Coolify or Compose):

```dotenv
CASITA_MCP_AUTH=oauth
CASITA_MCP_RESOURCE=https://casa.adrianlatorre.com/mcp
CASITA_MCP_ISSUER=https://your-issuer.example/
CASITA_MCP_JWKS=https://your-issuer.example/.well-known/jwks.json
CASITA_MCP_SUBJECTS=exact-adri-sub,exact-anna-sub
# Initially leave empty (read-only):
CASITA_MCP_WRITE_IDS=
```

Use the issuer's actual discovery values, including any trailing slash. Use exact stable subject IDs, not email addresses. The resource also publishes OAuth protected-resource metadata at `/.well-known/oauth-protected-resource/mcp`. Set the external provider's API audience to the exact resource URL, configure the ChatGPT OAuth registration and redirects according to its current documentation, and deploy behind HTTPS. Keep the gateway's normal iOS authentication separate.

In ChatGPT on the web, open Plugins, choose **Add custom MCP server**, enter the name Casita and the MCP URL, select OAuth, then install and authorize the plugin. See [Connect a custom MCP server](https://developers.openai.com/api/docs/guides/custom-mcp-server) for the current flow and account/workspace requirements. Test with read-only prompts (e.g. “What is the temperature in the living room?”) while the gateway is in simulator mode. For writes, add only individually reviewed IDs such as `light.bedroom` to `CASITA_MCP_WRITE_IDS` and grant the write scope in the provider. Do not approve plugs powering heaters, kitchen appliances or other hazardous loads. Reauthorize after expanding scopes.

The external identity provider and live ChatGPT account linking must be configured and verified separately. No anonymous fallback is supported.

### Local MCP development (static bearer)

For MCP clients that support an explicit Authorization header, set `CASITA_MCP_AUTH=bearer` and a distinct `CASITA_MCP_TOKEN` from `openssl rand -hex 32`. This is intended for trusted development clients, not ChatGPT OAuth account linking. Keep the gateway on localhost or HTTPS and never put the token in a URL. Example protocol request:

```sh
curl -sS http://127.0.0.1:3000/mcp \
  -H "Authorization: Bearer $CASITA_MCP_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

To disable MCP, unset `CASITA_MCP_AUTH` and restart. Rotate the dedicated token or revoke OAuth access if necessary. MCP is documented here separately from the REST OpenAPI specification because its tools are discovered through the MCP protocol.

## Wifi (Tractive)
 
A dedicated household pet API exposes battery, activity, rest, sleep, coarse home/away state and charging/power-saving status. Two independent, explicitly configured switch controls set the collar LED and live tracking. It reads the existing HA WebSocket cache by entity ID, without additional network polling. See [Tractive setup and optional walk automations](docs/tractive.md) for the actual configuration and HA YAML templates. These routines are not deployed until the hardware is tested. Pet data and collar control are intentionally excluded from MCP and chat.

```mermaid
flowchart LR
    Collar["Wifi's Tractive collar"] --> Tractive["Tractive cloud"]
    Tractive <-->|Official integration| HA["Home Assistant"]
    HA -->|Existing state WebSocket| Cache["Casita cached entities"]
    Cache -->|Authenticated summary| Phone["Wifi tab"]
    Phone -->|LED / tracking commands| API["Casita pet API"]
    API -->|Approved HA switch ID| HA
    HA -.->|Optional local walk routines| Tractive
```
