import { z } from "zod";
import { MockAdapter, type Device, type Command } from "./devices.js";

export const actionSchema = z.discriminatedUnion("type", [
  z.object({type:z.literal("power"),on:z.boolean()}).strict(),
  z.object({type:z.literal("color"),hex:z.string().regex(/^#[0-9a-fA-F]{6}$/)}).strict(),
  z.object({type:z.literal("playback"),playing:z.boolean()}).strict(),
  z.object({type:z.literal("climate"),targetC:z.number().min(16).max(30),mode:z.enum(["cool","fan","dry"]),fan:z.enum(["low","medium","high","auto"])}).strict()
]);
export type Action = z.infer<typeof actionSchema>;
export const scenarioSchema = z.discriminatedUnion("type",[
  z.object({type:z.literal("connection"),online:z.boolean()}).strict(),
  z.object({type:z.literal("availability"),id:z.string().max(128),available:z.boolean()}).strict(),
  z.object({type:z.literal("sensor"),id:z.string().max(128),value:z.number().min(-40).max(100)}).strict(),
  z.object({type:z.literal("doorbell"),ring:z.boolean(),motion:z.boolean()}).strict(),
  z.object({type:z.literal("laundry"),remainingMinutes:z.number().int().min(0).max(180)}).strict()
]);
export type Scenario = z.infer<typeof scenarioSchema>;
export function capabilities(d: Device, simulation: boolean): string[] {
  switch (d.kind) {
    case "light": return simulation ? ["power","brightness","color"] : ["power", ...(d.brightness === null ? [] : ["brightness"])];
    case "switch": return ["power"];
    case "temperature": case "humidity": return ["reading","history"];
    case "battery": return ["reading"];
    case "media": return ["power","playback"];
    case "climate": return ["power","climate"];
    case "laundry": return ["cycle_status"];
    case "doorbell": return ["motion","ring"];
    case "camera": return ["availability"];
  }
}
export class SimulationError extends Error {
  constructor(message: string, readonly status: 404 | 409 | 422 | 503) { super(message); }
}
export class SimulatorAdapter extends MockAdapter {
  private online = true;
  constructor() {
    super();
    this.devices.push(
      {id:"sensor.living_room_battery",name:"Living room Meter Plus battery",kind:"battery",available:true,value:96,unit:"%"},
      {id:"sensor.bedroom_battery",name:"Bedroom Meter Plus battery",kind:"battery",available:true,value:91,unit:"%"},
      {id:"media_player.lg_tv",name:"LG TV",kind:"media",available:true,on:false,playing:false},
      {id:"media_player.apple_tv",name:"Apple TV",kind:"media",available:true,on:false,playing:false},
      {id:"climate.midea_ac",name:"Midea U-shaped AC",kind:"climate",available:false,on:false,targetC:23,mode:"cool",fan:"auto"},
      {id:"sensor.samsung_laundry",name:"Samsung laundry",kind:"laundry",available:true,status:"idle",remainingMinutes:0},
      {id:"event.blink_doorbell",name:"Blink doorbell",kind:"doorbell",available:true,motion:false,lastRingAt:null},
      {id:"camera.petcube",name:"Petcube 360",kind:"camera",available:true,online:true}
    );
    for (const device of this.devices) if (device.kind === "light") device.color = "#ffd6a3";
  }
  private ensureOnline() { if (!this.online) throw new SimulationError("Simulator disconnected",503); }
  private find(id: string) {
    const device = this.devices.find(d=>d.id===id);
    if (!device) throw new SimulationError("Unknown device",404);
    return device;
  }
  override async list() { this.ensureOnline(); return super.list(); }
  override async control(id: string, command: Command) { this.ensureOnline(); return super.control(id,command); }
  async action(id:string, action:Action) {
    this.ensureOnline();
    const d=this.find(id);
    if (!d.available) throw new SimulationError("Device unavailable",409);
    switch(action.type) {
      case "power":
        if (d.kind !== "light" && d.kind !== "switch" && d.kind !== "media" && d.kind !== "climate") throw new SimulationError("Unsupported action",422);
        d.on=action.on;
        if (d.kind === "media" && !d.on) d.playing=false;
        break;
      case "color":
        if (d.kind !== "light" || !d.on) throw new SimulationError("Turn on a light before changing color",422);
        d.color=action.hex.toLowerCase(); break;
      case "playback":
        if (d.kind !== "media" || !d.on) throw new SimulationError("Media device must be on",422);
        d.playing=action.playing; break;
      case "climate":
        if (d.kind !== "climate") throw new SimulationError("Unsupported action",422);
        d.targetC=action.targetC; d.mode=action.mode; d.fan=action.fan; break;
    }
    this.notify();
  }
  scenario(event:Scenario, now=Date.now()) {
    if(event.type==="connection") { this.online=event.online; this.notify();return; }
    this.ensureOnline();
    if(event.type==="availability") { const d=this.find(event.id);d.available=event.available;if(d.kind==="camera")d.online=event.available; }
    else if(event.type==="sensor") {
      const d=this.find(event.id);
      if(d.kind!=="temperature"&&d.kind!=="humidity"&&d.kind!=="battery")throw new SimulationError("Not a sensor",422);
      if(!d.available)throw new SimulationError("Device unavailable",409);
      if((d.kind==="humidity"||d.kind==="battery")&&event.value<0)throw new SimulationError("Invalid percentage",422);
      d.value=event.value;
    } else if(event.type==="doorbell") {
      const d=this.find("event.blink_doorbell");
      if(d.kind!=="doorbell"||!d.available)throw new SimulationError("Doorbell unavailable",409);
      d.motion=event.motion;if(event.ring)d.lastRingAt=now;
    } else if(event.type==="laundry") {
      const d=this.find("sensor.samsung_laundry");
      if(d.kind!=="laundry"||!d.available)throw new SimulationError("Laundry unavailable",409);
      d.remainingMinutes=event.remainingMinutes;d.status=event.remainingMinutes?"running":"finished";
    }
    this.notify();
  }
}
