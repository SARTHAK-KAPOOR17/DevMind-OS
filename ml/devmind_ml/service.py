"""The model as a small web service. Only the app talks to it; it keeps nothing and reads nothing but the request.

    uvicorn devmind_ml.service:app --port 8000

The web server only takes the bytes in. One child process unpacks, reads and ranks them: a process can be ended when it
takes too long, a thread cannot, and whatever it does, /health keeps answering.
"""

import asyncio
import json
import logging
import multiprocessing
import os
import signal
import threading
import time
import zlib
from contextlib import asynccontextmanager

from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect, Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Route

from .predictor import Predictor

# The app has the same limits, and does not send a larger project.
MAX_COMPRESSED = 16 * 1024 * 1024
MAX_BODY = 64 * 1024 * 1024
MAX_FILES = 10_000
# The app gives up after 45 seconds. A request may wait a little for its turn, and ranking ends before that.
TIME_LIMIT = 40
BUSY_WAIT = 3
LOAD_LIMIT = 60

log = logging.getLogger("devmind_ml")
# A new Python on every system: a copy of this process would inherit its threads in whatever state they are.
processes = multiprocessing.get_context("spawn")


class Refused(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def unpack(body: bytes) -> bytes:
    # A few bytes can unpack to gigabytes, so it stops at the limit instead of unpacking everything first.
    unpacker = zlib.decompressobj(wbits=31)
    try:
        text = unpacker.decompress(body, MAX_BODY)
    except zlib.error as error:
        raise Refused(400, "The request could not be unpacked.") from error
    if unpacker.unconsumed_tail or not unpacker.eof:
        raise Refused(413 if unpacker.unconsumed_tail else 400, "The request is too large or incomplete.")
    return text


def is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and abs(value) < 1e15


def check(data):
    """Whatever is wrong is said before any work starts."""
    if not isinstance(data, dict) or not is_number(data.get("now")):
        raise Refused(400, "`now` must be a time in milliseconds.")
    files, commits = data.get("files"), data.get("commits")
    if not isinstance(files, list) or not 1 <= len(files) <= MAX_FILES:
        raise Refused(400, f"`files` must hold 1 to {MAX_FILES} files.")
    if not all(isinstance(f, dict) and isinstance(f.get("path"), str) and isinstance(f.get("text"), str) for f in files):
        raise Refused(400, "Each file needs `path` and `text`.")
    if len({f["path"] for f in files}) != len(files):
        raise Refused(400, "Each path may come once.")
    if not isinstance(commits, list) or not all(
        isinstance(c, dict)
        and is_number(c.get("time"))
        and isinstance(c.get("author"), (str, int))
        and isinstance(c.get("subject"), str)
        and isinstance(c.get("isFix"), bool)
        and isinstance(c.get("files"), list)
        and all(isinstance(f, str) for f in c["files"])
        for c in commits
    ):
        raise Refused(400, "Each commit needs `time`, `author`, `subject`, `isFix` and `files`.")
    return {f["path"]: f["text"] for f in files}, commits, float(data["now"])


def encode(data) -> bytes:
    return json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


def answer(predictor, body: bytes, packed: bool) -> tuple[int, bytes]:
    """The status and the JSON that reply to one request."""
    try:
        text = unpack(body) if packed else body
        try:
            data = json.loads(text)
        except (ValueError, RecursionError) as error:
            raise Refused(400, "The request is not valid JSON.") from error
        files, commits, now = check(data)
        return 200, encode({"version": predictor.version, "files": predictor.rank(files, commits, now)})
    except Refused as error:
        return error.status, encode({"error": str(error)})
    except MemoryError:
        raise
    except Exception:
        # The reason is for the log only: it could quote code from the project.
        log.exception("A ranking failed")
        return 500, encode({"error": "The ranking failed."})


def load_saved():
    return Predictor.load(os.environ.get("MODEL_DIR"))


def _leave_with_parent():
    multiprocessing.parent_process().join()
    os._exit(1)


def _work(load, pipe):
    """The child: loads the model, then answers one request after the other."""
    # Ctrl+C reaches the whole group. The parent decides when this process ends.
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    # Also when the parent is killed while this one is busy, nothing is left running.
    threading.Thread(target=_leave_with_parent, daemon=True).start()
    predictor = load()
    pipe.send(predictor.version)
    while True:
        try:
            packed = pipe.recv()
            body = pipe.recv_bytes()
        except (EOFError, OSError):
            return
        # Out of memory ends the process here, and a fresh one takes its place.
        status, content = answer(predictor, body, packed)
        pipe.send(status)
        pipe.send_bytes(content)


class Child:
    def __init__(self, load):
        self.pipe, other = processes.Pipe()
        self.process = processes.Process(target=_work, args=(load, other), daemon=True)
        self.process.start()
        other.close()
        self.version = None
        self.loaded = threading.Event()
        threading.Thread(target=self._greet, daemon=True).start()

    def _greet(self):
        try:
            if self.pipe.poll(LOAD_LIMIT):
                self.version = self.pipe.recv()
            else:
                self.process.kill()
        except (EOFError, OSError):
            log.error("The model could not be loaded")
        self.loaded.set()

    @property
    def is_alive(self):
        # One that could not load is on its way out and counts as gone.
        return self.process.is_alive() and not (self.loaded.is_set() and self.version is None)

    def end(self):
        self.process.kill()
        self.process.join(5)


class Ranker:
    """Keeps the one child. A new one starts when the old one is gone."""

    def __init__(self, load, limit):
        self.load = load
        self.limit = limit
        self.child = None
        self.closed = False
        self.starting = threading.Lock()

    def current(self):
        with self.starting:
            if not self.closed and (self.child is None or not self.child.is_alive):
                if self.child:
                    self.child.end()
                self.child = Child(self.load)
            return self.child

    def rank(self, body: bytes, packed: bool, wait: float) -> tuple[int, bytes]:
        """For one caller at a time."""
        child = self.current()
        if not child.loaded.wait(wait) or child.version is None:
            return 503, encode({"error": "The model is not ready."})
        late = threading.Event()

        def give_up():
            late.set()
            child.process.kill()

        timer = threading.Timer(self.limit, give_up)
        timer.start()
        try:
            child.pipe.send(packed)
            child.pipe.send_bytes(body)
            return child.pipe.recv(), child.pipe.recv_bytes()
        except (EOFError, OSError):
            child.end()
            self.current()
            log.error("A ranking %s", "took too long" if late.is_set() else "ended its process")
            if late.is_set():
                return 504, encode({"error": "The ranking took too long."})
            return 500, encode({"error": "The ranking failed."})
        finally:
            timer.cancel()

    def stop(self):
        with self.starting:
            self.closed = True
            if self.child:
                self.child.end()


async def read_body(request: Request) -> tuple[bytes, bool]:
    """The bytes as they came, and whether they are packed. Too much is refused before it is all here."""
    packed = request.headers.get("content-encoding") == "gzip"
    limit = MAX_COMPRESSED if packed else MAX_BODY
    too_large = Refused(413, "The project is too large.")
    length = request.headers.get("content-length", "")
    if length.isdigit() and int(length) > limit:
        raise too_large
    body = bytearray()
    async for chunk in request.stream():
        body += chunk
        if len(body) > limit:
            raise too_large
    return bytes(body), packed


async def rank_route(request: Request):
    state = request.app.state
    try:
        body, packed = await read_body(request)
        deadline = time.monotonic() + state.wait
        try:
            await asyncio.wait_for(state.turn.acquire(), state.wait)
        except TimeoutError:
            raise Refused(503, "Busy with another project.") from None
        try:
            # Nobody is waiting for the answer any more.
            if await request.is_disconnected():
                return Response(status_code=499)
            status, content = await run_in_threadpool(state.ranker.rank, body, packed, max(0, deadline - time.monotonic()))
        finally:
            state.turn.release()
        return Response(content, status, media_type="application/json")
    except ClientDisconnect:
        return Response(status_code=499)
    except Refused as error:
        return JSONResponse({"error": str(error)}, error.status)


async def health_route(request: Request):
    child = request.app.state.ranker.current()
    if child.version is None or not child.is_alive:
        return JSONResponse({"status": "loading"}, 503)
    return JSONResponse({"status": "ok", "version": child.version})


def create_app(load=load_saved, limit=TIME_LIMIT, wait=BUSY_WAIT):
    """`load` runs in the child, so it must be a function a new Python can import. Tests give their own."""

    @asynccontextmanager
    async def lifespan(app):
        app.state.ranker = Ranker(load, limit)
        app.state.turn = asyncio.Lock()
        app.state.wait = wait
        app.state.ranker.current()
        try:
            yield
        finally:
            app.state.ranker.stop()

    return Starlette(routes=[Route("/rank", rank_route, methods=["POST"]), Route("/health", health_route)], lifespan=lifespan)


app = create_app()
