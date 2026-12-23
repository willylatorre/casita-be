import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "./app.js";
import { MockAdapter } from "./devices.js";
const token = "test-only-token-1234567890";
const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
test("requires authentication for registry and stream", async () => {
  const app = createApp(new MockAdapter(), token);
  assert.equal((await app.request("/v1/devices")).status, 401);
  assert.equal((await app.request("/v1/events")).status, 401);
});
test("lists lights by default and supports the full registry", async () => {
  const app = createApp(new MockAdapter(), token);
  const lights = await (await app.request("/v1/devices", {headers})).json();
  assert.equal(lights.devices.length, 2);
  const all = await (await app.request("/v1/devices?kind=all", {headers})).json();
  assert.equal(all.devices.length, 7);
  assert.equal(all.devices.filter((d: {kind:string}) => d.kind === "temperature").length, 2);
  assert.equal((await app.request("/v1/devices?kind=invalid", {headers})).status, 400);
});
test("controls lights and switches, rejects sensor commands", async () => {
  const app = createApp(new MockAdapter(), token);
  const request = (id: string, body: object) => app.request("/v1/devices/"+id+"/control", {method:"POST",headers,body:JSON.stringify(body)});
  assert.equal((await request("light.bedroom", {on:true,brightness:75})).status, 200);
  assert.equal((await request("switch.desk_lamp", {on:true})).status, 200);
  assert.equal((await request("sensor.bedroom_temperature", {on:true})).status, 422);
  assert.equal((await request("switch.desk_lamp", {on:true,brightness:50})).status, 422);
  assert.equal((await request("light.bedroom", {on:false,brightness:50})).status, 422);
  assert.equal((await request("light.bedroom", {on:true,brightness:101})).status, 400);
  assert.equal((await request("light.missing", {on:true})).status, 404);
  const data = await (await app.request("/v1/devices?kind=all", {headers})).json();
  const light = data.devices.find((d: {id:string}) => d.id === "light.bedroom");
  assert.equal(light.on, true);
  assert.equal(light.brightness, 75);
});
test("stream sends an authenticated initial snapshot", async () => {
  const app = createApp(new MockAdapter(), token, 10);
  const response = await app.request("/v1/events?kind=temperature", {headers});
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
  const reader = response.body!.getReader();
  try {
    const chunk = await reader.read();
    const text = new TextDecoder().decode(chunk.value);
    assert.match(text, /event: devices/);
    assert.match(text, /sensor.bedroom_temperature/);
    assert.doesNotMatch(text, /light.bedroom/);
  } finally { await reader.cancel(); }
});

test("publishes mock state changes without waiting for a polling interval", {timeout: 2000}, async () => {
  const app = createApp(new MockAdapter(), token, 60000);
  const response = await app.request("/v1/events?kind=light", {headers});
  const reader = response.body!.getReader();
  try {
    const initial = new TextDecoder().decode((await reader.read()).value);
    assert.match(initial, /event: devices/);
    await app.request("/v1/devices/light.bedroom/control", {method:"POST",headers,body:JSON.stringify({on:true,brightness:81})});
    const next = new TextDecoder().decode((await reader.read()).value);
    assert.match(next, /event: devices/);
    assert.match(next, /"brightness":81/);
  } finally { await reader.cancel(); }
});
test("exposes the OpenAPI contract", async () => {
  const app = createApp(new MockAdapter(), token);
  const result = await app.request("/openapi.json");
  assert.equal(result.status, 200);
  const spec = await result.json();
  assert.equal(spec.openapi, "3.1.0");
  assert.ok(spec.paths["/v1/events"].get.responses["200"].content["text/event-stream"]);
});

test("rejects missing, short and example bearer tokens", () => {
  for (const invalid of ["", "too-short", "replace-with-a-long-random-secret"]) {
    assert.throws(() => createApp(new MockAdapter(), invalid), /non-placeholder secret/);
  }
});
test("filtered streams keep sending heartbeats during unrelated state changes", {timeout: 2000}, async () => {
  const adapter = new MockAdapter();
  const app = createApp(adapter, token, 30);
  const response = await app.request("/v1/events?kind=temperature", {headers});
  const reader = response.body!.getReader();
  let on = false;
  const timer = setInterval(() => { on = !on; void adapter.control("light.bedroom", {on}); }, 5);
  try {
    assert.match(new TextDecoder().decode((await reader.read()).value), /event: devices/);
    assert.match(new TextDecoder().decode((await reader.read()).value), /event: heartbeat/);
  } finally { clearInterval(timer); await reader.cancel(); }
});
