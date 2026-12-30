"""python -m devmind_ml.exam <export folder> [--rehearsal]   The final test, by the rules in EXAM.md.

It runs once. The rehearsal does the same with known projects, to find mistakes in this script.
"""

import json
import sys
from datetime import datetime, timezone
from pathlib import Path


from .dataset import load
from .metrics import average, compare
from .predictor import DEFAULT_FOLDER, Predictor
from .projects import KNOWN, UNSEEN
from .ranker import ap_of, judge, small_model_scores, table


def main(folder: str, rehearsal: bool) -> None:
    result = DEFAULT_FOLDER / "exam.json"
    if result.exists() and not rehearsal:
        raise SystemExit("The final test has been run already.")
    projects = KNOWN if rehearsal else UNSEEN
    missing = [p for p in projects if not (Path(folder) / f"{p.replace('/', '_')}.snapshots.gz").exists()]
    if missing:
        raise SystemExit(f"Not exported yet: {', '.join(missing)}")
    predictor = Predictor.load()
    names, data = load(folder, projects, 4)
    rows = {
        "size x changes": judge(data, lambda s: s.x[:, names.index("rank_size_x_changes")]),
        "0.1.1": judge(data, small_model_scores),
        predictor.version: judge(data, lambda s: predictor.score(s.x, names)),
    }
    difference = compare(ap_of(rows[predictor.version]), ap_of(rows["0.1.1"]))
    print(table(rows))
    for project in data:
        print(f"{project.ljust(34)} {len(data[project])} snapshots  0.1.1 {rows['0.1.1'][project]['ap']:.3f}   {predictor.version} {rows[predictor.version][project]['ap']:.3f}")
    print(difference, "PASSED" if difference["low"] > 0 else "NOT PASSED")
    if not rehearsal:
        about = {"at": datetime.now(timezone.utc).isoformat(timespec="seconds"), "difference": difference, "means": {name: average(list(row.values())) for name, row in rows.items()}, "projects": rows}
        result.write_text(json.dumps(about, indent=1) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main(sys.argv[1], "--rehearsal" in sys.argv[2:])
