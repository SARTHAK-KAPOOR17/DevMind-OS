"""The finished model: the rankers, and the network if the saved model has one."""

import hashlib
import json
from pathlib import Path

import lightgbm as lgb
import numpy as np

from .features import build_table
from .ranker import predict

DEFAULT_FOLDER = Path(__file__).parents[1] / "model"


class Predictor:
    def __init__(self, about: dict, models: list[lgb.Booster]):
        self.version = about["version"]
        self.names = about["features"]
        self.models = models

    @classmethod
    def load(cls, folder: str | Path | None = None) -> "Predictor":
        folder = Path(folder or DEFAULT_FOLDER)
        about = json.loads((folder / "model.json").read_text(encoding="utf-8"))
        models = []
        for name, digest in about["files"].items():
            content = (folder / name).read_bytes().replace(b"\r\n", b"\n")
            if hashlib.sha256(content).hexdigest() != digest:
                raise RuntimeError(f"{name} is not the file this model was saved with.")
            models.append(lgb.Booster(model_str=content.decode("utf-8")))
        return cls(about, models)

    def score(self, matrix: np.ndarray, names: list[str]) -> np.ndarray:
        place = {name: at for at, name in enumerate(names)}
        missing = [name for name in self.names if name not in place]
        if missing:
            raise RuntimeError(f"The model needs signals this version does not have: {missing[:3]}")
        return predict(self.models, matrix[:, [place[name] for name in self.names]].astype(np.float32))

    def rank(self, files: dict[str, str], commits: list[dict], now: float) -> list[dict]:
        """All files, the likeliest first. The score only orders them, it is not a chance."""
        paths, names, matrix = build_table(files, commits, now)
        scores = self.score(matrix, names)
        order = sorted(range(len(paths)), key=lambda at: (-scores[at], paths[at]))
        return [{"path": paths[at], "score": round(float(scores[at]), 6)} for at in order]


def save(folder: str | Path, version: str, names: list[str], models: list[lgb.Booster], about: dict) -> None:
    folder = Path(folder)
    folder.mkdir(parents=True, exist_ok=True)
    files = {}
    for number, model in enumerate(models):
        content = model.model_to_string().encode("utf-8")
        (folder / f"ranker{number}.txt").write_bytes(content)
        files[f"ranker{number}.txt"] = hashlib.sha256(content).hexdigest()
    (folder / "model.json").write_text(json.dumps({"version": version, "features": names, "files": files, **about}, indent=2) + "\n", encoding="utf-8")
