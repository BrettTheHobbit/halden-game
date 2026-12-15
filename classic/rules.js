// Pure game rules: no DOM, no timers, no state.
// These mirror balance_check.py (required_accuracy, fails, the power-cap trip).
// If you change a rule here, change it there too and re-run the checker.
"use strict";

const Rules = (() => {
  // Cameras need +1 accuracy once the model update has happened.
  function requiredAccuracy(device, constraints) {
    const bump = device.camera && constraints.includes("model_update") ? 1 : 0;
    return device.accuracy + bump;
  }

  // Returns a reason code if the chip can't run the device, or null if it fits.
  // Order matters (same as Python): speed, then accuracy, then battery.
  function failReason(chip, device, constraints, batteryMaxPower) {
    if (chip.speed < device.speed) return "too_slow";
    if (chip.accuracy < requiredAccuracy(device, constraints)) return "misses_detections";
    if (device.battery && constraints.includes("battery") && chip.power > batteryMaxPower) {
      return "battery_dies";
    }
    return null;
  }

  // entries: [{ index, power }] for plugged-in devices that are otherwise running.
  // Trips the hungriest devices first until the load is under the cap.
  // Sort is stable, so ties trip in arrival order (same as Python).
  function tripPowerCap(entries, cap) {
    const demand = entries.reduce((sum, e) => sum + e.power, 0);
    let load = demand;
    const tripped = new Set();
    const hungriestFirst = [...entries].sort((a, b) => b.power - a.power);
    for (const e of hungriestFirst) {
      if (load <= cap) break;
      tripped.add(e.index);
      load -= e.power;
    }
    return { tripped, demand, load };
  }

  return { requiredAccuracy, failReason, tripPowerCap };
})();
