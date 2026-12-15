// Pure game rules: no DOM, no timers, no state.
// balance_check.py implements the same functions in Python (same names in snake_case).
// The seeded random generator is identical in both, so a seed gives the SAME weeks,
// modifiers and devices in the browser and in the checker. If you change a rule
// here, change it there too and re-run the checker.
"use strict";

const Rules = (() => {
  // ---------------------------------------------------------------- seeded randomness

  // FNV-1a: turns a seed string (e.g. "2026-12-15") into a 32-bit number.
  function hashSeed(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h >>> 0;
  }

  // mulberry32: small, fast, deterministic random numbers in [0, 1).
  function makeRng(seedNumber) {
    let a = seedNumber >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function weightedPick(rng, items, weightOf) {
    const total = items.reduce((sum, x) => sum + weightOf(x), 0);
    let r = rng() * total;
    for (const x of items) {
      r -= weightOf(x);
      if (r < 0) return x;
    }
    return items[items.length - 1];
  }

  // ---------------------------------------------------------------- the schedule

  // Builds every week of a run from the config and a seed string. The schedule never
  // depends on what the player does, so the same seed always means the same site.
  function buildSchedule(cfg, seed) {
    const rng = makeRng(hashSeed(seed));
    const P = cfg.pacing;
    const M = cfg.modifiers;
    const introCount = cfg.intro_weeks.length;
    const weeks = [];
    let modelLevel = 0;
    let sinceUpdate = 0;

    for (let w = 1; w <= P.schedule_weeks; w++) {
      const seconds = Math.max(P.min_week_seconds, P.first_week_seconds - P.seconds_drop_per_week * (w - 1));
      const intro = cfg.intro_weeks[w - 1];
      if (intro) {
        weeks.push({ week: w, seconds, banner: intro.banner, constraints: intro.constraints,
                     arrivals: intro.arrivals.slice(), modifiers: [], modelLevel });
        continue;
      }

      // 1. modifiers: a model update is forced if there hasn't been one for a while,
      //    and can't come again too soon after the last one.
      const howMany = w >= M.two_per_week_from ? 2 : 1;
      const picked = [];
      sinceUpdate++;
      if (sinceUpdate >= M.model_update_at_least_every) {
        picked.push(M.pool.find((m) => m.id === "model_update"));
      }
      while (picked.length < howMany) {
        const tooSoon = (m) => m.id === "model_update" && sinceUpdate < M.model_update_min_gap;
        const remaining = M.pool.filter((m) => !picked.includes(m) && !tooSoon(m));
        picked.push(weightedPick(rng, remaining, (m) => m.weight));
      }

      // 2. targets for modifiers that hit one chip
      const modifiers = picked.map((m) => {
        const active = { id: m.id };
        if (m.targets_chip) active.chip = cfg.chips[Math.floor(rng() * cfg.chips.length)].id;
        return active;
      });
      if (picked.some((m) => m.id === "model_update")) {
        modelLevel++;
        sinceUpdate = 0;
      }

      // 3. arrivals
      let count = Math.min(P.max_arrivals,
        P.base_arrivals + Math.floor((w - introCount - 1) / P.arrivals_growth_every_weeks));
      count += picked.reduce((sum, m) => sum + (m.extra_arrivals || 0), 0);
      const arrivals = [];
      for (let i = 0; i < count; i++) {
        arrivals.push(weightedPick(rng, cfg.device_types, (d) => d.spawn_weight).id);
      }

      weeks.push({ week: w, seconds, banner: null, constraints: ["battery", "power_cap"],
                   arrivals, modifiers, modelLevel });
    }
    return weeks;
  }

  // What this week's modifiers do: power cap, chips out of stock, price changes.
  function weekEffects(cfg, week) {
    const fx = { cap: cfg.base_power_cap, unavailable: [], priceMultiplier: {} };
    for (const active of week.modifiers) {
      const m = cfg.modifiers.pool.find((p) => p.id === active.id);
      if (m.cap_delta) fx.cap += m.cap_delta;
      if (m.id === "chip_shortage") fx.unavailable.push(active.chip);
      if (m.price_multiplier) fx.priceMultiplier[active.chip] = m.price_multiplier;
    }
    return fx;
  }

  function chipCost(chip, fx) {
    return Math.round(chip.cost * (fx.priceMultiplier[chip.id] || 1));
  }

  // ---------------------------------------------------------------- device rules

  // accBonus is stamped on a device when it arrives: the model level at that time.
  // Devices already on site keep the model they shipped with.
  function requiredAccuracy(device, accBonus) {
    return device.accuracy + (device.camera ? accBonus : 0);
  }

  // Returns a reason code if the chip can't run the device, or null if it fits.
  // Order matters (same as Python): speed, then accuracy, then battery.
  function failReason(chip, device, constraints, batteryMaxPower, accBonus) {
    if (chip.speed < device.speed) return "too_slow";
    if (chip.accuracy < requiredAccuracy(device, accBonus)) return "misses_detections";
    if (device.battery && constraints.includes("battery") && chip.power > batteryMaxPower) {
      return "battery_dies";
    }
    return null;
  }

  // entries: [{ index, power }] for plugged-in devices that are otherwise running.
  // Trips the hungriest devices first until the load is under the cap (stable sort).
  function tripPowerCap(entries, cap) {
    const demand = entries.reduce((sum, e) => sum + e.power, 0);
    let load = demand;
    const tripped = new Set();
    for (const e of [...entries].sort((a, b) => b.power - a.power)) {
      if (load <= cap) break;
      tripped.add(e.index);
      load -= e.power;
    }
    return { tripped, demand, load };
  }

  return { hashSeed, makeRng, buildSchedule, weekEffects, chipCost,
           requiredAccuracy, failReason, tripPowerCap };
})();

if (typeof module !== "undefined") module.exports = Rules; // lets Node load it for cross-checks
