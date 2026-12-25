"""Kitty smart paste kitten for Ctrl+Shift+V.

Forward image data requests to the foreground Neovim or Pi session, including
inside tmux. Leave text pastes to Kitty.
"""

from __future__ import annotations

import os
import shlex
import subprocess
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlparse

from kittens.tui.handler import result_handler

IMAGE_EXTENSIONS = frozenset({".png", ".jpg", ".jpeg", ".webp", ".gif"})
CMD_TIMEOUT_S = 0.4


def _run_cmd(args: list[str], env: dict[str, str] | None = None) -> bytes | None:
    try:
        proc = subprocess.run(
            args,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=CMD_TIMEOUT_S,
            check=False,
            env=env,
        )
    except Exception:
        return None
    if proc.returncode != 0:
        return None
    return proc.stdout


def _clipboard_mime_types() -> list[str]:
    if os.environ.get("WAYLAND_DISPLAY") or os.environ.get("XDG_SESSION_TYPE") == "wayland":
        raw = _run_cmd(["wl-paste", "--list-types"])
        if raw is not None:
            return [line.strip().lower() for line in raw.decode("utf-8", "ignore").splitlines() if line.strip()]
    if os.environ.get("DISPLAY"):
        raw = _run_cmd(["xclip", "-selection", "clipboard", "-t", "TARGETS", "-o"])
        if raw is not None:
            return [line.strip().lower() for line in raw.decode("utf-8", "ignore").splitlines() if line.strip()]
    return []


def _has_image_mime(mime_types: list[str]) -> bool:
    for mime in mime_types:
        base = mime.split(";", 1)[0].strip().lower()
        if base.startswith("image/"):
            return True
    return False


def _read_clipboard_uri_image_paths(mime_types: list[str]) -> list[str]:
    if not any(m.split(";", 1)[0].strip().lower() == "text/uri-list" for m in mime_types):
        return []
    raw: bytes | None = None
    if os.environ.get("WAYLAND_DISPLAY") or os.environ.get("XDG_SESSION_TYPE") == "wayland":
        raw = _run_cmd(["wl-paste", "--no-newline", "--type", "text/uri-list"])
    elif os.environ.get("DISPLAY"):
        raw = _run_cmd(["xclip", "-selection", "clipboard", "-t", "text/uri-list", "-o"])
    if not raw:
        return []

    paths: list[str] = []
    for line in raw.decode("utf-8", "ignore").splitlines():
        entry = line.strip()
        if not entry or entry.startswith("#"):
            continue
        parsed = urlparse(entry)
        if parsed.scheme != "file":
            return []
        local_path = unquote(parsed.path)
        if not local_path:
            return []
        p = Path(local_path)
        if p.suffix.lower() not in IMAGE_EXTENSIONS or not p.is_file():
            return []
        paths.append(local_path)
    return paths


def _cmdline_is_pi(cmdline: list[str] | tuple[str, ...]) -> bool:
    if not cmdline:
        return False
    first = os.path.basename(cmdline[0]).lower()
    if first == "pi":
        return True
    if first in {"node", "nodejs", "bun", "env"}:
        for arg in cmdline[1:4]:
            base = os.path.basename(arg).lower()
            if base == "pi":
                return True
            normalized = arg.replace("\\", "/").lower()
            if "/pi/packages/coding-agent/" in normalized or "/pi-coding-agent/" in normalized:
                return True
    return False


def _read_proc_cmdline(pid: int) -> list[str]:
    try:
        raw = Path(f"/proc/{pid}/cmdline").read_bytes()
    except OSError:
        return []
    return [part for part in raw.decode("utf-8", "ignore").split("\0") if part]


def _proc_tree_contains_pi(root_pid: int, max_depth: int = 4) -> bool:
    seen: set[int] = set()
    stack: list[tuple[int, int]] = [(root_pid, 0)]
    while stack:
        pid, depth = stack.pop()
        if pid in seen or depth > max_depth:
            continue
        seen.add(pid)
        if _cmdline_is_pi(_read_proc_cmdline(pid)):
            return True
        if depth == max_depth:
            continue
        task_dir = Path(f"/proc/{pid}/task")
        try:
            for tid_dir in task_dir.iterdir():
                children_file = tid_dir / "children"
                try:
                    children_text = children_file.read_text(encoding="utf-8", errors="ignore")
                except OSError:
                    continue
                for token in children_text.split():
                    if token.isdigit():
                        stack.append((int(token), depth + 1))
        except OSError:
            continue
    return False


def _title_looks_like_pi(title: str) -> bool:
    stripped = title.strip()
    return stripped == "π" or stripped.startswith("π ") or stripped.startswith("π-")


def _tmux_active_app(client_pids: set[int]) -> str | None:
    raw = _run_cmd(
        ["tmux", "list-clients", "-F", "#{client_pid}\t#{pane_current_command}\t#{pane_title}\t#{pane_pid}"]
    )
    if not raw:
        return None

    matched_rows: list[tuple[str, str, int]] = []
    all_rows: list[tuple[str, str, int]] = []
    for line in raw.decode("utf-8", "ignore").splitlines():
        parts = line.split("\t")
        if len(parts) < 4:
            continue
        try:
            c_pid = int(parts[0])
            p_pid = int(parts[3])
        except ValueError:
            continue
        row = (parts[1].strip().lower(), parts[2], p_pid)
        all_rows.append(row)
        if c_pid in client_pids:
            matched_rows.append(row)

    candidates = matched_rows if matched_rows else (all_rows if len(all_rows) == 1 else [])
    for cmd, pane_title, pane_pid in candidates:
        if cmd == "nvim" and matched_rows:
            return "nvim"
        if cmd == "pi" or _title_looks_like_pi(pane_title):
            return "pi"
        if _proc_tree_contains_pi(pane_pid):
            return "pi"
    return None


def _window_app(window: Any) -> str | None:
    title = getattr(window, "title", "") or ""
    child = getattr(window, "child", None)

    fg_procs = getattr(child, "foreground_processes", None) or []
    tmux_pids: set[int] = set()
    has_tmux = False

    for proc in fg_procs:
        cmdline = proc.get("cmdline") if isinstance(proc, dict) else getattr(proc, "cmdline", None)
        pid = proc.get("pid") if isinstance(proc, dict) else getattr(proc, "pid", None)
        if cmdline and os.path.basename(cmdline[0]) == "nvim":
            return "nvim"
        if cmdline and _cmdline_is_pi(cmdline):
            return "pi"
        if cmdline and os.path.basename(cmdline[0]).lower() == "tmux":
            has_tmux = True
            if isinstance(pid, int):
                tmux_pids.add(pid)

    root_pid = getattr(child, "pid", None)
    if isinstance(root_pid, int):
        root_cmdline = _read_proc_cmdline(root_pid)
        if _cmdline_is_pi(root_cmdline):
            return "pi"
        if root_cmdline and os.path.basename(root_cmdline[0]).lower() == "tmux":
            has_tmux = True
            tmux_pids.add(root_pid)

    if has_tmux:
        app = _tmux_active_app(tmux_pids)
        if app:
            return app
    return "pi" if _title_looks_like_pi(title) else None


def main(args: list[str]) -> str:
    return ""


@result_handler(no_ui=True)
def handle_result(args: list[str], answer: str | None, target_window_id: int, boss: Any) -> None:
    window = boss.window_id_map.get(target_window_id) or boss.active_window
    app = _window_app(window) if window is not None else None
    if app == "nvim" and _has_image_mime(_clipboard_mime_types()):
        # CSI-u Ctrl+Shift+V. Never send the image bytes as terminal input.
        window.write_to_child(b"\x1b[118;6u")
        return
    if app == "pi":
        mime_types = _clipboard_mime_types()
        if _has_image_mime(mime_types):
            # Send Ctrl+V (0x16), which passes cleanly through both direct Kitty and tmux
            # and matches Pi's app.clipboard.pasteImage binding.
            window.write_to_child(b"\x16")
            return
        uri_image_paths = _read_clipboard_uri_image_paths(mime_types)
        if uri_image_paths:
            window.paste_text(" ".join(shlex.quote(p) for p in uri_image_paths))
            return

    boss.paste_from_clipboard()
