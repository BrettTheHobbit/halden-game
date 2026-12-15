"""
Balance checker for the Halden "Right Chip, Right Job" prototype.

Reads game_config.json (the same file the browser game reads) and simulates
several player strategies through every week. It then checks that the numbers
teach the intended lesson:

  1. Always picking the fastest chip loses.
  2. Always picking the client's chip (H-Series) is decent but NOT the best,
     so the game isn't a disguised ad.
  3. Balancing all four factors (and planning ahead) wins.
  4. Every chip is the right pick for at least one device.

Usage:  python balance_check.py [path/to/game_config.json]
All numbers are illustrative assumptions for a fictional client.
"""
import json
import sys
from pathlib import Path

CONFIG_PATH = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).with_name("game_config.json")
cfg = json.loads(CONFIG_PATH.read_text())

CHIPS = {c["id"]: c for c in cfg["chips"]}
DEVICES = {d["id"]: d for d in cfg["device_types"]}
ECON = cfg["economy"]
BATTERY_MAX = cfg["battery_max_power"]
CLIENT_CHIP = next(c["id"] for c in cfg["chips"] if c["brand"] == "client")


# ---------- rules (keep in sync with the JS game) ----------

def required_accuracy(dev, constraints, headroom=0):
    bump = 1 if (dev["camera"] and "model_update" in constraints) else 0
    return dev["accuracy"] + bump + headroom


def fails(chip, dev, constraints, headroom=0):
    """Return the reason a chip can't run a device, or None if it fits."""
    if chip["speed"] < dev["speed"]:
        return "too slow"
    if chip["accuracy"] < required_accuracy(dev, constraints, headroom):
        return "misses detections"
    if dev["battery"] and "battery" in constraints and chip["power"] > BATTERY_MAX:
        return "battery dies"
    return None


def fitting_chips(dev, constraints, headroom=0):
    return [c for c in CHIPS.values() if fails(c, dev, constraints, headroom) is None]


# ---------- strategies: given a device + context, return a chip id or None ----------

def always(chip_id):
    def pick(dev, constraints, budget, upcoming):
        return chip_id
    pick.adaptive = False
    return pick


def fastest_that_fits(dev, constraints, budget, upcoming):
    """Speed-anchored player: swaps when things break, but always reaches for the fastest option."""
    options = [c for c in fitting_chips(dev, constraints) if c["cost"] <= budget]
    return max(options, key=lambda c: (c["speed"], c["accuracy"]))["id"] if options else None
fastest_that_fits.adaptive = True


def cheapest_that_fits(dev, constraints, budget, upcoming):
    """Learns as it goes: cheapest chip that works right now; fixes failures afterwards."""
    options = [c for c in fitting_chips(dev, constraints) if c["cost"] <= budget]
    return min(options, key=lambda c: (c["cost"], c["power"]))["id"] if options else None
cheapest_that_fits.adaptive = True


def planner(dev, constraints, budget, upcoming):
    """Second-run player: knows the later constraints are coming and buys headroom once."""
    future = set(constraints) | set(upcoming)
    options = [c for c in fitting_chips(dev, future) if c["cost"] <= budget]
    if not options:  # fall back to what works now
        return cheapest_that_fits(dev, constraints, budget, upcoming)
    return min(options, key=lambda c: (c["cost"], c["power"]))["id"]
planner.adaptive = True


STRATEGIES = {
    "always Titan (fastest)": always("titan"),
    "always Pico (cheapest)": always("pico"),
    f"always {CHIPS[CLIENT_CHIP]['name']}": always(CLIENT_CHIP),
    "fastest that fits (adapts)": fastest_that_fits,
    "cheapest that fits (adapts)": cheapest_that_fits,
    "planner (balances + looks ahead)": planner,
}


# ---------- simulation ----------

def simulate(pick):
    budget = ECON["starting_budget"]
    site = []  # each: {"dev": dev_id, "chip": chip_id or None, "dark_reason": str or None}
    log = []
    game_over_week = None
    all_constraints = [set(w["constraints"]) for w in cfg["weeks"]]

    for i, week in enumerate(cfg["weeks"]):
        cons = set(week["constraints"])
        cap = week.get("power_cap")
        upcoming = set().union(*all_constraints[i + 1:]) if i + 1 < len(all_constraints) else set()
        spent = 0

        # 1. adaptive players fix devices that are broken under this week's rules
        if pick.adaptive:
            for slot in site:
                chip = CHIPS.get(slot["chip"])
                broken = chip is None or fails(chip, DEVICES[slot["dev"]], cons) or slot["dark_reason"] == "power cap"
                if broken:
                    new = pick(DEVICES[slot["dev"]], cons, budget - ECON["swap_fee"], upcoming)
                    if new and new != slot["chip"]:
                        price = CHIPS[new]["cost"] + ECON["swap_fee"]
                        budget -= price; spent += price
                        slot["chip"] = new

        # 2. new arrivals
        for dev_id in week["arrivals"]:
            choice = pick(DEVICES[dev_id], cons, budget, upcoming)
            if choice and CHIPS[choice]["cost"] <= budget:
                budget -= CHIPS[choice]["cost"]; spent += CHIPS[choice]["cost"]
            else:
                choice = None  # couldn't afford: device sits empty
            site.append({"dev": dev_id, "chip": choice, "dark_reason": None})

        # 3. evaluate each device
        for slot in site:
            dev = DEVICES[slot["dev"]]
            chip = CHIPS.get(slot["chip"])
            slot["dark_reason"] = "no chip (budget)" if chip is None else fails(chip, dev, cons)

        # 4. shared power cap on plugged-in devices: trip the hungriest first
        if "power_cap" in cons and cap is not None:
            running_plugged = [s for s in site if s["dark_reason"] is None and not DEVICES[s["dev"]]["battery"]]
            load = sum(CHIPS[s["chip"]]["power"] for s in running_plugged)
            for s in sorted(running_plugged, key=lambda s: -CHIPS[s["chip"]]["power"]):
                if load <= cap:
                    break
                s["dark_reason"] = "power cap"
                load -= CHIPS[s["chip"]]["power"]

        # 5. revenue
        earned = sum(DEVICES[s["dev"]]["weekly_value"] for s in site if s["dark_reason"] is None)
        budget += earned
        dark = [s for s in site if s["dark_reason"]]
        if game_over_week is None and len(dark) >= ECON["max_dark_devices"]:
            game_over_week = week["week"]
        log.append({"week": week["week"], "spent": spent, "earned": earned, "budget": budget,
                    "running": len(site) - len(dark), "dark": len(dark),
                    "reasons": sorted({s["dark_reason"] for s in dark})})

    return {"final_budget": budget, "game_over_week": game_over_week, "log": log,
            "profit": budget - ECON["starting_budget"]}


# ---------- report + checks ----------

def main():
    results = {name: simulate(fn) for name, fn in STRATEGIES.items()}

    print(f"Config: {CONFIG_PATH.name}   start budget ${ECON['starting_budget']}   "
          f"game over at {ECON['max_dark_devices']}+ dark devices\n")
    print(f"{'strategy':36} {'profit':>8} {'game over':>10}   dark devices by week (reasons in final week)")
    for name, r in sorted(results.items(), key=lambda kv: -kv[1]["profit"]):
        darks = " ".join(str(l["dark"]) for l in r["log"])
        over = f"week {r['game_over_week']}" if r["game_over_week"] else "survives"
        print(f"{name:36} {r['profit']:>8} {over:>10}   [{darks}]  {', '.join(r['log'][-1]['reasons'])}")

    # Which chip is the cheapest fit for each device under end-game rules?
    final_cons = set(cfg["weeks"][-1]["constraints"])
    best_for = {}
    print("\nRight chip per device (cheapest that fits under final rules):")
    for d in DEVICES.values():
        fits = fitting_chips(d, final_cons)
        best = min(fits, key=lambda c: c["cost"])["id"] if fits else None
        best_for.setdefault(best, []).append(d["name"])
        print(f"  {d['name']:32} -> {CHIPS[best]['name'] if best else 'NOTHING FITS'}")

    p = {k: v["profit"] for k, v in results.items()}
    always_fast = p["always Titan (fastest)"]
    always_client = p[f"always {CHIPS[CLIENT_CHIP]['name']}"]
    best_adaptive = p["cheapest that fits (adapts)"]
    best = p["planner (balances + looks ahead)"]
    speed_anchored = p["fastest that fits (adapts)"]

    checks = [
        ("Always-fastest is the worst or near-worst strategy",
         always_fast <= sorted(p.values())[1]),
        ("Always-fastest hits game over (too many dark devices)",
         results["always Titan (fastest)"]["game_over_week"] is not None),
        ("Speed-anchored adapting player loses to the balanced one",
         speed_anchored < best_adaptive),
        (f"Always-{CHIPS[CLIENT_CHIP]['name']} is NOT the best (game isn't an ad)",
         always_client < best),
        (f"Always-{CHIPS[CLIENT_CHIP]['name']} trails the planner by >= 15%",
         best > 0 and (best - always_client) / best >= 0.15),
        ("Planning ahead is rewarded (planner > cheapest-that-fits)",
         best > best_adaptive),
        ("Best play survives with zero dark devices at the end",
         results["planner (balances + looks ahead)"]["log"][-1]["dark"] == 0),
        ("Every chip is the right pick for at least one device",
         all(c in best_for for c in CHIPS)),
        ("Client chip is the right pick for the most devices",
         max(best_for, key=lambda k: len(best_for[k])) == CLIENT_CHIP),
    ]
    print("\nChecks:")
    ok = True
    for label, passed in checks:
        ok &= passed
        print(f"  [{'PASS' if passed else 'FAIL'}] {label}")
    print("\nAll checks passed." if ok else "\nSome checks failed: adjust game_config.json and re-run.")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
