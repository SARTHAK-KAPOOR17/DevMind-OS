"""A file in few words: where it is, what it uses and defines, and its most tangled part. Short enough for one look by
the network, however long the file is."""

import re

from ..features import BRANCH, COMMENT, IMPORT

MAX_CHARS = 1500
WINDOW = 24
DEFINES = re.compile(r"\s*(?:(?:export|default|public|private|protected|static|async|abstract|final|override|open|internal|data)\s+)*(?:class|interface|enum|struct|trait|module|function|def|func|fun|fn|type)\b|\s*(?:export\s+)?(?:const|let|var)\s+\w+\s*=\s*(?:async\s*)?(?:\(|function\b|\w+\s*=>)|\s*@\w+")


def digest(path: str, text: str) -> str:
    lines = [line[:160].rstrip() for line in text.replace("\r\n", "\n").split("\n")[:20_000]]
    lines = [line for line in lines if line.strip() and not COMMENT.match(line)]
    imports = [line.strip()[:90] for line in lines if IMPORT.match(line)][:8]
    defined = [line[:110] for line in lines if DEFINES.match(line)]
    depth = [len(line) - len(line.lstrip()) for line in lines]
    weights = [len(BRANCH.findall(line)) * (2 + min(depth[at], 24) / 4) for at, line in enumerate(lines)]
    best, now, top = 0, sum(weights[:WINDOW]), sum(weights[:WINDOW])
    for start in range(1, max(1, len(lines) - WINDOW + 1)):
        now += weights[start + WINDOW - 1] - weights[start - 1]
        if now > top + 1e-9:
            best, top = start, now
    head = "\n".join([f"{path} {len(lines)} lines", *imports])[:500]
    outline = "\n".join(defined)[:450]
    return f"{head}\n{outline}\n...\n" + "\n".join(lines[best : best + WINDOW])[: MAX_CHARS - len(head) - len(outline)]
