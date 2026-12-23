#!/usr/bin/env python3
"""Refresh native Pi compaction overrides from the local Magpie model catalog.

Invoked by `install.sh --apply --pi`; can also be run manually to preview changes.
"""

import argparse
import json
import os
from pathlib import Path
import stat
import sys
import tempfile


GENERATED = "mycfgCompactionGenerated"
PROVIDER = "magpie"


def mapping(value, label):
    if not isinstance(value, dict):
        raise ValueError(f"{label} 必须是 JSON 对象")
    return value


def read_config(path):
    try:
        return mapping(json.loads(path.read_text(encoding="utf-8-sig")), path.name)
    except json.JSONDecodeError as error:
        raise ValueError(f"{path.name} JSON 无效（第 {error.lineno} 行）") from None


def catalog_windows(config):
    providers = mapping(config.get("providers"), "models.json providers")
    magpie = mapping(providers.get(PROVIDER), "models.json providers.magpie")
    models = magpie.get("models")
    if not isinstance(models, list):
        raise ValueError("models.json 缺少 Magpie 模型列表")
    windows = {}
    for row in models:
        model = mapping(row, "Magpie 模型")
        if model.get("type", "chat") != "chat":
            continue
        model_id = model.get("id")
        if not isinstance(model_id, str) or not model_id or not model_id.isprintable():
            raise ValueError("Magpie 聊天模型缺少有效 ID")
        key = f"{PROVIDER}/{model_id}"
        if key in windows:
            raise ValueError(f"Magpie 模型 ID 重复：{key}")
        windows[key] = model.get("contextWindow")
    if not windows:
        raise ValueError("Magpie 聊天模型列表为空，保留已有覆盖")
    return windows


def valid_window(window):
    return type(window) is int and 2 <= window <= 2**53 - 1


def override_for(window):
    # Round 40% of the context window to an integer, leaving ~60% before compaction.
    reserve = (2 * window + 2) // 5
    keep = 20_000
    for minimum, recent in ((1_000_000, 80_000), (500_000, 50_000), (256_000, 40_000)):
        if window >= minimum:
            keep = recent
            break
    return {"reserveTokens": reserve, "keepRecentTokens": min(keep, (window - reserve) // 2)}


def plan(settings, windows):
    compaction = mapping(settings.get("compaction", {}), "settings.json compaction")
    overrides = mapping(compaction.get("modelOverrides", {}), "compaction.modelOverrides").copy()
    previous = mapping(settings.get(GENERATED, {}), GENERATED)
    managed = {
        key: value for key, value in previous.items()
        if key.startswith(f"{PROVIDER}/") and key in overrides and overrides[key] == value
    }
    changes = []
    warnings = []
    for key, window in sorted(windows.items()):
        if not valid_window(window):
            warnings.append(f"{key} 缺少有效 contextWindow，保留已有设置")
            continue
        if key in overrides and key not in managed:
            continue
        target = override_for(window)
        if overrides.get(key) != target:
            changes.append(f"{key}  在超过 {window - target['reserveTokens']:,} tokens 时压缩，保留 {target['keepRecentTokens']:,}")
            overrides[key] = target
        managed[key] = target

    for key in sorted(managed.keys() - windows.keys()):
        changes.append(f"{key}  已离开模型目录，移除自动生成的覆盖")
        del managed[key]
        del overrides[key]

    updated = {**settings, "compaction": {**compaction, "modelOverrides": overrides}, GENERATED: managed}
    return updated, changes, warnings


def write_settings(path, settings):
    # Replace the target atomically while preserving an existing settings symlink and its mode.
    target = path.resolve(strict=True)
    mode = stat.S_IMODE(target.stat().st_mode)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=target.parent,
                                     prefix=f".{target.name}.", delete=False) as staged:
        temporary = Path(staged.name)
        try:
            os.fchmod(staged.fileno(), mode)
            json.dump(settings, staged, ensure_ascii=False, indent=2)
            staged.write("\n")
            staged.flush()
            os.fsync(staged.fileno())
            os.replace(temporary, target)
        finally:
            temporary.unlink(missing_ok=True)


def refresh(agent_dir, apply):
    settings_path = agent_dir / "settings.json"
    lock = settings_path.with_suffix(".json.lock")
    if apply:
        # pi-coding-agent also uses a settings.json.lock directory for settings writes.
        lock.mkdir(mode=0o700)
    try:
        windows = catalog_windows(read_config(agent_dir / "models.json"))
        if not any(map(valid_window, windows.values())):
            raise ValueError("Magpie 目录没有有效的 contextWindow，保留已有覆盖")
        original = read_config(settings_path)
        updated, changes, warnings = plan(original, windows)
        for warning in warnings:
            print(warning, file=sys.stderr)
        for change in changes:
            print(change)
        if original == updated:
            print("Pi 压缩配置已是最新。")
        elif apply:
            write_settings(settings_path, updated)
            print("已更新 Pi 压缩配置。模型目录变化后请重启 Pi，使窗口和阈值一同更新。")
        else:
            print("预览完成。加 --apply 保存 Pi 压缩配置。")
    finally:
        if apply:
            lock.rmdir()


def main():
    parser = argparse.ArgumentParser(description="生成 Pi 约 60% 的上下文压缩覆盖（install.sh --apply --pi 内部使用）")
    parser.add_argument("--apply", action="store_true", help="写入 settings.json，默认只预览")
    parser.add_argument("--agent-dir", type=Path, default=os.environ.get("PI_CODING_AGENT_DIR") or "~/.pi/agent")
    args = parser.parse_args()
    try:
        refresh(args.agent_dir.expanduser().absolute(), args.apply)
    except FileExistsError:
        print("Pi 设置正在写入，请稍后重试。", file=sys.stderr)
        return 1
    except (OSError, ValueError) as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
