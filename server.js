// DCS52 Zephyr Express - local throttle server
// Zero-dependency Node HTTP server: static control page + REST API.
// Commands are executed by dcs52-send.ps1 (opens COM3 @57600, writes LocoNet frames, verifies bus echo).
//
//   GET  /                 control page
//   GET  /api/state        { direction, headlight, percent, estop, lastCommand, events, cal }
//   POST /api/command      { type: "throttle"|"direction"|"headlight"|"stop"|"estop", ... }
//
// Calibration (per operator): LocoNet speed 16 = 1% throttle, speed 24 = 100%.
// Speeds above 24 are never sent. The BLI sound decoder in loco 3 ignores
// speed steps below ~16 (minimum usable ~12-13%).

'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const PORT = process.env.DCS52_WEB_PORT ? Number(process.env.DCS52_WEB_PORT) : 8520;
const COM_PORT = process.env.DCS52_COM || 'COM3';
const SLOT = 3;

const CAL = { minPct: 1, minSpd: 16, maxPct: 100, maxSpd: 24 };

// Forward/Reverse buttons start the loco at this throttle percent
const START_PCT = 3; // -> speed 16 (minimum working step)

// Behavior of F0..F8 per the DCS52 operator's manual / BLI decoder.
// 'momentary' = decoder plays a sound and does not hold state (horn, coupler) ->
// sent as a short on->off burst, never tracked as active.
// 'toggle'    = decoder holds the function state -> tracked in state.fns.
// NOTE: the DCS52 does not report per-slot function state back over USB
// (verified: slot-127 query returns static data; per-slot queries are ignored),
// so toggle state is tracked from the last command, same as JMRI.
const FN_BEHAVIOR = ['toggle', 'toggle', 'momentary', 'momentary', 'toggle', 'toggle', 'toggle', 'toggle', 'toggle'];

const state = {
  direction: 'forward', // forward | reverse
  fns: [false, false, false, false, false, false, false, false, false], // F0..F8 (A1 DIRF carries F0-F4, A2 SND carries F5-F8)
  percent: 0,           // current throttle percent (0 = stopped)
  estop: false,
  power: 'off',         // last known track power (GPOFF was just sent; UI reflects last command)
  lastCommand: null,    // { time, command, result, tx }
  events: []            // most recent 30
};

// ---------- LocoNet frame helpers ----------
function parity(bytes) {
  let p = 0xFF;
  for (const b of bytes) p ^= b;
  return p & 0xFF;
}
function frameBytes(op, slot, v) {
  const f = [op & 0xFF, slot & 0x7F, v & 0xFF];
  f.push(parity(f));
  return f;
}
const frameHex = f => f.map(b => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');

function pctToSpeed(p) {
  if (p <= 0) return 0;
  const t = (p - CAL.minPct) / (CAL.maxPct - CAL.minPct);
  const clamped = Math.max(0, Math.min(1, t));
  return CAL.minSpd + Math.round((CAL.maxSpd - CAL.minSpd) * clamped);
}

function dirfFrom(dir, fns) {
  let d = 0;
  if (dir === 'reverse') d |= 0x20;
  for (let i = 0; i < 5; i++) if (fns[i]) d |= (0x10 >> i); // F0..F4 = 0x10..0x01
  return d;
}
const dirfByte = () => dirfFrom(state.direction, state.fns);

// LocoNet A2 "sound" opcode carries F5..F8 only (SND_F5=0x01 .. SND_F8=0x08),
// independent of direction. Verified: the DCS52 accepts A2 frames over USB
// (echoes them on the bus).
function sndByteFrom(fns) {
  let s = 0;
  for (let i = 5; i < 9; i++) if (fns[i]) s |= (1 << (i - 5));
  return s;
}

// ---------- bridge to PowerShell ----------
let busy = false;
function sendFrames(frames, delays) {
  return new Promise(resolve => {
    const arg = frames.map(frameHex).join(';');
    const delayArg = (delays || frames.map(() => 0)).join(',');
    let child;
    try {
      child = spawn('pwsh', [
        '-NoProfile', '-File', path.join(__dirname, 'dcs52-send.ps1'),
        '-Frames', arg, '-Port', COM_PORT, '-ListenSeconds', '3', '-Delays', delayArg
      ]);
    } catch (e) {
      resolve({ code: -1, out: '', err: String(e) });
      return;
    }
    let out = '';
    let err = '';
    const timer = setTimeout(() => { try { child.kill(); } catch (_) {} }, 20000);
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('close', code => { clearTimeout(timer); resolve({ code, out, err }); });
    child.on('error', e => { clearTimeout(timer); resolve({ code: -1, out, err: String(e) }); });
  });
}

function record(command, result, tx) {
  state.lastCommand = { time: new Date().toISOString(), command, result, tx };
  state.events.unshift(state.lastCommand);
  if (state.events.length > 30) state.events.length = 30;
}

// ---------- position tracking (automatic, absolute) ----------
// Home = "start position" (where the loco sat when the journey was started /
// last re-anchored). The track is linear: one Journey button press starts
// the loco at home (0%) and a second press, once it is stopped at the far
// end, marks that stop as 100%. Every position is then a percent of that
// one journey.
//
// The clock is fully automatic — no confirm buttons. A 500 ms accumulator
// adds running time while the loco is commanded to move (percent > 0, power
// on, not estopped) and freezes the instant it is commanded stopped.
// Forward adds, reverse subtracts.
const track = {
  netSeconds: 0,      // position: + forward of home, - reverse of home
  furthest: 0,        // furthest + position seen since the journey started (for the bar before the end is marked)
  journeySeconds: 0,  // 100% scale = position where the journey ended; 0 = not marked yet
  journeyActive: false,
  pendingEndMark: false, // after a journey-stop: mark the scale once the loco is really commanded-stopped
  driveTo: null,      // { target, targetPct, d } — drive the green marker to a position; auto-stop on arrival
  stops: []           // { time, netSeconds, pct }
};
function posStr(n = track.netSeconds) {
  if (track.journeySeconds > 0) {
    const pct = (n / track.journeySeconds) * 100;
    return `${Math.abs(pct).toFixed(1)}% of track${pct < 0 ? ' (behind start)' : ''}`;
  }
  const a = Math.abs(n);
  return a < 0.05 ? 'at start position' : `${n > 0 ? '+' : '-'}${a.toFixed(1)} s from start`;
}
function locoMoving() {
  return state.percent > 0 && state.power === 'on' && !state.estop;
}

// ---------- persistent tracking state ----------
// The calibrated scale (and position) survive server restarts: written to
// track-state.json as tracking changes, reloaded on startup. A restart always
// ends an active journey/drive (decoder state is gone too) but the 100%
// reference stays, so the progress bar keeps making sense.
const TRACK_STATE_FILE = path.join(__dirname, 'track-state.json');
function loadTrackState() {
  try {
    const saved = JSON.parse(fs.readFileSync(TRACK_STATE_FILE, 'utf8'));
    if (saved && typeof saved === 'object') {
      track.netSeconds = Number(saved.netSeconds) || 0;
      track.furthest = Number(saved.furthest) || 0;
      track.journeySeconds = Number(saved.journeySeconds) || 0;
      track.journeyActive = false; // a restart always ends an active run
      track.pendingEndMark = Boolean(saved.pendingEndMark);
      track.driveTo = null;       // never auto-stop on a stale target
      track.stops = Array.isArray(saved.stops) ? saved.stops.slice(0, 30) : [];
    }
  } catch { /* first run — no file yet */ }
}
const lastSaved = { netSeconds: null, stopsLen: null, journeySeconds: null };
function saveTrackState() {
  const s = {
    netSeconds: track.netSeconds,
    furthest: track.furthest,
    journeySeconds: track.journeySeconds,
    pendingEndMark: track.pendingEndMark,
    stops: track.stops
  };
  if (s.netSeconds === lastSaved.netSeconds && s.stops.length === lastSaved.stopsLen
      && s.journeySeconds === lastSaved.journeySeconds && s.pendingEndMark === lastSaved.pendingEndMark) return;
  lastSaved.netSeconds = s.netSeconds;
  lastSaved.stopsLen = s.stops.length;
  lastSaved.journeySeconds = s.journeySeconds;
  lastSaved.pendingEndMark = s.pendingEndMark;
  try { fs.writeFileSync(TRACK_STATE_FILE, JSON.stringify(s, null, 1)); } catch { /* non-fatal */ }
}
loadTrackState();

// SETTLE_S: how far (in running-seconds at crawl) the loco still rolls after
// a stop command is issued — bridge/COM latency + braking. Auto-stops (the
// boundary guards and drive-to) command the stop SETTLE_S early and re-anchor
// the tracked position to the boundary, so the loco settles right ON the
// target instead of a little past it. Tune via DCS52_SETTLE_S if your layout
// consistently overshoots/undershoots.
const SETTLE_S = process.env.DCS52_SETTLE_S ? Number(process.env.DCS52_SETTLE_S) : 1.5;

// FWD_SETTLE_S: forward stops need a bigger lead than reverse. The stop
// command takes ~1 s (bridge latency) + ~1-2 s (braking at crawl) to actually
// halt the loco, so with only the base SETTLE_S lead a forward stop lands
// 1-2 s PAST the target. Measured on this loco: forward overshoots the end
// by 1-2 s while reverse-to-home lands fine, so forward uses an extra ~2 s
// of lead (issue the stop earlier). Reverse keeps the base SETTLE_S.
const FWD_SETTLE_S = process.env.DCS52_FWD_SETTLE_S ? Number(process.env.DCS52_FWD_SETTLE_S) : SETTLE_S + 2;

// START_DELAY_S: the first seconds of a commanded motion episode are decoder
// warm-up (speaker spin-up + motor ramp) — the loco barely moves. The clock
// skips them, otherwise every start/stop near a reference point books ~2 s
// of phantom distance (the home mark would drift on every nudge).
const START_DELAY_S = process.env.DCS52_START_DELAY_S ? Number(process.env.DCS52_START_DELAY_S) : 3;

// STOP_ROLL_S: after the bus confirms a stop command the loco still rolls
// (braking at crawl). Added to the tracked position on every stop from
// motion, so the recorded position matches where the loco actually settles.
const STOP_ROLL_S = process.env.DCS52_STOP_ROLL_S ? Number(process.env.DCS52_STOP_ROLL_S) : 1;

// ---------- accumulator + auto-stop guards (500 ms) ----------
// The accumulator is bookkeeping only (no bus traffic, no busy lock).
// Guards: the physical boundaries of the track are the start position and —
// once marked — the end of the track. Crossing either while running means
// moving off the layout, so a normal stop is sent immediately (led by
// SETTLE_S so the post-command roll-out lands the loco on the boundary).
let lastAccum = Date.now();
let wasMoving = false;
let motionSince = null; // ms timestamp when the current commanded-motion episode began
setInterval(async () => {
  const now = Date.now();
  const dt = (now - lastAccum) / 1000;
  lastAccum = now;

  const moving = locoMoving();
  if (moving) {
    if (motionSince === null) motionSince = now;
    // warm-up: the first START_DELAY_S of an episode are decoder ramp (the
    // loco barely moves) — not counted, so short start/stop cycles near a
    // reference point don't book phantom distance
    if (now - motionSince >= START_DELAY_S * 1000) {
      track.netSeconds += state.direction === 'forward' ? dt : -dt;
      if (state.direction === 'forward') track.furthest = Math.max(track.furthest, track.netSeconds);
    }
  } else if (wasMoving) {
    motionSince = null;
    // the loco just came to a commanded stop: record the absolute stop position
    track.stops.unshift({
      time: new Date().toISOString(),
      netSeconds: track.netSeconds,
      pct: track.journeySeconds > 0 ? (track.netSeconds / track.journeySeconds) * 100 : null
    });
    if (track.stops.length > 30) track.stops.length = 30;
  }
  wasMoving = moving;

  if (track.pendingEndMark && !moving) {
    if (Math.abs(track.netSeconds) > 1) {
      track.journeySeconds = track.netSeconds;
      record(`journey complete — end of track marked at ${posStr()}`, 'OK', '(local only)');
    }
    track.pendingEndMark = false;
  }
  saveTrackState();

  if (busy || !moving) return;
  const n = track.netSeconds;
  // stop lead: fire the stop command SETTLE_S before the boundary/target,
  // because the loco keeps rolling (bus latency + braking) after the command
  const atHome = state.direction === 'reverse' && n <= SETTLE_S;
  // forward stops use the bigger FWD_SETTLE_S lead (see constant); reverse
  // stops keep the base SETTLE_S
  const atEnd = track.journeySeconds > 0 && state.direction === 'forward' && n >= track.journeySeconds - FWD_SETTLE_S;
  const drive = track.driveTo;
  const arrived = drive && (drive.d === 'forward' ? n >= drive.target - FWD_SETTLE_S : n <= drive.target + SETTLE_S);
  if (!atHome && !atEnd && !arrived) return;
  // where the loco physically settles once the roll-out is done
  let settleTo = drive ? drive.target : null;
  const why = atHome ? (settleTo = 0, 'start position (home) reached')
    : atEnd ? (settleTo = track.journeySeconds, 'end of track (100%) reached')
    : `marker target ${drive.targetPct.toFixed(1)}% of track reached`;
  busy = true;
  try {
    const stop = frameBytes(0xA0, SLOT, 0);
    const res = await sendFrames([stop]);
    const lines = (res.out || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const resultLine = lines.find(l => l.startsWith('RESULT ')) || 'RESULT FAIL';
    const result = resultLine.replace('RESULT ', '');
    if (result === 'OK') {
      state.percent = 0;
      track.netSeconds = settleTo; // re-anchor to where the loco settles
      track.driveTo = null;
      if (track.journeyActive) { track.journeyActive = false; track.pendingEndMark = true; }
    }
    record(`auto stop — ${why}`, result, frameHex(stop));
  } finally {
    busy = false;
  }
}, 500);

// ---------- idle auto power-off ----------
// If no command has been sent for IDLE_POWEROFF_MS and the loco is stopped,
// cut track power (safety / power saving). Never fires while the loco is
// running (percent > 0). Overridable via DCS52_IDLE_MS for testing.
const IDLE_POWEROFF_MS = process.env.DCS52_IDLE_MS ? Number(process.env.DCS52_IDLE_MS) : 2 * 60 * 1000;
let lastActivity = Date.now();

setInterval(async () => {
  if (busy || state.power !== 'on' || state.percent > 0) return;
  if (Date.now() - lastActivity < IDLE_POWEROFF_MS) return;
  busy = true;
  try {
    const res = await sendFrames([[0x82, 0x7D]]); // GPOFF
    const lines = (res.out || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const resultLine = lines.find(l => l.startsWith('RESULT ')) || 'RESULT FAIL';
    const result = resultLine.replace('RESULT ', '');
    if (result === 'OK') {
      state.power = 'off';
      // power cycle resets the decoder to defaults — tracked state follows
      state.fns = [false, false, false, false, false, false, false, false, false];
      state.direction = 'forward';
    }
    record('auto power OFF (idle)', result, '82 7D');
  } finally {
    busy = false;
  }
}, 10000);

// ---------- command queue (non-blocking API) ----------
// Commands line up on a FIFO instead of being rejected BUSY: the UI never has
// to lock out, rapid taps queue and execute in order. Latest-wins for
// throttle: a newer queued throttle supersedes its older sibling (resolved
// SUPERSEDED, never sent to the bus), so a slider drag converges on the final
// value instead of stepping through every intermediate position. Estop
// flushes the queue — anything queued before an emergency stop is stale.
const MAX_QUEUE = 5;
const cmdQueue = [];
let pumping = false;

function enqueueCommand(body) {
  if (body && body.type === 'estop') {
    while (cmdQueue.length) cmdQueue.pop().resolve({ ok: false, result: 'DROPPED', error: 'dropped — emergency stop takes priority' });
  }
  if (body && body.type === 'throttle') {
    for (let i = cmdQueue.length - 1; i >= 0; i--) {
      if (cmdQueue[i].body.type === 'throttle') {
        cmdQueue[i].resolve({ ok: false, result: 'SUPERSEDED', error: 'replaced by a newer throttle command' });
        cmdQueue.splice(i, 1);
      }
    }
  }
  if (cmdQueue.length >= MAX_QUEUE) {
    return Promise.resolve({ ok: false, result: 'BUSY', error: 'command queue full — try again in a moment' });
  }
  return new Promise(resolve => {
    cmdQueue.push({ body, resolve });
    pump();
  });
}

async function pump() {
  if (pumping) return;
  pumping = true;
  while (cmdQueue.length > 0) {
    if (busy) { // the auto-stop guard or idle power-off owns the bus
      await new Promise(r => setTimeout(r, 150));
      continue;
    }
    const entry = cmdQueue.shift();
    entry.resolve(await handleCommand(entry.body));
  }
  pumping = false;
}

// ---------- command dispatch ----------
async function handleCommand(body) {
  lastActivity = Date.now();
  // called from the queue, which serializes commands; wait here only for
  // bus users outside the queue (auto-stop guard, idle power-off)
  while (busy) await new Promise(r => setTimeout(r, 50));
  busy = true;
  try {
    const type = String(body.type || '');
    let frames = [];
    let delays = [];
    let command = '';
    let note = '';
    let behavior = undefined;
    let stateUpdates = []; // applied only after the bus echo confirms OK
    let wantsMotion = false;

    switch (type) {
      case 'throttle': {
        // speed is locked during a calibration run — the loco must stay at the
        // fixed crawl speed so the journey length stays consistent
        if (track.journeyActive) return { ok: false, result: 'CALIBRATING', error: `speed is locked at ${START_PCT}% during calibration — finish the calibration run first` };
        const p = Number(body.percent);
        if (!Number.isFinite(p) || p < 0 || p > 100) return { ok: false, result: 'BAD_REQUEST', error: 'percent must be 0..100' };
        if (p === 0) {
          frames = [frameBytes(0xA0, SLOT, 0)];
          stateUpdates.push(() => { if (state.percent > 0) track.netSeconds += state.direction === 'forward' ? STOP_ROLL_S : -STOP_ROLL_S; state.percent = 0; state.estop = false; });
          command = locoMoving() ? `throttle 0% (position ${posStr()})` : 'throttle 0%';
        } else {
          wantsMotion = true;
          const spd = pctToSpeed(p);
          frames = [frameBytes(0xA0, SLOT, spd)];
          // estop latch learned from the field: a normal stop must precede the
          // first speed command after an emergency stop
          if (state.estop) frames.unshift(frameBytes(0xA0, SLOT, 0));
          // auto headlight: whenever the loco is set in motion, make sure F0 is
          // on. It stays on when the loco stops; only an explicit F0-off in the
          // UI clears it (and the next movement re-arms it).
          if (!state.fns[0]) {
            frames.push(frameBytes(0xA1, SLOT, dirfByte() | 0x10));
            stateUpdates.push(() => { state.fns[0] = true; });
            note = `auto headlight ON, speed ${spd}`;
          } else {
            note = `speed ${spd}`;
          }
          stateUpdates.push(() => { state.percent = p; state.estop = false; });
        }
        command = `throttle ${p}%`;
        break;
      }
      case 'direction': {
        const d = String(body.direction || '');
        if (d !== 'forward' && d !== 'reverse') return { ok: false, result: 'BAD_REQUEST', error: "direction must be 'forward' or 'reverse'" };
        // direction is locked during a calibration run — reversing mid-pass
        // would ruin the home→end calibration
        if (track.journeyActive) return { ok: false, result: 'CALIBRATING', error: 'direction is locked during calibration — the loco is running its home→end pass' };
        // boundary rejection (backstop for the UI's disabled buttons):
        // at the start position no further reverse, at the end no further forward.
        // Re-anchor with a journey start (or move the loco) if the tracked
        // position is out of sync with reality.
        track.driveTo = null; // explicit direction override cancels a pending marker drive
        if (d === 'reverse' && track.netSeconds <= 0) {
          return { ok: false, result: 'BOUNDARY', error: 'loco is at the start position — reverse is locked until it moves forward' };
        }
        if (d === 'forward' && track.journeySeconds > 0 && track.netSeconds >= track.journeySeconds) {
          return { ok: false, result: 'BOUNDARY', error: 'loco is at the end of the track — forward is locked until it moves back toward the start' };
        }
        // pressing Forward/Reverse starts the loco at crawl speed (3%):
        // speed frame goes out FIRST (eases down if running), then direction
        const startSpd = pctToSpeed(START_PCT);
        frames = [frameBytes(0xA0, SLOT, startSpd)];
        if (state.estop) frames.unshift(frameBytes(0xA0, SLOT, 0));
        // auto headlight, same as any start
        const nextFns = state.fns.map(f => f);
        const headlightWasOff = !state.fns[0];
        nextFns[0] = true;
        frames.push(frameBytes(0xA1, SLOT, dirfFrom(d, nextFns)));
        stateUpdates.push(() => {
          state.direction = d;
          state.percent = START_PCT;
          state.estop = false;
          if (headlightWasOff) state.fns[0] = true;
        });
        command = `direction ${d} (start ${START_PCT}%)`;
        note = `start at ${START_PCT}% (speed ${startSpd})${headlightWasOff ? ', auto headlight ON' : ''}`;
        wantsMotion = true;
        break;
      }
      case 'driveTo': {
        // locked during a calibration run — a marker drive would fight the pass
        if (track.journeyActive) return { ok: false, result: 'CALIBRATING', error: 'locked during calibration — finish the run first' };
        // drag the green marker to a position: crawl to it, auto-stop on arrival
        if (track.journeySeconds <= 0) {
          return { ok: false, result: 'BAD_REQUEST', error: 'no track scale yet — calibrate boundaries first' };
        }
        const pct = Number(body.pct);
        if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
          return { ok: false, result: 'BAD_REQUEST', error: 'pct must be 0..100' };
        }
        const target = Math.max(0, Math.min(track.journeySeconds, (pct / 100) * track.journeySeconds));
        if (Math.abs(target - track.netSeconds) < 1) {
          return { ok: false, result: 'BAD_REQUEST', error: 'already at that position' };
        }
        const d = target > track.netSeconds ? 'forward' : 'reverse';
        const startSpd = pctToSpeed(START_PCT);
        frames = [frameBytes(0xA0, SLOT, startSpd)];
        if (state.estop) frames.unshift(frameBytes(0xA0, SLOT, 0));
        const nextFns = state.fns.map(f => f);
        const headlightWasOff = !state.fns[0];
        nextFns[0] = true;
        frames.push(frameBytes(0xA1, SLOT, dirfFrom(d, nextFns)));
        stateUpdates.push(() => {
          state.direction = d;
          state.percent = START_PCT;
          state.estop = false;
          if (headlightWasOff) state.fns[0] = true;
        });
        track.driveTo = { target, targetPct: pct, d };
        command = `drive to ${pct.toFixed(1)}% of track (running ${d} at ${START_PCT}%)`;
        note = `auto stop on arrival${headlightWasOff ? ', auto headlight ON' : ''}`;
        wantsMotion = true;
        break;
      }
      case 'headlight':
      case 'function': {
        const fn = type === 'headlight' ? 0 : Number(body.fn);
        if (!Number.isInteger(fn) || fn < 0 || fn > 8) {
          return { ok: false, result: 'BAD_REQUEST', error: 'fn must be 0..8 (F0-F8); F9-F28 are not reachable over the DCS52 USB (it ignores DCC immediate-packet frames) — use the DCS52 keypad' };
        }
        const on = Boolean(body.on);
        behavior = FN_BEHAVIOR[fn];
        if (behavior === 'momentary') {
          // F2/F3 only (A1 DIRF path): on->off burst, decoder holds nothing
          const dur = Math.max(100, Math.min(5000, Number(body.durationMs) || 600));
          const bit = 0x10 >> fn;
          frames = [frameBytes(0xA1, SLOT, dirfByte() | bit), frameBytes(0xA1, SLOT, dirfByte())];
          delays = [0, dur];
          command = `F${fn} momentary ${dur}ms`;
          note = `held ${dur} ms, then released`;
          wantsMotion = true;
        } else {
          const nextFns = state.fns.map((f, i) => (i === fn ? on : f));
          frames = fn <= 4
            ? [frameBytes(0xA1, SLOT, dirfFrom(state.direction, nextFns))]
            : [frameBytes(0xA2, SLOT, sndByteFrom(nextFns))]; // A2 SND carries F5..F8
          stateUpdates.push(() => { state.fns[fn] = on; });
          command = `F${fn} ${on ? 'on' : 'off'}`;
          if (on) wantsMotion = true;
        }
        break;
      }
      case 'power': {
        const on = Boolean(body.on);
        frames = [on ? [0x83, 0x7C] : [0x82, 0x7D]]; // GPON / GPOFF (2-byte frames, per JMRI LnPowerManager)
        stateUpdates.push(() => {
          state.power = on ? 'on' : 'off';
          if (!on) {
            // a power cycle resets the decoder to its defaults (functions off,
            // direction forward) — tracked state must follow, or the next start
            // will assume a headlight that no longer exists
            state.fns = [false, false, false, false, false, false, false, false, false];
            state.direction = 'forward';
          }
        });
        command = `track power ${on ? 'ON' : 'OFF'}`;
        break;
      }
      case 'stop': {
        frames = [frameBytes(0xA0, SLOT, 0)];
        track.driveTo = null;
        stateUpdates.push(() => { if (state.percent > 0) track.netSeconds += state.direction === 'forward' ? STOP_ROLL_S : -STOP_ROLL_S; state.percent = 0; state.estop = false; });
        command = locoMoving() ? `stop (position ${posStr()})` : 'stop';
        break;
      }
      case 'estop': {
        frames = [frameBytes(0xA0, SLOT, 1)];
        track.driveTo = null;
        stateUpdates.push(() => { if (state.percent > 0) track.netSeconds += state.direction === 'forward' ? STOP_ROLL_S : -STOP_ROLL_S; state.percent = 0; state.estop = true; });
        command = locoMoving() ? `EMERGENCY STOP (position ${posStr()})` : 'EMERGENCY STOP';
        break;
      }
      case 'journey': {
        // The one-button journey:
        //  start — mark home at the loco's current position, roll forward at
        //          crawl speed; the clock runs automatically while it moves
        //  stop  — halt the loco; when it is really commanded-stopped, its
        //          position becomes the end of the track (100%)
        const d = ['forward', 'reverse'].includes(String(body.direction)) ? String(body.direction) : 'forward';
        // a journey starts by running, so the boundary locks apply to it too —
        // starting forward at the end would run off the layout
        if (track.journeyActive === false) {
          if (d === 'reverse' && track.netSeconds <= 0) {
            return { ok: false, result: 'BOUNDARY', error: 'loco is at the start position — cannot start a reverse journey' };
          }
          if (d === 'forward' && track.journeySeconds > 0 && track.netSeconds >= track.journeySeconds) {
            return { ok: false, result: 'BOUNDARY', error: 'loco is at the end of the track — cannot start a forward journey' };
          }
        }
        if (track.journeyActive) {
          track.journeyActive = false;
          track.pendingEndMark = true;
          track.driveTo = null;
          frames = [frameBytes(0xA0, SLOT, 0)];
          stateUpdates.push(() => { if (state.percent > 0) track.netSeconds += state.direction === 'forward' ? STOP_ROLL_S : -STOP_ROLL_S; state.percent = 0; state.estop = false; });
          command = `journey stop — position ${posStr()}`;
        } else {
          track.journeyActive = true;
          track.journeySeconds = 0; // stale scale from a previous journey
          track.netSeconds = 0;     // mark home here
          track.furthest = 0;
          track.driveTo = null;    // old target is meaningless once home moves
          const spd = pctToSpeed(START_PCT);
          frames = [frameBytes(0xA0, SLOT, spd)];
          if (state.estop) frames.unshift(frameBytes(0xA0, SLOT, 0));
          const nextFns = state.fns.map(f => f);
          const headlightWasOff = !state.fns[0];
          nextFns[0] = true;
          frames.push(frameBytes(0xA1, SLOT, dirfFrom(d, nextFns)));
          stateUpdates.push(() => {
            state.direction = d;
            state.percent = START_PCT;
            state.estop = false;
            if (headlightWasOff) state.fns[0] = true;
          });
          wantsMotion = true;
          command = `journey start — home set here, running ${d} at ${START_PCT}%`;
          note = `home marked, start at ${START_PCT}% (speed ${spd})${headlightWasOff ? ', auto headlight ON' : ''}`;
        }
        break;
      }
      default:
        return { ok: false, result: 'BAD_REQUEST', error: `unknown type '${type}'` };
    }

    // auto re-energize: actions that should make the loco do something silently
    // enable track power first if it is off (stop/estop are exempt — power off
    // already guarantees the train is stopped; explicit F-off needs no power)
    if ((wantsMotion || type === 'direction') && state.power !== 'on') {
      frames.unshift([0x83, 0x7C]); // GPON
      delays = delays.length ? [0, ...delays] : frames.map(() => 0);
      if (frames.length > 1) delays[1] = 500; // let rail voltage settle before the next frame
      stateUpdates.push(() => { state.power = 'on'; });
      note = note ? `auto power ON, then ${note}` : 'auto power ON';
      command = `auto power ON + ${command}`;
    }

    if (frames.length === 0) {
      // local-only command (e.g. re-home): nothing goes onto the bus
      for (const u of stateUpdates) u();
      record(command, 'OK', '(local only)');
      return { ok: true, result: 'OK', tx: [], note, behavior };
    }

    const res = await sendFrames(frames, delays);
    const lines = (res.out || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const resultLine = lines.find(l => l.startsWith('RESULT ')) || `RESULT FAIL no output (code ${res.code})`;
    const result = resultLine.replace('RESULT ', '');
    record(command, result, frames.map(frameHex).join(' ; '));
    if (result === 'OK') {
      for (const u of stateUpdates) u(); // only trust the state after the bus confirmed
      return { ok: true, result, tx: frames.map(frameHex), note, behavior };
    }
    return { ok: false, result, tx: frames.map(frameHex), error: (res.err || '').trim() || undefined };
  } finally {
    busy = false;
  }
}

// ---------- HTTP ----------
function sendJSON(res, code, obj) {
  const buf = Buffer.from(JSON.stringify(obj, null, 2));
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Content-Length': buf.length,
    'Access-Control-Allow-Origin': '*'
  });
  res.end(buf);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const p = url.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    return res.end();
  }

  try {
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      const html = fs.readFileSync(path.join(__dirname, 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': html.length });
      return res.end(html);
    }
    if (req.method === 'GET' && p === '/api/state') {
      return sendJSON(res, 200, {
        direction: state.direction,
        fns: state.fns,
        headlight: state.fns[0],
        percent: state.percent,
        estop: state.estop,
        power: state.power,
        lastCommand: state.lastCommand,
        events: state.events,
        cal: CAL, slot: SLOT, port: COM_PORT, busy, queue: cmdQueue.length, startPct: START_PCT,
        position: {
          netSeconds: track.netSeconds, // + forward of home, - reverse of home
          pctOfJourney: track.journeySeconds > 0 ? (track.netSeconds / track.journeySeconds) * 100 : null,
          furthest: track.furthest,
          journeyActive: track.journeyActive,
          journeySet: track.journeySeconds > 0,
          driveTo: track.driveTo ? track.driveTo.targetPct : null,
          stops: track.stops // last absolute stop positions { time, netSeconds, pct }
        }
      });
    }
    if (req.method === 'POST' && p === '/api/command') {
      let raw = '';
      req.on('data', d => { raw += d; if (raw.length > 1e5) req.destroy(); });
      req.on('end', async () => {
        let body;
        try { body = JSON.parse(raw || '{}'); } catch { return sendJSON(res, 400, { ok: false, result: 'BAD_JSON' }); }
        const out = await enqueueCommand(body);
        return sendJSON(res, out.ok ? 200 : 400, out);
      });
      return;
    }
    return sendJSON(res, 404, { ok: false, result: 'NOT_FOUND', endpoints: ['GET /', 'GET /api/state', 'POST /api/command'] });
  } catch (e) {
    return sendJSON(res, 500, { ok: false, result: 'SERVER_ERROR', error: String(e) });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`DCS52 throttle server on http://127.0.0.1:${PORT}  (slot ${SLOT}, ${COM_PORT}, cal ${CAL.minPct}%=${CAL.minSpd} .. ${CAL.maxPct}%=${CAL.maxSpd})`);
});
