#!/usr/bin/env bash
set -euo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/../lib/base-test.sh"
require_command python3
require_command xdg-mime
python3 "$ROOT/test/lib/desktop-test.py" "$ROOT"
python3 - "$ROOT/noctalia/settings.toml" <<'PY'
import sys, tomllib
with open(sys.argv[1], "rb") as stream:
    data = tomllib.load(stream)
templates = data["theme"]["templates"]["builtin_ids"]
assert "hyprland" in templates and "kitty" in templates and "niri" not in templates
assert data["theme"]["source"] == "builtin"
assert data["theme"]["builtin"] == "Tokyo-Night"
assert data["theme"]["custom_palette"] == "GitHub-Cobalt"
assert data["shell"]["polkit_agent"] is True
screenshot = data["shell"]["screenshot"]
assert screenshot["annotate"] is True
assert screenshot["confirm_region"] is True
assert screenshot["save_to_file"] is False
assert screenshot["skip_annotate_on_copy_save"] is True
PY
pass 'Noctalia 种子配置为 builtin Tokyo-Night、启用 polkit agent、区域截图确认/按需标注且默认不落盘，并移除 niri 模板'
python3 - "$ROOT" <<'PY' || fail '显示档位元数据在 profiles.json / monitors.lua / launcher.luau / desktop-mocks.py 间保持一致'
import json
import re
import sys
from pathlib import Path

root = Path(sys.argv[1])
meta = json.loads((root / "local/lib/mycfg-desktop/profiles.json").read_text(encoding="utf-8"))
profiles = meta["profiles"]
topologies = meta["topologies"]

monitors_lua = (root / "hypr/monitors.lua").read_text(encoding="utf-8")
launcher_luau = (root / "noctalia/plugins/mycfg-desktop/launcher.luau").read_text(encoding="utf-8")
mocks_py = (root / "test/lib/desktop-mocks.py").read_text(encoding="utf-8")

for name, spec in profiles.items():
    short_label = spec["label"]
    notify_label = spec["notify_label"]
    assert f'label = "{notify_label}"' in monitors_lua, f"monitors.lua missing notify_label for {name}"
    assert f'"{short_label}"' in launcher_luau, f"launcher.luau missing short label for {name}"
    assert f'"{name}"' in mocks_py, f"desktop-mocks.py missing profile {name}"

for topo, names in topologies.items():
    expected_lua = ", ".join(f'"{n}"' for n in names)
    assert re.search(rf'\b{re.escape(topo)}\s*=\s*\{{\s*{re.escape(expected_lua)}\s*\}}', monitors_lua), (
        f"monitors.lua topology mismatch for {topo}"
    )
PY
pass '显示档位定义在 profiles.json、monitors.lua、launcher.luau 与测试 mock 间一致'
if command -v noctalia >/dev/null 2>&1; then
  noctalia plugins lint "$ROOT/noctalia/plugins/mycfg-desktop"
  noctalia config validate "$ROOT/noctalia/config.toml"
  noctalia config validate "$ROOT/noctalia/settings.toml"
  pass 'Noctalia 已装版本的插件 lint 和声明式配置验证'
fi
