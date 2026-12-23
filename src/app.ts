import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { createAuthenticator } from "./auth.js";
import type { SensorHistory } from "./history.js";
import { z } from "zod";
import { openapi } from "./openapi.js";
import type { Adapter, Device } from "./devices.js";
const command = z.object({ on: z.boolean(), brightness: z.number().int().min(1).max(100).optional() }).strict();
const kind = z.enum(["all", "light", "switch", "temperature", "humidity"]);
function select(devices: Device[], filter: z.infer<typeof kind>) {
  return devices.filter(d => filter === "all" || d.kind === filter).sort((a, b) => a.id.localeCompare(b.id));
}
type AppOptions = { usersJson?: string; gatewayId?: string; history?: SensorHistory; mode?: string; runtime?: () => { rssBytes: number; uptimeSeconds: number; eventLoopP95Ms: number | null; eventLoopMaxMs: number | null } };
export function createApp(adapter: Adapter, token: string, heartbeatMs = 15000, options: AppOptions = {}) {
  const authenticate = createAuthenticator(token, options.usersJson);
  const app = new Hono<{ Variables: { userId: string } }>();
  app.get("/health", c => c.json({ status: "ok" }));
  app.get("/openapi.json", c => c.json(openapi));
  app.use("/v1/*", async (c, next) => {
    const userId = authenticate(c.req.header("Authorization"));
    if (!userId) return c.json({ error: "Unauthorized" }, 401);
    c.set("userId", userId);
    c.header("Cache-Control", "no-store");
    await next();
  });
  app.get("/ready", async c => {
    c.header("Cache-Control", "no-store");
    try {
      await adapter.list();
      if (options.history && !options.history.status().storageOk) throw new Error("History unavailable");
      return c.json({ status: "ready" });
    } catch { return c.json({ status: "unavailable" }, 503); }
  });
  app.get("/v1/me", c => c.json({ id: c.get("userId") }));
  app.get("/v1/status", async c => {
    let deviceService = "ready";
    try { await adapter.list(); } catch { deviceService = "unavailable"; }
    return c.json({
      gatewayId: options.gatewayId ?? "casita-local",
      mode: options.mode ?? "mock",
      deviceService,
      history: options.history?.status() ?? { enabled: false },
      ...(options.runtime ? { runtime: options.runtime() } : {})
    });
  });
  app.get("/v1/history/:id", c => {
    const id = c.req.param("id");
    const rawHours = c.req.query("hours") ?? "24";
    const hours = Number(rawHours);
    const bucket = z.enum(["raw", "5m", "1h"]).safeParse(c.req.query("bucket") ?? "raw");
    if (!/^sensor\.[a-z0-9_]+$/.test(id) || !/^\d{1,3}$/.test(rawHours) || !Number.isInteger(hours) || hours < 1 || hours > 168 || !bucket.success) {
      return c.json({ error: "Invalid sensor id, hours or bucket" }, 400);
    }
    if (!options.history) return c.json({ error: "History disabled" }, 503);
    return c.json({ id, readings: options.history.query(id, hours, Date.now(), bucket.data) });
  });
  app.get("/v1/devices", async c => {
    // Keep the initial iOS prototype compatible; opt into the full registry.
    const filter = kind.safeParse(c.req.query("kind") ?? "light");
    if (!filter.success) return c.json({ error: "Invalid device kind" }, 400);
    return c.json({ devices: select(await adapter.list(), filter.data) });
  });
  app.get("/v1/events", c => {
    const filter = kind.safeParse(c.req.query("kind") ?? "all");
    if (!filter.success) return c.json({ error: "Invalid device kind" }, 400);
    c.header("X-Accel-Buffering", "no");
    return streamSSE(c, async stream => {
      let previous: string | undefined;
      let previousEvent: string | undefined;
      let dirty = true;
      let heartbeatAt = performance.now() + heartbeatMs;
      let wake: (() => void) | undefined;
      const unsubscribe = adapter.subscribe(() => { dirty = true; wake?.(); });
      stream.onAbort(() => { unsubscribe(); wake?.(); });
      try {
        while (!stream.aborted) {
          if (!dirty) {
            await new Promise<void>(resolve => {
              const timer = setTimeout(() => { wake = undefined; resolve(); }, Math.max(0, heartbeatAt - performance.now()));
              wake = () => { clearTimeout(timer); wake = undefined; resolve(); };
              if (dirty || stream.aborted) wake();
            });
          }
          if (stream.aborted) break;
          const changed = dirty;
          dirty = false;
          let event = "heartbeat";
          let data = "{}";
          if (changed) {
            let snapshot: string;
            let snapshotEvent: string;
            try {
              snapshot = JSON.stringify({ devices: select(await adapter.list(), filter.data) });
              snapshotEvent = "devices";
            } catch {
              snapshot = JSON.stringify({ error: "Device service unavailable" });
              snapshotEvent = "gateway_error";
            }
            if (snapshot !== previous || snapshotEvent !== previousEvent) {
              event = snapshotEvent;
              data = snapshot;
              previous = snapshot;
              previousEvent = snapshotEvent;
            } else {
              // Unrelated state changes must not starve the keepalive.
              if (performance.now() < heartbeatAt) continue;
            }
          }
          if (!stream.aborted) {
            await stream.writeSSE({ event, data });
            heartbeatAt = performance.now() + heartbeatMs;
          }
        }
      } finally {
        unsubscribe();
        wake?.();
      }
    });
  });
  app.post("/v1/devices/:id/control", async c => {
    const parsed = command.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Invalid command" }, 400);
    const id = c.req.param("id");
    const device = (await adapter.list()).find(d => d.id === id);
    if (!device) return c.json({ error: "Device not found" }, 404);
    if (device.kind !== "light" && device.kind !== "switch") return c.json({ error: "Read-only device" }, 422);
    if (!device.available) return c.json({ error: "Device unavailable" }, 409);
    if (parsed.data.brightness !== undefined && (device.kind !== "light" || !parsed.data.on)) return c.json({ error: "Unsupported brightness command" }, 422);
    await adapter.control(id, parsed.data);
    return c.json({ accepted: true });
  });
  app.onError((_error, c) => c.json({ error: "Device service unavailable" }, 502));
  return app;
}
