import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "./app.js";
import { MockAdapter } from "./devices.js";
const token = "test-only-token-1234567890";
const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
test("requires authentication", async () => {
  assert.equal((await createApp(new MockAdapter(), token).request("/v1/devices")).status, 401);
});
test("lists and controls lights", async () => {
  const app = createApp(new MockAdapter(), token);
  const response = await app.request("/v1/devices/light.bedroom/control", { method: "POST", headers, body: JSON.stringify({on:true,brightness:75}) });
  assert.equal(response.status, 200);
  const data = await (await app.request("/v1/devices", {headers})).json();
  assert.equal(data.devices[1].on, true);
  assert.equal(data.devices[1].brightness, 75);
});
test("rejects invalid brightness and unknown devices", async () => {
  const app = createApp(new MockAdapter(), token);
  const request = (id: string, brightness: number) => app.request("/v1/devices/"+id+"/control", {method:"POST",headers,body:JSON.stringify({on:true,brightness})});
  assert.equal((await request("light.bedroom", 101)).status, 400);
  assert.equal((await request("light.missing", 50)).status, 404);
});
