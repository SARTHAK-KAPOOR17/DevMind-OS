"""python -m devmind_ml.experiments.cross_net <export folder> <unixcoder folder> <fold | all>

Trains the network on every known project outside one fold and scores the files of that fold, so that the ranker only
ever sees scores for code the network did not learn from. `all` trains the final network on every known project.
"""

import json
import sys
import time
from pathlib import Path

import numpy as np
import torch

from . import net as network
from .chunks import split
from ..data import load_project
from ..metrics import measure
from ..projects import KNOWN
from ..ranker import folds_of

FOLDS = 4
MAX_PIECES_PER_PROJECT = 3000
MAX_PIECES_PER_FILE = 40


def usable(folder):
    return [p for p in KNOWN if (Path(folder) / f"{p.replace('/', '_')}.snapshots.gz").stat().st_size > 30]


def training_pieces(folder, projects):
    """A project weighs as much as the root of its number of pieces, and within each both answers weigh the same."""
    pieces, labels, weights = [], [], []
    for project in projects:
        rows = json.loads((Path(folder) / "pieces" / f"{project.replace('/', '_')}.json").read_text(encoding="utf-8"))
        if len(rows) > MAX_PIECES_PER_PROJECT:
            rows = [rows[i] for i in np.random.default_rng(3).permutation(len(rows))[:MAX_PIECES_PER_PROJECT]]
        good = sum(row["label"] for row in rows)
        if good < 10 or len(rows) - good < 10:
            continue
        share = np.sqrt(len(rows))
        for row in rows:
            pieces.append((row["path"], row["text"]))
            labels.append(row["label"])
            weights.append(share / (2 * (good if row["label"] else len(rows) - good)))
    weights = np.array(weights)
    return pieces, labels, weights / weights.mean()


def pieces_of(text):
    parts = [part for _, _, part in split(text)]
    if len(parts) > MAX_PIECES_PER_FILE:
        parts = [parts[i] for i in np.linspace(0, len(parts) - 1, MAX_PIECES_PER_FILE).round().astype(int)]
    return parts


def score_project(net, tokenizer, folder, project, device="cuda"):
    """Scores of the pieces of every text of a project, by the hash of the text."""
    source = load_project(folder, project)
    path_of = {file["text"]: file["path"] for snapshot in source.snapshots for file in snapshot["files"]}
    owners, pieces = [], []
    for sha, text in source.texts().items():
        for part in pieces_of(text):
            owners.append(sha)
            pieces.append((path_of[sha], part))
    values = network.score(net, network.encode(tokenizer, pieces), tokenizer.pad_token_id, device=device)
    result = {}
    for sha, value in zip(owners, values):
        result.setdefault(sha, []).append(round(float(value), 4))
    return result


def main(folder, pretrained, fold):
    folds = folds_of(usable(folder), FOLDS)
    held = [] if fold == "all" else folds[int(fold)]
    learned = [project for project in usable(folder) if project not in held]
    tokenizer = network.tokenizer_of(pretrained)
    pieces, labels, weights = training_pieces(folder, learned)
    print(f"fold {fold}: {len(pieces)} pieces from {len(learned)} projects, held back {', '.join(held)}", flush=True)
    net = network.train(network.pretrained(pretrained), network.encode(tokenizer, pieces), labels, weights, tokenizer.pad_token_id)
    target = Path(folder) / "net"
    target.mkdir(exist_ok=True)
    torch.save(net.half().state_dict(), target / f"{fold}.pt")
    net.float()
    torch.cuda.empty_cache()
    for project in held:
        pieces, labels, _ = training_pieces(folder, [project])
        if pieces:
            values = network.score(net, network.encode(tokenizer, pieces), tokenizer.pad_token_id)
            print(f"{project}: tells changed pieces from others with AUC {measure(values, labels, np.ones(len(labels)))['auc']:.3f}", flush=True)
        started = time.time()
        scores = score_project(net, tokenizer, folder, project)
        (target / f"{project.replace('/', '_')}.json").write_text(json.dumps(scores))
        print(f"{project}: {len(scores)} texts, {sum(map(len, scores.values()))} pieces, {time.time() - started:.0f} s", flush=True)


if __name__ == "__main__":
    main(*sys.argv[1:4])
