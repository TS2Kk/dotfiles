import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import tomllib
from unittest.mock import patch

sys.dont_write_bytecode = True
root = Path(sys.argv[1]).resolve()


def passed(description):
    print("ok", description, flush=True)


def desktop_entry(tmp, env):
    start, shortcuts, templates = "bar.default.start", "control_center.shortcuts", "theme.templates.builtin_ids"
    launcher = "desktop"
    old_types = ["wifi", "bluetooth", "mycfg/desktop:caffeine", "nightlight", "notification", "power_profile"]
    initial = {
        start: '[ "sysmon", "ram", "media" ]',
        shortcuts: "[" + ", ".join('{type = "' + key + '"}' for key in old_types) + "]",
        templates: "[ 'alacritty', 'hyprland', 'kitty', 'niri', 'qt' ]",
        "bar.default.center": '["workspaces"]', "bar.default.end": '["clock", "tray"]',
        "bar.external.start": '["network"]', "wallpaper.path": '"fixture.png"',
        "desktop_widgets.widget_order": '["widget-1"]', "plugins.enabled": '["mine/keep", "mycfg/desktop"]',
    }
    state = tmp / "noctalia-runtime.json"
    state.write_text(json.dumps(initial))
    backup = tmp / "entry.json"
    tool = root / "tool/mycfg-noctalia-entry"

    def command(action, path=backup, expected=0):
        result = subprocess.run([tool, action, path], env=env, text=True, capture_output=True, timeout=8)
        assert result.returncode == expected, (result.stdout, result.stderr)

    def read_values():
        return json.loads(state.read_text())

    command("apply")
    updated = read_values()
    before = backup.read_bytes()
    saved = json.loads(before)
    assert set(saved) == {start, shortcuts, templates} and backup.stat().st_mode & 0o777 == 0o600
    assert tomllib.loads("v = " + updated[start])["v"] == [launcher, "sysmon", "ram", "media"]
    assert [item["type"] for item in tomllib.loads("v = " + updated[shortcuts])["v"]] == [
        "wifi", "bluetooth", "caffeine", "nightlight", "notification", "power_profile",
    ]
    expected_templates = ["alacritty", "hyprland", "kitty", "qt"]
    assert tomllib.loads("v = " + updated[templates])["v"] == expected_templates
    assert tomllib.loads("v = " + saved[templates][0])["v"] == ["alacritty", "hyprland", "kitty", "niri", "qt"]
    assert tomllib.loads("v = " + saved[templates][1])["v"] == expected_templates
    assert all(updated[key] == initial[key] for key in initial.keys() - {start, shortcuts, templates})
    command("apply")
    assert read_values() == updated and backup.read_bytes() == before
    passed("部署专用顶栏入口并裁剪 niri 模板可重复执行，迁移旧防休眠项，保留其他设置")

    other_change = {"wallpaper.path": '"new.png"'}
    conflict = updated | {start: '["sysmon", "clock"]'} | other_change
    state.write_text(json.dumps(conflict))
    command("restore", expected=1)
    assert read_values() == conflict
    state.write_text(json.dumps(updated | other_change))
    command("restore")
    command("restore")
    assert read_values() == initial | other_change
    blocked = tmp / "noctalia-blocked-key"
    blocked.write_text(shortcuts)
    command("apply", tmp / "failed-entry.json", expected=1)
    assert read_values() == initial | other_change
    blocked.write_text(templates)
    command("apply", tmp / "failed-templates.json", expected=1)
    assert read_values() == initial | other_change
    blocked.unlink()
    invalid_templates = initial | other_change | {templates: '"not-a-list"'}
    state.write_text(json.dumps(invalid_templates))
    command("apply", tmp / "failed-format.json", expected=1)
    assert read_values() == invalid_templates
    passed("回退只恢复变更项，保留其他改动，目标冲突、后项失败或格式异常时不覆盖并回滚")


def noctalia_post(tmp, home, env):
    start, shortcuts, templates = "bar.default.start", "control_center.shortcuts", "theme.templates.builtin_ids"
    runtime = tmp / "noctalia-runtime.json"
    entry_state = home / ".local/state/my_config/noctalia-entry"
    legacy = {
        start: '[ "sysmon", "ram", "media", "mycfg/desktop:launcher" ]',
        shortcuts: '[{type = "wifi"}, {type = "mycfg/desktop:caffeine"}]',
        templates: "[ 'alacritty', 'hyprland', 'kitty', 'niri', 'qt' ]",
        "idle.behavior.lock-and-suspend.enabled": "true",
        "wallpaper.path": '"gui-choice.png"',
        "plugins.enabled": '["mycfg/desktop"]',
    }
    runtime.write_text(json.dumps(legacy))
    post = [root / "tool/mycfg-post", "--apply"]
    post_env = env | {"GSETTINGS_BACKEND": "keyfile"}

    def run_post(expected):
        result = subprocess.run(post, env=post_env, text=True, capture_output=True, timeout=10)
        assert result.returncode == expected, (result.stdout, result.stderr)
        return result

    run_post(0)
    merged = json.loads(runtime.read_text())
    assert tomllib.loads("v = " + merged[start])["v"] == ["desktop", "sysmon", "ram", "media"]
    assert [item["type"] for item in tomllib.loads("v = " + merged[shortcuts])["v"]] == ["wifi", "caffeine"]
    assert tomllib.loads("v = " + merged[templates])["v"] == ["alacritty", "hyprland", "kitty", "qt"]
    assert merged["idle.behavior.lock-and-suspend.enabled"] == "true"
    assert merged["wallpaper.path"] == legacy["wallpaper.path"] and merged["plugins.enabled"] == legacy["plugins.enabled"]
    backups = sorted(entry_state.glob("entry.*/entry.json"))
    assert len(backups) == 1 and backups[0].stat().st_mode & 0o777 == 0o600
    assert set(json.loads(backups[0].read_text())) == {start, shortcuts, templates}
    passed("收尾按 IPC 定向合并升级入口、快捷项与主题模板，只备份变更项并保留其他运行态选择")

    run_post(0)
    assert json.loads(runtime.read_text()) == merged
    assert sorted(entry_state.glob("entry.*/entry.json")) == backups
    passed("重复收尾不重写运行态，也不新增备份")

    (tmp / "noctalia-offline").touch()
    before = runtime.read_bytes()
    result = run_post(0)
    assert "Noctalia IPC 未运行" in result.stdout and "mycfg-noctalia-entry apply" in result.stdout
    assert runtime.read_bytes() == before
    (tmp / "noctalia-offline").unlink()
    passed("Noctalia IPC 不在时收尾成功，只打印后续步骤且不改运行态")

    runtime.write_text(json.dumps(legacy))
    (tmp / "noctalia-blocked-key").write_text(start)
    result = run_post(1)
    assert "Noctalia 入口合并失败" in result.stderr and "mycfg-noctalia-entry apply" in result.stderr
    assert json.loads(runtime.read_text()) == legacy
    (tmp / "noctalia-blocked-key").unlink()
    passed("入口合并写入失败时保留整份运行态并给出重试命令")


def mime_defaults(tmp, home, env, cli):
    applications = home / ".local/share/applications"
    applications.mkdir(parents=True)

    def desktop(name, types):
        (applications / f"{name}.desktop").write_text(
            f"[Desktop Entry]\nType=Application\nName={name}\nExec=/usr/bin/true\nMimeType={types};\n")

    for name in ("old", "new"):
        desktop(name, "text/plain")
    desktop("partial", "text/html")
    (applications / "duplicate.desktop").write_text(
        "[Desktop Entry]\nType=Application\nName=Duplicate\nExec=/usr/bin/true\n"
        "StartupWMClass=Duplicate\nStartupWMClass=duplicate\n"
        "MimeType=text/html;x-scheme-handler/http;x-scheme-handler/https;\n")
    mime = home / ".config/mimeapps.list"
    mime.write_text("[Default Applications]\ntext/plain=old.desktop;\napplication/zip=other.desktop;\n"
                    "[Added Associations]\ntext/plain=external.desktop;\n")
    m = cli("mime-status")
    cli("mime-set", m["revision"], "text/plain", "new.desktop")
    assert mime.read_text() == ("[Default Applications]\ntext/plain=new.desktop;old.desktop;\n"
                                "application/zip=other.desktop;\n[Added Associations]\ntext/plain=external.desktop;\n")
    status = cli("mime-status")
    plain = next(item for item in status["types"] if item["name"] == "text/plain")
    assert plain["current"] == "new.desktop"
    web = next(item for item in status["types"] if item["name"] == "text/html")
    available = {item["id"] for item in web["available"]}
    assert "partial.desktop" not in available
    assert {"google-chrome.desktop", "firefox.desktop", "duplicate.desktop"} <= available
    passed("真实 xdg-mime 查询验证单类型默认，网页组候选必须声明全部键，重复字段可读")

    mime.write_text("[Default Applications]\nx-scheme-handler/https=firefox.desktop;\n"
                    "application/zip=other.desktop;\n"
                    "[Added Associations]\nx-scheme-handler/https=firefox.desktop;\n")
    snapshot = mime.read_text()
    preview = cli("mime-defaults")
    assert preview["applied"] is False
    assert [item["mime"] for item in preview["changes"]] == [
        "text/html", "x-scheme-handler/http", "inode/directory", "x-scheme-handler/mailto",
    ]
    assert preview["kept"] == [{"mime": "x-scheme-handler/https", "app": "firefox.desktop"}]
    assert mime.read_text() == snapshot
    applied = cli("mime-defaults", "--apply")
    assert applied["applied"] is True
    text = mime.read_text()
    assert "x-scheme-handler/https=firefox.desktop;" in text
    for line in ("text/html=google-chrome.desktop;", "x-scheme-handler/http=google-chrome.desktop;",
                 "inode/directory=dev.noctalia.luciole.desktop;",
                 "x-scheme-handler/mailto=org.mozilla.Thunderbird.desktop;"):
        assert line in text
    assert "application/zip=other.desktop;" in text
    assert "[Added Associations]\nx-scheme-handler/https=firefox.desktop;" in text
    first = mime.read_text()
    again = cli("mime-defaults", "--apply")
    assert again["changes"] == [] and again["applied"] is False and mime.read_text() == first
    status = cli("mime-status")
    web = next(item for item in status["types"] if item["name"] == "text/html")
    assert web["current"] == "google-chrome.desktop"
    assert {item["mime"]: item["current"] for item in web["currents"]} == {
        "text/html": "google-chrome.desktop",
        "x-scheme-handler/http": "google-chrome.desktop",
        "x-scheme-handler/https": "firefox.desktop",
    }
    directory = next(item for item in status["types"] if item["name"] == "inode/directory")
    mail = next(item for item in status["types"] if item["name"] == "x-scheme-handler/mailto")
    assert directory["current"] == "dev.noctalia.luciole.desktop"
    assert mail["current"] == "org.mozilla.Thunderbird.desktop"
    passed("新装只补缺失的 MIME 键，保留用户明确设置与其他组，重复安装无变化")

    data_mime = applications / "mimeapps.list"
    mime.write_text("[Default Applications]\napplication/zip=other.desktop;\n")
    data_mime.write_text("[Default Applications]\nx-scheme-handler/https=firefox.desktop;\n")
    preview = cli("mime-defaults")
    assert preview["kept"] == [{"mime": "x-scheme-handler/https", "app": "firefox.desktop"}]
    assert "x-scheme-handler/https" not in [item["mime"] for item in preview["changes"]]
    data_snapshot = data_mime.read_text()
    applied = cli("mime-defaults", "--apply")
    assert applied["applied"] is True and data_mime.read_text() == data_snapshot
    assert "x-scheme-handler/https=" not in mime.read_text()
    web = next(item for item in cli("mime-status")["types"] if item["name"] == "text/html")
    assert {item["mime"]: item["current"] for item in web["currents"]}["x-scheme-handler/https"] == "firefox.desktop"
    passed("旧 XDG_DATA_HOME 显式默认保留，kept 报告实际 Firefox")
    data_mime.unlink()

    data_scoped = applications / "hyprland-mimeapps.list"
    data_scoped.write_text("[Default Applications]\ntext/html=firefox.desktop;\n")
    mime.write_text("[Default Applications]\napplication/zip=other.desktop;\n")
    preview = cli("mime-defaults")
    assert preview["kept"] == [{"mime": "text/html", "app": "firefox.desktop"}]
    data_scoped_snapshot = data_scoped.read_text()
    applied = cli("mime-defaults", "--apply")
    assert applied["applied"] is True and data_scoped.read_text() == data_scoped_snapshot
    assert "text/html=" not in mime.read_text()
    web = next(item for item in cli("mime-status")["types"] if item["name"] == "text/html")
    assert {item["mime"]: item["current"] for item in web["currents"]}["text/html"] == "firefox.desktop"
    passed("XDG_DATA_HOME 桌面专属显式默认保留")
    data_scoped.unlink()

    legacy = applications / "defaults.list"
    legacy.write_text("[Default Applications]\ntext/html=firefox.desktop;\n")
    mime.write_text("[Default Applications]\napplication/zip=other.desktop;\n")
    preview = cli("mime-defaults")
    assert preview["kept"] == [{"mime": "text/html", "app": "firefox.desktop"}]
    legacy_snapshot = legacy.read_text()
    applied = cli("mime-defaults", "--apply")
    assert applied["applied"] is True and legacy.read_text() == legacy_snapshot
    assert "text/html=" not in mime.read_text()
    web = next(item for item in cli("mime-status")["types"] if item["name"] == "text/html")
    assert {item["mime"]: item["current"] for item in web["currents"]}["text/html"] == "firefox.desktop"
    passed("旧 defaults.list 显式默认保留，不写通用用户配置")
    legacy.unlink()

    m = cli("mime-status")
    web = next(item for item in m["types"] if item["name"] == "text/html")
    mixed = {item["mime"]: item["current"] for item in web["currents"]}
    assert len(set(mixed.values())) > 1
    cli("mime-set", m["revision"], "text/html", "firefox.desktop")
    text = mime.read_text()
    for key in ("text/html", "x-scheme-handler/http", "x-scheme-handler/https"):
        assert f"{key}=firefox.desktop;" in text
    web = next(item for item in cli("mime-status")["types"] if item["name"] == "text/html")
    assert {item["mime"]: item["current"] for item in web["currents"]} == {
        "text/html": "firefox.desktop", "x-scheme-handler/http": "firefox.desktop",
        "x-scheme-handler/https": "firefox.desktop",
    }
    passed("网页组混合时一次选择统一 http/https/HTML，保留完整回退顺序")

    scoped = home / ".config/hyprland-mimeapps.list"
    mime.write_text("[Default Applications]\napplication/zip=other.desktop;\n")
    scoped.write_text("[Default Applications]\ntext/html=firefox.desktop;\n")
    result = cli("mime-defaults", "--apply")
    assert result["file"] == str(scoped)
    text = scoped.read_text()
    assert "text/html=firefox.desktop;" in text
    for line in ("x-scheme-handler/http=google-chrome.desktop;", "x-scheme-handler/https=google-chrome.desktop;",
                 "inode/directory=dev.noctalia.luciole.desktop;",
                 "x-scheme-handler/mailto=org.mozilla.Thunderbird.desktop;"):
        assert line in text
    assert mime.read_text() == "[Default Applications]\napplication/zip=other.desktop;\n"
    assert cli("mime-status")["file"] == str(scoped)
    passed("桌面特定 mimeapps 优先，补齐只写实际读取的文件，通用文件不变")

    # 无图形会话：不猜桌面名，只读写通用文件；专属文件留给对应桌面环境。
    mime.write_text("[Default Applications]\napplication/zip=other.desktop;\n")
    scoped.write_text("[Default Applications]\ntext/html=firefox.desktop;\n")
    desktop_context = env.pop("XDG_CURRENT_DESKTOP")
    try:
        preview = cli("mime-defaults")
        assert preview["file"] == str(mime)
        assert "text/html" in [item["mime"] for item in preview["changes"]]
        assert preview["kept"] == []
        assert "text/html=firefox.desktop;" in scoped.read_text()
        applied = cli("mime-defaults", "--apply")
        assert applied["applied"] is True
        assert "text/html=google-chrome.desktop;" in mime.read_text()
        assert scoped.read_text() == "[Default Applications]\ntext/html=firefox.desktop;\n"
        web = next(item for item in cli("mime-status")["types"] if item["name"] == "text/html")
        assert {item["mime"]: item["current"] for item in web["currents"]}["text/html"] == "google-chrome.desktop"
    finally:
        env["XDG_CURRENT_DESKTOP"] = desktop_context
    web = next(item for item in cli("mime-status")["types"] if item["name"] == "text/html")
    assert {item["mime"]: item["current"] for item in web["currents"]}["text/html"] == "firefox.desktop"
    passed("无 XDG_CURRENT_DESKTOP 时只读写通用 mimeapps.list，专属文件保留")

    scoped.unlink()
    mime.write_text("[Default Applications]\napplication/zip=other.desktop;\n")
    system = tmp / "system/applications"
    system.mkdir(parents=True)
    (system / "mimeapps.list").write_text("[Default Applications]\ntext/html=firefox.desktop;\n")
    env["XDG_DATA_DIRS"] = f"{tmp / 'files'}:{tmp / 'system'}"
    web = next(item for item in cli("mime-status")["types"] if item["name"] == "text/html")
    assert web["current"] == "firefox.desktop"
    result = cli("mime-defaults", "--apply")
    assert {"mime": "text/html", "app": "google-chrome.desktop"} in result["changes"]
    web = next(item for item in cli("mime-status")["types"] if item["name"] == "text/html")
    assert web["current"] == "google-chrome.desktop"
    passed("系统关联只作回退，用户文件补齐 Chrome 后实际默认随之切换")

    fixture_apps = tmp / "files/applications"
    (fixture_apps / "dev.noctalia.luciole.desktop").unlink()
    (fixture_apps / "org.mozilla.Thunderbird.desktop").unlink()
    mime.write_text("[Default Applications]\napplication/zip=other.desktop;\n")
    result = cli("mime-defaults", "--apply")
    skipped = {item["mime"]: item["reason"] for item in result["skipped"]}
    assert "candidate not installed" in skipped["inode/directory"]
    assert "candidate not installed" in skipped["x-scheme-handler/mailto"]
    assert "inode/directory=" not in mime.read_text()
    desktop("dev.noctalia.luciole", "application/zip")
    result = cli("mime-defaults", "--apply")
    skipped = {item["mime"]: item["reason"] for item in result["skipped"]}
    assert "does not declare" in skipped["inode/directory"]
    assert "inode/directory=" not in mime.read_text()
    passed("候选未安装或未声明时跳过对应键，不写占位默认")

    (fixture_apps / "com.google.Chrome.desktop").write_text(
        "[Desktop Entry]\nType=Application\nName=google-chrome.desktop\n"
        "Exec=/usr/bin/true\nNoDisplay=true\n"
        "MimeType=text/html;x-scheme-handler/http;x-scheme-handler/https;\n")
    (fixture_apps / "okularApplication_pdf.desktop").write_text(
        "[Desktop Entry]\nType=Application\nName=Okular\n"
        "Exec=/usr/bin/true %U\nNoDisplay=true\n"
        "MimeType=application/pdf;\n")
    dedup_status = cli("mime-status")
    web_ids = [item["id"] for item in next(t for t in dedup_status["types"] if t["name"] == "text/html")["available"]]
    pdf_ids = [item["id"] for item in next(t for t in dedup_status["types"] if t["name"] == "application/pdf")["available"]]
    assert "google-chrome.desktop" in web_ids and "com.google.Chrome.desktop" not in web_ids
    assert "okularApplication_pdf.desktop" in pdf_ids
    (fixture_apps / "com.google.Chrome.desktop").unlink()
    (fixture_apps / "okularApplication_pdf.desktop").unlink()
    passed("同 Name/Exec 的 NoDisplay 别名去重，独立 NoDisplay 处理程序保留")

    chrome = Path("/usr/share/applications/google-chrome.desktop")
    if chrome.is_file() and shutil.which("xdg-mime"):
        real_home = tmp / "real-home"
        real_env = env | {
            "HOME": str(real_home), "XDG_CONFIG_HOME": str(real_home / ".config"),
            "XDG_DATA_HOME": str(real_home / ".local/share"),
            "XDG_STATE_HOME": str(real_home / ".local/state"),
            "XDG_DATA_DIRS": "/usr/local/share:/usr/share", "XDG_CURRENT_DESKTOP": "Hyprland",
        }
        helper = root / "local/bin/mycfg-desktop"
        preview = subprocess.run([helper, "mime-defaults"], env=real_env, text=True,
                                 capture_output=True, timeout=20)
        assert preview.returncode == 0, (preview.stdout, preview.stderr)
        preview_data = json.loads(preview.stdout)
        web_changes = {item["mime"]: item["app"] for item in preview_data["changes"]}
        for key in ("text/html", "x-scheme-handler/http", "x-scheme-handler/https"):
            assert web_changes.get(key) == "google-chrome.desktop"
        assert preview_data["kept"] == [] and preview_data["skipped"] == []
        assert not (real_home / ".config/mimeapps.list").exists()
        applied = subprocess.run([helper, "mime-defaults", "--apply"], env=real_env, text=True,
                                 capture_output=True, timeout=20)
        assert applied.returncode == 0, (applied.stdout, applied.stderr)
        text = (real_home / ".config/mimeapps.list").read_text()
        for key in ("text/html", "x-scheme-handler/http", "x-scheme-handler/https"):
            assert f"{key}=google-chrome.desktop;" in text
            query = subprocess.run(["xdg-mime", "query", "default", key], env=real_env,
                                   text=True, capture_output=True, timeout=10)
            assert query.returncode == 0 and query.stdout.strip() == "google-chrome.desktop"
        passed("本机真实 Chrome desktop 在空 HOME 预览和 --apply 后网页三项均为 Chrome")
    else:
        print("ok 真实 Chrome desktop 不存在，跳过本机 Chrome 验证 # SKIP")
    assert "google-chrome" in (root / "packages/foreign.txt").read_text().splitlines()


def main(tmp):
    home, repo, bin_dir = (tmp / name for name in ("home", "repo", "bin"))
    for folder in (home, repo, bin_dir, tmp / "run", tmp / "files"):
        folder.mkdir()
    env = {
        "HOME": str(home), "PATH": f"{bin_dir}:/usr/bin:/bin", "XDG_RUNTIME_DIR": str(tmp / "run"),
        "TMPDIR": str(tmp), "XDG_DATA_HOME": str(home / ".local/share"), "XDG_DATA_DIRS": str(tmp / "files"),
        "XDG_CONFIG_HOME": str(home / ".config"), "XDG_STATE_HOME": str(home / ".local/state"),
        "XDG_CURRENT_DESKTOP": "Hyprland", "MYCFG_DESKTOP_FIXTURE": str(tmp), "MYCONFIG_REPO": str(repo),
        "DBUS_SESSION_BUS_ADDRESS": f"unix:path={tmp}/run/no-bus", "WAYLAND_DISPLAY": "fake",
        "HYPRLAND_INSTANCE_SIGNATURE": "fake-hypr",
        "XDG_DESKTOP_PORTAL_DIR": str(tmp / "portals"),
    }
    applications = tmp / "files/applications"
    applications.mkdir()
    for app, types in {
        "google-chrome.desktop": "text/html;x-scheme-handler/http;x-scheme-handler/https;",
        "firefox.desktop": "text/html;x-scheme-handler/http;x-scheme-handler/https;",
        "dev.noctalia.luciole.desktop": "inode/directory;",
        "org.mozilla.Thunderbird.desktop": "x-scheme-handler/mailto;",
    }.items():
        (applications / app).write_text(
            f"[Desktop Entry]\nType=Application\nName={app}\nExec=/usr/bin/true\nMimeType={types}\n")
    for name in ("hyprctl", "busctl", "pacman", "noctalia"):
        script = bin_dir / name
        shutil.copyfile(root / "test/lib/desktop-mocks.py", script)
        script.chmod(0o755)
    plan = subprocess.run([root / "install.sh"], env=env, text=True, capture_output=True, check=True)
    assert "MIME defaults: to add" in plan.stdout
    assert not (home / ".config/mimeapps.list").exists()
    subprocess.run([root / "install.sh", "--apply"], env=env, check=True, stdout=subprocess.DEVNULL)
    seeded = (home / ".config/mimeapps.list").read_text()
    for line in ("text/html=google-chrome.desktop;", "x-scheme-handler/http=google-chrome.desktop;",
                 "x-scheme-handler/https=google-chrome.desktop;", "inode/directory=dev.noctalia.luciole.desktop;",
                 "x-scheme-handler/mailto=org.mozilla.Thunderbird.desktop;"):
        assert line in seeded
    for rel in (
        ".config/hypr/hyprland.lua",
        ".config/hypr/monitors.lua",
        ".config/hypr/rules.lua",
        ".config/hypr/binds.lua",
        ".config/hypr/noctalia.lua",
        ".config/xdg-desktop-portal/hyprland-portals.conf",
    ):
        assert (home / rel).is_file(), f"missing installed {rel}"
    for rel in (
        ".config/systemd/user/kanshi.service",
        ".config/systemd/user/kanshi.service.d/10-not-hyprland.conf",
        ".config/systemd/user/niri-screenshare.service.d/10-mycfg-no-portal-config.conf",
        ".config/niri/config.kdl",
        ".config/kanshi/config",
        ".config/xdg-desktop-portal/niri-portals.conf",
        ".local/bin/screenshot-annotate",
    ):
        retired_path = home / rel
        assert not retired_path.exists() and not retired_path.is_symlink(), f"retired path installed: {rel}"
    destination = home / ".local/share/noctalia/plugins/mycfg-desktop"
    assert (destination / "plugin.toml").read_bytes() == (root / "noctalia/plugins/mycfg-desktop/plugin.toml").read_bytes()
    assert all((destination / script).exists() for script in ("panel.luau", "launcher.luau", "shortcut.luau"))
    assert not (destination / "caffeine.luau").exists()
    plugin = tomllib.loads((destination / "plugin.toml").read_text())
    assert [item["id"] for item in plugin["widget"]] == ["launcher"]
    assert [item["id"] for item in plugin["shortcut"]] == ["open"]
    assert (plugin["panel"][0]["placement"], plugin["panel"][0]["position"]) == ("floating", "center")
    assert "hyprland" in plugin["dependencies"] and "niri-screenshare" not in plugin["dependencies"]
    with (home / ".config/noctalia/config.toml").open("rb") as stream:
        shell_config = tomllib.load(stream)
    assert shell_config["plugins"]["enabled"] == ["mycfg/desktop"]
    assert [item["type"] for item in shell_config["control_center"]["shortcuts"]] == [
        "wifi", "bluetooth", "caffeine", "nightlight", "notification", "power_profile",
    ]
    shell_state = tomllib.loads((home / ".local/state/noctalia/settings.toml").read_text())
    repo_state = tomllib.loads((root / "noctalia/settings.toml").read_text())
    builtin_templates = shell_state["theme"]["templates"]["builtin_ids"]
    assert shell_state["theme"]["source"] == "builtin"
    assert shell_state["theme"]["builtin"] == "Tokyo-Night"
    assert shell_state["theme"]["custom_palette"] == "GitHub-Cobalt"
    assert shell_state["shell"]["polkit_agent"] is True
    assert shell_state["shell"]["screenshot"]["annotate"] is True
    assert shell_state["shell"]["screenshot"]["confirm_region"] is True
    assert shell_state["shell"]["screenshot"]["save_to_file"] is False
    assert shell_state["shell"]["screenshot"]["skip_annotate_on_copy_save"] is True
    assert {"hyprland", "kitty"} <= set(builtin_templates)
    assert "niri" not in builtin_templates and "foot" not in builtin_templates
    assert "niri" not in repo_state["theme"]["templates"]["builtin_ids"]
    assert "bak-keybinds-20260907" not in (home / ".config/noctalia/config.toml").read_text()
    assert shell_state["shell"]["screenshot"]["directory"] == "/home/srk/Pictures/Screenshots"
    assert shell_state["bar"]["default"]["start"] == repo_state["bar"]["default"]["start"]
    assert shell_config["bar"]["default"]["start"] == ["desktop", "sysmon", "ram", "media"]
    assert shell_config["widget"]["desktop"]["type"] == "mycfg/desktop:launcher"
    assert "desktop" in shell_state["bar"]["default"]["start"]
    assert "mycfg/desktop:launcher" not in shell_state["bar"]["default"]["start"]
    assert shell_state["idle"]["behavior"]["lock-and-suspend"]["enabled"] is False
    assert shell_config["idle"]["behavior"]["lock-and-suspend"]["enabled"] is False
    migration = root / "migrations/20261129120000-prune-noctalia-caffeine.sh"
    migrate = ["bash", "-euo", "pipefail", migration]
    migration_env = env | {"MYCONFIG_REPO": str(root)}
    subprocess.run(migrate, env=migration_env, check=True, stdout=subprocess.DEVNULL)
    legacy = destination / "caffeine.luau"
    legacy.write_text("-- 用户修改的脚本\n")
    subprocess.run(migrate, env=migration_env, check=True, stdout=subprocess.DEVNULL)
    assert legacy.read_text() == "-- 用户修改的脚本\n"
    legacy.unlink()
    executable = home / ".local/bin/mycfg-desktop"
    lib_dir = home / ".local/lib/mycfg-desktop"
    assert os.access(executable, os.X_OK) and (lib_dir / "display.py").is_file()
    assert not (lib_dir / "kanshi_config.py").exists() and not (lib_dir / "layout.py").exists()
    passed("正式安装入口在隔离 HOME 安装 Hyprland 配置、插件、可执行命令与精简实现")
    desktop_entry(tmp, env)
    noctalia_post(tmp, home, env)

    monitors_live = home / ".config/hypr/monitors.lua"
    portal = home / ".config/xdg-desktop-portal/hyprland-portals.conf"
    monitors_repo = repo / "hypr/monitors.lua"
    portal_repo = repo / "xdg-desktop-portal/hyprland-portals.conf"
    for file in (monitors_repo, portal_repo):
        file.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(root / file.relative_to(repo), file)
    (repo / "MANIFEST.tsv").write_text(
        "hypr/monitors.lua\t~/.config/hypr/monitors.lua\tuser\tdisplay\n"
        "xdg-desktop-portal/hyprland-portals.conf\t~/.config/xdg-desktop-portal/hyprland-portals.conf\tuser\tportal\n"
    )
    for file in ("tools/check-sync.sh", "tools/lib/manifest.sh", "tool/mycfg-pkgs", "tool/mycfg-migrate"):
        target = repo / file
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(root / file, target)
    (repo / "packages").mkdir()
    (repo / "migrations").mkdir()
    (repo / "packages/official.txt").write_text("example-installed\n")
    base_monitors, base_portal = monitors_live.read_text(), portal.read_text()

    def cli(*args, ok=True):
        result = subprocess.run([executable, *args], env=env, text=True, capture_output=True, timeout=14)
        payload = json.loads(result.stdout)
        assert (result.returncode == 0) == ok and payload["ok"] == ok, (args, payload, result.stderr)
        return payload

    # Verify obsolete subcommands were removed
    for obsolete in ("layout-status", "display-apply", "portal-set", "portal-restore"):
        rejected = subprocess.run([executable, obsolete], env=env, text=True, capture_output=True, timeout=8)
        assert rejected.returncode == 2, (obsolete, rejected.returncode, rejected.stderr)
    passed("已移除废弃的 kanshi/layout/portal-set 子命令")

    # Hyprland-native display tests
    monitors_path = tmp / "monitors.json"
    edp_on = {"name": "eDP-1", "width": 2240, "height": 1400, "refreshRate": 60.002,
              "scale": 1.25, "x": 0, "y": 0, "vrr": True, "disabled": False}
    edp_off = edp_on | {"disabled": True}
    dp1_on = {"name": "DP-1", "width": 2560, "height": 1440, "refreshRate": 200.0,
              "scale": 1.0, "x": 0, "y": 0, "vrr": False, "disabled": False}
    dp2_on = {"name": "DP-2", "width": 2560, "height": 1440, "refreshRate": 200.0,
              "scale": 1.0, "x": 0, "y": 0, "vrr": False, "disabled": False}

    monitors_path.write_text(json.dumps([edp_on]))
    (tmp / "activeworkspace.json").write_text(json.dumps({
        "id": 1, "name": "1", "monitor": "eDP-1", "tiledLayout": "scrolling",
    }))
    initial = cli("display-status")
    assert initial["active"] == "mobile" and initial["active_label"] == "Built-in eDP-1"
    assert [item["name"] for item in initial["usable"]] == ["mobile"]
    assert initial["layout"] == "scrolling" and initial["workspace"]["id"] == 1
    assert initial["outputs"][0]["vrr"] is True and initial["outputs"][0]["disabled"] is False
    cycle_mobile = cli("display-cycle")
    assert cycle_mobile["active"] == "mobile" and cycle_mobile["changed"] is False
    assert "not usable" in cli("display-switch", "docked-dp1", ok=False)["error"]
    assert "Unknown display profile" in cli("display-switch", "nonexistent", ok=False)["error"]
    passed("mobile 拓扑检测、工作区布局读取、单档位 cycle 与非法档位拦截")

    monitors_path.write_text(json.dumps([dp1_on, edp_off]))
    (tmp / "commands").write_text("")
    dp1_status = cli("display-status")
    assert dp1_status["active"] == "docked-dp1"
    assert [item["name"] for item in dp1_status["usable"]] == ["docked-dp1", "docked-dp1-dual"]
    cycled = cli("display-cycle")
    assert (cycled["previous"], cycled["active"], cycled["changed"]) == ("docked-dp1", "docked-dp1-dual", True)
    assert any('eval require("monitors").cycle()' in line for line in (tmp / "commands").read_text().splitlines())
    edp_after = next(item for item in cli("display-status")["outputs"] if item["name"] == "eDP-1")
    assert edp_after["disabled"] is False and edp_after["x"] == 2560
    switched = cli("display-switch", "docked-dp1")
    assert (switched["previous"], switched["active"], switched["changed"]) == ("docked-dp1-dual", "docked-dp1", True)
    assert any('eval require("monitors").apply("docked-dp1")' in line
               for line in (tmp / "commands").read_text().splitlines())
    passed("DP-1 拓扑在 docked-dp1 与 docked-dp1-dual 间通过 hyprctl eval 切换")

    monitors_path.write_text(json.dumps([dp2_on, edp_on | {"x": 2560}]))
    assert cli("display-status")["active"] == "docked-dp2"
    assert cli("display-switch", "docked-dp2-external")["active"] == "docked-dp2-external"
    assert cli("display-cycle")["active"] == "docked-dp2"
    assert "not usable" in cli("display-switch", "docked-dp1", ok=False)["error"]
    passed("DP-2 拓扑在 docked-dp2 与 docked-dp2-external 间切换并拒绝跨拓扑档位")

    (tmp / "activeworkspace-failure").touch()
    degraded = cli("display-status")
    assert degraded["active"] == "docked-dp2" and degraded["layout"] is None and degraded["workspace"] is None
    (tmp / "activeworkspace-failure").unlink()

    monitors_path.write_text(json.dumps([{"name": "HDMI-A-1", "width": 1920, "height": 1080,
                                          "refreshRate": 60.0, "scale": 1.0, "x": 0, "y": 0,
                                          "vrr": False, "disabled": False}]))
    unknown = cli("display-status")
    assert unknown["active"] is None and unknown["usable"] == []
    assert "No display profile" in cli("display-cycle", ok=False)["error"]

    (tmp / "hyprctl-failure").touch()
    cli("display-status", ok=False)
    (tmp / "hyprctl-failure").unlink()
    monitors_path.write_text(json.dumps([edp_on]))
    passed("未知输出、activeworkspace 降级与 hyprctl 失败均按预期处理")

    # Storage write_if race protection (still used by MIME writes)
    sys.path.insert(0, str(root / "local/lib/mycfg-desktop"))
    from storage import Problem, exchange, write_if
    race = tmp / "race"
    race.write_text("original")
    calls = []

    def overlapping_swap(staged, target):
        if not calls:
            target.write_text("other editor")
        calls.append(target)
        return exchange(staged, target)

    with patch("storage.exchange", overlapping_swap):
        try:
            write_if(race, "original", "candidate")
        except Problem:
            assert race.read_text() == "other editor"
        else:
            raise AssertionError("last-moment replacement should report a conflict")
    passed("模拟比较后、交换前的竞态，保留抢先落地的修改")

    # Read-only Hyprland portal inspector tests
    descriptors = tmp / "portals"
    descriptors.mkdir()
    portal_backends = {
        "org.freedesktop.impl.portal.desktop.gtk": [
            "org.freedesktop.impl.portal.FileChooser",
            "org.freedesktop.impl.portal.Access",
            "org.freedesktop.impl.portal.Notification",
        ],
        "org.freedesktop.impl.portal.desktop.luciole": [
            "org.freedesktop.impl.portal.FileChooser",
        ],
        "org.freedesktop.impl.portal.desktop.hyprland": [
            "org.freedesktop.impl.portal.ScreenCast",
            "org.freedesktop.impl.portal.Screenshot",
            "org.freedesktop.impl.portal.GlobalShortcuts",
        ],
    }
    for name, interfaces in {
        "gtk": ("FileChooser", "Access", "Notification"),
        "luciole": ("FileChooser",),
        "hyprland": ("ScreenCast", "Screenshot", "GlobalShortcuts"),
    }.items():
        qualified = ";".join(f"org.freedesktop.impl.portal.{item}" for item in interfaces)
        (descriptors / f"{name}.portal").write_text(
            f"[portal]\nDBusName=org.freedesktop.impl.portal.desktop.{name}\nInterfaces={qualified};\n")
    backend_file = tmp / "portal-backends.json"
    def write_backends(mapping):
        backend_file.write_text(json.dumps(mapping))
    write_backends(portal_backends)
    portal_bin = tmp / "portal-bin"
    portal_bin.mkdir()
    (portal_bin / "python3").symlink_to(sys.executable)
    (portal_bin / "busctl").symlink_to(bin_dir / "busctl")
    def set_tool(name, present):
        path = portal_bin / name
        if present:
            path.write_text("#!/bin/sh\nexit 0\n")
            path.chmod(0o755)
        else:
            path.unlink(missing_ok=True)
    set_tool("grim", True)
    set_tool("slurp", True)
    default_path = env["PATH"]
    env["PATH"] = str(portal_bin)
    p = cli("portal-status")
    assert p["file"] == "xdg-desktop-portal/hyprland-portals.conf"
    assert p["default"] == "hyprland;gtk;" and p["synced"] is True
    assert p["running"] is True and p["requests"] is True and p["sessions"] is True
    by_iface = {item["name"]: item for item in p["interfaces"]}
    assert by_iface["FileChooser"]["configured"] == "luciole;gtk;"
    assert by_iface["FileChooser"]["installed"] == ["gtk", "luciole"]
    assert by_iface["FileChooser"]["available"] == ["gtk", "luciole"]
    assert by_iface["FileChooser"]["runtime"] == ["gtk", "luciole"]
    assert by_iface["ScreenCast"]["configured"] == "hyprland;"
    assert by_iface["ScreenCast"]["available"] == ["hyprland"]
    assert by_iface["ScreenCast"]["runtime"] == ["hyprland"]
    assert by_iface["Screenshot"]["configured"] == "hyprland;"
    assert by_iface["Screenshot"]["installed"] == ["hyprland"]
    assert by_iface["Screenshot"]["available"] == ["hyprland"]
    assert by_iface["Screenshot"]["runtime"] == ["hyprland"]
    assert p["providers"]["hyprland"]["running"] is True
    assert "Screenshot" in p["providers"]["hyprland"]["interfaces"]
    assert p["screenshot"]["backend"] == "hyprland"
    assert p["screenshot"]["backend_running"] is True
    assert p["screenshot"]["backend_exports_interface"] is True
    assert p["screenshot"]["grim"] is True and p["screenshot"]["slurp"] is True
    assert p["screenshot"]["missing"] == []
    assert p["screenshot"]["ready"] is True and p["screenshot"]["interactive_ready"] is True
    assert by_iface["GlobalShortcuts"]["configured"] == "hyprland;"
    assert by_iface["Access"]["configured"] == "gtk;"
    assert by_iface["Notification"]["configured"] == "gtk;"
    passed("运行时 D-Bus introspection 与 grim/slurp 探测确认 Portal Screenshot 可用")

    without_screenshot = dict(portal_backends)
    without_screenshot["org.freedesktop.impl.portal.desktop.hyprland"] = [
        "org.freedesktop.impl.portal.ScreenCast",
        "org.freedesktop.impl.portal.GlobalShortcuts",
    ]
    write_backends(without_screenshot)
    p = cli("portal-status")
    screenshot = next(item for item in p["interfaces"] if item["name"] == "Screenshot")
    assert screenshot["installed"] == ["hyprland"]
    assert screenshot["available"] == [] and screenshot["runtime"] == []
    assert p["screenshot"]["backend_running"] is True
    assert p["screenshot"]["backend_exports_interface"] is False
    assert p["screenshot"]["ready"] is False
    assert "does not export org.freedesktop.impl.portal.Screenshot" in p["screenshot"]["reason"]
    passed("运行中的后端未导出 Screenshot 时覆盖静态 .portal 误报")

    write_backends(portal_backends)
    set_tool("grim", False)
    set_tool("slurp", False)
    p = cli("portal-status")
    screenshot = next(item for item in p["interfaces"] if item["name"] == "Screenshot")
    assert screenshot["available"] == [] and screenshot["runtime"] == ["hyprland"]
    assert p["screenshot"]["grim"] is False and p["screenshot"]["slurp"] is False
    assert p["screenshot"]["missing"] == ["grim", "slurp"]
    assert p["screenshot"]["ready"] is False and p["screenshot"]["interactive_ready"] is False
    assert "grim is not installed" in p["screenshot"]["reason"]
    passed("grim/slurp 缺失时 Screenshot 不可用并报告缺失依赖")

    inactive = {key: value for key, value in portal_backends.items()
                if key != "org.freedesktop.impl.portal.desktop.hyprland"}
    write_backends(inactive)
    set_tool("grim", True)
    p = cli("portal-status")
    screenshot = next(item for item in p["interfaces"] if item["name"] == "Screenshot")
    assert screenshot["available"] == ["hyprland"] and screenshot["runtime"] == []
    assert p["screenshot"]["backend_running"] is False
    assert p["screenshot"]["ready"] is True and p["screenshot"]["interactive_ready"] is False
    assert p["screenshot"]["missing"] == ["slurp"]
    assert "slurp" in p["screenshot"]["interactive_reason"]
    set_tool("grim", False)
    p = cli("portal-status")
    screenshot = next(item for item in p["interfaces"] if item["name"] == "Screenshot")
    assert screenshot["available"] == [] and p["screenshot"]["ready"] is False
    passed("未运行的 activatable 后端回退静态声明，hyprland 缺 grim 仍判定不可用")

    write_backends(portal_backends)
    set_tool("grim", True)
    set_tool("slurp", True)
    (tmp / "portal-stopped").touch()
    stopped = cli("portal-status")
    assert stopped["running"] is False and stopped["requests"] is None and stopped["sessions"] is None
    (tmp / "portal-stopped").unlink()
    env["PATH"] = default_path

    portal.write_text(base_portal + "# drift\n")
    assert cli("portal-status")["synced"] is False
    portal.write_text("[other]\nfoo=bar\n")
    assert "[preferred]" in cli("portal-status", ok=False)["error"]
    portal.write_text(base_portal)
    passed("只读 Hyprland Portal 检查覆盖路由、运行时接口探测、运行状态与漂移校验")

    # Full MIME tests (preserved intact for install.sh)
    mime_defaults(tmp, home, env, cli)

    # Maintenance checks
    checks = {check["name"]: check for check in cli("maintenance")["checks"]}
    assert checks["Workspace"]["state"] == "ok" and str(repo) in checks["Workspace"]["text"]
    assert all(check["state"] == "ok" for check in checks.values())
    (repo / "packages/official.txt").write_text("example-missing\n")
    (repo / "migrations/001-example.sh").write_text("exit 99\n")
    monitors_live.write_text(base_monitors + "-- drift\n")
    portal.write_text(base_portal + "# drift\n")
    checks = {check["name"]: check for check in cli("maintenance")["checks"]}
    assert checks["Workspace"]["state"] == "ok"
    assert all(checks[name]["state"] == "attention" for name in (
        "Sync check", "Packages", "Migrations", "hypr/monitors.lua", "xdg-desktop-portal/hyprland-portals.conf"))
    assert "example-missing" in checks["Packages"]["text"] and "001-example.sh" in checks["Migrations"]["text"]
    assert "+-- drift" in checks["hypr/monitors.lua"]["text"]
    assert "+# drift" in checks["xdg-desktop-portal/hyprland-portals.conf"]["text"]
    (tmp / "pacman-failure").touch()
    assert {check["name"]: check for check in cli("maintenance")["checks"]}["Packages"]["state"] == "error"
    passed("维护复用既有检查，区分缺包、Hyprland 配置漂移、待迁移和工具错误")


with tempfile.TemporaryDirectory(prefix="mycfg-desktop-test.") as directory:
    main(Path(directory))
