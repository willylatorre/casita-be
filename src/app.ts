import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { openapi } from "./openapi.js";
import type { Adapter, Device } from "./devices.js";
const command = z.object({ on: z.boolean(), brightness: z.number().int().min(1).max(100).optional() }).strict();
const kind = z.enum(["all", "light", "switch", "temperature", "humidity"]);
function select(devices: Device[], filter: z.infer<typeof kind>) {
  return devices.filter(d => filter === "all" || d.kind === filter).sort((a, b) => a.id.localeCompare(b.id));
}
export function createApp(adapter: Adapter, token: string, heartbeatMs = 15000) {
  if (token.length < 24 || token === "replace-with-a-long-random-secret") {
    throw new Error("CASITA_TOKEN must be a non-placeholder secret of at least 24 characters");
  }
  const app = new Hono();
  app.get("/health", c => c.json({ status: "ok" }));
  app.get("/openapi.json", c => c.json(openapi));
  app.use("/v1/*", async (c, next) => {
    const actual = Buffer.from(c.req.header("Authorization") ?? "");
    const expected = Buffer.from("Bearer " + token);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return c.json({ error: "Unauthorized" }, 401);
    c.header("Cache-Control", "no-store");
    await next();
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
