#!/usr/bin/env python3
"""Replace PR review prompt placeholders with literal string values.

Note: `sed` is usually a better option for simple substitutions when the
modified data is trusted and not user input. This helper is for untrusted
values, where literal replacement avoids interpreting the replacement text as a
mini-language.
"""

from __future__ import annotations

import argparse
from pathlib import Path


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("prompt_file", type=Path, help="Path to prompt file")
    parser.add_argument("repo", help="Repository name to inject")
    parser.add_argument("pr_number", help="PR number to inject")
    args = parser.parse_args()

    content = args.prompt_file.read_text(encoding="utf-8")
    content = content.replace("__REPO__", args.repo)
    content = content.replace("__PR_NUMBER__", args.pr_number)
    args.prompt_file.write_text(content, encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
