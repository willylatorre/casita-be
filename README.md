# casita-be

Local-first home automation gateway. The iOS app is in [casita-ui](https://github.com/willylatorre/casita-ui).

## Development (no Raspberry Pi needed)

Node 22+. On macOS:

```sh
npm install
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

Mock mode includes two lights, one plug, and temperature/humidity readings for two rooms. Values are synthetic, not live measurements.

## Real devices

Run Home Assistant on the home network (a VM on the Mac during development or the Raspberry Pi when it arrives). Add Hue and Kasa integrations; manual IP configuration may be necessary in a VM. Add SwitchBot Bluetooth on a gateway with supported Bluetooth access. Set DEVICE_MODE=home-assistant, HA_URL, HA_TOKEN (a Home Assistant long-lived access token). HA_SWITCH_IDS is a comma-separated allowlist of safe switches, e.g. switch.desk_lamp. No real switches are exposed by default. All light entities and temperature/humidity sensors are currently discovered.

Never commit tokens. Use HTTPS or an encrypted private tunnel for remote access. Do not expose Home Assistant directly to the internet. For a trusted development network only, HOST=0.0.0.0 enables LAN access; prefer an encrypted tunnel when sending credentials. The Docker image listens on all container interfaces, so bind its host port privately.

## API

All v1 endpoints require Authorization: Bearer <CASITA_TOKEN>.

- GET /health (unauthenticated liveness)
- GET /v1/devices?kind=all (default kind=light for compatibility with the initial iOS prototype; other filters: switch, temperature, humidity)
- POST /v1/devices/:id/control with JSON {"on":true,"brightness":70} (brightness optional for lights only; sensors are read-only)
- GET /v1/events?kind=all (server-sent events; default all). Sends an initial devices snapshot and subsequent changed snapshots, heartbeat when unchanged, gateway_error when unavailable. Polls every five seconds per connected client; reconnect to obtain a fresh snapshot. No event replay.

Device IDs are Home Assistant entity IDs. Temperature units are preserved from Home Assistant. An accepted command is not confirmation of the physical state; refresh or wait for the next snapshot.

## Scope

This is a single-household gateway prototype, not yet a separate cloud relay. Shared bearer-token auth is temporary; individual users, secure remote gateway synchronization, persistent history, local automation, push-based HA subscriptions and additional adapters are future milestones. The existing iOS prototype still uses the light-only API. No deployment or real-device verification has been performed.
