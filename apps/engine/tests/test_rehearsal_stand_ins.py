"""Stand-ins for the venue and the live node exist only in a local rehearsal.

`ops/rehearsal` names itself with ARB_ENV=rehearsal. Anywhere else (ARB_ENV unset, demo,
sandbox or live) each override is refused: the supervisor will not start, and the egress
proxy will not serve a stand-in venue to hosted code.
"""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import pytest

from arb.supervisor.__main__ import rehearsal_stand_ins

NOT_REHEARSAL = ({}, {"ARB_ENV": "demo"}, {"ARB_ENV": "sandbox"}, {"ARB_ENV": "live"})
OVERRIDES = (
    {"SUPERVISOR_CHILD_MODULE": "engine_sim"},
    {"HOSTED_STAND_IN_VENUE": "1"},
    {"OKX_REST_BASE_URL": "http://localhost:4200"},
)


@pytest.mark.parametrize("override", OVERRIDES, ids=lambda o: next(iter(o)))
@pytest.mark.parametrize("arb_env", NOT_REHEARSAL, ids=lambda e: e.get("ARB_ENV", "unset"))
def test_the_supervisor_refuses_to_start_with_a_stand_in_outside_a_rehearsal(
    override: dict[str, str], arb_env: dict[str, str]
) -> None:
    with pytest.raises(RuntimeError, match="refused unless ARB_ENV is rehearsal"):
        rehearsal_stand_ins({**override, **arb_env})


def test_the_supervisor_names_the_stand_ins_of_a_rehearsal() -> None:
    env = {"ARB_ENV": "rehearsal"}
    for override in OVERRIDES:
        env.update(override)
    assert rehearsal_stand_ins(env) == [
        "SUPERVISOR_CHILD_MODULE",
        "HOSTED_STAND_IN_VENUE",
        "OKX_REST_BASE_URL",
    ]
    assert rehearsal_stand_ins({"ARB_ENV": "live"}) == []


def _egress(arb_env: dict[str, str], d: Path) -> subprocess.Popen[str]:
    env = {k: v for k, v in os.environ.items() if k != "ARB_ENV"} | arb_env
    cmd = [sys.executable, "-m", "arb.hosted.egress", str(d / "egress.sock"), "www.okx.com"]
    return subprocess.Popen(
        [*cmd, "--stand-in", str(d / "venue-ca.pem")],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )


@pytest.mark.parametrize("arb_env", NOT_REHEARSAL, ids=lambda e: e.get("ARB_ENV", "unset"))
def test_the_egress_proxy_serves_no_stand_in_venue_outside_a_rehearsal(
    arb_env: dict[str, str],
) -> None:
    with tempfile.TemporaryDirectory() as tmp:
        d = Path(tmp)
        proc = _egress(arb_env, d)
        out, _ = proc.communicate(timeout=60)
        assert proc.returncode != 0
        assert "a stand-in venue is refused unless ARB_ENV is rehearsal" in out
        assert not (d / "venue-ca.pem").exists()
        assert not (d / "egress.sock").exists()


def test_the_egress_proxy_serves_a_stand_in_venue_in_a_rehearsal() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        d = Path(tmp)
        proc = _egress({"ARB_ENV": "rehearsal"}, d)
        try:
            deadline = time.monotonic() + 60
            while not (d / "egress.sock").exists():
                assert proc.poll() is None, proc.communicate()[0]
                assert time.monotonic() < deadline
                time.sleep(0.1)
            assert (d / "venue-ca.pem").read_bytes().startswith(b"-----BEGIN CERTIFICATE")
        finally:
            proc.kill()
            proc.wait()
