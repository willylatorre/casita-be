import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Adapter, Device } from "./devices.js";
const command = z.object({ on: z.boolean(), brightness: z.number().int().min(1).max(100).optional() }).strict();
const kind = z.enum(["all", "light", "switch", "temperature", "humidity"]);
function select(devices: Device[], filter: z.infer<typeof kind>) {
  return devices.filter(d => filter === "all" || d.kind === filter).sort((a, b) => a.id.localeCompare(b.id));
}
export function createApp(adapter: Adapter, token: string, pollMs = 5000) {
  if (token.length < 24) throw new Error("CASITA_TOKEN must contain at least 24 characters");
  const app = new Hono();
  app.get("/health", c => c.json({ status: "ok" }));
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
      while (!stream.aborted) {
        let data: string;
        let event: string;
        try {
          data = JSON.stringify({ devices: select(await adapter.list(), filter.data) });
          event = data === previous ? "heartbeat" : "devices";
          previous = data;
          if (event === "heartbeat") data = "{}";
        } catch {
          previous = undefined;
          event = "gateway_error";
          data = JSON.stringify({ error: "Device service unavailable" });
        }
        if (stream.aborted) break;
        await stream.writeSSE({ event, data });
        await stream.sleep(pollMs);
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
