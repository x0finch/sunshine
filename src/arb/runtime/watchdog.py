"""Exit the process when the trading loop stops turning.

A node that hangs without dying is the worst state: the machine looks healthy, nothing
restarts it, and no risk check runs. The loop re-arms a timer on every tick; if the
timer ever fires, every thread's stack goes to the log and the process exits so the
platform restarts it.

The timer is `faulthandler`'s own C thread, so it fires even when the interpreter is
stuck inside native code and no Python thread can run.
"""

from __future__ import annotations

import faulthandler

# Connecting and reconciling at start-up legitimately takes a while.
STARTUP_SECS = 300.0
# Several missed clock ticks, with room for a slow venue call.
STALL_SECS = 150.0
# Shutdown waits for residual events and disconnects.
SHUTDOWN_SECS = 120.0


def enable() -> None:
    """Also dump stacks on a hard crash such as a segfault in native code."""
    faulthandler.enable()


def arm(timeout_secs: float) -> None:
    """(Re)start the countdown; calling it again replaces the previous one."""
    faulthandler.dump_traceback_later(timeout_secs, exit=True)


def disarm() -> None:
    faulthandler.cancel_dump_traceback_later()
