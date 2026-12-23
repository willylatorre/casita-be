import { DatabaseSync } from "node:sqlite";
import type { Adapter, Device } from "./devices.js";

const minute = 60_000;
const retentionMs = 30 * 24 * 60 * minute;
export type Reading = { at: number; kind: "temperature" | "humidity"; value: number; unit: string | null };

export class SensorHistory {
  private readonly db: DatabaseSync;
  private timer?: ReturnType<typeof setInterval>;
  private pending?: Promise<void>;
  private lastSampleAt: number | null = null;
  private storageOk = true;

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
    const at = Math.floor(now / minute) * minute;
    const insert = this.db.prepare("INSERT OR IGNORE INTO readings (id, at, kind, value, unit) VALUES (?, ?, ?, ?, ?)");
    this.db.exec("BEGIN");
    try {
      for (const d of devices) {
        if ((d.kind === "temperature" || d.kind === "humidity") && d.available && d.value !== null && Number.isFinite(d.value)) {
          insert.run(d.id, at, d.kind, d.value, d.unit);
        }
      }
      this.db.prepare("DELETE FROM readings WHERE at < ?").run(now - retentionMs);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  query(id: string, hours: number, now = Date.now()): Reading[] {
    if (!Number.isInteger(hours) || hours < 1 || hours > 168) throw new Error("Invalid history interval");
    return this.db.prepare("SELECT at, kind, value, unit FROM readings WHERE id = ? AND at BETWEEN ? AND ? ORDER BY at LIMIT 10081")
      .all(id, now - hours * 60 * minute, now) as unknown as Reading[];
  }
  status() { return { enabled: true, storageOk: this.storageOk, lastSampleAt: this.lastSampleAt }; }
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
