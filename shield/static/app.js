// Armor-DILLO dashboard: render state from /ws, send requests to /api/*.
// Open with ?demo to run a browser-only simulation (no Pi, no WebSocket, no camera).
"use strict";
const $ = (id) => document.getElementById(id);
const pct = (x) => (x == null ? "—" : Math.round(x * 100) + "%");
const num = (x, d = 0, unit = "") => (x == null ? "—" : Number(x).toFixed(d) + unit);
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const DEMO = /[?&](demo|sim)\b/.test(location.search);

let post = (path, body) => fetch(path, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body || {}),
}).catch(() => {});

function meter(id, v) {
  const b = $(id);
  b.style.width = Math.round((v || 0) * 100) + "%";
  b.style.background = v >= 0.6 ? "var(--bad)" : v >= 0.3 ? "var(--warn)" : "var(--ok)";
  $(id + "-n").textContent = v == null ? "—" : v.toFixed(2);
}

function setLevel(id, text, cls) {
  const el = $(id);
  el.textContent = text;
  el.className = "level " + cls;
  const box = el.closest(".hz");
  if (box) box.className = "hz " + cls;
}

let last = {};  // latest state, read by the twin animation

// Falling-object sensitivity steps (shield/vision.py SENSITIVITY). Measured on simulated hand
// motions and physical ball drops; real footage is the final word.
const SENS_TEXT = {  // [false closes on hand motions, drops closed in time] in simulation
  1: "LOWEST · ~0% false closes, ~40% of drops in time",
  2: "LOW · ~3% false closes, ~65% of drops in time",
  3: "DEFAULT · ~4% false closes, ~80% of drops in time",
  4: "HIGH · ~7% false closes, ~90% of drops in time",
  5: "HIGHEST · ~9% false closes, ~100% of drops in time",
};
const sensUI = { dragging: false, sent: null, sentAt: 0 };  // don't fight the user's drag

function render(s) {
  last = s;
  const m = s.motor || {};
  $("state").textContent = s.state || "…";
  $("state").className = "badge " + (s.state || "");
  $("reason").textContent = s.reason || s.latched || "";

  // Banner: who's in charge
  const banner = $("banner");
  const ov = s.override || {};
  if (ov.software) {
    banner.className = "banner manual";
    banner.textContent = "MANUAL (dashboard) — OPEN / CLOSE drive the shield end to end and clear faults. Hazard detection is OFF until you go BACK TO AUTO.";
  } else if (ov.manual) {
    banner.className = "banner manual";
    banner.textContent = "MANUAL OVERRIDE ACTIVE — switch and buttons are in control. Dashboard commands are ignored.";
  } else if (s.latched) {
    banner.className = "banner latched";
    banner.textContent = `LATCHED CLOSED: ${s.latched}. To reopen: MANUAL → press OPEN → AUTO.`;
  } else banner.className = "banner hidden";

  // Coverage
  $("cov").textContent = pct(m.coverage);
  $("cov-fill").style.width = ((m.coverage || 0) * 100) + "%";
  const goalCov = m.goal_coverage;
  $("cov-goal").style.display = goalCov == null ? "none" : "";
  if (goalCov != null) $("cov-goal").style.left = goalCov * 100 + "%";
  $("cov-req").style.display = s.request == null ? "none" : "";
  if (s.request != null) $("cov-req").style.left = s.request * 100 + "%";
  $("source").textContent = s.source || "—";
  // Dashboard MANUAL: OPEN/CLOSE become button presses; coverage requests make no sense.
  // Physical MANUAL alone: the switch and buttons are in charge, the dashboard is locked.
  const hwOnly = !!ov.manual && !ov.software;
  for (const id of ["open", "close"]) $(id).disabled = hwOnly;
  for (const id of ["set", "slider"]) $(id).disabled = !!ov.manual;
  $("manual").textContent = ov.software ? "BACK TO AUTO" : "SWITCH TO MANUAL";
  $("manual").className = "btn manual" + (ov.software ? " on" : "");

  // Override switches
  $("ov-mode").textContent = ov.manual ? "MANUAL" : "AUTO";
  $("ov-mode").className = "sw" + (ov.manual ? " on" : "");
  $("ov-open").className = "sw" + (ov.open ? " on" : "");
  $("ov-close").className = "sw" + (ov.close ? " on" : "");

  // Vision
  // armed = detections can close the shield; watching = MANUAL, display only
  const seeing = !!(s.armed || s.watching);
  $("armed").textContent = s.armed ? (s.ready ? "armed" : "arming")
    : s.watching ? (s.ready ? "watch only" : "learning") : "disarmed";
  $("armed").className = "tag" + (s.armed ? " on" : "");
  const imp = s.impact || {};
  setLevel("impact-level", seeing ? imp.level : "off", seeing ? imp.level : "off");
  $("impact-ttc").textContent = imp.ttc == null ? "—" : imp.ttc.toFixed(2) + " s";
  $("impact-area").textContent = imp.area ? imp.area + " px" : "—";
  $("impact-points").textContent = imp.area ? (imp.points || "area") : "—";
  renderSensitivity(imp.sensitivity, s.latency && s.latency.ttc_threshold);
  const d = s.dust || {};
  setLevel("dust-level", seeing ? d.level + (d.duration ? ` · ${d.duration}s` : "") : "off",
           seeing ? d.level : "off");
  meter("dust-sev", d.severity); meter("dust-c", d.contrast);
  meter("dust-h", d.haze); meter("dust-p", d.particles);
  const cam = s.camera || {};
  const camBad = cam.problem || cam.error;
  setLevel("cam-level", camBad ? (cam.problem || cam.error) : "ok", camBad ? "bad" : "ok");
  $("cam-fps").textContent = `${num(cam.fps, 1)} / ${cam.target_fps ?? "—"}`;
  $("cam-dropped").textContent = num(cam.dropped);
  $("cam-proc").textContent = num(cam.process_ms, 1, " ms");

  // Latency
  const lat = s.latency || {};
  $("lat-live").textContent = num(lat.capture_to_detect_ms, 1, " ms");
  $("lat-thr").textContent = num(lat.ttc_threshold, 2, " s");
  $("lat-close").textContent = lat.close_time == null ? "not calibrated" : lat.close_time + " s";
  const L = lat.last;
  $("lat-last").textContent = !L ? "—" :
    `${L.capture_to_detect_ms || "–"} + ${L.detect_to_command_ms || "–"} ms, close ${L.close_s} s` +
    (L.margin_s ? `, margin ${L.margin_s} s` : "");
  $("lat-last").style.color = L && L.margin_s && parseFloat(L.margin_s) < 0 ? "var(--bad)" : "";

  // Motor
  $("m-mode").textContent = m.fault ? "FAULT" : (m.mode || "—");
  $("m-mode").style.color = m.fault ? "var(--bad)" : "";
  $("m-pos").textContent = m.position == null ? "—" :
    `${m.position} ct · ${num(m.output_revs, 2)} rev` + (m.travel_mm != null ? ` · ${m.travel_mm} mm` : "");
  $("m-vel").textContent = num(m.velocity, 0, " ct/s");
  $("m-duty").textContent = m.duty == null ? "—" : Math.round(m.duty * 100) + "%";
  $("m-pwm").textContent = m.hardware_pwm == null ? "—" : m.hardware_pwm ? "hardware" : "SOFTWARE (fallback)";
  $("m-health").textContent = `${m.encoder_errors ?? "—"} / ${m.watchdog_trips ?? "—"} / ${m.overruns ?? "—"}`;

  // Events
  const ol = $("events");
  const evs = s.events || [];
  const html = evs.map((e) =>
    `<li><span class="t">${e.t}</span><span class="${e.level}">${e.level}</span><span>${escape(e.text)}</span></li>`).join("");
  if (ol.dataset.html !== html) { ol.innerHTML = html; ol.dataset.html = html; }
  $("ev-n").textContent = evs.length ? `${evs.length} entries` : "";
}

function renderSensitivity(level, threshold) {
  const el = $("sens");
  el.disabled = level == null;
  if (sensUI.sent != null && (sensUI.sent === level || Date.now() - sensUI.sentAt > 3000))
    sensUI.sent = null;  // applied (or the request was lost): follow the controller again
  if (level != null && !sensUI.dragging && sensUI.sent == null) el.value = level;
  const shown = sensUI.dragging || sensUI.sent != null ? Number(el.value) : level;
  $("sens-n").textContent = shown == null ? "—" : shown;
  const applied = shown === level && threshold != null;
  $("sens-note").textContent = shown == null ? "" : SENS_TEXT[shown] +
    (applied ? ` · closes when contact is under ${Number(threshold).toFixed(2)} s away` : "");
}

function escape(t) {
  return String(t).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
}

// ---------------------------------------------------------------------------------------
// Shield twin: an animated side view driven by coverage, state and hazards.
// Four telescoping shell segments pivot about the testbed. The lead segment is driven and
// drags the next one once it has travelled a full segment width, like the real shell.
// ---------------------------------------------------------------------------------------
const NS = "http://www.w3.org/2000/svg";
const PX = 300, PY = 290;           // pivot
const NSEG = 4, SEG = 45;           // segments, degrees each (4 x 45 = 180 closed)
const el = (tag, attrs, parent) => {
  const e = document.createElementNS(NS, tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  if (parent) parent.appendChild(e);
  return e;
};
const pt = (r, deg) => {
  const a = deg * Math.PI / 180;
  return [PX - r * Math.cos(a), PY - r * Math.sin(a)];
};
function sector(r0, r1, a0, a1) {
  const [x0, y0] = pt(r1, a0), [x1, y1] = pt(r1, a1), [x2, y2] = pt(r0, a1), [x3, y3] = pt(r0, a0);
  const big = a1 - a0 > 180 ? 1 : 0;
  return `M${x0} ${y0}A${r1} ${r1} 0 ${big} 1 ${x1} ${y1}L${x2} ${y2}A${r0} ${r0} 0 ${big} 0 ${x3} ${y3}Z`;
}

const twin = { cov: 0, segs: [], dust: [], t0: performance.now(), prev: performance.now() };
(function buildTwin() {
  const g = $("tw-segs");
  for (let k = 0; k < NSEG; k++) {
    const ro = 238 - k * 9, ri = ro - 18;
    const p = el("path", { class: "seg" }, g);
    const rib = el("path", { fill: "none", "stroke-width": 1 }, g);
    twin.segs.push({ p, rib, ri, ro });
  }
  el("circle", { cx: PX, cy: PY, r: 12, fill: "none", stroke: "#5c656e", "stroke-dasharray": "2 3" }, g);
  // camera field of view (only drawn while armed)
  const fov = $("tw-fov");
  const [ax, ay] = pt(320, 55), [bx, by] = pt(320, 125);
  twin.fov = el("path", { d: `M300 250L${ax} ${ay - 40}L${bx} ${by - 40}Z`, fill: "url(#fov)" }, fov);
  twin.sweep = el("line", { x1: 300, y1: 250, x2: 300, y2: 0, stroke: "#5ad1ff", "stroke-opacity": .35 }, fov);
  // falling object + trajectory + tag
  const o = $("tw-object");
  twin.traj = el("line", { x1: 300, y1: 0, x2: 300, y2: 250, stroke: "#ff4d4d", "stroke-dasharray": "4 4", "stroke-opacity": .6 }, o);
  twin.obj = el("circle", { r: 9, fill: "#1b2025", stroke: "#ff4d4d", "stroke-width": 1.5 }, o);
  twin.box = el("rect", { width: 30, height: 30, fill: "none", stroke: "#ff4d4d", "stroke-width": 1 }, o);
  twin.otag = el("text", { class: "svg-l", fill: "#ff4d4d" }, o);
  twin.otag.style.fill = "#ff4d4d";
  twin.hit = el("path", { fill: "none", stroke: "#ffc23d", "stroke-width": 2 }, o);
  for (let i = 0; i < 90; i++) {
    twin.dust.push({ x: Math.random() * 600, y: Math.random() * 290, v: .2 + Math.random() * .6,
      e: el("circle", { r: .6 + Math.random() * 1.4, fill: "#c9a26b" }, $("tw-dust")) });
  }
})();

function drawTwin(now) {
  const s = last, m = s.motor || {};
  const target = m.coverage == null ? 0 : m.coverage;
  const dt = Math.min(0.5, (now - twin.prev) / 1000); twin.prev = now;
  twin.cov += (target - twin.cov) * (1 - Math.exp(-dt / 0.08));  // smooth the 10 Hz updates
  const lead = twin.cov * (180 - SEG);                 // lead segment start angle
  const state = s.state || "";
  const color = m.fault || state === "FAULT" ? "#ff4d4d"
    : s.latched ? "#5ad1ff"
    : state === "CLOSING" || state === "OPENING" || state === "HOMING" ? "#ffc23d"
    : state === "MANUAL" ? "#b99bff"
    : twin.cov > 0.98 ? "#5ad1ff" : "#8a949e";
  twin.segs.forEach((sg, k) => {
    // k = 0 is the fixed base, k = NSEG-1 is the driven lead segment
    const a = clamp(lead - (NSEG - 1 - k) * SEG, 0, k * SEG);
    sg.p.setAttribute("d", sector(sg.ri, sg.ro, a, a + SEG));
    sg.p.setAttribute("fill", "url(#shell)");
    sg.p.setAttribute("stroke", color);
    sg.p.setAttribute("stroke-width", k === NSEG - 1 ? 1.6 : 1);
    const mid = (sg.ri + sg.ro) / 2;
    sg.rib.setAttribute("d", sector(mid, mid, a + 3, a + SEG - 3).split("L")[0]);
    sg.rib.setAttribute("stroke", color);
    sg.rib.setAttribute("stroke-opacity", .35);
  });

  // camera FOV + sweep while analyzing (armed, or watch-only in MANUAL)
  const armed = !!s.armed, seeing = armed || !!s.watching;
  twin.fov.style.display = twin.sweep.style.display = seeing ? "" : "none";
  if (seeing) {
    const ang = 90 + 35 * Math.sin((now - twin.t0) / 900);
    const [x, y] = pt(330, ang);
    twin.sweep.setAttribute("x2", x); twin.sweep.setAttribute("y2", y - 40);
  }

  // falling object: height from TTC
  const imp = s.impact || {};
  const tracking = seeing && imp.level && imp.level !== "none" && imp.ttc != null;
  for (const e of [twin.traj, twin.obj, twin.box, twin.otag]) e.style.display = tracking ? "" : "none";
  if (tracking) {
    const thr = (s.latency && s.latency.ttc_threshold) || 1.5;
    const frac = clamp(imp.ttc / (thr * 2.5), 0, 1);  // 1 = far, 0 = on the shell
    const y = 70 + (1 - frac) * 120, x = 300 + 40 * frac;
    const c = imp.level === "critical" ? "#ff4d4d" : "#ffc23d";
    twin.obj.setAttribute("cx", x); twin.obj.setAttribute("cy", y);
    twin.obj.setAttribute("r", 6 + (1 - frac) * 6);
    twin.obj.setAttribute("stroke", c);
    twin.box.setAttribute("x", x - 18); twin.box.setAttribute("y", y - 18);
    twin.box.setAttribute("width", 36); twin.box.setAttribute("height", 36);
    twin.box.setAttribute("stroke", c);
    twin.traj.setAttribute("x1", x); twin.traj.setAttribute("y1", y);
    twin.traj.setAttribute("stroke", c);
    twin.otag.setAttribute("x", x + 24); twin.otag.setAttribute("y", y - 8);
    twin.otag.style.fill = c;
    twin.otag.textContent = `TRK-01 ${imp.level.toUpperCase()} · TTC ${imp.ttc.toFixed(2)}s`;
  }
  // impact flash on the shell after a falling-object close
  const hit = s.latched && /fall|object|impact|rock|ttc/i.test(s.latched) && twin.cov > 0.95;
  twin.hit.style.display = hit ? "" : "none";
  if (hit) {
    twin.hit.setAttribute("d", sector(240, 240, 80, 100).split("L")[0]);
    twin.hit.setAttribute("stroke-opacity", .4 + .6 * Math.abs(Math.sin(now / 200)));
  }

  // dust: particle count from severity
  const sev = (s.dust && s.dust.severity) || 0;
  const n = Math.round(sev * twin.dust.length * 1.2);
  twin.dust.forEach((p, i) => {
    p.x += p.v * 1.6; p.y += Math.sin((now / 600) + i) * .3 + p.v * .4;
    if (p.x > 600) p.x = 0;
    if (p.y > 288) p.y = Math.random() * 120;
    p.e.setAttribute("cx", p.x); p.e.setAttribute("cy", p.y);
    p.e.setAttribute("fill-opacity", i < n ? .25 + .5 * sev : 0);
  });

  // headline
  const covered = twin.cov > 0.98, moving = state === "CLOSING" || state === "OPENING";
  let label, sub = "";
  if (m.fault || state === "FAULT") { label = "SHIELD FAULT"; sub = String(m.fault || s.reason || ""); }
  else if (state === "HOMING" || state === "UNHOMED") { label = "HOMING"; sub = "seeking open stop"; }
  else if (covered) { label = s.latched ? "SHIELD DOWN · SECURED" : "SHIELD DOWN"; sub = s.latched || "testbed covered"; }
  else if (moving) { label = state === "CLOSING" ? "DEPLOYING" : "RETRACTING"; sub = `${Math.round(twin.cov * 100)}% coverage`; }
  else if (twin.cov < 0.02) { label = "SHIELD UP · OPEN"; sub = armed ? (s.ready ? "sky watch armed" : "learning sky")
    : s.watching ? "manual · watch only" : "detection disarmed"; }
  else { label = "PARTIAL COVER"; sub = `${Math.round(twin.cov * 100)}% coverage`; }
  $("tw-label").textContent = label;
  $("tw-label").style.fill = m.fault ? "#ff4d4d" : covered ? "#5ad1ff" : moving ? "#ffc23d" : "#e6eaee";
  $("tw-label").classList.toggle("blink", moving || !!m.fault);
  $("tw-sublabel").textContent = sub.toUpperCase();
  $("tw-cam").setAttribute("stroke", armed ? "#5ad1ff" : seeing ? "#ffc23d" : "#4a525a");

  requestAnimationFrame(drawTwin);
}
requestAnimationFrame(drawTwin);
setInterval(() => { $("clock").textContent = new Date().toLocaleTimeString([], { hour12: false }); }, 500);

// ---------------------------------------------------------------------------------------
// Live mode
// ---------------------------------------------------------------------------------------
function connect() {
  const ws = new WebSocket(`ws://${location.host}/ws`);
  ws.onopen = () => { $("conn").textContent = "LIVE"; $("conn").className = "conn up"; };
  ws.onmessage = (ev) => { try { render(JSON.parse(ev.data)); } catch (e) { console.error(e); } };
  ws.onclose = () => {
    $("conn").textContent = "NO LINK"; $("conn").className = "conn";
    setTimeout(connect, 1000);
  };
}

function startStream() {
  const img = $("stream");
  img.onload = () => $("nocam").classList.add("hidden");
  img.onerror = () => { $("nocam").classList.remove("hidden"); setTimeout(startStream, 2000); };
  img.src = "/stream?" + Date.now();
}

// ---------------------------------------------------------------------------------------
// Demo mode: a scripted scenario that loops (ball drop -> latch -> manual retract ->
// dust storm -> latch -> retract). Dashboard buttons drive the fake arbiter too.
// ---------------------------------------------------------------------------------------
function demo() {
  $("sim").classList.remove("hidden");
  $("conn").textContent = "SIM"; $("conn").className = "conn up";
  $("stream").classList.add("hidden");
  const cv = $("simcam"); cv.classList.remove("hidden");
  const ctx = cv.getContext("2d");

  const THR = 1.5, CLOSE_T = 0.9, TRAVEL = 1650;
  const S = { cov: 0, goal: 0, emergency: false, latched: "", request: null, manual: false,
    openBtn: false, closeBtn: false, armedAt: 0, ttc: null, hits: 0, dust: 0, dustT: 0,
    events: [], t: 0, phase: 0, phaseT: 0, lastClose: null, closeStart: 0 };
  const log = (level, text) => {
    S.events.unshift({ t: new Date().toLocaleTimeString([], { hour12: false }), level, text });
    S.events.length = Math.min(S.events.length, 60);
  };
  log("INFO", "simulation started (no hardware)");
  log("INFO", "homing complete, resting open");

  post = (path, body) => {
    if (S.manual) return Promise.resolve();
    if (path === "/api/emergency") { latch("dashboard EMERGENCY CLOSE"); }
    else if (path === "/api/open") { S.request = 0; log("INFO", "dashboard: OPEN"); }
    else if (path === "/api/close") { S.request = 1; log("INFO", "dashboard: CLOSE"); }
    else if (path === "/api/coverage") { S.request = clamp(body.value, 0, 1); log("INFO", `dashboard: request coverage ${Math.round(S.request * 100)}%`); }
    return Promise.resolve();
  };
  function latch(reason) {
    if (S.latched) return;
    S.latched = reason; S.emergency = true; S.closeStart = S.t;
    log("WARNING", `HAZARD: ${reason} -> closing`);
  }
  const setPhase = (p) => { S.phase = p; S.phaseT = S.t; };
  // phases: 0 watch, 1 drop, 2 latched, 3 retract, 4 watch, 5 dust, 6 latched, 7 retract
  const step = (dt) => {
    S.t += dt;
    const since = S.t - S.phaseT;
    const state0 = stateOf();
    const armed = state0 === "OPEN" && !S.manual && !S.latched;
    if (armed && !S.armedAt) { S.armedAt = S.t; log("INFO", "vision armed, learning sky"); }
    if (!armed) S.armedAt = 0;
    const ready = armed && S.t - S.armedAt > 2;

    if ((S.phase === 0 || S.phase === 4) && ready && since > 5) {
      setPhase(S.phase + 1);
      if (S.phase === 1) { S.ttc = 4.2; log("INFO", "impact: tracking object"); }
      else { S.dustT = 0; log("INFO", "dust: rising"); }
    }
    if ((S.phase === 0 || S.phase === 4) && S.latched) setPhase(S.phase + 2);  // dashboard E-close
    if (S.phase === 1) {
      if (!armed) { S.ttc = null; setPhase(0); }
      else {
        S.ttc = Math.max(0.05, S.ttc - dt);
        S.hits = S.ttc < THR ? S.hits + 1 : 0;
        if (S.hits >= 2) {
          latch(`falling object CRITICAL (TTC ${S.ttc.toFixed(2)} s)`);
          S.lastClose = { capture_to_detect_ms: "14.2", detect_to_command_ms: "3.1", close_s: CLOSE_T.toFixed(2),
            margin_s: (S.ttc - 0.017 - CLOSE_T).toFixed(2) };
        }
      }
    }
    if (S.phase === 5) {
      S.dustT += dt;
      S.dust = clamp(S.dust + dt * 0.12, 0, 0.78);
      if (S.dust >= 0.6 && S.dustT > 6) latch("dust SEVERE (severity 0.6+ for 1.0 s)");
    } else if (!S.latched) S.dust = Math.max(0, S.dust - dt * 0.2);
    if ((S.phase === 1 || S.phase === 5) && S.latched) setPhase(S.phase + 1);
    if ((S.phase === 2 || S.phase === 6) && since > 6) {
      setPhase(S.phase + 1);
      S.manual = true; log("WARNING", "override: MANUAL");
    }
    if (S.phase === 3 || S.phase === 7) {
      if (since > 1 && since < 1.4) { if (!S.openBtn) log("INFO", "manual OPEN pressed"); S.openBtn = true; }
      else S.openBtn = false;
      if (since > 1) { S.latched = ""; S.emergency = false; S.ttc = null; S.hits = 0; S.dust = 0; S.request = null; S.goal = 0; }
      if (since > 1 && S.cov < 0.01) {
        S.manual = false; log("INFO", "override: AUTO, re-armed");
        setPhase(S.phase === 7 ? 0 : 4);
      }
    }

    // arbiter + motion
    if (!S.manual) S.goal = S.latched ? 1 : (S.request ?? 0);
    const rate = S.emergency ? 1 / CLOSE_T : 0.45;
    const before = S.cov;
    S.cov = S.cov < S.goal ? Math.min(S.goal, S.cov + rate * dt) : Math.max(S.goal, S.cov - 0.45 * dt);
    S.vel = (S.cov - before) / dt * TRAVEL;
    if (S.latched && S.cov >= 1 && S.emergency) { S.emergency = false; log("INFO", "state CLOSED [latched]"); }
  };
  function stateOf() {
    if (S.manual) return "MANUAL";
    if (Math.abs(S.cov - S.goal) > 0.005) return S.cov < S.goal ? "CLOSING" : "OPENING";
    if (S.cov < 0.005) return "OPEN";
    if (S.cov > 0.995) return "CLOSED";
    return "PARTIAL";
  }

  function snapshot() {
    const st = stateOf();
    const armed = st === "OPEN" && !S.latched;
    const ready = armed && S.t - S.armedAt > 2;
    const ttc = S.phase === 1 && armed ? S.ttc : null;
    const level = ttc == null ? "none" : ttc < THR ? "critical" : ttc < 2 * THR ? "warning" : "none";
    const sev = S.dust;
    const dl = sev >= 0.6 ? "severe" : sev >= 0.3 ? "warning" : "none";
    return {
      state: st, reason: S.latched ? "latched" : "", source: S.manual ? "manual" : S.latched ? "hazard" : S.request != null ? "request" : "default",
      request: S.request, latched: S.latched,
      motor: { mode: st === "OPEN" || st === "CLOSED" || st === "PARTIAL" ? "hold" : "move", fault: null, homed: true,
        position: Math.round(30 + S.cov * TRAVEL), coverage: S.cov, goal_coverage: S.goal, velocity: Math.round(S.vel || 0),
        duty: Math.abs(S.vel || 0) > 1 ? (S.emergency ? 0.6 : 0.35) : 0, output_revs: +((30 + S.cov * TRAVEL) / 146.4).toFixed(3),
        encoder_errors: 0, watchdog_trips: 0, overruns: 2, hardware_pwm: true },
      override: { manual: S.manual, open: S.openBtn, close: false },
      camera: { fps: 29.6 + Math.random() * .6, target_fps: 30, problem: null, error: null, dropped: 3, process_ms: 6 + Math.random() * 2 },
      armed, ready,
      impact: { level, ttc, area: ttc != null ? Math.round(40 + 900 / (ttc + .3)) : 0, points: ttc != null ? 14 : 0 },
      dust: { level: dl, severity: +sev.toFixed(2), contrast: +(sev * .9).toFixed(2), haze: +(sev * 1.1 > 1 ? 1 : sev * 1.1).toFixed(2),
        particles: +(sev * .8).toFixed(2), duration: dl === "none" ? 0 : +S.dustT.toFixed(1) },
      latency: { capture_to_detect_ms: ready ? 12 + Math.random() * 4 : null, ttc_threshold: THR, close_time: CLOSE_T, last: S.lastClose },
      events: S.events,
    };
  }

  // fake camera: sky gradient, noise, object, dust, shell when covered
  const grain = document.createElement("canvas"); grain.width = 320; grain.height = 240;
  const gctx = grain.getContext("2d"), noise = gctx.createImageData(320, 240);
  function drawCam(s) {
    const g = ctx.createLinearGradient(0, 0, 0, 240);
    g.addColorStop(0, "#6f6f6f"); g.addColorStop(1, "#a8a8a8");
    ctx.fillStyle = g; ctx.fillRect(0, 0, 320, 240);
    ctx.fillStyle = "#8a8a8a";
    ctx.beginPath(); ctx.ellipse(80, 60, 50, 14, 0, 0, 7); ctx.ellipse(230, 40, 60, 12, 0, 0, 7); ctx.fill();
    const sev = s.dust.severity;
    if (s.impact.ttc != null) {
      const r = clamp(60 / (s.impact.ttc + 0.4), 3, 90);
      ctx.fillStyle = "#2a2a2a"; ctx.beginPath(); ctx.arc(170, 110, r, 0, 7); ctx.fill();
      const c = s.impact.level === "critical" ? "#ff3c3c" : s.impact.level === "warning" ? "#ffbe00" : "#78dc78";
      ctx.strokeStyle = c; ctx.lineWidth = 2; ctx.strokeRect(170 - r - 3, 110 - r - 3, 2 * r + 6, 2 * r + 6);
      ctx.fillStyle = c; ctx.font = "11px monospace";
      ctx.fillText(`TTC ${s.impact.ttc.toFixed(2)}s`, 170 - r - 3, Math.max(12, 110 - r - 7));
    }
    if (sev > 0) {
      ctx.fillStyle = `rgba(200,180,150,${sev * 0.75})`; ctx.fillRect(0, 0, 320, 240);
      ctx.fillStyle = "rgba(90,70,50,.8)";
      for (let i = 0; i < sev * 220; i++) ctx.fillRect(Math.random() * 320, Math.random() * 240, 1.5, 1.5);
    }
    const cov = twin.cov;
    if (cov > 0.02) {  // the shell sweeps across the lens
      ctx.fillStyle = "#151515"; ctx.fillRect(0, 0, 320 * cov, 240);
      ctx.strokeStyle = "#333"; for (let x = 0; x < 320 * cov; x += 64) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, 240); ctx.stroke(); }
    }
    for (let i = 0; i < noise.data.length; i += 4) {
      const v = Math.random() * 255; noise.data[i] = noise.data[i + 1] = noise.data[i + 2] = v; noise.data[i + 3] = 40;
    }
    gctx.putImageData(noise, 0, 0);
    ctx.globalCompositeOperation = "overlay"; ctx.drawImage(grain, 0, 0); ctx.globalCompositeOperation = "source-over";
    ctx.font = "11px monospace";
    if (!s.armed) { ctx.fillStyle = "#a0a0a0"; ctx.fillText("DISARMED", 6, 16); }
    else {
      const c = s.dust.level === "severe" ? "#ff3c3c" : s.dust.level === "warning" ? "#ffbe00" : "#78dc78";
      ctx.fillStyle = c; ctx.fillRect(6, 230, 308 * sev, 5); ctx.fillText(`dust ${sev.toFixed(2)}`, 6, 226);
    }
  }

  let prev = performance.now();
  setInterval(() => {
    const now = performance.now(); step(Math.min(0.2, (now - prev) / 1000)); prev = now;
    const s = snapshot(); render(s); drawCam(s);
  }, 100);
}

$("slider").oninput = () => { $("slider-n").textContent = $("slider").value + "%"; };
$("set").onclick = () => post("/api/coverage", { value: $("slider").value / 100 });
$("open").onclick = () => post("/api/open");
$("close").onclick = () => post("/api/close");
$("emergency").onclick = () => post("/api/emergency");
$("sens").oninput = () => {
  sensUI.dragging = true;
  renderSensitivity((last.impact || {}).sensitivity, (last.latency || {}).ttc_threshold);
};
$("sens").onchange = () => {
  sensUI.dragging = false;
  sensUI.sent = Number($("sens").value); sensUI.sentAt = Date.now();
  post("/api/sensitivity", { level: sensUI.sent });
};
$("manual").onclick = () => post("/api/manual", { on: !(last.override && last.override.software) });

if (DEMO) demo(); else { connect(); startStream(); }
