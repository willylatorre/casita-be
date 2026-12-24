import { test } from "node:test";
import assert from "node:assert/strict";
import { HAStateFeed, type Socket } from "./ha-feed.js";
import { createApp } from "./app.js";
import { HomeAssistantAdapter } from "./devices.js";
class FakeSocket implements Socket {
  onmessage: Socket["onmessage"] = null;
  onclose: Socket["onclose"] = null;
  onerror: Socket["onerror"] = null;
  sent: Record<string, unknown>[] = [];
  closed = false;
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.closed = true; }
  receive(data: object) { this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(data) })); }
  drop() { this.onclose?.({} as CloseEvent); }
}
const light = (state: string, last_updated = "2026-01-01T00:00:00.000Z") =>
  ({ entity_id: "light.room", state, last_updated, attributes: { friendly_name: "Room" } });
const change = (state: ReturnType<typeof light> | null, time_fired = "2026-01-01T00:00:03.000Z") =>
  ({ id: 1, type: "event", event: { event_type: "state_changed", time_fired, data: { entity_id: "light.room", new_state: state } } });
function handshake(socket: FakeSocket) {
  socket.receive({ type: "auth_required" });
  assert.deepEqual(socket.sent[0], { type: "auth", access_token: "test-token" });
  socket.receive({ type: "auth_ok" });
  assert.deepEqual(socket.sent[1], { id: 1, type: "subscribe_events", event_type: "state_changed" });
  socket.receive({ id: 1, type: "result", success: true });
  assert.deepEqual(socket.sent[2], { id: 2, type: "get_states" });
}
function setup(options = {}) {
  const sockets: FakeSocket[] = [];
  const feed = new HAStateFeed(new URL("https://ha.local:8123"), "test-token", {
    reconnectMinMs: 5, reconnectMaxMs: 10, handshakeMs: 1000, pingMs: 1000, ...options,
    socketFactory: url => { assert.equal(url, "wss://ha.local:8123/api/websocket"); const s = new FakeSocket(); sockets.push(s); return s; }
  });
  feed.start();
  return { feed, sockets };
}
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 1000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
test("authenticates, subscribes before snapshot, buffers changes and handles removal", async t => {
  const { feed, sockets } = setup();
  t.after(() => feed.stop());
  const s = sockets[0];
  assert.throws(() => feed.snapshot());
  handshake(s);
  s.receive(change(light("off")));
  s.receive(change(light("on", "2026-01-01T00:00:02.000Z")));
  s.receive({ id: 2, type: "result", success: true, result: [light("off", "2026-01-01T00:00:01.000Z")] });
  assert.equal(feed.snapshot()[0].state, "on");
  let changes = 0;
  const unsubscribe = feed.subscribe(() => changes++);
  s.receive(change(null));
  assert.deepEqual(feed.snapshot(), []);
  assert.equal(changes, 1);
  unsubscribe();
  s.receive(change(light("on")));
  assert.equal(changes, 1);
});
test("does not overwrite a newer snapshot with older buffered events", t => {
  const { feed, sockets } = setup();
  t.after(() => feed.stop());
  const s = sockets[0];
  handshake(s);
  s.receive(change(light("off")));
  s.receive({ id: 2, type: "result", success: true, result: [light("on", "2026-01-01T00:00:01.000Z")] });
  assert.equal(feed.snapshot()[0].state, "on");
});
test("disconnect invalidates cache, reconnects, and resynchronizes without REST polling", async t => {
  const { feed, sockets } = setup();
  t.after(() => feed.stop());
  const adapter = new HomeAssistantAdapter("https://ha.local:8123", "test-token", [], async () => { throw new Error("Unexpected REST request"); }, feed);
  handshake(sockets[0]);
  sockets[0].receive({ id: 2, type: "result", success: true, result: [light("on")] });
  assert.equal((await adapter.list())[0].kind, "light");
  sockets[0].drop();
  await assert.rejects(adapter.list(), /not synchronized/);
  await until(() => sockets.length === 2);
  handshake(sockets[1]);
  sockets[1].receive({ id: 2, type: "result", success: true, result: [light("off")] });
  const device = (await adapter.list())[0];
  assert.equal(device.kind === "light" && device.on, false);
  feed.stop();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(sockets.length, 2);
});
test("auth rejection retries and missing pong invalidates the cache", async t => {
  const { feed, sockets } = setup({ pingMs: 15 });
  t.after(() => feed.stop());
  sockets[0].receive({ type: "auth_required" });
  sockets[0].receive({ type: "auth_invalid" });
  await until(() => sockets.length === 2);
  const s = sockets[1];
  handshake(s);
  s.receive({ id: 2, type: "result", success: true, result: [light("on")] });
  await until(() => s.sent.some(m => m.type === "ping"));
  const ping = s.sent.find(m => m.type === "ping")!;
  s.receive({ type: "pong", id: ping.id });
  assert.equal(feed.snapshot().length, 1);
  await until(() => sockets.length >= 3);
  assert.throws(() => feed.snapshot());
});

test("two SSE clients share the HA feed and recover after disconnect", {timeout: 3000}, async t => {
  const { feed, sockets } = setup();
  t.after(() => feed.stop());
  const adapter = new HomeAssistantAdapter("https://ha.local:8123", "test-token", [], async () => { throw new Error("Unexpected REST request"); }, feed);
  const token = "test-only-token-1234567890";
  const headers = { Authorization: "Bearer " + token };
  const app = createApp(adapter, token, 60000);
  const first = await app.request("/v1/events?kind=light", {headers});
  const second = await app.request("/v1/events?kind=light", {headers});
  const readers = [first.body!.getReader(), second.body!.getReader()];
  async function readBoth(pattern: RegExp) {
    for (const reader of readers) {
      const chunk = await reader.read();
      assert.match(new TextDecoder().decode(chunk.value), pattern);
    }
  }
  try {
    await readBoth(/event: gateway_error/);
    assert.equal((await app.request("/v1/devices", {headers})).status, 502);
    handshake(sockets[0]);
    sockets[0].receive({ id: 2, type: "result", success: true, result: [light("on")] });
    await readBoth(/"on":true/);
    assert.equal(sockets.length, 1);
    sockets[0].receive(change(light("off", "2026-01-01T00:00:02.000Z")));
    await readBoth(/"on":false/);
    sockets[0].drop();
    await readBoth(/event: gateway_error/);
    await until(() => sockets.length === 2);
    handshake(sockets[1]);
    sockets[1].receive({ id: 2, type: "result", success: true, result: [light("on")] });
    await readBoth(/"on":true/);
    assert.equal(sockets[1].sent.filter(m => m.type === "get_states").length, 1);
  } finally {
    await Promise.all(readers.map(reader => reader.cancel()));
  }
});

test("normalizes only exposed changes, suppresses noise and isolates callers", async t => {
  const { feed, sockets } = setup();
  t.after(() => feed.stop());
  const socket = sockets[0];
  const adapter = new HomeAssistantAdapter("https://ha.local:8123", "test-token", [], async () => { throw new Error("Unexpected REST request"); }, feed);
  handshake(socket);
  socket.receive({ id: 2, type: "result", success: true, result: [light("on")] });
  // All subsequent reads/changes must use the incremental cache, not a full snapshot.
  const snapshot = feed.snapshot.bind(feed);
  feed.snapshot = () => { throw new Error("Unexpected full snapshot"); };
  let notifications = 0;
  const unsubscribe = adapter.subscribe(() => notifications++);
  t.after(unsubscribe);
  const initial = await adapter.list();
  initial[0].name = "mutated";
  assert.equal((await adapter.list())[0].name, "Room");
  socket.receive(change(light("on", "2026-01-01T00:00:01.000Z")));
  const irrelevant = {entity_id:"binary_sensor.noise", state:"on", attributes:{}};
  socket.receive({id:1,type:"event",event:{event_type:"state_changed",data:{entity_id:irrelevant.entity_id,new_state:irrelevant}}});
  assert.equal(notifications,0);
  socket.receive(change(light("off", "2026-01-01T00:00:02.000Z")));
  assert.equal(notifications,1);
  const updated = (await adapter.list())[0];
  assert.equal(updated.kind === "light" && updated.on,false);
  socket.receive(change(light("on", "2026-01-01T00:00:01.000Z")));
  assert.equal(notifications,1);
  socket.receive(change(null));
  assert.deepEqual(await adapter.list(),[]);
  assert.equal(notifications,2);
  feed.snapshot = snapshot;
  socket.drop();
  await assert.rejects(adapter.list(), /not synchronized/);
  await until(() => sockets.length === 2);
  handshake(sockets[1]);
  sockets[1].receive({ id:2,type:"result",success:true,result:[light("on")] });
  assert.equal((await adapter.list()).length,1);
});


test("Tractive controls target only configured collar switches, not generic device control", async t => {
  const {feed,sockets} = setup();
  t.after(() => feed.stop());
  const requests: { url: string; body: unknown }[] = [];
  const adapter = new HomeAssistantAdapter("https://ha.local:8123", "test-token", [], async (url, init) => {
    requests.push({url:String(url),body:JSON.parse(String(init?.body))});
    return Response.json([]);
  }, feed);
  handshake(sockets[0]);
  sockets[0].receive({id:2,type:"result",success:true,result:[
    {entity_id:"switch.wifi_led",state:"off",attributes:{}},
    {entity_id:"switch.wifi_live_tracking",state:"unavailable",attributes:{}},
    {entity_id:"switch.other",state:"on",attributes:{}}
  ]});
  const token = "d".repeat(64);
  const app = createApp(adapter, token, 15000, {mode:"home-assistant",petEntities:{led:"switch.wifi_led",liveTracking:"switch.wifi_live_tracking"}});
  const headers = {"Content-Type":"application/json",Authorization:"Bearer "+token};
  assert.deepEqual(await adapter.list(), []);
  assert.equal((await app.request("/v1/pet/light",{method:"POST",headers,body:'{"on":true}'})).status,200);
  assert.deepEqual(requests,[{url:"https://ha.local:8123/api/services/switch/turn_on",body:{entity_id:"switch.wifi_led"}}]);
  assert.equal((await app.request("/v1/pet/tracking",{method:"POST",headers,body:'{"on":true}'})).status,409);
  assert.equal((await app.request("/v1/devices/switch.wifi_led/control",{method:"POST",headers,body:'{"on":true}'})).status,404);
  assert.equal(requests.length,1);
  sockets[0].drop();
  assert.equal((await app.request("/v1/pet/light",{method:"POST",headers,body:'{"on":false}'})).status,409);
  assert.equal(requests.length,1);
});
