import { createHash, timingSafeEqual } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { Adapter, Device } from "./devices.js";
import type { HomeStore } from "./home.js";
import type { SensorHistory } from "./history.js";

const READ = "casita:read";
const WRITE = "casita:write";
const idSchema = z.string().regex(/^[a-z_]+\.[a-z0-9_]+$/).max(128);
const kinds = ["light", "switch", "temperature", "humidity", "battery", "media", "climate", "laundry"] as const;
const visible = (d: Device) => (kinds as readonly string[]).includes(d.kind);
type Identity = { canWrite: boolean };
type OAuth = { resource: string; issuer: string; jwks: string; subjects: ReadonlySet<string> };
export type McpOptions = {
  auth: { type: "bearer"; token: string } | { type: "oauth"; oauth: OAuth };
  writeIds: ReadonlySet<string>;
};
function httpsUrl(value: string | undefined, label: string) {
  if (!value) throw new Error(label + " is required");
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error("Invalid " + label);
  return value;
}
export function mcpOptions(env: NodeJS.ProcessEnv): McpOptions | undefined {
  if (!env.CASITA_MCP_AUTH) return undefined;
  const writeIds = new Set((env.CASITA_MCP_WRITE_IDS ?? "").split(",").map(s => s.trim()).filter(Boolean));
  if (writeIds.size > 64 || [...writeIds].some(id => !/^(light|switch)\.[a-z0-9_]+$/.test(id))) throw new Error("Invalid CASITA_MCP_WRITE_IDS");
  if (env.CASITA_MCP_AUTH === "bearer") {
    const token = env.CASITA_MCP_TOKEN ?? "";
    const householdTokens: unknown[] = env.CASITA_USERS_JSON ? Object.values(JSON.parse(env.CASITA_USERS_JSON)) : [];
    if (!/^[a-f0-9]{64}$/.test(token) || token === env.CASITA_TOKEN || householdTokens.includes(token)) throw new Error("CASITA_MCP_TOKEN must be a separate random 32-byte hex secret");
    return { auth: { type: "bearer", token }, writeIds };
  }
  if (env.CASITA_MCP_AUTH !== "oauth") throw new Error("Invalid CASITA_MCP_AUTH");
  const resource = httpsUrl(env.CASITA_MCP_RESOURCE, "CASITA_MCP_RESOURCE");
  if (new URL(resource).pathname !== "/mcp") throw new Error("CASITA_MCP_RESOURCE must end in /mcp");
  const issuer = httpsUrl(env.CASITA_MCP_ISSUER, "CASITA_MCP_ISSUER");
  const jwks = httpsUrl(env.CASITA_MCP_JWKS, "CASITA_MCP_JWKS");
  const subjects = new Set((env.CASITA_MCP_SUBJECTS ?? "").split(",").map(s => s.trim()).filter(Boolean));
  if (!subjects.size || subjects.size > 16) throw new Error("Configure 1–16 trusted OAuth subject IDs");
  return { auth: { type: "oauth", oauth: { resource, issuer, jwks, subjects } }, writeIds };
}
export async function validateOAuthToken(token: string, oauth: OAuth, keys: Parameters<typeof jwtVerify>[1]): Promise<Identity | null> {
  try {
    const { payload } = await jwtVerify(token, keys, {
      issuer: oauth.issuer, audience: oauth.resource, algorithms: ["RS256", "ES256"],
      requiredClaims: ["exp", "sub", "iat"]
    });
    if (!payload.sub || !oauth.subjects.has(payload.sub) || typeof payload.scope !== "string") return null;
    const scopes = new Set(payload.scope.split(/\s+/));
    return scopes.has(READ) ? { canWrite: scopes.has(WRITE) } : null;
  } catch { return null; }
}
function authenticator(options: McpOptions) {
  if (options.auth.type === "bearer") {
    const digest = createHash("sha256").update("Bearer " + options.auth.token).digest();
    return async (header: string | undefined): Promise<Identity | null> => timingSafeEqual(digest, createHash("sha256").update(header ?? "").digest()) ? { canWrite: true } : null;
  }
  const oauth = options.auth.oauth;
  const keys = createRemoteJWKSet(new URL(oauth.jwks), { timeoutDuration: 3000, cooldownDuration: 30000 });
  return async (header: string | undefined) => {
    if (!header?.startsWith("Bearer ") || header.length > 8192) return null;
    return validateOAuthToken(header.slice(7), oauth, keys);
  };
}
type Services = { home?: HomeStore; history?: SensorHistory; mode?: string };
const result = (data: Record<string, unknown>) => ({ content: [{ type: "text" as const, text: JSON.stringify(data) }], structuredContent: data });
const failure = (error: string) => ({ ...result({ error }), isError: true });
const readAnnotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
function createServer(adapter: Adapter, options: McpOptions, services: Services, identity: Identity) {
  const simulated = services.mode !== "home-assistant";
  const server = new McpServer({ name: "Casita", version: "1.0.0" });
  const readSecurity = options.auth.type === "oauth" ? { securitySchemes: [{ type: "oauth2", scopes: [READ] }] } : {};
  const writeSecurity = options.auth.type === "oauth" ? { securitySchemes: [{ type: "oauth2", scopes: [READ, WRITE] }] } : {};
  const catalog = async () => {
    const devices = (await adapter.list()).filter(visible);
    const entries = services.home ? services.home.catalog(devices, "mcp", simulated).map(({ favorite: _favorite, capabilities: _capabilities, ...d }) => d) : devices.map(d => ({ ...d, displayName: d.name, roomId: null }));
    return entries.map(d => ({ ...d, mcpCanControl: identity.canWrite && options.writeIds.has(d.id) && d.available && (d.kind === "light" || d.kind === "switch") }));
  };
  server.registerTool("list_devices", {
    description: "List current household device states and room IDs. Results marked simulated are not real. Camera and doorbell data are excluded.",
    inputSchema: { kind: z.enum(kinds).optional(), offset: z.number().int().min(0).max(10000).default(0) },
    annotations: readAnnotations, _meta: readSecurity
  }, async ({ kind, offset }) => {
    try {
      const devices = (await catalog()).filter(d => !kind || d.kind === kind);
      return result({ simulated, rooms: services.home?.rooms() ?? [], devices: devices.slice(offset, offset + 50), nextOffset: devices.length > offset + 50 ? offset + 50 : null });
    } catch { return failure("Device service unavailable"); }
  });
  server.registerTool("get_device", {
    description: "Read the current state of one device by exact ID returned by list_devices.",
    inputSchema: { id: idSchema }, annotations: readAnnotations, _meta: readSecurity
  }, async ({ id }) => {
    try {
      const device = (await catalog()).find(d => d.id === id);
      return device ? result({ simulated, device }) : failure("Device not found");
    } catch { return failure("Device service unavailable"); }
  });
  server.registerTool("get_sensor_history", {
    description: "Read hourly temperature or humidity history for a known sensor, up to seven days.",
    inputSchema: { id: idSchema, hours: z.number().int().min(1).max(168).default(24) },
    annotations: readAnnotations, _meta: readSecurity
  }, async ({ id, hours }) => {
    try {
      if (!services.history) return failure("History disabled");
      const sensor = (await adapter.list()).find(d => d.id === id && (d.kind === "temperature" || d.kind === "humidity"));
      if (!sensor) return failure("Sensor not found");
      return result({ simulated, id, readings: services.history.query(id, hours, Date.now(), "1h") });
    } catch { return failure("History unavailable"); }
  });
  if (options.writeIds.size && identity.canWrite) server.registerTool("set_device_power", {
    description: "Set an explicitly approved light or switch to on/off, optionally a light brightness from 1–100. Only call after an explicit user request. Accepted means command sent, not physical confirmation.",
    inputSchema: { id: idSchema, on: z.boolean(), brightness: z.number().int().min(1).max(100).optional() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }, _meta: writeSecurity
  }, async ({ id, on, brightness }) => {
    if (!options.writeIds.has(id)) return failure("Device not approved for MCP control");
    try {
      const device = (await adapter.list()).find(d => d.id === id);
      if (!device || (device.kind !== "light" && device.kind !== "switch") || !device.available) return failure("Device unavailable or not controllable");
      if (brightness !== undefined && (device.kind !== "light" || !on)) return failure("Unsupported brightness command");
      await adapter.control(id, { on, ...(brightness !== undefined ? { brightness } : {}) });
      return result({ simulated, id, accepted: true });
    } catch { return failure("Device command failed"); }
  });
  return server;
}

export function mountMcp(app: Hono<{ Variables: { userId: string } }>, adapter: Adapter, options: McpOptions, services: Services) {
  const router = new Hono<{ Variables: { mcpIdentity: Identity } }>();
  const authenticate = authenticator(options);
  const oauth = options.auth.type === "oauth" ? options.auth.oauth : undefined;
  const metadata = oauth ? new URL("/.well-known/oauth-protected-resource/mcp", oauth.resource).href : undefined;
  if (oauth) {
    const document = { resource: oauth.resource, authorization_servers: [oauth.issuer], scopes_supported: [READ, ...(options.writeIds.size ? [WRITE] : [])], bearer_methods_supported: ["header"] };
    router.get("/.well-known/oauth-protected-resource/mcp", c => c.json(document));
    router.get("/.well-known/oauth-protected-resource", c => c.json(document));
  }
  let windowStart = Date.now(), requests = 0, active = 0;
  router.use("/mcp", async (c, next) => {
    c.header("Cache-Control", "no-store");
    // Remote clients do not need cross-origin browser access.
    if (c.req.header("Origin") && c.req.header("Origin") !== (oauth ? new URL(oauth.resource).origin : undefined)) return c.json({ error: "Origin forbidden" }, 403);
    const identity = await authenticate(c.req.header("Authorization"));
    if (!identity) {
      c.header("WWW-Authenticate", metadata ? 'Bearer resource_metadata="' + metadata + '", scope="' + [READ, ...(options.writeIds.size ? [WRITE] : [])].join(" ") + '"' : "Bearer");
      return c.json({ error: "Unauthorized" }, 401);
    }
    if (Date.now() - windowStart >= 60000) { windowStart = Date.now(); requests = 0; }
    if (++requests > 120 || active >= 8) return c.json({ error: "MCP busy" }, 429);
    c.set("mcpIdentity", identity);
    active++;
    try { await next(); } finally { active--; }
  });
  router.post("/mcp", bodyLimit({ maxSize: 32768, onError: c => c.json({ error: "Payload too large" }, 413) }), async c => {
    const server = createServer(adapter, options, services, c.get("mcpIdentity"));
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    try {
      await server.connect(transport);
      return await transport.handleRequest(c.req.raw);
    } finally { await server.close(); }
  });
  // Stateless Streamable HTTP has no server-initiated SSE or sessions to delete.
  router.get("/mcp", c => { c.header("Allow", "POST"); return c.body(null, 405); });
  router.delete("/mcp", c => { c.header("Allow", "POST"); return c.body(null, 405); });
  app.route("/", router);
}
