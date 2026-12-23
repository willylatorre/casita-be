# Phase 3 deployment runbook

The default is one local gateway, no public ingress, with optional Hetzner monitoring. This is a deployment template, not a claim that either machine has been configured.

```mermaid
flowchart LR
  Phone["Adri / Anna iPhones"] -->|Tailnet HTTPS| Serve["Tailscale Serve on Pi"]
  Hetzner["Hetzner monitor"] -->|Tailnet HTTPS /ready| Serve
  subgraph Pi["Raspberry Pi OS 64-bit"]
    Serve -->|Loopback port 3000| Gateway["Casita container"]
    Gateway <-->|REST + WS via host bridge| HA["HA container :8123"]
    Gateway --> Data[("SQLite named volume")]
    HA <--> Devices["LAN / Bluetooth devices"]
  end
```

## 1. Prepare the Pi

Install Raspberry Pi OS 64-bit, Docker Engine + Compose plugin, BlueZ, and Tailscale using their official instructions. Use Ethernet and an updated OS. Clone this repo to a private working directory; check out a CI-passing commit. Run with a Docker-capable account (Docker access is effectively root). Do not expose Docker, ports 3000 or 8123 to the internet.

```sh
cp .env.example .env
chmod 600 .env
openssl rand -hex 32
openssl rand -hex 32
```

Set CASITA_USERS_JSON to a JSON object containing the two distinct generated secrets (one for each person); leave CASITA_TOKEN blank. Example syntax: CASITA_USERS_JSON='{"adri":"FIRST_GENERATED_SECRET","anna":"SECOND_GENERATED_SECRET"}'. Do not use example strings. Give each person their own token through a secure channel; no tokens in git, shell history or URLs. To revoke a user, remove or replace their credential and recreate the gateway. Existing streams close on restart. These are pre-provisioned equal-permission users, not password login or OAuth. For a test without hardware set DEVICE_MODE=mock.

Set GATEWAY_ID=home-pi. With real hardware set DEVICE_MODE=home-assistant, HA_URL=http://host.docker.internal:8123 and HA_TOKEN to a Home Assistant long-lived token. Leave HA_SWITCH_IDS empty until specific safe switches have been approved.

## 2. Home Assistant

The optional Linux-only HA profile runs the installation on the host network with access to D-Bus and Bluetooth capabilities, not blanket privileged mode. Follow the official [HA Container installation](https://www.home-assistant.io/installation/raspberrypi-other/) and [Bluetooth configuration](https://www.home-assistant.io/integrations/bluetooth/) if hardware needs further setup. Choose a tested HA_IMAGE tag/digest before production upgrades (the template defaults to stable). Do not start this profile if using an existing HA instance.

```sh
docker compose --profile ha up -d homeassistant
```

Open HA from the trusted LAN at port 8123 to onboard, add Hue and Kasa, enable Bluetooth and discover the SwitchBot sensors. Then configure HA_TOKEN and HA_URL above. HA OS users should run Casita on a separate Docker host and set HA_URL to the actual HA address. Avoid exposing HA ports beyond your trusted LAN.

## 3. Start, update or recover Casita

```sh
sh scripts/deploy.sh
docker compose ps
docker compose logs --tail 100 gateway
curl --fail http://127.0.0.1:3000/ready
```

The script deploys the checked-out revision, never pulls or deletes volume data. To upgrade, fetch and check out a known green commit, then rerun it. To roll back, check out the previous known-good commit and rerun it; keep a backup and check schema compatibility. Docker restarts on process / host restart. Healthcheck tests process liveness; readiness checks device connectivity and storage. An HA outage should not restart Casita in a loop. If HA is unavailable the script reports readiness failure but leaves the process running to reconnect.

The named history volume is persisted across container recreation, and HA configuration lives in its own volume. **Never run docker compose down -v on your home gateway.** Before upgrades, stop the gateway and back up the complete history volume, including SQLite sidecars; also back up HA separately. Store encrypted backups off-device and periodically test restoration. Mock and real history must use separate Compose project names/volumes so synthetic readings do not enter the real history.

## 4. Private remote access

Join Pi, both iPhones and (optionally) Hetzner to your private Tailscale network. Restrict grants/ACLs to the two household identities and authorized monitor host for gateway TCP 443; ensure other nodes have no unnecessary access. Enable MagicDNS and HTTPS certificates in your tailnet. On the Pi:

```sh
sudo tailscale serve --bg http://127.0.0.1:3000
tailscale serve status
```

Use the HTTPS hostname reported by Serve, not a guessed domain. Never use Funnel or public port forwarding. See [Tailscale Serve documentation](https://tailscale.com/docs/reference/tailscale-cli/serve). Test from each phone on cellular. The gateway and HA remain independent of Hetzner; the remote path needs tailnet and internet connectivity. In an internet outage, local HA and on-Pi Casita still work; independent LAN iOS access requires a separately configured local TLS endpoint (not implemented). Tailscale connectivity during a WAN outage is not guaranteed.

## 5. Optional Hetzner monitoring

The monitor is a private readiness probe, not a cloud data store or public relay. Register the Pi's Tailscale hostname as CASITA_GATEWAY_URL in /etc/casita/monitor.env on Hetzner. No household/HA credentials are needed. Restrict tailnet ACLs to the monitor's gateway HTTPS access. From the repo on Hetzner:

```sh
sudo install -m 755 scripts/monitor.sh /usr/local/bin/casita-monitor
sudo install -m 644 deploy/casita-monitor.service deploy/casita-monitor.timer /etc/systemd/system/
sudo mkdir -p /etc/casita
sudoedit /etc/casita/monitor.env
# Set CASITA_GATEWAY_URL=https://actual-pi-hostname.your-tailnet.ts.net
sudo systemctl daemon-reload
sudo systemctl enable --now casita-monitor.timer
sudo systemctl start casita-monitor.service
journalctl -u casita-monitor.service -n 20
```

A failed service records a nonzero exit and journal entry. Push notifications and a central registration service are not implemented; registration is static via gateway ID and monitor URL. No server-side relaying or public DNS is required.

## 6. Verification checklist

- Compose mock mode: readiness and authenticated history; restart and verify retained rows.
- Real mode: check both BLE sensors, Hue/Kasa state changes, allowlisted commands only, and reconnect after restarting HA.
- Unplug WAN temporarily: verify local HA and gateway continue to sample. Restore WAN and check cellular remote control.
- Check both users and revoke one test credential (recreate container), confirm its requests return 401.
- Verify the monitor reports outage when gateway stops and recovery when restarted.
- Test backup and restore before relying on historical data.

The fake HA WebSocket protocol tests and mock Compose deployment run without real hardware. They cannot validate BLE range, Home Assistant integration behavior, network ACLs or an actual Pi ARM64 installation.
