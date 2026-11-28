from __future__ import annotations

import subprocess
import sys

STALLED = """
import time
from arb.runtime import watchdog

def stuck_in_the_trading_loop():
    time.sleep(30)

watchdog.arm(0.5)
stuck_in_the_trading_loop()
"""

TICKING = """
import time
from arb.runtime import watchdog

for _ in range(8):
    watchdog.arm(0.5)
    time.sleep(0.15)
watchdog.disarm()
time.sleep(0.7)
print("finished")
"""


def run(code: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-c", code], capture_output=True, text=True, timeout=20, check=False
    )


def test_a_stalled_loop_dumps_its_stack_and_exits() -> None:
    result = run(STALLED)
    assert result.returncode == 1
    assert "stuck_in_the_trading_loop" in result.stderr, "the dump must show where it hung"


def test_a_loop_that_keeps_ticking_is_left_alone() -> None:
    result = run(TICKING)
    assert result.returncode == 0 and "finished" in result.stdout
