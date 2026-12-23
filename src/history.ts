import { DatabaseSync } from "node:sqlite";
import type { Adapter, Device } from "./devices.js";

const minute = 60_000;
const retentionMs = 30 * 24 * 60 * minute;
export type HistoryBucket = "raw" | "5m" | "1h";
export type Reading = { at: number; kind: "temperature" | "humidity"; value: number; unit: string | null; min?: number; max?: number; count?: number };

export class SensorHistory {
  private readonly db: DatabaseSync;
  private timer?: ReturnType<typeof setInterval>;
  private pending?: Promise<void>;
  private lastSampleAt: number | null = null;
  private storageOk = true;
  private lastWriteMs: number | null = null;
  private lastQueryMs: number | null = null;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS readings (
        id TEXT NOT NULL, at INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('temperature','humidity')),
        value REAL NOT NULL, unit TEXT,
        PRIMARY KEY (id, at)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS readings_at ON readings(at);`);
  }
  record(devices: Device[], now = Date.now()) {
    this.recordSeries([{devices,at:now}],now);
  }
  recordSeries(samples: {devices:Device[];at:number}[], now=Date.now()) {
    if(samples.length>1000)throw new Error("Too many history samples");
    const started=performance.now();
    const insert=this.db.prepare("INSERT OR IGNORE INTO readings (id, at, kind, value, unit) VALUES (?, ?, ?, ?, ?)");
    this.db.exec("BEGIN");
    try {
      for(const sample of samples){
        const at=Math.floor(sample.at/minute)*minute;
        for(const d of sample.devices){
          if((d.kind==="temperature"||d.kind==="humidity")&&d.available&&d.value!==null&&Number.isFinite(d.value)){
            insert.run(d.id,at,d.kind,d.value,d.unit);
          }
        }
      }
      this.db.prepare("DELETE FROM readings WHERE at < ?").run(now-retentionMs);
      this.db.exec("COMMIT");
    } catch(error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {this.lastWriteMs=performance.now()-started;}
  }
  query(id: string, hours: number, now = Date.now(), bucket: HistoryBucket = "raw"): Reading[] {
    if (!Number.isInteger(hours) || hours < 1 || hours > 168) throw new Error("Invalid history interval");
    const started = performance.now();
    try {
      if (bucket !== "raw") {
        if (bucket !== "5m" && bucket !== "1h") throw new Error("Invalid history bucket");
        const width = (bucket === "5m" ? 5 : 60) * minute;
        // Group by unit and kind so a unit change never mixes incompatible values.
        return this.db.prepare(`SELECT CAST(at / ? AS INTEGER) * ? AS bucket_at, kind, AVG(value) AS value,
          unit, MIN(value) AS min, MAX(value) AS max, COUNT(*) AS count
          FROM readings WHERE id = ? AND at BETWEEN ? AND ?
          GROUP BY bucket_at, kind, unit ORDER BY bucket_at, kind, unit`)
          .all(width, width, id, now - hours * 60 * minute, now)
          .map(row => ({ at: row.bucket_at, kind: row.kind, value: row.value, unit: row.unit, min: row.min, max: row.max, count: row.count })) as Reading[];
      }
      return this.db.prepare("SELECT at, kind, value, unit FROM readings WHERE id = ? AND at BETWEEN ? AND ? ORDER BY at LIMIT 10081")
        .all(id, now - hours * 60 * minute, now) as unknown as Reading[];
    } finally { this.lastQueryMs = performance.now() - started; }
  }
  status() { return { enabled: true, storageOk: this.storageOk, lastSampleAt: this.lastSampleAt, lastWriteMs: this.lastWriteMs, lastQueryMs: this.lastQueryMs }; }
  async sample(adapter: Adapter) {
    let devices: Device[];
    try { devices = await adapter.list(); } catch { devices = []; }
    // Do not synthesize readings during an outage; still prune old rows.
    try {
      const now = Date.now();
      this.record(devices, now);
      this.storageOk = true;
      if (devices.some(d => (d.kind === "temperature" || d.kind === "humidity") && d.available && d.value !== null && Number.isFinite(d.value))) this.lastSampleAt = now;
    } catch {
      this.storageOk = false;
      console.error("Sensor history write failed");
    }
  }
  start(adapter: Adapter) {
    if (this.timer) return;
    const tick = () => {
      if (!this.pending) this.pending = this.sample(adapter).finally(() => { this.pending = undefined; });
    };
    tick();
    this.timer = setInterval(tick, minute);
  }
  async close() {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.pending;
    this.db.close();
  }
}
