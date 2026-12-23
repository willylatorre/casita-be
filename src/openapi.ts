const ref = (name: string) => ({ $ref: "#/components/schemas/" + name });
const json = (schema: object) => ({ "application/json": { schema } });
const response = (description: string, schema: object) => ({ description, content: json(schema) });
const error = (description: string) => response(description, ref("Error"));
const filter = (defaultKind: string) => ({
  name: "kind", in: "query", required: false,
  schema: { type: "string", enum: ["all", "light", "switch", "temperature", "humidity"], default: defaultKind }
});
const base = { id: { type: "string" }, name: { type: "string" }, available: { type: "boolean" } };
const device = (kind: string[], fields: object, required: string[]) => ({
  type: "object", required: ["id", "name", "available", "kind", ...required],
  properties: { ...base, kind: { type: "string", enum: kind }, ...fields }
});
export const openapi = {
  openapi: "3.1.0",
  info: { title: "Casita Gateway API", version: "0.3.0", description: "Local-first device control and state synchronization." },
  security: [{ bearerAuth: [] }],
  paths: {
    "/ready": { get: { security: [], summary: "Gateway readiness", responses: {
      "200": response("Ready", { type: "object", properties: { status: { const: "ready" } } }),
      "503": response("Unavailable", { type: "object", properties: { status: { const: "unavailable" } } })
    } } },
    "/v1/me": { get: { summary: "Authenticated household identity", responses: {
      "200": response("Identity", { type: "object", required: ["id"], properties: { id: { type: "string" } } }), "401": error("Unauthorized")
    } } },
    "/v1/status": { get: { summary: "Gateway and history status", responses: {
      "200": response("Status", { type: "object", required: ["gatewayId", "mode", "deviceService", "history"], properties: {
        gatewayId: { type: "string" }, mode: { type: "string", enum: ["mock", "home-assistant"] },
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
      Light: device(["light"], { on: { type: "boolean" }, brightness: { type: ["integer", "null"], minimum: 0, maximum: 100 } }, ["on", "brightness"]),
      Switch: device(["switch"], { on: { type: "boolean" } }, ["on"]),
      Sensor: device(["temperature", "humidity"], { value: { type: ["number", "null"] }, unit: { type: ["string", "null"] } }, ["value", "unit"]),
      DeviceSnapshot: { type: "object", required: ["devices"], properties: { devices: { type: "array", items: { oneOf: [ref("Light"), ref("Switch"), ref("Sensor")] } } } },
      Command: { type: "object", additionalProperties: false, required: ["on"], properties: {
        on: { type: "boolean" }, brightness: { type: "integer", minimum: 1, maximum: 100, description: "Only valid for lights when on is true." }
      } }
    }
  }
};
