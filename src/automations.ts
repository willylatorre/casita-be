import { z } from "zod";
import { actionSchema, SimulatorAdapter, capabilities } from "./simulator.js";
export const ruleSchema=z.object({
  name:z.string().trim().min(1).max(80),enabled:z.boolean(),
  trigger:z.discriminatedUnion("type",[
    z.object({type:z.literal("schedule"),hour:z.number().int().min(0).max(23),minute:z.number().int().min(0).max(59)}).strict(),
    z.object({type:z.literal("temperature"),sensorId:z.string().max(128),aboveC:z.number().min(-40).max(60)}).strict()
  ]),
  targetId:z.string().max(128),action:actionSchema
}).strict();
export type Rule=z.infer<typeof ruleSchema>;
type Entry={rule:Rule;condition?:boolean;lastMinute?:number;lastRunAt?:number;outcome?:"accepted"|"failed"};
export class AutomationEngine {
  private entries=new Map<string,Entry>();
  private timer?:ReturnType<typeof setInterval>;
  private pending?:Promise<void>;
  constructor(private readonly adapter:SimulatorAdapter){}
  list(){return Array.from(this.entries,([id,e])=>({id,...structuredClone(e.rule),lastRunAt:e.lastRunAt??null,outcome:e.outcome??null}));}
  async put(id:string,rule:Rule){
    if(!this.entries.has(id)&&this.entries.size>=32)return false;
    const devices=await this.adapter.list();
    const target=devices.find(d=>d.id===rule.targetId);
    if(!target||!capabilities(target,true).includes(rule.action.type))return false;
    const trigger=rule.trigger;
    if(trigger.type==="temperature"&&!devices.some(d=>d.id===trigger.sensorId&&d.kind==="temperature"&&d.unit==="°C"))return false;
    this.entries.set(id,{rule:structuredClone(rule)});return true;
  }
  delete(id:string){return this.entries.delete(id);}
  tick(now=Date.now()){
    if(!this.pending)this.pending=this.evaluate(now).finally(()=>{this.pending=undefined;});
    return this.pending;
  }
  private async evaluate(now:number){
    let devices;
    try{devices=await this.adapter.list();}catch{for(const e of this.entries.values())e.condition=undefined;return;}
    const date=new Date(now),minute=Math.floor(now/60000);
    for(const e of this.entries.values()){
      if(!e.rule.enabled)continue;
      const trigger=e.rule.trigger;
      let run=false;
      if(trigger.type==="schedule"){
        run=date.getUTCHours()===trigger.hour&&date.getUTCMinutes()===trigger.minute&&e.lastMinute!==minute;
        if(run)e.lastMinute=minute;
      }else{
        const d=devices.find(d=>d.id===trigger.sensorId);
        if(!d||d.kind!=="temperature"||!d.available||d.value===null||d.unit!=="°C"){e.condition=undefined;continue;}
        const condition=d.value>trigger.aboveC;
        run=e.condition===false&&condition;
        e.condition=condition;
      }
      if(run){
        e.lastRunAt=now;
        try{await this.adapter.action(e.rule.targetId,e.rule.action);e.outcome="accepted";}catch{e.outcome="failed";}
      }
    }
  }
  start(){if(!this.timer)this.timer=setInterval(()=>{void this.tick();},5000);}
  async stop(){clearInterval(this.timer);this.timer=undefined;await this.pending;}
}
