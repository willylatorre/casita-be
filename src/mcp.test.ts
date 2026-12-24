import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SensorHistory } from "./history.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPair, SignJWT } from "jose";
import { createApp } from "./app.js";
import { MockAdapter } from "./devices.js";
import { SimulatorAdapter } from "./simulator.js";
import { mcpOptions, validateOAuthToken, type McpOptions } from "./mcp.js";

const apiToken = "a".repeat(64);
const token = "b".repeat(64);
const bearer = (writeIds: string[] = []): McpOptions => ({ auth: { type: "bearer", token }, writeIds: new Set(writeIds) });
let seq = 0;
const rpc = (app: ReturnType<typeof createApp>, method: string, params: Record<string, unknown> = {}, authorization = "Bearer " + token, extra: Record<string,string> = {}) => app.request("/mcp", {
  method: "POST", headers: { "Content-Type": "application/json", "Accept": "application/json, text/event-stream", Authorization: authorization, ...extra },
  body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method, params })
});
const call = async (app: ReturnType<typeof createApp>, name: string, args: Record<string, unknown>) => {
  const res = await rpc(app, "tools/call", { name, arguments: args });
  assert.equal(res.status, 200);
  return (await res.json() as any).result;
};

test("MCP is opt-in, rejects API credentials, and blocks browser origins", async () => {
  const a = new MockAdapter();
  assert.equal((await rpc(createApp(a, apiToken), "tools/list")).status, 404);
  const app = createApp(a, apiToken, 15000, { mcp: bearer() });
  assert.equal((await rpc(app, "tools/list", {}, "")).status, 401);
  assert.equal((await rpc(app, "tools/list", {}, "Bearer " + apiToken)).status, 401);
  assert.equal((await rpc(app, "tools/list", {}, "Bearer " + token, { Origin: "https://attacker.example" })).status, 403);
  assert.equal((await app.request("/mcp", { headers: { Authorization: "Bearer " + token } })).status, 405);
  assert.equal((await app.request("/v1/devices", { headers: { Authorization: "Bearer " + token } })).status, 401);
  assert.equal((await rpc(app, "tools/call", { name: "list_devices", arguments: { padding: "x".repeat(33000) } })).status, 413);
});
test("MCP protocol initializes, lists tools and reads simulated data without camera or doorbell", async () => {
  const app = createApp(new SimulatorAdapter(), apiToken, 15000, { mcp: bearer(), mode: "simulator" });
  const init = await rpc(app, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.equal(init.status, 200);
  assert.equal((await init.json() as any).result.serverInfo.name, "Casita");
  const list = await rpc(app, "tools/list");
  const tools = (await list.json() as any).result.tools;
  assert.deepEqual(tools.map((t: any) => t.name).sort(), ["get_device", "get_sensor_history", "list_devices"]);
  const result = await call(app, "list_devices", {});
  assert.equal(result.structuredContent.simulated, true);
  assert.ok(result.structuredContent.devices.length);
  assert.ok(result.structuredContent.devices.every((d: any) => !["camera", "doorbell"].includes(d.kind)));
  const sensor = await call(app, "list_devices", { kind: "temperature" });
  assert.ok(sensor.structuredContent.devices.every((d: any) => d.kind === "temperature"));
});
test("MCP write allowlist and validation protect the adapter", async () => {
  const adapter = new MockAdapter();
  const app = createApp(adapter, apiToken, 15000, { mcp: bearer(["light.bedroom", "switch.desk_lamp"]) });
  const bad = await call(app, "set_device_power", { id: "light.living_room", on: false });
  assert.equal(bad.isError, true);
  const invalid = await call(app, "set_device_power", { id: "switch.desk_lamp", on: true, brightness: 20 });
  assert.equal(invalid.isError, true);
  const off = await call(app, "set_device_power", { id: "light.bedroom", on: false, brightness: 20 });
  assert.equal(off.isError, true);
  const good = await call(app, "set_device_power", { id: "light.bedroom", on: true, brightness: 45 });
  assert.equal(good.structuredContent.accepted, true);
  const state = await call(app, "get_device", { id: "light.bedroom" });
  assert.equal(state.structuredContent.device.brightness, 45);
  assert.equal(state.structuredContent.device.on, true);
  const living = await call(app, "get_device", { id: "light.living_room" });
  assert.equal(living.structuredContent.device.on, true);
  assert.equal(living.structuredContent.device.mcpCanControl, false);
});
test("OAuth discovery and JWT subject, audience, expiry and scope validation", async () => {
  const options = mcpOptions({ CASITA_MCP_AUTH: "oauth", CASITA_MCP_RESOURCE: "https://example.com/mcp", CASITA_MCP_ISSUER: "https://issuer.example/", CASITA_MCP_JWKS: "https://issuer.example/jwks", CASITA_MCP_SUBJECTS: "adri", CASITA_MCP_WRITE_IDS: "light.bedroom" })!;
  assert.equal(options.auth.type, "oauth");
  if (options.auth.type !== "oauth") throw new Error();
  const oauth = options.auth.oauth;
  const app = createApp(new MockAdapter(), apiToken, 15000, { mcp: options });
  const denied = await rpc(app, "tools/list", {}, "");
  assert.equal(denied.status, 401);
  assert.match(denied.headers.get("WWW-Authenticate")!, /oauth-protected-resource/);
  const metadata = await app.request("/.well-known/oauth-protected-resource/mcp");
  assert.deepEqual((await metadata.json() as any).authorization_servers, [oauth.issuer]);
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const sign = (scope: string, sub = "adri", aud = oauth.resource, expires = "5m", issuer = oauth.issuer) => new SignJWT({ scope }).setProtectedHeader({ alg: "ES256" }).setIssuer(issuer).setSubject(sub).setAudience(aud).setIssuedAt().setExpirationTime(expires).sign(privateKey);
  assert.deepEqual(await validateOAuthToken(await sign("casita:read"), oauth, publicKey), { canWrite: false });
  assert.deepEqual(await validateOAuthToken(await sign("casita:read casita:write"), oauth, publicKey), { canWrite: true });
  for (const jwt of [await sign("casita:write"), await sign("casita:read", "other"), await sign("casita:read", "adri", "https://wrong.example"), await sign("casita:read", "adri", oauth.resource, "0s"), await sign("casita:read", "adri", oauth.resource, "5m", "https://other.example")]) {
    assert.equal(await validateOAuthToken(jwt, oauth, publicKey), null);
  }
});
test("MCP configuration fails closed", () => {
  assert.equal(mcpOptions({}), undefined);
  assert.throws(() => mcpOptions({ CASITA_MCP_AUTH: "bearer", CASITA_MCP_TOKEN: apiToken, CASITA_TOKEN: apiToken }));
  assert.throws(() => mcpOptions({ CASITA_MCP_AUTH: "bearer", CASITA_MCP_TOKEN: token, CASITA_MCP_WRITE_IDS: "climate.ac" }));
  assert.throws(() => mcpOptions({ CASITA_MCP_AUTH: "oauth" }));
  assert.throws(() => mcpOptions({ CASITA_MCP_AUTH: "bearer", CASITA_MCP_TOKEN: token, CASITA_USERS_JSON: JSON.stringify({ adri: token }) }));
});

test("official MCP client connects, lists tools and reads bounded sensor history", async () => {
  const adapter = new MockAdapter();
  const history = new SensorHistory(":memory:");
  history.record(await adapter.list());
  const app = createApp(adapter, apiToken, 15000, { mcp: bearer(), history });
  const client = new Client({ name: "integration-test", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL("https://casita.example/mcp"), {
    requestInit: { headers: { Authorization: "Bearer " + token } },
    fetch: async (url, init) => app.fetch(new Request(url, init))
  });
  try {
    await client.connect(transport);
    assert.equal((await client.listTools()).tools.length, 3);
    const reply = await client.callTool({ name: "get_sensor_history", arguments: { id: "sensor.living_room_temperature", hours: 24 } });
    const data = reply.structuredContent as any;
    assert.equal(reply.isError, undefined);
    assert.equal(data.readings.length, 1);
    assert.equal(data.readings[0].value, 21.4);
  } finally {
    await client.close();
    await history.close();
  }
});
