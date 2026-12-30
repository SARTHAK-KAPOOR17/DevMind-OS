"""The same measures as server/ml/metrics.js, so that both models can be compared. Ties get their average result."""

import numpy as np

MEASURES = ("ap", "auc", "top20", "precision10", "lines20")


def _groups(scores, labels, lines):
    order = np.argsort(-scores, kind="stable")
    starts = np.flatnonzero(np.r_[True, np.diff(scores[order]) != 0])
    sizes = np.diff(np.r_[starts, len(scores)])
    return sizes, np.add.reduceat(labels[order], starts), np.add.reduceat(lines[order], starts)


def _hits(costs, positives, budget):
    before = np.cumsum(costs) - costs
    taken = np.clip(budget - before, 0, costs)
    return float(np.sum(np.divide(positives * taken, costs, out=np.zeros(len(costs)), where=costs > 0)))


def measure(scores, labels, lines) -> dict[str, float]:
    scores, labels, lines = (np.asarray(values, dtype=float) for values in (scores, labels, lines))
    sizes, positives, amounts = _groups(scores, labels, lines)
    total, all_positive = len(labels), labels.sum()
    negatives = total - all_positive
    above = found = precision = wins = 0.0
    for size, good in zip(sizes, positives):
        share, others = good / size, (good - 1) / (size - 1) if size > 1 else 0
        place = np.arange(1, size + 1)
        precision += float(np.sum(share * (found + 1 + (place - 1) * others) / (above + place)))
        clean = size - good
        wins += good * (negatives - (above - found) - clean + clean / 2)
        above, found = above + size, found + good
    return {
        "ap": precision / all_positive,
        "auc": wins / (all_positive * negatives) if negatives else 0.5,
        "top20": _hits(sizes, positives, np.ceil(total * 0.2)) / all_positive,
        "precision10": _hits(sizes, positives, 10) / min(10, total),
        "lines20": _hits(amounts, positives, 0.2 * lines.sum()) / all_positive,
    }


def average(results: list[dict[str, float]]) -> dict[str, float]:
    return {name: float(np.mean([result[name] for result in results])) for name in MEASURES}


def compare(ours: dict[str, float], theirs: dict[str, float], resamples: int = 10_000) -> dict[str, float]:
    """Mean difference over projects, with the middle 95% of what resampling the projects gives."""
    differences = np.array([ours[name] - theirs[name] for name in ours])
    picks = np.random.default_rng(17).integers(0, len(differences), (resamples, len(differences)))
    low, high = np.quantile(differences[picks].mean(axis=1), [0.025, 0.975])
    return {"mean": float(differences.mean()), "low": float(low), "high": float(high), "better": int((differences > 0).sum()), "projects": len(differences)}
