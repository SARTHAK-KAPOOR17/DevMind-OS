"""python -m devmind_ml.train <export folder>   Trains the final model on every known project and saves it."""

import sys

from .dataset import load
from .metrics import average, compare
from .predictor import DEFAULT_FOLDER, save
from .projects import KNOWN
from .ranker import ROUNDS, SEEDS, SETTINGS, ap_of, cross_validate, fit, judge, small_model_scores

VERSION = "0.3.0"


def main(folder: str) -> None:
    names, data = load(folder, KNOWN)
    columns = list(range(len(names)))
    held_out, small = cross_validate(data, columns, names), judge(data, small_model_scores)
    models = fit([s for snapshots in data.values() for s in snapshots], columns, names)
    about = {
        "settings": {**SETTINGS, "rounds": ROUNDS, "seeds": SEEDS},
        "projects": sorted(data),
        "rows": sum(len(s.labels) for snapshots in data.values() for s in snapshots),
        "held_out": {VERSION: average(list(held_out.values())), "0.1.1": average(list(small.values())), "difference": compare(ap_of(held_out), ap_of(small))},
    }
    save(DEFAULT_FOLDER, VERSION, names, models, about)
    print(about["held_out"])


if __name__ == "__main__":
    main(sys.argv[1])
