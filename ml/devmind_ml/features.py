"""What the model knows about a file: its text, its history and its place among the other files.

The same function serves training and the running service. It only uses what the app has for a connected repository:
the files as scanned, and time, author, message and file names of each commit of the last two years.
"""

import math
import posixpath
import re
from collections import Counter, defaultdict

import numpy as np

DAY = 24 * 60 * 60 * 1000
LOOK_BACK = 730
MAX_FILES_PER_COMMIT = 30
WINDOWS = (30, 90, 365)

WORD = re.compile(r"[A-Za-z_$][\w$]*")
BRANCH = re.compile(r"\b(?:if|elif|for|foreach|while|case|catch|except|rescue|when|unless|select)\b|&&|\|\||\?\?")
FUNCTION = re.compile(r"\b(?:function|def|func|fun|fn)\b|=>")
COMMENT = re.compile(r"^\s*(?://|#|/\*|\*)")
IMPORT = re.compile(r"""^\s*(?:import\b|from\s+\S+\s+import\b|(?:const|let|var)\s.*\brequire\(|use\s|require\b)""")
# Strangers' code is read here. Neither expression may look at the same characters again and again: the spaces before
# `from` stay on their line, and dots are matched in one way only.
QUOTED = re.compile(r"""\b(?:from\s*|import\s*|require\(\s*|import\(\s*)['"](\.{1,2}/[^'"\n]+)['"]""")
PYTHON = re.compile(r"^[ \t]*(?:from[ \t]+([\w.]+)[ \t]+import[ \t]+\(?([^\n#;]*)|import[ \t]+([^\n#;]+))", re.M)
TEXT_SIGNS = {
    "awaits": re.compile(r"\bawait\b|\.then\(|\bgo\s+func|\basyncio\b"),
    "error_handling": re.compile(r"\b(?:try|catch|except|finally|rescue|recover)\b"),
    "raises": re.compile(r"\b(?:throw|raise|panic)\b"),
    "todos": re.compile(r"\b(?:TODO|FIXME|HACK|XXX)\b"),
    "nulls": re.compile(r"\b(?:null|undefined|None|nil)\b|\?\."),
    "casts": re.compile(r"\bas\s+any\b|@ts-ignore|@ts-expect-error|type:\s*ignore|\bany\b"),
    "numbers": re.compile(r"(?<![\w.])\d{2,}(?![\w.])"),
    "regexes": re.compile(r"\bre\.\w+\(|new RegExp|\.(?:replace|match|test|exec)\("),
}
LANGUAGES = {"ts": 0, "tsx": 0, "js": 1, "jsx": 1, "mjs": 1, "cjs": 1, "py": 2, "go": 3, "java": 4, "kt": 4, "rb": 5, "php": 6, "cs": 7, "rs": 8, "swift": 9, "vue": 1, "svelte": 1}


def text_features(text: str) -> dict[str, float]:
    """Everything that follows from the text of one file alone."""
    text = text.replace("\r\n", "\n")
    lines = text.split("\n")
    code = [line for line in lines if line.strip() and not COMMENT.match(line)]
    indents = [len(line) - len(line.lstrip(" \t")) + 3 * (len(line) - len(line.lstrip("\t"))) for line in code]
    steps = sorted(indent for indent in indents if indent >= 2)
    unit = min(8, steps[len(steps) // 10]) if steps else 4
    depths = [indent // unit for indent in indents]
    branches = [len(BRANCH.findall(line)) for line in code]
    words = WORD.findall(text)
    size = max(1, len(code))
    values = {
        "lines": len(lines),
        "code_lines": len(code),
        "comment_share": 1 - len(code) / max(1, sum(1 for line in lines if line.strip())),
        "mean_line": sum(map(len, code)) / size,
        "longest_line": max(map(len, code), default=0),
        "mean_depth": sum(depths) / size,
        "deepest": max(depths, default=0),
        "branches": sum(branches),
        "complexity": sum(count * (1 + depth) for count, depth in zip(branches, depths)),
        "branch_density": sum(branches) / size,
        "functions": len(FUNCTION.findall(text)),
        "imports": sum(1 for line in code if IMPORT.match(line)),
        "words": len(words),
        "different_words": len(set(words)),
    }
    values.update({name: len(sign.findall(text)) for name, sign in TEXT_SIGNS.items()})
    return values


def _web_target(file: str, target: str, known: dict[str, str]) -> str | None:
    base = posixpath.normpath(posixpath.join(posixpath.dirname(file), target))
    return known.get(base) or known.get(re.sub(r"\.[cm]?[jt]sx?$", "", base)) or known.get(f"{base}/index")


def _python_targets(file: str, text: str, known: dict[str, str]):
    def find(name):
        return known.get(name) or known.get(f"{name}/__init__")

    for module, names, plain in PYTHON.findall(text):
        for part in plain.split(",") if plain else ():
            name = part.split()[0].replace(".", "/") if part.split() else ""
            yield find(name) or find(f"src/{name}")
        if not module:
            continue
        dots = len(module) - len(module.lstrip("."))
        name = module.lstrip(".").replace(".", "/")
        if dots:
            folder = file
            for _ in range(min(dots, file.count("/") + 1)):
                folder = posixpath.dirname(folder)
            bases = [posixpath.join(folder, name) if name else folder]
        else:
            bases = [name, f"src/{name}"]
        # `from package import part` can mean a file of the package or a name in its __init__.
        parts = [part.split()[0] for part in names.replace(")", "").split(",")[:50] if part.split()]
        for base in bases:
            inside = [found for part in parts if (found := known.get(posixpath.join(base, part)))]
            yield from inside or [find(base) if base else None]


def import_graph(files: dict[str, str]) -> dict[str, set[str]]:
    """Which file of the project imports which, as far as the names in the text tell."""
    without_ending = {re.sub(r"\.[^./]+$", "", path): path for path in files}
    python = {name: path for name, path in without_ending.items() if path.endswith(".py")}
    known = {**without_ending, **{path: path for path in files}}
    graph = {}
    for path, text in files.items():
        if path.endswith(".py"):
            targets = set(_python_targets(path, text, python))
        else:
            targets = {_web_target(path, target, known) for target in QUOTED.findall(text)}
        graph[path] = {target for target in targets if target and target != path}
    return graph


def _history(commits: list[dict], paths: set[str], now: float) -> dict[str, dict[str, float]]:
    """`commits` with time, author, isFix, subject, files (source files only) and all (how many files in total)."""
    recent = [commit for commit in commits if now - LOOK_BACK * DAY < commit["time"] <= now]
    counted = [commit for commit in recent if len(commit["files"]) <= MAX_FILES_PER_COMMIT]
    touched = defaultdict(list)
    for commit in counted:
        for file in commit["files"]:
            if file in paths:
                touched[file].append(commit)
    everyone = Counter(commit["author"] for commit in counted)
    fixes_in = defaultdict(int)
    for commit in counted:
        if commit["isFix"]:
            for folder in {posixpath.dirname(file) for file in commit["files"]}:
                fixes_in[folder] += 1
    fixed_with = {file: sum(1 for commit in entries if commit["isFix"]) for file, entries in touched.items()}

    result = {}
    for path in paths:
        entries = touched.get(path, [])
        ages = [(now - commit["time"]) / DAY for commit in entries]
        fixes = [age for age, commit in zip(ages, entries) if commit["isFix"]]
        authors = Counter(commit["author"] for commit in entries)
        weights = [0.5 ** (age / 90) for age in ages]
        gaps = np.diff(sorted(ages)) if len(ages) > 1 else np.array([LOOK_BACK])
        partners = Counter(file for commit in entries for file in commit["files"] if file != path)
        values = {
            "commits": len(entries),
            "weighted_changes": sum(weights),
            "fixes": len(fixes),
            "weighted_fixes": sum(0.5 ** (age / 90) for age in fixes),
            "slow_fixes": sum(0.5 ** (age / 365) for age in fixes),
            "fix_share": (len(fixes) + 0.5) / (len(entries) + 2),
            "since_change": min(ages, default=LOOK_BACK),
            "since_fix": min(fixes, default=LOOK_BACK),
            "first_seen": max(ages, default=0),
            "median_gap": float(np.median(gaps)),
            "authors": len(authors),
            "main_author_share": max(authors.values(), default=0) / max(1, len(entries)),
            "author_entropy": -sum(n / len(entries) * math.log(n / len(entries)) for n in authors.values()) if entries else 0,
            "rare_authors": sum(1 for commit in entries if everyone[commit["author"]] <= 3),
            "files_together": sum(len(commit["files"]) for commit in entries) / max(1, len(entries)),
            "alone": sum(1 for commit in entries if len(commit["files"]) == 1),
            "partners": len(partners),
            "partner_fixes": sum(count * fixed_with.get(file, 0) for file, count in partners.most_common(20)) / max(1, len(entries)),
            "folder_fixes": fixes_in[posixpath.dirname(path)],
            "reverts": sum(1 for commit in entries if re.match(r"revert\b", commit["subject"], re.I)),
            "features": sum(1 for commit in entries if re.match(r"(?:feat|add|implement|support)", commit["subject"], re.I)),
            "refactors": sum(1 for commit in entries if re.match(r"(?:refactor|clean|rename|move)", commit["subject"], re.I)),
        }
        values.update({f"commits_{days}": sum(1 for age in ages if age <= days) for days in WINDOWS})
        values.update({f"fixes_{days}": sum(1 for age in fixes if age <= days) for days in WINDOWS})
        result[path] = values
    return result


def _ranks(column: np.ndarray) -> np.ndarray:
    """Position of each value among all, 0 to 1. Equal values share the average place."""
    _, inverse, counts = np.unique(column, return_inverse=True, return_counts=True)
    ends = np.cumsum(counts)
    return ((ends - counts + ends - 1) / 2 / max(1, len(column) - 1))[inverse]


def build_table(files: dict[str, str], commits: list[dict], now: float, text_cache: dict[str, dict] | None = None, extra: dict[str, dict] | None = None):
    """One row per file: ranks within the project, a few raw values, and the shape of the project. Returns paths, names, matrix."""
    paths = sorted(files)
    history = _history(commits, set(paths), now)
    graph = import_graph(files)
    used_by = Counter(target for targets in graph.values() for target in targets)
    rows = []
    for path in paths:
        text = (text_cache or {}).get(path) or text_features(files[path])
        neighbours = graph[path]
        rows.append(
            {
                **text,
                **history[path],
                "uses": len(graph[path]),
                "used_by": used_by[path],
                "neighbour_changes": sum(history[other]["weighted_changes"] for other in neighbours) / max(1, len(neighbours)),
                "neighbour_fixes": sum(history[other]["fixes"] for other in neighbours) / max(1, len(neighbours)),
                "path_depth": path.count("/"),
                "folder_size": 0,
                "size_x_changes": text["lines"] * (1 + history[path]["commits"]),
                "churn_x_complexity": text["complexity"] * history[path]["weighted_changes"],
                **((extra or {}).get(path) or {}),
            }
        )
    folders = Counter(posixpath.dirname(path) for path in paths)
    for path, row in zip(paths, rows):
        row["folder_size"] = folders[posixpath.dirname(path)]
    names = list(rows[0])
    raw = np.array([[row[name] for name in names] for row in rows], dtype=np.float64)
    ranks = np.column_stack([_ranks(raw[:, column]) for column in range(raw.shape[1])])
    recent = [commit for commit in commits if now - LOOK_BACK * DAY < commit["time"] <= now]
    shape = np.array([math.log(len(paths)), math.log1p(len(recent)), sum(commit["isFix"] for commit in recent) / max(1, len(recent)), len({commit["author"] for commit in recent}) / max(1, len(recent))])
    language = np.array([[LANGUAGES.get(path.rsplit(".", 1)[-1].lower(), 1)] for path in paths], dtype=np.float64)
    matrix = np.hstack([ranks, np.log1p(np.maximum(0, raw)), np.tile(shape, (len(paths), 1)), language])
    return paths, [f"rank_{name}" for name in names] + [f"log_{name}" for name in names] + ["project_files", "project_commits", "project_fix_share", "project_authors", "language"], matrix
