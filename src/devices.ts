export type Device = { id: string; name: string; kind: "light"; available: boolean; on: boolean; brightness: number | null };
export type Command = { on: boolean; brightness?: number };
export interface Adapter {
  list(): Promise<Device[]>;
  control(id: string, command: Command): Promise<void>;
}
export class MockAdapter implements Adapter {
  private devices: Device[] = [
    { id: "light.living_room", name: "Living room", kind: "light", available: true, on: true, brightness: 65 },
    { id: "light.bedroom", name: "Bedroom", kind: "light", available: true, on: false, brightness: 40 }
  ];
  async list() { return structuredClone(this.devices); }
  async control(id: string, command: Command) {
    const device = this.devices.find(d => d.id === id);
    if (!device) throw new Error("Device not found");
    device.on = command.on;
    if (command.brightness !== undefined) device.brightness = command.brightness;
  }
}
type HAState = { entity_id: string; state: string; attributes: { friendly_name?: string; brightness?: number } };
export class HomeAssistantAdapter implements Adapter {
  constructor(private url: string, private token: string) {}
  private async request(path: string, body?: object) {
    const response = await fetch(new URL(path, this.url), {
      method: body ? "POST" : "GET",
      headers: { Authorization: "Bearer " + this.token, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) throw new Error("Home Assistant request failed");
    return response.json();
  }
  async list(): Promise<Device[]> {
    const states = await this.request("/api/states") as HAState[];
    return states.filter(s => s.entity_id.startsWith("light.")).map(s => ({
      id: s.entity_id, name: s.attributes.friendly_name ?? s.entity_id,
      kind: "light", available: !["unknown", "unavailable"].includes(s.state),
      on: s.state === "on", brightness: typeof s.attributes.brightness === "number" ? Math.round(s.attributes.brightness / 255 * 100) : null
    }));
  }
  async control(id: string, command: Command) {
    if (!/^light\.[a-z0-9_]+$/.test(id)) throw new Error("Invalid light ID");
    await this.request("/api/services/light/" + (command.on ? "turn_on" : "turn_off"), {
      entity_id: id, ...(command.on && command.brightness !== undefined ? { brightness_pct: command.brightness } : {})
    });
  }
}
