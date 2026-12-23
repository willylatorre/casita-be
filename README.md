# casita-be

First vertical slice: authenticated light discovery and control, using mock devices or Home Assistant (including Hue lights).

## Development
Node 22+. Run npm install, then export CASITA_TOKEN with a random secret of at least 24 characters and run npm run dev. Default mode is mock. Run npm test and npm run build.

## Real devices
Set DEVICE_MODE=home-assistant, HA_URL and HA_TOKEN (a Home Assistant long-lived access token). Run on the home network or over a private tunnel that can reach Home Assistant. Never commit tokens. Use HTTPS or an encrypted private tunnel for remote access. Do not expose the Home Assistant API directly to the internet.

## API
- GET /health (unauthenticated)
- GET /v1/devices
- POST /v1/devices/:id/control with JSON {"on":true,"brightness":70}

Both v1 endpoints require Authorization: Bearer <CASITA_TOKEN>. Device IDs are Home Assistant entity IDs. The control endpoint acknowledges a request; refresh device state to confirm.

## Scope
This is a light-only prototype. Cloud synchronization, local automation, persistent history, per-user auth, live event streaming and other device adapters are future milestones. The service can run locally; it is not yet a separate cloud relay. No deployment or real-device verification has been performed.
