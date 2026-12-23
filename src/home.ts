import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { Device } from "./devices.js";
import { capabilities } from "./simulator.js";

export const roomId = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
export const roomSchema = z.object({name:z.string().trim().min(1).max(80)}).strict();
export const preferenceSchema = z.object({
  name:z.string().trim().min(1).max(80).nullable().optional(),
  roomId:roomId.nullable().optional(),
  favorite:z.boolean().optional()
}).strict().refine(v=>Object.keys(v).length>0);
type Preference = z.infer<typeof preferenceSchema>;
const initialRooms = {living:"Living room",bedroom:"Bedroom",office:"Office",entry:"Entry",laundry:"Laundry"};
const fixtureRoom = (id:string) => id.includes("living_room") || id.includes("lg_tv") || id.includes("apple_tv") || id.includes("petcube") ? "living"
  : id.includes("bedroom") || id.includes("midea") ? "bedroom"
  : id.includes("desk") ? "office" : id.includes("blink") ? "entry" : id.includes("laundry") ? "laundry" : null;
export class HomeStore {
  private readonly db: DatabaseSync;
  constructor(path=":memory:", private readonly simulation=false) {
    this.db=new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS rooms(id TEXT PRIMARY KEY,name TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS preferences(id TEXT PRIMARY KEY,name TEXT,room_id TEXT REFERENCES rooms(id)) STRICT;
      CREATE TABLE IF NOT EXISTS favorites(user_id TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(user_id,id)) STRICT;`);
    if(simulation) for(const [id,name] of Object.entries(initialRooms)) this.db.prepare("INSERT OR IGNORE INTO rooms VALUES (?,?)").run(id,name);
  }
  rooms() { return this.db.prepare("SELECT id,name FROM rooms ORDER BY id").all(); }
  putRoom(id:string,name:string) {
    if(!this.db.prepare("SELECT 1 FROM rooms WHERE id=?").get(id) && this.rooms().length>=64) throw new Error("Room limit reached");
    this.db.prepare("INSERT INTO rooms VALUES (?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name").run(id,name);
  }
  catalog(devices:Device[],user:string,simulated=this.simulation) {
    const preferences=new Map(this.db.prepare("SELECT id,name,room_id FROM preferences").all().map(r=>[r.id,r]));
    const favorites=new Set(this.db.prepare("SELECT id FROM favorites WHERE user_id=?").all(user).map(r=>r.id));
    return devices.map(d=>{
      const p=preferences.get(d.id);
      return {...d,displayName:p?.name??d.name,roomId:p?p.room_id:(this.simulation?fixtureRoom(d.id):null),favorite:favorites.has(d.id),capabilities:capabilities(d,this.simulation),simulated};
    }).sort((a,b)=>a.id.localeCompare(b.id));
  }
  patch(id:string,user:string,p:Preference) {
    if(p.roomId && !this.db.prepare("SELECT 1 FROM rooms WHERE id=?").get(p.roomId)) return false;
    const previous=this.db.prepare("SELECT name,room_id FROM preferences WHERE id=?").get(id);
    this.db.exec("BEGIN");
    try {
      if(p.name!==undefined||p.roomId!==undefined) this.db.prepare("INSERT INTO preferences VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,room_id=excluded.room_id")
        .run(id,p.name===undefined?(previous?.name??null):p.name,p.roomId===undefined?(previous?previous.room_id:(this.simulation?fixtureRoom(id):null)):p.roomId);
      if(p.favorite===true)this.db.prepare("INSERT OR IGNORE INTO favorites VALUES (?,?)").run(user,id);
      if(p.favorite===false)this.db.prepare("DELETE FROM favorites WHERE user_id=? AND id=?").run(user,id);
      this.db.exec("COMMIT"); return true;
    } catch(e) { this.db.exec("ROLLBACK");throw e; }
  }
  close(){this.db.close();}
}
