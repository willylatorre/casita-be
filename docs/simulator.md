# Virtual home

Use DEVICE_MODE=simulator with the existing authenticated Compose gateway, or run Node in simulator mode. The seven legacy mock devices remain unchanged in mock mode; the simulator contains 15 synthetic entities including the two SwitchBot battery readings, TVs, Midea climate, laundry, doorbell and Petcube status. No real device discovery or video feed occurs. Room placements are illustrative and editable; the Midea starts unavailable for winter.

```mermaid
flowchart LR
  App["iOS or curl"] --> API["Casita API + SSE"]
  API --> Sim["Simulator adapter"]
  Sim --> Fixtures["Virtual lights, plugs, sensors, media, climate, laundry, doorbell, camera"]
  Sim --> Rules["Simulation automation engine"]
  Rules --> Sim
  API --> Store[("Room / favorite metadata")]
  Sim --> History[("Synthetic history")]
```

Set DEVICE_MODE=simulator in .env and run sh scripts/deploy.sh. Compose stores simulator history and household metadata in separate .simulator database files, never in real-mode databases. Mock mode and real mode should continue to use distinct Compose projects as documented. Authentication is unchanged.

All routes below require a Bearer token. GET /v1/devices defaults to lights for legacy clients; kind=all includes all virtual entities. GET /v1/events supports the new kind filters. GET /v1/home returns rooms and device capabilities; displayName and room are shared, favorites are per authenticated user. Refresh the catalog after editing metadata; device state SSE does not broadcast metadata changes.

| Endpoint | Example JSON |
|---|---|
| PUT /v1/rooms/kitchen | {"name":"Kitchen"} |
| PATCH /v1/devices/light.bedroom/preferences | {"name":"Reading light","roomId":"kitchen","favorite":true} |
| POST /v1/devices/light.bedroom/action | {"type":"power","on":true} |
| POST /v1/devices/light.bedroom/action | {"type":"color","hex":"#ffcc99"} |
| POST /v1/devices/media_player.lg_tv/action | {"type":"playback","playing":true} (first turn on) |
| POST /v1/simulator/scenario | {"type":"sensor","id":"sensor.bedroom_temperature","value":24} |
| POST /v1/simulator/scenario | {"type":"availability","id":"climate.midea_ac","available":true} |
| POST /v1/devices/climate.midea_ac/action | {"type":"climate","targetC":22,"mode":"cool","fan":"auto"} |
| POST /v1/simulator/scenario | {"type":"doorbell","ring":true,"motion":true} |
| POST /v1/simulator/scenario | {"type":"laundry","remainingMinutes":35} |
| POST /v1/simulator/scenario | {"type":"connection","online":false} (true to restore) |
| POST /v1/simulator/seed-history | no body; 96 quarter-hour fixture samples over 24h |

Use existing /v1/history/:id with bucket=5m or 1h to inspect synthetic history. Never interpret these as household measurements. Seed writes in one transaction; existing minute-keyed samples are not overwritten.

## Automations

Simulated rules are deliberately in memory and disabled outside simulator mode. Up to 32 rules, evaluated every five seconds and after injected scenarios. Threshold rules establish a baseline on the first available Celsius reading, then fire on crossing above the threshold; unavailable readings reset the baseline. Scheduled rules use UTC hour/minute, at most once per matching minute while running; no catch-up after downtime. No real appliance commands, persistent rule scheduler or remote media/video support yet.

PUT /v1/automations/warm-room:

```json
{"name":"Warm room","enabled":true,"trigger":{"type":"temperature","sensorId":"sensor.bedroom_temperature","aboveC":25},"targetId":"climate.midea_ac","action":{"type":"power","on":true}}
```

Enable virtual AC availability before experimenting. Inject values below then above 25. GET /v1/automations reports last outcome; DELETE /v1/automations/warm-room removes the rule. Schedule trigger example: {"type":"schedule","hour":23,"minute":0}. Rules reset on gateway restart; room preferences persist if HOME_DB is configured. Before real automations, add durable rules, time-zone handling, safety allowlists, and hardware verification.

The machine-readable API is GET /openapi.json. All other existing endpoints remain compatible.
