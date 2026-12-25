#!/usr/bin/env python3
"""Host-side Unix-socket HTTP CONNECT allowlist proxy for offline ctfrun (libc.rip:443 only)."""
import os
import select
import shutil
import signal
import socket
import sys
import threading
import urllib.parse

ALLOWED = frozenset({b"libc.rip:443"})


def upstream_endpoint(env=None):
    source = os.environ if env is None else env
    for key in ("https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY"):
        value = source.get(key, "").strip()
        if not value:
            continue
        if "://" not in value:
            value = "http://" + value
        try:
            parsed = urllib.parse.urlsplit(value)
            if parsed.scheme == "http" and parsed.hostname:
                return parsed.hostname, parsed.port or 80
        except ValueError:
            pass
    return "127.0.0.1", 7897


def parse_connect_target(head: bytes) -> bytes | None:
    parts = head.split(b"\r\n", 1)[0].split()
    if len(parts) < 3 or parts[0].upper() != b"CONNECT":
        return None
    return parts[1].lower()


def read_head(sock):
    data = b""
    while b"\r\n\r\n" not in data:
        chunk = sock.recv(4096)
        if not chunk:
            return None, b""
        data += chunk
        if len(data) > 65536:
            return None, b""
    head, rest = data.split(b"\r\n\r\n", 1)
    return head, rest


def handle(conn, upstream_host: str, upstream_port: int):
    up = None
    try:
        conn.settimeout(10)
        head, rest = read_head(conn)
        if head is None:
            return
        target = parse_connect_target(head)
        if target not in ALLOWED:
            try:
                conn.sendall(
                    b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                )
            except OSError:
                pass
            return
        up = socket.create_connection((upstream_host, upstream_port), timeout=10)
        up.sendall(b"CONNECT libc.rip:443 HTTP/1.1\r\nHost: libc.rip:443\r\n\r\n")
        rhead, rrest = read_head(up)
        if rhead is None:
            return
        status = rhead.split(b"\r\n", 1)[0].split()
        if len(status) < 2 or status[1] != b"200":
            try:
                conn.sendall(rhead + b"\r\n\r\n" + rrest)
            except OSError:
                pass
            return
        conn.sendall(rhead + b"\r\n\r\n" + rrest)
        if rest:
            up.sendall(rest)
        conn.settimeout(None)
        up.settimeout(None)
        pair = {conn: up, up: conn}
        active_readers = [conn, up]
        while active_readers:
            ready, _, _ = select.select(active_readers, [], [], 120)
            if not ready:
                return
            for src in ready:
                data = src.recv(65536)
                if not data:
                    active_readers.remove(src)
                    try:
                        pair[src].shutdown(socket.SHUT_WR)
                    except OSError:
                        pass
                    continue
                pair[src].sendall(data)
    except OSError:
        pass
    finally:
        for s in (conn, up):
            if s is not None:
                try:
                    s.close()
                except OSError:
                    pass


def serve(sock_path: str, ready_path: str, proxy_dir: str):
    orig_ppid = os.getppid()
    upstream_host, upstream_port = upstream_endpoint()
    srv = None
    active = [0]
    lock = threading.Lock()

    def worker(conn):
        try:
            handle(conn, upstream_host, upstream_port)
        finally:
            with lock:
                active[0] -= 1

    try:
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(sock_path)
        os.chmod(sock_path, 0o600)
        srv.listen(32)
        srv.settimeout(1.0)
        with open(ready_path, "w", encoding="utf-8") as f:
            f.write(str(os.getpid()))
        while os.getppid() == orig_ppid:
            try:
                conn, _ = srv.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            with lock:
                if active[0] >= 16:
                    try:
                        conn.close()
                    except OSError:
                        pass
                    continue
                active[0] += 1
            threading.Thread(target=worker, args=(conn,), daemon=True).start()
    except OSError:
        pass
    finally:
        if srv is not None:
            try:
                srv.close()
            except OSError:
                pass
        shutil.rmtree(proxy_dir, ignore_errors=True)


def main():
    if len(sys.argv) != 4:
        sys.exit("usage: proxy.py <sock_path> <ready_path> <proxy_dir>")
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    signal.signal(signal.SIGHUP, lambda *_: sys.exit(0))
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    signal.signal(signal.SIGQUIT, signal.SIG_IGN)
    serve(sys.argv[1], sys.argv[2], sys.argv[3])


if __name__ == "__main__":
    main()
