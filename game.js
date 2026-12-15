// Endless mode: game state, clock and rendering.
// All content comes from game_config.json; all rules and the seeded schedule come
// from rules.js. Nothing client-specific is hard-coded here.
"use strict";

let CFG, CHIPS, DEVICES, POOL;
const S = {}; // the whole game state lives here
const $ = (sel) => document.querySelector(sel);
const params = new URLSearchParams(location.search);

// Debug: ?speed=10 runs the clock 10x faster. ?seed=anything replays a specific site.
const SPEED = Number(params.get("speed")) || 1;

// Site of the day: everyone playing on the same (local) date gets the same site.
function todaysSeed() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
const SEED = params.get("seed") || todaysSeed();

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
  POOL = Object.fromEntries(CFG.modifiers.pool.map((m) => [m.id, m]));

  document.title = CFG.client.game_title;
  $("#title").textContent = CFG.client.game_title;
  $("#tagline").textContent = CFG.client.tagline;
  $("#seed-label").textContent = `Site of the day · ${seedLabel()}`;
  document.querySelectorAll(".footer").forEach((el) => (el.textContent = CFG.client.footer));

  $("#start-btn").onclick = newGame;
  $("#again-btn").onclick = newGame;
  $("#share-btn").onclick = share;
  $("#pause-btn").onclick = () => { S.paused = !S.paused; renderHud(); };
  $("#picker-cancel").onclick = closePicker;
  $("#site").onclick = (e) => {
    const tile = e.target.closest("[data-uid]");
    if (tile && !S.over) openPicker(Number(tile.dataset.uid));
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

function seedLabel() {
  const m = SEED.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return `seed "${SEED}"`;
  return new Date(+m[1], +m[2] - 1, +m[3]).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

// ---------------------------------------------------------------- game setup

function newGame() {
  Object.assign(S, {
    running: true, over: false, paused: false,
    schedule: Rules.buildSchedule(CFG, SEED), // same seed -> same weeks, modifiers, devices
    weekIndex: 0, weekTime: 0, queue: [], fx: null,
    budget: CFG.economy.starting_budget,
    site: [],          // [{ uid, dev, chip, reason, idle, acc, retire }] in arrival order
    nextUid: 1,
    picking: null,     // uid of the device whose chip picker is open
    darkTimer: 0,      // seconds spent at or above the dark-device limit
    power: null,       // { demand, cap } once the power cap is active
    stats: { darkEvents: {}, chipUse: {}, swaps: 0, overspend: 0, retired: 0 },
    dirty: true,
  });
  showScreen("game");
  startWeek(0);
  S.last = performance.now();
  requestAnimationFrame(frame);
}

const week = () => S.schedule[S.weekIndex];

function startWeek(i) {
  S.weekIndex = i;
  S.weekTime = 0;
  const w = week();
  S.fx = Rules.weekEffects(CFG, w);

  // Contracts end: devices leave the site when their lifetime is up.
  const before = S.site.length;
  S.site = S.site.filter((s) => s.retire > w.week);
  const retired = before - S.site.length;
  S.stats.retired += retired;
  if (S.picking !== null && !S.site.some((s) => s.uid === S.picking)) closePicker();

  // Spread this week's arrivals evenly, leaving a few quiet seconds at the end.
  S.queue = w.arrivals.map((dev, k) => ({ dev, at: 1 + (k * (w.seconds - 6)) / w.arrivals.length }));

  const parts = [`Week ${w.week}:`];
  if (w.banner) parts.push(w.banner);
  for (const m of w.modifiers) parts.push(fill(POOL[m.id].banner, m));
  if (retired) parts.push(`${retired} contract${retired > 1 ? "s" : ""} finished.`);
  showBanner(parts.join(" "));
  S.dirty = true;
}

// Fills {chip} and {level} placeholders in modifier text.
function fill(text, active) {
  return text
    .replace("{chip}", active.chip ? CHIPS[active.chip].short : "")
    .replace("{level}", week().modelLevel);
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

  const T = week().seconds;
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
    if (S.darkTimer >= CFG.economy.game_over_grace_seconds) return endGame();
  } else {
    S.darkTimer = 0;
  }

  if (S.weekTime >= T) {
    if (S.weekIndex + 1 < S.schedule.length) startWeek(S.weekIndex + 1);
    else return endGame(); // past the last scheduled week: by design nobody gets here
  }

  renderHud();
  if (S.dirty) renderSite();
}

// ---------------------------------------------------------------- rules applied to state

const isDark = (s) => s.reason !== null && s.reason !== "waiting";
const anyChipFits = (s) => CFG.chips.some((c) => fitsNow(c, s));
const fitsNow = (chip, s) =>
  !Rules.failReason(chip, DEVICES[s.dev], week().constraints, CFG.battery_max_power, s.acc);

function addDevice(devId) {
  S.site.push({
    uid: S.nextUid++, dev: devId, chip: null, reason: "waiting", idle: 0,
    acc: week().modelLevel,                                   // model version it shipped with
    retire: week().week + CFG.pacing.device_lifetime_weeks,   // week its contract ends
  });
  S.dirty = true;
}

function evaluate() {
  const cons = week().constraints;
  const grace = CFG.economy.install_grace_seconds;

  const next = S.site.map((s) => {
    if (!s.chip) {
      if (s.idle < grace) return "waiting";
      return anyChipFits(s) ? "no_chip" : "nothing_fits";
    }
    return Rules.failReason(CHIPS[s.chip], DEVICES[s.dev], cons, CFG.battery_max_power, s.acc);
  });

  S.power = null;
  if (cons.includes("power_cap")) {
    const entries = S.site
      .map((s, index) => ({ index, s }))
      .filter(({ index, s }) => next[index] === null && !DEVICES[s.dev].battery)
      .map(({ index, s }) => ({ index, power: CHIPS[s.chip].power }));
    const { tripped, demand } = Rules.tripPowerCap(entries, S.fx.cap);
    tripped.forEach((i) => (next[i] = "power_cap"));
    S.power = { demand, cap: S.fx.cap };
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
  return Rules.chipCost(CHIPS[chipId], S.fx) + (slot.chip ? CFG.economy.swap_fee : 0);
}

function install(uid, chipId) {
  const s = S.site.find((x) => x.uid === uid);
  if (!s) return closePicker();
  if (s.chip === chipId) return closePicker();
  if (S.fx.unavailable.includes(chipId)) return;
  const price = priceFor(s, chipId);
  if (price > S.budget) return;
  S.budget -= price;
  if (s.chip) S.stats.swaps++;
  S.stats.chipUse[chipId] = (S.stats.chipUse[chipId] || 0) + 1;

  // Overspend: what you paid beyond the cheapest chip that was in stock this week and
  // runs this device under the site's standing rules. Being forced up by a shortage
  // isn't overspending; buying speed nobody needed is. This names the real mistake
  // when a run fails because the budget went on unneeded speed.
  const standing = ["battery", "power_cap"];
  const lasts = (c) => !Rules.failReason(c, DEVICES[s.dev], standing, CFG.battery_max_power, s.acc);
  const cost = (c) => Rules.chipCost(c, S.fx);
  const cheapestFit = CFG.chips.filter((c) => lasts(c) && !S.fx.unavailable.includes(c.id))
    .sort((a, b) => cost(a) - cost(b))[0];
  if (cheapestFit && lasts(CHIPS[chipId])) {
    S.stats.overspend += Math.max(0, cost(CHIPS[chipId]) - cost(cheapestFit));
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

function needsHTML(s) {
  const d = DEVICES[s.dev];
  const acc = Rules.requiredAccuracy(d, s.acc);
  const bumped = acc > d.accuracy ? " bumped" : "";
  return `<span title="Speed needed">⚡${d.speed}</span>` +
    `<span class="${bumped}" title="Accuracy needed">🎯${acc}</span>` +
    (d.battery ? `<span title="Battery-powered">🔋</span>` : "");
}

function renderHud() {
  const w = week();
  $("#hud-week").textContent = `Week ${w.week}`;
  $("#hud-clock").style.width = `${Math.min(100, (S.weekTime / w.seconds) * 100)}%`;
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
    pw.textContent = `⚡ Plugged-in power ${S.power.demand}/${S.power.cap}`;
    pw.classList.toggle("danger", S.power.demand > S.power.cap);
  }

  // Active modifiers this week, plus the standing model version.
  const mods = w.modifiers.filter((m) => m.id !== "model_update")
    .map((m) => `<span class="mod">${esc(POOL[m.id].icon)} ${esc(fill(POOL[m.id].label, m))}</span>`);
  if (w.modelLevel > 0) {
    const mu = POOL.model_update;
    mods.unshift(`<span class="mod">${esc(mu.icon)} ${esc(fill(mu.label, {}))}</span>`);
  }
  $("#hud-mods").innerHTML = mods.join("");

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

function tileParts(s) {
  const d = DEVICES[s.dev];
  const status = s.reason === null ? "ok" : s.reason === "waiting" ? "waiting" : "dark";
  const chip = s.chip ? esc(CHIPS[s.chip].short) : "Tap to fit chip";
  const label = status === "ok" ? "Running" : status === "waiting" ? "Needs a chip" :
    esc(CFG.reason_labels[s.reason] || s.reason);
  const weeksLeft = s.retire - week().week;
  const html = `<span class="icon">${esc(d.icon)}</span>
      <span class="name">${esc(d.short)}</span>
      <span class="needs">${needsHTML(s)}</span>
      <span class="chip">${chip}</span>
      <span class="status">${label}</span>
      <span class="life" title="Weeks left on contract">${"●".repeat(weeksLeft)}</span>`;
  return { status, html, aria: `${d.name}: ${label}` };
}

// Updates tiles in place, keyed by uid, instead of rebuilding the grid. Rebuilding
// replayed every tile's pop-in animation on each change and moved tiles under the
// player's finger. Order is stable: new devices are appended, retired ones removed.
function renderZone(el, slots, emptyText) {
  const existing = new Map([...el.querySelectorAll("[data-uid]")].map((n) => [Number(n.dataset.uid), n]));
  const keep = new Set(slots.map((s) => s.uid));
  for (const [uid, node] of existing) if (!keep.has(uid)) node.remove();

  let empty = el.querySelector(".empty");
  if (slots.length && empty) empty.remove();
  if (!slots.length && !empty) el.innerHTML = `<p class="empty">${emptyText}</p>`;

  for (const s of slots) {
    const { status, html, aria } = tileParts(s);
    let node = existing.get(s.uid);
    if (!node) {
      node = document.createElement("button");
      node.dataset.uid = s.uid;
      node.classList.add("new");
      node.addEventListener("animationend", (e) => {
        if (e.animationName === "pop") node.classList.remove("new");
      });
      el.appendChild(node);
    }
    const cls = `tile ${status}${node.classList.contains("new") ? " new" : ""}`;
    if (node.className !== cls) node.className = cls;
    if (node._html !== html) { node.innerHTML = html; node._html = html; }
    node.setAttribute("aria-label", aria);
  }
}

function renderSite() {
  S.dirty = false;
  renderZone($("#zone-plugged"), S.site.filter((s) => !DEVICES[s.dev].battery), "Devices will arrive here");
  renderZone($("#zone-wireless"), S.site.filter((s) => DEVICES[s.dev].battery), "Wireless devices arrive later");
  renderHud();
}

// ---------------------------------------------------------------- chip picker

function openPicker(uid) {
  const s = S.site.find((x) => x.uid === uid);
  if (!s) return;
  S.picking = uid;
  const d = DEVICES[s.dev];
  $("#picker-device").innerHTML =
    `<span class="icon">${esc(d.icon)}</span> <strong>${esc(d.name)}</strong>
     <span class="needs">${needsHTML(s)}</span>` +
    (d.battery ? `<div class="hint">Battery-powered: chips drawing more than ${CFG.battery_max_power} power drain it.</div>` : "") +
    (s.acc > 0 && d.camera ? `<div class="hint">Shipped with model v${s.acc}: needs more accuracy than older cameras.</div>` : "") +
    (s.chip ? `<div class="hint">Swapping costs the chip + $${CFG.economy.swap_fee} fee.</div>` : "") +
    (!anyChipFits(s) ? `<div class="hint warn">No chip on the market meets these needs. It will stay dark until its contract ends.</div>` : "");

  $("#picker-chips").innerHTML = CFG.chips.map((c) => {
    const price = priceFor(s, c.id);
    const current = s.chip === c.id;
    const outOfStock = S.fx.unavailable.includes(c.id);
    const spiked = S.fx.priceMultiplier[c.id] > 1;
    const disabled = !current && (outOfStock || price > S.budget);
    const priceText = current ? "—" : outOfStock ? "Out of stock" : `$${price}`;
    return `<button class="chip-row ${c.brand === "client" ? "client" : ""}" data-chip="${esc(c.id)}"
              ${disabled ? "disabled" : ""}>
        <span class="chip-name">${esc(c.name)}${current ? " (fitted)" : ""}</span>
        <span class="chip-stats">
          <span>Speed ${bars(c.speed)}</span>
          <span>Accuracy ${bars(c.accuracy)}</span>
          <span>Power draw ${bars(c.power)}</span>
        </span>
        <span class="chip-price ${spiked ? "spiked" : ""}">${priceText}</span>
      </button>`;
  }).join("");
  $("#picker").hidden = false;
  renderHud();
}

function closePicker() {
  S.picking = null;
  $("#picker").hidden = true;
  if (S.running) renderHud();
}

// ---------------------------------------------------------------- end screen

function endGame() {
  S.over = true;
  closePicker();
  S.running = false;
  const w = week();
  const profit = Math.floor(S.budget - CFG.economy.starting_budget);

  $("#end-title").textContent = `Site shut down in week ${w.week}`;
  $("#end-weeks").textContent = w.week - 1;
  $("#end-profit").textContent = `${profit < 0 ? "-" : ""}$${Math.abs(profit).toLocaleString()}`;
  $("#end-seed").textContent = `Site of the day · ${seedLabel()}`;

  const breaks = Object.entries(S.stats.darkEvents).sort((a, b) => b[1] - a[1]);
  $("#end-breaks").innerHTML = breaks
    .map(([r, n]) => `<li>${esc(CFG.reason_labels[r] || r)} × ${n}</li>`).join("");
  if (S.stats.overspend > 0) {
    $("#end-breaks").innerHTML +=
      `<li>Spent on chip power you didn't need: <strong>$${S.stats.overspend.toLocaleString()}</strong></li>`;
  }

  $("#end-lesson").textContent = CFG.client.lesson;
  const cta = $("#end-cta");
  cta.textContent = CFG.client.cta_label;
  cta.href = CFG.client.cta_url;
  $("#share-status").textContent = "";

  // TODO (stretch): "If you'd always picked the fastest chip…" comparison line.
  showScreen("end");
}

// Share a score line. Nothing is collected or sent anywhere by the game itself.
async function share() {
  const text = CFG.client.share_text
    .replace("{week}", week().week)
    .replace("{date}", seedLabel());
  const url = location.origin + location.pathname;
  try {
    if (navigator.share) {
      await navigator.share({ text, url });
    } else {
      await navigator.clipboard.writeText(`${text} ${url}`);
      $("#share-status").textContent = "Copied to clipboard";
    }
  } catch (err) {
    $("#share-status").textContent = text; // fallback: show it so they can copy by hand
  }
}

boot();
