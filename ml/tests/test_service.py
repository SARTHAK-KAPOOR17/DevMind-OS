import asyncio
import gzip
import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path

import lightgbm as lgb
import numpy as np
import pytest
from starlette.testclient import TestClient

from devmind_ml import service


class StandIn:
    """Ranks by path. A file named like a trouble causes it."""

    version = "0.3.0"

    def __init__(self, beats=None):
        self.beats = beats

    def rank(self, files, commits, now):
        if "fail" in files:
            raise RuntimeError("const secret = 1")
        if "die" in files:
            os._exit(3)
        if "nan" in files:
            return [{"path": "nan", "score": float("nan")}]
        for path in files:
            if path.startswith("sleep"):
                until = time.monotonic() + float(path.split()[1])
                while time.monotonic() < until:
                    if self.beats:
                        Path(self.beats).write_text(str(time.monotonic_ns()))
                    time.sleep(0.05)
        return [{"path": path, "score": 1 / (place + 1), "given": [files[path], commits, now]} for place, path in enumerate(sorted(files))]


def no_model():
    raise FileNotFoundError("model.json")


COMMIT = {"time": 1000, "author": 0, "subject": "fix: a", "isFix": True, "files": ["a.js"], "all": 2}
REQUEST = {"now": 2000, "files": [{"path": "b.js", "text": "b"}, {"path": "a.js", "text": "a"}], "commits": [COMMIT]}


def asking(path):
    return {**REQUEST, "files": [{"path": path, "text": ""}]}


def changed(**values):
    return {**REQUEST, **values}


def ready(client, seconds=60):
    until = time.monotonic() + seconds
    while client.get("/health").status_code != 200:
        assert time.monotonic() < until, "not ready"
        time.sleep(0.05)
    return client


def post(client, data, packed=False):
    body = data if isinstance(data, bytes) else json.dumps(data).encode()
    if packed:
        return client.post("/rank", content=gzip.compress(body), headers={"content-encoding": "gzip"})
    return client.post("/rank", content=body)


def answer(data, packed=False):
    body = data if isinstance(data, bytes) else json.dumps(data).encode()
    status, content = service.answer(StandIn(), gzip.compress(body) if packed else body, packed)
    return status, json.loads(content)


@pytest.fixture(scope="module")
def client():
    with TestClient(service.create_app(StandIn)) as client:
        yield ready(client)


# What one request holds, without a process.


@pytest.mark.parametrize("packed", [False, True])
def test_ranks(packed):
    status, body = answer(REQUEST, packed)
    assert (status, body["version"], [file["path"] for file in body["files"]]) == (200, "0.3.0", ["a.js", "b.js"])
    assert body["files"][0]["given"] == ["a", [COMMIT], 2000.0]


def test_emoji_and_windows_line_ends():
    files = [{"path": "src/🚀 lancé.js", "text": "a = '🚀'\r\nb\r\n"}]
    status, body = answer({**REQUEST, "files": files}, packed=True)
    assert status == 200
    assert (body["files"][0]["path"], body["files"][0]["given"][0]) == (files[0]["path"], files[0]["text"])


@pytest.mark.parametrize(
    "data",
    [
        [],
        changed(now="1"),
        changed(now=True),
        changed(now=float("nan")),
        changed(now=1e99),
        changed(files=[]),
        changed(files="a.js"),
        changed(files=[{"path": "a.js"}]),
        changed(files=[{"path": 1, "text": ""}]),
        changed(files=[{"path": "a.js", "text": ""}] * 2),
        changed(commits=None),
        changed(commits=[{**COMMIT, "time": None}]),
        changed(commits=[{**COMMIT, "author": None}]),
        changed(commits=[{**COMMIT, "isFix": 1}]),
        changed(commits=[{**COMMIT, "files": [1]}]),
    ],
)
def test_wrong_shapes_are_refused(data):
    assert answer(data)[0] == 400


@pytest.mark.parametrize("body", [b"", b"{", b"\xff\xfe\xfa", b"[" * 100_000])
def test_what_is_not_json_is_refused(body):
    assert answer(body)[0] == 400


@pytest.mark.parametrize("body", [b"not gzip", gzip.compress(b"{}" * 100)[:-4]])
def test_broken_gzip(body):
    assert service.answer(StandIn(), body, True)[0] in (400, 413)


def test_the_limits_are_those_of_the_app():
    assert (service.MAX_FILES, service.MAX_BODY, service.MAX_COMPRESSED) == (10_000, 64 * 2**20, 16 * 2**20)
    text = (Path(__file__).parents[2] / "server" / "src" / "bugRisk" / "mlService.js").read_text(encoding="utf-8")
    for line in ("MAX_FILES = 10_000;", "MAX_BODY = 64 * 1024 * 1024;", "MAX_COMPRESSED = 16 * 1024 * 1024;"):
        assert line in text


def test_too_many_files():
    files = [{"path": f"{number}.js", "text": ""} for number in range(service.MAX_FILES + 1)]
    assert answer(changed(files=files), packed=True)[0] == 400
    assert answer(changed(files=files[1:]), packed=True)[0] == 200


def test_a_gzip_bomb_stops_at_the_limit():
    bomb = gzip.compress(b" " * (service.MAX_BODY * 4), 9)
    assert len(bomb) < service.MAX_COMPRESSED
    assert service.answer(StandIn(), bomb, True)[0] == 413


@pytest.mark.parametrize("path", ["fail", "nan"])
def test_a_failure_says_nothing_about_the_project(path):
    assert answer(asking(path)) == (500, {"error": "The ranking failed."})


# With the process.


def test_health_and_a_ranking(client):
    assert client.get("/health").json() == {"status": "ok", "version": "0.3.0"}
    response = post(client, REQUEST, packed=True)
    assert (response.status_code, response.headers["content-type"]) == (200, "application/json")
    assert [file["path"] for file in response.json()["files"]] == ["a.js", "b.js"]
    assert client.get("/rank").status_code == 405


def test_the_body_is_refused_by_its_size(client, monkeypatch):
    monkeypatch.setattr(service, "MAX_COMPRESSED", 100)
    monkeypatch.setattr(service, "MAX_BODY", 200)
    assert client.post("/rank", content=b"x" * 101, headers={"content-encoding": "gzip"}).status_code == 413
    assert client.post("/rank", content=b"x" * 201).status_code == 413
    # Without a length given ahead.
    assert client.post("/rank", content=iter([b"x" * 150, b"x" * 150])).status_code == 413


def test_a_child_that_dies_is_replaced(client):
    before = client.app.state.ranker.child.process.pid
    assert post(client, asking("die")).status_code == 500
    assert post(ready(client), REQUEST).status_code == 200
    assert client.app.state.ranker.child.process.pid != before
    # Also one that goes while nothing is asked, as when the system ends it for its memory.
    client.app.state.ranker.child.end()
    assert post(ready(client), REQUEST).status_code == 200


def test_a_hanging_ranking_is_ended_and_the_next_works():
    with TestClient(service.create_app(StandIn, limit=1)) as client:
        process = ready(client).app.state.ranker.child.process
        started = time.monotonic()
        assert post(client, asking("sleep 60")).status_code == 504
        assert time.monotonic() - started < 10
        assert not process.is_alive()
        assert post(ready(client), REQUEST).status_code == 200


def test_health_answers_while_ranking_and_a_busy_service_says_so():
    with TestClient(service.create_app(StandIn, wait=0.5)) as client:
        ready(client)
        first = []
        thread = threading.Thread(target=lambda: first.append(post(client, asking("sleep 4")).status_code))
        thread.start()
        time.sleep(0.5)
        started = time.monotonic()
        assert client.get("/health").status_code == 200
        assert time.monotonic() - started < 1
        started = time.monotonic()
        assert post(client, REQUEST).status_code == 503
        assert time.monotonic() - started < 3
        thread.join()
        assert first == [200]


def test_no_work_for_a_client_that_has_gone():
    app = service.create_app(StandIn)

    async def run():
        async with app.router.lifespan_context(app):
            asked = []
            app.state.ranker.rank = lambda *args: asked.append(args) or (200, b"{}")
            messages = [{"type": "http.request", "body": b"{}", "more_body": False}, {"type": "http.disconnect"}]
            sent = []

            async def receive():
                return messages.pop(0) if messages else {"type": "http.disconnect"}

            async def send(message):
                sent.append(message)

            await app({"type": "http", "method": "POST", "path": "/rank", "headers": [], "query_string": b""}, receive, send)
            assert not asked
            assert sent[0]["status"] == 499

    asyncio.run(run())


def test_without_a_model_the_service_is_never_ok():
    with TestClient(service.create_app(no_model, wait=30)) as client:
        assert client.get("/health").status_code == 503
        assert post(client, REQUEST).status_code == 503
        assert client.get("/health").status_code == 503


def test_shutting_down_ends_the_child():
    with TestClient(service.create_app(StandIn)) as client:
        process = ready(client).app.state.ranker.child.process
    assert not process.is_alive()


def test_a_killed_parent_leaves_nothing_running(tmp_path):
    beats = tmp_path / "beats"
    code = f"""
from functools import partial
from devmind_ml import service
from test_service import StandIn
if __name__ == "__main__":
    service.Ranker(partial(StandIn, {str(beats)!r}), 60).rank({json.dumps(asking("sleep 60")).encode()!r}, False, 60)
"""
    here = Path(__file__).parent
    script = tmp_path / "parent.py"
    script.write_text(code, encoding="utf-8")
    parent = subprocess.Popen([sys.executable, str(script)], env={**os.environ, "PYTHONPATH": os.pathsep.join([str(here), str(here.parent)])})
    try:
        until = time.monotonic() + 60
        while not beats.exists():
            assert time.monotonic() < until and parent.poll() is None
            time.sleep(0.1)
    finally:
        parent.kill()
        parent.wait()
    time.sleep(2)
    last = beats.read_text()
    time.sleep(1)
    assert beats.read_text() == last


def test_a_saved_model_in_the_real_child(tmp_path, monkeypatch):
    from devmind_ml.features import build_table
    from devmind_ml.predictor import save

    names = build_table({"a.js": "1", "b.js": "1\n2"}, [], 1e12)[1]
    use = ["rank_lines", "rank_commits", "log_fixes"]
    assert set(use) <= set(names)
    data = np.random.default_rng(0).random((500, len(use)))
    model = lgb.train({"objective": "binary", "verbose": -1, "num_threads": 2}, lgb.Dataset(data, (data[:, 0] > 0.5).astype(int), feature_name=use), 5)
    save(tmp_path, "0.3.0-test", use, [model], {})
    monkeypatch.setenv("MODEL_DIR", str(tmp_path))
    files = [{"path": f"src/é🚀 {number}.js", "text": "const a = 1;\r\n" * (number + 1)} for number in range(30)]
    with TestClient(service.create_app()) as client:
        response = post(ready(client), {"now": 2000, "files": files, "commits": [COMMIT]}, packed=True)
        body = response.json()
        assert (response.status_code, body["version"]) == (200, "0.3.0-test")
        assert sorted(file["path"] for file in body["files"]) == sorted(file["path"] for file in files)
        assert body["files"][0]["score"] >= body["files"][-1]["score"]
