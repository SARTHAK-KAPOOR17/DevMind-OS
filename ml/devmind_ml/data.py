"""Reads what server/ml/export.js wrote."""

import gzip
import json
from dataclasses import dataclass
from pathlib import Path


def _lines(path: Path):
    with gzip.open(path, "rt", encoding="utf-8", newline="\n") as file:
        for line in file.read().split("\n"):
            if line:
                yield json.loads(line)


@dataclass
class Project:
    name: str
    commits: list[dict]
    snapshots: list[dict]
    folder: Path

    def texts(self) -> dict[str, str]:
        return {row["sha"]: row["text"] for row in _lines(self.folder / f"{self.name}.texts.gz")}


def load_project(folder: str | Path, project: str) -> Project:
    folder, name = Path(folder), project.replace("/", "_")
    return Project(name, list(_lines(folder / f"{name}.commits.gz")), list(_lines(folder / f"{name}.snapshots.gz")), folder)
