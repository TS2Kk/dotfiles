#!/usr/bin/env bash
set -euo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/../lib/base-test.sh"

require_command python3
python3 - "$ROOT" <<'PY' || fail 'Pi 压缩覆盖同步'
import json
from pathlib import Path
import subprocess
import sys
import tempfile

root = Path(sys.argv[1])
cli = root / "tools/pi-compaction.py"

with tempfile.TemporaryDirectory() as tmp:
    agent = Path(tmp)
    settings = agent / "settings.json"
    catalog = agent / "models.json"
    initial = {
        "defaultModel": "custom",
        "enabledModels": ["example/example"],
        "compaction": {"enabled": False, "reserveTokens": 32768, "modelOverrides": {
            "magpie/tuned": {"reserveTokens": 20},
            "openai-codex/gpt-6.2-sol": {"reserveTokens": 200000},
        }},
    }
    target = agent / "settings-target.json"
    target.write_text(json.dumps(initial))
    target.chmod(0o640)
    settings.symlink_to(target.name)

    def load():
        return json.loads(settings.read_text())

    def model(name, window, **fields):
        return {"id": name, "contextWindow": window, **fields}

    def models(*items):
        catalog.write_text(json.dumps({"providers": {"magpie": {"models": items}}}))

    def sync(*args, ok=True):
        result = subprocess.run([str(cli), "--agent-dir", str(agent), *args], capture_output=True, text=True)
        assert (result.returncode == 0) == ok, (result.stdout, result.stderr)
        return result

    models(model("tuned", 500000), model("sol", 500000), model("small", 32768),
           model("unknown", None), model("image", 1000000, type="image"))
    source = catalog.read_bytes()
    preview = sync()
    assert "275,000" in preview.stdout and "magpie/unknown" in preview.stderr
    assert load() == initial
    sync("--apply")
    after = load()
    assert settings.is_symlink() and target.stat().st_mode & 0o777 == 0o640
    assert catalog.read_bytes() == source
    assert after["defaultModel"] == "custom" and after["enabledModels"] == ["example/example"]
    assert after["compaction"]["enabled"] is False and after["compaction"]["reserveTokens"] == 32768
    overrides = after["compaction"]["modelOverrides"]
    assert overrides["magpie/sol"] == {"reserveTokens": 225000, "keepRecentTokens": 60000}
    assert overrides["magpie/small"] == {"reserveTokens": 13107, "keepRecentTokens": 9830}
    assert overrides["magpie/tuned"] == {"reserveTokens": 20}
    assert overrides["openai-codex/gpt-6.2-sol"] == {"reserveTokens": 200000}
    assert "magpie/unknown" not in overrides and "magpie/image" not in overrides
    assert "已是最新" in sync("--apply").stdout

    overrides["magpie/small"]["keepRecentTokens"] = 333
    target.write_text(json.dumps(after))
    models(model("sol", 272000), model("renamed", 1048576))
    sync("--apply")
    updated = load()
    assert updated["compaction"]["modelOverrides"]["magpie/sol"] == {
        "reserveTokens": 108800, "keepRecentTokens": 40000,
    }
    assert updated["mycfgCompactionGenerated"]["magpie/renamed"]["reserveTokens"] == 576717
    assert "magpie/small" not in updated["mycfgCompactionGenerated"]
    assert updated["compaction"]["modelOverrides"]["magpie/small"]["keepRecentTokens"] == 333

    models(model("only", 272000))
    (agent / "settings.json.lock").mkdir()
    sync("--apply", ok=False)
    assert load() == updated
    (agent / "settings.json.lock").rmdir()
    sync("--apply")
    assert "magpie/sol" not in load()["compaction"]["modelOverrides"]
    assert "magpie/small" in load()["compaction"]["modelOverrides"]
    before_invalid = load()
    models(
        model("codex/gpt-6.3-astra", 272000, maxTokens=128000, compat={"supportsOpenAIGrammarTools": True, "supportsStrictMode": True}),
        model("rainyun/deepseek-v4.1-flash-1214", 1048576, compat={"supportsOpenAIGrammarTools": True, "supportsStrictMode": True}),
        model("rainyun/happywan-480p", None, compat={"supportsOpenAIGrammarTools": True, "supportsStrictMode": True}),
        model("auto/deepseek-v4.1-flash-1214", 1048576, compat={"supportsOpenAIGrammarTools": True, "supportsStrictMode": True}),
    )
    astra = "magpie/codex/gpt-6.3-astra"
    preview_migrate = sync()
    assert "479,600" in preview_migrate.stdout and "Rainyun 关闭 supportsOpenAIGrammarTools（2 个模型）" in preview_migrate.stdout
    assert load() == before_invalid
    assert json.loads(catalog.read_text())["providers"]["magpie"]["models"][0]["contextWindow"] == 272000
    assert json.loads(catalog.read_text())["providers"]["magpie"]["models"][1]["compat"]["supportsOpenAIGrammarTools"] is True
    assert not sync("--apply").stderr
    migrated_models = json.loads(catalog.read_text())["providers"]["magpie"]["models"]
    migrated = migrated_models[0]
    assert migrated["contextWindow"] == 872000 and migrated["maxTokens"] == 128000
    assert migrated["compat"] == {"supportsOpenAIGrammarTools": True, "supportsStrictMode": True}
    assert migrated_models[1]["compat"] == {"supportsOpenAIGrammarTools": False, "supportsStrictMode": True}
    assert migrated_models[2]["compat"] == {"supportsOpenAIGrammarTools": False, "supportsStrictMode": True}
    assert migrated_models[3]["compat"] == {"supportsOpenAIGrammarTools": True, "supportsStrictMode": True}
    assert "已是最新" in sync("--apply").stdout
    assert load()["notices"]["compactionCosts"] is True
    sync("--apply", "--model", astra, "--budget", "50", "70000", "--costs", "off", "--summary", "structured")
    sync("--apply")
    assert load()["compaction"]["modelOverrides"][astra] == {"reserveTokens": 436000, "keepRecentTokens": 70000}
    assert not load()["notices"]["compactionCosts"] and load()["mycfgContextSummary"] == "structured"
    assert astra not in load()["mycfgCompactionGenerated"]
    sync("--apply", "--model", astra, "--budget", "90", "500000", ok=False)
    sync("--apply", "--model", astra, "--reset")
    assert load()["mycfgCompactionGenerated"][astra] == {"reserveTokens": 392400, "keepRecentTokens": 60000}
    before_invalid = load()
    models(model("only", None))
    sync("--apply", ok=False)
    assert load() == before_invalid
    assert not (agent / "settings.json.lock").exists()

    settings.unlink()
    catalog.unlink()
    runtime = ("--model", "local/team/model", "--window", "32768")
    sync(*runtime, "--budget", "60", "9000")
    assert not settings.exists()
    sync("--apply", *runtime, "--budget", "60", "9000")
    assert settings.stat().st_mode & 0o777 == 0o600
    saved = load()
    assert saved == {"compaction": {"modelOverrides": {"local/team/model": {
        "reserveTokens": 13107, "keepRecentTokens": 9000}}}}
    sync("--apply", *runtime, "--budget", "60", "9831", ok=False)
    sync("--apply", "--model", astra, "--window", "128000", "--reset", ok=False)
    sync("--apply", "--model", "local/team/model", "--window", "0", "--reset", ok=False)
    assert load() == saved
    sync("--apply", "--model", "local/team/model", "--reset")
    assert "local/team/model" not in load()["compaction"]["modelOverrides"]

seed = json.loads((root / "pi/settings.json").read_text())
for model, reserve in [("magpie/codex/gpt-6.2-sol", 225000), ("magpie/codex/gpt-6.3-astra", 392400)]:
    assert seed["compaction"]["modelOverrides"][model]["reserveTokens"] == reserve
assert all(k.startswith("magpie/") for k in seed["compaction"]["modelOverrides"])
assert all(m.startswith("magpie/") for m in seed["enabledModels"])
seed_models = json.loads((root / "pi/models.json").read_text())["providers"]["magpie"]["models"]
rainyun_seed = [m for m in seed_models if m["id"].startswith("rainyun/")]
assert rainyun_seed and all(m.get("compat", {}).get("supportsOpenAIGrammarTools") is False for m in rainyun_seed)
PY
pass 'Pi 压缩同步：预览、原子合并、模型退役、手动覆盖与原生选模写入'

if [[ -f /usr/lib/node_modules/pi/packages/coding-agent/dist/core/extensions/loader.js ]]; then
  node --input-type=module - "$ROOT" <<'JS' || fail 'Pi 原生选模扩展只写全局默认值'
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadExtensions } from '/usr/lib/node_modules/pi/packages/coding-agent/dist/core/extensions/loader.js';

const root = process.argv[2];
const tmp = mkdtempSync(join(tmpdir(), 'mycfg-remember-model.'));
try {
  const agent = join(tmp, 'agent');
  const project = join(tmp, 'project');
  process.env.PI_CODING_AGENT_DIR = agent;
  mkdirSync(agent);
  mkdirSync(join(project, '.pi'), { recursive: true });
  const settingsPath = join(agent, 'settings.json');
  const projectPath = join(project, '.pi', 'settings.json');
  const global = { defaultProvider: 'global', defaultModel: 'global', enabledModels: ['global/a'] };
  const local = { defaultProvider: 'select', defaultModel: 'pick', enabledModels: ['project/b'] };
  writeFileSync(settingsPath, JSON.stringify(global));
  writeFileSync(projectPath, JSON.stringify(local));
  const result = await loadExtensions([join(root, 'pi/extensions/remember-model.ts')], project);
  assert.deepEqual(result.errors, []);
  const [handler] = result.extensions[0].handlers.get('model_select');
  const select = (source, provider, id) => handler({ source, model: { provider, id } }, { mode: 'tui', cwd: project });
  const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
  await select('restore', 'restore', 'ignore');
  assert.deepEqual(read(settingsPath), global);
  await select('set', 'select', 'pick');
  assert.deepEqual(read(settingsPath), { ...global, defaultProvider: 'select', defaultModel: 'pick' });
  await select('cycle', 'cycle', 'next');
  assert.deepEqual(read(settingsPath), { ...global, defaultProvider: 'cycle', defaultModel: 'next' });
  assert.deepEqual(read(projectPath), local);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
JS
  pass 'Pi 原生选模扩展只写全局默认值'
else
  skip 'Pi 原生选模扩展只写全局默认值' '未安装系统 Pi 包'
fi
