import { petSchema } from "./pet.js";
import { chatRequest, chatReply } from "./chat.js";
import { z } from "zod";
import { deviceKinds } from "./devices.js";
import { actionSchema, scenarioSchema } from "./simulator.js";
import { roomSchema, preferenceSchema } from "./home.js";
import { ruleSchema } from "./automations.js";
const ref = (name: string) => ({ $ref: "#/components/schemas/" + name });
const json = (schema: object) => ({ "application/json": { schema } });
const response = (description: string, schema: object) => ({ description, content: json(schema) });
const error = (description: string) => response(description, ref("Error"));
const filter = (defaultKind: string) => ({
  name: "kind", in: "query", required: false,
  schema: { type: "string", enum: ["all", ...deviceKinds], default: defaultKind }
});
const base = { id: { type: "string" }, name: { type: "string" }, available: { type: "boolean" } };
const device = (kind: string[], fields: object, required: string[]) => ({
  type: "object", required: ["id", "name", "available", "kind", ...required],
  properties: { ...base, kind: { type: "string", enum: kind }, ...fields }
});
const deviceRefs = ["Light","Switch","Sensor","Battery","Media","Climate","Laundry","Doorbell","Camera"].map(ref);
const idParam = [{name:"id",in:"path",required:true,schema:{type:"string"}}];
const accepted = response("Accepted", {type:"object",required:["accepted"],properties:{accepted:{const:true}}});
const mutation = (summary:string, schema?:z.ZodType, pathId=false, simulation=false) => ({
  summary, ...(pathId?{parameters:idParam}:{}), ...(schema?{requestBody:{required:true,content:json(z.toJSONSchema(schema))}}:{}),
  responses: {"200":accepted,"400":error("Invalid input"),"401":error("Unauthorized"),...(simulation?{"403":error("Simulation only")}:{}),
    "404":error("Not found"),"409":error("Unavailable"),"422":error("Unsupported input"),"502":error("Gateway unavailable"),"503":error("Service disabled or disconnected")}
});
export const openapi = {
  openapi: "3.1.0",
  info: { title: "Casita Gateway API", version: "0.4.0", description: "Local-first device control and state synchronization." },
  security: [{ bearerAuth: [] }],
  paths: {
    "/v1/pet/tracking": { post: {
      summary: "Set Wifi's explicitly configured live tracking mode",
      requestBody: { required: true, content: json(z.toJSONSchema(z.object({ on: z.boolean() }).strict())) },
      responses: { "200": response("Accepted, not physical confirmation", { type: "object", properties: { accepted: { const: true }, simulated: { type: "boolean" } } }), "400": error("Invalid command"), "401": error("Unauthorized"), "409": error("Collar unavailable"), "503": error("Tracking not configured"), "502": error("Gateway unavailable") }
    } },
    "/v1/pet/light": { post: {
      summary: "Set Wifi's explicitly configured Tractive collar LED",
      requestBody: { required: true, content: json(z.toJSONSchema(z.object({ on: z.boolean() }).strict())) },
      responses: { "200": response("Accepted, not physical confirmation", { type: "object", properties: { accepted: { const: true }, simulated: { type: "boolean" } } }), "400": error("Invalid command"), "401": error("Unauthorized"), "409": error("Collar unavailable"), "503": error("LED not configured"), "502": error("Gateway unavailable") }
    } },
    "/v1/pet": { get: {
      summary: "Read Wifi's tracker and activity summary (no precise coordinates)",
      responses: { "200": response("Pet snapshot; unavailable metrics are null", z.toJSONSchema(petSchema)), "401": error("Unauthorized") }
    } },
    "/v1/chat": { post: {
      summary: "Ask a question or preview device changes without executing them",
      requestBody: { required: true, content: json(z.toJSONSchema(chatRequest)) },
      responses: {
        "200": response("Answer and proposed controls", z.toJSONSchema(chatReply)),
        "400": error("Invalid request"), "401": error("Unauthorized"), "413": { description: "Payload too large" },
        "429": error("Rate limited"), "502": error("Invalid response or service unavailable"), "503": error("Disabled")
      }
    } },
    "/v1/chat/stream": { post: {
      summary: "Stream provisional answer text, followed by a validated proposal",
      requestBody: { required: true, content: json(z.toJSONSchema(chatRequest)) },
      responses: {
        "200": { description: "SSE events: preview (answer string, replaces previous preview), result (complete ChatReply), or error (terminal). No actions in previews; disconnect cancels generation. EOF without result is incomplete.", content: { "text/event-stream": { schema: { type: "string" } } } },
        "400": error("Invalid request"), "401": error("Unauthorized"), "413": { description: "Payload too large" },
        "429": error("Rate limited"), "502": error("Device service unavailable"), "503": error("Disabled")
      }
    } },
    "/v1/home": {get:{summary:"Rooms and capability catalog with household metadata and per-user favorites",responses:{
      "200":response("Home", {type:"object",required:["rooms","devices"],properties:{
        rooms:{type:"array",items:{type:"object",required:["id","name"],properties:{id:{type:"string"},name:{type:"string"}}}},
        devices:{type:"array",items:{allOf:[{oneOf:deviceRefs},{type:"object",required:["displayName","roomId","favorite","capabilities","simulated"],properties:{
          displayName:{type:"string"},roomId:{type:["string","null"]},favorite:{type:"boolean"},capabilities:{type:"array",items:{type:"string"}},simulated:{type:"boolean"}
        }}]}}
      }}),"401":error("Unauthorized"),"502":error("Gateway unavailable"),"503":error("Disabled")
    }}},
    "/v1/rooms/{id}":{put:{...mutation("Create or rename a room",roomSchema,true),responses:{"200":response("Room",{type:"object",required:["id","name"],properties:{id:{type:"string"},name:{type:"string"}}}),"400":error("Invalid room"),"401":error("Unauthorized"),"502":error("Storage unavailable"),"503":error("Disabled")}}},
    "/v1/devices/{id}/preferences":{patch:mutation("Set shared device name/room and per-user favorite",preferenceSchema,true)},
    "/v1/devices/{id}/action":{post:mutation("Perform a simulated device capability",actionSchema,true,true)},
    "/v1/simulator/scenario":{post:mutation("Inject a simulated state event",scenarioSchema,false,true)},
    "/v1/simulator/seed-history":{post:mutation("Seed 24h of synthetic quarter-hour readings",undefined,false,true)},
    "/v1/automations":{get:{summary:"List in-memory simulation rules and last outcomes",responses:{"200":response("Rules",{type:"object",required:["automations"],properties:{automations:{type:"array",items:{...z.toJSONSchema(ruleSchema.extend({id:z.string(),lastRunAt:z.number().int().nullable(),outcome:z.enum(["accepted","failed"]).nullable()}))}}}}),"401":error("Unauthorized"),"403":error("Simulation only")}}},
    "/v1/automations/{id}":{put:mutation("Create or replace a simulation rule",ruleSchema,true,true),delete:mutation("Delete a simulation rule",undefined,true,true)},
    "/ready": { get: { security: [], summary: "Gateway readiness", responses: {
      "200": response("Ready", { type: "object", properties: { status: { const: "ready" } } }),
      "503": response("Unavailable", { type: "object", properties: { status: { const: "unavailable" } } })
    } } },
    "/v1/me": { get: { summary: "Authenticated household identity", responses: {
      "200": response("Identity", { type: "object", required: ["id"], properties: { id: { type: "string" } } }), "401": error("Unauthorized")
    } } },
    "/v1/status": { get: { summary: "Gateway and history status", responses: {
      "200": response("Status", { type: "object", required: ["gatewayId", "mode", "deviceService", "history"], properties: {
        gatewayId: { type: "string" }, mode: { type: "string", enum: ["mock", "home-assistant", "simulator"] },
        deviceService: { type: "string", enum: ["ready", "unavailable"] },
        runtime: { type: "object", properties: { rssBytes: { type: "integer" }, uptimeSeconds: { type: "number" },
          eventLoopP95Ms: { type: ["number", "null"], description: "Since startup, 20ms sampling resolution" }, eventLoopMaxMs: { type: ["number", "null"] } } },
        history: { type: "object", required: ["enabled"], properties: {
          enabled: { type: "boolean" }, storageOk: { type: "boolean" }, lastSampleAt: { type: ["integer", "null"], description: "Unix milliseconds" },
          lastWriteMs: { type: ["number", "null"] }, lastQueryMs: { type: ["number", "null"] }
        } }
      } }), "401": error("Unauthorized")
    } } },
    "/v1/history/{id}": { get: { summary: "Minute-sampled local temperature or humidity history",
      parameters: [
        { name: "id", in: "path", required: true, schema: { type: "string", pattern: "^sensor\\.[a-z0-9_]+$" } },
        { name: "hours", in: "query", schema: { type: "integer", minimum: 1, maximum: 168, default: 24 } },
        { name: "bucket", in: "query", schema: { type: "string", enum: ["raw", "5m", "1h"], default: "raw" }, description: "Aggregate into UTC-aligned buckets. Value is the average; min, max and count are returned. Partial buckets and separate rows for different units are possible." }
      ], responses: {
        "200": response("Oldest first; gaps during outages", { type: "object", required: ["id", "readings"], properties: {
          id: { type: "string" }, readings: { type: "array", items: { type: "object", required: ["at", "kind", "value", "unit"], properties: {
            at: { type: "integer", description: "Unix milliseconds, minute bucket" },
            kind: { type: "string", enum: ["temperature", "humidity"] }, value: { type: "number" }, unit: { type: ["string", "null"] },
            min: { type: "number" }, max: { type: "number" }, count: { type: "integer", minimum: 1 }
          } } }
        } }), "400": error("Invalid sensor or range"), "401": error("Unauthorized"), "503": error("History disabled"), "502": error("Storage unavailable")
      }
    } },
    "/health": { get: { security: [], summary: "Process liveness", responses: {
      "200": response("Running", { type: "object", required: ["status"], properties: { status: { const: "ok" } } })
    } } },
    "/openapi.json": { get: { security: [], summary: "OpenAPI document", responses: {
      "200": response("OpenAPI 3.1 document", { type: "object" })
    } } },
    "/v1/devices": { get: { summary: "List normalized devices", parameters: [filter("light")], responses: {
      "200": response("Current snapshot", ref("DeviceSnapshot")), "400": error("Invalid kind"),
      "401": error("Unauthorized"), "502": error("Device state unavailable")
    } } },
    "/v1/devices/{id}/control": { post: { summary: "Send a light or switch command",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      requestBody: { required: true, content: json(ref("Command")) },
      responses: {
        "200": response("Accepted, not physical confirmation", { type: "object", required: ["accepted"], properties: { accepted: { const: true } } }),
        "400": error("Invalid command"), "401": error("Unauthorized"), "404": error("Unknown device"),
        "409": error("Device unavailable"), "422": error("Read-only or unsupported command"), "502": error("Gateway unavailable")
      }
    } },
    "/v1/events": { get: { summary: "Stream device snapshots using SSE", parameters: [filter("all")],
      description: "Events: devices (DeviceSnapshot), gateway_error (Error), heartbeat ({}). Reconnect for a new snapshot; no replay.",
      responses: {
        "200": { description: "Server-sent event stream", content: { "text/event-stream": { schema: { type: "string" },
          example: "event: devices\ndata: {\"devices\":[]}\n\n" } } },
        "400": error("Invalid kind"), "401": error("Unauthorized")
      }
    } }
  },
  components: {
    securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } },
    schemas: {
      Error: { type: "object", required: ["error"], properties: { error: { type: "string" } } },
      Light: device(["light"], { on: { type: "boolean" }, brightness: { type: ["integer", "null"], minimum: 0, maximum: 100 }, color: {type:"string",pattern:"^#[0-9a-fA-F]{6}$"} }, ["on", "brightness"]),
      Switch: device(["switch"], { on: { type: "boolean" } }, ["on"]),
      Sensor: device(["temperature", "humidity"], { value: { type: ["number", "null"] }, unit: { type: ["string", "null"] } }, ["value", "unit"]),
      Battery:device(["battery"],{value:{type:"number"},unit:{const:"%"}},["value","unit"]),
      Media:device(["media"],{on:{type:"boolean"},playing:{type:"boolean"}},["on","playing"]),
      Climate:device(["climate"],{on:{type:"boolean"},targetC:{type:"number"},mode:{enum:["cool","fan","dry"]},fan:{enum:["low","medium","high","auto"]}},["on","targetC","mode","fan"]),
      Laundry:device(["laundry"],{status:{enum:["idle","running","finished"]},remainingMinutes:{type:"integer"}},["status","remainingMinutes"]),
      Doorbell:device(["doorbell"],{motion:{type:"boolean"},lastRingAt:{type:["integer","null"]}},["motion","lastRingAt"]),
      Camera:device(["camera"],{online:{type:"boolean"}},["online"]),
      DeviceSnapshot: { type: "object", required: ["devices"], properties: { devices: { type: "array", items: { oneOf: deviceRefs } } } },
      Command: { type: "object", additionalProperties: false, required: ["on"], properties: {
        on: { type: "boolean" }, brightness: { type: "integer", minimum: 1, maximum: 100, description: "Only valid for lights when on is true." }
      } }
    }
  }
};

