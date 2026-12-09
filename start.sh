#!/usr/bin/env bash
# Serves MADMAX static UI and AnimeSalt resolver over http://localhost:8000
cd "$(dirname "$0")" || exit 1
python3 server.py --port 8000
