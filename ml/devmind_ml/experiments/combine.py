"""python -m devmind_ml.experiments.combine <export folder>   Does the network help the ranker on projects neither has learned from?"""

import json
import sys
from dataclasses import replace
from pathlib import Path

import numpy as np

from ..dataset import load
from ..features import _ranks
from ..projects import KNOWN
from ..ranker import ap_of, compare, cross_validate, judge, small_model_scores, table

LEARNED_BY_SMALL = 14


def summary(scores: list[float]) -> list[float]:
    """What the pieces of one file say together. An empty file has no pieces."""
    if not scores:
        return [-3.0, -3.0, -3.0, -3.0]
    ordered = np.sort(scores)[::-1]
    return [float(ordered[0]), float(ordered[:3].mean()), float(ordered.mean()), float(np.logaddexp.reduce(ordered))]


NET_NAMES = [f"{kind}_net_{name}" for kind in ("rank", "raw") for name in ("max", "top3", "mean", "sum")]


def with_net(snapshot, scores: dict[str, list[float]]):
    values = np.array([summary(scores[sha]) for sha in snapshot.texts])
    ranks = np.column_stack([_ranks(values[:, column]) for column in range(values.shape[1])])
    return replace(snapshot, x=np.hstack([snapshot.x, ranks, values]).astype(np.float32))


if __name__ == "__main__":
    folder = Path(sys.argv[1])
    names, data = load(folder, KNOWN, 3)
    done = {project: folder / "net" / f"{project.replace('/', '_')}.json" for project in data}
    data = {project: snapshots for project, snapshots in data.items() if done[project].exists()}
    joined = {p: [with_net(s, scores) for s in snapshots] for p, snapshots in data.items() for scores in [json.loads(done[p].read_text())]}
    wide = names + NET_NAMES
    print(f"{len(data)} projects")
    rows = {
        "0.1.1": judge(data, small_model_scores),
        "network alone, riskiest piece": judge(joined, lambda s: s.x[:, wide.index("raw_net_max")]),
        "network alone, all pieces": judge(joined, lambda s: s.x[:, wide.index("raw_net_sum")]),
        "LightGBM": cross_validate(data, list(range(len(names))), names),
        "LightGBM + network": cross_validate(joined, list(range(len(wide))), wide),
    }
    print(table(rows))
    small, plain, both = (ap_of(rows[name]) for name in ("0.1.1", "LightGBM", "LightGBM + network"))
    new = [project for project in KNOWN[LEARNED_BY_SMALL:] if project in data]
    for title, ours, theirs in (("LightGBM against 0.1.1", plain, small), ("both against 0.1.1", both, small), ("both against LightGBM alone", both, plain)):
        print(title, compare(ours, theirs))
        print("   only projects 0.1.1 did not learn from", compare({p: ours[p] for p in new}, theirs))
