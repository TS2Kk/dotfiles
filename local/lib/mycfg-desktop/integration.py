import configparser
import os
from pathlib import Path
import re
from shutil import which

from storage import DISPLAY, PORTAL, Problem, diff, paired, read, revision, run, write_if


PORTAL_INTERFACES = (
    "FileChooser",
    "ScreenCast",
    "Screenshot",
    "GlobalShortcuts",
    "Access",
    "Notification",
)
PREFIX = "org.freedesktop.impl.portal."
PORTAL_BUS = "org.freedesktop.portal.Desktop"
PORTAL_PATH = "/org/freedesktop/portal/desktop"
PORTAL_OBJECT_PATH = "/org/freedesktop/portal/desktop"
MIME_TYPES = {
    "application/pdf": "PDF document",
    "image/png": "PNG image",
    "text/plain": "Plain text",
    "text/html": "Web links & HTML",
    "inode/directory": "Folders",
    "x-scheme-handler/mailto": "Email links",
}
MIME_GROUP = {
    "text/html": ("text/html", "x-scheme-handler/http", "x-scheme-handler/https"),
}
MIME_DEFAULT_APPS = {
    "text/html": "google-chrome.desktop",
    "x-scheme-handler/http": "google-chrome.desktop",
    "x-scheme-handler/https": "google-chrome.desktop",
    "inode/directory": "dev.noctalia.luciole.desktop",
    "x-scheme-handler/mailto": "org.mozilla.Thunderbird.desktop",
}


def ini(text):
    parser = configparser.ConfigParser(interpolation=None, delimiters=("=",), default_section="")
    parser.optionxform = str
    parser.read_string(text)
    return parser


def desktop_ini(text):
    # 第三方 .desktop 可能重复普通字段（例如 Chrome 的 StartupWMClass）。
    # 这里只读索引，取最后一个值即可；Portal/MIME 配置仍走上面的严格解析。
    parser = configparser.ConfigParser(interpolation=None, delimiters=("=",), default_section="",
                                       strict=False)
    parser.optionxform = str
    parser.read_string(text)
    return parser


def set_key(text, section, key, value):
    old = ini(text)
    previous = old.get(section, key, fallback=None)
    if previous == value:
        return text
    if previous is not None and "\n" in previous:
        raise Problem(f"{key} has a multi-line value; edit it from a terminal")
    lines = text.splitlines(keepends=True)
    newline = "\r\n" if "\r\n" in text else "\n"
    headers = [(index, match[1]) for index, line in enumerate(lines)
               if (match := re.match(r"^\s*\[([^\]]+)\]", line))]
    start = next((index for index, group in headers if group == section), None)
    if start is None:
        if old.has_section(section):
            raise Problem(f"Cannot locate {section}")
        if lines and not text.endswith("\n"):
            lines[-1] += newline
        lines.extend((f"[{section}]{newline}", f"{key}={value}{newline}"))
    else:
        end = next((index for index, _ in headers if index > start), len(lines))
        pattern = re.compile(rf"^(\s*{re.escape(key)}\s*=\s*)")
        for index in range(start + 1, end):
            if (match := pattern.match(lines[index].rstrip("\r\n"))) is not None:
                ending = newline if lines[index].endswith("\n") else ""
                lines[index] = f"{match[1]}{value}{ending}"
                break
        else:
            index = end
            if previous is not None:
                raise Problem(f"Cannot locate {key} in {section}")
            if not lines[index - 1].endswith("\n"):
                lines[index - 1] += newline
            lines.insert(index, f"{key}={value}{newline}")
    candidate = "".join(lines)
    check = ini(candidate)
    if check.get(section, key) != value:
        raise Problem(f"Cannot safely update {key}")
    for group in old.sections():
        if any(check.get(group, name, fallback=None) != item
               for name, item in old.items(group) if (group, name) != (section, key)):
            raise Problem(f"The change also affected other settings in {group}")
    return candidate


def portal_descriptors():
    root = Path(os.environ.get("XDG_DESKTOP_PORTAL_DIR", "/usr/share/xdg-desktop-portal/portals"))
    descriptors = {}
    errors = []
    for file in sorted(root.glob("*.portal")):
        try:
            descriptor = ini(file.read_text(encoding="utf-8"))
        except (OSError, ValueError, configparser.Error) as error:
            errors.append(f"{file.name}：{error}")
            continue
        bus_name = descriptor.get("portal", "DBusName", fallback="").strip()
        if not bus_name:
            continue
        interfaces = []
        for entry in descriptor.get("portal", "Interfaces", fallback="").split(";"):
            entry = entry.strip()
            if entry.startswith(PREFIX):
                interface = entry[len(PREFIX):]
                if interface in PORTAL_INTERFACES and interface not in interfaces:
                    interfaces.append(interface)
        descriptors[file.stem] = {"bus": bus_name, "interfaces": interfaces}
    return descriptors, errors


def available_portals():
    descriptors, errors = portal_descriptors()
    providers = {interface: [] for interface in PORTAL_INTERFACES}
    for name, descriptor in descriptors.items():
        for interface in descriptor["interfaces"]:
            providers[interface].append(name)
    return providers, errors


def configured_portal(text):
    parsed = ini(text)
    if not parsed.has_section("preferred"):
        raise Problem("hyprland-portals.conf has no [preferred] section")
    return parsed["preferred"]


def portal_bus(*args):
    return run("busctl", "--user", "--no-pager", "--auto-start=no", "--timeout=1s",
               *args, timeout=1.5).stdout.strip()


def portal_runtime():
    def daemon(method, name):
        return portal_bus("call", "org.freedesktop.DBus", "/org/freedesktop/DBus",
                          "org.freedesktop.DBus", method, "s", name)

    result = {"running": None, "requests": None, "sessions": None}
    try:
        present = daemon("NameHasOwner", PORTAL_BUS)
        if present == "b false":
            return result | {"running": False}
        match = re.fullmatch(r's "(:[0-9]+\.[0-9]+)"', daemon("GetNameOwner", PORTAL_BUS))
        if not match:
            return result
        owner = match[1]
        result["running"] = True
        try:
            paths = portal_bus("--list", "tree", owner).splitlines()
            result["requests"] = any(path.startswith(PORTAL_PATH + "/request/") for path in paths)
            result["sessions"] = any(path.startswith(PORTAL_PATH + "/session/") for path in paths)
        except Problem:
            pass
    except (Problem, ValueError):
        pass
    return result


def portal_backend_runtime(descriptors):
    runtime = {}
    for name, descriptor in descriptors.items():
        bus_name = descriptor["bus"]
        entry = {
            "bus": bus_name,
            "running": False,
            "interfaces": [],
            "declared": descriptor["interfaces"],
        }
        try:
            owner = portal_bus("call", "org.freedesktop.DBus", "/org/freedesktop/DBus",
                               "org.freedesktop.DBus", "NameHasOwner", "s", bus_name)
        except (Problem, ValueError) as error:
            entry["error"] = str(error)
            runtime[name] = entry
            continue
        if owner != "b true":
            runtime[name] = entry
            continue
        entry["running"] = True
        try:
            output = portal_bus("introspect", bus_name, PORTAL_OBJECT_PATH)
        except (Problem, ValueError) as error:
            entry["error"] = str(error)
        else:
            interfaces = []
            for line in output.splitlines():
                match = re.match(r"^\s*(\S+)\s+interface\b", line)
                if not match or not match.group(1).startswith(PREFIX):
                    continue
                interface = match.group(1)[len(PREFIX):]
                if interface in PORTAL_INTERFACES and interface not in interfaces:
                    interfaces.append(interface)
            entry["interfaces"] = interfaces
        runtime[name] = entry
    return runtime


def portal_provider_available(name, interface, descriptor, backend_runtime, tools):
    entry = backend_runtime.get(name, {})
    if entry.get("running"):
        exported = interface in entry.get("interfaces", [])
        if name == "hyprland" and interface == "Screenshot":
            return exported and tools["grim"]
        return exported
    if interface not in descriptor["interfaces"]:
        return False
    if name == "hyprland" and interface == "Screenshot":
        return tools["grim"]
    return True


def screenshot_status(chosen, descriptors, backend_runtime, tools):
    configured = chosen.get(PREFIX + "Screenshot", chosen.get("default", ""))
    preference = [item.strip() for item in configured.split(";") if item.strip()]
    backend = next((name for name in preference
                    if name in descriptors and "Screenshot" in descriptors[name]["interfaces"]), None)
    result = {
        "configured": configured,
        "backend": backend,
        "backend_running": False,
        "backend_exports_interface": False,
        "grim": tools["grim"],
        "slurp": tools["slurp"],
        "ready": False,
        "interactive_ready": False,
        "missing": [],
        "reason": "",
    }
    if backend is None:
        result["reason"] = "no configured provider declares org.freedesktop.impl.portal.Screenshot"
        return result
    entry = backend_runtime.get(backend, {})
    running = bool(entry.get("running"))
    exported = bool(running and "Screenshot" in entry.get("interfaces", []))
    result["backend_running"] = running
    result["backend_exports_interface"] = exported
    missing = []
    if backend == "hyprland":
        if not tools["grim"]:
            missing.append("grim")
        if not tools["slurp"]:
            missing.append("slurp")
    result["missing"] = missing
    if backend == "hyprland":
        backend_ok = exported if running else tools["grim"]
        ready = backend_ok and tools["grim"]
        interactive_ready = ready and tools["slurp"]
    else:
        ready = exported if running else True
        interactive_ready = ready
    result["ready"] = ready
    result["interactive_ready"] = interactive_ready
    reasons = []
    if running and not exported:
        reasons.append(f"{backend} is running but does not export org.freedesktop.impl.portal.Screenshot")
        if backend == "hyprland" and tools["grim"]:
            reasons.append("restart xdg-desktop-portal-hyprland to register the Screenshot interface")
    if backend == "hyprland":
        if not tools["grim"]:
            reasons.append("grim is not installed")
        if not tools["slurp"]:
            reasons.append("slurp is not installed")
    if not ready:
        result["reason"] = "; ".join(reasons) or f"{backend} backend is unavailable"
    elif not interactive_ready:
        result["interactive_reason"] = "; ".join(reasons) or "interactive selection is unavailable"
    return result


def portal_status(workspace):
    descriptors, errors = portal_descriptors()
    _, _, current, repo = paired(workspace, PORTAL)
    chosen = configured_portal(current)
    runtime = portal_runtime()
    backend_runtime = portal_backend_runtime(descriptors)
    tools = {"grim": which("grim") is not None, "slurp": which("slurp") is not None}
    interfaces = []
    for interface in PORTAL_INTERFACES:
        installed = [name for name, descriptor in descriptors.items()
                     if interface in descriptor["interfaces"]]
        active = [name for name, entry in backend_runtime.items()
                  if entry.get("running") and interface in entry.get("interfaces", [])]
        available = [name for name, descriptor in descriptors.items()
                     if portal_provider_available(name, interface, descriptor, backend_runtime, tools)]
        interfaces.append({
            "name": interface,
            "configured": chosen.get(PREFIX + interface, ""),
            "installed": installed,
            "available": available,
            "runtime": active,
        })
    return {
        "file": PORTAL,
        "interfaces": interfaces,
        "default": chosen.get("default", ""),
        "synced": current == repo,
        "provider_errors": errors,
        "providers": backend_runtime,
        "screenshot": screenshot_status(chosen, descriptors, backend_runtime, tools),
        **runtime,
    }


def mime_keys(mime):
    return MIME_GROUP.get(mime, (mime,))


def desktop_names():
    return [name for name in os.environ.get("XDG_CURRENT_DESKTOP", "").lower().split(":")
            if re.fullmatch(r"[a-z0-9_-]+", name)]


def mime_locations(workspace):
    location = Path(os.environ.get("XDG_CONFIG_HOME") or workspace.home / ".config")
    scoped = []
    for desktop in desktop_names():
        path = location / f"{desktop}-mimeapps.list"
        if path not in scoped and path.exists():
            scoped.append(path)
    return scoped, location / "mimeapps.list"


def mime_file(workspace):
    scoped, generic = mime_locations(workspace)
    return scoped[0] if scoped else generic


def mime_data_applications(workspace):
    return Path(os.environ.get("XDG_DATA_HOME") or workspace.home / ".local/share") / "applications"


def mime_user_default_files(workspace):
    # 只认用户级配置：XDG_CONFIG_HOME 的当前桌面/通用文件，以及
    # XDG_DATA_HOME/applications 的旧位置。系统目录和 mimeinfo.cache 只是回退。
    scoped, generic = mime_locations(workspace)
    applications = mime_data_applications(workspace)
    files = [*scoped, generic]
    files.extend(applications / f"{desktop}-mimeapps.list" for desktop in desktop_names())
    files.extend((applications / "mimeapps.list", applications / "defaults.list"))
    return list(dict.fromkeys(files))


def application_index(workspace):
    entries = {}
    data = Path(os.environ.get("XDG_DATA_HOME") or workspace.home / ".local/share")
    directories = [data, *(Path(part) for part in
                            (os.environ.get("XDG_DATA_DIRS") or "/usr/local/share:/usr/share").split(":") if part)]
    seen = set()
    for directory in directories:
        applications = directory / "applications"
        for file in sorted(applications.rglob("*.desktop")):
            app_id = str(file.relative_to(applications)).replace("/", "-")
            if app_id in seen or not re.fullmatch(r"[\w.+-]+\.desktop", app_id):
                continue
            seen.add(app_id)
            try:
                metadata = desktop_ini(file.read_text(encoding="utf-8"))["Desktop Entry"]
                if metadata.get("Type") != "Application" or metadata.get("Hidden") == "true":
                    continue
                if metadata.get("TryExec") and not which(metadata["TryExec"]):
                    continue
                entries[app_id] = {
                    "name": metadata.get("Name[zh_CN]", metadata.get("Name", app_id)),
                    "types": set(metadata.get("MimeType", "").split(";")),
                    "exec": " ".join(metadata.get("Exec", "").split()),
                    "no_display": metadata.get("NoDisplay", "").strip().lower() == "true",
                }
            except (OSError, UnicodeError, ValueError, configparser.Error, KeyError):
                continue
    return entries


def mime_apps(workspace, entries=None):
    entries = application_index(workspace) if entries is None else entries
    matches = {}
    for mime in MIME_TYPES:
        wanted = set(mime_keys(mime))
        candidates = [(app, item) for app, item in entries.items() if wanted <= item["types"]]
        # 像 com.google.Chrome.desktop 这样同 Name/Exec 且标了 NoDisplay=true 的 Portal 别名，
        # 在已有对应可见入口时不再重复列进下拉框；独立的 NoDisplay 处理程序（如 Okular）保留。
        visible = {(item["name"], item["exec"]) for _, item in candidates
                   if not item["no_display"] and item["exec"]}
        matches[mime] = {
            app: item["name"]
            for app, item in candidates
            if not (item["no_display"] and item["exec"] and (item["name"], item["exec"]) in visible)
        }
    return matches


def mime_default(mime):
    return run("xdg-mime", "query", "default", mime).stdout.strip()


def mime_status(workspace):
    target = mime_file(workspace)
    text = read(target, missing=True)
    if text is not None:
        ini(text)
    entries = application_index(workspace)
    options = mime_apps(workspace, entries)
    types = []
    for mime, label in MIME_TYPES.items():
        currents = [{"mime": key, "current": mime_default(key)} for key in mime_keys(mime)]
        available = dict(options[mime])
        current = currents[0]["current"]
        if current and current not in available and current in entries:
            available[current] = entries[current]["name"]
        types.append({
            "name": mime, "label": label, "current": current,
            "currents": currents,
            "available": [{"id": app, "label": name} for app, name in available.items()],
        })
    return {"revision": f"{target.name}:{revision(text)}", "file": str(target), "types": types}


def mime_change(workspace, args):
    if args.app not in mime_apps(workspace)[args.mime]:
        raise Problem("This application is not installed or does not declare this file type")
    keys = mime_keys(args.mime)
    with workspace.locked():
        target = mime_file(workspace)
        before = read(target, missing=True)
        if f"{target.name}:{revision(before)}" != args.revision:
            raise Problem("The default-applications file has new changes; refresh")
        currents = {key: mime_default(key) for key in keys}
        if all(current == args.app for current in currents.values()):
            return {"message": "This application is already the default"}
        after = before or ""
        for key in keys:
            existing = ini(after).get("Default Applications", key, fallback="")
            fallbacks = [app for app in dict.fromkeys([*existing.split(";"), currents[key]]) if app and app != args.app]
            after = set_key(after, "Default Applications", key, ";".join([args.app, *fallbacks]) + ";")
        target.parent.mkdir(parents=True, exist_ok=True)
        write_if(target, before, after)
        try:
            for key in keys:
                if mime_default(key) != args.app:
                    raise Problem(f"Another MIME configuration overrides the choice for {key}")
        except (OSError, ValueError, Problem):
            write_if(target, after, before)
            raise
        return {"message": f"Default application verified as {args.app}"}


def mime_explicit_defaults(workspace):
    explicit = {}
    for path in mime_user_default_files(workspace):
        text = read(path, missing=True)
        if text is None:
            continue
        parsed = ini(text)
        if parsed.has_section("Default Applications"):
            for name, value in parsed["Default Applications"].items():
                explicit.setdefault(name.lower(), value)
    return explicit


def mime_reported_default(mime, fallback):
    try:
        return mime_default(mime) or fallback
    except Problem:
        return fallback


def mime_defaults_plan(workspace):
    entries = application_index(workspace)
    target = mime_file(workspace)
    before = read(target, missing=True)
    if before is not None:
        ini(before)
    explicit = mime_explicit_defaults(workspace)
    after = before or ""
    changes, kept, skipped = [], [], []
    for mime, app in MIME_DEFAULT_APPS.items():
        if mime in explicit:
            fallback = next((item.strip() for item in explicit[mime].split(";") if item.strip()), "")
            kept.append({"mime": mime, "app": mime_reported_default(mime, fallback)})
            continue
        candidate = entries.get(app)
        if candidate is None:
            skipped.append({"mime": mime, "app": app, "reason": "candidate not installed"})
            continue
        if mime not in candidate["types"]:
            skipped.append({"mime": mime, "app": app, "reason": f"{app} does not declare {mime}"})
            continue
        after = set_key(after, "Default Applications", mime, app + ";")
        changes.append({"mime": mime, "app": app})
    return target, before, after, changes, kept, skipped


def mime_defaults(workspace, apply=False):
    if not apply:
        target, _, _, changes, kept, skipped = mime_defaults_plan(workspace)
        return {"file": str(target), "changes": changes, "kept": kept, "skipped": skipped, "applied": False}
    with workspace.locked():
        target, before, after, changes, kept, skipped = mime_defaults_plan(workspace)
        if changes:
            target.parent.mkdir(parents=True, exist_ok=True)
            write_if(target, before, after)
            try:
                for change in changes:
                    if mime_default(change["mime"]) != change["app"]:
                        raise Problem(f"Another MIME configuration overrides the default for {change['mime']}")
            except (OSError, ValueError, Problem):
                write_if(target, after, before)
                raise
        return {"file": str(target), "changes": changes, "kept": kept, "skipped": skipped,
                "applied": bool(changes)}


def describe_mime_defaults(result):
    if result["changes"]:
        verb = "applied" if result["applied"] else "to add"
        lines = [f"MIME defaults: {verb} " + "; ".join(f"{item['mime']}={item['app']}"
                                                    for item in result["changes"])]
    else:
        lines = ["MIME defaults: nothing to add"]
    if result["kept"]:
        lines.append("User choices kept: " + ", ".join(item["mime"] for item in result["kept"]))
    for item in result["skipped"]:
        lines.append(f"Skipped {item['mime']}: {item['reason']}")
    return "\n".join(lines)


def maintenance(workspace):
    binding = workspace.binding()
    target = "\n".join(filter(None, (
        f"Target: {binding['repo']}",
        f"Source: {binding['source']}",
        f"Install record: {binding['record']}" if binding["source"].startswith("install record") else None,
        binding["error"],
    )))
    workspace_check = dict(name="Workspace", state="ok" if binding["valid"] else "error", code=0, text=target)
    if not binding["valid"]:
        return {"checks": [workspace_check]}
    checks = [
        ("Sync check", ("tools/check-sync.sh",)),
        ("Packages", ("tool/mycfg-pkgs", "check")),
        ("Migrations", ("tool/mycfg-migrate", "list")),
    ]
    workspace.paths(DISPLAY)
    result = [workspace_check]
    for label, (script, *args) in checks:
        try:
            proc = run(str(workspace.repo / script), *args, check=False, timeout=15)
            code, out, error = proc.returncode, proc.stdout.strip(), proc.stderr.strip()
            state = "ok" if code == 0 and not error else "error"
            if label == "Migrations" and not error:
                if code == 3 and not out:
                    state, out = "ok", "No pending migrations"
                elif code == 0 and out:
                    state = "attention"
            if code == 1 and not error:
                if (label == "Sync check" and re.search(r"^一致 \d+ /(?: 状态漂移 \d+ / 实机额外 \d+ /)? 有差异 \d+ / 实机缺失 \d+$", out, re.M)
                        or label == "Packages" and re.search(r"^包：缺 [1-9]\d*，", out, re.M)):
                    state = "attention"
            if label == "Sync check":
                out = "\n".join(line for line in out.splitlines() if not line.startswith("same "))
            text = "\n".join(filter(None, (out, error)))
            if state == "error" and not text:
                text = f"{script} exited {code}"
            result.append(dict(name=label, state=state, code=code, text=text))
        except Problem as error:
            result.append(dict(name=label, state="error", text=str(error)))
    for name in (DISPLAY, PORTAL):
        try:
            _, _, live, source = paired(workspace, name)
            if live != source:
                result.append(dict(name=name, state="attention", text=diff(live, source, name)))
        except (OSError, ValueError, Problem) as error:
            result.append(dict(name=name, state="error", text=str(error)))
    return {"checks": result}
