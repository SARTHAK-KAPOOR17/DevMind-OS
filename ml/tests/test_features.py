import time

import numpy as np
import pytest

from devmind_ml.features import DAY, build_table, import_graph, text_features

NOW = 1_700_000_000_000


def commit(age, files, author=1, is_fix=False, subject="Work"):
    return {"time": NOW - age * DAY, "author": author, "isFix": is_fix, "subject": subject, "files": files, "all": len(files)}


def table(files, commits=()):
    paths, names, matrix = build_table(files, list(commits), NOW)
    assert np.isfinite(matrix).all()
    return lambda path, name: matrix[paths.index(path), names.index(name)]


@pytest.mark.parametrize(
    "text",
    ["\n" * 1_000_000, "from " + "." * 500_000, ("from " + "." * 5000 + "\n") * 100, "import " + " " * 500_000, "import(" * 100_000, "from '" * 100_000, "import a," * 60_000,
     "from . import " + "a," * 300_000, "/" * 500_000, "(" * 500_000, "\t" * 500_000 + "x", "if " * 200_000, "'" * 500_000, "require(" + "\n" * 500_000, "from" + "\n" * 500_000],
    ids=lambda text: repr(text[:12]),
)
@pytest.mark.parametrize("path", ["a.py", "a.js"])
def test_hostile_text_is_read_in_reasonable_time(path, text):
    started = time.perf_counter()
    table({path: text, "b.py": "import a"})
    assert time.perf_counter() - started < 5


def test_web_imports():
    files = {
        "src/App.vue": "import Card from './Card.vue'\nimport { x } from '../lib/x.js'\nimport './style'",
        "src/Card.vue": "const y = require('./parts')\nconst z = await import('./lazy')",
        "src/style.ts": "import type { T } from './type'\nimport type { K } from 'type'",
        "src/lazy.ts": "", "src/type.ts": "", "src/parts/index.ts": "", "lib/x.ts": "",
    }
    graph = import_graph(files)
    assert graph["src/App.vue"] == {"src/Card.vue", "lib/x.ts", "src/style.ts"}
    assert graph["src/Card.vue"] == {"src/parts/index.ts", "src/lazy.ts"}
    assert graph["src/style.ts"] == {"src/type.ts"}


def test_python_imports():
    files = {
        "src/app/main.py": "import os, app.db as db\nfrom . import util\nfrom .models import User\nfrom ..other import thing\nfrom app import cli",
        "src/app/__init__.py": "", "src/app/db.py": "", "src/app/util.py": "", "src/app/models/__init__.py": "", "src/other.py": "", "src/app/cli.py": "",
    }
    assert import_graph(files)["src/app/main.py"] == {"src/app/db.py", "src/app/util.py", "src/app/models/__init__.py", "src/other.py", "src/app/cli.py"}
    assert import_graph({"a.py": "from .......... import b", "b.py": ""})["a.py"] == {"b.py"}


def test_windows_line_ends_change_nothing():
    text = "import a\n\ndef f(x):\n    if x:\n        return 1\n"
    assert text_features(text) == text_features(text.replace("\n", "\r\n"))


def test_edges():
    value = table({"empty.js": "", "long.js": "x" * 3_000_000, "one.py": "a = 1"})
    assert value("empty.js", "rank_commits") == value("one.py", "rank_commits") == 0.5
    table({"only.js": "x"})


def test_only_the_last_two_years_and_nothing_later_count():
    files = {"a.js": "x", "b.js": "y"}
    base = [commit(10, ["a.js"]), commit(20, ["b.js"], is_fix=True)]
    outside = [commit(-1, ["a.js"], is_fix=True), commit(731, ["a.js"], is_fix=True)]
    one, two = build_table(files, base, NOW), build_table(files, base + outside, NOW)
    assert (one[2] == two[2]).all()


def test_large_commits_say_nothing_about_a_file():
    files = {f"{n}.js": "x" for n in range(40)}
    assert table(files, [commit(5, list(files))])("0.js", "log_commits") == 0
