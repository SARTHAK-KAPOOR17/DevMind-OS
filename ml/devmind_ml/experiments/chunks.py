"""Pieces of code small enough for the neural network, and which of them a bug fix changed."""

import difflib
import hashlib
import os
import subprocess
from collections import defaultdict
from pathlib import Path

import numpy as np

MAX_LINES = 48
MIN_LINES = 12
MAX_FIX_FILES = 4
MAX_FIX_LINES = 60
MAX_FIXES = 1200
PER_FIX_OTHERS = 3


def split(text: str) -> list[tuple[int, int, str]]:
    """(first line, last line, text), cut where the code is least nested, so mostly between functions."""
    lines = text.replace("\r\n", "\n").rstrip("\n").split("\n")
    pieces, start = [], 0
    while start < len(lines):
        end = min(len(lines), start + MAX_LINES)
        if end < len(lines):
            def nesting(at):
                line = lines[at]
                indent = 99 if not line.strip() else len(line) - len(line.lstrip())
                closing = line.lstrip()[:1] in (")", "]", "}")
                return (indent + (1 if closing else 0) - (0.5 if not lines[at - 1].strip() else 0), -at)

            end = min(range(start + MIN_LINES, end + 1), key=nesting)
        pieces.append((start + 1, end, "\n".join(lines[start:end])))
        start = end
    return pieces


def as_input(path: str, text: str) -> str:
    return f"{path}\n{text}"


def _git(directory: Path, *args: str, feed: bytes | None = None) -> bytes:
    command = ["git", f"--git-dir={directory}", "-c", "core.quotepath=false", "-c", "core.fsmonitor=false", *args]
    return subprocess.run(command, input=feed, capture_output=True, check=True, env={**os.environ, "GIT_NO_LAZY_FETCH": "1"}).stdout


def _contents(directory: Path, shas: list[str]) -> dict[str, str]:
    output, at, found = _git(directory, "cat-file", "--batch", feed="".join(f"{sha}\n" for sha in shas).encode()), 0, {}
    for sha in shas:
        end = output.index(b"\n", at)
        header, at = output[at:end].split(b" "), end + 1
        if header[1] != b"blob":
            continue
        size = int(header[2])
        found[sha] = output[at : at + size].decode("utf-8", "replace")
        at += size + 1
    return found


def changed_lines(before: str, after: str) -> set[int]:
    """Lines of `before` that the change touched; for a pure insertion the line it follows."""
    a, b = before.split("\n"), after.split("\n")
    lines = set()
    for kind, start, end, _, _ in difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes():
        if kind != "equal":
            lines.update(range(start + 1, end + 1) if end > start else [max(1, start)])
    return lines


def fixed_pieces(directory: Path, commits: list[dict], seed: int = 1) -> list[dict]:
    """The code right before each fix: the pieces it changed (1) and a few others of the same files (0)."""
    fixes = [c for c in commits if c["isFix"] and 0 < len(c["files"]) <= MAX_FIX_FILES]
    rng = np.random.default_rng(seed)
    if len(fixes) > MAX_FIXES:
        fixes = [fixes[i] for i in sorted(rng.permutation(len(fixes))[:MAX_FIXES])]
    wanted = {c["hash"]: set(c["files"]) for c in fixes}
    if not wanted:
        return []
    raw = _git(directory, "log", "--no-walk", "--stdin", "--raw", "--no-abbrev", "--no-renames", "--format=>%H", feed="".join(f"{h}\n" for h in wanted).encode()).decode("utf-8", "replace")
    changes, commit = [], None
    for line in raw.split("\n"):
        if line.startswith(">"):
            commit = line[1:]
        elif line.startswith(":"):
            about, path = line.split("\t", 1)
            _, _, old, new, status = about.split(" ")
            if status == "M" and path in wanted.get(commit, ()):
                changes.append((commit, path, old, new))
    texts = _contents(directory, sorted({sha for _, _, old, new in changes for sha in (old, new)}))
    rows, seen = [], set()
    for commit, path, old, new in changes:
        if old not in texts or new not in texts or len(texts[old]) > 200_000 or texts[old].count("\n") > 4000:
            continue
        touched = changed_lines(texts[old], texts[new])
        if not touched or len(touched) > MAX_FIX_LINES:
            continue
        hit, others = [], []
        for first, last, text in split(texts[old]):
            (hit if any(first <= line <= last for line in touched) else others).append(text)
        if len(others) > PER_FIX_OTHERS:
            others = [others[i] for i in rng.permutation(len(others))[:PER_FIX_OTHERS]]
        for label, group in ((1, hit), (0, others)):
            for text in group:
                key = hashlib.sha1(f"{label}{text}".encode()).digest()
                if key not in seen:
                    seen.add(key)
                    rows.append({"path": path, "text": text, "label": label})
    return rows
