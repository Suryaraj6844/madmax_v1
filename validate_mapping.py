"""Audit the reviewed seed offline. Only --sync and --discover request metadata."""
import argparse
import json
import sys
import subprocess
import xml.etree.ElementTree as ET
import animesalt
from server import load_mapping_index, MAPPING_PATH, normalize_mapping_index


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("path", nargs="?", default=MAPPING_PATH)
    parser.add_argument("--catalog", action="store_true", help="Show saved AnimeSalt evidence diagnostics")
    parser.add_argument("--sync", action="store_true", help="Refresh public catalog sitemaps")
    parser.add_argument("--discover", type=int, metavar="ANILIST_ID", help="Verify one anime using catalog metadata")
    args = parser.parse_args()
    try:
        index = load_mapping_index(args.path)
    except (ValueError, TypeError, OSError, AttributeError, KeyError) as exc:
        print(f"Invalid mapping data: {exc}", file=sys.stderr)
        return 1
    for key, issues in index["conflicts"].items():
        print(f"{key!r}: {', '.join(issues)}")
    missing = index["evidence"].keys() - index["by_id"].keys()
    if missing:
        print("Missing verified IDs:", ", ".join(sorted(missing)))
    print(json.dumps({"verified": len(index["by_id"]), "rejected": len(index["conflicts"])}))
    if args.catalog or args.sync or args.discover is not None:
        catalog = animesalt.Catalog(index, normalize_mapping_index)
        try:
            if args.sync:
                catalog.refresh()
            if args.discover is not None:
                if not 1 <= args.discover <= 2147483647:
                    parser.error("Invalid AniList ID")
                result = catalog.lookup(args.discover)
                print(json.dumps(result["evidence"][str(args.discover)], ensure_ascii=False))
            print(json.dumps(catalog.diagnostics()))
        except (animesalt.Failure, ValueError, OSError, subprocess.SubprocessError, ET.ParseError) as exc:
            print(json.dumps({"error": str(exc), "code": getattr(exc, "code", "CATALOG_UNAVAILABLE")}))
            return 1
    return int(bool(missing or index["conflicts"]))


if __name__ == "__main__":
    sys.exit(main())
