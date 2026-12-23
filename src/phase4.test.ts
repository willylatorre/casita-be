import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createApp} from "./app.js";
import {MockAdapter} from "./devices.js";
import {SimulatorAdapter} from "./simulator.js";
import {HomeStore} from "./home.js";
import {AutomationEngine} from "./automations.js";
import {SensorHistory} from "./history.js";
const adri="adri-test-token-123456789012345",anna="anna-test-token-123456789012345";
const usersJson=JSON.stringify({adri,anna});
const auth=(token=adri)=>({Authorization:"Bearer "+token,"Content-Type":"application/json"});
test("virtual catalog exposes device capabilities and preserves original mock inventory",async()=>{
  const adapter=new SimulatorAdapter(),home=new HomeStore(":memory:",true);
  try{
    const app=createApp(adapter,"",15000,{usersJson,home,mode:"simulator"});
    const response=await app.request("/v1/home",{headers:auth()});
    assert.equal(response.status,200);
    const payload=await response.json();
    assert.equal(payload.devices.length,15);
    assert.ok(payload.devices.every((d:{simulated:boolean})=>d.simulated));
    assert.deepEqual(payload.devices.find((d:{id:string})=>d.id==="climate.midea_ac").capabilities,["power","climate"]);
    assert.equal((await new MockAdapter().list()).length,7);
    assert.equal((await app.request("/v1/devices",{headers:auth()})).status,200);
    const lights=await (await app.request("/v1/devices",{headers:auth()})).json();
    assert.equal(lights.devices.length,2);
  }finally{home.close();}
});
test("shared room/name metadata persists and favorites stay per user",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"casita-home-"));
  const path=join(dir,"home.sqlite"),adapter=new SimulatorAdapter();
  let home=new HomeStore(path,true);
  const request=(app:ReturnType<typeof createApp>,url:string,method:string,body:object,token=adri)=>app.request(url,{method,headers:auth(token),body:JSON.stringify(body)});
  try{
    const app=createApp(adapter,"",15000,{usersJson,home,mode:"simulator"});
    assert.equal((await request(app,"/v1/rooms/kitchen","PUT",{name:"Kitchen"})).status,200);
    assert.equal((await request(app,"/v1/devices/light.bedroom/preferences","PATCH",{name:"Reading light",roomId:"kitchen",favorite:true})).status,200);
    assert.equal((await request(app,"/v1/devices/light.bedroom/preferences","PATCH",{roomId:"missing"})).status,422);
    home.close();home=new HomeStore(path,true);
    const reopened=createApp(adapter,"",15000,{usersJson,home,mode:"simulator"});
    for(const [token,favorite] of [[adri,true],[anna,false]] as const){
      const result=await(await reopened.request("/v1/home",{headers:auth(token)})).json();
      const d=result.devices.find((v:{id:string})=>v.id==="light.bedroom");
      assert.equal(d.displayName,"Reading light");assert.equal(d.roomId,"kitchen");assert.equal(d.favorite,favorite);
    }
  }finally{home.close();await rm(dir,{recursive:true,force:true});}
});
test("simulation actions and errors stream without touching real adapters",{timeout:3000},async()=>{
  const adapter=new SimulatorAdapter(),app=createApp(adapter,"",60000,{usersJson,mode:"simulator"});
  const post=(url:string,body:object)=>app.request(url,{method:"POST",headers:auth(),body:JSON.stringify(body)});
  const response=await app.request("/v1/events?kind=doorbell",{headers:auth()});
  const reader=response.body!.getReader();
  const read=async()=>new TextDecoder().decode((await reader.read()).value);
  try{
    assert.match(await read(),/event: devices/);
    assert.equal((await post("/v1/simulator/scenario",{type:"doorbell",ring:true,motion:true})).status,200);
    assert.match(await read(),/"motion":true/);
    assert.equal((await post("/v1/devices/climate.midea_ac/action",{type:"power",on:true})).status,409);
    await post("/v1/simulator/scenario",{type:"availability",id:"climate.midea_ac",available:true});
    assert.equal((await post("/v1/devices/climate.midea_ac/action",{type:"climate",targetC:22,mode:"cool",fan:"auto"})).status,200);
    assert.equal((await post("/v1/devices/camera.petcube/action",{type:"power",on:true})).status,422);
    await post("/v1/simulator/scenario",{type:"connection",online:false});
    assert.match(await read(),/event: gateway_error/);
    assert.equal((await app.request("/ready")).status,503);
    await post("/v1/simulator/scenario",{type:"connection",online:true});
    assert.match(await read(),/event: devices/);
    const realPath=createApp(new MockAdapter(),"",15000,{usersJson});
    assert.equal((await realPath.request("/v1/simulator/scenario",{method:"POST",headers:auth(),body:JSON.stringify({type:"connection",online:false})})).status,403);
    assert.equal((await realPath.request("/v1/devices/light.bedroom/action",{method:"POST",headers:auth(),body:JSON.stringify({type:"power",on:true})})).status,403);
  }finally{await reader.cancel();}
});
test("automation triggers on threshold crossing and schedule once per minute",async()=>{
  const adapter=new SimulatorAdapter(),engine=new AutomationEngine(adapter);
  try{
    assert.equal(await engine.put("warm",{name:"Warm room",enabled:true,trigger:{type:"temperature",sensorId:"sensor.bedroom_temperature",aboveC:23},targetId:"light.bedroom",action:{type:"power",on:true}}),true);
    const t=Date.UTC(2026,11,23,15,30);
    await engine.tick(t);
    adapter.scenario({type:"sensor",id:"sensor.bedroom_temperature",value:25});
    await engine.tick(t+1000);
    assert.equal(engine.list()[0].outcome,"accepted");
    const d=(await adapter.list()).find(d=>d.id==="light.bedroom");
    assert.equal(d?.kind==="light"&&d.on,true);
    await engine.tick(t+2000);
    assert.equal(engine.list()[0].lastRunAt,t+1000);
    assert.equal(await engine.put("schedule",{name:"Lights off",enabled:true,trigger:{type:"schedule",hour:15,minute:30},targetId:"light.bedroom",action:{type:"power",on:false}}),true);
    await engine.tick(t+3000);await engine.tick(t+4000);
    assert.equal(engine.list()[1].lastRunAt,t+3000);
    assert.equal(engine.list()[1].outcome,"accepted");
  }finally{await engine.stop();}
});
test("seeded history remains bounded and deterministic on repeated calls",async()=>{
  const adapter=new SimulatorAdapter(),history=new SensorHistory(":memory:");
  const app=createApp(adapter,"",15000,{usersJson,history,mode:"simulator"});
  try{
    for(let i=0;i<2;i++)assert.equal((await app.request("/v1/simulator/seed-history",{method:"POST",headers:auth()})).status,200);
    const result=await(await app.request("/v1/history/sensor.bedroom_temperature?hours=24", {headers:auth()})).json();
    assert.ok(result.readings.length>=95&&result.readings.length<=96);
  }finally{await history.close();}
});
