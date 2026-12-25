#!/usr/bin/env python3
"""In-sandbox entrypoint helper for ctfrun and ctfdbg (bare ./ resolution + TTY pgrp handoff)."""
import os
import shutil
import sys


def resolve_bare_target(args: list[str], mode: str = "run") -> list[str]:
    out = list(args)
    if out and not out[0].startswith("-") and "/" not in out[0] and os.path.isfile(out[0]):
        if mode == "run" and not os.access(out[0], os.X_OK):
            sys.exit(f"✗ {out[0]} 存在但没有执行位 -> chmod +x {out[0]}")
        out[0] = "./" + out[0]
    return out


def claim_tty():
    if os.isatty(0):
        try:
            os.setpgid(0, 0)
            os.tcsetpgrp(0, os.getpgrp())
        except OSError:
            pass


def main():
    if len(sys.argv) < 2 or sys.argv[1] not in ("run", "dbg"):
        sys.exit("usage: exec_helper.py <run|dbg> [args...]")
    mode = sys.argv[1]
    args = resolve_bare_target(sys.argv[2:], mode=mode)

    if mode == "dbg":
        if args and "/" in args[0] and not os.path.exists(args[0]):
            sys.exit(f"✗ 找不到 {args[0]}")
        claim_tty()
        try:
            os.execvp("pwndbg", ["pwndbg"] + args)
        except FileNotFoundError:
            sys.exit("✗ 找不到 pwndbg")
        except OSError as exc:
            sys.exit(f"✗ 启动 pwndbg 失败: {exc}")

    if not args:
        sys.exit("✗ 缺少待执行命令")
    if "/" in args[0]:
        if not os.path.exists(args[0]):
            sys.exit(f"✗ 找不到 {args[0]}")
        if not os.access(args[0], os.X_OK):
            sys.exit(f"✗ {args[0]} 存在但没有执行位 -> chmod +x {args[0]}")
    elif shutil.which(args[0]) is None:
        sys.exit(f"✗ 找不到 {args[0]}: 当前目录没有 ./{args[0]}，PATH 里也没有")

    claim_tty()
    try:
        os.execvp(args[0], args)
    except OSError as exc:
        sys.exit(f"✗ 启动 {args[0]} 失败: {exc}")


if __name__ == "__main__":
    main()
