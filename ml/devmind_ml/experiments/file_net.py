"""python -m devmind_ml.experiments.file_net <export folder> <unixcoder folder> <fold | all> [steps]

Trains the network to say what LightGBM misses. Both scores are added, and the network only learns from pairs of files
of the same project at the same time, one that was fixed later and one that was not: what is typical for a whole project
teaches it nothing. LightGBM's own scores come from models that did not learn from the project in question either.
"""

import json
import sys
import time
from pathlib import Path

import numpy as np
import torch
from torch.nn.functional import softplus

from . import net as network
from ..dataset import load
from .digest import digest
from ..projects import KNOWN
from ..ranker import ap_of, compare, fit, folds_of, judge, predict, small_model_scores, table

FOLDS = 4
STEPS = 4000
PAIRS_FROM = 8
MAX_TOKENS = 384
RATE = 2e-5


def base_scores(learned, held, names):
    """LightGBM for every snapshot, always from models that never saw its project, nor any held-back one."""
    everything = list(range(len(names)))
    result = {}
    for part in folds_of(learned, 5):
        models = fit([s for p, items in learned.items() if p not in part for s in items], everything, names, seeds=(1, 2))
        result.update({(p, n): predict(models, s.x) for p in part for n, s in enumerate(learned[p])})
    models = fit([s for items in learned.values() for s in items], everything, names)
    result.update({(p, n): predict(models, s.x) for p, items in held.items() for n, s in enumerate(items)})
    return result


def digests(folder, data):
    from ..data import load_project

    result = {}
    for project, snapshots in data.items():
        texts = load_project(folder, project).texts()
        for snapshot in snapshots:
            for path, sha in zip(snapshot.paths, snapshot.texts):
                if (path, sha) not in result:
                    result[path, sha] = digest(path, texts[sha])
    return result


def train(net, learned, base, ids, pad, steps, seed=1):
    rng, device = np.random.default_rng(seed), "cuda"
    torch.manual_seed(seed)
    for part in (net.encoder.embeddings, *net.encoder.encoder.layer[: network.FROZEN_LAYERS]):
        part.requires_grad_(False)
    net.to(device).train()
    optimizer = torch.optim.AdamW([p for p in net.parameters() if p.requires_grad], lr=RATE, weight_decay=0.01)
    schedule = torch.optim.lr_scheduler.LambdaLR(optimizer, lambda step: min((step + 1) / (0.08 * steps), max(0.0, (steps - step) / (0.92 * steps))))
    scaler = torch.amp.GradScaler()
    projects = list(learned)
    chance = np.sqrt([min(4000, sum(int(s.labels.sum()) for s in learned[p])) for p in projects])
    started, recent = time.time(), []
    for step in range(1, steps + 1):
        project = projects[rng.choice(len(projects), p=chance / chance.sum())]
        number = int(rng.integers(len(learned[project])))
        snapshot = learned[project][number]
        good, bad = np.flatnonzero(snapshot.labels), np.flatnonzero(snapshot.labels == 0)
        if not len(bad):
            continue
        scores = base[project, number]
        # Mostly files that LightGBM finds risky: the order at the top is what counts.
        near = np.exp((scores[bad] - scores[bad].max()) / 2)
        good = rng.choice(good, min(PAIRS_FROM, len(good)), replace=False)
        bad = rng.choice(bad, min(PAIRS_FROM, len(bad)), replace=False, p=near / near.sum())
        rows = np.concatenate([good, bad])
        with torch.autocast(device, dtype=torch.float16):
            output = net(*network._tensors(ids, [(snapshot.paths[r], snapshot.texts[r]) for r in rows], pad, device)).float()
        total = output + torch.tensor(scores[rows], dtype=torch.float32, device=device)
        loss = softplus(total[len(good) :][None] - total[: len(good)][:, None]).mean() + 0.01 * output.square().mean()
        without = softplus(torch.tensor(scores[bad][None] - scores[good][:, None])).mean().item()
        scaler.scale(loss).backward()
        scaler.unscale_(optimizer)
        torch.nn.utils.clip_grad_norm_(net.parameters(), 1.0)
        scaler.step(optimizer)
        scaler.update()
        optimizer.zero_grad(set_to_none=True)
        schedule.step()
        recent.append((loss.item(), without))
        if step % 250 == 0:
            mean = np.mean(recent[-500:], axis=0)
            spent = time.time() - started
            print(json.dumps({"step": step, "of": steps, "loss": round(mean[0], 4), "without the network": round(mean[1], 4), "left": round(spent / step * (steps - step) / 60, 1)}), flush=True)
    return net


def main(folder, pretrained, fold, steps=STEPS):
    names, data = load(folder, KNOWN, 2)
    folds = folds_of(data, FOLDS)
    held = {} if fold == "all" else {p: data[p] for p in folds[int(fold)]}
    learned = {p: items for p, items in data.items() if p not in held}
    base = base_scores(learned, held, names)
    tokenizer = network.tokenizer_of(pretrained)
    texts = digests(folder, data)
    keys = list(texts)
    ids = dict(zip(keys, tokenizer([texts[key] for key in keys], truncation=True, max_length=MAX_TOKENS)["input_ids"]))
    print(f"fold {fold}: {len(learned)} projects, {len(keys)} files, {np.mean([len(i) for i in ids.values()]):.0f} tokens each, held back {', '.join(held)}", flush=True)
    net = train(network.pretrained(pretrained), learned, base, ids, tokenizer.pad_token_id, int(steps))
    target = Path(folder) / "file-net"
    target.mkdir(exist_ok=True)
    torch.save({name: value.half() for name, value in net.state_dict().items()}, target / f"{fold}.pt")
    torch.cuda.empty_cache()
    extra = {}
    for project, snapshots in held.items():
        wanted = sorted({key for s in snapshots for key in zip(s.paths, s.texts)})
        found = dict(zip(wanted, network.score(net, [ids[key] for key in wanted], tokenizer.pad_token_id)))
        for number, s in enumerate(snapshots):
            extra[project, number] = np.array([found[key] for key in zip(s.paths, s.texts)])
    np.savez(target / f"{fold}.npz", **{f"{kind}|{p}|{n}": values[p, n] for kind, values in (("base", base), ("net", extra)) for p, n in extra})
    if held:
        place = {id(s): (p, n) for p, items in held.items() for n, s in enumerate(items)}
        rows = {"0.1.1": judge(held, small_model_scores), "LightGBM": judge(held, lambda s: base[place[id(s)]]), "network alone": judge(held, lambda s: extra[place[id(s)]]), "both": judge(held, lambda s: base[place[id(s)]] + extra[place[id(s)]])}
        print(table(rows))
        print("both against LightGBM", compare(ap_of(rows["both"]), ap_of(rows["LightGBM"])))


if __name__ == "__main__":
    main(*sys.argv[1:])
