import { z } from "zod";
import type { HAState } from "./devices.js";

const sensor = z.string().regex(/^sensor\.[a-z0-9_]+$/);
const entitiesSchema = z.object({
  battery: sensor.optional(),
  activity: sensor.optional(),
  goal: sensor.optional(),
  daySleep: sensor.optional(),
  nightSleep: sensor.optional(),
  rest: sensor.optional(),
  tracker: z.string().regex(/^device_tracker\.[a-z0-9_]+$/).optional(),
  led: z.string().regex(/^switch\.[a-z0-9_]+$/).optional(),
  liveTracking: z.string().regex(/^switch\.[a-z0-9_]+$/).optional(),
  powerSaving: z.string().regex(/^binary_sensor\.[a-z0-9_]+$/).optional(),
  charging: z.string().regex(/^binary_sensor\.[a-z0-9_]+$/).optional()
}).strict().refine(v => Object.keys(v).length > 0 && new Set(Object.values(v)).size === Object.keys(v).length);
export type PetEntities = z.infer<typeof entitiesSchema>;
export const petSchema = z.object({
  name: z.literal("Wifi"),
  source: z.enum(["simulator", "tractive"]),
  status: z.enum(["ready", "not_configured", "unavailable"]),
  batteryPercent: z.number().min(0).max(100).nullable(),
  activityMinutes: z.number().nonnegative().nullable(),
  goalMinutes: z.number().positive().nullable(),
  daySleepMinutes: z.number().nonnegative().nullable(),
  nightSleepMinutes: z.number().nonnegative().nullable(),
  restMinutes: z.number().nonnegative().nullable(),
  location: z.enum(["home", "away", "unknown"]),
  charging: z.boolean().nullable(),
  collarLightOn: z.boolean().nullable(),
  liveTrackingOn: z.boolean().nullable(),
  powerSaving: z.boolean().nullable()
});
export type PetSnapshot = z.infer<typeof petSchema>;
export function petEntities(raw?: string): PetEntities | undefined {
  if (!raw) return undefined;
  try { return entitiesSchema.parse(JSON.parse(raw)); }
  catch { throw new Error("Invalid HA_TRACTIVE_ENTITIES_JSON"); }
}
function empty(status: PetSnapshot["status"]): PetSnapshot {
  return { name: "Wifi", source: "tractive", status, batteryPercent: null, activityMinutes: null, goalMinutes: null,
    daySleepMinutes: null, nightSleepMinutes: null, restMinutes: null, location: "unknown", charging: null, collarLightOn: null, liveTrackingOn: null, powerSaving: null };
}
export const demoPet: PetSnapshot = { name: "Wifi", source: "simulator", status: "ready", batteryPercent: 82,
  activityMinutes: 48, goalMinutes: 60, daySleepMinutes: 200, nightSleepMinutes: 480, restMinutes: 92, location: "home", charging: false, collarLightOn: false, liveTrackingOn: false, powerSaving: true };
function reading(state?: HAState) {
  if (!state || !state.state.trim() || ["unknown", "unavailable"].includes(state.state)) return null;
  const value = Number(state.state);
  return Number.isFinite(value) && value >= 0 ? value : null;
}
function minutes(state?: HAState) {
  const value = reading(state);
  if (value === null) return null;
  const unit = state?.attributes.unit_of_measurement;
  const result = unit === "min" ? value : unit === "s" ? value / 60 : unit === "h" ? value * 60 : null;
  return result !== null && Number.isFinite(result) && result <= 1440 ? result : null;
}
export function normalizePet(entities: PetEntities, states: readonly HAState[]): PetSnapshot {
  const map = new Map(states.map(s => [s.entity_id, s]));
  const state = (key: keyof PetEntities) => { const id = entities[key]; return id ? map.get(id) : undefined; };
  const battery = reading(state("battery"));
  const goal = minutes(state("goal"));
  const location = state("tracker")?.state;
  const charging = state("charging")?.state;
  const led = state("led")?.state;
  const tracking = state("liveTracking")?.state;
  const powerSaving = state("powerSaving")?.state;
  const data: PetSnapshot = {
    ...empty("ready"),
    batteryPercent: battery !== null && battery <= 100 && state("battery")?.attributes.unit_of_measurement === "%" ? battery : null,
    activityMinutes: minutes(state("activity")), goalMinutes: goal !== null && goal > 0 ? goal : null,
    daySleepMinutes: minutes(state("daySleep")), nightSleepMinutes: minutes(state("nightSleep")), restMinutes: minutes(state("rest")),
    location: location === "home" ? "home" : location === "not_home" ? "away" : "unknown",
    charging: charging === "on" ? true : charging === "off" ? false : null,
    collarLightOn: led === "on" ? true : led === "off" ? false : null,
    liveTrackingOn: tracking === "on" ? true : tracking === "off" ? false : null,
    powerSaving: powerSaving === "on" ? true : powerSaving === "off" ? false : null
  };
  if ([data.batteryPercent, data.activityMinutes, data.goalMinutes, data.daySleepMinutes, data.nightSleepMinutes, data.restMinutes, data.charging, data.collarLightOn, data.liveTrackingOn, data.powerSaving].every(v => v === null) && data.location === "unknown") data.status = "unavailable";
  return data;
}
export function getPet(mode: string, entities?: PetEntities, states?: (ids: string[]) => HAState[]): PetSnapshot {
  if (mode !== "home-assistant") return { ...demoPet };
  if (!entities) return empty("not_configured");
  if (!states) return empty("unavailable");
  try { return normalizePet(entities, states(Object.values(entities))); }
  catch { return empty("unavailable"); }
}
