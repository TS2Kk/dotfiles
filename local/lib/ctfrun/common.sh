# Shared firejail setup for ctfrun and ctfdbg.
# Sourced by local/bin/ctfrun and local/bin/ctfdbg.

ctfrun_parse_opts() {
  CTFRUN_NET_ISOLATE=1
  CTFRUN_SHIFT=0
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -n|--net)
        CTFRUN_NET_ISOLATE=0
        CTFRUN_SHIFT=$((CTFRUN_SHIFT + 1))
        shift
        ;;
      --no-net)
        CTFRUN_NET_ISOLATE=1
        CTFRUN_SHIFT=$((CTFRUN_SHIFT + 1))
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        break
        ;;
    esac
  done
}

ctfrun_init_sandbox() {
  CTFRUN_SANDBOX_PWD="$(pwd -P)"
  case "$CTFRUN_SANDBOX_PWD" in
    "$HOME"|"/")
      echo "✗ 不要在 $CTFRUN_SANDBOX_PWD 里跑: 白名单=当前目录, 在这里跑样本能看到整个家目录。" >&2
      echo "  请先 cd 到专门的样本目录(例如 ~/samples/bin/<题目>)。" >&2
      return 1
      ;;
    /tmp|/var/tmp|/dev/shm)
      echo "⚠ 当前目录是世界可写的共享目录, 任何人都能往里放文件。" >&2
      ;;
  esac

  # 按实际目录生成稳定名称，网络模式分开，避免默认断网时误入联网沙箱。
  local sandbox_key
  sandbox_key="$(printf '%s' "$CTFRUN_SANDBOX_PWD" | sha256sum)"
  CTFRUN_SANDBOX_NAME="ctf-${UID}-${CTFRUN_NET_ISOLATE}-${sandbox_key:0:24}"

  CTFRUN_JAIL_OPTS=(
    --whitelist="$CTFRUN_SANDBOX_PWD"
    --private-dev
    --nodbus
    --nosound
    --no3d
    --caps.drop=all
    --nonewprivs
    --seccomp
    --rlimit-nproc=2000
    --allow-debuggers
    --quiet
  )

  # Firejail 仅在 --whitelist 落在 $HOME 下时才会用空 tmpfs 覆盖 $HOME；
  # 在 $HOME 之外（如 /tmp/chall、/var/tmp/chall）运行时必须显式 --private 隔离真实家目录。
  case "$CTFRUN_SANDBOX_PWD" in
    "$HOME"/*)
      CTFRUN_JAIL_OPTS+=( --private-tmp )
      ;;
    /tmp/*)
      CTFRUN_JAIL_OPTS+=( --private )
      ;;
    *)
      CTFRUN_JAIL_OPTS+=( --private --private-tmp )
      ;;
  esac

  if [ "$CTFRUN_NET_ISOLATE" -eq 1 ]; then
    CTFRUN_JAIL_OPTS+=( --net=none )
  else
    echo "⚠ network enabled: the sample can send traffic as you (scan/attack the LAN, act as a pivot)." >&2
  fi

  export DEBUGINFOD_URLS=
}

ctfrun_isolate_runuser() {
  local runuser="${XDG_RUNTIME_DIR:-/run/user/$UID}"
  if [ -e "$runuser" ]; then
    CTFRUN_JAIL_OPTS+=( --blacklist="$runuser" )
  fi
}

ctfrun_setup_libcrip_proxy() {
  local lib_dir="$1"
  if [ "$CTFRUN_NET_ISOLATE" -ne 1 ]; then
    ctfrun_isolate_runuser
    return 0
  fi

  local proxy_base="${XDG_RUNTIME_DIR:-/run/user/$UID}"
  if [ ! -d "$proxy_base" ] || [ ! -w "$proxy_base" ]; then
    echo "⚠ $proxy_base 不可用；保持完全断网（LibcSearcher 会失败）" >&2
    ctfrun_isolate_runuser
    return 0
  fi

  # 使用与沙箱名绑定的固定子目录并通过 --whitelist 挂载，让 Firejail 用空 tmpfs
  # 隔离 /run/user/$UID 下的 Hyprland/tmux/gpg-agent/Wayland socket，仅暴露本代理目录。
  local proxy_dir="$proxy_base/${CTFRUN_SANDBOX_NAME}-proxy"
  local proxy_sock="$proxy_dir/proxy.sock"
  local proxy_ready="$proxy_dir/ready"
  local sentinel_port="${CTFRUN_PROXY_PORT:-7897}"
  local proxy_ready_ok=0
  local proxy_helper=""

  _ctfrun_start_proxy() {
    cp -- "$lib_dir/sitecustomize.py" "$proxy_dir/sitecustomize.py"
    # 保持在当前进程下后台启动；随后 exec firejail 会保留 PID，
    # firejail 退出后 proxy.py 通过 os.getppid() 变化自动退出并清理 proxy_dir。
    python3 -B "$lib_dir/proxy.py" "$proxy_sock" "$proxy_ready" "$proxy_dir" >/dev/null 2>&1 &
    proxy_helper=$!
    local _
    for _ in {1..100}; do
      if [ -e "$proxy_ready" ]; then
        proxy_ready_ok=1
        break
      fi
      if ! kill -0 "$proxy_helper" 2>/dev/null; then
        break
      fi
      sleep 0.05
    done
  }

  if mkdir -m 700 -- "$proxy_dir" 2>/dev/null; then
    _ctfrun_start_proxy
  elif [ -d "$proxy_dir" ] && [ ! -L "$proxy_dir" ] && [ -O "$proxy_dir" ]; then
    local existing_pid=""
    if [ -f "$proxy_ready" ]; then
      existing_pid="$(cat -- "$proxy_ready" 2>/dev/null || true)"
    fi
    if [[ "$existing_pid" =~ ^[0-9]+$ ]] && kill -0 "$existing_pid" 2>/dev/null && [ -S "$proxy_sock" ]; then
      proxy_ready_ok=1
    else
      rm -rf -- "$proxy_dir"
      if mkdir -m 700 -- "$proxy_dir" 2>/dev/null; then
        _ctfrun_start_proxy
      fi
    fi
  fi

  if [ "$proxy_ready_ok" -eq 1 ]; then
    CTFRUN_JAIL_OPTS+=( --whitelist="$proxy_dir" )
    export PYTHONPATH="$proxy_dir${PYTHONPATH:+:$PYTHONPATH}"
    export CTFRUN_PROXY_PORT="$sentinel_port"
    export http_proxy="http://127.0.0.1:${sentinel_port}"
    export https_proxy="http://127.0.0.1:${sentinel_port}"
    export HTTP_PROXY="http://127.0.0.1:${sentinel_port}"
    export HTTPS_PROXY="http://127.0.0.1:${sentinel_port}"
    # 内置 Unix socket 转发器仅实现 HTTP CONNECT，因此沙箱内哨兵地址固定用 http://
    export all_proxy="http://127.0.0.1:${sentinel_port}"
    export ALL_PROXY="http://127.0.0.1:${sentinel_port}"
    export no_proxy="localhost,127.0.0.1,::1"
    export NO_PROXY="localhost,127.0.0.1,::1"
  else
    echo "⚠ libc.rip 代理未就绪；保持完全断网（LibcSearcher 会失败）" >&2
    if [ -n "$proxy_helper" ]; then
      kill "$proxy_helper" 2>/dev/null || true
      rm -rf -- "$proxy_dir"
    fi
    ctfrun_isolate_runuser
  fi
}
