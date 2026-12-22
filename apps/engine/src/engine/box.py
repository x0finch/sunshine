"""A package's process, and the calls the engine makes into it."""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import shutil
import signal
import sys
import tempfile
from collections import deque
from collections.abc import Awaitable, Callable, Mapping
from pathlib import Path
from typing import Any

from engine import confine

Answers = Callable[[str, list[Any]], Awaitable[Any]]
_uids = iter(range(confine.FIRST_UID, confine.FIRST_UID + 1_000_000))
MAX_LINE = 4 << 20


class Refused(Exception):
    """Said to the package, or by it, as it is."""


class Failed(Exception):
    """The package's code raised."""


class Gone(Exception):
    """The process ended, or was ended for not answering."""


class Box:
    def __init__(self, process: asyncio.subprocess.Process, code: Path) -> None:
        self._process = process
        self._code = code
        self._lock = asyncio.Lock()
        self.last_words: deque[str] = deque(maxlen=40)
        self._reading = asyncio.create_task(self._drain())

    @staticmethod
    async def start(
        kind: str, files: Mapping[str, str], base: Path, hide: list[Path], unconfined: bool
    ) -> Box:
        """Lays the code out, starts it and waits until its module is loaded."""
        base.mkdir(parents=True, exist_ok=True)
        code = Path(tempfile.mkdtemp(prefix="package-", dir=base))
        (code / f"{kind}.py").write_text(files[f"{kind}.py"])
        shutil.copyfile(Path(__file__).with_name("inside.py"), code / "inside.py")
        code.chmod(0o755)
        for f in code.iterdir():
            f.chmod(0o644)
        keep = confine.libraries()
        before = None
        if not unconfined:
            if os.getuid() != 0:
                raise OSError("the engine must run as root to confine package code")
            confine.SANDBOX.mkdir(exist_ok=True)
            uid, covered = next(_uids), confine.hidden(hide)

            def before() -> None:
                confine.confine(code, uid, covered, keep)

        python = os.path.join(keep_prefix(), "bin", f"python3.{sys.version_info.minor}")
        where = str(code) if unconfined else str(confine.SANDBOX)
        site = next(p for p in keep if p.endswith("site-packages"))
        boot = (
            f"import sys; sys.path.append({site!r}); "
            f"exec(compile(open({where + '/inside.py'!r}).read(), 'inside.py', 'exec'))"
        )
        try:
            process = await asyncio.create_subprocess_exec(
                *(python, "-I", "-B", "-c", boot, kind),
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "HOME": "/"},
                cwd=where if unconfined else None,
                limit=MAX_LINE,
                start_new_session=True,
                preexec_fn=before,
            )
        except BaseException:
            shutil.rmtree(code, ignore_errors=True)
            raise
        box = Box(process, code)
        try:
            await box._answer(asyncio.timeout(60), None)
        except Exception:
            await box.stop()
            raise
        return box

    async def _drain(self) -> None:
        assert self._process.stderr is not None
        while line := await self._process.stderr.readline():
            self.last_words.append(line.decode(errors="replace").rstrip()[:500])

    async def _answer(self, limit: asyncio.Timeout, answers: Answers | None) -> dict[str, Any]:
        out = self._process.stdout
        assert out is not None
        try:
            async with limit:
                while True:
                    line = await out.readline()
                    if not line:
                        raise Gone("the process ended")
                    said = json.loads(line)
                    if "ask" not in said:
                        break
                    if answers is None:
                        raise Gone("the process asked for what it may not")
                    try:
                        self._send({"value": await answers(said["ask"], said["args"])})
                    except Refused as e:
                        self._send({"refused": str(e)})
        except TimeoutError:
            await self.stop()
            raise Gone("the process did not answer in time") from None
        except (ValueError, KeyError, TypeError) as e:
            await self.stop()
            raise Gone(f"the process answered nonsense: {e}") from None
        if said.get("refused"):
            raise Refused(said["refused"])
        if "error" in said:
            raise Failed(said["error"])
        return dict(said)

    def _send(self, message: Mapping[str, Any]) -> None:
        assert self._process.stdin is not None
        self._process.stdin.write(json.dumps(message, ensure_ascii=False).encode() + b"\n")

    async def call(
        self,
        method: str,
        *args: Any,
        context: Mapping[str, Any] | None = None,
        answers: Answers | None = None,
        seconds: float = 30,
    ) -> dict[str, Any]:
        async with self._lock:
            if self._process.returncode is not None:
                raise Gone("the process ended")
            self._send({"call": method, "args": args, "context": context})
            return await self._answer(asyncio.timeout(seconds), answers)

    @property
    def ended_already(self) -> bool:
        return self._process.returncode is not None

    @property
    def pid(self) -> int:
        return self._process.pid

    async def ended(self) -> int:
        return await self._process.wait()

    async def stop(self) -> None:
        if self._process.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(self._process.pid, signal.SIGKILL)
            await self._process.wait()
        self._reading.cancel()
        shutil.rmtree(self._code, ignore_errors=True)


def keep_prefix() -> str:
    return os.path.realpath(sys.base_prefix)
