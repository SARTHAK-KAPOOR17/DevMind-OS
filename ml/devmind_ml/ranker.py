"""The model over all signals of a file: a few LightGBM classifiers that differ only in their seed, averaged.

Tried on the known projects and no better: ranking objectives, the number of later fixes as the target, a linear model,
larger and smaller trees, and mixtures of these.
"""

import json
import sys
from collections import Counter
from pathlib import Path

import lightgbm as lgb
import numpy as np

from .metrics import MEASURES, average, compare, measure

SMALL_MODEL = Path(__file__).parents[2] / "server" / "src" / "bugRisk" / "model.json"
FOLDS = 8
SETTINGS = {
    "objective": "binary",
    "learning_rate": 0.03,
    "num_leaves": 15,
    "min_data_in_leaf": 200,
    "feature_fraction": 0.4,
    "bagging_fraction": 0.7,
    "bagging_freq": 1,
    "lambda_l2": 20.0,
    "num_threads": 4,
    "verbose": -1,
    "deterministic": True,
    "force_row_wise": True,
}
ROUNDS = 300
SEEDS = (1, 2, 3, 4, 5)


MAX_ROWS = 2500


def fit(snapshots, columns, names, settings=None, rounds=ROUNDS, seeds=SEEDS):
    """Every project counts the same, and of a very large snapshot a part says as much."""
    parts = [np.sort(np.random.default_rng(s.time // 1000).permutation(len(s.labels))[:MAX_ROWS]) for s in snapshots]
    rows = Counter()
    for snapshot, part in zip(snapshots, parts):
        rows[snapshot.project] += len(part)
    x = np.vstack([s.x[np.ix_(part, columns)] for s, part in zip(snapshots, parts)])
    y = np.concatenate([s.labels[part] for s, part in zip(snapshots, parts)])
    weights = np.concatenate([np.full(len(part), 1000 / rows[s.project]) for s, part in zip(snapshots, parts)])
    data = lgb.Dataset(x, y, weight=weights, feature_name=[names[c] for c in columns])
    return [lgb.train({**SETTINGS, **(settings or {}), "seed": seed}, data, rounds) for seed in seeds]


def predict(models, x):
    return np.mean([model.predict(x, raw_score=True, num_threads=SETTINGS["num_threads"]) for model in models], axis=0)


def small_model_scores(snapshot):
    model = json.loads(SMALL_MODEL.read_text(encoding="utf-8"))
    return ((snapshot.small_ranks - np.array(model["mean"])) / np.array(model["scale"])) @ np.array(model["weights"])


def judge(data, score):
    return {project: average([measure(score(s), s.labels, s.lines) for s in snapshots]) for project, snapshots in data.items()}


def folds_of(projects, folds=FOLDS):
    order = np.random.default_rng(5).permutation(sorted(projects))
    return [list(order[start::folds]) for start in range(folds)]


def cross_validate(data, columns, names, **options):
    results = {}
    for held in folds_of(data):
        models = fit([s for project, items in data.items() if project not in held for s in items], columns, names, **options)
        results.update(judge({project: data[project] for project in held}, lambda s: predict(models, s.x[:, columns])))
    return {project: results[project] for project in data}


def ap_of(results):
    return {project: values["ap"] for project, values in results.items()}


def table(rows):
    lines = [" " * 34 + "".join(name.rjust(13) for name in MEASURES)]
    for name, results in rows.items():
        mean = average(list(results.values()))
        lines.append(name.ljust(34) + "".join(f"{mean[key]:13.3f}" for key in MEASURES))
    return "\n".join(lines)


if __name__ == "__main__":
    from .dataset import load
    from .projects import KNOWN

    names, data = load(sys.argv[1], KNOWN)
    everything = list(range(len(names)))
    small = judge(data, small_model_scores)
    size = judge(data, lambda s: s.x[:, names.index("rank_size_x_changes")])
    ours = cross_validate(data, everything, names)
    print(table({"size x changes": size, "model 0.1.1 (trained on 14 of these)": small, "LightGBM": ours}))
    print("LightGBM against 0.1.1:", compare(ap_of(ours), ap_of(small)))
