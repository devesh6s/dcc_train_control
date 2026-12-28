# DCS52 Web Throttle — Loco 3 “Zephyr Express”

A **zero-dependency Node.js** control server + single control page for a **BLI sound-decoder** locomotive on **LocoNet**, driven through a **DCS52 USB** (slot 3).

Runs at `http://127.0.0.1:8520` — the page is one client of a small REST API you can drive from anything else.

## Quick start

```
node server.js
```

→ open `http://127.0.0.1:8520`

Requirements: Node.js 18+, DCS52 on a serial port (default `COM3`), loco on LocoNet slot 3. No npm packages.

### Configuration (env vars, all optional)

| Var | Default | Purpose |
|---|---|---|
| `DCS52_WEB_PORT` | `8520` | web/API port |
| `DCS52_COM` | `COM3` | DCS52 USB serial port |
| `DCS52_SETTLE_S` | `1.5` | auto-stop settle lead for **reverse** stops, in running-seconds (see *Auto-stops*) |
| `DCS52_FWD_SETTLE_S` | `3.5` | auto-stop settle lead for **forward** stops (default `SETTLE_S + 2`) |
| `DCS52_START_DELAY_S` | `3` | motion warm-up skip, in seconds (see *Motion model*) |
| `DCS52_STOP_ROLL_S` | `1` | braking roll-out added on every stop, in seconds |
| `DCS52_IDLE_MS` | `120000` | idle auto power-off delay (ms) |

## Operating rules

The rules the server enforces for the loco — read before driving.

### Throttle
- Calibration: **1% = LocoNet speed 16, 100% = speed 24, linear in between. Speeds above 24 are never sent** (that is the decoder's working band via the DCS52).
- Direction changes, journey starts, and marker auto-drives all start at **3% (speed 16)** — the minimum reliable step. Slider speeds are commanded directly.

### Direction & boundary locks
- Forward/Reverse each start the loco at 3% with the headlight auto-on.
- **Reverse is refused at the start position (home); forward is refused at the marked end of the track.** Enforced twice: the buttons grey out in the UI, and the server rejects the command with `BOUNDARY`. Starting a journey that would head off the layout is refused the same way.

### Motion model (why home doesn't drift)
The position clock models the decoder's real motion profile instead of raw command time:
- **Warm-up skip** — the first `DCS52_START_DELAY_S` seconds (default 3) of every start are not counted: a sound decoder takes a few seconds to actually get rolling (speaker spin-up + motor ramp), so counting that time booked ~2 s of phantom distance on every start/stop cycle and drifted the home mark.
- **Roll-out add** — every stop from motion adds `DCS52_STOP_ROLL_S` seconds (default 1) to the tracked position, because the loco keeps braking after the stop is confirmed.

Together these keep a quick start/stop near a reference point at the same position it started from. Tune both to your loco if the bar consistently leads or lags the physical position.

### Position & track scale
- Position is tracked in **running-seconds** (a time model — there is no motion sensor, so precision is “a few percent” of the track).
- **Home** = wherever the last *Calibrate boundaries* run started. **End of track (100%)** = where you pressed Stop during that run.
- Scale, position, and stop history **persist to `track-state.json`** and are restored on server restart — a restart does not lose the calibration.

### One-button calibration — “Calibrate boundaries”
1. Put the loco at the start of the track, press **▶ Calibrate boundaries** → home is set at its current position, it rolls forward at 3%.
2. At the end of the track press **■ Stop** → that position becomes the end (100%).
3. The bar now shows true % of track, and the green marker shows the loco’s position.

While the calibration run is in progress the **speed is locked at 3% and the direction is locked** — the slider and FWD/REV grey out in the UI, and any throttle, direction, or marker-drive command is refused by the server with `CALIBRATING` until the run is finished. Only the journey button stays live, because it is the stop. This keeps the journey length consistent (the loco can't be sped up, slowed, or reversed mid-pass).

The journey **bar stays empty (gently pulsing) during the run**, because the end of the track isn't known yet — there's no % of track to display, and drawing the bar full (against the loco's *furthest* point, which is just where it is now) would misleadingly read as the loco racing to the end. The label under the bar shows the running seconds from home instead. Once the end is marked, the bar switches to true % of track.

### Auto-drive (drag the green marker)
- Drag the green marker on the journey bar to any position → the loco **drives there automatically at 3% and stops on arrival**.

### Auto-stops (with settle lead)
Stops are **commanded a number of running-seconds *before* the target** — the loco keeps rolling after a stop command (bus latency + braking at crawl) — and the tracked position is re-anchored to the target, so the loco settles **on** the target instead of a little past it. The lead is direction-dependent because the roll-out is only visible/annoying when it overshoots a hard boundary:
- **Reverse stops** (returning to home) use `DCS52_SETTLE_S` (default 1.5 s). Stopping a touch short of home is invisible, so the base lead is fine.
- **Forward stops** (end of track, and forward marker targets) use `DCS52_FWD_SETTLE_S` (default `SETTLE_S + 2` = 3.5 s). With only the 1.5 s lead the loco landed 1–2 s *past* the end, so forward issues its stop earlier to absorb the roll-out.

If your layout still overshoots or comes up short, tune the matching variable (`DCS52_FWD_SETTLE_S` for forward, `DCS52_SETTLE_S` for reverse).

Guards that trigger this:
- running **reverse** → auto-stop at home
- running **forward** with a marked end → auto-stop at 100%
- an **auto-drive** → auto-stop at the marker target

### Headlight (F0)
Auto-on whenever the loco is set in motion; stays on when it stops; only the explicit F0 button switches it off (the next motion re-arms it).

### Functions
- **F0–F8** are web-controlled: F0–F4 via the LocoNet slot command (`A1`), F5–F8 via the sound command (`A2`).
- **F2 (horn) and F3 (coupler) are momentary** — they pulse for 600 ms (API: `durationMs`, clamped 100–5000) and never stay lit, because the decoder does not hold those states.
- **F9–F28 are DCS52-keypad only** — the DCS52 USB ignores DCC immediate-packet frames, so they cannot be sent from the web.

### Emergency stop
- **Latches.** After an ESTOP, the next speed/direction command automatically prepends a normal stop (learned decoder behaviour).
- Cleared by a normal stop, or by the next successful speed/direction/journey command.

### Track power
- Auto **GPON** before any motion if the track is off.
- **Auto power-off after 2 min idle** with the loco stopped (`DCS52_IDLE_MS`). A power cycle resets the decoder (functions off, direction forward) — the tracked state follows, so the next start is honest.

### ⚠ Critical caveats
- **The decoder holds the last speed command.** If the server process dies while the loco is running, the loco *keeps rolling*. Stop it from the DCS52 keypad or with track power, and don't restart the server mid-run.
- **One command at a time on the bus** — but commands are **queued**, not rejected: rapid taps and slider drags line up and execute in order. Only a queue full (5 pending) gets `400 BUSY`.

## Features
- **Non-blocking command queue** — the API never holds the UI hostage: a FIFO (depth 5) serializes bus commands, a newer throttled value supersedes an older queued one (latest-wins, so a slider drag converges on the final position), and Emergency Stop flushes the queue. The page shows “N queued” while commands wait, and the slider stays live at all times.
- Single-page control: throttle slider, Forward/Reverse, Stop, Emergency Stop, track power, F0–F8 grid, journey bar with draggable green marker, event log, stop history.
- Position shown as **% of track** (once calibrated) or **± seconds from start** (before calibration).
- Live event log — every command with its result and the exact LocoNet frames sent.
- State persistence across server restarts (`track-state.json`).
- REST API (below) — the page is just one client.
- Serial bridge: each command runs `dcs52-send.ps1`, which opens the DCS52 port (57600 8N1), writes the frames, and verifies the **bus echo** (~8–15 ms) as acceptance. LocoNet parity on this box is XOR-over-all-bytes, seed `0xFF`.

## REST API

### `GET /api/state`
Returns `direction`, `fns[0..8]`, `percent`, `estop`, `power`, `busy`, `lastCommand`, `events[]`, `cal`, plus:

```
position: { netSeconds, pctOfJourney, furthest, journeyActive, journeySet, driveTo, stops[] }
```

### `POST /api/command`
JSON body with `type` (+ fields):

| type | body | effect |
|---|---|---|
| `throttle` | `{ percent: 0..100 }` | set speed; `0` = normal stop (clears estop latch) |
| `direction` | `{ direction: 'forward' \| 'reverse' }` | direction + start at 3% |
| `stop` | — | normal stop (clears estop latch, clears any auto-drive) |
| `estop` | — | emergency stop (latches) |
| `power` | `{ on: bool }` | track power on/off |
| `function` | `{ fn: 0..8, on: bool, durationMs? }` | F0–F8; F2/F3 are momentary |
| `headlight` | `{ on: bool }` | F0 alias |
| `journey` | `{ action: 'start' \| 'stop', direction? }` | one-button calibration / mark the end |
| `driveTo` | `{ pct: 0..100 }` | auto-drive to % of track, stop on arrival |

Responses: `200 { ok: true, result, tx[], note, behavior }` or `400 { ok: false, result, tx[], error }`.

Result semantics:
- `OK` — written to the port **and echoed on the bus** (accepted by the DCS52)
- `NOECHO` — written but not echoed (command not implemented, e.g. a function the decoder ignores)
- `FAIL` — port/bridge error
- `BUSY` — the command queue is full (5 pending) — retry in a moment
- `SUPERSEDED` — a newer throttle command replaced this queued one; it never reached the bus
- `DROPPED` — queued before an Emergency Stop, which flushed the queue; never reached the bus
- `BOUNDARY` — rejected by the start/end boundary locks

## Files

| file | purpose |
|---|---|
| `server.js` | zero-dependency control server: HTTP API, state tracking, auto-stop guards, persistence |
| `index.html` | single-page control UI (served at `/`, read from disk per request — UI edits need no restart) |
| `dcs52-send.ps1` | serial bridge — writes frames to the DCS52 port, reports `TX` / `RX` / `RESULT` lines |
| `track-state.json` | persisted position/scale/stop history (generated at runtime; delete to start fresh) |

## LocoNet on this DCS52 (firmware notes)

Accepted via USB: `A0` speed (0 = stop, 1 = estop), `A1` direction + F0–F4, `A2` sound F5–F8, `83 7C` / `82 7D` track power, `BB 7F` all-slots.
Not accepted: `ED` immediate-packet frames (why F9–F28 are impossible), per-slot `BB 03`.
Slot-127 `E7` speed readback returns a **static value** — never trust it; state is always tracked from the last command issued.
