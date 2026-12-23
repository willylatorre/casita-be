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

function streamingFixture(actions: unknown[], incomplete = false) {
  const adapter = new MockAdapter();
  const home = new HomeStore();
  const requests: string[] = [];
  const app = createApp(adapter, token, 15000, { home, chat: {
    key: "provider-secret", model: "test-model",
    transport: async (_url, init) => {
      requests.push(String(init?.body));
      const chunks = [
        { type:"response.created", response:{ id:"resp_test", created_at:1, model:"test-model" } },
        { type:"response.output_item.added", output_index:0, item:{ type:"message", id:"msg_test" } },
        { type:"response.output_text.delta", item_id:"msg_test", output_index:0, delta:'{"answer":"Preview' },
        { type:"response.output_text.delta", item_id:"msg_test", output_index:0, delta:'","actions":' + JSON.stringify(actions) + '}' },
        { type:"response.output_item.done", output_index:0, item:{ type:"message", id:"msg_test" } },
        { type:incomplete ? "response.incomplete" : "response.completed", response:{
          usage:{ input_tokens:10, output_tokens:10, total_tokens:20 },
          ...(incomplete ? { incomplete_details:{ reason:"max_output_tokens" } } : {})
        } }
      ];
      const encoder = new TextEncoder();
      let index = 0;
      return new Response(new ReadableStream({
        async pull(controller) {
          if (index === chunks.length) { controller.close(); return; }
          // Split provider chunks over time to exercise progressive delivery.
          if (index === 3) await new Promise(resolve => setTimeout(resolve, 15));
          controller.enqueue(encoder.encode("data: " + JSON.stringify(chunks[index++]) + "\n\n"));
        }
      }), { headers:{ "Content-Type":"text/event-stream" } });
    }
  } });
  const ask = (message="Dim living room and turn off desk lamp", path="/v1/chat/stream") =>
    app.request(path,{ method:"POST", headers, body:JSON.stringify({ message }) });
  return { adapter, home, requests, app, ask };
}

function parseEvents(text: string) {
  return text.trim().split(/\n\n/).filter(Boolean).map(block => {
    const event = block.match(/^event: (.+)$/m)?.[1];
    const data = block.match(/^data: (.+)$/m)?.[1];
    return {event, data:JSON.parse(data ?? "null")};
  });
}

test("stream emits provisional text and only a validated terminal plan", async () => {
  const {adapter,home,requests,ask} = streamingFixture([dim,desk]);
  try {
    const before=structuredClone(await adapter.list());
    const response=await ask();
    assert.equal(response.status,200);
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
    const events=parseEvents(await response.text());
    assert.ok(events.some(e=>e.event==="preview"));
    for(const event of events.filter(e=>e.event==="preview")) {
      assert.deepEqual(Object.keys(event.data),["answer"]);
    }
    assert.deepEqual(events.at(-1),{event:"result",data:{answer:"Preview",actions:[dim,desk]}});
    assert.deepEqual(await adapter.list(),before);
    assert.equal(JSON.parse(requests[0]).store,false);
    assert.equal(JSON.parse(requests[0]).stream,true);
  } finally {home.close();}
});

test("stream invalid or incomplete output never emits a result", async () => {
  for(const [actions,incomplete] of [[[{...dim,id:"sensor.living_room_temperature"}],false],[[dim],true]] as const) {
    const {home,ask}=streamingFixture([...actions],incomplete);
    try {
      const events=parseEvents(await (await ask()).text());
      assert.equal(events.at(-1)?.event,"error");
      assert.ok(!events.some(e=>e.event==="result"));
    } finally {home.close();}
  }
});

test("stream authenticates, validates input and shares the non-stream rate limit", async () => {
  const {home,app,ask,requests}=streamingFixture([]);
  try {
    assert.equal((await app.request("/v1/chat/stream",{method:"POST"})).status,401);
    assert.equal((await ask(" ")).status,400);
    for(let i=0;i<10;i++) {
      const response=await ask("What is humidity?");
      assert.equal(response.status,200);
      await response.text();
    }
    assert.equal((await ask("What is humidity?","/v1/chat")).status,429);
    assert.equal(requests.length,10);
  } finally {home.close();}
});

test("disconnect aborts the upstream generation before a terminal plan", { timeout: 3000 }, async () => {
  const home = new HomeStore();
  let resolveAbort!: () => void;
  const aborted = new Promise<void>(resolve => { resolveAbort=resolve; });
  const app = createApp(new MockAdapter(),token,15000,{ home, chat:{
    key:"provider-secret", model:"test-model",
    transport:async (_url,init) => {
      const encoder = new TextEncoder();
      const chunks = [
        {type:"response.created",response:{id:"resp_test",created_at:1,model:"test-model"}},
        {type:"response.output_item.added",output_index:0,item:{type:"message",id:"msg_test"}},
        {type:"response.output_text.delta",item_id:"msg_test",delta:'{"answer":"Preview'}
      ];
      return new Response(new ReadableStream({
        start(controller) {
          for(const chunk of chunks) controller.enqueue(encoder.encode("data: "+JSON.stringify(chunk)+"\n\n"));
          init?.signal?.addEventListener("abort",()=> {
            resolveAbort();
            try { controller.error(init.signal?.reason); } catch {}
          },{once:true});
        }
      }),{headers:{"Content-Type":"text/event-stream"}});
    }
  } });
  try {
    const response=await app.request("/v1/chat/stream",{method:"POST",headers,body:JSON.stringify({message:"Hello"})});
    const reader=response.body!.getReader();
    const first=await reader.read();
    assert.match(new TextDecoder().decode(first.value),/event: preview/);
    await reader.cancel();
    await aborted;
  } finally {home.close();}
});
