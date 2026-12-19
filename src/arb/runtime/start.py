"""Container entry point: hand the database directory to the app user, then run as it.

Fly mounts the volume at start, and its docs do not say who owns the mount point, so
the container starts as root, gives that directory (and any file a root shell such as
`fly ssh console` left in it) to the app user, and drops to that user before any
application code runs.

    python -m arb.runtime.start                     runs arb.main
    python -m arb.runtime.start arb.cli backfill    runs another module the same way
"""

from __future__ import annotations

import os
import pwd
import sys
from pathlib import Path

APP_USER = "arb"


def _hand_over(directory: Path, uid: int, gid: int) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    os.chown(directory, uid, gid)
    for entry in directory.iterdir():
        if entry.is_file():
            os.chown(entry, uid, gid)


def main(argv: list[str]) -> None:
    module, *args = argv or ["arb.main"]
    if os.geteuid() == 0:
        user = pwd.getpwnam(APP_USER)
        if path := os.environ.get("DATABASE_PATH"):
            _hand_over(Path(path).parent, user.pw_uid, user.pw_gid)
        os.setgroups([])
        os.setgid(user.pw_gid)
        os.setuid(user.pw_uid)
        os.environ["HOME"] = user.pw_dir
    os.execvp(sys.executable, [sys.executable, "-m", module, *args])


if __name__ == "__main__":
    main(sys.argv[1:])
