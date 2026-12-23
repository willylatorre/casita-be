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
