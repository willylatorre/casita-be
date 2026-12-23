import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "./app.js";
import { createAuthenticator } from "./auth.js";
import { MockAdapter, type Adapter } from "./devices.js";
import { SensorHistory } from "./history.js";

const adri = "adri-test-token-123456789012345";
const anna = "anna-test-token-123456789012345";
const usersJson = JSON.stringify({ adri, anna });
const headers = (token: string) => ({ Authorization: "Bearer " + token });
test("separate household credentials identify users and reject shared/duplicate tokens", async () => {
  const app = createApp(new MockAdapter(), "", 15000, { usersJson });
  for (const [id, token] of Object.entries({adri, anna})) {
    const result = await app.request("/v1/me", {headers: headers(token)});
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), {id});
  }
  assert.equal((await app.request("/v1/me", {headers: headers("bogus")})).status, 401);
  assert.throws(() => createAuthenticator(adri, usersJson), /not both/);
  assert.throws(() => createAuthenticator("", JSON.stringify({adri, anna: adri})), /distinct/);
  assert.throws(() => createAuthenticator("", "{}"));
  assert.throws(() => createAuthenticator("", "{bad"));
  assert.throws(() => createAuthenticator("", JSON.stringify({adri: "short"})));
  assert.equal(createAuthenticator("", JSON.stringify({adri}))(headers(anna).Authorization), null);
});
test("history persists, deduplicates minutes, preserves units and prunes old rows", async () => {
  const dir = await mkdtemp(join(tmpdir(), "casita-test-"));
  const path = join(dir, "history.sqlite");
  const now = Math.floor(Date.now()/60000)*60000;
  const devices = await new MockAdapter().list();
  const id = "sensor.bedroom_temperature";
  const history = new SensorHistory(path);
  try {
    history.record(devices, now - 31 * 86400000);
    history.record(devices, now - 60000);
    history.record(devices, now);
    history.record(devices, now + 100);
    assert.equal(history.query(id, 24, now).length, 2);
    assert.equal(history.query(id, 24, now - 31*86400000).length, 0);
    assert.deepEqual(history.query("light.bedroom",24,now), []);
  } finally { await history.close(); }
  const reopened = new SensorHistory(path);
  try {
    const readings = reopened.query(id, 24, now);
    assert.equal(readings.length, 2);
    assert.equal(readings[0].unit, "°C");
    assert.equal(readings[0].value, 20.2);
    assert.equal(readings[0].kind, "temperature");
  } finally { await reopened.close(); await rm(dir, {recursive:true, force:true}); }
});
test("history and readiness handle outages without inventing measurements", async () => {
  let online = false;
  const mock = new MockAdapter();
  const adapter: Adapter = {
    async list() { if (!online) throw new Error("offline"); return mock.list(); },
    subscribe: listener => mock.subscribe(listener),
    control: (id, command) => mock.control(id, command)
  };
  const history = new SensorHistory(":memory:");
  try {
    const app = createApp(adapter, "", 15000, {usersJson, history, gatewayId:"home-pi", mode:"home-assistant"});
    const auth = {headers:headers(adri)};
    assert.equal((await app.request("/health")).status, 200);
    assert.equal((await app.request("/ready")).status, 503);
    assert.equal((await app.request("/v1/history/sensor.bedroom_temperature")).status, 401);
    await history.sample(adapter);
    assert.deepEqual(history.query("sensor.bedroom_temperature",24), []);
    online = true;
    await history.sample(adapter);
    assert.equal((await app.request("/ready")).status, 200);
    const status = await (await app.request("/v1/status",auth)).json();
    assert.equal(status.gatewayId,"home-pi");
    assert.equal(status.deviceService,"ready");
    assert.equal(status.history.storageOk,true);
    const response = await app.request("/v1/history/sensor.bedroom_temperature?hours=2",auth);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.readings.length,1);
    for (const path of ["/v1/history/light.bedroom","/v1/history/sensor.bedroom_temperature?hours=169","/v1/history/sensor.bedroom_temperature?hours=1.5"]) {
      assert.equal((await app.request(path,auth)).status,400);
    }
    online = false;
    await history.sample(adapter);
    assert.equal((await app.request("/ready")).status,503);
    assert.equal((await (await app.request("/v1/history/sensor.bedroom_temperature",auth)).json()).readings.length,1);
  } finally { await history.close(); }
});

test("history buckets average actual samples, preserve extremes and separate units", async () => {
  const history = new SensorHistory(":memory:");
  const base = Math.floor(Date.now()/3600000)*3600000;
  const id = "sensor.bedroom_temperature";
  const sample = (value: number, at: number, unit = "°C") =>
    history.record([{ id, name:"Bedroom", kind:"temperature", available:true, value, unit }], at);
  try {
    sample(20,base);
    sample(22,base+60000);
    sample(24,base+120000);
    sample(75,base+180000,"°F");
    sample(30,base+600000);
    const now = base+720000;
    const raw = history.query(id,1,now);
    assert.equal(raw.length,5);
    const buckets = history.query(id,1,now,"5m");
    assert.deepEqual(buckets,[
      {at:base,kind:"temperature",value:22,unit:"°C",min:20,max:24,count:3},
      {at:base,kind:"temperature",value:75,unit:"°F",min:75,max:75,count:1},
      {at:base+600000,kind:"temperature",value:30,unit:"°C",min:30,max:30,count:1}
    ]);
    const hourly = history.query(id,1,now,"1h");
    assert.equal(hourly.length,2);
    assert.equal(hourly[0].value,24);
    assert.equal(hourly[0].count,4);
    const app = createApp(new MockAdapter(),"",15000,{usersJson,history});
    const auth = {headers:headers(adri)};
    assert.equal((await app.request("/v1/history/"+id+"?bucket=bad",auth)).status,400);
    // Use the live clock for the endpoint test (the synthetic points above may be in the future).
    const response = await app.request("/v1/history/"+id+"?bucket=1h",auth);
    assert.equal(response.status,200);
    const payload = await response.json();
    assert.ok(Array.isArray(payload.readings));
    assert.ok(payload.readings.length > 0);
    assert.ok(payload.readings.every((reading: {count:number}) => reading.count > 0));
    assert.ok(history.status().lastQueryMs !== null);
    assert.ok(history.status().lastWriteMs !== null);
  } finally { await history.close(); }
});
