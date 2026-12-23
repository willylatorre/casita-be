import { serve } from "@hono/node-server";
import { SensorHistory } from "./history.js";
import { createApp } from "./app.js";
import { HomeAssistantAdapter, MockAdapter } from "./devices.js";
const mode = process.env.DEVICE_MODE ?? "mock";
if (!["mock", "home-assistant"].includes(mode)) throw new Error("Invalid DEVICE_MODE");
const token = process.env.CASITA_TOKEN ?? "";
const url = process.env.HA_URL;
const haToken = process.env.HA_TOKEN;
const switchIds = (process.env.HA_SWITCH_IDS ?? "").split(",").map(id => id.trim()).filter(Boolean);
if (switchIds.some(id => !/^switch\.[a-z0-9_]+$/.test(id))) throw new Error("Invalid HA_SWITCH_IDS");
if (mode === "home-assistant" && (!url || !haToken)) throw new Error("HA_URL and HA_TOKEN required");
const adapter = mode === "home-assistant" ? new HomeAssistantAdapter(url!, haToken!, switchIds) : new MockAdapter();
const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT");
const gatewayId = process.env.GATEWAY_ID ?? "casita-local";
if (!/^[a-z][a-z0-9-]{0,63}$/.test(gatewayId)) throw new Error("Invalid GATEWAY_ID");
const history = process.env.HISTORY_DB ? new SensorHistory(process.env.HISTORY_DB) : undefined;
const app = createApp(adapter, token, 15000, { usersJson: process.env.CASITA_USERS_JSON, gatewayId, history, mode });
if (adapter instanceof HomeAssistantAdapter) adapter.start();
history?.start(adapter);
const server = serve({ fetch: app.fetch, port, hostname: process.env.HOST ?? "127.0.0.1" });
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  if (adapter instanceof HomeAssistantAdapter) adapter.stop();
  server.close();
  if ("closeAllConnections" in server) server.closeAllConnections();
  await history?.close();
}
process.once("SIGTERM", () => { void shutdown().catch(() => { process.exitCode = 1; }); });
process.once("SIGINT", () => { void shutdown().catch(() => { process.exitCode = 1; }); });

