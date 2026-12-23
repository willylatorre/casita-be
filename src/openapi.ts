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
  info: { title: "Casita Gateway API", version: "0.2.0", description: "Local-first device control and state synchronization." },
  security: [{ bearerAuth: [] }],
  paths: {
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
