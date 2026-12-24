# Wifi — Tractive and walk routines

Wifi has a dedicated household-only pet API. It is separate from the general device registry, chat and MCP. No GPS coordinates or zone names are returned, no location history is stored, and the collar controls are not available to MCP.

## Setup when the Pi arrives

1. In Home Assistant, add the [official Tractive integration](https://www.home-assistant.io/integrations/tractive/). It requires Premium and an email/password sign-in; use the account that owns the tracker.
2. Review the tracker and Wifi's pet entity IDs. Activity, goal and sleep entities depend on tracker model and subscription. The LED, live tracking and other switches may be unavailable in a power-saving zone.
3. Set `HA_TRACTIVE_ENTITIES_JSON` on the gateway to a JSON object containing only Wifi's actual entity IDs. Example (replace every ID with the actual value):

```json
{
  "battery": "sensor.wifi_battery",
  "activity": "sensor.wifi_activity_time",
  "goal": "sensor.wifi_daily_goal",
  "daySleep": "sensor.wifi_day_sleep",
  "nightSleep": "sensor.wifi_night_sleep",
  "rest": "sensor.wifi_rest_time",
  "tracker": "device_tracker.wifi",
  "charging": "binary_sensor.wifi_charging",
  "powerSaving": "binary_sensor.wifi_power_saving",
  "led": "switch.wifi_led",
  "liveTracking": "switch.wifi_live_tracking"
}
```

All fields are optional, but at least one must be configured. Do not put the collar switches in `HA_SWITCH_IDS`; this would conflict with their dedicated controls. Casita uses the shared HA WebSocket cache, not a new Tractive polling integration. Only supported numeric units (%/min/s/h) are returned; missing or unavailable values remain null. The returned location is coarse (home, away, unknown). Demo/simulator metrics and actions are fictional. There is no fallback to fake data if the real tracker disconnects.

- `GET /v1/pet` — read data and switch states
- `POST /v1/pet/light` — JSON `{"on":true}`
- `POST /v1/pet/tracking` — JSON `{"on":false}`

Both control routes use the configured entity ID, never a user-supplied entity ID. Accepted is not proof the collar changed state; reload to confirm. Verify the real tracker before enabling any routines.

## Optional walk automations (Home Assistant)

Install these locally in Home Assistant **after** confirming the actual entity IDs and behavior of your collar. They are templates, not deployed automations. Use Settings → Automations & scenes → Create automation → Edit in YAML, and replace every entity ID. Each automation is separate. Set the HA home time zone and location correctly so the sun trigger is accurate.

### Collar light after dark

On leaving the power-saving zone, only turn the LED on if the sun is below the horizon. Turn it off when entering the zone, returning home or at sunrise, and retry the OFF decision when the LED becomes reachable again. Manual LED changes are allowed between triggers.

```yaml
alias: Wifi - collar light on walks
triggers:
  - trigger: state
    entity_id: binary_sensor.wifi_power_saving
    from: "on"
    to: "off"
    id: departure
  - trigger: state
    entity_id: device_tracker.wifi
    from: home
    to: not_home
    id: departure
  - trigger: state
    entity_id: binary_sensor.wifi_power_saving
    to: "on"
    id: return
  - trigger: state
    entity_id: device_tracker.wifi
    to: home
    id: return
  - trigger: sun
    event: sunrise
    id: morning
  - trigger: sun
    event: sunset
    id: evening
  - trigger: state
    entity_id: switch.wifi_led
    from: unavailable
    to: "on"
    id: reachable
  - trigger: state
    entity_id: switch.wifi_led
    from: unavailable
    to: "off"
    id: reachable
actions:
  - choose:
      - conditions:
          - condition: template
            value_template: "{{ trigger.id == 'departure' or (trigger.id in ['evening', 'reachable'] and not is_state('device_tracker.wifi', 'home')) }}"
          - condition: state
            entity_id: binary_sensor.wifi_power_saving
            state: "off"
          - condition: state
            entity_id: sun.sun
            state: below_horizon
          - condition: state
            entity_id: switch.wifi_led
            state: "off"
        sequence:
          - action: switch.turn_on
            target:
              entity_id: switch.wifi_led
      - conditions:
          - condition: template
            value_template: "{{ trigger.id in ['return', 'morning'] or (trigger.id == 'reachable' and (is_state('binary_sensor.wifi_power_saving', 'on') or is_state('device_tracker.wifi', 'home') or is_state('sun.sun', 'above_horizon'))) }}"
          - condition: state
            entity_id: switch.wifi_led
            state: "on"
        sequence:
          - action: switch.turn_off
            target:
              entity_id: switch.wifi_led
mode: restart
```

### Live tracking on walks

Enable live tracking when leaving the power-saving zone and disable when returning home or entering the zone. Retry turning off if the switch becomes reachable after returning. Live tracking consumes more battery; leave it disabled if this tradeoff is unwanted.

```yaml
alias: Wifi - live tracking on walks
triggers:
  - trigger: state
    entity_id: binary_sensor.wifi_power_saving
    from: "on"
    to: "off"
    id: departure
  - trigger: state
    entity_id: device_tracker.wifi
    from: home
    to: not_home
    id: departure
  - trigger: state
    entity_id: binary_sensor.wifi_power_saving
    to: "on"
    id: return
  - trigger: state
    entity_id: device_tracker.wifi
    to: home
    id: return
  - trigger: state
    entity_id: switch.wifi_live_tracking
    from: unavailable
    to: "on"
    id: reachable
  - trigger: state
    entity_id: switch.wifi_live_tracking
    from: unavailable
    to: "off"
    id: reachable
actions:
  - choose:
      - conditions:
          - condition: template
            value_template: "{{ trigger.id == 'departure' or (trigger.id == 'reachable' and not is_state('device_tracker.wifi', 'home')) }}"
          - condition: state
            entity_id: binary_sensor.wifi_power_saving
            state: "off"
          - condition: state
            entity_id: switch.wifi_live_tracking
            state: "off"
        sequence:
          - action: switch.turn_on
            target:
              entity_id: switch.wifi_live_tracking
      - conditions:
          - condition: template
            value_template: "{{ trigger.id == 'return' or (trigger.id == 'reachable' and (is_state('binary_sensor.wifi_power_saving', 'on') or is_state('device_tracker.wifi', 'home'))) }}"
          - condition: state
            entity_id: switch.wifi_live_tracking
            state: "on"
        sequence:
          - action: switch.turn_off
            target:
              entity_id: switch.wifi_live_tracking
mode: restart
```

Tractive may make the switches unavailable before HA receives the return event. If so, the routine cannot confirm an OFF command until connectivity is restored. Check the official Tractive app and verify state transitions in real walk tests. This feature is not an escape-detection or safety guarantee. For now the templates are opt-in from HA, not editable or executed by the Casita simulator.
