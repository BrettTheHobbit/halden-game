// Game state, clock and rendering. All content comes from game_config.json;
// all rules come from rules.js. Nothing client-specific is hard-coded here.
"use strict";

let CFG, CHIPS, DEVICES;
const S = {}; // the whole game state lives here
const $ = (sel) => document.querySelector(sel);

// Debug: ?speed=10 runs the clock 10x faster for testing.
const SPEED = Number(new URLSearchParams(location.search).get("speed")) || 1;

// Config strings go into innerHTML, so escape them. In a multi-client template
// the config may come from someone else; never trust it as markup.
const esc = (s) => String(s).replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ---------------------------------------------------------------- boot

async function boot() {
  try {
    const res = await fetch("game_config.json", { cache: "no-store" });
    CFG = await res.json();
  } catch (err) {
    document.body.innerHTML =
      "<p style='padding:2rem'>Could not load game_config.json. If you opened this file directly, " +
      "run <code>python -m http.server</code> in this folder and open http://localhost:8000.</p>";
    return;
  }
  CHIPS = Object.fromEntries(CFG.chips.map((c) => [c.id, c]));
  DEVICES = Object.fromEntries(CFG.device_types.map((d) => [d.id, d]));

  document.title = CFG.client.game_title;
  $("#title").textContent = CFG.client.game_title;
  $("#tagline").textContent = CFG.client.tagline;
  document.querySelectorAll(".footer").forEach((el) => (el.textContent = CFG.client.footer));

  $("#start-btn").onclick = newGame;
  $("#again-btn").onclick = newGame;
  $("#pause-btn").onclick = () => { S.paused = !S.paused; renderHud(); };
  $("#picker-cancel").onclick = closePicker;
  $("#site").onclick = (e) => {
    const tile = e.target.closest("[data-slot]");
    if (tile && !S.over) openPicker(Number(tile.dataset.slot));
  };
  $("#picker-chips").onclick = (e) => {
    const btn = e.target.closest("[data-chip]");
    if (btn && !btn.disabled) install(S.picking, btn.dataset.chip);
  };
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && S.running) { S.paused = true; renderHud(); }
  });

  showScreen("start");
}

// ---------------------------------------------------------------- game setup

function newGame() {
  Object.assign(S, {
    running: true, over: false, paused: false,
    weekIndex: 0, weekTime: 0, queue: [],
    budget: CFG.economy.starting_budget,
    site: [],          // [{ dev, chip, reason, idle }] in arrival order
    picking: null,     // slot index while the chip picker is open
    darkTimer: 0,      // seconds spent at or above the dark-device limit
    power: null,       // { demand, cap } once the power cap is active
    stats: { darkEvents: {}, chipUse: {}, swaps: 0, overspend: 0 },
    dirty: true,
  });
  showScreen("game");
  startWeek(0);
  S.last = performance.now();
  requestAnimationFrame(frame);
}

const week = () => CFG.weeks[S.weekIndex];
const constraints = () => week().constraints;

function startWeek(i) {
  S.weekIndex = i;
  S.weekTime = 0;
  const T = CFG.economy.seconds_per_week;
  const arrivals = week().arrivals;
  // Spread this week's arrivals evenly, leaving a few quiet seconds at the end.
  S.queue = arrivals.map((dev, k) => ({ dev, at: 1 + (k * (T - 6)) / arrivals.length }));
  showBanner(`Week ${week().week}: ${week().banner}`);
  S.dirty = true;
}

// ---------------------------------------------------------------- main loop

function frame(now) {
  if (!S.running) return;
  const dt = Math.min((now - S.last) / 1000, 0.25) * SPEED; // clamp jumps after tab switches
  S.last = now;
  tick(dt);
  requestAnimationFrame(frame);
}

function tick(dt) {
  const choosing = S.picking !== null && CFG.economy.pause_while_choosing;
  if (S.over || S.paused || choosing) return;

  const T = CFG.economy.seconds_per_week;
  S.weekTime += dt;

  while (S.queue.length && S.queue[0].at <= S.weekTime) addDevice(S.queue.shift().dev);
  for (const s of S.site) if (!s.chip) s.idle += dt;

  evaluate();

  // Revenue accrues continuously: weekly_value spread across the week.
  for (const s of S.site) {
    if (s.reason === null) S.budget += (DEVICES[s.dev].weekly_value * dt) / T;
  }

  // Game over if too many devices stay dark for too long (like Mini Metro's overcrowding timer).
  const dark = S.site.filter(isDark).length;
  if (dark >= CFG.economy.max_dark_devices) {
    S.darkTimer += dt;
    if (S.darkTimer >= CFG.economy.game_over_grace_seconds) return endGame(false);
  } else {
    S.darkTimer = 0;
  }

  if (S.weekTime >= T) {
    if (S.weekIndex + 1 < CFG.weeks.length) startWeek(S.weekIndex + 1);
    else return endGame(true);
  }

  renderHud();
  if (S.dirty) renderSite();
}

// ---------------------------------------------------------------- rules applied to state

const isDark = (s) => s.reason !== null && s.reason !== "waiting";

function addDevice(devId) {
  S.site.push({ dev: devId, chip: null, reason: "waiting", idle: 0 });
  S.dirty = true;
}

function evaluate() {
  const cons = constraints();
  const grace = CFG.economy.install_grace_seconds;

  const next = S.site.map((s) => {
    if (!s.chip) return s.idle >= grace ? "no_chip" : "waiting";
    return Rules.failReason(CHIPS[s.chip], DEVICES[s.dev], cons, CFG.battery_max_power);
  });

  S.power = null;
  if (cons.includes("power_cap")) {
    const entries = S.site
      .map((s, index) => ({ index, s }))
      .filter(({ index, s }) => next[index] === null && !DEVICES[s.dev].battery)
      .map(({ index, s }) => ({ index, power: CHIPS[s.chip].power }));
    const { tripped, demand } = Rules.tripPowerCap(entries, week().power_cap);
    tripped.forEach((i) => (next[i] = "power_cap"));
    S.power = { demand, cap: week().power_cap };
  }

  S.site.forEach((s, i) => {
    if (s.reason === next[i]) return;
    if (next[i] !== null && next[i] !== "waiting") {
      S.stats.darkEvents[next[i]] = (S.stats.darkEvents[next[i]] || 0) + 1;
    }
    s.reason = next[i];
    S.dirty = true;
  });
}

function priceFor(slot, chipId) {
  return CHIPS[chipId].cost + (slot.chip ? CFG.economy.swap_fee : 0);
}

function install(slotIndex, chipId) {
  const s = S.site[slotIndex];
  if (s.chip === chipId) return closePicker();
  const price = priceFor(s, chipId);
  if (price > S.budget) return;
  S.budget -= price;
  if (s.chip) S.stats.swaps++;
  S.stats.chipUse[chipId] = (S.stats.chipUse[chipId] || 0) + 1;

  // Overspend: what this chip cost beyond the cheapest chip that would last the whole run
  // (every constraint in the config, including ones still to come). Buying headroom for a
  // known future constraint is good play, so it doesn't count; buying speed nobody needs does.
  // This names the real mistake when a run fails because the budget went on unneeded speed.
  const dev = DEVICES[s.dev];
  const allRules = [...new Set(CFG.weeks.flatMap((w) => w.constraints))];
  const lasts = (c) => !Rules.failReason(c, dev, allRules, CFG.battery_max_power);
  const cheapestFit = CFG.chips.filter(lasts).sort((a, b) => a.cost - b.cost)[0];
  if (cheapestFit && lasts(CHIPS[chipId])) {
    S.stats.overspend += CHIPS[chipId].cost - cheapestFit.cost;
  }
  s.chip = chipId;
  s.idle = 0;
  closePicker();
  evaluate();
  S.dirty = true;
  renderSite();
}

// ---------------------------------------------------------------- rendering

function showScreen(name) {
  for (const id of ["start", "game", "end"]) $(`#screen-${id}`).hidden = id !== name;
}

function showBanner(text) {
  const b = $("#banner");
  b.textContent = text;
  b.classList.remove("flash");
  void b.offsetWidth; // restart the CSS animation
  b.classList.add("flash");
}

function bars(n, max = 5) {
  return `<span class="bars" aria-label="${n} of ${max}">` +
    Array.from({ length: max }, (_, i) => `<i class="${i < n ? "on" : ""}"></i>`).join("") +
    "</span>";
}

function needsHTML(d) {
  const acc = Rules.requiredAccuracy(d, constraints());
  const bumped = acc > d.accuracy ? " bumped" : "";
  return `<span title="Speed needed">⚡${d.speed}</span>` +
    `<span class="${bumped}" title="Accuracy needed">🎯${acc}</span>` +
    (d.battery ? `<span title="Battery-powered">🔋</span>` : "");
}

function renderHud() {
  const T = CFG.economy.seconds_per_week;
  $("#hud-week").textContent = `Week ${week().week}/${CFG.weeks.length}`;
  $("#hud-clock").style.width = `${Math.min(100, (S.weekTime / T) * 100)}%`;
  $("#hud-budget").textContent = `$${Math.floor(S.budget).toLocaleString()}`;

  const dark = S.site.filter(isDark).length;
  const max = CFG.economy.max_dark_devices;
  const hudDark = $("#hud-dark");
  hudDark.textContent = `Dark ${dark}/${max}`;
  hudDark.classList.toggle("danger", dark >= max);
  if (dark >= max) {
    const left = Math.ceil(CFG.economy.game_over_grace_seconds - S.darkTimer);
    hudDark.textContent += ` · shutdown in ${left}s`;
  }

  const pw = $("#hud-power");
  pw.hidden = !S.power;
  if (S.power) {
    pw.textContent = `Plugged-in power ${S.power.demand}/${S.power.cap}`;
    pw.classList.toggle("danger", S.power.demand > S.power.cap);
  }

  $("#pause-btn").textContent = S.paused ? "▶" : "❚❚";
  $("#paused-note").hidden = !(S.paused || (S.picking !== null && CFG.economy.pause_while_choosing));

  // Conveyor: the next device slides in over its last 8 seconds.
  const next = S.queue[0];
  const item = $("#belt-item");
  if (next) {
    const d = DEVICES[next.dev];
    const t = Math.max(0, Math.min(1, (next.at - S.weekTime) / 8));
    item.hidden = false;
    item.textContent = d.icon;
    item.style.left = `${8 + t * 82}%`;
    $("#belt-label").textContent = `Next: ${d.name}`;
  } else {
    item.hidden = true;
    $("#belt-label").textContent = "No more arrivals this week";
  }
}

function tileHTML(s, i) {
  const d = DEVICES[s.dev];
  const status = s.reason === null ? "ok" : s.reason === "waiting" ? "waiting" : "dark";
  const chip = s.chip ? esc(CHIPS[s.chip].short) : "Tap to fit chip";
  const label = status === "ok" ? "Running" : status === "waiting" ? "Needs a chip" :
    esc(CFG.reason_labels[s.reason] || s.reason);
  return `<button class="tile ${status}" data-slot="${i}" aria-label="${esc(d.name)}: ${label}">
      <span class="icon">${esc(d.icon)}</span>
      <span class="name">${esc(d.short)}</span>
      <span class="needs">${needsHTML(d)}</span>
      <span class="chip">${chip}</span>
      <span class="status">${label}</span>
    </button>`;
}

function renderSite() {
  S.dirty = false;
  const plugged = [], wireless = [];
  S.site.forEach((s, i) => (DEVICES[s.dev].battery ? wireless : plugged).push(tileHTML(s, i)));
  $("#zone-plugged").innerHTML = plugged.join("") || `<p class="empty">Devices will arrive here</p>`;
  $("#zone-wireless").innerHTML = wireless.join("") || `<p class="empty">Wireless devices arrive later</p>`;
  renderHud();
}

// ---------------------------------------------------------------- chip picker

function openPicker(slotIndex) {
  S.picking = slotIndex;
  const s = S.site[slotIndex];
  const d = DEVICES[s.dev];
  $("#picker-device").innerHTML =
    `<span class="icon">${esc(d.icon)}</span> <strong>${esc(d.name)}</strong>
     <span class="needs">${needsHTML(d)}</span>` +
    (d.battery ? `<div class="hint">Battery-powered: chips drawing more than ${CFG.battery_max_power} power drain it.</div>` : "") +
    (s.chip ? `<div class="hint">Swapping costs the chip + $${CFG.economy.swap_fee} fee.</div>` : "");

  $("#picker-chips").innerHTML = CFG.chips.map((c) => {
    const price = priceFor(s, c.id);
    const current = s.chip === c.id;
    const disabled = !current && price > S.budget;
    return `<button class="chip-row ${c.brand === "client" ? "client" : ""}" data-chip="${esc(c.id)}"
              ${disabled ? "disabled" : ""}>
        <span class="chip-name">${esc(c.name)}${current ? " (fitted)" : ""}</span>
        <span class="chip-stats">
          <span>Speed ${bars(c.speed)}</span>
          <span>Accuracy ${bars(c.accuracy)}</span>
          <span>Power draw ${bars(c.power)}</span>
        </span>
        <span class="chip-price">${current ? "—" : "$" + price}</span>
      </button>`;
  }).join("");
  $("#picker").hidden = false;
  renderHud();
}

function closePicker() {
  S.picking = null;
  $("#picker").hidden = true;
  renderHud();
}

// ---------------------------------------------------------------- end screen

function endGame(survived) {
  S.over = true;
  S.running = false;
  closePicker();
  const profit = Math.floor(S.budget - CFG.economy.starting_budget);
  const running = S.site.filter((s) => s.reason === null).length;

  $("#end-title").textContent = survived
    ? "You kept the site running!"
    : `Site shut down in week ${week().week}`;
  $("#end-profit").textContent = `${profit < 0 ? "-" : ""}$${Math.abs(profit).toLocaleString()}`;
  $("#end-running").textContent = `${running}/${S.site.length}`;

  const breaks = Object.entries(S.stats.darkEvents).sort((a, b) => b[1] - a[1]);
  $("#end-breaks").innerHTML = breaks.length
    ? breaks.map(([r, n]) => `<li>${esc(CFG.reason_labels[r] || r)} × ${n}</li>`).join("")
    : "<li>Nothing broke. Impressive.</li>";
  if (S.stats.overspend > 0) {
    $("#end-breaks").innerHTML +=
      `<li>Spent on chip power you didn't need: <strong>$${S.stats.overspend.toLocaleString()}</strong></li>`;
  }

  $("#end-lesson").textContent = CFG.client.lesson;
  const cta = $("#end-cta");
  cta.textContent = CFG.client.cta_label;
  cta.href = CFG.client.cta_url;

  // TODO (stretch 1): "If you'd always picked the fastest chip…" comparison line.
  // TODO: share-score button (Web Share API / copy text). No personal data.
  showScreen("end");
}

boot();
