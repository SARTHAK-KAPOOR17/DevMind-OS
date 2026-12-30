"""python -m devmind_ml.experiments.make_pieces <export folder> <clones>   Writes the training pieces of all known projects."""

import json
import sys
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

from .chunks import fixed_pieces
from ..data import load_project
from ..projects import KNOWN


def one(job):
    folder, clones, project = job
    name = project.replace("/", "_")
    target = Path(folder) / "pieces" / f"{name}.json"
    if not target.exists():
        rows = fixed_pieces(Path(clones) / f"{name}.git", load_project(folder, project).commits)
        target.parent.mkdir(exist_ok=True)
        target.write_text(json.dumps(rows), encoding="utf-8")
    rows = json.loads(target.read_text(encoding="utf-8"))
    return project, len(rows), sum(row["label"] for row in rows)


if __name__ == "__main__":
    jobs = [(sys.argv[1], sys.argv[2], project) for project in KNOWN if (Path(sys.argv[1]) / f"{project.replace('/', '_')}.snapshots.gz").exists()]
    with ProcessPoolExecutor(5) as pool:
        done = list(pool.map(one, jobs))
    print("\n".join(f"{project}: {rows} pieces, {good} changed by a fix" for project, rows, good in done))
    print("all:", sum(rows for _, rows, _ in done), "pieces,", sum(good for _, _, good in done), "changed by a fix")
