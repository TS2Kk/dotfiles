#!/usr/bin/env bash
set -euo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/../lib/base-test.sh"
require_command python3
python3 - "$ROOT" <<'PY' || fail 'Pi 终端缓存与手动更新'
import json, os, pty, subprocess, sys, tempfile
from pathlib import Path

with tempfile.TemporaryDirectory() as d:
    home = Path(d)
    probe = home / 'probe'
    probe.write_text('''#!/usr/bin/python3
import json, os, sys
print(json.dumps([os.getenv('PI_OFFLINE'), os.getenv('TMPDIR'), os.getenv('JITI_FS_CACHE'), os.getenv('PI_SKIP_VERSION_CHECK'), sys.argv[1:]]))
''')
    probe.chmod(0o755)
    launcher = home / 'pi'
    launcher.write_text((Path(sys.argv[1]) / 'pi/launcher').read_text().replace('/usr/bin/pi', '"$HOME/probe"'))
    launcher.chmod(0o755)
    env = dict(HOME=d, PATH='/usr/bin:/bin', TMPDIR=d, XDG_RUNTIME_DIR=d)
    def run(*args, tty=True, fallback=False):
        master, slave = pty.openpty()
        try:
            result = subprocess.run([launcher, *args], env=env, stdin=slave, stdout=slave if tty else subprocess.PIPE, check=True, timeout=5)
            offline, tmp, cache, skip, argv = json.loads(os.read(master, 4096) if tty else result.stdout)
            assert argv == list(args) and skip is None
            assert cache == ('false' if fallback else None)
            return offline, Path(tmp)
        finally:
            os.close(master)
            os.close(slave)
    for args in [('update',), ('--agent-dir', 'a b', 'install', 'npm:pkg')]:
        assert run(*args) == (None, home)
    assert run('--mode', 'rpc', tty=False) == (None, home)
    offline, tmp = run('-r', 'two words')
    assert offline == '1' and tmp != home and tmp.stat().st_mode & 0o777 == 0o700
    link = tmp / 'jiti'
    assert link.is_symlink() and link.resolve() == home / '.cache/pi/jiti'
    assert run() == ('1', tmp)
    env.update(PI_OFFLINE='1', PI_SKIP_VERSION_CHECK='1', MYCFG_PI_OFFLINE='1', MYCFG_PI_SKIP_CHECK='1')
    assert run('update', tty=False) == (None, home)
    assert run('install', 'npm:pkg') == (None, home)
    env.pop('MYCFG_PI_OFFLINE')
    assert run('update') == ('1', home)
    link.resolve().chmod(0o755)
    assert run(fallback=True) == ('1', home)
    link.resolve().chmod(0o700)
    tmp.chmod(0o755)
    assert run(fallback=True) == ('1', home)
PY
pass 'Pi 终端缓存与手动更新'
