"""The saved model itself. Its folder is part of the repository."""

import shutil

import numpy as np
import pytest

from devmind_ml.features import DAY, build_table
from devmind_ml.predictor import DEFAULT_FOLDER, Predictor

NOW = 1_700_000_000_000


def project():
    files = {f"src/part{n}.js": "if (a) {\n  b()\n}\n" * (n + 1) for n in range(30)}
    commits = [{"time": NOW - n * DAY, "author": n % 3, "isFix": n % 4 == 0, "subject": "Work", "files": [f"src/part{n % 7 + 20}.js"], "all": 2} for n in range(1, 80)]
    return files, commits


def test_it_ranks_busy_large_files_first():
    model = Predictor.load()
    assert model.version == "0.3.0"
    files, commits = project()
    ranked = model.rank(files, commits, NOW)
    assert sorted(file["path"] for file in ranked) == sorted(files)
    assert {file["path"] for file in ranked[:3]} <= {f"src/part{n}.js" for n in range(20, 27)}
    assert ranked == model.rank(dict(reversed(files.items())), commits[::-1], NOW)


def test_the_test_and_the_service_score_the_same():
    model = Predictor.load()
    files, commits = project()
    paths, names, matrix = build_table(files, commits, NOW)
    stored = dict(zip(paths, model.score(matrix.astype(np.float32), names)))
    assert all(abs(file["score"] - stored[file["path"]]) < 1e-6 for file in model.rank(files, commits, NOW))


def test_a_changed_model_file_is_refused(tmp_path):
    shutil.copytree(DEFAULT_FOLDER, tmp_path / "model")
    with (tmp_path / "model" / "ranker0.txt").open("ab") as file:
        file.write(b" ")
    with pytest.raises(RuntimeError, match="ranker0"):
        Predictor.load(tmp_path / "model")
