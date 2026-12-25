#!/usr/bin/env bash
set -euo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/../lib/base-test.sh"

for cmd in python3 mktemp; do require_command "$cmd"; done

# 1) ctfrun proxy allowlist + upstream parsing + exec_helper bare target resolution
python3 -B - "$ROOT" <<'PY' || fail 'ctfrun 共享库（proxy 白名单、上游解析、exec_helper）测试'
import importlib.util
import os
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

root = Path(sys.argv[1])
lib_dir = root / "local/lib/ctfrun"

def load_mod(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod

proxy = load_mod("ctfrun_proxy", lib_dir / "proxy.py")
helper = load_mod("ctfrun_exec_helper", lib_dir / "exec_helper.py")

assert proxy.upstream_endpoint({"https_proxy": "http://127.0.0.1:9999"}) == ("127.0.0.1", 9999)
assert proxy.upstream_endpoint({}) == ("127.0.0.1", 7897)
assert proxy.parse_connect_target(b"CONNECT libc.rip:443 HTTP/1.1\r\nHost: libc.rip:443") == b"libc.rip:443"
assert proxy.parse_connect_target(b"GET http://evil.test HTTP/1.1") is None

# End-to-end Unix socket proxy test: non-libc.rip CONNECT must return 403 Forbidden
with tempfile.TemporaryDirectory(prefix="ctfrun-test-") as td:
    td_path = Path(td)
    sock_path = td_path / "proxy.sock"
    ready_path = td_path / "ready"
    proc = subprocess.Popen(
        [sys.executable, str(lib_dir / "proxy.py"), str(sock_path), str(ready_path), str(td_path / "cleanup")],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        for _ in range(100):
            if ready_path.exists():
                break
            time.sleep(0.02)
        assert ready_path.exists(), "proxy helper did not become ready"
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as cli:
            cli.settimeout(3)
            cli.connect(str(sock_path))
            cli.sendall(b"CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n")
            resp = cli.recv(4096)
        assert b"403 Forbidden" in resp, f"expected 403, got {resp!r}"
    finally:
        proc.terminate()
        proc.wait(timeout=5)

    # exec_helper bare executable resolution
    old_cwd = os.getcwd()
    try:
        os.chdir(td)
        sample = td_path / "demo"
        sample.write_text("#!/bin/sh\nexit 0\n")
        sample.chmod(0o755)
        assert helper.resolve_bare_target(["demo", "arg1"]) == ["./demo", "arg1"]
        assert helper.resolve_bare_target(["./demo"]) == ["./demo"]
    finally:
        os.chdir(old_cwd)
PY
pass 'ctfrun 共享库（proxy 白名单 403、上游解析、exec_helper）通过'

# 2) mailsend --print-example-config, --dry-run (no decryption), --body - (stdin)
python3 -B - "$ROOT" <<'PY' || fail 'mailsend 离线配置、--dry-run 与 --body - 测试'
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

root = Path(sys.argv[1])
mailsend = str(root / "local/bin/mailsend")

res = subprocess.run([mailsend, "--print-example-config"], capture_output=True, text=True, check=True)
example = json.loads(res.stdout)
assert "accounts" in example and "gmail" in example["accounts"]

with tempfile.TemporaryDirectory(prefix="mailsend-test-") as td:
    cfg = Path(td) / "mailsend.json"
    cfg.write_text(json.dumps({
        "default_account": "gmail",
        "accounts": {
            "gmail": {
                "preset": "gmail",
                "address": "alice@example.test",
                "display": "Alice",
            }
        }
    }), encoding="utf-8")
    env = dict(os.environ)
    env["MAILSEND_CONFIG"] = str(cfg)
    env["HOME"] = td  # ensure no Thunderbird profile or decryptor exists

    r1 = subprocess.run(
        [mailsend, "--to", "bob@example.test", "--subject", "hello", "--body", "inline text", "--dry-run"],
        capture_output=True, text=True, env=env, check=True,
    )
    assert "From: Alice <alice@example.test>" in r1.stdout
    assert "inline text" in r1.stdout

    r2 = subprocess.run(
        [mailsend, "--to", "bob@example.test", "--subject", "stdin-test", "--body", "-", "--dry-run"],
        input="body from stdin\n", capture_output=True, text=True, env=env, check=True,
    )
    assert "body from stdin" in r2.stdout

    env["MAILSEND_CONFIG"] = str(Path(td) / "missing.json")
    r3 = subprocess.run(
        [mailsend, "--to", "bob@example.test", "--subject", "x", "--body", "y", "--dry-run"],
        capture_output=True, text=True, env=env,
    )
    assert r3.returncode != 0 and "missing mailsend config" in r3.stderr
PY
pass 'mailsend 外置配置、--dry-run 免解密与 --body - 读 stdin 通过'

# 3) pi-telegram-daemon: dynamic pi lookup, per-child PI_CODING_AGENT_DIR, symlinks, exit 78 on missing telegram.json
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/home/.pi/agent/extensions/codex-guardian" "$tmp/home/.pi/agent/extensions/dual-memory" "$tmp/home/.pi/agent/extensions/shared"
printf '{}' > "$tmp/home/.pi/agent/auth.json"
printf '{}' > "$tmp/home/.pi/agent/models.json"
printf '// dual\n' > "$tmp/home/.pi/agent/extensions/dual-memory/index.ts"
printf '// sandbox\n' > "$tmp/home/.pi/agent/extensions/codex-sandbox.ts"
cat > "$tmp/bin/pi" <<'STUB'
#!/usr/bin/env bash
printf 'PI_CODING_AGENT_DIR=%s\nARGS=%s\n' "${PI_CODING_AGENT_DIR:-}" "$*" > "$PI_STUB_OUT"
exit 0
STUB
chmod +x "$tmp/bin/pi"

status=0
HOME="$tmp/home" PATH="$tmp/bin:$PATH" "$ROOT/local/bin/pi-telegram-daemon" >/dev/null 2>&1 || status=$?
assert_eq 78 "$status" '缺少 telegram.json 时 pi-telegram-daemon 拒绝启动并返回 78'

printf '{"botToken":"dummy"}\n' > "$tmp/home/.pi/agent/telegram.json"
HOME="$tmp/home" PATH="$tmp/bin:$PATH" PI_STUB_OUT="$tmp/pi.out" "$ROOT/local/bin/pi-telegram-daemon" ||
  fail 'pi-telegram-daemon 启动 stub pi 成功'
grep -q "^PI_CODING_AGENT_DIR=$tmp/home/.pi/telegram$" "$tmp/pi.out" ||
  fail 'pi-telegram-daemon 仅向子进程注入 PI_CODING_AGENT_DIR' "$(cat "$tmp/pi.out")"
grep -q "^ARGS=--agent-dir $tmp/home/.pi/telegram --mode rpc$" "$tmp/pi.out" ||
  fail 'pi-telegram-daemon 正确传递 --agent-dir 与 --mode rpc' "$(cat "$tmp/pi.out")"
[[ -L "$tmp/home/.pi/telegram/extensions/codex-guardian" && -L "$tmp/home/.pi/telegram/extensions/codex-sandbox.ts" && -L "$tmp/home/.pi/telegram/extensions/shared" ]] ||
  fail 'pi-telegram-daemon 建立 codex-guardian、codex-sandbox.ts 与 shared 软链'
pass 'pi-telegram-daemon 环境注入、软链与缺配置保护通过'

# 4) kitty/smart_paste.py core helper logic (stubbing kitty.tui.handler)
python3 -B - "$ROOT" <<'PY' || fail 'kitty/smart_paste.py 核心判定逻辑测试'
import importlib.util
import sys
import tempfile
import types
from pathlib import Path

root = Path(sys.argv[1])
# Stub kittens.tui.handler.result_handler so smart_paste.py can be unit-tested outside Kitty
kittens = types.ModuleType("kittens")
tui = types.ModuleType("kittens.tui")
handler = types.ModuleType("kittens.tui.handler")
handler.result_handler = lambda **kw: (lambda fn: fn)
sys.modules["kittens"] = kittens
sys.modules["kittens.tui"] = tui
sys.modules["kittens.tui.handler"] = handler

spec = importlib.util.spec_from_file_location("smart_paste", root / "kitty/smart_paste.py")
sp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sp)

assert sp._has_image_mime(["text/plain", "image/png"]) is True
assert sp._has_image_mime(["IMAGE/WEBP; charset=binary"]) is True
assert sp._has_image_mime(["text/plain", "text/uri-list"]) is False

assert sp._cmdline_is_pi(["/usr/bin/pi", "--mode", "tui"]) is True
assert sp._cmdline_is_pi(["node", "/usr/lib/node_modules/pi/packages/coding-agent/dist/cli.js"]) is True
assert sp._cmdline_is_pi(["node", "server.js"]) is False
assert sp._cmdline_is_pi([]) is False

assert sp._title_looks_like_pi("π") is True
assert sp._title_looks_like_pi("π - dotfiles") is True
assert sp._title_looks_like_pi("nvim") is False

with tempfile.TemporaryDirectory(prefix="smart-paste-") as td:
    img = Path(td) / "shot.png"
    img.write_bytes(b"\x89PNG\r\n\x1a\n")
    orig_run = sp._run_cmd
    try:
        sp._run_cmd = lambda args, env=None: f"file://{img}\n".encode()
        import os
        old_wl = os.environ.get("WAYLAND_DISPLAY")
        os.environ["WAYLAND_DISPLAY"] = "wayland-1"
        try:
            assert sp._read_clipboard_uri_image_paths(["text/uri-list"]) == [str(img)]
        finally:
            if old_wl is None:
                os.environ.pop("WAYLAND_DISPLAY", None)
            else:
                os.environ["WAYLAND_DISPLAY"] = old_wl
    finally:
        sp._run_cmd = orig_run

sent = []
child = types.SimpleNamespace(foreground_processes=[{'pid': 81, 'cmdline': ['tmux']}])
window = types.SimpleNamespace(child=child, title='', write_to_child=sent.append)
boss = types.SimpleNamespace(window_id_map={1: window}, paste_from_clipboard=lambda: sent.append('native'))
sp._clipboard_mime_types = lambda: ['image/png']
sp._run_cmd = lambda args: b'75\tpi\tpi\t20\n81\tnvim\tnotes\t15\n'
sp.handle_result([], None, 1, boss)
assert sent.pop() == b'\x1b[118;6u'
child.foreground_processes = [{'pid': 15, 'cmdline': ['/usr/bin/nvim']}]
sp.handle_result([], None, 1, boss)
assert sent.pop() == b'\x1b[118;6u'
child.foreground_processes = [{'pid': 75, 'cmdline': ['pi']}]
sp.handle_result([], None, 1, boss)
assert sent.pop() == b'\x16'
child.foreground_processes = [{'pid': 15, 'cmdline': ['nvim']}]
sp._clipboard_mime_types = lambda: ['text/plain']
sp.handle_result([], None, 1, boss)
assert sent == ['native']
PY
pass 'kitty/smart_paste.py 核心 MIME/进程/标题/URI 判定通过'
