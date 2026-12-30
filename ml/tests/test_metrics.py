import numpy as np

from devmind_ml.metrics import measure


def test_ties_give_the_mean_of_every_order():
    labels, lines = np.array([1, 0, 0, 1, 0]), np.array([5, 10, 1, 7, 3])
    rng = np.random.default_rng(0)
    orders = [measure(np.argsort(rng.permutation(5)).astype(float), labels, lines) for _ in range(4000)]
    tied = measure(np.zeros(5), labels, lines)
    for name in ("ap", "auc", "top20", "precision10"):
        assert abs(tied[name] - np.mean([order[name] for order in orders])) < 0.02


def test_a_perfect_order():
    result = measure([3, 2, 1, 0], [1, 1, 0, 0], [1, 1, 1, 1])
    assert (result["ap"], result["auc"]) == (1, 1)
