"""UniXcoder with one output: how much a piece of code looks like code that is about to be fixed."""

import json
import math
import time
from pathlib import Path

import numpy as np
import torch
from torch import nn
from transformers import RobertaConfig, RobertaModel, RobertaTokenizerFast

from .chunks import as_input

MAX_TOKENS = 512
FROZEN_LAYERS = 4


class RiskNet(nn.Module):
    def __init__(self, config: RobertaConfig):
        super().__init__()
        self.encoder = RobertaModel(config, add_pooling_layer=False)
        self.head = nn.Sequential(nn.Dropout(0.1), nn.Linear(config.hidden_size, 1))

    def forward(self, input_ids, attention_mask):
        hidden = self.encoder(input_ids=input_ids, attention_mask=attention_mask).last_hidden_state
        mask = attention_mask.unsqueeze(-1).to(hidden.dtype)
        return self.head((hidden * mask).sum(1) / mask.sum(1)).squeeze(-1)


def tokenizer_of(folder):
    tokenizer = RobertaTokenizerFast(vocab=str(Path(folder) / "vocab.json"), merges=str(Path(folder) / "merges.txt"))
    # Other versions of the library ignore these names and then turn every text into nothing, without a word.
    probe = "src/a.js\nfunction add(a, b) {\n\treturn a + b;\n}"
    if tokenizer.decode(tokenizer(probe)["input_ids"], skip_special_tokens=True) != probe:
        raise RuntimeError("The word list of the network was not read correctly.")
    return tokenizer


def pretrained(folder) -> RiskNet:
    config = RobertaConfig.from_json_file(str(Path(folder) / "config.json"))
    config.is_decoder = False
    net = RiskNet(config)
    # Only numbers are read from the file, never code.
    weights = torch.load(Path(folder) / "pytorch_model.bin", map_location="cpu", weights_only=True)
    weights = {name.removeprefix("roberta."): value for name, value in weights.items()}
    missing, _ = net.encoder.load_state_dict(weights, strict=False)
    missing = [name for name in missing if "position_ids" not in name and "token_type" not in name]
    if missing:
        raise RuntimeError(f"The saved model lacks {missing[:3]}")
    return net


def encode(tokenizer, pieces):
    """`pieces` are (path, text). Kept as lists: each batch is only as long as its longest piece."""
    return tokenizer([as_input(path, text) for path, text in pieces], truncation=True, max_length=MAX_TOKENS)["input_ids"]


def _batches(lengths, size, rng=None):
    """Pieces of similar length together, which saves most of the padding."""
    order = np.argsort(lengths + (rng.normal(0, 40, len(lengths)) if rng is not None else 0))
    groups = [order[at : at + size] for at in range(0, len(order), size)]
    return [groups[i] for i in rng.permutation(len(groups))] if rng is not None else groups


def _tensors(ids, rows, pad, device):
    length = max(len(ids[row]) for row in rows)
    values = torch.full((len(rows), length), pad, dtype=torch.long)
    for at, row in enumerate(rows):
        values[at, : len(ids[row])] = torch.tensor(ids[row])
    return values.to(device, non_blocking=True), (values != pad).long().to(device, non_blocking=True)


@torch.no_grad()
def score(net, ids, pad, size=16, device="cuda") -> np.ndarray:
    net.eval().to(device)
    result = np.zeros(len(ids), dtype=np.float32)
    for rows in _batches(np.array([len(item) for item in ids]), size):
        with torch.autocast(device, dtype=torch.float16, enabled=device == "cuda"):
            result[rows] = net(*_tensors(ids, rows, pad, device)).float().cpu().numpy()
    return result


def train(net, ids, labels, weights, pad, *, epochs=2, size=16, rate=2e-5, seed=1, limit_seconds=None, log=print):
    torch.manual_seed(seed)
    device, rng = "cuda", np.random.default_rng(seed)
    for part in (net.encoder.embeddings, *net.encoder.encoder.layer[:FROZEN_LAYERS]):
        part.requires_grad_(False)
    net.to(device).train()
    decayed = [p for n, p in net.named_parameters() if p.requires_grad and p.ndim > 1]
    others = [p for n, p in net.named_parameters() if p.requires_grad and p.ndim <= 1]
    optimizer = torch.optim.AdamW([{"params": decayed, "weight_decay": 0.01}, {"params": others, "weight_decay": 0.0}], lr=rate)
    lengths, labels, weights = np.array([len(item) for item in ids]), torch.tensor(labels, dtype=torch.float32), torch.tensor(weights, dtype=torch.float32)
    steps = epochs * math.ceil(len(ids) / size)
    schedule = torch.optim.lr_scheduler.LambdaLR(optimizer, lambda step: min((step + 1) / (0.06 * steps), max(0.0, (steps - step) / (0.94 * steps))))
    scaler, loss_of = torch.amp.GradScaler(), nn.BCEWithLogitsLoss(reduction="none")
    started, step, recent = time.time(), 0, []
    for _ in range(epochs):
        for rows in _batches(lengths, size, rng):
            with torch.autocast(device, dtype=torch.float16):
                losses = loss_of(net(*_tensors(ids, rows, pad, device)), labels[rows].to(device))
                loss = (losses * weights[rows].to(device)).mean()
            scaler.scale(loss).backward()
            scaler.unscale_(optimizer)
            nn.utils.clip_grad_norm_(net.parameters(), 1.0)
            scaler.step(optimizer)
            scaler.update()
            optimizer.zero_grad(set_to_none=True)
            schedule.step()
            step += 1
            recent.append(loss.item())
            if step % 500 == 0 or step == steps:
                spent = time.time() - started
                log(json.dumps({"step": step, "of": steps, "loss": round(float(np.mean(recent[-500:])), 4), "minutes": round(spent / 60, 1), "left": round(spent / step * (steps - step) / 60, 1)}), flush=True)
            if limit_seconds and time.time() - started > limit_seconds:
                log(f"stopped at the limit after {step} of {steps} steps", flush=True)
                return net
    return net
