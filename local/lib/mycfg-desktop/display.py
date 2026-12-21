import json
from pathlib import Path

from storage import Problem, run


IPC_TIMEOUT = 2

_PROFILES_META = json.loads((Path(__file__).resolve().parent / "profiles.json").read_text(encoding="utf-8"))
PROFILES = {name: spec["label"] for name, spec in _PROFILES_META["profiles"].items()}
TOPOLOGY_PROFILES = {topo: tuple(names) for topo, names in _PROFILES_META["topologies"].items()}


def connected():
    try:
        raw = json.loads(run("hyprctl", "monitors", "all", "-j", timeout=IPC_TIMEOUT).stdout)
    except ValueError as error:
        raise Problem("Hyprland returned unrecognized monitor data") from error
    if not isinstance(raw, list):
        raise Problem("Hyprland returned unrecognized monitor data")
    outputs = []
    for item in raw:
        if not isinstance(item, dict) or not isinstance(item.get("name"), str) or not item["name"]:
            raise Problem("Hyprland returned an invalid monitor entry")
        try:
            outputs.append({
                "name": item["name"],
                "width": int(item.get("width", 0)),
                "height": int(item.get("height", 0)),
                "refresh": round(float(item.get("refreshRate", 0.0)), 3),
                "scale": round(float(item.get("scale", 1.0)), 6),
                "x": int(item.get("x", 0)),
                "y": int(item.get("y", 0)),
                "vrr": bool(item.get("vrr", False)),
                "disabled": bool(item.get("disabled", False)),
            })
        except (TypeError, ValueError) as error:
            raise Problem(f"Hyprland returned invalid fields for {item['name']}") from error
    outputs.sort(key=lambda entry: entry["name"])
    return outputs


def usable_profiles(outputs):
    present = {item["name"] for item in outputs}
    if "DP-1" in present:
        return TOPOLOGY_PROFILES["dp1"]
    if "DP-2" in present:
        return TOPOLOGY_PROFILES["dp2"]
    if "eDP-1" in present:
        return TOPOLOGY_PROFILES["mobile"]
    return ()


def detect_active(outputs):
    by_name = {item["name"]: item for item in outputs}

    def enabled(name):
        return name in by_name and not by_name[name]["disabled"]

    if "DP-1" in by_name:
        if not enabled("DP-1"):
            return None
        return "docked-dp1-dual" if enabled("eDP-1") else "docked-dp1"
    if "DP-2" in by_name:
        if not enabled("DP-2"):
            return None
        return "docked-dp2" if enabled("eDP-1") else "docked-dp2-external"
    if enabled("eDP-1"):
        return "mobile"
    return None


def active_workspace_layout():
    try:
        raw = json.loads(run("hyprctl", "activeworkspace", "-j", timeout=IPC_TIMEOUT).stdout)
    except (Problem, ValueError):
        return None
    if not isinstance(raw, dict):
        return None
    tiled = raw.get("tiledLayout")
    if not isinstance(tiled, str) or not tiled:
        return None
    return {
        "id": raw.get("id"),
        "name": raw.get("name"),
        "monitor": raw.get("monitor"),
        "layout": tiled,
    }


def format_usable(profile_ids):
    return [{"name": name, "label": PROFILES[name]} for name in profile_ids]


def status(workspace=None):
    outputs = connected()
    active = detect_active(outputs)
    usable = usable_profiles(outputs)
    workspace_info = active_workspace_layout()
    return {
        "outputs": outputs,
        "active": active,
        "active_label": PROFILES.get(active) if active else None,
        "usable": format_usable(usable),
        "layout": workspace_info["layout"] if workspace_info else None,
        "workspace": workspace_info,
    }


def cycle(workspace=None):
    before_outputs = connected()
    usable = usable_profiles(before_outputs)
    if not usable:
        names = ", ".join(item["name"] for item in before_outputs) or "none"
        raise Problem(f"No display profile is usable with the connected outputs ({names})")
    previous = detect_active(before_outputs)
    run("hyprctl", "eval", 'require("monitors").cycle()', timeout=IPC_TIMEOUT)
    after_outputs = connected()
    active = detect_active(after_outputs)
    changed = active != previous
    if changed and active:
        message = f"Switched display profile to {PROFILES.get(active, active)}"
    elif active:
        message = f"Only {PROFILES.get(active, active)} is usable with the connected outputs"
    else:
        message = "Display profile cycled"
    return {
        "previous": previous,
        "active": active,
        "active_label": PROFILES.get(active) if active else None,
        "changed": changed,
        "outputs": after_outputs,
        "usable": format_usable(usable_profiles(after_outputs)),
        "message": message,
    }


def switch(workspace, profile):
    if profile not in PROFILES:
        raise Problem(f"Unknown display profile: {profile}")
    before_outputs = connected()
    usable = usable_profiles(before_outputs)
    if profile not in usable:
        names = ", ".join(item["name"] for item in before_outputs) or "none"
        raise Problem(f"Display profile {profile} is not usable with the connected outputs ({names})")
    previous = detect_active(before_outputs)
    run("hyprctl", "eval", f'require("monitors").apply("{profile}")', timeout=IPC_TIMEOUT)
    after_outputs = connected()
    active = detect_active(after_outputs)
    return {
        "previous": previous,
        "active": active,
        "active_label": PROFILES.get(active) if active else None,
        "changed": active != previous,
        "outputs": after_outputs,
        "usable": format_usable(usable_profiles(after_outputs)),
        "message": f"Switched display profile to {PROFILES[profile]}",
    }
