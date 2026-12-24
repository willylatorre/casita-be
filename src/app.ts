import { mountMcp, type McpOptions } from "./mcp.js";
import { getPet, type PetEntities } from "./pet.js";
import { chatRequest, propose, streamProposal, type ChatOptions } from "./chat.js";
import { bodyLimit } from "hono/body-limit";
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import { createAuthenticator } from "./auth.js";
import type { SensorHistory } from "./history.js";
import { z } from "zod";
import { openapi } from "./openapi.js";
import { deviceKinds, HomeAssistantAdapter, type Adapter, type Device } from "./devices.js";
import { HomeStore, roomId, roomSchema, preferenceSchema } from "./home.js";
import { SimulatorAdapter, actionSchema, scenarioSchema, SimulationError } from "./simulator.js";
import { AutomationEngine, ruleSchema } from "./automations.js";
const command = z.object({ on: z.boolean(), brightness: z.number().int().min(1).max(100).optional() }).strict();
const kind = z.enum(["all", ...deviceKinds]);
function select(devices: Device[], filter: z.infer<typeof kind>) {
  return devices.filter(d => filter === "all" || d.kind === filter).sort((a, b) => a.id.localeCompare(b.id));
}
type AppOptions = { petEntities?: PetEntities; mcp?: McpOptions; chat?: ChatOptions; home?: HomeStore; automations?: AutomationEngine; usersJson?: string; gatewayId?: string; history?: SensorHistory; mode?: string; runtime?: () => { rssBytes: number; uptimeSeconds: number; eventLoopP95Ms: number | null; eventLoopMaxMs: number | null } };
export function createApp(adapter: Adapter, token: string, heartbeatMs = 15000, options: AppOptions = {}) {
  const authenticate = createAuthenticator(token, options.usersJson);
  const app = new Hono<{ Variables: { userId: string } }>();
  if (options.mcp) mountMcp(app, adapter, options.mcp, options);
  app.get("/health", c => c.json({ status: "ok" }));
  app.get("/openapi.json", c => c.json(openapi));
  app.use("/v1/*", async (c, next) => {
    const userId = authenticate(c.req.header("Authorization"));
    if (!userId) return c.json({ error: "Unauthorized" }, 401);
    c.set("userId", userId);
    c.header("Cache-Control", "no-store");
    await next();
  });
  const usage = new Map<string, { since: number; count: number }>();
  const handleChat = (streaming: boolean) => async (c: Context<{ Variables: { userId: string } }>) => {
    if (!options.chat || !options.home) return c.json({ error: "Chat is disabled on this gateway." }, 503);
    const input = chatRequest.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: "Check your message length." }, 400);
    const user = c.get("userId");
    const now = Date.now();
    let bucket = usage.get(user);
    if (!bucket || now - bucket.since >= 60000) {
      bucket = { since: now, count: 0 };
      usage.set(user, bucket);
    }
    if (++bucket.count > 10) return c.json({ error: "Try again in a minute." }, 429);
    const devices = options.home.catalog(await adapter.list(), user, options.mode !== "home-assistant");
    const rooms = options.home.rooms();
    const chat = options.chat;
    if (streaming) {
      c.header("X-Accel-Buffering", "no");
      return streamSSE(c, async stream => {
        const controller = new AbortController();
        stream.onAbort(() => controller.abort());
        const signal = AbortSignal.any([controller.signal, c.req.raw.signal]);
        try {
          const reply = await streamProposal(chat, input.data, devices, rooms, signal, async answer => {
            if (!stream.aborted) await stream.writeSSE({ event: "preview", data: JSON.stringify({ answer }) });
          });
          if (!signal.aborted && !stream.aborted) await stream.writeSSE({ event: "result", data: JSON.stringify(reply) });
        } catch {
          if (!signal.aborted && !stream.aborted) await stream.writeSSE({ event: "error", data: JSON.stringify({ error: "Chat could not produce a valid reply. No commands sent." }) });
        } finally { controller.abort(); }
      });
    }
    try {
      return c.json(await propose(chat, input.data, devices, rooms));
    } catch {
      return c.json({ error: "Chat could not produce a valid reply. No commands sent." }, 502);
    }
  };
  app.post("/v1/chat", bodyLimit({ maxSize: 32768 }), handleChat(false));
  app.post("/v1/chat/stream", bodyLimit({ maxSize: 32768 }), handleChat(true));
  app.get("/ready", async c => {
    c.header("Cache-Control", "no-store");
    try {
      await adapter.list();
      if (options.history && !options.history.status().storageOk) throw new Error("History unavailable");
      return c.json({ status: "ready" });
    } catch { return c.json({ status: "unavailable" }, 503); }
  });
  const petMode = options.mode ?? (adapter instanceof HomeAssistantAdapter ? "home-assistant" : "mock");
  const demoControls = { led: false, liveTracking: false };
  const petSnapshot = () => petMode === "home-assistant"
    ? getPet(petMode, options.petEntities, adapter instanceof HomeAssistantAdapter ? ids => adapter.selectedStates(ids) : undefined)
    : { ...getPet(petMode), collarLightOn: demoControls.led, liveTrackingOn: demoControls.liveTracking };
  app.get("/v1/pet", c => c.json(petSnapshot()));
  const petControl = (key: "led" | "liveTracking") => async (c: Context<{ Variables: { userId: string } }>) => {
    const body = z.object({ on: z.boolean() }).strict().safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "Invalid collar command" }, 400);
    if (petMode !== "home-assistant") {
      demoControls[key] = body.data.on;
      return c.json({ accepted: true, simulated: true });
    }
    const id = options.petEntities?.[key];
    if (!id || !(adapter instanceof HomeAssistantAdapter)) return c.json({ error: "Collar control not configured" }, 503);
    const snapshot = petSnapshot();
    if ((key === "led" ? snapshot.collarLightOn : snapshot.liveTrackingOn) === null) return c.json({ error: "Collar control unavailable" }, 409);
    await adapter.controlPetSwitch(id, body.data.on);
    return c.json({ accepted: true, simulated: false });
  };
  const collarBody = bodyLimit({ maxSize: 1024, onError: c => c.json({ error: "Payload too large" }, 413) });
  app.post("/v1/pet/light", collarBody, petControl("led"));
  app.post("/v1/pet/tracking", collarBody, petControl("liveTracking"));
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
  app.get("/v1/home", async c => {
    if (!options.home) return c.json({error:"Home registry disabled"},503);
    return c.json({rooms:options.home.rooms(),devices:options.home.catalog(await adapter.list(),c.get("userId"),options.mode !== "home-assistant")});
  });
  app.put("/v1/rooms/:id",async c=>{
    if(!options.home)return c.json({error:"Home registry disabled"},503);
    const id=roomId.safeParse(c.req.param("id"));
    const body=roomSchema.safeParse(await c.req.json().catch(()=>null));
    if(!id.success||!body.success)return c.json({error:"Invalid room"},400);
    options.home.putRoom(id.data,body.data.name);
    return c.json({id:id.data,name:body.data.name});
  });
  app.patch("/v1/devices/:id/preferences",async c=>{
    if(!options.home)return c.json({error:"Home registry disabled"},503);
    const id=c.req.param("id");
    const body=preferenceSchema.safeParse(await c.req.json().catch(()=>null));
    if(!body.success)return c.json({error:"Invalid preferences"},400);
    if(!(await adapter.list()).some(d=>d.id===id))return c.json({error:"Device not found"},404);
    if(!options.home.patch(id,c.get("userId"),body.data))return c.json({error:"Unknown room"},422);
    return c.json({accepted:true});
  });
  app.post("/v1/devices/:id/action",async c=>{
    if(!(adapter instanceof SimulatorAdapter))return c.json({error:"Simulation only"},403);
    const parsed=actionSchema.safeParse(await c.req.json().catch(()=>null));
    if(!parsed.success)return c.json({error:"Invalid action"},400);
    try{await adapter.action(c.req.param("id"),parsed.data);return c.json({accepted:true});}
    catch(e){if(e instanceof SimulationError)return c.json({error:e.message},e.status);throw e;}
  });
  app.post("/v1/simulator/scenario",async c=>{
    if(!(adapter instanceof SimulatorAdapter))return c.json({error:"Simulation only"},403);
    const parsed=scenarioSchema.safeParse(await c.req.json().catch(()=>null));
    if(!parsed.success)return c.json({error:"Invalid scenario"},400);
    try{adapter.scenario(parsed.data);await options.automations?.tick();return c.json({accepted:true});}
    catch(e){if(e instanceof SimulationError)return c.json({error:e.message},e.status);throw e;}
  });
  app.post("/v1/simulator/seed-history",async c=>{
    if(!(adapter instanceof SimulatorAdapter))return c.json({error:"Simulation only"},403);
    if(!options.history)return c.json({error:"History disabled"},503);
    const devices=await adapter.list();
    const now=Math.floor(Date.now()/60000)*60000;
    // Bounded fixture: 96 quarter-hour samples; no real gateway can enter this branch.
    const samples: {devices:Device[];at:number}[]=[];
    for(let i=96;i>=1;i--){
      const sample=devices.filter(d=>d.kind==="temperature"||d.kind==="humidity").map((d,index)=>{
        if((d.kind==="temperature"||d.kind==="humidity")&&d.value!==null)
          return {...d,value:Math.round((d.value+Math.sin(i/8+index)* (d.kind==="humidity"?3:1.5))*10)/10};
        return d;
      });
      samples.push({devices:sample,at:now-i*900000});
    }
    options.history.recordSeries(samples,now);
    return c.json({accepted:true});
  });
  app.get("/v1/automations",c=>{
    if(!(adapter instanceof SimulatorAdapter)||!options.automations)return c.json({error:"Simulation only"},403);
    return c.json({automations:options.automations.list()});
  });
  app.put("/v1/automations/:id",async c=>{
    if(!(adapter instanceof SimulatorAdapter)||!options.automations)return c.json({error:"Simulation only"},403);
    const id=roomId.safeParse(c.req.param("id"));
    const parsed=ruleSchema.safeParse(await c.req.json().catch(()=>null));
    if(!id.success||!parsed.success)return c.json({error:"Invalid automation"},400);
    if(!await options.automations.put(id.data,parsed.data))return c.json({error:"Unsupported trigger or action, or automation limit reached"},422);
    return c.json({accepted:true});
  });
  app.delete("/v1/automations/:id",c=>{
    if(!(adapter instanceof SimulatorAdapter)||!options.automations)return c.json({error:"Simulation only"},403);
    return options.automations.delete(c.req.param("id"))?c.json({accepted:true}):c.json({error:"Not found"},404);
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

