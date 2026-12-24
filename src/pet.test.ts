import { test } from "node:test";
import assert from "node:assert/strict";
import { getPet, normalizePet, petEntities } from "./pet.js";
import { createApp } from "./app.js";
import { MockAdapter } from "./devices.js";

test("pet mapping strictly allowlists HA IDs and does not disclose location or unknown values", () => {
  const config = petEntities('{"battery":"sensor.wifi_battery","activity":"sensor.wifi_activity","goal":"sensor.wifi_goal","nightSleep":"sensor.wifi_sleep","daySleep":"sensor.wifi_day_sleep","tracker":"device_tracker.wifi","charging":"binary_sensor.wifi_charging"}')!;
  const result = normalizePet(config, [
    { entity_id: "sensor.wifi_battery", state: "81", attributes: { unit_of_measurement: "%" } },
    { entity_id: "sensor.wifi_activity", state: "2880", attributes: { unit_of_measurement: "s" } },
    { entity_id: "sensor.wifi_goal", state: "1", attributes: { unit_of_measurement: "h" } },
    { entity_id: "sensor.wifi_sleep", state: "unavailable", attributes: { unit_of_measurement: "min" } },
    { entity_id: "sensor.wifi_day_sleep", state: "5", attributes: { unit_of_measurement: "watts" } },
    { entity_id: "device_tracker.wifi", state: "not_home", attributes: { latitude: 42.3, longitude: -71.2 } as never },
    { entity_id: "binary_sensor.wifi_charging", state: "off", attributes: {} },
    { entity_id: "sensor.other", state: "99", attributes: { unit_of_measurement: "%" } }
  ]);
  assert.equal(result.batteryPercent, 81);
  assert.equal(result.activityMinutes, 48);
  assert.equal(result.goalMinutes, 60);
  assert.equal(result.nightSleepMinutes, null);
  assert.equal(result.daySleepMinutes, null);
  assert.equal(result.location, "away");
  assert.equal(result.charging, false);
  assert.ok(!JSON.stringify(result).includes("latitude"));
  assert.throws(() => petEntities('{"battery":"light.bad"}'));
  assert.throws(() => petEntities('{"activity":"sensor.a","goal":"sensor.a"}'));
  assert.throws(() => petEntities('{"arbitrary":"sensor.a"}'));
});
test("live data never falls back to simulated data", () => {
  assert.equal(getPet("home-assistant").status, "not_configured");
  const config = petEntities('{"battery":"sensor.wifi_battery"}')!;
  assert.equal(getPet("home-assistant", config, () => { throw Error(); }).status, "unavailable");
  assert.equal(getPet("home-assistant", config, () => []).batteryPercent, null);
  assert.equal(getPet("simulator").source, "simulator");
});
test("pet endpoint requires household credentials", async () => {
  const token = "a".repeat(64);
  const app = createApp(new MockAdapter(), token, 15000, { mode: "simulator" });
  assert.equal((await app.request("/v1/pet")).status, 401);
  const ok = await app.request("/v1/pet", { headers: { Authorization: "Bearer " + token } });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json() as any).source, "simulator");
});

test("collar LED commands are authenticated, strict, and update only simulated LED", async () => {
  const token = "b".repeat(64);
  const app = createApp(new MockAdapter(), token, 15000, { mode: "simulator" });
  const request = (body: unknown, auth = true) => app.request("/v1/pet/light", { method: "POST", headers: { "Content-Type": "application/json", ...(auth ? { Authorization: "Bearer " + token } : {}) }, body: JSON.stringify(body) });
  assert.equal((await request({on:true}, false)).status, 401);
  assert.equal((await request({on:true, id:"switch.other"})).status, 400);
  assert.equal((await request({on:true})).status, 200);
  const state = await app.request("/v1/pet", { headers: {Authorization: "Bearer " + token} });
  assert.equal((await state.json() as any).collarLightOn, true);
  assert.equal((await request({on:false})).status, 200);
  const live = createApp(new MockAdapter(), token, 15000, {mode:"home-assistant"});
  assert.equal((await live.request("/v1/pet/light", { method:"POST", headers:{"Content-Type":"application/json", Authorization:"Bearer "+token},body:'{"on":true}' })).status, 503);
});

test("simulated live tracking is independent of collar light", async () => {
  const token = "c".repeat(64);
  const app = createApp(new MockAdapter(), token, 15000, { mode: "simulator" });
  const headers = {"Content-Type":"application/json",Authorization:"Bearer "+token};
  assert.equal((await app.request("/v1/pet/tracking", {method:"POST",headers,body:'{"on":true}'})).status, 200);
  const state = await (await app.request("/v1/pet",{headers})).json() as any;
  assert.equal(state.liveTrackingOn, true);
  assert.equal(state.collarLightOn, false);
});
