# SPDX-License-Identifier: GPL-3.0-or-later
"""One aerocad-worker process and its frames (docs/web/worker.md)."""

import asyncio
import contextlib
import json
import logging
import resource
import struct
import sys
from pathlib import Path

log = logging.getLogger("aerocad.worker")

PROTOCOL = 15
_PREFIX = struct.Struct("<IQ")
_MAX_HEADER = 8 * 1024 * 1024


class WorkerFailed(Exception):
    """The engine refused the request. The session is intact."""


class WorkerLost(Exception):
    """The process ended or stopped answering. Its session is gone."""


def _limit(pid: int, memory: int) -> None:
    """Before the first request, so a huge or malicious file ends this worker, not the server."""
    if sys.platform != "linux":
        return
    try:
        resource.prlimit(pid, resource.RLIMIT_AS, (memory, memory))
        resource.prlimit(pid, resource.RLIMIT_CORE, (0, 0))
        # When the container runs out of memory, the kernel should pick a worker, not the gateway.
        Path(f"/proc/{pid}/oom_score_adj").write_text("500")
    except (ProcessLookupError, FileNotFoundError):
        pass  # already ended; the first request reports it


class Worker:
    """Requests run one after another: callers hold the project's lock."""

    def __init__(self, process: asyncio.subprocess.Process, timeout: float):
        self._process = process
        self._timeout = timeout
        self._next = 0
        self._log = asyncio.create_task(self._forward_log())

    @classmethod
    async def start(
        cls, binary: Path, scratch: Path, memory: int, timeout: float, runs: Path | None = None
    ) -> "Worker":
        try:
            scratch.mkdir(parents=True, exist_ok=True)
            process = await asyncio.create_subprocess_exec(
                str(binary),
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                cwd=scratch,
                # Nothing of the gateway's environment: no secrets, no Docker or SSH settings.
                env={
                    "PATH": "/usr/bin:/bin",
                    "HOME": str(scratch),
                    "TMPDIR": str(scratch),
                    "LC_ALL": "C.UTF-8",
                    "AEROCAD_CFD_DIR": str(runs or scratch / "cfd"),
                },
            )
        except OSError as e:
            raise WorkerLost(f"The modelling process cannot start: {e.strerror}") from e
        _limit(process.pid, memory)
        worker = cls(process, timeout)
        try:
            hello = await worker.request("hello")
        except (WorkerFailed, WorkerLost):
            await worker.stop()
            raise
        if hello.get("protocol") != PROTOCOL:
            await worker.stop()
            raise WorkerLost(f"Worker speaks protocol {hello.get('protocol')}, expected {PROTOCOL}")
        worker.identity = hello
        return worker

    async def ended(self) -> None:
        await self._process.wait()

    @property
    def pid(self) -> int:
        return self._process.pid

    @property
    def alive(self) -> bool:
        return self._process.returncode is None

    async def request(self, op: str, **fields) -> dict:
        return (await self.request_with_payload(op, **fields))[0]

    async def request_with_payload(self, op: str, **fields) -> tuple[dict, bytes]:
        """Any interruption between writing a request and reading its answer leaves the pipe
        out of step, so everything except a clean answer ends the process."""
        self._next += 1
        body = json.dumps({"id": self._next, "op": op, **fields}).encode()
        try:
            async with asyncio.timeout(self._timeout):
                self._process.stdin.write(_PREFIX.pack(len(body), 0) + body)
                await self._process.stdin.drain()
                head, size = _PREFIX.unpack(await self._process.stdout.readexactly(_PREFIX.size))
                if head > _MAX_HEADER:
                    raise WorkerLost("The worker sent an invalid frame")
                answer = json.loads(await self._process.stdout.readexactly(head))
                payload = await self._process.stdout.readexactly(size) if size else b""
        except TimeoutError:
            self.kill()
            raise WorkerLost("The operation took too long and was stopped") from None
        except (asyncio.IncompleteReadError, ConnectionError, ValueError, OSError) as e:
            self.kill()
            raise WorkerLost("The modelling process stopped unexpectedly") from e
        except BaseException:  # cancelled in the middle of a frame
            self.kill()
            raise
        if answer.get("id") != self._next:
            self.kill()
            raise WorkerLost("The worker answered out of order")
        if not answer.get("ok"):
            raise WorkerFailed(answer.get("error") or "The operation failed")
        return answer.get("data") or {}, payload

    async def execute(self, command: str, params: dict) -> dict:
        return await self.request("execute", name=command, params=params)

    def kill(self) -> None:
        if self.alive:
            try:
                self._process.kill()
            except ProcessLookupError:
                pass

    async def stop(self) -> None:
        """Closing stdin ends a healthy worker; a stuck one is killed. Also for one that has ended: its
        pipes must be closed before the event loop is (CAD-448)."""
        self._process.stdin.close()
        if self.alive:
            try:
                await asyncio.wait_for(self._process.wait(), 3)
            except TimeoutError:
                self.kill()
        await self._process.wait()
        with contextlib.suppress(OSError):  # it ended before it had read everything
            await self._process.stdin.wait_closed()
        await self._log

    async def _forward_log(self) -> None:
        # Read in blocks: the kernel may print lines of any length, and an unread pipe would
        # block the worker.
        while block := await self._process.stderr.read(65536):
            for line in block.decode(errors="replace").splitlines()[:20]:
                log.info("[%s] %s", self._process.pid, line[:500])
