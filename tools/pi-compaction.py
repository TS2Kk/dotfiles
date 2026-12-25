#!/usr/bin/env python3
"""Refresh native Pi compaction overrides from the local Magpie model catalog.

Invoked by `install.sh --apply --pi`; can also be run manually to preview changes.
"""

import argparse
import json
import os
from pathlib import Path
import signal
import stat
import sys
import tempfile


GENERATED = "mycfgCompactionGenerated"
PROVIDER = "magpie"
ASTRA = "magpie/codex/gpt-6.3-astra"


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
        if model_id.startswith("rainyun/happywan") and model.get("contextWindow") is None:
            continue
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
    percent, keep = 60, 20_000
    for minimum, trigger, recent in ((1_000_000, 45, 100_000), (500_000, 55, 60_000),
                                     (256_000, 60, 40_000)):
        if window >= minimum:
            percent, keep = trigger, recent
            break
    return budget(window, percent, keep)


def budget(window, percent, keep):
    reserve = (window * (100 - percent) + 50) // 100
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
            entry = mapping(overrides[key], key)
            reserve = entry.get("reserveTokens", compaction.get("reserveTokens", 16384))
            keep = entry.get("keepRecentTokens", compaction.get("keepRecentTokens", 20000))
            if (type(reserve) is not int or type(keep) is not int or reserve < 0 or keep < 0
                    or keep >= window - reserve or reserve * 10 < window):
                warnings.append(f"{key} 手动阈值异常，请检查 /ctx")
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
    create = not path.exists() and not path.is_symlink()
    target = path if create else path.resolve(strict=True)
    mode = 0o600 if create else stat.S_IMODE(target.stat().st_mode)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=target.parent,
                                     prefix=f".{target.name}.", delete=False) as staged:
        temporary = Path(staged.name)
        try:
            os.fchmod(staged.fileno(), mode)
            json.dump(settings, staged, ensure_ascii=False, indent=2)
            staged.write("\n")
            staged.flush()
            os.fsync(staged.fileno())
            if create:
                os.link(temporary, target)
            else:
                os.replace(temporary, target)
        finally:
            temporary.unlink(missing_ok=True)


def configure(settings, windows, args):
    if args.auto:
        mapping(settings.setdefault("compaction", {}), "compaction")["enabled"] = args.auto == "on"
    if args.costs:
        mapping(settings.setdefault("notices", {}), "notices")["compactionCosts"] = args.costs == "on"
    if args.summary:
        settings["mycfgContextSummary"] = args.summary
    if args.model:
        if args.window is not None and not valid_window(args.window):
            raise ValueError("模型窗口不可用")
        compaction = mapping(settings.get("compaction", {}), "compaction")
        overrides = mapping(compaction.get("modelOverrides", {}), "modelOverrides")
        mapping(settings.get(GENERATED, {}), GENERATED).pop(args.model, None)
        if args.reset:
            overrides.pop(args.model, None)
        else:
            window = windows.get(args.model)
            if not valid_window(window):
                raise ValueError("模型窗口不可用")
            percent, keep = args.budget
            if not 10 <= percent <= 95 or keep < 0 or budget(window, percent, keep)["keepRecentTokens"] != keep:
                raise ValueError("触发比例应为 10–95，保留量不得超过触发点的一半")
            overrides[args.model] = budget(window, percent, keep)
            compaction["modelOverrides"] = overrides
            settings["compaction"] = compaction


def refresh(agent_dir, args):
    apply = args.apply
    settings_path = agent_dir / "settings.json"
    lock = settings_path.with_suffix(".json.lock")
    if apply:
        # pi-coding-agent also uses a settings.json.lock directory for settings writes.
        lock.mkdir(mode=0o700)
    try:
        # Pi's built-in and extension models need not appear in models.json.
        is_non_magpie_reset = bool(args.reset and args.model and not args.model.startswith(f"{PROVIDER}/"))
        if args.window is not None or is_non_magpie_reset or (not args.model and (args.summary or args.auto or args.costs)):
            original = read_config(settings_path) if settings_path.exists() else {}
            settings = json.loads(json.dumps(original))
            configure(settings, {args.model: args.window} if args.model else {}, args)
            if settings == original:
                print("Pi 压缩配置已是最新。")
            elif apply:
                write_settings(settings_path, settings)
                print("已更新 Pi 压缩配置。")
            else:
                print("预览完成。加 --apply 保存 Pi 压缩配置。")
            return
        catalog_path = agent_dir / "models.json"
        snapshot = catalog_path.stat()
        catalog = read_config(catalog_path)
        windows = catalog_windows(catalog)
        migrate_astra = windows.get(ASTRA) == 272_000
        if migrate_astra:
            for row in catalog["providers"][PROVIDER]["models"]:
                if row.get("type", "chat") == "chat" and f"{PROVIDER}/{row['id']}" == ASTRA:
                    row["contextWindow"] = windows[ASTRA] = 872_000
            print("Astra 272,000 → 872,000")
        rainyun_grammar = 0
        for row in catalog["providers"][PROVIDER]["models"]:
            model_id = row.get("id")
            compat = row.get("compat")
            if (isinstance(model_id, str) and model_id.startswith("rainyun/")
                    and isinstance(compat, dict) and compat.get("supportsOpenAIGrammarTools") is True):
                compat["supportsOpenAIGrammarTools"] = False
                rainyun_grammar += 1
        if rainyun_grammar:
            print(f"Rainyun 关闭 supportsOpenAIGrammarTools（{rainyun_grammar} 个模型）")
        catalog_changed = migrate_astra or rainyun_grammar > 0
        if not any(map(valid_window, windows.values())):
            raise ValueError("Magpie 目录没有有效的 contextWindow，保留已有覆盖")
        original = read_config(settings_path)
        settings = json.loads(json.dumps(original))
        mapping(settings.setdefault("notices", {}), "notices").setdefault("compactionCosts", True)
        configure(settings, windows, args)
        updated, changes, warnings = plan(settings, windows)
        for warning in warnings:
            print(warning, file=sys.stderr)
        for change in changes:
            print(change)
        if apply:
            current = catalog_path.stat()
            if (snapshot.st_ino, snapshot.st_mtime_ns) != (current.st_ino, current.st_mtime_ns):
                raise ValueError("模型目录已变化，请重新同步")
            if catalog_changed:
                write_settings(catalog_path, catalog)
        if original == updated and not catalog_changed:
            print("Pi 压缩配置已是最新。")
        elif apply:
            if original != updated:
                write_settings(settings_path, updated)
            print("已更新 Pi 压缩配置。模型目录变化后请重启 Pi，使窗口和阈值一同更新。")
        else:
            print("预览完成。加 --apply 保存 Pi 压缩配置。")
    finally:
        if apply:
            lock.rmdir()


def main():
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    parser = argparse.ArgumentParser(description="生成 Pi 分档上下文压缩覆盖（install.sh --apply --pi 内部使用）")
    parser.add_argument("--apply", action="store_true", help="保存压缩设置并迁移 Astra 旧窗口，默认只预览")
    parser.add_argument("--agent-dir", type=Path, default=os.environ.get("PI_CODING_AGENT_DIR") or "~/.pi/agent")
    parser.add_argument("--auto", choices=("on", "off"))
    parser.add_argument("--costs", choices=("on", "off"))
    parser.add_argument("--summary", metavar="native|structured|provider/model")
    parser.add_argument("--model")
    parser.add_argument("--window", type=int, help="非 Magpie 模型在 Pi 中的实际上下文窗口")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--budget", nargs=2, type=int, metavar=("PERCENT", "KEEP"))
    group.add_argument("--reset", action="store_true")
    args = parser.parse_args()
    if args.summary is not None and args.summary not in ("native", "structured", "deepseek"):
        provider, _, model = args.summary.partition("/")
        if not provider or not model or not args.summary.isprintable() or any(c.isspace() for c in args.summary):
            parser.error("--summary requires native, structured or provider/model")
    if bool(args.model) != bool(args.budget or args.reset):
        parser.error("--model requires --budget or --reset")
    if args.window is not None:
        provider, _, model = (args.model or "").partition("/")
        if not provider or not model or provider == PROVIDER or not args.model.isprintable():
            parser.error("--window requires a non-Magpie --model provider/model")
    try:
        refresh(args.agent_dir.expanduser().absolute(), args)
    except FileExistsError:
        print("Pi 设置正在写入，请稍后重试。", file=sys.stderr)
        return 1
    except (OSError, ValueError) as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
