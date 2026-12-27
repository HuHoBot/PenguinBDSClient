#!/usr/bin/env python3
"""从 CHANGELOG.md 提取指定版本的章节，供 GitHub Release 更新说明使用。

用法: python scripts/release_notes.py v2.0.1
输出: 对应 `## [2.0.1]` 到下一个 `## [` 之前的 Markdown。
"""

import re
import sys
from pathlib import Path


def extract(text, version):
    lines = text.splitlines()
    out = []
    start = None
    for i, line in enumerate(lines):
        if out:
            if re.match(r"^## \[", line) or line.strip() == "<!-- changelog-end -->":
                break
            out.append(line)
        else:
            m = re.match(r"^## \[([^\]]+)\]", line)
            if m and m.group(1) == version:
                start = i
                out.append(line)
    if start is None or not any(line.strip() for line in out[1:]):
        raise ValueError("CHANGELOG.md 中没有找到版本 {0} 的章节".format(version))
    return "\n".join(out).strip() + "\n"


def main():
    tag = sys.argv[1] if len(sys.argv) > 1 else ""
    if not tag:
        print("用法: python scripts/release_notes.py <tag>", file=sys.stderr)
        return 2
    version = tag[1:] if tag.startswith("v") else tag
    changelog = Path(__file__).resolve().parent.parent / "CHANGELOG.md"
    try:
        notes = extract(changelog.read_text(encoding="utf-8"), version)
    except (OSError, ValueError) as e:
        print("提取发布说明失败: {0}".format(e), file=sys.stderr)
        return 1
    sys.stdout.write(notes)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
