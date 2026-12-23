import { test } from "node:test";
import assert from "node:assert/strict";
import { HomeAssistantAdapter, normalizeState } from "./devices.js";
test("normalizes sensors without fabricating unavailable values", () => {
  const attributes = {device_class:"temperature",unit_of_measurement:"°F"};
  assert.deepEqual(normalizeState({entity_id:"sensor.room",state:"70.5",attributes},new Set()), {
    id:"sensor.room",name:"sensor.room",kind:"temperature",available:true,value:70.5,unit:"°F"
  });
  const unavailable = normalizeState({entity_id:"sensor.room",state:"unavailable",attributes},new Set());
  assert.equal(unavailable?.available,false);
  assert.equal(unavailable && "value" in unavailable ? unavailable.value : undefined,null);
});
test("only explicitly allowed switches can be controlled", async () => {
  const calls: {url:string;init?:RequestInit}[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    calls.push({url:String(input),init});
    return Response.json([]);
  };
  const adapter = new HomeAssistantAdapter("http://ha.local:8123","test-ha-token",["switch.desk"],fakeFetch);
  await assert.rejects(adapter.control("switch.heater",{on:true}));
  await assert.rejects(adapter.control("sensor.room",{on:true}));
  await adapter.control("switch.desk",{on:true});
  assert.equal(calls.length,1);
  assert.equal(calls[0].url,"http://ha.local:8123/api/services/switch/turn_on");
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)),{entity_id:"switch.desk"});
  await adapter.control("light.room",{on:true,brightness:70});
  assert.deepEqual(JSON.parse(String(calls[1].init?.body)),{entity_id:"light.room",brightness_pct:70});
});
