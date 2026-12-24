import { HAStateFeed, type FeedUpdate } from "./ha-feed.js";

export const deviceKinds = ["light", "switch", "temperature", "humidity", "battery", "media", "climate", "laundry", "doorbell", "camera"] as const;
export type DeviceKind = typeof deviceKinds[number];
type BaseDevice = { id: string; name: string; available: boolean };
export type Light = BaseDevice & { kind: "light"; on: boolean; brightness: number | null; color?: string };
export type Switch = BaseDevice & { kind: "switch"; on: boolean };
export type Sensor = BaseDevice & { kind: "temperature" | "humidity"; value: number | null; unit: string | null };
export type VirtualDevice =
  | (BaseDevice & { kind: "battery"; value: number; unit: "%" })
  | (BaseDevice & { kind: "media"; on: boolean; playing: boolean })
  | (BaseDevice & { kind: "climate"; on: boolean; targetC: number; mode: "cool" | "fan" | "dry"; fan: "low" | "medium" | "high" | "auto" })
  | (BaseDevice & { kind: "laundry"; status: "idle" | "running" | "finished"; remainingMinutes: number })
  | (BaseDevice & { kind: "doorbell"; motion: boolean; lastRingAt: number | null })
  | (BaseDevice & { kind: "camera"; online: boolean });
export type Device = Light | Switch | Sensor | VirtualDevice;
export type Command = { on: boolean; brightness?: number };
export interface Adapter {
  list(): Promise<Device[]>;
  subscribe(listener: () => void): () => void;
  control(id: string, command: Command): Promise<void>;
}

export class MockAdapter implements Adapter {
  protected listeners = new Set<() => void>();
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  protected devices: Device[] = [
    { id: "light.living_room", name: "Living room", kind: "light", available: true, on: true, brightness: 65 },
    { id: "light.bedroom", name: "Bedroom", kind: "light", available: true, on: false, brightness: 40 },
    { id: "switch.desk_lamp", name: "Desk lamp", kind: "switch", available: true, on: false },
    { id: "sensor.living_room_temperature", name: "Living room temperature", kind: "temperature", available: true, value: 21.4, unit: "°C" },
    { id: "sensor.living_room_humidity", name: "Living room humidity", kind: "humidity", available: true, value: 43, unit: "%" },
    { id: "sensor.bedroom_temperature", name: "Bedroom temperature", kind: "temperature", available: true, value: 20.2, unit: "°C" },
    { id: "sensor.bedroom_humidity", name: "Bedroom humidity", kind: "humidity", available: true, value: 47, unit: "%" }
  ];
  async list() { return structuredClone(this.devices); }
  async control(id: string, command: Command) {
    const device = this.devices.find(d => d.id === id);
    if (!device || (device.kind !== "light" && device.kind !== "switch")) throw new Error("Not controllable");
    if (!device.available || (device.kind === "switch" && command.brightness !== undefined)) throw new Error("Unsupported command");
    device.on = command.on;
    if (device.kind === "light" && command.on && command.brightness !== undefined) device.brightness = command.brightness;
    this.notify();
  }
  protected notify() { for (const listener of this.listeners) listener(); }
}

export type HAState = {
  entity_id: string; state: string; last_updated?: string;
  attributes: { friendly_name?: string; brightness?: number; device_class?: string; unit_of_measurement?: string };
};
export function normalizeState(s: HAState, switchIds: ReadonlySet<string>): Device | null {
  const id = s.entity_id;
  const base = { id, name: s.attributes.friendly_name ?? id, available: !["unknown", "unavailable"].includes(s.state) };
  if (id.startsWith("light.")) {
    return { ...base, kind: "light", on: s.state === "on",
      brightness: typeof s.attributes.brightness === "number" && Number.isFinite(s.attributes.brightness)
        ? Math.max(0, Math.min(100, Math.round(s.attributes.brightness / 255 * 100))) : null };
  }
  if (id.startsWith("switch.") && switchIds.has(id)) return { ...base, kind: "switch", on: s.state === "on" };
  const kind = s.attributes.device_class;
  if (id.startsWith("sensor.") && (kind === "temperature" || kind === "humidity")) {
    const value = s.state.trim() === "" ? NaN : Number(s.state);
    return { ...base, kind, available: base.available && Number.isFinite(value),
      value: base.available && Number.isFinite(value) ? value : null, unit: s.attributes.unit_of_measurement ?? null };
  }
  return null;
}

export class HomeAssistantAdapter implements Adapter {
  private readonly baseURL: URL;
  private readonly switchIds: ReadonlySet<string>;
  private readonly feed: HAStateFeed;
  private devices: Map<string, Device> | null = null;
  private listeners = new Set<() => void>();
  constructor(url: string, private token: string, switchIds: Iterable<string> = [], private fetcher: typeof fetch = fetch, feed?: HAStateFeed) {
    this.baseURL = new URL(url);
    if (!["http:", "https:"].includes(this.baseURL.protocol) || this.baseURL.username || this.baseURL.password) throw new Error("Invalid HA_URL");
    this.switchIds = new Set(switchIds);
    this.feed = feed ?? new HAStateFeed(this.baseURL, token);
    this.feed.subscribe(update => this.update(update));
    try { this.rebuild(); } catch { /* Feed is not ready yet. */ }
  }
  start() { this.feed.start(); }
  selectedStates(ids: readonly string[]) { return this.feed.selectedStates(ids); }
  stop() { this.feed.stop(); }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  private rebuild() {
    const devices = new Map<string, Device>();
    for (const state of this.feed.snapshot()) {
      const device = normalizeState(state, this.switchIds);
      if (device) devices.set(device.id, device);
    }
    this.devices = devices;
  }
  private update(update: FeedUpdate) {
    if (update.type === "reset") {
      if (update.ready) this.rebuild();
      else this.devices = null;
    } else {
      if (!this.devices) return;
      const previous = this.devices.get(update.id);
      const next = update.state ? normalizeState(update.state, this.switchIds) : null;
      if (!previous && !next) return;
      // Normalized devices contain only scalar values with stable property order.
      if (previous && next && JSON.stringify(previous) === JSON.stringify(next)) return;
      if (next) this.devices.set(update.id, next);
      else this.devices.delete(update.id);
    }
    for (const listener of this.listeners) listener();
  }
  private async request(path: string, body?: object) {
    const response = await this.fetcher(new URL(path, this.baseURL), {
      method: body ? "POST" : "GET",
      headers: { Authorization: "Bearer " + this.token, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8000), redirect: "error"
    });
    if (!response.ok) throw new Error("Home Assistant request failed");
    return response.json();
  }
  async list(): Promise<Device[]> {
    if (!this.devices) throw new Error("Home Assistant state not synchronized");
    return Array.from(this.devices.values(), device => ({ ...device }));
  }
  async controlPetSwitch(id: string, on: boolean) {
    if (!/^switch\.[a-z0-9_]+$/.test(id)) throw new Error("Invalid collar switch entity");
    const state = this.feed.selectedStates([id])[0];
    if (!state || !["on", "off"].includes(state.state)) throw new Error("Collar switch unavailable");
    await this.request("/api/services/switch/" + (on ? "turn_on" : "turn_off"), { entity_id: id });
  }
  async control(id: string, command: Command) {
    const domain = /^light\.[a-z0-9_]+$/.test(id) ? "light"
      : /^switch\.[a-z0-9_]+$/.test(id) && this.switchIds.has(id) ? "switch" : null;
    if (!domain || (domain === "switch" && command.brightness !== undefined)) throw new Error("Unsupported command");
    await this.request("/api/services/" + domain + "/" + (command.on ? "turn_on" : "turn_off"), {
      entity_id: id, ...(domain === "light" && command.on && command.brightness !== undefined ? { brightness_pct: command.brightness } : {})
    });
  }
}

