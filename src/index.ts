import { monitorEventLoopDelay } from "node:perf_hooks";
import { SimulatorAdapter } from "./simulator.js";
import { HomeStore } from "./home.js";
import { AutomationEngine } from "./automations.js";
import { serve } from "@hono/node-server";
import { SensorHistory } from "./history.js";
import { petEntities } from "./pet.js";
import { mcpOptions } from "./mcp.js";
import { createApp } from "./app.js";
import { HomeAssistantAdapter, MockAdapter } from "./devices.js";
const mode = process.env.DEVICE_MODE ?? "mock";
if (!["mock", "home-assistant", "simulator"].includes(mode)) throw new Error("Invalid DEVICE_MODE");
const token = process.env.CASITA_TOKEN ?? "";
const url = process.env.HA_URL;
const haToken = process.env.HA_TOKEN;
const switchIds = (process.env.HA_SWITCH_IDS ?? "").split(",").map(id => id.trim()).filter(Boolean);
if (switchIds.some(id => !/^switch\.[a-z0-9_]+$/.test(id))) throw new Error("Invalid HA_SWITCH_IDS");
if (mode === "home-assistant" && (!url || !haToken)) throw new Error("HA_URL and HA_TOKEN required");
const tractiveEntities = petEntities(process.env.HA_TRACTIVE_ENTITIES_JSON);
if ([tractiveEntities?.led, tractiveEntities?.liveTracking].some(id => id && switchIds.includes(id))) throw new Error("Keep Tractive controls out of HA_SWITCH_IDS");
const adapter = mode === "home-assistant" ? new HomeAssistantAdapter(url!, haToken!, switchIds) : mode === "simulator" ? new SimulatorAdapter() : new MockAdapter();
const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT");
const gatewayId = process.env.GATEWAY_ID ?? "casita-local";
if (!/^[a-z][a-z0-9-]{0,63}$/.test(gatewayId)) throw new Error("Invalid GATEWAY_ID");
const isolatedPath = (path: string) => mode === "simulator" && path !== ":memory:" ? path + ".simulator" : path;
const history = process.env.HISTORY_DB ? new SensorHistory(isolatedPath(process.env.HISTORY_DB)) : undefined;
const home = new HomeStore(isolatedPath(process.env.HOME_DB ?? ":memory:"), mode === "simulator");
const automations = adapter instanceof SimulatorAdapter ? new AutomationEngine(adapter) : undefined;
const eventLoop = monitorEventLoopDelay({ resolution: 20 });
const runtime = () => ({
  rssBytes: process.memoryUsage().rss,
  uptimeSeconds: process.uptime(),
  eventLoopP95Ms: eventLoop.count ? eventLoop.percentile(95) / 1e6 : null,
  eventLoopMaxMs: eventLoop.count ? eventLoop.max / 1e6 : null
});
const chat = process.env.OPENAI_API_KEY && process.env.OPENAI_MODEL
  ? { key: process.env.OPENAI_API_KEY, model: process.env.OPENAI_MODEL } : undefined;
const app = createApp(adapter, token, 15000, { chat, petEntities: tractiveEntities, mcp: mcpOptions(process.env), usersJson: process.env.CASITA_USERS_JSON, gatewayId, history, mode, runtime, home, automations });
eventLoop.enable();
if (adapter instanceof HomeAssistantAdapter) adapter.start();
history?.start(adapter);
automations?.start();
const server = serve({ fetch: app.fetch, port, hostname: process.env.HOST ?? "127.0.0.1" });
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  eventLoop.disable();
  if (adapter instanceof HomeAssistantAdapter) adapter.stop();
  server.close();
  if ("closeAllConnections" in server) server.closeAllConnections();
  await automations?.stop();
  await history?.close();
  home.close();
}
process.once("SIGTERM", () => { void shutdown().catch(() => { process.exitCode = 1; }); });
process.once("SIGINT", () => { void shutdown().catch(() => { process.exitCode = 1; }); });


