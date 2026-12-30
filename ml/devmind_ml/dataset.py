"""Turns exported projects into one table per snapshot. The slow part is kept on disk."""

import hashlib
import json
import sys
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from . import features
from .data import load_project


@dataclass
class Snapshot:
    project: str
    time: int
    paths: list[str]
    texts: list[str]
    x: np.ndarray
    labels: np.ndarray
    lines: np.ndarray
    small_ranks: np.ndarray


def _version(folder: Path, name: str) -> str:
    digest = hashlib.sha1(Path(features.__file__).read_bytes())
    digest.update(str((folder / f"{name}.snapshots.gz").stat().st_mtime_ns).encode())
    return digest.hexdigest()[:12]


def build(folder: str, project: str) -> tuple[str, str]:
    name = project.replace("/", "_")
    target = Path(folder) / "tables" / f"{name}.{_version(Path(folder), name)}.npz"
    if not target.exists():
        source = load_project(folder, project)
        texts = source.texts()
        measured = {}
        arrays, about, names = {}, [], []
        for number, snapshot in enumerate(source.snapshots):
            files = {file["path"]: texts[file["text"]] for file in snapshot["files"]}
            shas = {file["path"]: file["text"] for file in snapshot["files"]}
            for path, sha in shas.items():
                if sha not in measured:
                    measured[sha] = features.text_features(files[path])
            commits = [source.commits[index] for index in snapshot["past"]]
            paths, names, matrix = features.build_table(files, commits, snapshot["time"], {path: measured[sha] for path, sha in shas.items()})
            row = {file["path"]: file for file in snapshot["files"]}
            arrays[f"x{number}"] = matrix.astype(np.float32)
            arrays[f"y{number}"] = np.array([row[path]["label"] for path in paths], dtype=np.int8)
            arrays[f"lines{number}"] = np.array([row[path]["raw"][2] for path in paths], dtype=np.int32)
            arrays[f"small{number}"] = np.array([row[path]["ranks"] for path in paths], dtype=np.float32)
            about.append({"time": snapshot["time"], "paths": paths, "texts": [shas[path] for path in paths]})
        target.parent.mkdir(exist_ok=True)
        for old in target.parent.glob(f"{name}.*.npz"):
            old.unlink()
        np.savez_compressed(target, about=json.dumps(about), names=json.dumps(names), **arrays)
    return project, str(target)


def load(folder: str, projects: list[str], workers: int = 4) -> tuple[list[str], dict[str, list[Snapshot]]]:
    with ProcessPoolExecutor(workers) as pool:
        built = list(pool.map(build, [folder] * len(projects), projects))
    names, result = [], {}
    for project, target in built:
        with np.load(target) as stored:
            about = json.loads(str(stored["about"]))
            if not about:
                continue
            names = json.loads(str(stored["names"]))
            result[project] = [Snapshot(project, item["time"], item["paths"], item["texts"], stored[f"x{n}"], stored[f"y{n}"], stored[f"lines{n}"], stored[f"small{n}"]) for n, item in enumerate(about)]
    return names, result


if __name__ == "__main__":
    from .projects import KNOWN

    names, data = load(sys.argv[1], KNOWN)
    print(len(data), "projects,", sum(map(len, data.values())), "snapshots,", sum(len(s.labels) for items in data.values() for s in items), "rows,", len(names), "features")
