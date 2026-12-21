"""Injected into offline ctfrun Python processes to route sentinel proxy traffic to the host Unix socket."""
import os
import socket

_SOCK = os.path.join(os.path.dirname(os.path.abspath(__file__)), "proxy.sock")
try:
    _SENTINEL_PORT = int(os.environ.get("CTFRUN_PROXY_PORT", "7897"))
except ValueError:
    _SENTINEL_PORT = 7897

_orig_connect = socket.socket.connect


def _connect(self, address):
    if (
        self.family in (socket.AF_INET, socket.AF_INET6)
        and isinstance(address, tuple)
        and len(address) >= 2
        and address[0] in ("127.0.0.1", "localhost", "::1")
        and address[1] == _SENTINEL_PORT
    ):
        unix = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            timeout = self.gettimeout()
            if timeout is not None:
                unix.settimeout(timeout)
            unix.connect(_SOCK)
            os.dup2(unix.fileno(), self.fileno())
        finally:
            unix.close()
        return None
    return _orig_connect(self, address)


socket.socket.connect = _connect
