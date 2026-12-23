import { Hono } from "hono";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Adapter } from "./devices.js";
const command = z.object({ on: z.boolean(), brightness: z.number().int().min(1).max(100).optional() }).strict();
export function createApp(adapter: Adapter, token: string) {
  if (token.length < 24) throw new Error("CASITA_TOKEN must contain at least 24 characters");
  const app = new Hono();
  app.get("/health", c => c.json({ status: "ok" }));
  app.use("/v1/*", async (c, next) => {
    const actual = Buffer.from(c.req.header("Authorization") ?? "");
    const expected = Buffer.from("Bearer " + token);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return c.json({ error: "Unauthorized" }, 401);
    await next();
  });
  app.get("/v1/devices", async c => c.json({ devices: await adapter.list() }));
  app.post("/v1/devices/:id/control", async c => {
    const parsed = command.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Invalid command" }, 400);
    const id = c.req.param("id");
    const device = (await adapter.list()).find(d => d.id === id);
    if (!device) return c.json({ error: "Device not found" }, 404);
    if (!device.available) return c.json({ error: "Device unavailable" }, 409);
    await adapter.control(id, parsed.data);
    return c.json({ accepted: true });
  });
  app.onError((_error, c) => c.json({ error: "Device service unavailable" }, 502));
  return app;
}
