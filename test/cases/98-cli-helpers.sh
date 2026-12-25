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

    # exec_helper bare executable resolution & directory / dbg mode handling
    old_cwd = os.getcwd()
    try:
        os.chdir(td)
        sample = td_path / "demo"
        sample.write_text("#!/bin/sh\nexit 0\n")
        sample.chmod(0o755)
        assert helper.resolve_bare_target(["demo", "arg1"], mode="run") == ["./demo", "arg1"]
        assert helper.resolve_bare_target(["./demo"], mode="run") == ["./demo"]
        non_exec = td_path / "ro_elf"
        non_exec.write_bytes(b"\x7fELF")
        non_exec.chmod(0o644)
        assert helper.resolve_bare_target(["ro_elf"], mode="dbg") == ["./ro_elf"]
        subdir = td_path / "bash"
        subdir.mkdir()
        assert helper.resolve_bare_target(["bash", "-c", "true"], mode="run") == ["bash", "-c", "true"]
    finally:
        os.chdir(old_cwd)

# Pipelined bytes after CONNECT must be forwarded upstream, not echoed back to the client
import threading
upstream_received = []
with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as up_srv:
    up_srv.bind(("127.0.0.1", 0))
    up_port = up_srv.getsockname()[1]
    up_srv.listen(1)
    def run_up():
        conn, _ = up_srv.accept()
        with conn:
            conn.settimeout(3)
            hdr = b""
            while b"\r\n\r\n" not in hdr:
                hdr += conn.recv(4096)
            conn.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\nUPSTREAM_EXTRA")
            data = conn.recv(4096)
            upstream_received.append(data)
            conn.sendall(b"UP_ACK")
    t = threading.Thread(target=run_up, daemon=True)
    t.start()
    c1, c2 = socket.socketpair()
    t2 = threading.Thread(target=proxy.handle, args=(c2, "127.0.0.1", up_port), daemon=True)
    t2.start()
    with c1:
        c1.settimeout(3)
        c1.sendall(b"CONNECT libc.rip:443 HTTP/1.1\r\nHost: libc.rip:443\r\n\r\nCLIENT_PIPELINE")
        reply = b""
        while b"UP_ACK" not in reply:
            chunk = c1.recv(4096)
            if not chunk:
                break
            reply += chunk
    t.join(timeout=3)
    t2.join(timeout=3)
assert b"CLIENT_PIPELINE" not in reply, f"client pipelined bytes echoed back: {reply!r}"
assert b"UPSTREAM_EXTRA" in reply and b"UP_ACK" in reply, f"missing upstream bytes: {reply!r}"
assert upstream_received == [b"CLIENT_PIPELINE"], f"upstream did not receive pipelined bytes: {upstream_received!r}"
PY
pass 'ctfrun 共享库（proxy 白名单 403、管线字节转发、上游解析、exec_helper）通过'

# 1b) ctfrun common.sh: outside-$HOME adds --private, runuser isolation blacklists XDG_RUNTIME_DIR
bash -euo pipefail -c '
  source "$1/local/lib/ctfrun/common.sh"
  tmp_out=$(mktemp -d)
  trap "rm -rf -- \"$tmp_out\"" EXIT
  cd "$tmp_out"
  CTFRUN_NET_ISOLATE=1
  ctfrun_init_sandbox
  ctfrun_isolate_runuser
  printf "%s\n" "${CTFRUN_JAIL_OPTS[@]}" > "$tmp_out/opts"
  grep -qx -- "--private" "$tmp_out/opts"
  ! grep -qx -- "--private-tmp" "$tmp_out/opts"
  if [[ -e "${XDG_RUNTIME_DIR:-/run/user/$UID}" ]]; then
    grep -qx -- "--blacklist=${XDG_RUNTIME_DIR:-/run/user/$UID}" "$tmp_out/opts"
  fi
' _ "$ROOT" || fail 'ctfrun 沙箱外部目录 --private 与 /run/user 隔离校验'
pass 'ctfrun 沙箱外部目录 --private 与 /run/user 隔离通过'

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
        [mailsend, "--to", "Bob <bob@example.test>", "--subject", "hello", "--body", "inline text", "--dry-run"],
        capture_output=True, text=True, env=env, check=True,
    )
    assert "From: Alice <alice@example.test>" in r1.stdout
    assert "to      : bob@example.test" in r1.stdout
    assert "inline text" in r1.stdout

    r2 = subprocess.run(
        [mailsend, "--to", "bob@example.test", "--subject", "stdin-test", "--body", "-", "--dry-run"],
        input="body from stdin\n", capture_output=True, text=True, env=env, check=True,
    )
    assert "body from stdin" in r2.stdout

    bad_cfg = Path(td) / "bad.json"
    bad_cfg.write_text(json.dumps({
        "accounts": {
            "broken": {
                "host": "smtp.example.test",
                "port": 465,
                "auth": "typo",
                "login_url": "smtp://smtp.example.test",
                "address": "a@example.test",
            }
        }
    }), encoding="utf-8")
    env["MAILSEND_CONFIG"] = str(bad_cfg)
    r_bad = subprocess.run(
        [mailsend, "--to", "bob@example.test", "--subject", "x", "--body", "y", "--dry-run"],
        capture_output=True, text=True, env=env,
    )
    assert r_bad.returncode != 0 and "unsupported auth" in r_bad.stderr

    env["MAILSEND_CONFIG"] = str(Path(td) / "missing.json")
    r3 = subprocess.run(
        [mailsend, "--to", "bob@example.test", "--subject", "x", "--body", "y", "--dry-run"],
        capture_output=True, text=True, env=env,
    )
    assert r3.returncode != 0 and "missing mailsend config" in r3.stderr
PY
pass 'mailsend 外置配置、收件人解析、auth 校验、--dry-run 免解密与 --body - 读 stdin 通过'

# 3) kitty/smart_paste.py core helper logic (stubbing kitty.tui.handler)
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

    pasted = []
    space_img = Path(td) / "Pasted image 20261225.png"
    space_img.write_bytes(b"\x89PNG\r\n\x1a\n")
    w_pi = types.SimpleNamespace(
        child=types.SimpleNamespace(foreground_processes=[{'pid': 75, 'cmdline': ['pi']}]),
        title='',
        write_to_child=pasted.append,
        paste_text=pasted.append,
    )
    b_pi = types.SimpleNamespace(window_id_map={2: w_pi}, paste_from_clipboard=lambda: pasted.append('native'))
    orig_mimes = sp._clipboard_mime_types
    orig_uris = sp._read_clipboard_uri_image_paths
    try:
        sp._clipboard_mime_types = lambda: ['text/uri-list']
        sp._read_clipboard_uri_image_paths = lambda _m: [str(space_img)]
        sp.handle_result([], None, 2, b_pi)
    finally:
        sp._clipboard_mime_types = orig_mimes
        sp._read_clipboard_uri_image_paths = orig_uris
    assert pasted == [f"'{space_img}'"], f"expected shlex-quoted path, got {pasted!r}"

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
