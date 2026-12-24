import type { HAState } from "./devices.js";

export interface Socket {
  onmessage: ((event: MessageEvent) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  send(data: string): void;
  close(): void;
}
type Options = {
  socketFactory?: (url: string) => Socket;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
  handshakeMs?: number;
  pingMs?: number;
};
export type FeedUpdate = { type: "reset"; ready: boolean } | { type: "state"; id: string; state: HAState | null };
type Change = { entity_id: string; new_state: HAState | null; time_fired?: string };
function isState(value: unknown): value is HAState {
  if (!value || typeof value !== "object") return false;
  const s = value as Partial<HAState>;
  return typeof s.entity_id === "string" && typeof s.state === "string" &&
    !!s.attributes && typeof s.attributes === "object" && !Array.isArray(s.attributes);
}
function timestamp(value?: string) { return value ? Date.parse(value) : NaN; }

/** One authenticated HA connection and one authoritative cache per gateway. */
export class HAStateFeed {
  private socket?: Socket;
  private running = false;
  private states: Map<string, HAState> | null = null;
  private listeners = new Set<(update: FeedUpdate) => void>();
  private reconnect?: ReturnType<typeof setTimeout>;
  private handshake?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private attempts = 0;
  private readonly url: string;
  private readonly factory: (url: string) => Socket;
  private readonly min: number;
  private readonly max: number;
  private readonly handshakeMs: number;
  private readonly pingMs: number;
  constructor(baseURL: URL, private readonly token: string, options: Options = {}) {
    const url = new URL("/api/websocket", baseURL);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    this.url = url.toString();
    this.factory = options.socketFactory ?? (url => new WebSocket(url));
    this.min = options.reconnectMinMs ?? 1000;
    this.max = options.reconnectMaxMs ?? 30000;
    this.handshakeMs = options.handshakeMs ?? 10000;
    this.pingMs = options.pingMs ?? 20000;
  }
  start() {
    if (this.running) return;
    this.running = true;
    this.attempts = 0;
    this.connect();
  }
  stop() {
    this.running = false;
    clearTimeout(this.reconnect);
    this.reconnect = undefined;
    this.disconnect();
  }
  snapshot(): HAState[] {
    if (!this.states) throw new Error("Home Assistant state not synchronized");
    return structuredClone([...this.states.values()]);
  }
  selectedStates(ids: readonly string[]): HAState[] {
    if (!this.states) throw new Error("Home Assistant state not synchronized");
    return ids.flatMap(id => {
      const state = this.states!.get(id);
      return state ? [structuredClone(state)] : [];
    });
  }
  subscribe(listener: (update: FeedUpdate) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  private notify(update: FeedUpdate) {
    for (const listener of this.listeners) listener(update);
  }
  private disconnect() {
    clearTimeout(this.handshake);
    clearInterval(this.heartbeat);
    const socket = this.socket;
    this.socket = undefined;
    if (socket) {
      socket.onmessage = socket.onclose = socket.onerror = null;
      try { socket.close(); } catch { /* Already closed. */ }
    }
    if (this.states) {
      this.states = null;
      this.notify({ type: "reset", ready: false });
    }
  }
  private retry() {
    this.disconnect();
    if (!this.running || this.reconnect) return;
    const delay = Math.min(this.max, this.min * 2 ** Math.min(this.attempts++, 16));
    this.reconnect = setTimeout(() => {
      this.reconnect = undefined;
      this.connect();
    }, delay);
  }
  private connect() {
    if (!this.running) return;
    let socket: Socket;
    try { socket = this.factory(this.url); }
    catch { this.retry(); return; }
    this.socket = socket;
    let phase: "auth" | "authenticating" | "subscribing" | "snapshot" | "ready" = "auth";
    let pendingPing: number | undefined;
    let nextId = 3;
    const buffered: Change[] = [];
    const current = () => this.running && this.socket === socket;
    const fail = () => { if (current()) this.retry(); };
    const send = (message: object) => socket.send(JSON.stringify(message));
    this.handshake = setTimeout(fail, this.handshakeMs);
    socket.onerror = fail;
    socket.onclose = fail;
    socket.onmessage = event => {
      if (!current()) return;
      try {
        if (typeof event.data !== "string") throw new Error("Invalid frame");
        const message = JSON.parse(event.data);
        if (message.type === "auth_required" && phase === "auth") {
          phase = "authenticating";
          send({ type: "auth", access_token: this.token });
        } else if (message.type === "auth_invalid") {
          fail();
        } else if (message.type === "auth_ok" && phase === "authenticating") {
          phase = "subscribing";
          send({ id: 1, type: "subscribe_events", event_type: "state_changed" });
        } else if (message.type === "result" && message.id === 1 && phase === "subscribing") {
          if (!message.success) throw new Error("Subscription failed");
          phase = "snapshot";
          send({ id: 2, type: "get_states" });
        } else if (message.type === "event" && message.id === 1 &&
          (phase === "subscribing" || phase === "snapshot" || phase === "ready")) {
          const data = message.event?.data;
          if (message.event?.event_type !== "state_changed" || typeof data?.entity_id !== "string" ||
              !(data.new_state === null || (isState(data.new_state) && data.new_state.entity_id === data.entity_id))) {
            throw new Error("Invalid state change");
          }
          const change: Change = { entity_id: data.entity_id, new_state: data.new_state, time_fired: message.event.time_fired };
          if (phase === "ready") {
            if (this.apply(this.states!, change)) {
              this.notify({ type: "state", id: change.entity_id, state: change.new_state });
            }
          } else {
            if (buffered.length >= 10000) throw new Error("Snapshot buffer overflow");
            buffered.push(change);
          }
        } else if (message.type === "result" && message.id === 2 && phase === "snapshot") {
          if (!message.success || !Array.isArray(message.result) || !message.result.every(isState)) throw new Error("Snapshot failed");
          const states = new Map<string, HAState>(message.result.map((s: HAState) => [s.entity_id, s]));
          for (const change of buffered) this.apply(states, change);
          buffered.length = 0;
          this.states = states;
          phase = "ready";
          this.attempts = 0;
          clearTimeout(this.handshake);
          this.heartbeat = setInterval(() => {
            if (!current()) return;
            if (pendingPing !== undefined) { fail(); return; }
            try {
              pendingPing = nextId++;
              send({ id: pendingPing, type: "ping" });
            } catch { fail(); }
          }, this.pingMs);
          this.notify({ type: "reset", ready: true });
        } else if (message.type === "pong" && message.id === pendingPing) {
          pendingPing = undefined;
        }
      } catch { fail(); }
    };
  }
  private apply(states: Map<string, HAState>, change: Change) {
    // A buffered event may predate the get_states snapshot. Do not roll back
    // an entity whose snapshot is demonstrably newer than that event.
    const previous = states.get(change.entity_id);
    const incoming = timestamp(change.new_state?.last_updated ?? change.time_fired);
    if (previous && timestamp(previous.last_updated) > incoming) return false;
    if (change.new_state === null) states.delete(change.entity_id);
    else states.set(change.entity_id, change.new_state);
    return true;
  }
}
