#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
UI/UX Review Knowledge Base Search CLI (Offline, Python 3 stdlib only).

Adapted from nextlevelbuilder/ui-ux-pro-max-skill (MIT License) for post-implementation
UI/UX self-review only. Design-system generation (--design-system, --persist, --preview,
--tokens) is intentionally omitted so UI definition and creative work stay unconstrained.

Usage:
  python3 search.py "<query>" [--domain <ux|web|react|icons|chart|motion>] [--max-results 3] [--json] [--full]
  python3 search.py "<query>" --stack <flutter|nextjs|react|html-tailwind|shadcn|swiftui|...> [--max-results 3] [--json] [--full]
  python3 search.py --list [--json]
"""

import argparse
import io
import json as json_module
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from core import (
    AVAILABLE_DOMAINS,
    AVAILABLE_STACKS,
    DOMAIN_ALIASES,
    MAX_RESULTS,
    UNTRUNCATED_COLS,
    search,
    search_stack,
)

if sys.stdout.encoding and sys.stdout.encoding.lower() != "utf-8":
    sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
if sys.stderr.encoding and sys.stderr.encoding.lower() != "utf-8":
    sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding="utf-8")

TRUNCATE_AT = 300


def format_output(result, full=False):
    """Format review search results concisely for agent self-review."""
    if "error" in result:
        return f"Error: {result['error']}"

    output = []
    if result.get("stack"):
        output.append("## UI/UX Review Stack Guidelines")
        output.append(f"**Stack:** {result['stack']} | **Query:** {result['query']}")
    else:
        output.append("## UI/UX Review Guidelines")
        domain_note = result["domain"]
        if result.get("auto_detected"):
            domain_note += " (auto-detected"
            if result.get("runner_up_domain"):
                domain_note += f", runner-up: {result['runner_up_domain']}"
            domain_note += ")"
        output.append(f"**Domain:** {domain_note} | **Query:** {result['query']}")
    output.append(f"**Source:** {result['file']} | **Found:** {result['count']} results\n")

    if result["count"] == 0:
        output.append(
            "No matches. Retry with broader or different English/Japanese UX keywords "
            "before falling back to general review judgment."
        )
        suggestions = result.get("suggestions") or []
        if suggestions:
            output.append(f"**Closest known terms:** {', '.join(suggestions)}")
        return "\n".join(output)

    for i, row in enumerate(result["results"], 1):
        output.append(f"### Result {i}")
        for key, value in row.items():
            value_str = str(value)
            if not full and key not in UNTRUNCATED_COLS and len(value_str) > TRUNCATE_AT:
                value_str = value_str[:TRUNCATE_AT] + "..."
            output.append(f"- **{key}:** {value_str}")
        output.append("")

    return "\n".join(output)


def build_parser():
    domain_choices = AVAILABLE_DOMAINS + list(DOMAIN_ALIASES.keys())
    parser = argparse.ArgumentParser(
        description="Offline UI/UX self-review search CLI (review-only; no design-system generator)."
    )
    parser.add_argument("query", nargs="?", help="Review search query")
    parser.add_argument(
        "--domain",
        "-d",
        choices=domain_choices,
        help=f"Review domain. Available: {', '.join(AVAILABLE_DOMAINS)}",
    )
    parser.add_argument(
        "--stack",
        "-s",
        choices=AVAILABLE_STACKS,
        help=f"Stack-specific guidelines. Available: {', '.join(AVAILABLE_STACKS)}",
    )
    parser.add_argument(
        "--max-results",
        "-n",
        type=int,
        choices=range(1, 21),
        default=MAX_RESULTS,
        metavar="1-20",
        help=f"Max results (default: {MAX_RESULTS})",
    )
    parser.add_argument("--json", action="store_true", help="Output as JSON")
    parser.add_argument(
        "--full",
        action="store_true",
        help="Do not truncate long field values in text output",
    )
    parser.add_argument(
        "--list",
        action="store_true",
        help="List available review domains and stacks",
    )
    return parser


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)

    if args.list:
        payload = {"domains": AVAILABLE_DOMAINS, "stacks": AVAILABLE_STACKS}
        if args.json:
            print(json_module.dumps(payload, indent=2, ensure_ascii=False))
        else:
            print(f"Domains: {', '.join(AVAILABLE_DOMAINS)}")
            print(f"Stacks: {', '.join(AVAILABLE_STACKS)}")
        return 0

    if not args.query:
        parser.error("query is required unless --list is passed")
    if args.domain and args.stack:
        parser.error("--domain cannot be combined with --stack; run separate queries")

    if args.stack:
        result = search_stack(args.query, args.stack, args.max_results)
    else:
        result = search(args.query, args.domain, args.max_results)

    if args.json:
        print(json_module.dumps(result, indent=2, ensure_ascii=False))
    else:
        print(format_output(result, full=args.full))

    return 1 if "error" in result else 0


if __name__ == "__main__":
    sys.exit(main())
