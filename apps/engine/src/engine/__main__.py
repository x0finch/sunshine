from __future__ import annotations

import asyncio
import contextlib
import logging
import signal

import httpx

from engine.app import Engine
from engine.config import from_env


async def main() -> None:
    logging.basicConfig(
        level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s"
    )
    # httpx logs every address in full, a bot's token included.
    logging.getLogger("httpx").setLevel(logging.WARNING)
    config = from_env()
    async with httpx.AsyncClient() as http:
        app = Engine(config, http)
        work = asyncio.create_task(app.run())
        loop = asyncio.get_running_loop()
        for s in (signal.SIGTERM, signal.SIGINT):
            loop.add_signal_handler(s, work.cancel)
        try:
            with contextlib.suppress(asyncio.CancelledError):
                await work
        finally:
            await app.close()


asyncio.run(main())
