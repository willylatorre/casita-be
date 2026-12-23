import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "./app.js";
import { MockAdapter } from "./devices.js";
import { HomeStore } from "./home.js";

const token = "test-only-token-1234567890";
const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
const dim = { id: "light.living_room", on: true, brightness: 30 };
const desk = { id: "switch.desk_lamp", on: false, brightness: null };
function fixture(actions: unknown[], status = 200) {
  const adapter = new MockAdapter();
  const home = new HomeStore();
  const requests: string[] = [];
  const app = createApp(adapter, token, 15000, { home, chat: {
    key: "provider-secret", model: "test-model",
    transport: async (_url, init) => {
      requests.push(String(init?.body));
      const text = JSON.stringify({ answer: "Preview", actions });
      return Response.json({ status: "completed", usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 }, output: [{ type: "message", id: "msg_test", role: "assistant",
        content: [{ type: "output_text", text, annotations: [] }] }] }, { status });
    }
  } });
  const ask = (message = "Dim the floor lamp and turn off the desk lamp") =>
    app.request("/v1/chat", { method: "POST", headers, body: JSON.stringify({ message }) });
  return { adapter, home, requests, app, ask };
}
test("chat requires authentication and explicit configuration", async () => {
  const app = createApp(new MockAdapter(), token);
  assert.equal((await app.request("/v1/chat", { method: "POST" })).status, 401);
  assert.equal((await app.request("/v1/chat", { method: "POST", headers })).status, 503);
});
test("multi-device proposals leave devices untouched and omit credentials", async () => {
  const { adapter, ask, requests, home } = fixture([dim, desk]);
  const before = structuredClone(await adapter.list());
  const response = await ask();
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).actions, [dim, desk]);
  assert.deepEqual(await adapter.list(), before);
  assert.ok(!requests[0].includes(token) && !requests[0].includes("provider-secret"));
  assert.equal(JSON.parse(requests[0]).store, false);
  home.close();
});
test("reject entire invalid plans and handle provider errors", async () => {
  for (const action of [dim, {...desk, id:"sensor.living_room_temperature"}, {...desk, id:"missing"},
      {...desk, brightness:30}, {...dim, brightness:110}, {...desk, extra:true}]) {
    const { ask, home } = fixture([dim, action]);
    assert.equal((await ask()).status, 502);
    home.close();
  }
  const { ask, home } = fixture([], 429);
  assert.equal((await ask()).status, 502);
  home.close();
});
test("bound input and spending, allow questions with no actions", async () => {
  const { ask, requests, home } = fixture([]);
  assert.equal((await ask(" ")).status, 400);
  assert.equal((await ask("x".repeat(1201))).status, 400);
  for (let i = 0; i < 10; i++) assert.equal((await ask("What is humidity?")).status, 200);
  assert.equal((await ask()).status, 429);
  assert.equal(requests.length, 10);
  home.close();
});
